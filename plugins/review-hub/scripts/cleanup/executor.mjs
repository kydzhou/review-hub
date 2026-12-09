import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  DEFAULT_RUNTIME_PATHS,
  resolveRuntimePaths,
  resolveDefaultWorkspace,
  listAgyMainConversations,
  isManagedRunArtifactDir,
  resolveRealPathInsideRoot,
} from '../paths.mjs';
import {
  acquireAtomicLock,
  releaseAtomicLock,
  collectProtectedVisiblePrimaryAgySessionIds,
} from '../engine.mjs';
import { executeOfficialCodexThreadCleanup } from '../providers.mjs';
import {
  SAFE_TEST_CACHE_SPECS,
  calcPathStats,
  cleanupAgyConversationsSafely,
  collectRunAutoCreatedSessions,
  makeSessionKey,
  buildCodexCleanupItem,
  createCodexCleanupVerifier,
  classifyCodexOptionACheck,
  scanOrphanDirsInRoot,
  scanTempTestDirs,
} from './session-cleanup.mjs';
import {
  persistCleanupTask,
  checkpointCleanupJournal,
  finalizeCompletedCleanupJournal,
} from './journal-and-preview.mjs';

/**
 * Safe one-click cleanup executor:
 *  - Processes ONLY 3 explicit preview-confirmed target lists (`runIds`, `orphanPaths`, `selectedCachePaths` — empty `[]` ALWAYS deletes 0!)
 *  - Uses `store.deleteRunSafely` (same single entry as single-run delete!)
 *  - Enforces Option A protection & pure official protocol for Codex (NEVER unlinks `.jsonl` directly!)
 *  - Persists retryable cleanup task ledger on partial failures.
 */
export const DEFAULT_CLEANUP_CONVERSATION_ACTION = 'delete';

export async function executeCleanup({
  store,
  workspacePath = '',
  runIds = [],
  runVersions = null, // Map/object: { [runId]: expectedVersion } captured from preview (R2-26)
  runTargets = null, // Optional array: [{ runId, expectedVersion }]
  orphanPaths = null,
  conversationAction = DEFAULT_CLEANUP_CONVERSATION_ACTION, // 'delete' | 'archive' | 'none'
  cleanTestCaches = false,
  selectedCachePaths = null,
  currentConversationId = null,
  agyConversations = null,
  dispatchConversationCleanup = null,
  verifyCodexThreadFn = null,
  executeCodexCleanupFn = null,
  runtimePaths = null,
  tmpMinAgeMs = 10 * 60_000,
  isRunActiveFn = null,
} = {}) {
  const rp = resolveRuntimePaths(runtimePaths || store?.runtimePaths || DEFAULT_RUNTIME_PATHS);
  const diag = await store.listRunsWithDiagnostics();
  const allRuns = diag.runs;
  const warnings = [];
  if (diag.hasReadFailures) {
    warnings.push('工单目录存在读取失败文件，已跳过全部孤儿目录与跨单会话删除保护');
  }

  const agyList = Array.isArray(agyConversations)
    ? agyConversations
    : await listAgyMainConversations(120, rp).catch(() => []);
  const agyConvMap = new Map(agyList.map((c) => [c.id, c]));

  // Normalize versioned run targets (R2-26, R2-27): require positive integer version for every run target
  const expectedVersionByRunId = new Map();
  const requestedSet = new Set();
  if (Array.isArray(runTargets) && runTargets.length > 0) {
    for (const t of runTargets) {
      const rid = String(t?.runId || t?.id || '').trim();
      if (!rid) continue;
      requestedSet.add(rid);
      if (Number.isInteger(t?.expectedVersion) && t.expectedVersion >= 1) {
        expectedVersionByRunId.set(rid, t.expectedVersion);
      }
    }
  }
  for (const rawId of runIds || []) {
    const rid = String(rawId || '').trim();
    if (!rid) continue;
    requestedSet.add(rid);
    if (runVersions && Number.isInteger(runVersions[rid]) && runVersions[rid] >= 1) {
      expectedVersionByRunId.set(rid, runVersions[rid]);
    }
  }

  // Crash-safe durable intent journal + exclusive per-task lock BEFORE first destructive delete (R2-25, R2-29):
  // Pre-collect candidate sessions from requested runs so a mid-cleanup crash never orphans their cleanup list,
  // and hold `cleanup-task-<id>.lock` with `status: 'in_progress'` so concurrent retries cannot race!
  let journalTaskId = null;
  let journalTaskLockPath = null;
  let journalTaskLockToken = null;
  let journalSnapshotItems = [];
  if ((conversationAction === 'archive' || conversationAction === 'delete') && requestedSet.size > 0 && !diag.hasReadFailures) {
    const preIntentItems = [];
    const seenPre = new Set();
    for (const r of allRuns) {
      if (!requestedSet.has(r.id)) continue;
      for (const s of collectRunAutoCreatedSessions(r, agyConvMap, { allRuns })) {
        if (s.provider === 'codex' && s.userTakenOver) continue;
        const k = makeSessionKey(s.provider, s.sessionId);
        if (seenPre.has(k)) continue;
        seenPre.add(k);
        preIntentItems.push(s.provider === 'codex'
          ? buildCodexCleanupItem(s, conversationAction)
          : { provider: s.provider, sessionId: s.sessionId, action: conversationAction });
      }
    }
    if (preIntentItems.length > 0) {
      journalTaskId = `cln-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      journalTaskLockPath = path.join(rp.locksDir, `cleanup-task-${journalTaskId}.lock`);
      const lockRes = await acquireAtomicLock(journalTaskLockPath, {
        owner: 'execute_cleanup',
        taskId: journalTaskId,
        state: 'in_progress',
      });
      if (lockRes.ok) journalTaskLockToken = lockRes.lockToken;
      journalSnapshotItems = preIntentItems;
      await persistCleanupTask(
        {
          taskId: journalTaskId,
          recordType: 'cleanup_task',
          status: 'in_progress',
          createdAt: new Date().toISOString(),
          items: preIntentItems,
        },
        rp,
      );
    }
  }

  try {
    const deletedRuns = [];
    const survivingRequested = [];
    let freedBytes = 0;
    let removedFiles = 0;
    let deletedArtifactDirs = 0;
    const candidateAgyIds = new Set();
    const candidateCodexMap = new Map(); // sessionId -> { sessionId, ownedClientIds, userTakenOver }

    // 1. Delete selected runs through unified `store.deleteRunSafely` with MANDATORY version check (R2-26, R2-27, R2-28)
    for (const r of allRuns) {
      if (!requestedSet.has(r.id)) continue;
      const expectedVersion = expectedVersionByRunId.has(r.id) ? expectedVersionByRunId.get(r.id) : null;
      const delRes = await store.deleteRunSafely(r.id, {
        expectedVersion,
        requireExpectedVersion: true,
        removeArtifacts: true,
        reason: 'cleanup',
        isActiveInProcess: typeof isRunActiveFn === 'function' ? Boolean(isRunActiveFn(r.id)) : false,
        excludePrimaryPropagationRunIds: requestedSet,
      });
      if (!delRes.deleted) {
        warnings.push(`工单「${r.title}」已保护跳过：${delRes.reason}`);
        survivingRequested.push(r);
        continue;
      }
      deletedRuns.push(delRes.run);
      // Report freed bytes / files / dir count directly from the unified `deleteRunSafely` per-directory results
      // (covers workspace artifacts, fallback stateDir/artifacts, AND stateDir/diagnostics consistently! R2-13, R2-28)
      const removedStats = Array.isArray(delRes.removedArtifactStats) ? delRes.removedArtifactStats : [];
      for (const st of removedStats) {
        freedBytes += Number(st.bytes || 0);
        removedFiles += Number(st.fileCount || 0);
        deletedArtifactDirs += 1;
      }
      if (Array.isArray(delRes.failedArtifactDirs) && delRes.failedArtifactDirs.length > 0) {
        warnings.push(`工单「${r.title}」部分过程/诊断目录删除失败，未计入释放空间`);
      }
      if (Array.isArray(delRes.warnings) && delRes.warnings.length > 0) {
        warnings.push(...delRes.warnings);
      }

      for (const s of collectRunAutoCreatedSessions(r, agyConvMap, { allRuns })) {
        if (s.provider === 'agy') candidateAgyIds.add(s.sessionId);
        else if (s.provider === 'codex') {
          const prev = candidateCodexMap.get(s.sessionId);
          candidateCodexMap.set(s.sessionId, {
            sessionId: s.sessionId,
            userTakenOver: Boolean(prev?.userTakenOver || s.userTakenOver),
            ownedClientIds: Array.from(new Set([...(prev?.ownedClientIds || []), ...(s.ownedClientIds || [])])),
            codexChannel: s.codexChannel || prev?.codexChannel || '',
          });
        }
      }
    }

    // Selected runs were excluded from propagation to preserve their preview versions.
    // After all deletion outcomes are known, persist protection to any surviving origins.
    if (deletedRuns.length > 0 && survivingRequested.length > 0) {
      const deletedProtectedIds = collectProtectedVisiblePrimaryAgySessionIds(deletedRuns);
      try {
        await store.syncVisiblePrimaryProtectionToOriginRuns(deletedProtectedIds);
      } catch (err) {
        warnings.push(`主责会话保护标记补固化失败（本轮主责会话仍受保护，请核查后再清理存活工单）：${err?.message || String(err)}`);
      }
    }
    const deletedRunIds = deletedRuns.map((r) => r.id);

    // Re-verify surviving runs from disk BEFORE touching any conversations or orphan dirs!
    const freshDiag = await store.listRunsWithDiagnostics();
    const anyReadFailures = Boolean(diag.hasReadFailures || freshDiag.hasReadFailures);
    if (freshDiag.hasReadFailures && !diag.hasReadFailures) {
      warnings.push('删除后复扫工单目录存在读取异常，已阻断孤儿目录与跨单会话即时清理，并将待处理会话保留在可重试任务清单中');
    }
    const latestSurviving = freshDiag.runs;
    const protectedKeys = new Set();
    if (currentConversationId) protectedKeys.add(makeSessionKey('agy', currentConversationId));
    for (const cid of collectProtectedVisiblePrimaryAgySessionIds(allRuns)) {
      protectedKeys.add(makeSessionKey('agy', cid));
    }
    for (const r of latestSurviving) {
      for (const ep of Object.values(r.participants || {})) {
        if (ep?.sessionId) protectedKeys.add(makeSessionKey(ep.provider, ep.sessionId));
      }
      for (const s of r.spawnedSessions || []) {
        if (s?.sessionId) protectedKeys.add(makeSessionKey(s.provider, s.sessionId));
      }
    }

    let skippedProtectedConversations = 0;
    for (const cid of Array.from(candidateAgyIds)) {
      if (protectedKeys.has(makeSessionKey('agy', cid))) {
        candidateAgyIds.delete(cid);
        skippedProtectedConversations += 1;
      }
    }
    for (const [cid, entry] of Array.from(candidateCodexMap.entries())) {
      if (protectedKeys.has(makeSessionKey('codex', cid)) || entry.userTakenOver) {
        candidateCodexMap.delete(cid);
        skippedProtectedConversations += 1;
      }
    }

    const workspaces = new Set();
    if (workspacePath) workspaces.add(path.resolve(workspacePath));
    else {
      const fallbackWs = await resolveDefaultWorkspace(rp);
      if (fallbackWs) workspaces.add(path.resolve(fallbackWs));
    }
    for (const r of allRuns) {
      if (r.workspacePath) workspaces.add(path.resolve(r.workspacePath));
    }

    // 2. Remove ONLY explicitly confirmed orphan paths with realpath containment re-check (R1-9, R2-26, R2-28)
    const survivingIdSet = new Set(latestSurviving.map((r) => r.id));
    if (!anyReadFailures) {
      const allowedOrphans = new Map();
      const orphanRootSpecs = [
        ...Array.from(workspaces).map((ws) => ({ root: path.join(ws, '_local', 'review-hub'), authorizedRoot: ws })),
        { root: path.join(rp.stateDir, 'artifacts'), authorizedRoot: rp.stateDir },
        { root: path.join(rp.stateDir, 'diagnostics'), authorizedRoot: rp.stateDir },
      ];
      for (const spec of orphanRootSpecs) {
        const orphans = await scanOrphanDirsInRoot(spec.root, survivingIdSet, spec.authorizedRoot);
        for (const o of orphans) allowedOrphans.set(path.resolve(o.path), o);
      }

      const requestedOrphans = Array.isArray(orphanPaths)
        ? orphanPaths.map((p) => path.resolve(String(p)))
        : [];

      for (const target of requestedOrphans) {
        const info = allowedOrphans.get(target);
        if (!info) continue;
        if (!(await isManagedRunArtifactDir(info.runId, info.path, info.rootDir, info.authorizedRoot))) {
          warnings.push(`孤儿目录 ${info.runId || path.basename(info.path)} 实路径安全复核未通过，已跳过`);
          continue;
        }
        try {
          await fs.rm(info.path, { recursive: true, force: true });
          freedBytes += info.bytes;
          removedFiles += info.fileCount;
          deletedArtifactDirs += 1;
        } catch (err) {
          warnings.push(`孤儿目录 ${info.runId || path.basename(info.path)} 删除失败：${err?.code || err?.message || 'IO_ERROR'}`);
        }
      }
    }

    // 3. Clean ONLY explicitly confirmed whitelisted test caches with realpath containment re-check (R2-28)
    let deletedCacheItems = 0;
    if (cleanTestCaches) {
      const allowedCachePaths = new Map(); // resolvedPath -> { path, authorizedRoot }
      for (const ws of workspaces) {
        for (const spec of SAFE_TEST_CACHE_SPECS) {
          const full = path.resolve(ws, spec.rel);
          const check = await resolveRealPathInsideRoot(full, ws, { allowFile: true });
          if (check.ok) {
            allowedCachePaths.set(full, { path: full, authorizedRoot: ws });
          }
        }
      }
      const staleTmp = await scanTempTestDirs(rp.tmpBaseDir, tmpMinAgeMs);
      for (const t of staleTmp) {
        const resolvedTmp = path.resolve(t.path);
        allowedCachePaths.set(resolvedTmp, { path: resolvedTmp, authorizedRoot: rp.tmpBaseDir });
      }

      const requestedCaches = Array.isArray(selectedCachePaths)
        ? selectedCachePaths.map((p) => path.resolve(String(p)))
        : [];

      for (const p of requestedCaches) {
        const entry = allowedCachePaths.get(p);
        if (!entry) continue;
        const recheck = await resolveRealPathInsideRoot(p, entry.authorizedRoot, { allowFile: true });
        if (!recheck.ok) {
          warnings.push(`缓存路径 ${path.basename(p)} 实路径越界或为符号链接，已跳过`);
          continue;
        }
        const stats = await calcPathStats(p);
        if (!stats.exists) continue;
        try {
          await fs.rm(p, { recursive: true, force: true });
          freedBytes += stats.bytes;
          removedFiles += stats.fileCount;
          deletedCacheItems += 1;
        } catch (err) {
          warnings.push(`缓存目录 ${path.basename(p)} 删除失败：${err?.code || err?.message || 'IO_ERROR'}`);
        }
      }
    }

    // 4. Handle temporary conversations (AgY via single safe coordinator, Codex via Option A + pure official protocol!)
    // If post-delete re-scan saw read failures, NEVER unlink the journal — preserve all deleted-run candidates in `failedRetryItems` (R1-6, R2-24)!
    let archivedConversations = 0;
    let deletedConversations = 0;
    let alreadyCleanedConversations = 0;
    const failedRetryItems = [];
    const agyIds = anyReadFailures ? [] : Array.from(candidateAgyIds);
    const codexEntries = anyReadFailures ? [] : Array.from(candidateCodexMap.values());

    if (anyReadFailures && deletedRunIds.length > 0 && (conversationAction === 'archive' || conversationAction === 'delete')) {
      for (const cid of candidateAgyIds) {
        failedRetryItems.push({
          provider: 'agy',
          sessionId: cid,
          action: conversationAction,
          error: 'post_delete_read_failure',
        });
      }
      for (const entry of candidateCodexMap.values()) {
        failedRetryItems.push(buildCodexCleanupItem(entry, conversationAction, {
          error: 'post_delete_read_failure',
        }));
      }
    }

    // Update journal to reflect the exact non-protected candidate items while keeping `status: 'in_progress'` (R2-25)!
    const journalCreatedAt = new Date().toISOString();
    const toCodexJournalItem = (entry) => buildCodexCleanupItem(entry, conversationAction);
    const effectivePendingItems = [
      ...agyIds.map((sid) => ({ provider: 'agy', sessionId: sid, action: conversationAction })),
      ...codexEntries.map(toCodexJournalItem),
    ];
    if (journalTaskId && effectivePendingItems.length > 0 && !anyReadFailures) {
      journalSnapshotItems = effectivePendingItems;
      await checkpointCleanupJournal({
        taskId: journalTaskId,
        createdAt: journalCreatedAt,
        remainingItems: effectivePendingItems,
        rp,
      });
    }

    if ((conversationAction === 'archive' || conversationAction === 'delete') && agyIds.length > 0) {
      const agyFailedSoFar = [];
      const toAgyJournalItem = (sid, extra = {}) => ({
        provider: 'agy',
        sessionId: sid,
        action: conversationAction,
        ...extra,
      });
      // Advance durable journal per settled AgY item identically to `retryCleanupTask` (R2-5),
      // whether running through `dispatchConversationCleanup` (per-item) or `cleanupAgyConversationsSafely` (`onItemSettled`)!
      const checkpointAfterAgyItem = async (idx, outcome, extra = {}) => {
        if (outcome === 'failed') {
          agyFailedSoFar.push(toAgyJournalItem(agyIds[idx], extra));
        }
        if (journalTaskId && !anyReadFailures) {
          journalSnapshotItems = [
            ...failedRetryItems,
            ...agyFailedSoFar,
            ...agyIds.slice(idx + 1).map((sid) => toAgyJournalItem(sid)),
            ...codexEntries.map(toCodexJournalItem),
          ];
          await checkpointCleanupJournal({
            taskId: journalTaskId,
            createdAt: journalCreatedAt,
            remainingItems: journalSnapshotItems,
            rp,
          });
        }
      };

      if (typeof dispatchConversationCleanup === 'function') {
        for (let aIdx = 0; aIdx < agyIds.length; aIdx++) {
          const cid = agyIds[aIdx];
          const res = await dispatchConversationCleanup({
            action: conversationAction,
            agyIds: [cid],
            currentConversationId,
            ...(aIdx < agyIds.length - 1 ? { refreshCacheAfter: false } : {}),
          });
          const aCount = Number(res?.archivedCount || 0);
          const dCount = Number(res?.deletedCount || 0);
          const protList = Array.isArray(res?.protectedIds) ? res.protectedIds : [];
          const failList = Array.isArray(res?.failedIds) ? res.failedIds : [];
          archivedConversations += aCount;
          deletedConversations += dCount;
          skippedProtectedConversations += protList.length;
          if (Array.isArray(res?.warnings)) warnings.push(...res.warnings);
          const explicitSucceeded = new Set([
            ...(Array.isArray(res?.archivedIds) ? res.archivedIds : []),
            ...(Array.isArray(res?.deletedIds) ? res.deletedIds : []),
          ]);
          const isProtected = protList.includes(cid);
          const isSucceeded =
            !isProtected &&
            failList.length === 0 &&
            res?.ok !== false &&
            (explicitSucceeded.has(cid) || aCount > 0 || dCount > 0);
          if (isProtected) {
            await checkpointAfterAgyItem(aIdx, 'protected');
          } else if (isSucceeded) {
            await checkpointAfterAgyItem(aIdx, 'succeeded');
          } else {
            if (res?.error) {
              warnings.push(`Antigravity 对话清理返回异常（已保留未确认项待重试）：${res.error}`);
            } else if (res?.ok === false && (!Array.isArray(res?.warnings) || res.warnings.length === 0)) {
              warnings.push('Antigravity 对话清理未返回明确成功清单，已保留相关对话待重试');
            }
            await checkpointAfterAgyItem(
              aIdx,
              'failed',
              res?.unconfirmedCmdId ? { unconfirmedCmdId: res.unconfirmedCmdId } : {},
            );
          }
        }
        failedRetryItems.push(...agyFailedSoFar);
      } else {
        const res = await cleanupAgyConversationsSafely({
          store,
          action: conversationAction,
          agyIds,
          currentConversationId,
          runtimePaths: rp,
          onItemSettled: async ({ outcome, idx }) => {
            await checkpointAfterAgyItem(idx, outcome === 'failed' ? 'failed' : outcome);
          },
        });
        archivedConversations += Number(res?.archivedCount || 0);
        deletedConversations += Number(res?.deletedCount || 0);
        skippedProtectedConversations += Array.isArray(res?.protectedIds) ? res.protectedIds.length : 0;
        if (Array.isArray(res?.warnings)) warnings.push(...res.warnings);
        for (const fid of Array.isArray(res?.failedIds) ? res.failedIds : []) {
          failedRetryItems.push(toAgyJournalItem(fid));
        }
      }
    }

    // Option A Codex cleanup: NEVER unlinks `.jsonl` directly! Reuses full unified read-only startup flags (R1-3, R1-6, R1-9, R2-24)
    let codexProtectedByOptionA = 0;
    if ((conversationAction === 'archive' || conversationAction === 'delete') && codexEntries.length > 0) {
      const verifier = createCodexCleanupVerifier({ rp, verifyCodexThreadFn });
      const handledCodexIds = new Set();
      try {
        for (let cIdx = 0; cIdx < codexEntries.length; cIdx++) {
          const entry = codexEntries[cIdx];
          const check = await verifier.check(entry);

          const verdict = classifyCodexOptionACheck(check);
          if (verdict.disposition === 'retry') {
            handledCodexIds.add(entry.sessionId);
            failedRetryItems.push(buildCodexCleanupItem(entry, conversationAction, {
              error: verdict.reason,
            }));
            warnings.push(`Codex 对话 ${entry.sessionId.slice(0, 8)} 暂未核验完成，已记入待重试清单：${verdict.reason}`);
          } else if (verdict.disposition === 'protect_permanent') {
            handledCodexIds.add(entry.sessionId);
            codexProtectedByOptionA += 1;
            skippedProtectedConversations += 1;
            warnings.push(`Codex 对话 ${entry.sessionId.slice(0, 8)} 已按方案 A 永久保留：${verdict.reason}`);
          } else if (verdict.disposition === 'already_cleaned') {
            handledCodexIds.add(entry.sessionId);
            alreadyCleanedConversations += 1;
          } else {
            const execRes =
              typeof executeCodexCleanupFn === 'function'
                ? await executeCodexCleanupFn({ threadId: entry.sessionId, action: conversationAction })
                : await executeOfficialCodexThreadCleanup({
                    threadId: entry.sessionId,
                    action: conversationAction,
                    runtimePaths: rp,
                  });
            handledCodexIds.add(entry.sessionId);
            if (execRes?.ok) {
              if (conversationAction === 'delete') deletedConversations += 1;
              else archivedConversations += 1;
            } else {
              failedRetryItems.push(buildCodexCleanupItem(entry, conversationAction, {
                error: execRes?.error || '官方清理调用失败',
              }));
              warnings.push(`Codex 对话 ${entry.sessionId.slice(0, 8)} 官方清理失败（已记入可重试任务）：${execRes?.error || ''}`);
            }
          }
          // Per-item durable journal checkpoint after each settled Codex item (R2-8)!
          if (journalTaskId && !anyReadFailures) {
            journalSnapshotItems = [...failedRetryItems, ...codexEntries.slice(cIdx + 1).map(toCodexJournalItem)];
            await checkpointCleanupJournal({
              taskId: journalTaskId,
              createdAt: journalCreatedAt,
              remainingItems: journalSnapshotItems,
              rp,
            });
          }
        }
      } catch (initErr) {
        // If Codex client init or mid-loop throws, preserve ONLY unhandled remaining Codex items (R1-9, R2-29)!
        warnings.push(`Codex 官方连接初始化或清理异常，已将未完成 Codex 对话记入可重试清单：${initErr?.message || String(initErr)}`);
        for (const entry of codexEntries) {
          if (handledCodexIds.has(entry.sessionId)) continue;
          if (!failedRetryItems.some((f) => f.provider === 'codex' && f.sessionId === entry.sessionId)) {
            failedRetryItems.push(buildCodexCleanupItem(entry, conversationAction, {
              error: initErr?.message || 'client_init_failed',
            }));
          }
        }
      } finally {
        await verifier.close();
      }
    }

    let createdCleanupTaskId = null;
    if (failedRetryItems.length > 0) {
      createdCleanupTaskId = journalTaskId || `cln-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      await persistCleanupTask(
        {
          taskId: createdCleanupTaskId,
          recordType: 'cleanup_task',
          status: 'pending_retry',
          createdAt: journalCreatedAt,
          updatedAt: new Date().toISOString(),
          items: failedRetryItems,
        },
        rp,
      );
    } else if (journalTaskId) {
      // Shared completed-before-unlink finalizer (R2-8): persists `status: 'completed', items: []` BEFORE unlinking
      // so an EBUSY unlink error NEVER leaves an active `in_progress` file that re-dispatches already-cleaned chats!
      await finalizeCompletedCleanupJournal({
        task: { taskId: journalTaskId, createdAt: journalCreatedAt },
        taskId: journalTaskId,
        warnings,
        rp,
      });
    }

    return {
      deletedRuns: deletedRunIds.length,
      deletedRunIds,
      deletedArtifactDirs,
      deletedCacheItems,
      removedFiles,
      freedBytes,
      archivedConversations,
      deletedConversations,
      alreadyCleanedConversations,
      skippedProtectedConversations,
      codexProtectedByOptionA,
      createdCleanupTaskId,
      warnings,
    };
  } catch (err) {
    if (journalTaskId && journalSnapshotItems.length > 0) {
      await persistCleanupTask(
        {
          taskId: journalTaskId,
          recordType: 'cleanup_task',
          status: 'pending_retry',
          createdAt: new Date().toISOString(),
          items: journalSnapshotItems,
        },
        rp,
      ).catch(() => {});
    }
    throw err;
  } finally {
    if (journalTaskLockPath && journalTaskLockToken) {
      await releaseAtomicLock(journalTaskLockPath, journalTaskLockToken).catch(() => {});
    }
  }
}
