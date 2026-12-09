import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_RUNTIME_PATHS,
  resolveRuntimePaths,
  resolveDefaultWorkspace,
  listAgyMainConversations,
  resolveRealPathInsideRoot,
  ensureDir,
  readJsonSafe,
  writeJsonAtomic,
  SAFE_CLEANUP_TASK_ID_RE,
  resolveSafeChildJsonPath,
} from '../paths.mjs';
import {
  measureManagedRunArtifactStats,
  evaluateRunDeletionEligibility,
} from '../engine.mjs';
import {
  SAFE_TEST_CACHE_SPECS,
  isDefaultCleanableStatus,
  calcPathStats,
  collectRunAutoCreatedSessions,
  makeSessionKey,
  countUnprovableLegacySessions,
  scanOrphanDirsInRoot,
  scanTempTestDirs,
} from './session-cleanup.mjs';

export function isValidCleanupTaskRecord(rec, expectedTaskId = null) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return false;
  if (typeof rec.taskId !== 'string' || !SAFE_CLEANUP_TASK_ID_RE.test(rec.taskId)) return false;
  if (expectedTaskId && rec.taskId !== expectedTaskId) return false;
  if (!Array.isArray(rec.items)) return false;
  // Accept legacy tasks created before `recordType` existed ONLY if they carry valid `status` & `taskId`
  if (rec.recordType && rec.recordType !== 'cleanup_task') return false;
  if (!['pending_retry', 'in_progress', 'completed'].includes(String(rec.status || ''))) return false;
  return true;
}

/**
 * Strict public/model-safe projection of pending cleanup tasks (R1-8, R2-22):
 * Strips ALL raw `items[].sessionId` UUIDs, `ownedClientIds`, and raw error messages,
 * exposing ONLY `{ taskId, status, createdAt, updatedAt, agyCount, codexCount, totalCount }`.
 */
export function projectPendingCleanupTasksForPublic(tasks = []) {
  return (Array.isArray(tasks) ? tasks : [])
    .filter((t) => isValidCleanupTaskRecord(t) && t.status !== 'completed')
    .map((t) => {
      const items = Array.isArray(t.items) ? t.items : [];
      const agyCount = items.filter((i) => i?.provider === 'agy').length;
      const codexCount = items.filter((i) => i?.provider === 'codex').length;
      return {
        taskId: t.taskId,
        status: t.status,
        createdAt: t.createdAt || '',
        updatedAt: t.updatedAt || t.createdAt || '',
        agyCount,
        codexCount,
        totalCount: items.length,
        ...(t.readError ? { readError: true } : {}),
      };
    });
}

export async function readCleanupTaskFile(taskPath) {
  try {
    const raw = await fs.readFile(taskPath, 'utf8');
    const parsed = JSON.parse(raw);
    return { state: 'ok', task: parsed };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { state: 'missing', task: null };
    }
    return { state: 'read_error', task: null, error: err?.code || err?.message || 'READ_ERROR' };
  }
}

export async function listPendingCleanupTasks(runtimePaths = DEFAULT_RUNTIME_PATHS) {
  const rp = resolveRuntimePaths(runtimePaths);
  const out = [];
  let files = [];
  try {
    files = (await fs.readdir(rp.cleanupTasksDir)).filter((f) => f.endsWith('.json')).sort();
  } catch {
    return [];
  }
  for (const f of files) {
    const taskId = f.slice(0, -5);
    if (!SAFE_CLEANUP_TASK_ID_RE.test(taskId)) continue;
    const readRes = await readCleanupTaskFile(path.join(rp.cleanupTasksDir, f));
    if (readRes.state === 'missing') continue;
    if (readRes.state === 'read_error' || (readRes.task?.recordType === 'cleanup_task' && !isValidCleanupTaskRecord(readRes.task, taskId))) {
      // Surface unreadable/corrupt cleanup task instead of silently hiding it (R2-17)!
      out.push({
        recordType: 'cleanup_task',
        taskId,
        status: 'pending_retry',
        items: [],
        createdAt: '',
        updatedAt: '',
        readError: readRes.error || 'INVALID_TASK_RECORD',
      });
      continue;
    }
    if (isValidCleanupTaskRecord(readRes.task, taskId) && readRes.task.status !== 'completed') out.push(readRes.task);
  }
  return out;
}

export async function persistCleanupTask(task, runtimePaths = DEFAULT_RUNTIME_PATHS) {
  const rp = resolveRuntimePaths(runtimePaths);
  const { cleanId, filePath } = resolveSafeChildJsonPath(rp.cleanupTasksDir, task?.taskId, {
    label: 'taskId',
    pattern: SAFE_CLEANUP_TASK_ID_RE,
  });
  await ensureDir(rp.cleanupTasksDir);
  const stamped = {
    recordType: 'cleanup_task',
    ...task,
    taskId: cleanId,
  };
  await writeJsonAtomic(filePath, stamped);
  return stamped;
}

/**
 * Shared single-entry per-item journal checkpoint & completed-before-unlink finalizer (R2-8, R2-9).
 * Used identically by BOTH initial `executeCleanup` and `retryCleanupTask` so:
 * 1) Already-succeeded items are removed from the durable journal immediately after confirmation;
 * 2) When all items finish, `status: 'completed', items: []` is durably persisted BEFORE `fs.unlink`,
 *    so an EBUSY unlink failure can NEVER leave an active `in_progress` file that re-dispatches cleaned chats!
 */
export async function checkpointCleanupJournal({ taskId, createdAt = '', remainingItems = [], rp }) {
  if (!taskId) return;
  await persistCleanupTask(
    {
      taskId,
      recordType: 'cleanup_task',
      status: 'in_progress',
      createdAt: createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      items: Array.isArray(remainingItems) ? remainingItems : [],
    },
    rp,
  );
}

export async function finalizeCompletedCleanupJournal({ task = null, taskId, warnings = [], rp }) {
  if (!taskId) return;
  const { cleanId, filePath } = resolveSafeChildJsonPath(rp.cleanupTasksDir, taskId, {
    label: 'taskId',
    pattern: SAFE_CLEANUP_TASK_ID_RE,
  });
  await persistCleanupTask(
    {
      ...(task || {}),
      taskId: cleanId,
      recordType: 'cleanup_task',
      status: 'completed',
      items: [],
      createdAt: task?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    rp,
  );
  const verifyBeforeDelete = await readJsonSafe(filePath, null);
  if (isValidCleanupTaskRecord(verifyBeforeDelete, cleanId)) {
    try {
      await fs.unlink(filePath);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        warnings.push(
          `清理已全部完成，但移除任务文件失败（${err?.code || err?.message || 'IO_ERROR'}），已落盘完成态不会重复派发`,
        );
      }
    }
  }
}

export async function scanCleanupCandidates({
  store,
  workspacePath = '',
  currentConversationId = null,
  agyConversations = null,
  runtimePaths = null,
  tmpMinAgeMs = 10 * 60_000,
  isRunActiveFn = null,
} = {}) {
  const rp = resolveRuntimePaths(runtimePaths || store?.runtimePaths || DEFAULT_RUNTIME_PATHS);
  const diag = await store.listRunsWithDiagnostics();
  const runs = diag.runs;
  const warnings = [];
  if (diag.hasReadFailures) {
    warnings.push(
      `检测到 ${diag.corruptFiles.length} 份工单读取异常${diag.dirReadError ? `（${diag.dirReadError}）` : ''}，为防误删已暂停孤儿目录扫描`,
    );
  }

  const agyList = Array.isArray(agyConversations)
    ? agyConversations
    : await listAgyMainConversations(120, rp).catch(() => []);
  const agyConvMap = new Map(agyList.map((c) => [c.id, c]));

  const liveRunIdSet = new Set(runs.map((r) => r.id));
  const runningProtectedKeys = new Set();
  if (currentConversationId) {
    runningProtectedKeys.add(makeSessionKey('agy', currentConversationId));
  }
  for (const r of runs) {
    if (r.status === 'running' || r.legacyStopUnverified) {
      for (const ep of Object.values(r.participants || {})) {
        if (ep?.sessionId) runningProtectedKeys.add(makeSessionKey(ep.provider, ep.sessionId));
      }
    }
  }

  const workspaces = new Set();
  if (workspacePath) workspaces.add(path.resolve(workspacePath));
  else {
    const fallbackWs = await resolveDefaultWorkspace(rp);
    if (fallbackWs) workspaces.add(path.resolve(fallbackWs));
  }
  for (const r of runs) {
    if (r.workspacePath) workspaces.add(path.resolve(r.workspacePath));
  }

  const runItems = [];
  for (const r of runs) {
    const [runLock, attDiag] = await Promise.all([
      readJsonSafe(store.getRunLockPath(r.id), null),
      store.listRunAttemptsWithDiagnostics(r.id),
    ]);
    const elig = await evaluateRunDeletionEligibility(r, {
      isActiveInProcess: typeof isRunActiveFn === 'function' ? Boolean(isRunActiveFn(r.id)) : false,
      runLock,
      attempts: attDiag.attempts,
      attemptsIntegrityFailed: attDiag.hasReadFailures,
      runtimePaths: rp,
    });
    // Single authoritative managed-dir enumerator & stat reader shared identically with execution (R2-13)!
    const managedStats = await measureManagedRunArtifactStats(r.id, r.workspacePath, rp);

    const spawned = collectRunAutoCreatedSessions(r, agyConvMap, { allRuns: runs }).filter(
      (s) => !runningProtectedKeys.has(makeSessionKey(s.provider, s.sessionId)),
    );
    const unprovableCount = countUnprovableLegacySessions(r);

    runItems.push({
      id: r.id,
      version: r.version || 1,
      title: r.title,
      status: r.status,
      updatedAt: r.updatedAt || '',
      workspacePath: r.workspacePath || '',
      blocked: !elig.eligible,
      blockedCode: elig.eligible ? '' : elig.code || '',
      blockedReason: elig.eligible ? '' : elig.reason,
      defaultSelected: elig.eligible && isDefaultCleanableStatus(r.status),
      artifactBytes: managedStats.bytes,
      artifactFiles: managedStats.fileCount,
      spawnedSessions: spawned,
      unprovableLegacySessionCount: unprovableCount,
    });
  }

  // Only scan orphan dirs when runsDir read cleanly (zero read failures! R2-1, R2-28)
  const orphanArtifacts = [];
  const seenOrphan = new Set();
  if (!diag.hasReadFailures) {
    for (const ws of workspaces) {
      const found = await scanOrphanDirsInRoot(path.join(ws, '_local', 'review-hub'), liveRunIdSet, ws);
      for (const o of found) {
        if (!seenOrphan.has(o.path)) {
          seenOrphan.add(o.path);
          orphanArtifacts.push(o);
        }
      }
    }
    const fallbackOrphans = await scanOrphanDirsInRoot(path.join(rp.stateDir, 'artifacts'), liveRunIdSet, rp.stateDir);
    for (const o of fallbackOrphans) {
      if (!seenOrphan.has(o.path)) {
        seenOrphan.add(o.path);
        orphanArtifacts.push(o);
      }
    }
    const diagOrphans = await scanOrphanDirsInRoot(path.join(rp.stateDir, 'diagnostics'), liveRunIdSet, rp.stateDir);
    for (const o of diagOrphans) {
      if (!seenOrphan.has(o.path)) {
        seenOrphan.add(o.path);
        orphanArtifacts.push(o);
      }
    }
  }

  const testCaches = [];
  const seenCache = new Set();
  for (const ws of workspaces) {
    for (const spec of SAFE_TEST_CACHE_SPECS) {
      const full = path.resolve(ws, spec.rel);
      if (seenCache.has(full)) continue;
      const containment = await resolveRealPathInsideRoot(full, ws, { allowFile: true });
      if (!containment.ok) continue;
      const stats = await calcPathStats(full);
      if (!stats.exists) continue;
      seenCache.add(full);
      testCaches.push({
        id: `ws:${spec.rel}`,
        rel: spec.rel,
        label: spec.label,
        path: full,
        kind: 'workspace_cache',
        fileCount: stats.fileCount,
        bytes: stats.bytes,
      });
    }
  }
  const staleTmpDirs = await scanTempTestDirs(rp.tmpBaseDir, tmpMinAgeMs);
  for (const t of staleTmpDirs) {
    if (!seenCache.has(t.path)) {
      seenCache.add(t.path);
      testCaches.push(t);
    }
  }

  const rawPendingTasks = await listPendingCleanupTasks(rp);
  const pendingCleanupTasks = projectPendingCleanupTasksForPublic(rawPendingTasks);
  const defaultSelectedRuns = runItems.filter((r) => r.defaultSelected);
  const totalBytes =
    defaultSelectedRuns.reduce((s, r) => s + r.artifactBytes, 0) +
    orphanArtifacts.reduce((s, o) => s + o.bytes, 0) +
    testCaches.reduce((s, c) => s + c.bytes, 0);

  return {
    scannedAt: new Date().toISOString(),
    runs: runItems,
    orphanArtifacts,
    testCaches,
    pendingCleanupTasks,
    warnings,
    totals: {
      cleanableRuns: defaultSelectedRuns.length,
      orphanDirs: orphanArtifacts.length,
      testCacheItems: testCaches.length,
      pendingTasks: pendingCleanupTasks.length,
      estimatedFreedBytes: totalBytes,
    },
  };
}
