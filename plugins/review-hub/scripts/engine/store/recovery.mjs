import fs from 'node:fs/promises';
import path from 'node:path';
import { findAgyConversationByAttemptNonce } from '../../context-tail.mjs';
import { reapMarkedDescendants } from '../../providers.mjs';
import {
  acquireAtomicLock,
  releaseAtomicLock,
  takeoverDeadLock,
  canReleaseSessionLock,
} from '../locks.mjs';
import { resolveEffectiveWritePolicy } from '../schema-and-policy.mjs';
import { buildPauseActionSpec } from '../receipts-and-routing.mjs';
import { recordSpawnedSessionOnRun } from './artifacts-and-eligibility.mjs';

// =============================================================================
// Interrupted-Run Marking & Cold-Start Recovery
// =============================================================================

export function markRunAsInterrupted(
  run,
  {
    source = 'restart',
    legacyStopUnverified = false,
    sourceAttempt = null,
    sourceAttemptId = '',
    sourceAttemptStepKind = '',
    sourceAttemptParticipantId = '',
    hasWorkCompletedEvidence = false,
  } = {},
) {
  if (!run) return false;
  const isManualStop = source === 'manual_stop';
  const curStepIdx = Math.min(run.currentStepIndex || 0, Math.max(0, (run.steps?.length || 1) - 1));
  const curStep = run.steps?.[curStepIdx];
  if (curStep && curStep.status === 'running') {
    curStep.status = 'paused';
  }
  if (run.activeExecutionId && !run.lastExecutionId) {
    run.lastExecutionId = run.activeExecutionId;
  }
  run.status = 'paused_interrupted';
  run.activeExecutionId = null;
  run.pauseResumeStepId = '';
  // Unified writable interruption recovery spec (R1-1, R1-2, R2-8): derive full attempt provenance
  // (stepKind + participantId + workCompletedEvidence) from the exact interrupted attempt so subsequent
  // step edits / participant reassignments immediately revoke ineligible receipt-repair buttons!
  const resolvedAttemptId = String(sourceAttempt?.attemptId || sourceAttemptId || '').trim();
  const resolvedStepId = String(
    sourceAttempt?.stepId || (resolvedAttemptId && curStep?.id ? curStep.id : ''),
  ).trim();
  const resolvedStepKind = String(
    sourceAttempt?.stepKind || sourceAttemptStepKind || (resolvedAttemptId && curStep?.kind ? curStep.kind : ''),
  ).trim();
  const resolvedParticipantId = String(
    sourceAttempt?.participantId ||
      sourceAttemptParticipantId ||
      (resolvedAttemptId && Array.isArray(curStep?.participants) && curStep.participants.length === 1
        ? curStep.participants[0]
        : ''),
  ).trim();
  const resolvedCompleted = sourceAttempt ? sourceAttempt.workCompletedEvidence === true : Boolean(hasWorkCompletedEvidence);
  const firstPid = curStep?.participants?.[0];
  const effPol = curStep ? resolveEffectiveWritePolicy(curStep, run.participants?.[firstPid], run).effectivePolicy : 'read-only';
  if (!legacyStopUnverified && curStep && effPol === 'workspace-write') {
    run.pauseKind = 'interrupted_writable';
    run.pauseActionSpec = buildPauseActionSpec(run, {
      pauseKind: 'interrupted_writable',
      curStepIdx,
      sourceAttempt,
      sourceAttemptId: resolvedAttemptId,
      sourceAttemptStepId: resolvedStepId,
      sourceAttemptStepKind: resolvedStepKind,
      sourceAttemptParticipantId: resolvedParticipantId,
      hasWorkCompletedEvidence: resolvedCompleted,
      canRerunCurrent: false,
    });
  } else {
    run.pauseActionSpec = null;
  }
  if (legacyStopUnverified) run.legacyStopUnverified = true;
  run.pauseReason = isManualStop
    ? '已被你手动急停，原运行中阶段已中断'
    : legacyStopUnverified
      ? '升级前运行中的旧单已安全暂停，停机状态待核查'
      : '后台调度器重启，原运行中阶段已安全中断暂停';
  run.pauseDetails = isManualStop
    ? effPol === 'workspace-write'
      ? '本阶段具有工作区写入权限，请先核查工作区改动，再点击下方按钮确认继续或仅补回执。'
      : '你可以输入补充指示后重跑本阶段，或趁暂停调整流水线后再继续。'
    : legacyStopUnverified
      ? '该工单在升级前处于运行中且缺少新版执行账本，请先核查原对话是否已停止后再继续或删除。'
      : effPol === 'workspace-write'
        ? '重启前正在执行可写阶段，请先核查工作区改动后再点击下方按钮确认恢复或仅补回执。'
        : '重启前正在执行的这一步被打断了，历史阶段与已绑定的会话均完好保留。';
  run.statusMessage = isManualStop ? '已手动急停' : run.pauseReason;
  return true;
}

/**
 * Cold-start recovery scanning all persisted runs (R1-14, R2-10, R2-13, R2-53, R2-62):
 *  - Acquires/takes over dead `run-<runId>.lock` BEFORE touching any child process, live file, or run state
 *    (a live second orchestrator is NEVER killed or hijacked!).
 *  - Reconciles stop state through unified `canReleaseSessionLock` and writes nonce-claimed AgY `convId`
 *    back into `run.participants` & `run.spawnedSessions`.
 *  - Marks pre-upgrade running runs without attempt ledgers as `legacyStopUnverified: true`.
 */
export async function recoverInterruptedRunsInStore(store) {
  const runs = await store.listRuns();
  const recoveredIds = [];
  for (const r of runs) {
    if (r.status !== 'running' && !String(r.status || '').startsWith('running_')) continue;

    // MUST acquire or take over DEAD `run-<runId>.lock` BEFORE touching processes, live files, or status (R2-13)!
    const runLockPath = store.getRunLockPath(r.id);
    let runLockRes = await acquireAtomicLock(runLockPath, {
      owner: 'cold_start_recovery',
      runId: r.id,
      state: 'recovering',
    });
    if (!runLockRes.ok && runLockRes.code === 'LOCKED') {
      runLockRes = await takeoverDeadLock(runLockPath, {
        owner: 'cold_start_recovery',
        runId: r.id,
        state: 'recovering',
      });
    }
    if (!runLockRes.ok) {
      // Another live orchestrator holds this run lock -> NEVER disturb it!
      continue;
    }

    try {
      // Re-read authoritative run INSIDE the lock and verify executionId before touching anything!
      const fresh = await store.getRun(r.id);
      if (!fresh || (fresh.status !== 'running' && !String(fresh.status || '').startsWith('running_'))) {
        continue;
      }

      const oldExecId = fresh.activeExecutionId || null;
      const attempts = await store.listRunAttempts(fresh.id);
      const isLegacyNoLedger = !oldExecId && !fresh.lastExecutionId && attempts.length === 0;
      const claimedAgyBindings = [];
      const codexOwnedBackfills = [];

      // Reap dead-holder marked descendants & verify stop state strictly through unified `canReleaseSessionLock`
      for (const att of attempts) {
        // Backfill Codex attemptNonce into `spawnedSessions[].ownedClientIds` on cold-start recovery (R1-2)!
        if ((att.provider === 'codex' || att.codexChannel) && att.sessionId && att.attemptNonce &&
            att.creationOrigin !== 'user_existing') {
          codexOwnedBackfills.push({
            pid: att.participantId,
            sessionId: att.sessionId,
            clientId: att.attemptNonce,
            ephemeral: Boolean(att.ephemeralSession),
            readonlyProfile: att.effectiveWritePolicy === 'read-only',
            codexChannel: att.codexChannel || '',
            currentExecution: !oldExecId || att.executionId === oldExecId,
          });
        }
        if (att.executionId && oldExecId && att.executionId !== oldExecId) continue;
        if (att.provider === 'agy' && att.sessionId && att.creationOrigin === 'hub_spawned') {
          claimedAgyBindings.push({
            pid: att.participantId,
            convId: att.sessionId,
            ephemeral: Boolean(att.ephemeralSession),
            readonlyProfile:
              typeof att.readonlyProfileEnforced === 'boolean'
                ? att.readonlyProfileEnforced
                : att.effectiveWritePolicy === 'read-only',
            autoArchived: Boolean(att.autoArchived),
            preserveVisiblePrimary: Boolean(att.preserveVisiblePrimary),
          });
        }
        if (att.executionStopState === 'still_running' || att.executionStopState === 'unverified') {
          let updatedAtt = { ...att };
          if (att.codexChannel) {
            const reap = await reapMarkedDescendants(att.attemptId, {
              childProcessFingerprint: att.childProcessFingerprint,
            });
            if (reap.status === 'confirmed_stopped') {
              updatedAtt.processStopped = true;
            }
            const rel = await canReleaseSessionLock({
              provider: 'codex',
              sessionId: updatedAtt.sessionId || '',
              attempt: updatedAtt,
              runtimePaths: store.runtimePaths,
            }).catch(() => ({ canRelease: false }));
            const nextStop = rel.canRelease ? 'confirmed_stopped' : 'unverified';
            await store.writeAttemptLedger(fresh.id, att.executionId, att.stepId, att.stepRunCount, att.participantId, {
              processStopped: Boolean(updatedAtt.processStopped),
              executionStopState: nextStop,
            });
            if (updatedAtt.sessionId) {
              const sLock = store.getSessionLockPath('codex', updatedAtt.sessionId);
              if (rel.canRelease) {
                await takeoverDeadLock(sLock, { owner: 'cold_start_release', runId: fresh.id }).then((res) => {
                  if (res.ok) return releaseAtomicLock(sLock, res.lockToken);
                }).catch(() => {});
              } else {
                await takeoverDeadLock(sLock, {
                  owner: 'cold_start_recovery',
                  runId: fresh.id,
                  attemptId: att.attemptId,
                  state: 'unverified_remote_active',
                }).catch(() => {});
              }
            }
          } else {
            // Check crash-before-convId recovery via `[RH-ATTEMPT:<nonce>]` (R1-14, R2-47)
            let convId = att.sessionId || null;
            let newlyClaimed = false;
            if (!convId && att.attemptNonce) {
              const found = await findAgyConversationByAttemptNonce(att.attemptNonce, {
                runtimePaths: store.runtimePaths,
              });
              if (found.status === 'unique') {
                convId = found.convId;
                newlyClaimed = true;
              }
            }
            const rel = await canReleaseSessionLock({
              provider: 'agy',
              sessionId: convId || '',
              attempt: { ...att, sessionId: convId },
              runtimePaths: store.runtimePaths,
            }).catch(() => ({ canRelease: false }));
            await store.writeAttemptLedger(fresh.id, att.executionId, att.stepId, att.stepRunCount, att.participantId, {
              sessionId: convId,
              executionStopState: rel.canRelease ? 'confirmed_stopped' : 'unverified',
            });
            if (newlyClaimed && convId) {
              claimedAgyBindings.push({
                pid: att.participantId,
                convId,
                ephemeral: Boolean(att.ephemeralSession),
                readonlyProfile:
                  typeof att.readonlyProfileEnforced === 'boolean'
                    ? att.readonlyProfileEnforced
                    : att.effectiveWritePolicy === 'read-only',
                autoArchived: Boolean(att.autoArchived),
                preserveVisiblePrimary: Boolean(att.preserveVisiblePrimary),
              });
            }
            if (convId) {
              const sLock = store.getSessionLockPath('agy', convId);
              if (rel.canRelease) {
                await takeoverDeadLock(sLock, { owner: 'cold_start_release', runId: fresh.id }).then((res) => {
                  if (res.ok) return releaseAtomicLock(sLock, res.lockToken);
                }).catch(() => {});
              } else {
                await takeoverDeadLock(sLock, {
                  owner: 'cold_start_recovery',
                  runId: fresh.id,
                  attemptId: att.attemptId,
                  state: 'unverified_remote_active',
                }).catch(() => {});
              }
            }
          }
        }
      }

      // Clean ONLY the claimed crashed generation's live file
      if (oldExecId) {
        await fs
          .unlink(path.join(store.runtimePaths.liveDir, `${fresh.id}--${oldExecId}.json`))
          .catch(() => {});
      }

      await store.mutateRun(
        fresh.id,
        (cur) => {
          // Write back cold-start nonce-claimed AgY conversations into participants & spawnedSessions (R1-14)!
          for (const b of claimedAgyBindings) {
            recordSpawnedSessionOnRun(cur, {
              provider: 'agy',
              sessionId: b.convId,
              role: b.pid,
              label: cur.participants?.[b.pid]?.label || b.pid,
              readonlyProfile: b.readonlyProfile,
              ephemeral: b.ephemeral,
              autoArchived: b.autoArchived,
              preserveVisiblePrimary: b.preserveVisiblePrimary,
            });
            if (!b.ephemeral && cur.participants?.[b.pid] && !cur.participants[b.pid].sessionId) {
              cur.participants[b.pid].sessionId = b.convId;
              cur.participants[b.pid].mode = 'existing';
              cur.participants[b.pid].creationOrigin = 'hub_spawned';
            }
          }
          // Backfill Codex attempt clientUserMessageIds into `spawnedSessions.ownedClientIds` (R1-2)!
          for (const cb of codexOwnedBackfills) {
            const rec = recordSpawnedSessionOnRun(cur, {
              provider: 'codex',
              sessionId: cb.sessionId,
              role: cb.pid,
              label: cur.participants?.[cb.pid]?.label || cb.pid,
              readonlyProfile: cb.readonlyProfile,
              ephemeral: cb.ephemeral,
              codexChannel: cb.codexChannel,
            });
            if (!rec) continue;
            if (!Array.isArray(rec.ownedClientIds)) rec.ownedClientIds = [];
            if (cb.clientId && !rec.ownedClientIds.includes(cb.clientId)) {
              rec.ownedClientIds.push(cb.clientId);
            }
            const ep = cur.participants?.[cb.pid];
            if (cb.currentExecution && !cb.ephemeral && ep?.provider === 'codex' && !ep.sessionId) {
              Object.assign(ep, { sessionId: cb.sessionId, mode: 'existing', creationOrigin: 'hub_spawned' });
            }
          }
          const curStepId = cur.steps?.[cur.currentStepIndex || 0]?.id || '';
          const matchingAttempt = attempts
            .filter((a) => a.stepId === curStepId && (!oldExecId || a.executionId === oldExecId) && a.settlementState !== 'committed_to_history')
            .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0))[0];
          markRunAsInterrupted(cur, {
            source: 'restart',
            legacyStopUnverified: isLegacyNoLedger,
            sourceAttempt: matchingAttempt || null,
          });
          cur.logs = [
            ...(cur.logs || []).slice(-80),
            {
              at: new Date().toISOString(),
              text: isLegacyNoLedger
                ? '🔄 检测到升级前无账本运行单，已转入待核查暂停态'
                : '🔄 调度器重启，原运行中阶段已恢复为中途中断暂停态',
            },
          ];
        },
        { lockToken: runLockRes.lockToken },
      );
      recoveredIds.push(fresh.id);
    } finally {
      await releaseAtomicLock(runLockPath, runLockRes.lockToken);
    }
  }
  return recoveredIds;
}
