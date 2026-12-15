import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_RUNTIME_PATHS,
  resolveRuntimePaths,
  ensureDir,
  readJsonSafe,
  writeJsonAtomic,
  writeJsonExclusiveAtomic,
  resolveSafeChildJsonPath,
  resolveCodexExe,
  resolveAgentApiBin,
  fetchAgyConversationsFromLS,
  callAgyConversationService,
} from './paths.mjs';
import {
  ReviewHubStore,
  ReviewHubRunner,
  applyRunPatch,
  markRunAsInterrupted,
  recoverInterruptedRunsInStore,
  verifyFilesystemSupportsAtomicLink,
  sanitizePublicError,
} from './engine.mjs';
import { analyzeWorkspaceImpact, summarizeImpactForRun } from './coupling.mjs';
import {
  runEndpointTurn,
  sendAgyStopNotice,
  isProcessAliveWithFingerprint,
  getProcessFingerprint,
} from './providers.mjs';
import { retryCleanupTask, dismissCleanupTask, cleanupAgyConversationsSafely } from './cleanup.mjs';
import {
  readSoundNotifySettings,
  classifyReviewHubSoundEvent,
  playNotificationSound,
} from './sound-notify.mjs';
import {
  readHotReloadStamp,
  resolveHotReloadPollMs,
  HOT_RELOAD_EXIT_CODE,
} from './hot-reload-stamp.mjs';
import { executeDirectChatTurn } from './direct-chat.mjs';

const SELF_SCRIPT = fileURLToPath(import.meta.url);
const PLUGIN_ROOT = path.resolve(process.env.REVIEW_HUB_PLUGIN_ROOT || path.join(path.dirname(SELF_SCRIPT), '..'));
const isSupervised = process.env.REVIEW_HUB_SUPERVISED === '1';
const loadedCodeStamp = readHotReloadStamp(PLUGIN_ROOT, SELF_SCRIPT);
const hotReloadPollMs = resolveHotReloadPollMs(2000);

const rp = resolveRuntimePaths(DEFAULT_RUNTIME_PATHS);
const store = new ReviewHubStore(rp);
const runner = new ReviewHubRunner({
  store,
  runTurn: runEndpointTurn,
  notifyAgyStop: sendAgyStopNotice,
});

const startedAt = new Date().toISOString();
let myProcessFingerprint = null;
let lastLsRefreshAt = 0;
let lsCacheRefreshInFlight = null;
let lsCacheRefreshDebounceTimer = null;
let lsCacheDirtyAfterCleanup = false;
let pollingCommands = false;
let inFlightCommandCount = 0;
let pendingHotReload = false;
let hotReloadExiting = false;

function checkHotReload({ allowBeforePoll = false } = {}) {
  if (!isSupervised || hotReloadExiting) return false;
  const latestStamp = readHotReloadStamp(PLUGIN_ROOT, SELF_SCRIPT);
  if (latestStamp && latestStamp !== loadedCodeStamp) {
    pendingHotReload = true;
  }
  if (!pendingHotReload) return false;
  const isIdle =
    (allowBeforePoll || !pollingCommands) &&
    inFlightCommandCount === 0 &&
    runner.activeControllers.size === 0 &&
    runner.drainingRuns.size === 0;
  if (!isIdle) return false;

  hotReloadExiting = true;
  process.stderr.write(
    '[review-hub-orchestrator] code update detected while idle; exiting cleanly for supervised hot-reload\n',
  );
  setImmediate(() => process.exit(HOT_RELOAD_EXIT_CODE));
  return true;
}

// Background non-blocking actions dispatched concurrently per-run/cleanup so slow network/pagination work
// (e.g. Run A's `retry_pending_public_copies`) NEVER stalls global `pollCommands` or Run B's `stop_run` (R2-4)!
const BACKGROUND_DISPATCH_ACTIONS = new Set([
  'cleanup_conversations',
  'retry_cleanup_task',
  'dismiss_cleanup_task',
  'retry_pending_public_copies',
  'query_conversation_status',
  'direct_chat_participant',
]);

async function writeHeartbeat() {
  const [codexExe, agentApiBin] = await Promise.all([
    resolveCodexExe(rp),
    resolveAgentApiBin(rp),
  ]);
  await writeJsonAtomic(rp.heartbeatPath, {
    pid: process.pid,
    supervisorPid: isSupervised ? process.ppid : null,
    supervised: isSupervised,
    pendingHotReload,
    startedAt,
    updatedAt: new Date().toISOString(),
    updatedAtMs: Date.now(),
    hasLsEnv: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN),
    agentApiBin,
    codexExe,
    activeRunIds: Array.from(runner.activeControllers.keys()),
  }).catch(() => {});
}

async function runLsCacheRefreshNow() {
  if (lsCacheRefreshInFlight) return lsCacheRefreshInFlight;
  lsCacheRefreshInFlight = (async () => {
    lastLsRefreshAt = Date.now();
    const fresh = await fetchAgyConversationsFromLS(5000, rp);
    if (fresh) {
      await writeJsonAtomic(rp.lsCachePath, fresh).catch(() => {});
    }
  })()
    .catch(() => {})
    .finally(() => {
      lsCacheRefreshInFlight = null;
    });
  return lsCacheRefreshInFlight;
}

async function refreshLsCacheIfDue() {
  const now = Date.now();
  if (now - lastLsRefreshAt < 20_000) return;
  await runLsCacheRefreshNow();
}

/**
 * Coalesced non-blocking LS cache refresh triggered after conversation cleanup (R2-10):
 * Uses a trailing debounce (> 2x the 500ms command poll interval) plus batch-end gating so multi-item
 * cleanups trigger at most ONE background refresh instead of re-scanning on every item!
 */
function scheduleLsCacheRefresh(delayMs = 1200) {
  if (lsCacheRefreshDebounceTimer) clearTimeout(lsCacheRefreshDebounceTimer);
  lsCacheRefreshDebounceTimer = setTimeout(() => {
    lsCacheRefreshDebounceTimer = null;
    lsCacheDirtyAfterCleanup = false;
    void runLsCacheRefreshNow();
  }, delayMs);
}

/**
 * Truly immutable command terminal result publish (R2-1, R2-25):
 * Validates `cmdId` against path traversal and uses `writeJsonExclusiveAtomic` (`fs.link`)
 * so an existing terminal result can NEVER be overwritten!
 */
async function writeImmutableCommandResult(cmdId, result) {
  if (!cmdId) return { written: false };
  const { cleanId, filePath: resPath } = resolveSafeChildJsonPath(rp.commandResultsDir, cmdId, { label: 'cmdId' });
  await ensureDir(rp.commandResultsDir);
  return writeJsonExclusiveAtomic(resPath, {
    cmdId: cleanId,
    completedAt: new Date().toISOString(),
    completedAtMs: Date.now(),
    ...result,
  });
}

async function gcOldCommandResults() {
  let files = [];
  try {
    files = (await fs.readdir(rp.commandResultsDir)).filter((f) => f.endsWith('.json'));
  } catch {
    return;
  }
  const entries = [];
  for (const f of files) {
    const full = path.join(rp.commandResultsDir, f);
    const st = await fs.stat(full).catch(() => null);
    if (st) entries.push({ full, mtimeMs: st.mtimeMs });
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const cutoff = Date.now() - 24 * 60 * 60_000;
  for (let i = 0; i < entries.length; i++) {
    if (i >= 500 || entries[i].mtimeMs < cutoff) {
      await fs.unlink(entries[i].full).catch(() => {});
    }
  }
}

/**
 * Cold-start claimed-command reconciliation (R2-22, R2-29):
 * Verifies claimant process liveness BEFORE recovering any claimed command so a second live orchestrator
 * instance NEVER fails a command actively being processed by the first instance!
 */
async function recoverClaimedCommands() {
  await ensureDir(rp.commandsClaimedDir);
  let files = [];
  try {
    files = (await fs.readdir(rp.commandsClaimedDir)).filter((f) => f.endsWith('.json'));
  } catch {
    return;
  }
  for (const f of files) {
    const claimedPath = path.join(rp.commandsClaimedDir, f);
    const cmd = await readJsonSafe(claimedPath, null);
    const cmdId = cmd?.id || f.replace(/\.json$/, '');
    const resPath = path.join(rp.commandResultsDir, `${cmdId}.json`);
    const existingRes = await readJsonSafe(resPath, null);
    if (existingRes) {
      await fs.unlink(claimedPath).catch(() => {});
      continue;
    }
    // Check claimant liveness (R2-22): only recover commands whose claimant is positively dead!
    if (cmd?.claimant?.pid) {
      const aliveRes = await isProcessAliveWithFingerprint(cmd.claimant);
      if (aliveRes.alive || aliveRes.identityStatus !== 'exited') {
        continue;
      }
    } else if (cmd?.claimedAtMs && Date.now() - cmd.claimedAtMs < 30_000) {
      // Legacy claimed file without claimant fingerprint that was just touched -> avoid clobbering active peer
      continue;
    }
    await writeImmutableCommandResult(cmdId, {
      ok: false,
      status: 'unconfirmed',
      error: '原持令后台编排器已异常退出，请刷新确认当前状态',
    }).catch(() => {});
    await fs.unlink(claimedPath).catch(() => {});
  }
}

const lastNotifiedRunKey = new Map();
async function notifyRunSettledSound(runId) {
  if (!runId) return;
  try {
    const latest = await store.getRun(runId);
    const kind = classifyReviewHubSoundEvent(latest);
    if (!kind) return;
    const key = `${runId}:${latest.version || 0}:${latest.status}`;
    if (lastNotifiedRunKey.get(runId) === key) return;
    const cfg = await readSoundNotifySettings(rp);
    if (!cfg.enabled) return;
    lastNotifiedRunKey.set(runId, key);
    playNotificationSound({ kind, soundFile: cfg.soundFile, gainDb: cfg.gainDb, runtimePaths: rp });
  } catch {
    // Non-fatal desktop notification sound.
  }
}

function launchWorkflowBackground(runId, opts = {}, { onClaimedStart = null, onPreDispatchError = null } = {}) {
  let claimed = false;
  let shouldNotifyOnExit = false;
  const task = (async () => {
    try {
      await runner.executeWorkflow(runId, {
        ...opts,
        onClaimedStart: async (info) => {
          claimed = true;
          shouldNotifyOnExit = true;
          void writeHeartbeat();
          await onClaimedStart?.(info);
        },
      });
    } catch (err) {
      if (!claimed && (err?.preDispatchGate || err?.code === 'RUN_LOCK_ACTIVE' || err?.code === 'VERSION_CONFLICT')) {
        // Rejected BEFORE taking ownership (duplicate start / lock active / version conflict / gate block):
        // - If interactive caller awaits `onPreDispatchError`, report synchronously without touching existing state.
        // - If fire-and-forget auto-continuation (pass_gate / accept_frozen_review) hit a pre-dispatch safety gate,
        //   surface the exact reason & recovery actions onto the run so UI isn't stranded on bare `paused_step` (R2-5)!
        if (onPreDispatchError) {
          await onPreDispatchError(err);
        } else if (err?.preDispatchGate && err?.code !== 'RUN_LOCK_ACTIVE' && err?.code !== 'VERSION_CONFLICT') {
          await runner.persistPreDispatchGatePause(runId, err);
          shouldNotifyOnExit = true;
        }
        return;
      }
      if (!claimed && onPreDispatchError) {
        await onPreDispatchError(err);
      }
      if (err?.code === 'RUN_LOCK_ACTIVE') return;
      shouldNotifyOnExit = true;

      const cur = await store.getRun(runId);
      const isPreDispatch = Boolean(err?.preDispatchGate);
      // Redact blind-review errors whenever current step is an unsettled parallel_review (even if concurrently paused! R1-6)
      const curStep = cur?.steps?.[cur.currentStepIndex];
      const blind = !isPreDispatch && curStep?.kind === 'parallel_review';
      const { publicMessage } = sanitizePublicError(err, { blindReviewInFlight: blind });
      await store
        .mutateRun(runId, (r) => {
          // Guard against clobbering a newer live execution generation (R2-14)
          if (r.status === 'running' && runner.isRunning(runId)) return;
          r.status = isPreDispatch ? 'paused_interrupted' : 'error';
          r.activeExecutionId = null;
          r.pauseReason = publicMessage;
          r.statusMessage = isPreDispatch ? `暂未恢复：${publicMessage}` : `执行出错：${publicMessage}`;
          r.logs = [
            ...(r.logs || []).slice(-80),
            { at: new Date().toISOString(), text: isPreDispatch ? `⏸ ${publicMessage}` : `❌ ${publicMessage}` },
          ];
        })
        .catch(() => {});
    } finally {
      if (claimed) void writeHeartbeat();
      if (shouldNotifyOnExit) await notifyRunSettledSound(runId);
      checkHotReload();
    }
  })();
  task.catch(() => {});
}

async function handleClaimedCommand(claimedPath) {
  inFlightCommandCount += 1;
  try {
    await handleClaimedCommandInner(claimedPath);
  } finally {
    inFlightCommandCount = Math.max(0, inFlightCommandCount - 1);
    checkHotReload();
  }
}

async function handleClaimedCommandInner(claimedPath) {
  const cmd = await readJsonSafe(claimedPath, null);
  if (!cmd?.action || !cmd?.id) {
    await fs.unlink(claimedPath).catch(() => {});
    return;
  }
  const { id: cmdId, action, runId, payload = {} } = cmd;

  // Strict command idempotency guard (R2-25): if an immutable terminal result ALREADY exists for `cmdId`, NEVER re-execute!
  try {
    const { filePath: existingResPath } = resolveSafeChildJsonPath(rp.commandResultsDir, cmdId, { label: 'cmdId' });
    const existingRes = await readJsonSafe(existingResPath, null);
    if (existingRes) {
      await fs.unlink(claimedPath).catch(() => {});
      return;
    }
  } catch {
    await fs.unlink(claimedPath).catch(() => {});
    return;
  }

  try {
    if (action === 'direct_chat_participant') {
      const targetPid = String(payload.participantId || '').trim();
      const blindSafeWake = Boolean(payload.blindSafeWake);
      if (blindSafeWake || runner.hasActiveAgyTurn(runId, targetPid)) {
        const nudgeRes = await runner.nudgeActiveAgyTurn(runId, targetPid, {
          message: String(payload.message || ''),
          blindSafeWake,
        });
        await writeImmutableCommandResult(cmdId, {
          ok: true,
          action: 'direct_chat_participant',
          mode: 'live_nudge',
          blindSafeWake: nudgeRes.blindSafeWake,
          runId,
          participantId: targetPid,
          provider: 'agy',
          sessionId: nudgeRes.sessionId,
          writePolicy: 'inherit',
          replyText: '',
        });
        return;
      }
      const chatRes = await executeDirectChatTurn({
        store,
        runId,
        pid: targetPid,
        message: String(payload.message || ''),
        allowWrite: Boolean(payload.allowWrite),
        runtimePaths: rp,
        runTurnFn: runEndpointTurn,
      });
      await writeImmutableCommandResult(cmdId, {
        ok: true,
        action: 'direct_chat_participant',
        mode: 'direct_turn',
        runId,
        participantId: targetPid,
        provider: chatRes.provider,
        sessionId: chatRes.sessionId,
        writePolicy: chatRes.writePolicy,
        replyText: chatRes.replyText,
      });
      return;
    }

    if (action === 'query_conversation_status') {
      const targetConvId = String(payload.conversationId || '').trim();
      if (!targetConvId) {
        await writeImmutableCommandResult(cmdId, { ok: false, error: '缺少 conversationId' });
        return;
      }
      const convRes = await callAgyConversationService(
        'GetConversation',
        { conversationId: targetConvId },
        1200,
        rp,
      ).catch(() => ({ ok: false, error: 'LS_UNREACHABLE' }));
      if (convRes?.ok) {
        const conv = convRes.data?.conversation || convRes.data || {};
        await writeImmutableCommandResult(cmdId, {
          ok: true,
          conversationId: targetConvId,
          archived: Boolean(conv?.annotations?.archived ?? conv?.archived),
        });
      } else {
        await writeImmutableCommandResult(cmdId, {
          ok: false,
          conversationId: targetConvId,
          error: convRes?.error || 'GET_CONVERSATION_FAILED',
        });
      }
      return;
    }

    if (action === 'cleanup_conversations') {
      const convAction = payload.action === 'delete' ? 'delete' : 'archive';
      const agyIds = Array.isArray(payload.agyIds) ? payload.agyIds.filter(Boolean) : [];
      const res = await cleanupAgyConversationsSafely({
        store,
        action: convAction,
        agyIds,
        currentConversationId: payload.currentConversationId || null,
        runtimePaths: rp,
      });
      // Publish confirmed per-item cleanup receipt IMMEDIATELY; refresh LS cache asynchronously once per batch (R2-10)!
      await writeImmutableCommandResult(cmdId, {
        ok: res.failedIds.length === 0,
        archivedCount: res.archivedCount,
        deletedCount: res.deletedCount,
        archivedIds: res.archivedIds || [],
        deletedIds: res.deletedIds || [],
        failedIds: res.failedIds,
        protectedIds: res.protectedIds,
        warnings: res.warnings,
      });
      if ((res.archivedCount || 0) > 0 || (res.deletedCount || 0) > 0) {
        lsCacheDirtyAfterCleanup = true;
      }
      if (payload.refreshCacheAfter !== false && lsCacheDirtyAfterCleanup) {
        scheduleLsCacheRefresh(1200);
      }
      return;
    }

    if (action === 'retry_cleanup_task') {
      const res = await retryCleanupTask({
        taskId: payload.taskId,
        store,
        currentConversationId: payload.currentConversationId || null,
        runtimePaths: rp,
      });
      await writeImmutableCommandResult(cmdId, { ok: true, result: res });
      return;
    }

    if (action === 'dismiss_cleanup_task') {
      const res = await dismissCleanupTask({
        taskId: payload.taskId,
        store,
        runtimePaths: rp,
      });
      await writeImmutableCommandResult(cmdId, { ok: true, result: res });
      return;
    }

    if (!runId) {
      await writeImmutableCommandResult(cmdId, { ok: false, error: '缺少 runId' });
      return;
    }

    if (action === 'stop_run') {
      const expectedExecId = payload.expectedExecutionId ? String(payload.expectedExecutionId).trim() : null;
      const activeEntry = runner.activeControllers.get(runId) || null;
      const run = await store.getRun(runId);

      // Strict generation fencing (R2-14): late stop command for an older executionId MUST NOT touch the newer live run!
      if (expectedExecId) {
        const liveExecId = activeEntry?.executionId || run?.activeExecutionId || null;
        if (!liveExecId || liveExecId !== expectedExecId) {
          await writeImmutableCommandResult(cmdId, {
            ok: false,
            code: 'EXECUTION_ID_MISMATCH',
            error: '目标执行代次已变更或已结束，已忽略过期的急停请求',
            runId,
          });
          return;
        }
      }

      // Cross-instance ownership check (R2-23): NEVER fake stop success when ANOTHER live orchestrator owns `run-*.lock`!
      if (!activeEntry) {
        const runLock = await readJsonSafe(store.getRunLockPath(runId), null);
        if (runLock?.pid && runLock.pid !== process.pid) {
          const holderAlive = await isProcessAliveWithFingerprint(runLock);
          if (holderAlive.alive || holderAlive.identityStatus !== 'exited') {
            await writeImmutableCommandResult(cmdId, {
              ok: false,
              code: 'STOP_HELD_BY_OTHER_INSTANCE',
              error: '该工单当前由另一存活的后台编排器实例执行，本实例无本地控制器，无法越权代签急停成功',
              runId,
            });
            return;
          }
        }
      }

      const activeAgyTargets = runner.getActiveAgyTargets(runId);
      const stoppedLocal = runner.stopRun(runId, expectedExecId);
      if (expectedExecId && activeEntry && !stoppedLocal) {
        await writeImmutableCommandResult(cmdId, {
          ok: false,
          code: 'EXECUTION_ID_MISMATCH',
          error: '急停信号代次不匹配，已忽略过期指令',
          runId,
        });
        return;
      }

      let stopMutationOutcome = { applied: false, alreadyTerminal: false, mismatch: false, status: run?.status || '' };
      if (run && (run.status === 'running' || String(run.status || '').startsWith('running_'))) {
        const stopAttempts = await store.listRunAttempts(runId).catch(() => []);
        await store
          .mutateRun(runId, (cur) => {
            const isRunningNow = cur.status === 'running' || String(cur.status || '').startsWith('running_');
            if (!isRunningNow) {
              stopMutationOutcome = { applied: false, alreadyTerminal: true, mismatch: false, status: cur.status };
              return;
            }
            if (expectedExecId && cur.activeExecutionId !== expectedExecId) {
              stopMutationOutcome = { applied: false, alreadyTerminal: false, mismatch: true, status: cur.status };
              return;
            }
            const curStepId = cur.steps?.[cur.currentStepIndex || 0]?.id || '';
            const matched = runner._selectBlockedAttemptForPause(null, stopAttempts, curStepId);
            markRunAsInterrupted(cur, {
              source: 'manual_stop',
              sourceAttempt: matched || null,
            });
            stopMutationOutcome = { applied: true, alreadyTerminal: false, mismatch: false, status: cur.status };
          })
          .catch(() => {});
      } else if (run) {
        stopMutationOutcome = { applied: false, alreadyTerminal: true, mismatch: false, status: run.status };
      }
      if (stopMutationOutcome.mismatch) {
        await writeImmutableCommandResult(cmdId, {
          ok: false,
          code: 'EXECUTION_ID_MISMATCH',
          error: '急停信号代次不匹配，已忽略过期指令',
          runId,
        });
        return;
      }
      if (stopMutationOutcome.applied && (activeAgyTargets.length > 0 || (run && run.status === 'running'))) {
        runner.sendStopNoticesForRun(runId, { activeAgyTargets, run }).catch(() => {});
      }
      await writeImmutableCommandResult(cmdId, {
        ok: true,
        action: 'stop_run',
        runId,
        ...(stopMutationOutcome.alreadyTerminal
          ? { alreadyTerminal: true, status: stopMutationOutcome.status }
          : {}),
      });
      return;
    }

    if (action === 'update_run_patch') {
      const updated = await store.mutateRun(
        runId,
        (cur) =>
          applyRunPatch(cur, payload, {
            currentConversationId: payload.currentConversationId || null,
            isRunning: runner.isRunning(runId),
          }),
        {
          expectedVersion: typeof payload.expectedVersion === 'number' ? payload.expectedVersion : null,
          explicitLegacyPermissionUpgrade: Boolean(payload.explicitLegacyPermissionUpgrade),
          validate: Boolean(payload.steps || payload.participants),
        },
      );
      await writeImmutableCommandResult(cmdId, { ok: true, version: updated.version, runId });
      return;
    }

    if (action === 'delete_run') {
      const delRes = await store.deleteRunSafely(runId, {
        expectedVersion: typeof payload.expectedVersion === 'number' ? payload.expectedVersion : null,
        requireExpectedVersion: true,
        removeArtifacts: true,
        reason: 'delete',
        isActiveInProcess: runner.isRunning(runId),
      });
      await writeImmutableCommandResult(cmdId, { ok: delRes.deleted, ...delRes });
      return;
    }

    if (action === 'analyze_impact_patch') {
      const cur = await store.getRun(runId);
      if (!cur) throw new Error(`工单不存在：${runId}`);
      const impact = await analyzeWorkspaceImpact(cur.workspacePath);
      const updated = await store.mutateRun(runId, (r) => {
        r.lastImpact = summarizeImpactForRun(impact);
      });
      await writeImmutableCommandResult(cmdId, { ok: true, version: updated.version, markdown: impact.markdown });
      return;
    }

    if (action === 'pass_gate') {
      // Await atomic version & gate commit BEFORE publishing terminal ack (R1-6, R2-24)!
      const { updated, shouldContinue } = await runner.passGateAtomic(runId, {
        expectedVersion: typeof payload.expectedVersion === 'number' ? payload.expectedVersion : null,
        gateStepId: payload.gateStepId || '',
        userDecisionNote: typeof payload.userDecisionNote === 'string' ? payload.userDecisionNote : '',
      });
      await writeImmutableCommandResult(cmdId, {
        ok: true,
        accepted: true,
        action: 'pass_gate',
        version: updated.version,
        runId,
      });
      if (shouldContinue) {
        launchWorkflowBackground(runId, { expectedVersion: updated.version });
      }
      return;
    }

    if (action === 'accept_frozen_review') {
      // Single-entry atomic settlement for "沿用冻结评审结论" (R2-2)
      const { updated, shouldContinue } = await runner.acceptFrozenReviewAtomic(runId, {
        expectedVersion: typeof payload.expectedVersion === 'number' ? payload.expectedVersion : null,
        stepId: payload.stepId || '',
        reviewInputManifestId: payload.reviewInputManifestId || '',
        userDecisionNote: typeof payload.userDecisionNote === 'string' ? payload.userDecisionNote : '',
      });
      await writeImmutableCommandResult(cmdId, {
        ok: true,
        accepted: true,
        action: 'accept_frozen_review',
        version: updated.version,
        runId,
      });
      if (shouldContinue) {
        launchWorkflowBackground(runId, { expectedVersion: updated.version });
      }
      return;
    }

    if (action === 'retry_pending_public_copies') {
      // Production user-invocable retry for deferred Zone C public copies & ledger settlements (R1-2, R2-2, R2-6)!
      const res = await runner.retryPendingPublicCopies(runId, {
        manifestId: payload.manifestId ? String(payload.manifestId) : '',
      });
      const errSummary = [
        ...(res.failures || []).map((f) => `${f.pid}: ${f.error}`),
        ...(res.ledgerFailures || []).map((f) => `账本(${f.key}): ${f.error}`),
      ].join('；');
      await writeImmutableCommandResult(cmdId, {
        ok: res.ok,
        accepted: true,
        action: 'retry_pending_public_copies',
        written: res.written,
        settledLedgers: res.settledLedgers,
        remaining: res.remaining,
        remainingLedgers: res.remainingLedgers,
        version: res.run?.version,
        runId,
        ...(res.ok ? {} : { error: errSummary || '补写失败' }),
      });
      return;
    }

    if (action === 'complete_receipt_only') {
      // Await eligibility + lock + version claim BEFORE publishing terminal ack (R1-6, R2-24)!
      let ackWritten = false;
      const claimPromise = new Promise((resolve, reject) => {
        const repairTask = runner.completeReceiptOnly(runId, {
          expectedVersion: typeof payload.expectedVersion === 'number' ? payload.expectedVersion : null,
          sourceAttemptId: payload.sourceAttemptId || '',
          userDecisionNote: typeof payload.userDecisionNote === 'string' ? payload.userDecisionNote : '',
          cmdId,
          autoContinue: true,
          onClaimed: async (info) => {
            ackWritten = true;
            await writeImmutableCommandResult(cmdId, {
              ok: true,
              accepted: true,
              action: 'complete_receipt_only',
              version: info.version,
              runId,
            });
            resolve(info);
          },
        });
        repairTask
          .then(async (settled) => {
            if (!ackWritten) {
              ackWritten = true;
              await writeImmutableCommandResult(cmdId, {
                ok: true,
                accepted: true,
                action: 'complete_receipt_only',
                version: settled?.version,
                runId,
              });
              resolve(settled);
            }
            await notifyRunSettledSound(runId);
          })
          .catch(async (err) => {
            if (!ackWritten) {
              ackWritten = true;
              reject(err);
            } else {
              await notifyRunSettledSound(runId);
            }
            // Post-claim Tier 2 failure is already persisted inside `engine.mjs` under held `lockToken` (R1-4)!
          });
      });
      await claimPromise;
      return;
    }

    if (action === 'start_or_resume') {
      // Wait for any active drain to complete BEFORE running unified pre-dispatch validation & claim (R1-4)!
      if (runner.drainingRuns.has(runId)) {
        const drained = await runner.waitForDrain(runId, 4500);
        if (!drained) {
          throw new Error('工单仍在收尾释放锁中，请稍候片刻重试');
        }
      }
      const preStartCtrl = new AbortController();
      const execOpts = {
        expectedVersion: typeof payload.expectedVersion === 'number' ? payload.expectedVersion : null,
        forceSkipContextCheck: Boolean(payload.forceSkipContextCheck),
        userDecisionNote: typeof payload.userDecisionNote === 'string' ? payload.userDecisionNote : '',
        startFromStepIndex: typeof payload.startFromStepIndex === 'number' ? payload.startFromStepIndex : null,
        targetStepId: payload.targetStepId ? String(payload.targetStepId) : '',
        userConfirmedRecoveryOverride: Boolean(payload.userConfirmedRecoveryOverride),
        clearDesignerEscalation: Boolean(payload.clearDesignerEscalation),
        resetSlotSessionPid: payload.resetSlotSessionPid ? String(payload.resetSlotSessionPid) : '',
        discardCorruptReviewRound: Boolean(payload.discardCorruptReviewRound),
        discardManifestId: payload.discardManifestId ? String(payload.discardManifestId) : '',
        useEphemeralReadonlySession: Boolean(payload.useEphemeralReadonlySession),
        allowPromptOnlyReadonly: Boolean(payload.allowPromptOnlyReadonly),
        useManagedNewCodexThread: Boolean(payload.useManagedNewCodexThread),
        skipPreReviewCheckOnce: Boolean(payload.skipPreReviewCheckOnce),
        targetParticipantId: payload.targetParticipantId || null,
        preStartSignal: preStartCtrl.signal,
      };
      // Wait for initial lock + version + preDispatchGate claim BEFORE acking `ok: true` (R1-4, R2-21, R2-24, R2-33)!
      // On 6s timeout, abort `preStartCtrl` and wait for `executeWorkflow` to confirm either cancellation or claim,
      // NEVER writing an immutable `ok: false` while a writable run still launches in background!
      await new Promise((resolve, reject) => {
        let settled = false;
        const capTimer = setTimeout(() => {
          if (!settled) {
            preStartCtrl.abort();
          }
        }, 6000);
        launchWorkflowBackground(runId, execOpts, {
          onClaimedStart: async (info) => {
            if (settled) return;
            settled = true;
            clearTimeout(capTimer);
            await writeImmutableCommandResult(cmdId, {
              ok: true,
              accepted: true,
              action: 'start_or_resume',
              executionId: info.executionId,
              version: info.version,
              runId,
            });
            resolve();
          },
          onPreDispatchError: async (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(capTimer);
            reject(err);
          },
        });
      });
      return;
    }

    await writeImmutableCommandResult(cmdId, { ok: false, error: `未知指令：${action}` });
  } catch (err) {
    await writeImmutableCommandResult(cmdId, {
      ok: false,
      code: err?.code || 'COMMAND_ERROR',
      error: err?.message || String(err),
    }).catch(() => {});
  } finally {
    await fs.unlink(claimedPath).catch(() => {});
  }
}

async function pollCommands() {
  if (pollingCommands || hotReloadExiting) return;
  if (checkHotReload({ allowBeforePoll: true })) return;
  pollingCommands = true;
  try {
    await ensureDir(rp.commandsDir);
    await ensureDir(rp.commandsClaimedDir);
    let files = [];
    try {
      files = (await fs.readdir(rp.commandsDir)).filter((f) => f.endsWith('.json')).sort();
    } catch {
      return;
    }
    for (const f of files) {
      const src = path.join(rp.commandsDir, f);
      const dst = path.join(rp.commandsClaimedDir, f);
      try {
        await fs.rename(src, dst);
      } catch {
        continue;
      }
      // Stamp claimant fingerprint on claimed file so a second orchestrator never mis-recovers our active command (R2-22)!
      const peek = await readJsonSafe(dst, null);
      if (peek && typeof peek === 'object') {
        await writeJsonAtomic(dst, {
          ...peek,
          claimedAtMs: Date.now(),
          claimant: {
            pid: process.pid,
            processStartTimeMs: myProcessFingerprint?.processStartTimeMs || Date.now(),
            exePath: myProcessFingerprint?.exePath || process.execPath,
          },
        }).catch(() => {});
      }
      if (BACKGROUND_DISPATCH_ACTIONS.has(peek?.action)) {
        handleClaimedCommand(dst).catch(() => {});
      } else {
        await handleClaimedCommand(dst);
      }
    }
  } finally {
    pollingCommands = false;
  }
}

async function main() {
  await ensureDir(rp.stateDir);
  const linkCheck = await verifyFilesystemSupportsAtomicLink(rp.locksDir);
  if (!linkCheck.supported) {
    process.stderr.write(`[review-hub-orchestrator] fatal: ${linkCheck.error}\n`);
    process.exit(2);
  }
  await ensureDir(rp.commandsDir);
  await ensureDir(rp.commandsClaimedDir);
  await ensureDir(rp.commandResultsDir);
  myProcessFingerprint = await getProcessFingerprint(process.pid).catch(() => null);
  await recoverClaimedCommands();
  await recoverInterruptedRunsInStore(store);
  await writeHeartbeat();
  await refreshLsCacheIfDue();

  setInterval(() => {
    writeHeartbeat().catch(() => {});
    refreshLsCacheIfDue().catch(() => {});
  }, 4000);

  setInterval(() => {
    pollCommands().catch(() => {});
  }, 500);

  if (isSupervised) {
    setInterval(() => {
      checkHotReload();
    }, hotReloadPollMs);
  }

  setInterval(() => {
    gcOldCommandResults().catch(() => {});
  }, 15 * 60_000);
}

async function gracefulShutdown(reason) {
  const stoppedIds = runner.stopAll();
  if (stoppedIds.length > 0) {
    process.stderr.write(`[review-hub-orchestrator] ${reason}: aborted ${stoppedIds.length} active run(s)\n`);
  }
  await new Promise((r) => setTimeout(r, 400));
  process.exit(0);
}

process.on('SIGINT', () => { gracefulShutdown('SIGINT'); });
process.on('SIGTERM', () => { gracefulShutdown('SIGTERM'); });
process.on('SIGHUP', () => { gracefulShutdown('SIGHUP'); });
process.on('uncaughtException', (err) => {
  runner.stopAll();
  process.stderr.write(`[review-hub-orchestrator] uncaughtException: ${err?.stack || err}\n`);
  process.exit(1);
});

main().catch((err) => {
  runner.stopAll();
  process.stderr.write(`[review-hub-orchestrator] fatal: ${err?.stack || err}\n`);
  process.exit(1);
});
