import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_RUNTIME_PATHS,
  resolveRuntimePaths,
  readJsonSafe,
  SAFE_CLEANUP_TASK_ID_RE,
  resolveSafeChildJsonPath,
} from '../paths.mjs';
import {
  acquireAtomicLock,
  releaseAtomicLock,
  takeoverDeadLock,
} from '../engine.mjs';
import {
  executeOfficialCodexThreadCleanup,
  isProcessAliveWithFingerprint,
} from '../providers.mjs';
import {
  cleanupAgyConversationsSafely,
  makeSessionKey,
  buildCodexCleanupItem,
  createCodexCleanupVerifier,
  classifyCodexOptionACheck,
} from './session-cleanup.mjs';
import {
  isValidCleanupTaskRecord,
  readCleanupTaskFile,
  persistCleanupTask,
  checkpointCleanupJournal,
  finalizeCompletedCleanupJournal,
} from './journal-and-preview.mjs';

/**
 * Checks whether a previously timed-out AgY cleanup command (`unconfirmedCmdId`) has already settled or is still in-flight (R1-6, R2-24).
 */
async function probeUnconfirmedCleanupCommand(cmdId, sessionId, rp) {
  if (!cmdId) return { state: 'none' };
  let resPath;
  let queuedPath;
  let claimedPath;
  try {
    resPath = resolveSafeChildJsonPath(rp.commandResultsDir, cmdId, { label: 'cmdId' }).filePath;
    queuedPath = resolveSafeChildJsonPath(rp.commandsDir, cmdId, { label: 'cmdId' }).filePath;
    claimedPath = resolveSafeChildJsonPath(rp.commandsClaimedDir, cmdId, { label: 'cmdId' }).filePath;
  } catch {
    return { state: 'none' };
  }
  const prevRes = await readJsonSafe(resPath, null);
  if (prevRes) {
    const protectedList = Array.isArray(prevRes.protectedIds) ? prevRes.protectedIds : [];
    const failedList = Array.isArray(prevRes.failedIds) ? prevRes.failedIds : [];
    if (protectedList.includes(sessionId)) return { state: 'protected' };
    if (!failedList.includes(sessionId) && (Number(prevRes.archivedCount || 0) > 0 || Number(prevRes.deletedCount || 0) > 0)) {
      return { state: 'succeeded' };
    }
    return { state: 'failed' };
  }
  try {
    await fs.access(queuedPath);
    return { state: 'in_flight' };
  } catch {
    // not queued
  }
  const claimed = await readJsonSafe(claimedPath, null);
  if (claimed) {
    if (claimed.claimant?.pid) {
      const alive = await isProcessAliveWithFingerprint(claimed.claimant);
      if (alive.alive || alive.identityStatus !== 'exited') return { state: 'in_flight' };
    }
  }
  return { state: 'lost' };
}

/**
 * Retries a durable failed cleanup task AFTER acquiring exclusive `cleanup-task-<id>.lock`,
 * re-reading latest task state, verifying run-store integrity, and enforcing Option A & live-run protection (R1-6, R1-12, R2-1, R2-24, R2-25, R2-26)!
 */
export async function retryCleanupTask({
  taskId,
  store,
  currentConversationId = null,
  dispatchConversationCleanup = null,
  verifyCodexThreadFn = null,
  executeCodexCleanupFn = null,
  createCodexClientFn = null,
  runtimePaths = null,
}) {
  const rp = resolveRuntimePaths(runtimePaths || store?.runtimePaths || DEFAULT_RUNTIME_PATHS);
  const { cleanId, filePath: taskPath } = resolveSafeChildJsonPath(rp.cleanupTasksDir, taskId, {
    label: 'taskId',
    pattern: SAFE_CLEANUP_TASK_ID_RE,
  });

  // Exclusive per-task lock prevents concurrent duplicate retry execution & status clobbering (R2-25)!
  const taskLockPath = path.join(rp.locksDir, `cleanup-task-${cleanId}.lock`);
  let taskLock = await acquireAtomicLock(taskLockPath, {
    owner: 'retry_cleanup_task',
    taskId: cleanId,
    state: 'in_progress',
  });
  if (!taskLock.ok && taskLock.code === 'LOCKED') {
    taskLock = await takeoverDeadLock(taskLockPath, {
      owner: 'retry_cleanup_task',
      taskId: cleanId,
      state: 'in_progress',
    });
  }
  if (!taskLock.ok) {
    const curTask = await readJsonSafe(taskPath, null);
    return {
      taskId: cleanId,
      status: 'in_progress',
      busy: true,
      succeeded: 0,
      remaining: Array.isArray(curTask?.items) ? curTask.items.length : 0,
      warnings: ['该清理任务当前正在执行中，请等待本次完成再重试'],
    };
  }

  let task = null;
  const remaining = [];
  const warnings = [];
  let succeeded = 0;
  let allItems = [];
  let processedCount = 0;
  let progressInitialized = false;
  try {
    const readRes = await readCleanupTaskFile(taskPath);
    if (readRes.state === 'missing') {
      return { taskId: cleanId, status: 'completed', succeeded: 0, remaining: 0, warnings: [] };
    }
    if (readRes.state === 'read_error') {
      return {
        taskId: cleanId,
        status: 'pending_retry',
        succeeded: 0,
        remaining: null,
        readError: readRes.error,
        warnings: [`读取清理任务文件失败（${readRes.error}），已保留待核查状态，未标记完成`],
      };
    }
    task = readRes.task;
    if (!isValidCleanupTaskRecord(task, cleanId)) {
      throw new Error(`清理任务不存在或格式非法：${cleanId}`);
    }
    // Already completed (e.g. previous run persisted terminal `completed` state before an unlink EBUSY! R2-9):
    // NEVER re-dispatch already-cleaned items; only retry removing the finished task file!
    if (task.status === 'completed' || task.items.length === 0) {
      const cleanupWarnings = [];
      try {
        await fs.unlink(taskPath);
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          cleanupWarnings.push(`清理已完成，但移除已完成任务文件失败（${err?.code || err?.message || 'IO_ERROR'}），不会重复派发`);
        }
      }
      return { taskId: cleanId, status: 'completed', succeeded: 0, remaining: 0, warnings: cleanupWarnings };
    }

    const diag = await store.listRunsWithDiagnostics();
    if (diag.hasReadFailures) {
      if (task.status !== 'pending_retry') {
        await persistCleanupTask(
          { ...task, recordType: 'cleanup_task', status: 'pending_retry', updatedAt: new Date().toISOString() },
          rp,
        );
      }
      return {
        taskId: cleanId,
        status: 'pending_retry',
        succeeded: 0,
        remaining: task.items.length,
        warnings: ['读取存活工单目录失败，为防误删受引用对话已暂缓本次重试'],
      };
    }

    // Mark in_progress on disk while holding the exclusive task lock (R2-25)
    await persistCleanupTask(
      { ...task, recordType: 'cleanup_task', status: 'in_progress', updatedAt: new Date().toISOString() },
      rp,
    );

    const protectedKeys = new Set();
    if (currentConversationId) protectedKeys.add(makeSessionKey('agy', currentConversationId));
    for (const r of diag.runs) {
      for (const ep of Object.values(r.participants || {})) {
        if (ep?.sessionId) protectedKeys.add(makeSessionKey(ep.provider, ep.sessionId));
      }
      for (const s of r.spawnedSessions || []) {
        if (s?.sessionId) protectedKeys.add(makeSessionKey(s.provider, s.sessionId));
      }
    }

    allItems = Array.isArray(task.items) ? task.items : [];

    const verifier = createCodexCleanupVerifier({ rp, verifyCodexThreadFn, createCodexClientFn });

    try {
      progressInitialized = true;
      const checkpointRetryProgress = async (nextProcessedCount) => {
        processedCount = nextProcessedCount;
        await checkpointCleanupJournal({
          taskId: cleanId,
          createdAt: task.createdAt,
          remainingItems: [...remaining, ...allItems.slice(processedCount)],
          rp,
        });
      };
      for (let itemIdx = 0; itemIdx < allItems.length; itemIdx++) {
        const item = allItems[itemIdx];
        if (!item?.sessionId) {
          await checkpointRetryProgress(itemIdx + 1);
          continue;
        }
        if (protectedKeys.has(makeSessionKey(item.provider, item.sessionId))) {
          warnings.push(`${item.provider}:${item.sessionId.slice(0, 8)} 已被存活工单引用，跳过保护`);
          await checkpointRetryProgress(itemIdx + 1);
          continue;
        }
        if (item.provider === 'agy') {
          if (item.unconfirmedCmdId) {
            const prev = await probeUnconfirmedCleanupCommand(item.unconfirmedCmdId, item.sessionId, rp);
            if (prev.state === 'succeeded') {
              succeeded += 1;
              await checkpointRetryProgress(itemIdx + 1);
              continue;
            }
            if (prev.state === 'protected') {
              warnings.push(`agy:${item.sessionId.slice(0, 8)} 经前次后台指令核实已受保护，不再重复清理`);
              await checkpointRetryProgress(itemIdx + 1);
              continue;
            }
            if (prev.state === 'in_flight') {
              warnings.push(`agy:${item.sessionId.slice(0, 8)} 前次清理指令仍在后台执行，暂不重复派发`);
              remaining.push(item);
              await checkpointRetryProgress(itemIdx + 1);
              continue;
            }
          }

          const r =
            typeof dispatchConversationCleanup === 'function'
              ? await dispatchConversationCleanup({ action: item.action, agyIds: [item.sessionId], currentConversationId })
              : await cleanupAgyConversationsSafely({
                  store,
                  action: item.action,
                  agyIds: [item.sessionId],
                  currentConversationId,
                  runtimePaths: rp,
                });
          const protectedList = Array.isArray(r?.protectedIds) ? r.protectedIds : [];
          if (protectedList.includes(item.sessionId)) {
            warnings.push(`agy:${item.sessionId.slice(0, 8)} 已被存活工单或当前宿主引用，已自动保护`);
            await checkpointRetryProgress(itemIdx + 1);
            continue;
          }
          // Require zero `failedIds` AND positive processed count / `ok === true` (R1-12)!
          const failedList = Array.isArray(r?.failedIds) ? r.failedIds : [];
          const agySucceeded =
            failedList.length === 0 &&
            (Boolean(r?.ok) || Number(r?.archivedCount || 0) > 0 || Number(r?.deletedCount || 0) > 0);
          if (agySucceeded) {
            succeeded += 1;
          } else {
            const nextItem = { ...item };
            if (r?.unconfirmedCmdId) nextItem.unconfirmedCmdId = r.unconfirmedCmdId;
            else delete nextItem.unconfirmedCmdId;
            remaining.push(nextItem);
          }
          await checkpointRetryProgress(itemIdx + 1);
        } else if (item.provider === 'codex') {
          const check = await verifier.check(item);
          const verdict = classifyCodexOptionACheck(check);
          if (verdict.disposition === 'retry') {
            warnings.push(`Codex ${item.sessionId.slice(0, 8)} 暂未核验完成，保留在待重试列表：${verdict.reason}`);
            remaining.push(buildCodexCleanupItem(item, item.action, { error: verdict.reason }));
            await checkpointRetryProgress(itemIdx + 1);
            continue;
          }
          if (verdict.disposition === 'protect_permanent') {
            warnings.push(`Codex ${item.sessionId.slice(0, 8)} 重试前复查按方案 A 永久保留：${verdict.reason}`);
            await checkpointRetryProgress(itemIdx + 1);
            continue;
          }
          if (verdict.disposition === 'already_cleaned') {
            succeeded += 1;
            await checkpointRetryProgress(itemIdx + 1);
            continue;
          }
          const res =
            typeof executeCodexCleanupFn === 'function'
              ? await executeCodexCleanupFn({ threadId: item.sessionId, action: item.action })
              : await executeOfficialCodexThreadCleanup({ threadId: item.sessionId, action: item.action, runtimePaths: rp });
          if (res?.ok) succeeded += 1;
          else remaining.push(buildCodexCleanupItem(item, item.action, { error: res?.error || '官方清理调用失败' }));
          await checkpointRetryProgress(itemIdx + 1);
        } else {
          await checkpointRetryProgress(itemIdx + 1);
        }
      }
    } finally {
      await verifier.close();
    }

    if (remaining.length === 0) {
      await finalizeCompletedCleanupJournal({ task, taskId: cleanId, warnings, rp });
      return { taskId: cleanId, status: 'completed', succeeded, remaining: 0, warnings };
    }
    await persistCleanupTask(
      { ...task, recordType: 'cleanup_task', status: 'pending_retry', items: remaining, updatedAt: new Date().toISOString() },
      rp,
    );
    return { taskId: cleanId, status: 'pending_retry', succeeded, remaining: remaining.length, warnings };
  } catch (err) {
    if (task && isValidCleanupTaskRecord(task, cleanId)) {
      // Persist ONLY remaining + unprocessed tail so already-succeeded items before the crash are NEVER re-dispatched (R2-9)!
      const tailItems = progressInitialized ? [...remaining, ...allItems.slice(processedCount)] : task.items;
      await persistCleanupTask(
        {
          ...task,
          recordType: 'cleanup_task',
          status: tailItems.length > 0 ? 'pending_retry' : 'completed',
          items: tailItems,
          updatedAt: new Date().toISOString(),
        },
        rp,
      ).catch(() => {});
    }
    throw err;
  } finally {
    await releaseAtomicLock(taskLockPath, taskLock.lockToken).catch(() => {});
  }
}

/**
 * Dismisses a pending cleanup task record WITHOUT deleting or archiving any remaining AgY/Codex conversations.
 * Shares the exact same `SAFE_CLEANUP_TASK_ID_RE`, per-task exclusive lock (`cleanup-task-<id>.lock`),
 * decoy-JSON guard, and atomic completed-then-unlink journal contract as `retryCleanupTask`.
 */
export async function dismissCleanupTask({
  taskId,
  store = null,
  runtimePaths = null,
}) {
  const rp = resolveRuntimePaths(runtimePaths || store?.runtimePaths || DEFAULT_RUNTIME_PATHS);
  const { cleanId, filePath: taskPath } = resolveSafeChildJsonPath(rp.cleanupTasksDir, taskId, {
    label: 'taskId',
    pattern: SAFE_CLEANUP_TASK_ID_RE,
  });

  const taskLockPath = path.join(rp.locksDir, `cleanup-task-${cleanId}.lock`);
  let taskLock = await acquireAtomicLock(taskLockPath, {
    owner: 'dismiss_cleanup_task',
    taskId: cleanId,
    state: 'in_progress',
  });
  if (!taskLock.ok && taskLock.code === 'LOCKED') {
    taskLock = await takeoverDeadLock(taskLockPath, {
      owner: 'dismiss_cleanup_task',
      taskId: cleanId,
      state: 'in_progress',
    });
  }
  if (!taskLock.ok) {
    const curTask = await readJsonSafe(taskPath, null);
    return {
      taskId: cleanId,
      status: 'in_progress',
      busy: true,
      dismissed: false,
      remaining: Array.isArray(curTask?.items) ? curTask.items.length : 0,
      warnings: ['该清理任务当前正在执行中，请等待本次完成后再放弃'],
    };
  }

  const warnings = [];
  try {
    const readRes = await readCleanupTaskFile(taskPath);
    if (readRes.state === 'missing') {
      return { taskId: cleanId, status: 'dismissed', dismissed: true, preservedCount: 0, warnings };
    }
    if (readRes.state === 'read_error') {
      try {
        await fs.unlink(taskPath);
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          return {
            taskId: cleanId,
            status: 'pending_retry',
            dismissed: false,
            warnings: [`移除损坏的清理任务文件失败（${err?.code || err?.message || 'IO_ERROR'}）`],
          };
        }
      }
      return { taskId: cleanId, status: 'dismissed', dismissed: true, preservedCount: 0, warnings };
    }
    const task = readRes.task;
    if (!isValidCleanupTaskRecord(task, cleanId)) {
      throw new Error(`清理任务不存在或格式非法：${cleanId}`);
    }
    const preservedCount = Array.isArray(task.items) ? task.items.length : 0;
    await finalizeCompletedCleanupJournal({ task, taskId: cleanId, warnings, rp });
    return { taskId: cleanId, status: 'dismissed', dismissed: true, preservedCount, warnings };
  } finally {
    await releaseAtomicLock(taskLockPath, taskLock.lockToken).catch(() => {});
  }
}
