import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  readJsonSafe,
  writeJsonAtomic,
  ensureDir,
  getRunArtifactsDir,
  resolveDefaultWorkspace,
} from '../paths.mjs';
import { extractExistingDocPathsFromText } from '../coupling.mjs';
import { buildPreCompactSyncPrompt } from '../prompts.mjs';
import { canReexecuteAttempt } from '../providers.mjs';
import {
  sleepMs,
  sha256Hex,
  releaseAtomicLock,
  canReleaseSessionLock,
  acquireSessionLockWithReclaim,
} from './locks.mjs';
import { projectPublicProgressEvent } from './live-and-blind.mjs';
import { resolveParticipantCreationOrigin, resolveEffectiveWritePolicy } from './schema-and-policy.mjs';
import {
  validateStructuredReceipt,
  readStructuredResult,
  computeLatestCommittedBoundary,
  isAttemptSupersededBySettlement,
  isReadonlyReceiptRepairAttempt,
  extractUpstreamTechnicalHandoff,
  formatUpstreamTechnicalHandoffMarkdown,
  classifyParticipantRole,
  shouldAutoHideManagedSession,
  buildFullAnchorKey,
} from './receipts-and-routing.mjs';

class RunnerTurnMixin {

  /**
   * Handles live progress events via field-scoped `store.mutateRun` (NEVER clobbers `autoFlow`!),
   * resets stuck auto-wake banner on `retrying -> running`, and enforces blind-review allowlist (R2-52)!
   */
  handleTurnProgress(runId, pid, ep, p, ctx = {}) {
    if (!p) return;
    const {
      lockToken = null,
      liveBuffer = null,
      blindReviewInFlight = false,
      startedAtMs = Date.now(),
      defaultRunningStatusMsg = '',
      wasRetryingRef = { value: false },
    } = ctx;

    if (liveBuffer) {
      liveBuffer.push({
        slotId: pid,
        slotLabel: ep.label || pid,
        provider: ep.provider,
        phase: p.phase || p.stage || 'running',
        startedAtMs,
        elapsedSec: Math.round((Date.now() - startedAtMs) / 1000),
        toolCallCount: p.toolCallCount || 0,
        eventCount: p.eventCount || 0,
        statusCode: p.statusCode || '',
        retryCount: p.retryCount || 0,
        currentAction: p.currentAction || '',
        currentActionSpec: p.currentActionSpec || null,
        recentActions: Array.isArray(p.recentActions) ? p.recentActions : [],
        message: p.message || '',
      });
    }

    const isRetrying = p.stage === 'retrying' || p.phase === 'retrying';
    const recoveredFromRetry = wasRetryingRef.value && (p.stage === 'running' || p.phase === 'running');
    if (isRetrying) wasRetryingRef.value = true;
    if (recoveredFromRetry) wasRetryingRef.value = false;

    const proj = projectPublicProgressEvent(
      {
        slotId: pid,
        slotLabel: ep.label || pid,
        provider: ep.provider,
        phase: p.phase || p.stage || 'running',
        retryCount: p.retryCount || 0,
        statusCode: p.statusCode || '',
        message: p.message || '',
      },
      { blindReviewInFlight },
    );

    const shouldMutateRun =
      isRetrying || recoveredFromRetry || Boolean(p.logText);
    if (!shouldMutateRun) return;

    const mutP = this.store
      .mutateRun(
        runId,
        (cur) => {
          if (cur.status === 'running') {
            if (isRetrying) {
              cur.statusMessage = blindReviewInFlight
                ? `🔄 ${ep.label}：${proj.summary}`
                : p.message || proj.summary;
            } else if (recoveredFromRetry) {
              // Fix stuck auto-wake banner immediately upon recovery!
              cur.statusMessage = defaultRunningStatusMsg || `▶ ${ep.label} 已恢复正常运行中...`;
            }
          }

          if (p.logText) {
            const safeLog = blindReviewInFlight ? `${ep.label}：${proj.summary}` : String(p.logText);
            cur.logs = [...(cur.logs || []).slice(-80), { at: new Date().toISOString(), text: safeLog }];
          }
        },
        { lockToken },
      )
      .catch(() => {});
    this._trackProgressMutation(runId, mutP);
  }

  async _acquireSessionLockForTurn(provider, sessionId, { runId, executionId, attemptId }) {
    if (!sessionId) return null;
    const lockPath = this.store.getSessionLockPath(provider, sessionId);
    const meta = {
      owner: 'runner_session',
      provider,
      sessionId,
      runId,
      executionId,
      attemptId,
      state: 'active',
    };
    const res = await acquireSessionLockWithReclaim({
      lockPath,
      meta,
      store: this.store,
      provider,
      sessionId,
      runtimePaths: this.runtimePaths,
      reapMarkedDescendantsFn: this.reapMarkedDescendantsFn,
    });
    if (!res.ok) {
      if (res.code === 'UNVERIFIED_REMOTE_ACTIVE') {
        const err = new Error(
          `目标会话 ${String(sessionId).slice(0, 8)} 仍保留未证实停机锁（${res.reason || 'unverified_remote_active'}），禁止并发串话`,
        );
        err.code = 'SESSION_LOCK_ACTIVE';
        err.preDispatchGate = true;
        throw err;
      }
      const holderRun = res.holder?.runId ? `（由工单 ${res.holder.runId} 占用）` : '';
      const err = new Error(`目标会话 ${String(sessionId).slice(0, 8)} 正在被另一任务使用${holderRun}，禁止同时派发`);
      err.code = 'SESSION_LOCK_ACTIVE';
      err.preDispatchGate = true;
      throw err;
    }
    return { lockPath, lockToken: res.lockToken, provider, sessionId };
  }

  /**
   * Single authoritative stop-state & session-lock finalizer (R1-4, R2-2, R2-10, R2-12):
   * Evaluates live/factual stop evidence via `canReleaseSessionLock`, writes `executionStopState`
   * ONLY here, fails closed if an advanced ledger is corrupt/unreadable, and either releases
   * `session-*.lock` or retains it as `unverified_remote_active`!
   */
  async _finalizeAttemptStopAndSessionLock(
    runId,
    { executionId, stepId, stepRunCount, pid, provider, sessionLockRef, turnResult = null, ledgerAdvanced = false },
  ) {
    const ledgerPath = this.store.getAttemptLedgerPath(runId, executionId, stepId, stepRunCount, pid);
    let latestLedger = null;
    let ledgerReadError = false;
    try {
      const raw = await fs.readFile(ledgerPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        latestLedger = parsed;
      } else {
        ledgerReadError = true;
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        ledgerReadError = true;
      }
    }
    const effectiveSid = sessionLockRef?.sessionId || latestLedger?.sessionId || turnResult?.sessionId || '';

    let stopConfirmed = false;
    if (ledgerReadError || (ledgerAdvanced && !latestLedger)) {
      // Fail-Closed on corrupt/unreadable attempt ledger (R2-2): NEVER rebuild as `not_sent` or release lock!
      stopConfirmed = false;
    } else if (!ledgerAdvanced && turnResult && (!latestLedger || latestLedger.deliveryState === 'not_sent')) {
      // Custom/mock test `runTurn` that returned synchronously without invoking `onAttemptState`
      stopConfirmed = true;
      await this.store.writeAttemptLedger(runId, executionId, stepId, stepRunCount, pid, {
        deliveryState: 'terminal',
        executionStopState: 'confirmed_stopped',
        workCompletedEvidence: true,
        ...(effectiveSid ? { sessionId: effectiveSid } : {}),
      });
    } else if (!latestLedger || latestLedger.deliveryState === 'not_sent') {
      stopConfirmed = true;
      await this.store.writeAttemptLedger(runId, executionId, stepId, stepRunCount, pid, {
        executionStopState: 'not_sent',
      });
    } else {
      const evaluateStop = () =>
        canReleaseSessionLock({
          provider,
          sessionId: effectiveSid,
          attempt: {
            ...latestLedger,
            sessionId: effectiveSid,
            ...(turnResult?.processStopped !== undefined ? { processStopped: Boolean(turnResult.processStopped) } : {}),
            ...(turnResult?.rootStopped !== undefined ? { rootStopped: Boolean(turnResult.rootStopped) } : {}),
            ...(turnResult?.jobReleased !== undefined ? { jobReleased: Boolean(turnResult.jobReleased) } : {}),
            ...(turnResult?.turnTerminalProven !== undefined ? { turnTerminalProven: Boolean(turnResult.turnTerminalProven) } : {}),
            ...(turnResult?.workCompletedEvidence !== undefined ? { workCompletedEvidence: Boolean(turnResult.workCompletedEvidence) } : {}),
          },
          runtimePaths: this.runtimePaths,
          codexTurnTerminalProven: Boolean(turnResult?.turnTerminalProven || latestLedger.turnTerminalProven),
          reapMarkedDescendantsFn: this.reapMarkedDescendantsFn,
        }).catch(() => ({ canRelease: false, reason: 'stop_eval_failed' }));

      let rel = await evaluateStop();
      // AgY Stop hooks (e.g. sound notification or context-meter) can keep LS `RUN_STATE_RUNNING`
      // briefly after the final reply is already written with zero pending background tasks.
      // Give LS a short bounded settle window before stamping `unverified` (still Fail-Closed if it stays running).
      if (
        !rel?.canRelease &&
        provider === 'agy' &&
        turnResult?.workCompletedEvidence === true &&
        rel?.lsState === 'RUN_STATE_RUNNING' &&
        rel?.backgroundTasksEvidence === 'confirmed_empty'
      ) {
        const settleDelaysMs = this.runtimePaths?.isolated ? [25, 25] : [400, 600, 800, 1000, 1200];
        for (const delayMs of settleDelaysMs) {
          await sleepMs(delayMs);
          rel = await evaluateStop();
          if (rel?.canRelease || rel?.lsState !== 'RUN_STATE_RUNNING' || rel?.backgroundTasksEvidence !== 'confirmed_empty') {
            break;
          }
        }
      }
      stopConfirmed = Boolean(rel?.canRelease);
      await this.store.writeAttemptLedger(runId, executionId, stepId, stepRunCount, pid, {
        executionStopState: stopConfirmed ? 'confirmed_stopped' : 'unverified',
      });
    }

    if (sessionLockRef?.lockPath) {
      if (stopConfirmed) {
        await releaseAtomicLock(sessionLockRef.lockPath, sessionLockRef.lockToken).catch(() => {});
      } else {
        // Retain session lock as `unverified_remote_active` so no other run can collide until verified stopped!
        const curLock = await readJsonSafe(sessionLockRef.lockPath, null);
        if (curLock && curLock.lockToken === sessionLockRef.lockToken) {
          await writeJsonAtomic(sessionLockRef.lockPath, {
            ...curLock,
            state: 'unverified_remote_active',
            updatedAtMs: Date.now(),
          }).catch(() => {});
        }
      }
    }
    return { stopConfirmed };
  }

  async _runTrackedTurn(run, pid, ep, shortTitle, turnOpts, ctx = {}) {
    const {
      lockToken = null,
      liveBuffer = null,
      blindReviewInFlight = false,
      ephemeralSession = false,
      continueEphemeralSessionId = '',
      extraLedgerMeta = null,
      executionId = '',
      stepId = '',
      stepKind = '',
      stepRunCount = 1,
      defaultRunningStatusMsg = '',
      fullAnchorFocus = '',
    } = ctx;

    const turnKey = Symbol(pid);
    const startedAtMs = Date.now();
    const wasRetryingRef = { value: false };
    const trackSession = (sid, extra = null) => {
      if (ep?.provider !== 'agy' || !sid) return;
      let map = this.activeAgyTurns.get(run.id);
      if (!map) {
        map = new Map();
        this.activeAgyTurns.set(run.id, map);
      }
      const prev = map.get(turnKey) || {};
      map.set(turnKey, {
        ...prev,
        sessionId: String(sid).trim(),
        pid,
        label: ep.label || pid,
        blindReview: Boolean(blindReviewInFlight),
        ...(extra && typeof extra === 'object' ? extra : {}),
      });
    };

    const attemptNonce = `${executionId || 'ex'}-${stepId}-${stepRunCount}-${pid}-${crypto.randomBytes(3).toString('hex')}`;
    const attemptId = `${run.id}:${executionId}:${stepId}:${stepRunCount}:${pid}`;

    // Always read the latest persisted `spawnedSessions` from disk so same-step follow-ups
    // (e.g. Codex read-only format nudge or ephemeral continuation) NEVER validate against stale in-memory snapshots!
    const latestRun = (await this.store.getRun(run.id).catch(() => null)) || run;
    const latestSpawnedSessions = Array.isArray(latestRun.spawnedSessions) ? latestRun.spawnedSessions : [];
    const cleanContinueEphemeralSid = ephemeralSession ? String(continueEphemeralSessionId || '').trim() : '';
    const continuingEphemeral = Boolean(ephemeralSession && cleanContinueEphemeralSid);

    if (continuingEphemeral) {
      const ephemeralRec = latestSpawnedSessions.find(
        (s) => s.provider === ep.provider && s.sessionId === cleanContinueEphemeralSid,
      );
      const validOrigin = ephemeralRec?.creationOrigin === 'hub_spawned';
      const validReadonly =
        ep.provider !== 'agy' || turnOpts.writePolicy !== 'read-only' || ephemeralRec?.readonlyProfile === true;
      if (!ephemeralRec?.ephemeral || !validOrigin || !validReadonly) {
        throw new Error(
          `无法核实只读临时会话 ${cleanContinueEphemeralSid.slice(0, 8)} 的归属或只读隔离属性，已拒绝续发`,
        );
      }
    }

    const effectiveEndpoint = ephemeralSession
      ? continuingEphemeral
        ? { ...ep, sessionId: cleanContinueEphemeralSid, mode: 'existing', creationOrigin: 'hub_spawned' }
        : { ...ep, sessionId: null, mode: 'new', creationOrigin: 'hub_spawned' }
      : ep;

    const spawnedRec = effectiveEndpoint.sessionId
      ? latestSpawnedSessions.find((s) => s.provider === ep.provider && s.sessionId === effectiveEndpoint.sessionId)
      : null;
    // Enforce persisted Option A permanent takeover protection FIRST before any reuse probe (R2-14)!
    if (ep.provider === 'codex' && effectiveEndpoint.sessionId && spawnedRec?.userTakenOver === true) {
      const err = new Error(
        `Codex 对话 ${effectiveEndpoint.sessionId.slice(0, 8)} 已标记为桌面接管永久保护（方案 A），拒绝再次复用；请改用全新受管对话`,
      );
      err.pauseKind = 'hub_thread_taken_over';
      err.userTakenOver = true;
      err.takenOverSessionId = effectiveEndpoint.sessionId;
      err.takenOverParticipantId = pid;
      throw err;
    }
    // Server-authoritative origin strictly from persisted `spawnedSessions` (R1-1, R2-4)!
    const creationOrigin =
      ephemeralSession && !continuingEphemeral
        ? 'hub_spawned'
        : resolveParticipantCreationOrigin(effectiveEndpoint, latestSpawnedSessions);
    const initialSessionId = effectiveEndpoint.sessionId || null;
    const hideOptions = {
      run: latestRun, pid, ep: effectiveEndpoint, stepKind, ephemeralSession, creationOrigin,
    };
    let autoHideInSidebar = shouldAutoHideManagedSession(hideOptions);
    let crossRunProtected = false;
    if (autoHideInSidebar && effectiveEndpoint.provider === 'agy' && effectiveEndpoint.sessionId) {
      const diag = await this.store.listRunsWithDiagnostics().catch(() => ({ hasReadFailures: true }));
      autoHideInSidebar = !diag.hasReadFailures && shouldAutoHideManagedSession({ ...hideOptions, runs: diag.runs });
      crossRunProtected = !diag.hasReadFailures && !autoHideInSidebar;
    }
    const preserveVisiblePrimary = creationOrigin === 'hub_spawned' && effectiveEndpoint.provider === 'agy' &&
      (crossRunProtected || (!ephemeralSession && !autoHideInSidebar &&
        classifyParticipantRole(latestRun, pid, effectiveEndpoint) === 'primary_owner'));

    // All provider observations (attempt ledger, progress, final result) share the same session writer.
    // AgY CLI only applies `--profile=readonly-reviewer` on `new-conversation` (`!initialSessionId`);
    // NEVER falsely stamp `readonlyProfile: true` onto an existing writable AgY session reused via user override!
    const effectiveReadonlyProfile =
      ep.provider === 'agy'
        ? Boolean(ephemeralSession || (!initialSessionId && turnOpts.useReadonlyProfile) || spawnedRec?.readonlyProfile)
        : Boolean(ephemeralSession || turnOpts.useReadonlyProfile);
    let recordedSession = spawnedRec || null;
    const persistObservedSession = async (sessionId, { codexChannel = '', autoArchived = false, clientId = '' } = {}) => {
      if (!sessionId || (creationOrigin === 'user_existing' && sessionId === initialSessionId) ||
          (turnOpts.requireSameSession && initialSessionId && sessionId !== initialSessionId)) return;
      if (recordedSession?.sessionId === sessionId &&
          (!codexChannel || recordedSession.codexChannel === codexChannel) &&
          (!autoArchived || recordedSession.autoArchived) &&
          (!preserveVisiblePrimary || recordedSession.preserveVisiblePrimary) &&
          (!clientId || recordedSession.ownedClientIds?.includes(clientId))) return;
      let persistedRec = null;
      await this.store.mutateRun(
        run.id,
        (cur) => {
          const rec = this._recordSpawnedSessionOnRun(cur, {
            provider: ep.provider,
            sessionId,
            role: pid,
            label: ephemeralSession ? `${ep.label}（只读临时）` : ep.label,
            title: shortTitle,
            readonlyProfile: effectiveReadonlyProfile,
            ephemeral: Boolean(ephemeralSession),
            codexChannel,
            autoArchived,
            preserveVisiblePrimary,
          });
          if (!rec) return;
          if (clientId) this._recordOwnedClientId(cur, ep.provider, sessionId, clientId);
          persistedRec = rec;
          if (!ephemeralSession && cur.participants?.[pid]) {
            Object.assign(cur.participants[pid], { sessionId, mode: 'existing', creationOrigin: 'hub_spawned' });
            Object.assign(ep, { sessionId, mode: 'existing', creationOrigin: 'hub_spawned' });
          }
        },
        { lockToken },
      );
      if (persistedRec) recordedSession = persistedRec;
    };

    // Acquire exclusive `session-*.lock` BEFORE dispatching to an existing session (including continuing ephemeral!)
    let sessionLockRef = null;
    if (effectiveEndpoint.sessionId) {
      sessionLockRef = await this._acquireSessionLockForTurn(ep.provider, effectiveEndpoint.sessionId, {
        runId: run.id,
        executionId,
        attemptId,
      });
    }

    if (ep?.provider === 'agy' && effectiveEndpoint?.sessionId) {
      trackSession(effectiveEndpoint.sessionId);
    }

    await this.store.writeAttemptLedger(run.id, executionId, stepId, stepRunCount, pid, {
      attemptId,
      attemptNonce,
      ...(stepKind ? { stepKind } : {}),
      provider: ep.provider || 'agy',
      participantLabel: ep.label || pid,
      effectiveWritePolicy: turnOpts.writePolicy || 'read-only',
      readonlyProfileEnforced: effectiveReadonlyProfile,
      deliveryState: 'not_sent',
      executionStopState: 'not_sent',
      settlementState: 'unsettled',
      ephemeralSession: Boolean(ephemeralSession),
      creationOrigin,
      ...(spawnedRec?.codexChannel ? { codexChannel: spawnedRec.codexChannel } : {}),
      preserveVisiblePrimary,
      reviewInputManifestId: turnOpts.reviewInputManifestId || null,
      reviewInputManifestExecId: turnOpts.reviewInputManifestExecId || null,
      reviewInputManifestStepRunCount: turnOpts.reviewInputManifestStepRunCount || null,
      resultFilePath: turnOpts.resultFilePath || null,
      replyFilePath: turnOpts.replyFilePath || null,
      sessionId: effectiveEndpoint.sessionId || null,
      ...(extraLedgerMeta && typeof extraLedgerMeta === 'object' ? extraLedgerMeta : {}),
    });

    let ledgerAdvanced = false;
    const dispatchedSessionIds = new Set();
    let turnResult = null;
    let lockBindPromise = Promise.resolve();
    // Bind a newly allocated session as soon as its provider reports the ID.
    const ensureSessionLockBound = (newSid, { strictThrow = false, releaseConfirmedPrevSid = '' } = {}) => {
      if (!newSid) return lockBindPromise;
      const runAcquire = async () => {
        if (sessionLockRef?.sessionId === newSid) return;
        const prevRef = sessionLockRef;
        const nextRef = await this._acquireSessionLockForTurn(ep.provider, newSid, {
          runId: run.id,
          executionId,
          attemptId,
        });
        sessionLockRef = nextRef;
        // Release an unused prior lock, OR a deadborn read-only session positively confirmed stopped before respawn!
        const prevConfirmedReplaced = Boolean(releaseConfirmedPrevSid && prevRef?.sessionId === releaseConfirmedPrevSid);
        if (
          prevRef?.lockPath &&
          prevRef.sessionId !== newSid &&
          (prevConfirmedReplaced || !dispatchedSessionIds.has(prevRef.sessionId))
        ) {
          await releaseAtomicLock(prevRef.lockPath, prevRef.lockToken).catch(() => {});
        }
      };
      if (strictThrow) {
        lockBindPromise = lockBindPromise.then(runAcquire);
        return lockBindPromise;
      }
      lockBindPromise = lockBindPromise.then(runAcquire).catch(() => {});
      return lockBindPromise;
    };

    try {
      const res = await this.runTurn({
        ...turnOpts,
        endpoint: effectiveEndpoint,
        attemptId,
        attemptNonce,
        creationOrigin,
        ownedClientIds: spawnedRec?.ownedClientIds || [],
        codexChannel: spawnedRec?.codexChannel || '',
        autoHideInSidebar,
        needTurnBoundary: stepKind === 'parallel_review',
        runtimePaths: this.runtimePaths,
        onRegisterLiveNudge: (info) => {
          if (info?.sessionId && typeof info?.nudge === 'function') {
            trackSession(info.sessionId, { nudgeFn: info.nudge });
          }
        },
        onAttemptState: async (patch) => {
          const replacedDeadbornSid = String(patch?.replacedDeadbornSessionId || '').trim();
          if (patch?.sessionId && sessionLockRef?.sessionId !== patch.sessionId) {
            // Await strict lock claim BEFORE sending business bytes on a new/switched session (R2-12)!
            await ensureSessionLockBound(patch.sessionId, {
              strictThrow: !ledgerAdvanced,
              releaseConfirmedPrevSid: replacedDeadbornSid,
            });
          }
          if (replacedDeadbornSid && ep.provider === 'agy') {
            await this.store
              .mutateRun(
                run.id,
                (cur) => {
                  this._markSpawnedSessionRotated(cur, 'agy', replacedDeadbornSid);
                },
                { lockToken },
              )
              .catch(() => {});
          }
          if (patch && patch.deliveryState && patch.deliveryState !== 'not_sent') {
            ledgerAdvanced = true;
            const sentSid = patch.sessionId || sessionLockRef?.sessionId;
            if (sentSid) dispatchedSessionIds.add(sentSid);
          }
          // Strip direct `executionStopState: 'confirmed_stopped'` attempts outside single stop finalizer (R2-10)
          const safePatch = { ...patch };
          if (safePatch.executionStopState === 'confirmed_stopped') {
            delete safePatch.executionStopState;
          }
          await this.store.writeAttemptLedger(run.id, executionId, stepId, stepRunCount, pid, safePatch);
          await persistObservedSession(patch?.sessionId || sessionLockRef?.sessionId, {
            codexChannel: patch?.codexChannel || '',
            autoArchived: patch?.autoArchived === true,
            clientId: ep.provider === 'codex' && ledgerAdvanced ? attemptNonce : '',
          });
        },
        onProgress: (p) => {
          if (p?.sessionId) {
            trackSession(p.sessionId);
            ensureSessionLockBound(p.sessionId);
            const observation = persistObservedSession(p.sessionId, p).catch(() => {});
            this._trackProgressMutation(run.id, observation);
          }
          this.handleTurnProgress(run.id, pid, ep, p, {
            lockToken,
            liveBuffer,
            blindReviewInFlight,
            startedAtMs,
            defaultRunningStatusMsg,
            wasRetryingRef,
          });
        },
      });
      turnResult = res;
      if (
        turnOpts.requireSameSession &&
        initialSessionId &&
        res?.sessionId &&
        res.sessionId !== initialSessionId
      ) {
        const err = new Error(
          `原地催补要求继续原会话 ${initialSessionId.slice(0, 8)}，但实际返回了新会话 ${String(res.sessionId).slice(0, 8)}，已拒绝采纳`,
        );
        err.code = 'SAME_SESSION_MISMATCH';
        throw err;
      }
      if (res?.sessionId) ensureSessionLockBound(res.sessionId);
      await lockBindPromise;

      // Record returned sessionId cleanly: NEVER overwrite `participants[pid].sessionId` when `ephemeralSession: true` (R1-2)!
      if (res?.sessionId) {
        await persistObservedSession(res.sessionId, {
          codexChannel: res.channel || '',
          autoArchived: res.autoArchived === true,
          clientId: res.clientUserMessageId || '',
        });
      }

      // Single authoritative writer for `lastFullAnchorKey`: only recorded AFTER a full-anchor turn
      // completes cleanly on a non-ephemeral session, so retries/aborts/new sessions always get FULL rules!
      const finalSid = String(res?.sessionId || effectiveEndpoint.sessionId || '').trim();
      if (fullAnchorFocus && !ephemeralSession && finalSid) {
        const anchorKey = buildFullAnchorKey(finalSid, fullAnchorFocus);
        if (anchorKey && ep.lastFullAnchorKey !== anchorKey) {
          await this.store
            .mutateRun(
              run.id,
              (cur) => {
                const targetEp = cur.participants?.[pid];
                if (targetEp && (!targetEp.sessionId || targetEp.sessionId === finalSid)) {
                  targetEp.lastFullAnchorKey = anchorKey;
                }
              },
              { lockToken },
            )
            .catch(() => {});
          ep.lastFullAnchorKey = anchorKey;
        }
      }

      return { ...res, attemptId, attemptNonce };
    } catch (err) {
      // Always backfill the faulting participant slot ID onto structured pause errors so multi-Codex pauses
      // ONLY rotate the broken slot and NEVER disconnect a healthy peer (R1-7, R2-21)!
      if (err && typeof err === 'object' && err.pauseKind && !err.takenOverParticipantId) {
        err.takenOverParticipantId = pid;
      }
      // Single authoritative Option A permanent takeover persistence across ALL step kinds (R1-1, R2-7)!
      if (
        (err?.userTakenOver || err?.pauseKind === 'hub_thread_taken_over' || err?.pauseKind === 'foreign_active_turn') &&
        ep.provider === 'codex'
      ) {
        const takenSid = err.takenOverSessionId || effectiveEndpoint.sessionId || ep.sessionId || '';
        if (takenSid) {
          await this.store
            .mutateRun(
              run.id,
              (cur) => {
                this._markSpawnedSessionRotated(cur, 'codex', takenSid, { userTakenOver: true });
                if (cur.participants?.[pid]?.sessionId === takenSid) {
                  cur.participants[pid].userTakenOver = true;
                }
              },
              { lockToken },
            )
            .catch(() => {});
        }
      }
      throw err;
    } finally {
      await lockBindPromise.catch(() => {});
      // Drain in-flight progress mutations BEFORE leaving turn so they never clobber subsequent pause/error writes (R1-4)!
      await this._awaitPendingProgressMutations(run.id).catch(() => {});
      await this._finalizeAttemptStopAndSessionLock(run.id, {
        executionId,
        stepId,
        stepRunCount,
        pid,
        provider: ep.provider,
        sessionLockRef,
        turnResult,
        ledgerAdvanced,
      }).catch(() => {});
      const map = this.activeAgyTurns.get(run.id);
      if (map) {
        map.delete(turnKey);
        if (map.size === 0) this.activeAgyTurns.delete(run.id);
      }
    }
  }

  async resolveEffectiveDocPaths(run, replyText = '') {
    const manual = [];
    const seen = new Set();
    const pushUnique = (p, target) => {
      const clean = String(p || '').trim();
      if (!clean || seen.has(clean)) return;
      seen.add(clean);
      target.push(clean);
    };
    for (const p of run.extraDocPaths || []) pushUnique(p, manual);

    const detectedRaw = await extractExistingDocPathsFromText(replyText, run.workspacePath);
    const autoDetected = [];
    for (const p of detectedRaw) pushUnique(p, autoDetected);

    return {
      allDocs: [...manual, ...autoDetected],
      manualDocs: manual,
      autoDetectedDocs: autoDetected,
    };
  }

  /**
   * Single-entry immutable review-input freeze (R2-46):
   * Reads complete `allDocs` (`manual + autoDetected`) ONCE into memory, writes immutable
   * round manifest + identical byte copies into each reviewer's Zone A `input-<nonce>/docs/`.
   */
  async freezeReviewInputSnapshot(run, step, sourceReplyText, { artifactsDir, executionId, stepRunCount }) {
    const { allDocs, manualDocs, autoDetectedDocs } = await this.resolveEffectiveDocPaths(run, sourceReplyText);
    const manifestId = `mf-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const frozenDocsBytes = [];
    const manifestDocs = [];
    const failedDocs = [];

    const baseWs = run.workspacePath || (await resolveDefaultWorkspace(this.runtimePaths)) || this.runtimePaths.defaultWorkspace;
    for (let i = 0; i < allDocs.length; i++) {
      const rawDoc = allDocs[i];
      const absPath = path.isAbsolute(rawDoc) ? rawDoc : path.resolve(baseWs, rawDoc);
      try {
        const buf = await fs.readFile(absPath);
        const hash = sha256Hex(buf);
        const safeBase = `${String(i + 1).padStart(2, '0')}-${path.basename(absPath).replace(/[^a-zA-Z0-9._-]/g, '_')}`;
        frozenDocsBytes.push({ originalPath: rawDoc, absPath, safeBase, buf, sha256: hash, bytes: buf.length });
        manifestDocs.push({ originalPath: rawDoc, absPath, snapshotFile: safeBase, sha256: hash, bytes: buf.length });
      } catch (err) {
        // Strict Fail-Closed on ANY unreadable/missing review attachment (R2-19)!
        failedDocs.push({ originalPath: rawDoc, absPath, error: err?.code || err?.message || 'READ_FAILED' });
        manifestDocs.push({ originalPath: rawDoc, absPath, snapshotFile: null, sha256: null, bytes: 0, missing: true });
      }
    }

    if (failedDocs.length > 0) {
      return {
        ok: false,
        failedDocs,
        allDocs,
        manualDocs,
        autoDetectedDocs,
      };
    }

    const manifest = {
      manifestId,
      capturedAt: new Date().toISOString(),
      executionId,
      stepId: step.id,
      stepRunCount,
      docs: manifestDocs,
    };

    // Persist round manifest copy in host checkpoint dir so single-slot re-runs reuse the exact bytes (R1-14, R2-20)
    const hostManifestDir = path.join(
      this.runtimePaths.attemptsDir,
      run.id,
      executionId,
      `${step.id}-${stepRunCount}`,
      'frozen-manifest',
    );
    await ensureDir(hostManifestDir);
    await writeJsonAtomic(path.join(hostManifestDir, 'manifest.json'), manifest);
    for (const d of frozenDocsBytes) {
      await fs.writeFile(path.join(hostManifestDir, d.safeBase), d.buf);
    }

    return this._buildFrozenSnapshotHandle({
      manifest,
      frozenDocsBytes,
      allDocs,
      manualDocs,
      autoDetectedDocs,
      artifactsDir,
    });
  }

  /**
   * Reloads an exact persisted `frozen-manifest` from an unsettled prior parallel review batch
   * so single-slot crash resume ALWAYS reviews the EXACT same bytes as the already-submitted peer (R1-14, R2-20)!
   */
  async loadFrozenReviewSnapshot(run, step, { priorExecutionId, priorStepRunCount, artifactsDir }) {
    if (!priorExecutionId) return null;
    const hostManifestDir = path.join(
      this.runtimePaths.attemptsDir,
      run.id,
      priorExecutionId,
      `${step.id}-${priorStepRunCount}`,
      'frozen-manifest',
    );
    const manifest = await readJsonSafe(path.join(hostManifestDir, 'manifest.json'), null);
    if (!manifest || !manifest.manifestId || !Array.isArray(manifest.docs)) return null;
    const frozenDocsBytes = [];
    for (const doc of manifest.docs) {
      if (doc.missing || !doc.snapshotFile) return null;
      try {
        const buf = await fs.readFile(path.join(hostManifestDir, doc.snapshotFile));
        if (sha256Hex(buf) !== doc.sha256) return null;
        frozenDocsBytes.push({
          originalPath: doc.originalPath,
          absPath: doc.absPath,
          safeBase: doc.snapshotFile,
          buf,
          sha256: doc.sha256,
          bytes: buf.length,
        });
      } catch {
        return null;
      }
    }
    const allDocs = manifest.docs.map((d) => d.originalPath);
    return this._buildFrozenSnapshotHandle({
      manifest,
      frozenDocsBytes,
      allDocs,
      manualDocs: allDocs,
      autoDetectedDocs: [],
      artifactsDir,
      reusedFromPriorBatch: true,
    });
  }

  _buildFrozenSnapshotHandle({
    manifest,
    frozenDocsBytes,
    allDocs,
    manualDocs,
    autoDetectedDocs,
    artifactsDir,
    reusedFromPriorBatch = false,
  }) {
    const materializeForReviewer = async () => {
      const nonce = crypto.randomBytes(6).toString('hex');
      const zoneADir = path.join(artifactsDir, `input-${nonce}`);
      const docsDir = path.join(zoneADir, 'docs');
      await ensureDir(docsDir);
      await writeJsonAtomic(path.join(zoneADir, 'manifest.json'), manifest);
      const reviewerFrozenDocs = [];
      for (const d of frozenDocsBytes) {
        const snapPath = path.join(docsDir, d.safeBase);
        await fs.writeFile(snapPath, d.buf);
        reviewerFrozenDocs.push({
          originalPath: d.originalPath,
          snapshotPath: snapPath,
          sha256: d.sha256,
        });
      }
      return { zoneADir, reviewerFrozenDocs };
    };

    const verifyWorkspaceDrift = async () => {
      const drifted = [];
      for (const d of frozenDocsBytes) {
        try {
          const curBuf = await fs.readFile(d.absPath);
          const curHash = sha256Hex(curBuf);
          if (curHash !== d.sha256) {
            drifted.push({ path: d.originalPath, beforeHash: d.sha256.slice(0, 12), afterHash: curHash.slice(0, 12) });
          }
        } catch {
          drifted.push({ path: d.originalPath, beforeHash: d.sha256.slice(0, 12), afterHash: 'DELETED' });
        }
      }
      return drifted;
    };

    return {
      ok: true,
      reusedFromPriorBatch,
      manifest,
      allDocs,
      manualDocs,
      autoDetectedDocs,
      materializeForReviewer,
      verifyWorkspaceDrift,
    };
  }

  findLatestHistoryByKind(run, kinds) {
    const set = new Set(Array.isArray(kinds) ? kinds : [kinds]);
    for (let i = (run.history || []).length - 1; i >= 0; i--) {
      if (set.has(run.history[i].kind)) return run.history[i];
    }
    return null;
  }

  /**
   * Authoritative upstream summary reader (ZERO private chat scraping, R2-4; dual-audience technical split).
   */
  getUpstreamSummaryForStep(run) {
    const handoff = extractUpstreamTechnicalHandoff(run);
    return formatUpstreamTechnicalHandoffMarkdown(handoff);
  }


  async _runPreCompactSync(run, step, pid, ep, ctx, signal, { lockToken, executionId }) {
    const policy = resolveEffectiveWritePolicy(step, ep, run);
    // Zero-exception read-only gate: skip disk writes on read-only steps!
    if (policy.effectivePolicy === 'read-only') {
      return { ok: false, skippedReadOnly: true };
    }
    const syncDir = path.join(getRunArtifactsDir(run.workspacePath, run.id, this.runtimePaths), `precompact-${pid}-${Date.now()}`);
    await ensureDir(syncDir);
    const promptFilePath = path.join(syncDir, `${pid}-precompact-prompt.md`);
    const replyFilePath = path.join(syncDir, `${pid}-precompact-reply.md`);
    const resultFilePath = path.join(syncDir, `${pid}-precompact-result.json`);
    const promptText = buildPreCompactSyncPrompt({
      run,
      participantLabel: ep.label,
      currentPct: ctx.pct,
      docPaths: run.extraDocPaths || [],
      allowDocWrite: true,
      canWriteResultFile: true,
      resultFilePath,
    });
    try {
      const res = await this._runTrackedTurn(
        run,
        pid,
        ep,
        `[压缩前同步] ${run.title.slice(0, 18)}`,
        {
          role: pid,
          writePolicy: 'workspace-write',
          useReadonlyProfile: false,
          expectStructuredJson: true,
          resultFilePath,
          workspacePath: run.workspacePath,
          promptText,
          promptFilePath,
          replyFilePath,
          shortTitle: `[压缩前同步] ${run.title.slice(0, 18)}`,
          signal,
        },
        { lockToken, executionId, stepId: 'precompact_sync', stepKind: 'precompact_sync', stepRunCount: 1 },
      );
      const preParsed = await readStructuredResult(resultFilePath, res.replyText);
      const valid = preParsed.parseOk && validateStructuredReceipt('precompact_sync', preParsed.parsed).valid;
      if (valid) {
        await this.store.mutateRun(
          run.id,
          (cur) => {
            if (preParsed.parsed.invariants?.length > 0) {
              cur.invariants = preParsed.parsed.invariants.map((s) => String(s || '').trim()).filter(Boolean);
              cur.invariantsLocked = true;
            }
            if (cur.participants?.[pid]) {
              cur.participants[pid].lastPreCompactUsedTokens = Number(ctx.used) || 0;
              cur.participants[pid].lastFullAnchorKey = '';
            }
          },
          { lockToken },
        );
        return { ok: true, summary: preParsed.parsed.summary || '' };
      }
    } catch (err) {
      // Never swallow manual emergency stop during pre-compact sync (R2-5)!
      if (signal?.aborted || err?.message === 'ABORTED') {
        throw new Error('ABORTED');
      }
      // non-fatal: still pause cleanly for manual /compact
    }
    return { ok: false };
  }

  /**
   * Reconciles a stale `still_running`/`unverified` attempt ledger against live OS / AgY LS
   * stop evidence through the single authoritative `canReleaseSessionLock` entry point.
   */
  async _reconcileAttemptStopState(run, attempt, { userConfirmedRecoveryOverride = false } = {}) {
    if (!attempt || attempt.deliveryState === 'not_sent' || attempt.executionStopState === 'confirmed_stopped') {
      return attempt;
    }
    const ep = run.participants?.[attempt.participantId] || null;
    // Prefer immutable provider recorded on attempt ledger over editable participant config (R2-19)!
    const provider = attempt.provider || (attempt.codexChannel ? 'codex' : ep?.provider || 'agy');
    const rel = await canReleaseSessionLock({
      provider,
      sessionId: attempt.sessionId || '',
      attempt,
      runtimePaths: this.runtimePaths,
      reapMarkedDescendantsFn: this.reapMarkedDescendantsFn,
      userConfirmedRecoveryOverride,
    }).catch(() => ({ canRelease: false, reason: 'live_stop_probe_failed' }));
    if (rel?.canRelease) {
      let updatedAttempt = { ...attempt, executionStopState: 'confirmed_stopped' };
      if (attempt.executionId && attempt.stepId && attempt.participantId) {
        updatedAttempt = await this.store.writeAttemptLedger(
          run.id,
          attempt.executionId,
          attempt.stepId,
          attempt.stepRunCount || 1,
          attempt.participantId,
          { executionStopState: 'confirmed_stopped' },
        );
      }
      // Once stop is positively confirmed and persisted, also release any matching `unverified_remote_active`
      // session lock owned by this exact attempt so subsequent dispatch does not fail with SESSION_LOCK_ACTIVE.
      if (attempt.sessionId && attempt.attemptId) {
        const lockPath = this.store.getSessionLockPath(provider, attempt.sessionId);
        const holder = await readJsonSafe(lockPath, null);
        if (
          holder?.state === 'unverified_remote_active' &&
          holder.runId === run.id &&
          holder.attemptId === attempt.attemptId &&
          holder.lockToken
        ) {
          await releaseAtomicLock(lockPath, holder.lockToken).catch(() => {});
        }
      }
      return updatedAttempt;
    }
    return attempt;
  }

  /**
   * Single authoritative per-dispatch attempt & ledger integrity gate (R1-1, R2-1, R2-2, R2-16):
   * Invoked BOTH at `executeWorkflow` entry AND right before EVERY step dispatch inside the while loop!
   *  1) Fails closed if ANY attempt ledger file is unreadable/corrupt (`attDiag.hasReadFailures`).
   *  2) Reconciles & blocks if ANY unsettled attempt across the run (incl. `precompact_sync` or other steps)
   *     still has `still_running`/`unverified` stop state.
   *  3) For `targetStep`, inspects ALL unsettled non-current attempts (NEVER shadowed by newer `repair-*`
   *     read-only attempts or newer `not_sent` attempts!) through unified `canReexecuteAttempt`.
   */
  async _assertCanDispatchStep(
    run,
    targetStep,
    { userConfirmedRecoveryOverride = false, currentExecutionId = '', isPreClaimEntry = false } = {},
  ) {
    const attDiag = await this.store.listRunAttemptsWithDiagnostics(run.id);
    if (attDiag.hasReadFailures) {
      const detail = attDiag.corruptFiles?.[0]?.error || attDiag.readError || 'corrupt_ledger';
      const e = new Error(
        `检测到尝试账本读取失败或损坏（${detail}），已按 Fail-Closed 拦截继续执行`,
      );
      e.preDispatchGate = isPreClaimEntry;
      e.code = 'ATTEMPT_LEDGER_CORRUPT';
      throw e;
    }

    const existingAttempts = attDiag.attempts;
    const implicitLegacyInterrupted =
      run.status === 'paused_interrupted' &&
      !run.activeExecutionId &&
      !run.lastExecutionId &&
      run.legacyStopVerified !== true &&
      existingAttempts.length === 0;
    if ((run.legacyStopUnverified || implicitLegacyInterrupted) && !userConfirmedRecoveryOverride) {
      const e = new Error('升级前运行/中断的旧单停机状态尚未确认，请先核查原对话并显式确认恢复');
      e.preDispatchGate = isPreClaimEntry;
      e.code = 'LEGACY_STOP_UNVERIFIED';
      throw e;
    }

    // 1) Cross-step / precompact_sync unverified-stop guard: NEVER advance while any prior attempt is still unverified!
    for (const att of existingAttempts) {
      if (att.executionId === currentExecutionId) continue;
      if (att.settlementState === 'committed_to_history' || att.settlementState === 'discarded_corrupt_round') continue;
      if (att.deliveryState === 'not_sent') continue;
      if (att.executionStopState === 'still_running' || att.executionStopState === 'unverified') {
        const reconciled = await this._reconcileAttemptStopState(run, att, {
          userConfirmedRecoveryOverride,
        });
        if (reconciled.executionStopState !== 'confirmed_stopped') {
          const e = new Error(
            `阶段「${att.stepId || '前置尝试'}」尚有未证实停机的历史尝试，已拦截派发以防并发副作用`,
          );
          e.preDispatchGate = isPreClaimEntry;
          e.errorCode = 'unverified_in_flight';
          throw e;
        }
      }
    }

    if (!targetStep) return { existingAttempts, confirmedRecoveryAttemptIds: [] };

    // Track committed attempt IDs & latest committed boundary per `(stepId, participantId)` via
    // immutable business settlement timestamps (`run.history.completedAt` / `committedAt` / `createdAt`, NEVER `updatedAt`! R2-3)
    const { latestByPid: latestCommittedByPid, committedAttemptIds } = computeLatestCommittedBoundary(
      run,
      existingAttempts,
      { stepId: targetStep.id, perParticipant: true },
    );

    // Persisted per-attempt recovery confirmation from a prior pre-dispatch pause (e.g. context_high /compact! R2-7)
    const persistedOverrideIds = new Set(
      run.pendingRecoveryOverride?.stepId === targetStep.id && Array.isArray(run.pendingRecoveryOverride?.attemptIds)
        ? run.pendingRecoveryOverride.attemptIds.filter(Boolean)
        : [],
    );
    const confirmedRecoveryAttemptIds = [];

    // 2) Target-step unsettled attempt check across ALL prior unsettled attempts (no shadowing by newer repair/not_sent batches!)
    const unsettledForStep = existingAttempts
      .filter(
        (a) =>
          a.stepId === targetStep.id &&
          a.executionId !== currentExecutionId &&
          a.settlementState !== 'committed_to_history' &&
          a.settlementState !== 'discarded_corrupt_round',
      )
      .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));

    for (const att of unsettledForStep) {
      // Pure read-only receipt-repair sub-attempt does not shadow or block once confirmed stopped
      const isRepairReadonly = isReadonlyReceiptRepairAttempt(att);
      const reconciled = await this._reconcileAttemptStopState(run, att, {
        userConfirmedRecoveryOverride: Boolean(
          userConfirmedRecoveryOverride || (att.attemptId && persistedOverrideIds.has(att.attemptId)),
        ),
      });
      if (reconciled.executionStopState === 'confirmed_stopped') {
        if (reconciled.attemptId && committedAttemptIds.has(reconciled.attemptId)) {
          continue;
        }
        const committedAfter = latestCommittedByPid.get(String(reconciled.participantId || ''));
        if (isAttemptSupersededBySettlement(reconciled, committedAfter)) {
          continue;
        }
      }
      if (isRepairReadonly && reconciled.executionStopState === 'confirmed_stopped') {
        continue;
      }
      if (reconciled.deliveryState === 'not_sent') {
        continue;
      }
      // For parallel_review partial-crash resume: already-submitted peer will be verified & recovered (or re-checked if unrecoverable)
      if (targetStep.kind === 'parallel_review' && reconciled.settlementState === 'turn_completed_pending_publish') {
        continue;
      }
      const hasOverrideForAttempt = Boolean(
        userConfirmedRecoveryOverride || (reconciled.attemptId && persistedOverrideIds.has(reconciled.attemptId)),
      );
      const gate = canReexecuteAttempt(reconciled, 'manual_resume', {
        userConfirmedRecoveryOverride: hasOverrideForAttempt,
      });
      if (!gate.allowed) {
        const e = new Error(gate.reason);
        e.preDispatchGate = isPreClaimEntry;
        e.errorCode = gate.code;
        // Surface the exact blocking attempt so pause UI builds `complete_receipt_only` from the real blocked attempt (R2-6)!
        e.blockedAttempt = {
          attemptId: reconciled.attemptId || '',
          stepId: reconciled.stepId || targetStep.id,
          stepKind: reconciled.stepKind || targetStep.kind,
          participantId: reconciled.participantId || '',
          workCompletedEvidence: reconciled.workCompletedEvidence === true,
          executionStopState: reconciled.executionStopState || 'unverified',
          effectiveWritePolicy: reconciled.effectiveWritePolicy || targetStep.writePolicy || 'read-only',
        };
        throw e;
      }
      if (hasOverrideForAttempt && reconciled.executionStopState === 'confirmed_stopped' && reconciled.attemptId) {
        confirmedRecoveryAttemptIds.push(reconciled.attemptId);
      }
    }
    return { existingAttempts, confirmedRecoveryAttemptIds };
  }
}

export function applyRunnerTurnMethods(TargetClass) {
  const descs = Object.getOwnPropertyDescriptors(RunnerTurnMixin.prototype);
  delete descs.constructor;
  Object.defineProperties(TargetClass.prototype, descs);
}
