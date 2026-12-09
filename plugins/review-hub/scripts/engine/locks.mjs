import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  DEFAULT_RUNTIME_PATHS,
  resolveRuntimePaths,
  readJsonSafe,
  ensureDir,
} from '../paths.mjs';
import {
  inspectAgyTurnState,
  hasFreshValidJsonFile,
  resolveEffectiveAgyBgTasksEvidence,
} from '../context-tail.mjs';
import {
  isAgyTerminalState,
  queryAgyRunState,
  getProcessFingerprint,
  isProcessAliveWithFingerprint,
  reapMarkedDescendants,
  probeCodexTurnTerminalState,
} from '../providers.mjs';

export function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function sha256Hex(bufOrStr) {
  return crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

export function makeLockFileName(prefix, key) {
  const safe = String(key || 'x').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 96);
  return `${prefix}-${safe}.lock`;
}

// =============================================================================
// 1. Atomic Lock Primitive (write+fsync -> fs.link, ZERO empty-lock window, R2-51)
// =============================================================================

let cachedCurrentProcFp = null;
async function getCurrentProcessFingerprint() {
  if (!cachedCurrentProcFp) {
    const fp = await getProcessFingerprint(process.pid);
    cachedCurrentProcFp = {
      pid: process.pid,
      processStartTimeMs: fp?.processStartTimeMs || Date.now(),
      exePath: fp?.exePath || process.execPath,
    };
  }
  return cachedCurrentProcFp;
}

/**
 * Verifies the target state directory resides on a filesystem supporting atomic `fs.link`.
 * Fails fast on exotic filesystems (e.g. FAT32) instead of falling back to unsafe timeout locks (R2-51).
 */
export async function verifyFilesystemSupportsAtomicLink(dir) {
  await ensureDir(dir);
  const probeSrc = path.join(dir, `.rh-link-probe-${process.pid}-${Date.now()}.tmp`);
  const probeDst = path.join(dir, `.rh-link-probe-${process.pid}-${Date.now()}.dst`);
  try {
    await fs.writeFile(probeSrc, 'ok', 'utf8');
    await fs.link(probeSrc, probeDst);
    return { supported: true };
  } catch (err) {
    if (err?.code === 'ENOTSUP' || err?.code === 'EXDEV' || err?.code === 'EOPNOTSUPP' || err?.code === 'EINVAL') {
      return {
        supported: false,
        code: err.code,
        error: `状态目录 ${dir} 所在磁盘不支持原子硬链接（${err.code}），请将状态目录置于本地 NTFS / APFS / ext4 磁盘`,
      };
    }
    return { supported: true };
  } finally {
    await fs.unlink(probeDst).catch(() => {});
    await fs.unlink(probeSrc).catch(() => {});
  }
}

/**
 * Atomically publishes a lock file with complete holder identity (`write + fsync -> fs.link`).
 * The moment `lockPath` appears in the directory, 100% of its JSON payload is already flushed on disk.
 */
export async function acquireAtomicLock(lockPath, meta = {}) {
  await ensureDir(path.dirname(lockPath));
  const fp = await getCurrentProcessFingerprint();
  const lockToken = meta.lockToken || `lk-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const payload = {
    lockToken,
    owner: meta.owner || 'review-hub',
    pid: meta.pid ?? fp.pid,
    processStartTimeMs: meta.processStartTimeMs ?? fp.processStartTimeMs,
    exePath: meta.exePath ?? fp.exePath,
    acquiredAtMs: Date.now(),
    state: meta.state || 'active',
    runId: meta.runId || null,
    executionId: meta.executionId || null,
    attemptId: meta.attemptId || null,
    ...meta,
    lockToken,
  };

  const tmpPath = `${lockPath}.claim.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  let fh;
  try {
    fh = await fs.open(tmpPath, 'w', 0o600);
    await fh.writeFile(JSON.stringify(payload, null, 2), 'utf8');
    await fh.sync();
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
  await fh.close();

  try {
    await fs.link(tmpPath, lockPath);
    await fs.unlink(tmpPath).catch(() => {});
    return { ok: true, lockToken, payload };
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    if (err?.code === 'EEXIST') {
      const holder = await readJsonSafe(lockPath, null);
      return { ok: false, code: 'LOCKED', holder };
    }
    if (err?.code === 'ENOTSUP' || err?.code === 'EXDEV' || err?.code === 'EOPNOTSUPP') {
      return {
        ok: false,
        code: 'UNSUPPORTED_FS',
        error: `当前状态目录所在磁盘不支持原子硬链接锁（${err.code}），请更换至本地 NTFS/APFS/ext4 目录`,
      };
    }
    throw err;
  }
}

export async function releaseAtomicLock(lockPath, lockToken = null) {
  if (!lockPath) return false;
  if (lockToken) {
    const holder = await readJsonSafe(lockPath, null);
    if (!holder || !holder.lockToken || holder.lockToken !== lockToken) {
      return false; // Fenced out: lock missing or owned by another holder! (R2-20)
    }
  }
  await fs.unlink(lockPath).catch(() => {});
  return true;
}

/**
 * Safely takes over a lock ONLY when OS confirms the previous holder process is genuinely dead.
 * Uses atomic `fs.link` on `<lockPath>.takeover` (and reclaims dead `.takeover` locks too!).
 */
export async function takeoverDeadLock(lockPath, newMeta = {}) {
  const holder = await readJsonSafe(lockPath, null);
  if (!holder) {
    // Missing or unreadable lock -> try direct acquire first
    return acquireAtomicLock(lockPath, newMeta);
  }
  const aliveRes = await isProcessAliveWithFingerprint(holder);
  if (aliveRes.alive || aliveRes.identityStatus !== 'exited') {
    return { ok: false, code: 'HOLDER_ALIVE', holder, reason: aliveRes.reason };
  }

  const takeoverPath = `${lockPath}.takeover`;
  let tk = await acquireAtomicLock(takeoverPath, {
    owner: 'takeover',
    targetLockToken: holder.lockToken,
    runId: newMeta.runId || holder.runId || null,
  });

  if (!tk.ok && tk.code === 'LOCKED') {
    const tkHolder = tk.holder;
    if (tkHolder) {
      const tkAlive = await isProcessAliveWithFingerprint(tkHolder);
      if (tkAlive.alive || tkAlive.identityStatus !== 'exited') {
        return { ok: false, code: 'TAKEOVER_IN_PROGRESS', holder: tkHolder };
      }
      // Previous recoverer died while holding `.takeover` — safely unlink dead `.takeover` and retry once
      await fs.unlink(takeoverPath).catch(() => {});
      tk = await acquireAtomicLock(takeoverPath, {
        owner: 'takeover',
        targetLockToken: holder.lockToken,
        runId: newMeta.runId || holder.runId || null,
      });
    }
  }

  if (!tk.ok) return tk;

  try {
    // Re-check that target lock still has the exact dead lockToken before replacing
    const current = await readJsonSafe(lockPath, null);
    if (current && current.lockToken !== holder.lockToken) {
      return { ok: false, code: 'LOCK_CHANGED', holder: current };
    }
    await fs.unlink(lockPath).catch(() => {});
    return await acquireAtomicLock(lockPath, newMeta);
  } finally {
    await releaseAtomicLock(takeoverPath, tk.lockToken);
  }
}

/**
 * Unified single-entry session-lock release gate (R2-35, R2-59):
 *  - AgY: explicit terminal `queryAgyRunState` (NEVER `null`) AND `backgroundTasksEvidence === 'confirmed_empty'`
 *  - Codex: explicit 3-path proof (`not_sent` / private `exec` / dispatched `app-server`)
 */
export async function canReleaseSessionLock({
  provider = 'agy',
  sessionId = '',
  attempt = null,
  runtimePaths = DEFAULT_RUNTIME_PATHS,
  codexTurnTerminalProven = false,
  probeCodexTurnFn = null,
  reapMarkedDescendantsFn = reapMarkedDescendants,
  userConfirmedRecoveryOverride = false,
} = {}) {
  const rp = resolveRuntimePaths(runtimePaths);

  // ONLY positively proven `not_sent` (or missing attempt) may release without channel proof (R2-10)!
  if (!attempt || attempt.deliveryState === 'not_sent') {
    return { canRelease: true, reason: attempt ? 'delivery_not_sent' : 'no_attempt' };
  }

  // Channel-first stop proof selection (R2-6):
  // Path 2: hidden Codex `exec` verifies local process tree / Job containment / reap proof
  // even if aborted before stdout emitted a remote sessionId!
  if (provider === 'codex' && attempt?.codexChannel === 'exec') {
    const jobOk = attempt.jobReleased !== false;
    let procStopped = Boolean(attempt.processStopped) && jobOk;
    const hasCleanTerminalProof = Boolean(
      attempt.workCompletedEvidence === true ||
        (attempt.turnTerminalProven === true && attempt.exitCode === 0),
    );
    let reapedClean = false;
    let reapStatus = '';
    if (!procStopped || !hasCleanTerminalProof) {
      const reap = await reapMarkedDescendantsFn(attempt?.attemptId, {
        childProcessFingerprint: attempt?.childProcessFingerprint,
      });
      reapStatus = reap?.status || '';
      reapedClean = reapStatus === 'confirmed_stopped';
      if (!procStopped) procStopped = reapedClean && jobOk;
    }
    const rootExited = Boolean(attempt.rootStopped === true || attempt.workCompletedEvidence === true || reapedClean);
    const hasObservedTerminalStop = Boolean(procStopped && rootExited &&
      (attempt.turnTerminalStatus === 'failed' || attempt.turnTerminalStatus === 'aborted'));
    if (procStopped && rootExited && (hasCleanTerminalProof || reapedClean ||
        (hasObservedTerminalStop && reapStatus === 'weak_reaped_only'))) {
      return {
        canRelease: true,
        reason: attempt.workCompletedEvidence
          ? 'codex_exec_stopped_and_completed'
          : attempt.turnTerminalProven === true && attempt.exitCode === 0
            ? 'codex_exec_stopped_and_turn_terminal'
            : hasObservedTerminalStop
              ? 'codex_exec_terminal_and_reaped'
              : 'codex_exec_descendants_reaped',
      };
    }
    return {
      canRelease: false,
      reason: 'Codex exec 根进程/后代收容停止或完成证据不足，继续保留会话锁',
    };
  }

  // Remote-query channels (AgY LS & Codex app-server) require an effective sessionId to prove remote turn stop
  const effectiveSessionId = String(sessionId || attempt.sessionId || '').trim();
  if (!effectiveSessionId) {
    return {
      canRelease: false,
      reason: '已越过派发边界但缺少会话标识，无法证实远端回合已停止',
    };
  }

  if (provider === 'agy') {
    const [lsState, turnState, hasFreshResultFile] = await Promise.all([
      queryAgyRunState(effectiveSessionId, rp),
      inspectAgyTurnState(effectiveSessionId, attempt?.beforeStepIndex ?? -1, {
        runtimePaths: rp,
        sinceByteOffset: attempt?.transcriptIdentity?.byteOffset ?? null,
        expectedTranscriptIdentity: attempt?.transcriptIdentity ?? null,
        knownPendingTaskIds: attempt?.knownPendingTaskIds || [],
        fullScanForLockRelease: true,
      }),
      attempt?.resultFilePath
        ? hasFreshValidJsonFile(attempt.resultFilePath, Date.parse(attempt.createdAt || '') || 0)
        : Promise.resolve(false),
    ]);
    if (!isAgyTerminalState(lsState)) {
      return {
        canRelease: false,
        reason: `AgY 会话状态未达明确终态（当前：${String(lsState)}）`,
        lsState,
        backgroundTasksEvidence: turnState.backgroundTasksEvidence,
      };
    }
    const bgCheck = resolveEffectiveAgyBgTasksEvidence({
      lsState,
      turnState,
      hasFreshResultFile,
      workCompletedEvidence: attempt?.workCompletedEvidence === true,
      userConfirmedRecoveryOverride,
    });
    if (!bgCheck.settled) {
      return {
        canRelease: false,
        reason: `AgY 后台任务未证实清空（证据：${turnState.backgroundTasksEvidence}）`,
        lsState,
        backgroundTasksEvidence: turnState.backgroundTasksEvidence,
        pendingBackgroundTaskIds: turnState.pendingBackgroundTaskIds,
      };
    }
    return {
      canRelease: true,
      reason: bgCheck.isGhostCleared ? bgCheck.reason : 'agy_terminal_and_bg_confirmed_empty',
      lsState,
      backgroundTasksEvidence: 'confirmed_empty',
    };
  }

  // Path 3: dispatched `app-server` — requires BOTH root+descendant stop (`jobReleased !== false`) AND server-side terminal turn proof!
  const jobOk = attempt?.jobReleased !== false;
  let procStopped = Boolean(attempt.processStopped) && jobOk;
  if (!procStopped && attempt?.childProcessFingerprint) {
    const reap = await reapMarkedDescendants(attempt?.attemptId, {
      childProcessFingerprint: attempt?.childProcessFingerprint,
    });
    procStopped = reap.status === 'confirmed_stopped' && jobOk;
  }
  if (!procStopped) {
    return {
      canRelease: false,
      reason: 'Codex app-server 子进程树停止尚未证实，继续保留会话锁',
    };
  }

  let turnTerminal = Boolean(
    codexTurnTerminalProven || attempt?.turnTerminalProven === true || attempt?.workCompletedEvidence === true,
  );
  if (!turnTerminal && effectiveSessionId) {
    const probeFn = typeof probeCodexTurnFn === 'function' ? probeCodexTurnFn : probeCodexTurnTerminalState;
    const probed = await probeFn({
      threadId: effectiveSessionId,
      turnId: attempt?.turnId || null,
      clientUserMessageId: attempt?.attemptNonce || '',
      beforeTurnIds: attempt?.beforeTurnIds || [],
      runtimePaths: rp,
    }).catch(() => ({ provenTerminal: false, turnStatus: 'unknown' }));
    turnTerminal = Boolean(probed?.provenTerminal);
  }

  if (procStopped && turnTerminal) {
    return { canRelease: true, reason: 'codex_appserver_stopped_and_turn_terminal' };
  }
  return {
    canRelease: false,
    reason: 'Codex app-server 原回合服务端终态尚未证实，继续保留会话锁',
  };
}

/**
 * Single authoritative session-lock acquire + stale/unverified reclaim entry shared by
 * runner turn dispatch (`runner-turns.mjs`) and AgY cleanup (`cleanup.mjs`):
 *  - Reclaims dead `cleanup_conversations` locks via `takeoverDeadLock`.
 *  - For `unverified_remote_active` locks (even when the parking process PID is still alive)
 *    or dead-holder `runner_session` locks, verifies remote stop via `canReleaseSessionLock`
 *    before releasing/reclaiming; stays Fail-Closed otherwise.
 *  - Never touches a live `active` / `cleaning` holder.
 */
export async function acquireSessionLockWithReclaim({
  lockPath,
  meta = {},
  store = null,
  provider = 'agy',
  sessionId = '',
  runtimePaths = DEFAULT_RUNTIME_PATHS,
  reapMarkedDescendantsFn = reapMarkedDescendants,
  userConfirmedRecoveryOverride = false,
} = {}) {
  const res = await acquireAtomicLock(lockPath, meta);
  if (res.ok || res.code !== 'LOCKED') return res;

  const holder = res.holder || (await readJsonSafe(lockPath, null));
  const holderAliveRes = holder
    ? await isProcessAliveWithFingerprint(holder)
    : { alive: false, identityStatus: 'unknown' };
  const holderConfirmedDead = Boolean(holder && !holderAliveRes.alive && holderAliveRes.identityStatus === 'exited');

  if (holder?.owner === 'cleanup_conversations' && holderConfirmedDead) {
    return takeoverDeadLock(lockPath, meta);
  }

  if (holder?.state === 'unverified_remote_active' || holderConfirmedDead) {
    let priorAtt = null;
    if (store && holder.runId && holder.attemptId) {
      const prevAttempts = await store.listRunAttempts(holder.runId).catch(() => []);
      priorAtt = prevAttempts.find((a) => a.attemptId === holder.attemptId) || null;
    }
    const priorNotSent = priorAtt?.deliveryState === 'not_sent';
    const rel = priorNotSent
      ? { canRelease: true, reason: 'prior_not_sent' }
      : await canReleaseSessionLock({
          provider,
          sessionId,
          attempt: priorAtt || { deliveryState: 'running', sessionId },
          runtimePaths,
          reapMarkedDescendantsFn,
          userConfirmedRecoveryOverride,
        }).catch(() => ({ canRelease: false, reason: 'probe_failed' }));
    if (!rel.canRelease) {
      return {
        ok: false,
        code: 'UNVERIFIED_REMOTE_ACTIVE',
        holder,
        reason: rel.reason || 'unverified_remote_active',
      };
    }
    // Sync proven stop state back into the reclaimed attempt ledger so it does not stay stuck as `unverified`.
    if (
      store &&
      holder?.runId &&
      priorAtt?.executionId &&
      priorAtt?.stepId &&
      priorAtt?.participantId &&
      (priorAtt.executionStopState === 'still_running' || priorAtt.executionStopState === 'unverified')
    ) {
      await store
        .writeAttemptLedger(
          holder.runId,
          priorAtt.executionId,
          priorAtt.stepId,
          priorAtt.stepRunCount || 1,
          priorAtt.participantId,
          { executionStopState: 'confirmed_stopped' },
        )
        .catch(() => {});
    }
    if (holder?.state === 'unverified_remote_active') {
      await releaseAtomicLock(lockPath, holder.lockToken).catch(() => {});
      return acquireAtomicLock(lockPath, meta);
    }
    return takeoverDeadLock(lockPath, meta);
  }

  return res;
}

