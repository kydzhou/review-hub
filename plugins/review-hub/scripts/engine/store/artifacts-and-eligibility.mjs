import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_RUNTIME_PATHS,
  resolveRuntimePaths,
  isManagedRunArtifactDir,
  resolveSafeChildJsonPath,
  resolveSafeChildDirPath,
} from '../../paths.mjs';
import { isProcessAliveWithFingerprint } from '../../providers.mjs';
import {
  sleepMs,
  acquireAtomicLock,
  releaseAtomicLock,
  takeoverDeadLock,
} from '../locks.mjs';
import { collectProtectedVisiblePrimaryAgySessionIds } from '../receipts-and-routing.mjs';

// =============================================================================
// Spawned Session Ledger, Managed Artifact Cleanup & Safe Run Deletion
// =============================================================================

export function recordSpawnedSessionOnRun(run, {
  provider = 'agy', sessionId, role, label, title = '', readonlyProfile = false,
  ephemeral = false, creationOrigin = 'hub_spawned', codexChannel = '',
  autoArchived = false, preserveVisiblePrimary = false,
}) {
  if (!sessionId || creationOrigin === 'user_existing') return null;
  if (!Array.isArray(run.spawnedSessions)) run.spawnedSessions = [];
  let rec = run.spawnedSessions.find((s) => s.provider === provider && s.sessionId === sessionId);
  if (rec?.creationOrigin === 'user_existing') return null;
  if (!rec) {
    rec = {
      provider,
      sessionId,
      role: role || '',
      label: label || role || '',
      title,
      creationOrigin,
      readonlyProfile: false,
      ephemeral: false,
      codexChannel: '',
      autoArchived: false,
      preserveVisiblePrimary: false,
      ownedClientIds: [],
      userTakenOver: false,
      rotatedOut: false,
      createdAt: new Date().toISOString(),
    };
    run.spawnedSessions.push(rec);
  }
  if (readonlyProfile) rec.readonlyProfile = true;
  if (ephemeral) rec.ephemeral = true;
  if (codexChannel) rec.codexChannel = codexChannel;
  if (autoArchived) rec.autoArchived = true;
  if (preserveVisiblePrimary) rec.preserveVisiblePrimary = true;
  return rec;
}

async function measureDirStatsLocal(dirPath) {
  let fileCount = 0;
  let bytes = 0;
  const walk = async (cur, depth = 0) => {
    if (depth > 8) return;
    let entries = [];
    try {
      entries = await fs.readdir(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        await walk(full, depth + 1);
      } else if (e.isFile()) {
        try {
          const st = await fs.stat(full);
          fileCount += 1;
          bytes += st.size;
        } catch {}
      }
    }
  };
  await walk(dirPath, 0);
  return { fileCount, bytes };
}

/**
 * Single authoritative enumerator of all managed per-run artifact & diagnostic directories (R2-13, R2-18).
 * Enforces realpath containment against both parent root and authorized root on every target.
 */
export async function getManagedRunArtifactDirs(runId, workspacePath, runtimePaths = DEFAULT_RUNTIME_PATHS) {
  const rp = resolveRuntimePaths(runtimePaths);
  const targets = [];
  const seen = new Set();
  const pushIfManaged = async (cand, parentRoot, authRoot) => {
    const key = path.resolve(cand).toLowerCase();
    if (seen.has(key)) return;
    if (await isManagedRunArtifactDir(runId, cand, parentRoot, authRoot)) {
      seen.add(key);
      targets.push(cand);
    }
  };
  if (workspacePath) {
    const wsRoot = path.resolve(workspacePath, '_local', 'review-hub');
    await pushIfManaged(path.resolve(wsRoot, runId), wsRoot, workspacePath);
  }
  const fallbackRoot = path.resolve(rp.stateDir, 'artifacts');
  await pushIfManaged(path.resolve(fallbackRoot, runId), fallbackRoot, rp.stateDir);
  const diagRoot = path.resolve(rp.stateDir, 'diagnostics');
  await pushIfManaged(path.resolve(diagRoot, runId), diagRoot, rp.stateDir);
  return targets;
}

export async function measureManagedRunArtifactStats(runId, workspacePath, runtimePaths = DEFAULT_RUNTIME_PATHS) {
  const targets = await getManagedRunArtifactDirs(runId, workspacePath, runtimePaths);
  let fileCount = 0;
  let bytes = 0;
  const dirs = [];
  for (const dir of targets) {
    const stats = await measureDirStatsLocal(dir);
    fileCount += stats.fileCount;
    bytes += stats.bytes;
    dirs.push({ dir, fileCount: stats.fileCount, bytes: stats.bytes });
  }
  return { fileCount, bytes, dirs };
}

export async function removeManagedRunArtifactDirs(runId, workspacePath, runtimePaths = DEFAULT_RUNTIME_PATHS) {
  const targets = await getManagedRunArtifactDirs(runId, workspacePath, runtimePaths);
  const removedDirs = [];
  const removedDirStats = [];
  const failedDirs = [];
  for (const dir of targets) {
    const stats = await measureDirStatsLocal(dir);
    try {
      await fs.rm(dir, { recursive: true, force: true });
      removedDirs.push(dir);
      removedDirStats.push({ dir, fileCount: stats.fileCount, bytes: stats.bytes });
    } catch (err) {
      failedDirs.push({ dir, error: err?.message || String(err) });
    }
  }
  return { removedDirs, removedDirStats, failedDirs };
}

/**
 * Shared single-entry deletion eligibility check used by BOTH single-run delete AND batch cleanup.
 * Pragmatic local-desktop boundary: ONLY blocks runs that are genuinely active/running right now
 * (in-process controller, `running*` status, or a run lock held by a verified live process).
 * Non-running tickets (completed, error, draft, idle, paused/interrupted) are always deletable
 * while user chats / visible primary Design D stay silently protected by conversation cleanup.
 */
export async function evaluateRunDeletionEligibility(
  run,
  { isActiveInProcess = false, runLock = null } = {},
) {
  if (!run) return { eligible: false, code: 'NOT_FOUND', reason: '工单不存在' };
  if (isActiveInProcess) {
    return { eligible: false, code: 'ACTIVE_IN_PROCESS', reason: '工单正在后台运行中，请先停止后再删除' };
  }
  if (run.status === 'running' || String(run.status || '').startsWith('running_')) {
    return { eligible: false, code: 'RUNNING', reason: '工单正在运行中，请先停止后再删除' };
  }
  if (runLock) {
    const alive = await isProcessAliveWithFingerprint(runLock);
    if (alive.alive) {
      return { eligible: false, code: 'LOCK_ACTIVE', reason: '工单正在后台运行中，请先停止后再删除' };
    }
  }
  return { eligible: true, code: 'OK', reason: '' };
}

/**
 * Unified single-entry safe deletion shared by single-run delete AND batch cleanup (R2-50, R2-62).
 * Enforces strict lock ordering: `run-<runId>.lock` -> `mutate-<runId>.lock` so no concurrent
 * `mutateRun` can resurrect a deleted run after reading an older version!
 * Receives `store` via parameter injection to guarantee zero circular imports with `store.mjs`.
 */
export async function executeDeleteRunSafely(
  store,
  runId,
  {
    expectedVersion = null,
    requireExpectedVersion = false,
    removeArtifacts = true,
    reason = 'delete',
    isActiveInProcess = false,
    excludePrimaryPropagationRunIds = null,
  } = {},
) {
  if (!runId) return { deleted: false, code: 'MISSING_ID', reason: '缺少 runId' };
  if (requireExpectedVersion && (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 1)) {
    return {
      deleted: false,
      code: 'VERSION_REQUIRED',
      reason: '破坏性删除必须携带预览确认版本号 expectedVersion，请刷新/重新预览后再删除',
    };
  }
  let cleanId;
  let runPath;
  let attemptsDirForRun;
  try {
    const r = resolveSafeChildJsonPath(store.runsDir, runId, { label: 'runId' });
    cleanId = r.cleanId;
    runPath = r.filePath;
    attemptsDirForRun = resolveSafeChildDirPath(store.runtimePaths.attemptsDir, cleanId, { label: 'runId' }).dirPath;
  } catch (err) {
    return { deleted: false, code: err?.code || 'INVALID_STORAGE_ID', reason: err?.message || '非法 runId' };
  }

  const runLockPath = store.getRunLockPath(cleanId);
  const mutateLockPath = store.getMutateLockPath(cleanId);

  // 1. Acquire exclusive run lock (`state: 'deleting' | 'cleaning'`)
  let runLockRes = await acquireAtomicLock(runLockPath, {
    owner: 'deleteRunSafely',
    runId: cleanId,
    state: reason === 'cleanup' ? 'cleaning' : 'deleting',
  });
  if (!runLockRes.ok && runLockRes.code === 'LOCKED') {
    runLockRes = await takeoverDeadLock(runLockPath, {
      owner: 'deleteRunSafely',
      runId: cleanId,
      state: reason === 'cleanup' ? 'cleaning' : 'deleting',
    });
  }
  if (!runLockRes.ok) {
    return {
      deleted: false,
      code: 'LOCK_ACTIVE',
      reason: '工单正在后台运行或收尾中（持有活动锁），禁止删除',
    };
  }

  let mutateLockRes = null;
  try {
    // 2. Acquire commit lock (`mutate-<runId>.lock`) AFTER run lock (strict lock order!)
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      const m = await acquireAtomicLock(mutateLockPath, { owner: 'deleteRunSafely', runId: cleanId, state: 'deleting' });
      if (m.ok) {
        mutateLockRes = m;
        break;
      }
      if (m.code === 'LOCKED') {
        const taken = await takeoverDeadLock(mutateLockPath, { owner: 'deleteRunSafely', runId: cleanId, state: 'deleting' });
        if (taken.ok) {
          mutateLockRes = taken;
          break;
        }
      }
      await sleepMs(40);
    }
    if (!mutateLockRes) {
      return { deleted: false, code: 'MUTATE_LOCK_TIMEOUT', reason: '等待工单提交锁超时，请稍后重试' };
    }

    const existing = await store.getRun(cleanId);
    if (!existing) {
      return { deleted: false, code: 'NOT_FOUND', reason: '工单已不存在' };
    }
    if (typeof expectedVersion === 'number' && Number(existing.version || 1) !== expectedVersion) {
      return {
        deleted: false,
        code: 'VERSION_CONFLICT',
        reason: `工单版本已更新（期望 v${expectedVersion}，当前 v${existing.version || 1}），请刷新后再删`,
      };
    }

    const attDiag = await store.listRunAttemptsWithDiagnostics(cleanId);
    const elig = await evaluateRunDeletionEligibility(existing, {
      isActiveInProcess,
      runLock: null, // we already hold runLock exclusively
      attempts: attDiag.attempts,
      attemptsIntegrityFailed: attDiag.hasReadFailures,
      runtimePaths: store.runtimePaths,
    });
    if (!elig.eligible) {
      return { deleted: false, code: elig.code, reason: elig.reason };
    }

    const excludeRunIds = new Set(excludePrimaryPropagationRunIds || []);
    excludeRunIds.add(cleanId);
    await store.syncVisiblePrimaryProtectionToOriginRuns(collectProtectedVisiblePrimaryAgySessionIds([existing]), { excludeRunIds });

    // 3. Remove authoritative run JSON inside commit lock first; ABORT on failure without destroying recovery materials (R2-28)!
    try {
      await fs.unlink(runPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        return {
          deleted: false,
          code: 'DELETE_FAILED',
          reason: `删除工单文件失败（${err?.code || err?.message || 'IO_ERROR'}），已保留恢复材料`,
        };
      }
    }

    // Clean live files & attempt ledgers ONLY AFTER authoritative run JSON is confirmed removed
    const cleanupWarnings = [];
    try {
      const liveFiles = await fs.readdir(store.runtimePaths.liveDir);
      for (const lf of liveFiles) {
        if (lf.startsWith(`${cleanId}--`) && lf.endsWith('.json')) {
          await fs.unlink(path.join(store.runtimePaths.liveDir, lf)).catch(() => {});
        }
      }
    } catch {}
    try {
      await fs.rm(attemptsDirForRun, { recursive: true, force: true });
    } catch (err) {
      cleanupWarnings.push(`尝试账本目录清理失败：${err?.message || String(err)}`);
    }

    let removedArtifactDirs = [];
    let removedArtifactStats = [];
    let failedArtifactDirs = [];
    if (removeArtifacts) {
      // Unified managed deletion covers workspace artifacts, fallback stateDir/artifacts, AND stateDir/diagnostics with per-dir stats (R2-13, R2-18)!
      const artRes = await removeManagedRunArtifactDirs(cleanId, existing.workspacePath || '', store.runtimePaths).catch(
        (err) => ({ removedDirs: [], removedDirStats: [], failedDirs: [{ dir: '', error: err?.message || String(err) }] }),
      );
      removedArtifactDirs = artRes.removedDirs || [];
      removedArtifactStats = artRes.removedDirStats || [];
      failedArtifactDirs = artRes.failedDirs || [];
    } else {
      // Even when workspace artifacts are preserved, always clean host-owned private diagnostics under stateDir (R2-18)
      const diagRoot = path.resolve(store.runtimePaths.stateDir, 'diagnostics');
      const diagDirForRun = path.resolve(diagRoot, cleanId);
      if (await isManagedRunArtifactDir(cleanId, diagDirForRun, diagRoot, store.runtimePaths.stateDir)) {
        try {
          await fs.rm(diagDirForRun, { recursive: true, force: true });
        } catch (err) {
          cleanupWarnings.push(`私有诊断目录清理失败：${err?.message || String(err)}`);
        }
      }
    }

    return {
      deleted: true,
      code: 'OK',
      run: existing,
      removedArtifactDirs,
      removedArtifactStats,
      failedArtifactDirs,
      warnings: cleanupWarnings,
    };
  } finally {
    if (mutateLockRes) await releaseAtomicLock(mutateLockPath, mutateLockRes.lockToken);
    await releaseAtomicLock(runLockPath, runLockRes.lockToken);
  }
}
