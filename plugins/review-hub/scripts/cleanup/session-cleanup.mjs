import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_RUNTIME_PATHS,
  resolveRuntimePaths,
  updateAgyConversationArchived,
  deleteAgyConversation,
  isManagedRunArtifactDir,
  resolveRealPathInsideRoot,
  resolveCodexExe,
} from '../paths.mjs';
import {
  releaseAtomicLock,
  acquireSessionLockWithReclaim,
  isProtectedVisiblePrimaryAgySessionInRuns,
} from '../engine.mjs';
import {
  CodexAppServerClient,
  buildCodexReadonlyStartupFlags,
  verifyHiddenExecCodexThreadForCleanup,
} from '../providers.mjs';

export const SAFE_TEST_CACHE_SPECS = [
  { rel: '.pytest_cache', label: 'pytest 测试缓存 (.pytest_cache)' },
  { rel: '.ruff_cache', label: 'Ruff 静态检查缓存 (.ruff_cache)' },
  { rel: '.mypy_cache', label: 'Mypy 类型检查缓存 (.mypy_cache)' },
  { rel: 'htmlcov', label: '测试覆盖率 HTML 报告 (htmlcov)' },
  { rel: '.coverage', label: '测试覆盖率临时文件 (.coverage)' },
  { rel: '_local/tmp-tests', label: '本地临时测试输出 (_local/tmp-tests)' },
];

export function isDefaultCleanableStatus(status) {
  return ['completed', 'error'].includes(String(status || ''));
}

export async function calcPathStats(targetPath, maxDepth = 6) {
  let fileCount = 0;
  let bytes = 0;
  let exists = false;

  async function walk(p, depth) {
    let lst;
    try {
      lst = await fs.lstat(p);
    } catch {
      return;
    }
    exists = true;
    if (lst.isSymbolicLink()) return;
    if (lst.isFile()) {
      fileCount += 1;
      bytes += lst.size || 0;
      return;
    }
    if (lst.isDirectory() && depth < maxDepth) {
      let entries;
      try {
        entries = await fs.readdir(p, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        await walk(path.join(p, e.name), depth + 1);
      }
    }
  }

  if (targetPath) await walk(targetPath, 0);
  return { exists, fileCount, bytes };
}

export function makeSessionKey(provider, sessionId) {
  return `${String(provider || 'agy').toLowerCase()}:${String(sessionId || '').trim()}`;
}

export function buildCodexCleanupItem(entry, action, extra = {}) {
  return {
    provider: 'codex',
    sessionId: entry.sessionId,
    action,
    codexChannel: entry.codexChannel || '',
    ownedClientIds: entry.ownedClientIds || [],
    ...extra,
  };
}

// Shared online verifier for first cleanup and retry. Paths/rollouts are never deletion evidence.
export function createCodexCleanupVerifier({ rp, verifyCodexThreadFn, createCodexClientFn = null }) {
  let client = null;
  let initAttempted = false;
  return {
    async check(entry) {
      if (entry.codexChannel !== 'exec' || entry.userTakenOver) {
        return { status: 'taken_over', reason: '旧版桌面可见或已接管的 Codex 对话按方案 A 永久保护' };
      }
      if (typeof verifyCodexThreadFn === 'function') return verifyCodexThreadFn(entry);
      if (!initAttempted) {
        initAttempted = true;
        try {
          if (typeof createCodexClientFn === 'function') {
            client = await createCodexClientFn({ runtimePaths: rp });
          } else {
            const codexExe = await resolveCodexExe(rp);
            if (codexExe) {
              const flags = await buildCodexReadonlyStartupFlags({ runtimePaths: rp, workspacePath: rp.tmpBaseDir });
              client = new CodexAppServerClient({
                codexExe, startupFlags: flags, cwd: rp.tmpBaseDir,
                env: { ...process.env, CODEX_HOME: rp.codexHomeDir },
              });
            }
          }
          if (client) {
            await client.start();
            await client.initialize({ experimentalApi: true });
          }
        } catch {
          if (client) await client.close().catch(() => {});
          client = null;
        }
      }
      return verifyHiddenExecCodexThreadForCleanup(client, { threadId: entry.sessionId });
    },
    async close() {
      if (client) await client.close().catch(() => {});
    },
  };
}

/**
 * Single authoritative Option A classification for Codex cleanup (R1-6, R2-24):
 * Shared identically between initial `executeCleanup` and `retryCleanupTask` so transient
 * `unverified` / `active_turn` checks ALWAYS stay retryable instead of being silently dropped.
 */
export function classifyCodexOptionACheck(check) {
  const st = String(check?.status || 'unverified');
  if (st === 'already_absent') return { disposition: 'already_cleaned' };
  if (st === 'clean_hidden_exec') return { disposition: 'proceed_cleanup' };
  if (st === 'unverified' || st === 'active_turn') {
    return {
      disposition: 'retry',
      reason: check?.reason || '暂未完成方案 A 在线核验，保留在待重试清单',
    };
  }
  if (st === 'taken_over' || st === 'user_existing') {
    return {
      disposition: 'protect_permanent',
      reason: check?.reason || '检测到用户接管或非本总控台创建，按方案 A 永久保留',
    };
  }
  if (st === 'clean_owned') {
    return {
      disposition: 'protect_permanent',
      reason: 'Codex 桌面可见对话按方案 A 自动保留（如需删除请直接在 Codex 客户端操作）',
    };
  }
  return {
    disposition: 'retry',
    reason: check?.reason || `未知核验状态 (${st})，暂留待重试清单`,
  };
}

/**
 * Single authoritative AgY conversation cleanup executor (R2-26):
 * Acquires `session-agy-<hash>.lock` and re-verifies surviving-run references from disk
 * right before archiving/deleting each AgY conversation. Shared by orchestrator, mcp-server, and cleanup.mjs!
 */
export async function cleanupAgyConversationsSafely({
  store,
  action = 'archive',
  agyIds = [],
  currentConversationId = null,
  runtimePaths = null,
  onItemSettled = null,
} = {}) {
  const rp = resolveRuntimePaths(runtimePaths || store?.runtimePaths || DEFAULT_RUNTIME_PATHS);
  const convAction = action === 'delete' ? 'delete' : 'archive';
  const ids = Array.isArray(agyIds) ? agyIds.filter(Boolean) : [];
  let archivedCount = 0;
  let deletedCount = 0;
  const archivedIds = [];
  const deletedIds = [];
  const failedIds = [];
  const protectedIds = [];
  const warnings = [];
  let noLsEnv = false;

  for (let idx = 0; idx < ids.length; idx++) {
    const cid = ids[idx];
    let itemOutcome = 'failed';
    if (currentConversationId && cid === currentConversationId) {
      protectedIds.push(cid);
      itemOutcome = 'protected';
      warnings.push(`对话 ${String(cid).slice(0, 8)} 为当前宿主对话，已自动保护不清理`);
      if (typeof onItemSettled === 'function') await onItemSettled({ cid, outcome: itemOutcome, idx });
      continue;
    }
    const sLockPath = store.getSessionLockPath('agy', cid);
    const sLock = await acquireSessionLockWithReclaim({
      lockPath: sLockPath,
      meta: {
        owner: 'cleanup_conversations',
        provider: 'agy',
        sessionId: cid,
        state: 'cleaning',
      },
      store,
      provider: 'agy',
      sessionId: cid,
      runtimePaths: rp,
    });
    if (!sLock.ok) {
      failedIds.push(cid);
      itemOutcome = 'failed';
      warnings.push(
        sLock.code === 'UNVERIFIED_REMOTE_ACTIVE'
          ? `对话 ${String(cid).slice(0, 8)} 仍保留未证实停机锁（${sLock.reason || 'unverified_remote_active'}），已跳过清理`
          : `对话 ${String(cid).slice(0, 8)} 当前正被活动任务锁定，已跳过清理`,
      );
      if (typeof onItemSettled === 'function') await onItemSettled({ cid, outcome: itemOutcome, idx });
      continue;
    }
    try {
      const runsDiag = await store.listRunsWithDiagnostics();
      if (runsDiag.hasReadFailures) {
        failedIds.push(cid);
        itemOutcome = 'failed';
        warnings.push(`对话 ${String(cid).slice(0, 8)} 清理前复核存活工单读盘失败，已保守跳过`);
      } else {
        const isStillReferenced = runsDiag.runs.some(
          (r) =>
            Object.values(r.participants || {}).some((ep) => ep?.provider === 'agy' && ep?.sessionId === cid) ||
            (r.spawnedSessions || []).some((s) => s?.provider === 'agy' && s?.sessionId === cid),
        );
        if (isStillReferenced) {
          protectedIds.push(cid);
          itemOutcome = 'protected';
          warnings.push(`对话 ${String(cid).slice(0, 8)} 已被存活工单引用，已自动保护不清理`);
        } else {
          const r =
            convAction === 'delete'
              ? await deleteAgyConversation(cid, 6000, rp)
              : await updateAgyConversationArchived(cid, true, 6000, rp);
          if (r.ok) {
            if (convAction === 'delete') {
              deletedCount += 1;
              deletedIds.push(cid);
              itemOutcome = 'deleted';
            } else {
              archivedCount += 1;
              archivedIds.push(cid);
              itemOutcome = 'archived';
            }
          } else {
            failedIds.push(cid);
            itemOutcome = 'failed';
            if (r.noLsEnv) noLsEnv = true;
            warnings.push(`对话 ${String(cid).slice(0, 8)} 处理失败：${r.error || '未知错误'}`);
          }
        }
      }
    } finally {
      await releaseAtomicLock(sLockPath, sLock.lockToken).catch(() => {});
    }
    if (typeof onItemSettled === 'function') await onItemSettled({ cid, outcome: itemOutcome, idx });
  }
  if (noLsEnv) {
    warnings.push('后台编排器未在线，暂未能处理 Antigravity 临时对话（已记入可重试清理清单）');
  }
  return { archivedCount, deletedCount, archivedIds, deletedIds, failedIds, protectedIds, warnings, noLsEnv };
}

/**
 * Collects ONLY sessions positively recorded as hub-created in `run.spawnedSessions` (R1-12, R2-2).
 * NEVER guesses ownership from `[` title prefixes or sweeps legacy Codex slots lacking creation proof!
 */
export function collectRunAutoCreatedSessions(run, agyConvMap = new Map(), { allRuns } = {}) {
  const out = [];
  const seen = new Set();
  if (!Array.isArray(run?.spawnedSessions) || run.spawnedSessions.length === 0) {
    return out;
  }
  for (const entry of run.spawnedSessions) {
    if (!entry?.sessionId) continue;
    if (entry.creationOrigin === 'user_existing') continue;
    if (entry.provider === 'agy' && isProtectedVisiblePrimaryAgySessionInRuns(allRuns || [run], entry.sessionId)) continue;
    const key = makeSessionKey(entry.provider, entry.sessionId);
    if (seen.has(key)) continue;
    seen.add(key);
    const agyInfo = entry.provider === 'agy' ? agyConvMap.get(entry.sessionId) : null;
    out.push({
      provider: entry.provider || 'agy',
      sessionId: entry.sessionId,
      role: entry.role || '',
      label: entry.label || entry.role || '临时对话',
      title: agyInfo?.title || entry.title || `${entry.label || entry.role || '会话'} (${entry.sessionId.slice(0, 8)})`,
      rotatedOut: Boolean(entry.rotatedOut),
      userTakenOver: Boolean(entry.userTakenOver),
      ownedClientIds: Array.isArray(entry.ownedClientIds) ? entry.ownedClientIds : [],
      codexChannel: entry.codexChannel || '',
      alreadyArchived: Boolean(agyInfo?.archived || entry.autoArchived),
    });
  }
  return out;
}

export function countUnprovableLegacySessions(run) {
  const spawnedKeys = new Set(
    (run?.spawnedSessions || [])
      .filter((s) => s?.sessionId && s.creationOrigin !== 'user_existing')
      .map((s) => makeSessionKey(s.provider, s.sessionId)),
  );
  let count = 0;
  for (const ep of Object.values(run?.participants || {})) {
    if (!ep?.sessionId) continue;
    // User's own existing chats (`user_existing`) are intentionally excluded from `spawnedSessions`
    // and silently protected — never count them as unprovable legacy warnings!
    if (ep.creationOrigin === 'user_existing') continue;
    if (!spawnedKeys.has(makeSessionKey(ep.provider, ep.sessionId))) {
      count += 1;
    }
  }
  return count;
}

/**
 * Shared orphan scanner using `isManagedRunArtifactDir` — NEVER targets `_local/review-hub/designs/`
 * and enforces realpath containment against `authorizedRoot` to defeat Windows junctions on `_local` (R2-28)!
 */
export async function scanOrphanDirsInRoot(rootDir, liveRunIdSet, authorizedRoot = null) {
  const orphans = [];
  let entries;
  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch {
    return orphans;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (liveRunIdSet.has(e.name)) continue;
    const full = path.join(rootDir, e.name);
    if (!(await isManagedRunArtifactDir(e.name, full, rootDir, authorizedRoot))) continue;
    const stats = await calcPathStats(full);
    orphans.push({
      runId: e.name,
      path: full,
      rootDir,
      authorizedRoot,
      fileCount: stats.fileCount,
      bytes: stats.bytes,
    });
  }
  return orphans;
}

export async function scanTempTestDirs(tmpBaseDir, minAgeMs = 10 * 60_000) {
  const found = [];
  let entries;
  try {
    entries = await fs.readdir(tmpBaseDir, { withFileTypes: true });
  } catch {
    return found;
  }
  const now = Date.now();
  const prefixRe = /^rh-(?:docs|bat|clean-chat|dlf-[ab]|cleanup|codex|test)-/i;
  for (const e of entries) {
    if (!e.isDirectory() || !prefixRe.test(e.name)) continue;
    const full = path.join(tmpBaseDir, e.name);
    try {
      const lst = await fs.lstat(full);
      if (lst.isSymbolicLink()) continue;
      const containment = await resolveRealPathInsideRoot(full, tmpBaseDir);
      if (!containment.ok) continue;
      if (minAgeMs > 0 && now - lst.mtimeMs < minAgeMs) continue;
      const stats = await calcPathStats(full);
      found.push({
        id: `tmp:${e.name}`,
        label: `临时测试目录 (${e.name})`,
        path: full,
        kind: 'tmpdir',
        fileCount: stats.fileCount,
        bytes: stats.bytes,
      });
    } catch {
      // ignore
    }
  }
  return found;
}
