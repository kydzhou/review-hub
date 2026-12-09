import crypto from 'node:crypto';
import { DEFAULT_RUNTIME_PATHS, resolveRuntimePaths, resolveCodexExe } from '../paths.mjs';
import { CODEX_ALL_SOURCE_KINDS, CODEX_READONLY_SUBAGENT_SOURCES, sleep } from './process-guard.mjs';
import {
  buildCodexReadonlyStartupFlags, CodexAppServerClient, probeTargetThreadEvidenceCapability,
  getCodexRpcErrorMessage, isCodexRpcMethodUnsupported,
} from './codex-surface.mjs';

export async function listAllThreadsPaginated(
  client,
  baseParams = {},
  { stopBeforeCreatedAt = 0, maxPages = 50, timeoutBudgetMs = 25_000 } = {},
) {
  const items = [];
  const seenCursors = new Set();
  let cursor = undefined;
  const deadline = Date.now() + Math.max(3000, timeoutBudgetMs);
  for (let page = 0; page < maxPages; page++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { items, complete: false, reason: 'pagination_time_limit_reached' };
    }
    const params = { ...baseParams, limit: 100 };
    if (cursor) params.cursor = cursor;
    let res;
    try {
      res = await client.rpc('thread/list', params, Math.min(15_000, remaining));
    } catch (err) {
      // Preserve already-fetched earlier pages (e.g. Page-1 confirmed desktop fork) on Page-2 disconnect (R2-9)!
      return { items, complete: false, reason: 'rpc_error', error: err };
    }
    // Strict pagination payload check (R2-8): missing array field MUST NOT be mistaken for an empty page!
    const batch = Array.isArray(res?.data) ? res.data : Array.isArray(res?.threads) ? res.threads : null;
    if (!batch) {
      return { items, complete: false, reason: 'invalid_pagination_shape' };
    }
    items.push(...batch);
    if (stopBeforeCreatedAt > 0 && batch.length > 0) {
      const oldest = batch[batch.length - 1];
      const oldestSec = Number(oldest?.createdAt) || 0;
      if (oldestSec > 0 && oldestSec < stopBeforeCreatedAt) {
        return { items, complete: true, reason: 'created_at_cutoff' };
      }
    }
    if (!res?.nextCursor) {
      return { items, complete: true, reason: 'exhausted' };
    }
    if (seenCursors.has(res.nextCursor)) {
      return { items, complete: false, reason: 'pagination_cursor_loop' };
    }
    seenCursors.add(res.nextCursor);
    cursor = res.nextCursor;
  }
  return { items, complete: false, reason: 'pagination_page_limit_reached' };
}

export async function listAllTurnsPaginated(
  client,
  threadId,
  { maxPages = 50, timeoutBudgetMs = 25_000, deadlineMs = 0 } = {},
) {
  const items = [];
  const seenCursors = new Set();
  let cursor = undefined;
  const localDeadline = Date.now() + Math.max(500, timeoutBudgetMs);
  const deadline = deadlineMs > 0 ? Math.min(deadlineMs, localDeadline) : localDeadline;
  for (let page = 0; page < maxPages; page++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { items, complete: false, reason: 'pagination_time_limit_reached' };
    }
    const params = { threadId, limit: 100 };
    if (cursor) params.cursor = cursor;
    let res;
    try {
      res = await client.rpc('thread/turns/list', params, Math.min(15_000, remaining));
    } catch (err) {
      return { items, complete: false, reason: 'rpc_error', error: err };
    }
    // Strict pagination payload check (R2-8): missing array field MUST NOT be mistaken for an empty page!
    const batch = Array.isArray(res?.data) ? res.data : Array.isArray(res?.turns) ? res.turns : null;
    if (!batch) {
      return { items, complete: false, reason: 'invalid_pagination_shape' };
    }
    items.push(...batch);
    if (Date.now() > deadline) {
      return { items, complete: false, reason: 'pagination_time_limit_reached' };
    }
    if (!res?.nextCursor) {
      return { items, complete: true, reason: 'exhausted' };
    }
    if (seenCursors.has(res.nextCursor)) {
      return { items, complete: false, reason: 'pagination_cursor_loop' };
    }
    seenCursors.add(res.nextCursor);
    cursor = res.nextCursor;
  }
  return { items, complete: false, reason: 'pagination_page_limit_reached' };
}

/**
 * Single authoritative unwrapper for Codex `thread/items/list` elements.
 * Codex 0.171 returns `{ turnId, item: { type, clientId, phase, text, ... }, startedAtMs, completedAtMs }`,
 * while older/mock payloads may pass bare item objects directly.
 */
export function unwrapCodexThreadItem(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (entry.item && typeof entry.item === 'object' && typeof entry.item.type === 'string') {
    return entry.item;
  }
  return entry;
}

/**
 * Single authoritative ownership predicate for Codex `userMessage` items (R1-2, R2-4):
 * Missing/empty `clientId` OR mismatch against expected owned IDs is ALWAYS treated as foreign!
 */
export function isOwnedCodexUserMessage(item, expectedOwned) {
  if (!item || item.type !== 'userMessage') return true;
  const cid = String(item.clientId || item.clientUserMessageId || '').trim();
  if (!cid) return false;
  if (typeof expectedOwned === 'string') {
    return Boolean(expectedOwned) && cid === expectedOwned;
  }
  if (expectedOwned instanceof Set) {
    return expectedOwned.size > 0 && expectedOwned.has(cid);
  }
  if (Array.isArray(expectedOwned)) {
    return expectedOwned.length > 0 && expectedOwned.includes(cid);
  }
  return false;
}

/**
 * Single authoritative predicate for Codex Ultra read-only subagent child sources.
 * Codex 0.171 `thread/list` returns `source: { subAgent: { thread_spawn: ... } }` (object),
 * while string-serialized forms use `subAgent*`.
 */
export function isCodexReadonlySubagentSource(source) {
  if (!source) return false;
  if (typeof source === 'string') {
    return CODEX_READONLY_SUBAGENT_SOURCES.has(source) || /^subagent/i.test(source.trim());
  }
  if (typeof source === 'object') {
    return Boolean(source.subAgent || source.subagent);
  }
  return false;
}

export async function listAllItemsForTurn(
  client,
  threadId,
  turnId,
  { maxPages = 50, timeoutBudgetMs = 25_000, deadlineMs = 0 } = {},
) {
  const items = [];
  const seenCursors = new Set();
  let cursor = undefined;
  const localDeadline = Date.now() + Math.max(500, timeoutBudgetMs);
  const deadline = deadlineMs > 0 ? Math.min(deadlineMs, localDeadline) : localDeadline;
  for (let page = 0; page < maxPages; page++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { items, complete: false, reason: 'pagination_time_limit_reached' };
    }
    const params = { threadId, turnId, limit: 100 };
    if (cursor) params.cursor = cursor;
    let res;
    try {
      res = await client.rpc('thread/items/list', params, Math.min(15_000, remaining));
    } catch (err) {
      // Preserve items collected on earlier pages so explicit foreign takeover evidence is NEVER discarded (R2-5)!
      return { items, complete: false, reason: 'rpc_error', error: err };
    }
    // Strict pagination payload check (R2-8): missing array field MUST NOT be mistaken for an empty page!
    const batch = Array.isArray(res?.data) ? res.data : Array.isArray(res?.items) ? res.items : null;
    if (!batch) {
      return { items, complete: false, reason: 'invalid_pagination_shape' };
    }
    for (const raw of batch) {
      const unwrapped = unwrapCodexThreadItem(raw);
      if (unwrapped) items.push(unwrapped);
    }
    if (Date.now() > deadline) {
      return { items, complete: false, reason: 'pagination_time_limit_reached' };
    }
    if (!res?.nextCursor) {
      return { items, complete: true, reason: 'exhausted' };
    }
    if (seenCursors.has(res.nextCursor)) {
      return { items, complete: false, reason: 'pagination_cursor_loop' };
    }
    seenCursors.add(res.nextCursor);
    cursor = res.nextCursor;
  }
  return { items, complete: false, reason: 'pagination_page_limit_reached' };
}

/**
 * Single authoritative paginated-items evidence evaluator (R2-5, R2-7, R2-9):
 * Shared by normal completion (`runCodexTurn`), `probeCodexTurnTerminalState`, `reconcileUnconfirmedCodexTurn`,
 * AND Option A reuse/cleanup verification (`verifyCodexThreadOptionACleanup`).
 * ALWAYS inspects already-collected pages for explicit `foreignUserMessage` takeover proof even if a later page failed,
 * while strictly requiring `complete === true` before publishing a reply extracted from items!
 */
export function inspectCodexTurnItemsEvidence(itemsRes, expectedOwned = '') {
  const items = Array.isArray(itemsRes?.items) ? itemsRes.items : [];
  const complete = Boolean(itemsRes?.complete);
  const ext =
    items.length > 0
      ? extractCodexTurnReplyFromItems(items, expectedOwned)
      : { foreignUserMessage: false, foreignClientId: null, sawOwnedUserMessage: false, replyText: '' };
  return {
    complete,
    foreignUserMessage: Boolean(ext.foreignUserMessage),
    foreignClientId: ext.foreignClientId || null,
    sawOwnedUserMessage: Boolean(ext.sawOwnedUserMessage),
    replyText: complete ? ext.replyText || '' : '',
  };
}

/**
 * Full Option A 3-query all-provider lineage & `item.clientId` ownership check (R1-1, R2-4, R2-6, R2-48).
 * Queries ALL model providers (`modelProviders: []`) and ALL `sourceKinds` across BOTH `archived: false/true`.
 * Allows ONLY legitimate Ultra read-only `subAgent*` children; protects ANY desktop fork, cross-provider fork,
 * foreign/empty `clientId`, empty `ownedClientIds`, incomplete pagination, active foreign turn, or unprovable lineage under Option A.
 */
export async function verifyCodexThreadOptionACleanup(
  client,
  { threadId, ownedClientIds = [], checkForks = true } = {},
) {
  if (!client || !threadId) {
    return { status: 'unverified', userTakenOver: false, reason: '缺少连接或线程 ID' };
  }
  const ownedSet = new Set((ownedClientIds || []).filter(Boolean));
  try {
    const turnsRes = await listAllTurnsPaginated(client, threadId);
    if (!turnsRes.complete) {
      return {
        status: 'unverified',
        userTakenOver: false,
        reason: `回合历史分页未查全（${turnsRes.reason}），按方案 A 保守保护`,
      };
    }
    const turns = turnsRes.items;
    let firstIncompleteItemsReason = '';
    for (const turn of turns) {
      if (turn.status === 'inProgress') {
        return { status: 'active_turn', userTakenOver: false, activeTurnId: turn.id, reason: '目标线程当前仍有活跃回合' };
      }
      const itemsRes = await listAllItemsForTurn(client, threadId, turn.id);
      // Shared single-entry evidence rule (R2-9): check already-fetched pages for explicit takeover FIRST
      // before falling back to `unverified` on incomplete pagination!
      const ev = inspectCodexTurnItemsEvidence(itemsRes, ownedSet);
      if (ev.foreignUserMessage) {
        return {
          status: 'taken_over',
          userTakenOver: true,
          foreignClientId: ev.foreignClientId || null,
          reason: ownedSet.size === 0
            ? '缺少该线程的受控消息归属账本但存在历史用户发言（按方案 A 保守保护）'
            : '检测到非总控台账本的桌面用户发言或中途插话（按方案 A 永久保护）',
        };
      }
      if (!ev.complete && !firstIncompleteItemsReason) {
        firstIncompleteItemsReason = itemsRes.reason || 'incomplete_pagination';
      }
    }
    if (firstIncompleteItemsReason) {
      return {
        status: 'unverified',
        userTakenOver: false,
        reason: `回合消息分页未查全（${firstIncompleteItemsReason}），按方案 A 保守保护`,
      };
    }

    if (checkForks) {
      let targetCreatedAt = 0;
      try {
        const metaRes = await client.rpc('thread/read', { threadId, includeTurns: false }, 8_000);
        targetCreatedAt = Number(metaRes?.thread?.createdAt) || 0;
      } catch {
        targetCreatedAt = 0;
      }
      const stopBeforeCreatedAt = targetCreatedAt > 120 ? targetCreatedAt - 60 : 0;

      // 3 separate non-conflicting all-provider queries (archived false + true) using indexed metadata (R2-9):
      // Inspect ALL returned items for explicit desktop/cross-provider forks FIRST before reporting `unverified`!
      let firstForkIncompleteReason = '';
      for (const archived of [false, true]) {
        const common = {
          modelProviders: [],
          sourceKinds: CODEX_ALL_SOURCE_KINDS,
          archived,
          useStateDbOnly: true,
          sortKey: 'created_at',
        };
        const [allThreadsRes, descendantsRes, attachedRes] = await Promise.all([
          listAllThreadsPaginated(client, common, { stopBeforeCreatedAt }).catch(() => null),
          listAllThreadsPaginated(client, { ...common, ancestorThreadId: threadId }).catch(() => null),
          listAllThreadsPaginated(client, { ...common, attachedToThreadId: threadId }).catch(() => null),
        ]);
        const related = [
          ...(Array.isArray(allThreadsRes?.items) ? allThreadsRes.items : []).filter(
            (t) => t.id !== threadId && (t.forkedFromId === threadId || t.parentThreadId === threadId),
          ),
          ...(Array.isArray(descendantsRes?.items) ? descendantsRes.items : []).filter((t) => t.id !== threadId),
          ...(Array.isArray(attachedRes?.items) ? attachedRes.items : []).filter((t) => t.id !== threadId),
        ];
        for (const child of related) {
          if (!isCodexReadonlySubagentSource(child?.source)) {
            return {
              status: 'taken_over',
              userTakenOver: true,
              forkThreadId: child.id,
              reason: `检测到桌面或跨模型供应商分支线程 ${String(child.id).slice(0, 8)}（按方案 A 永久保护）`,
            };
          }
        }
        if ((!allThreadsRes?.complete || !descendantsRes?.complete || !attachedRes?.complete) && !firstForkIncompleteReason) {
          firstForkIncompleteReason = !allThreadsRes?.complete
            ? allThreadsRes?.reason || 'all_threads_incomplete'
            : !descendantsRes?.complete
              ? descendantsRes?.reason || 'descendants_unsupported'
              : attachedRes?.reason || 'attached_unsupported';
        }
      }
      if (firstForkIncompleteReason) {
        return {
          status: 'unverified',
          userTakenOver: false,
          reason: `血缘查询未完整完成（${firstForkIncompleteReason}），按方案 A 保守保护`,
        };
      }
    }

    return {
      status: 'clean_owned',
      userTakenOver: false,
      turnIds: turns.map((t) => t.id),
      // Honest Codex 0.171 cross-client exclusivity disclosure
      crossClientCasSupported: false,
    };
  } catch (err) {
    return {
      status: 'unverified',
      userTakenOver: false,
      reason: `血缘/归属查验失败：${err?.message || String(err)}`,
    };
  }
}

/**
 * Locked Strategy 2.A three-branch pre-reuse verifier for `hub_spawned` threads (R1-3, R2-27):
 *  - Branch 1 (`taken_over`): desktop activity/fork/foreign turn -> `userTakenOver: true` (protect & rotate)
 *  - Branch 2 (`idle_safe_reuse`): verified untouched & idle -> reuse (`idle_checked_toctou_window`)
 *  - Branch 3 (`unverified`): legacy CLI no evidence OR transient probe error (NEVER falsely sets `userTakenOver: true`!)
 */
export async function verifyHubSpawnedThreadBeforeReuse(
  client,
  { threadId, ownedClientIds = [], isLegacyNoEvidence = false } = {},
) {
  if (isLegacyNoEvidence || !client) {
    return {
      status: 'unverified',
      dispatchExclusivity: 'unverified',
      userTakenOver: false,
      isLegacyNoEvidence: true,
      reason: '老版 CLI 或降级通道缺少历史归属证据，按安全策略改用新受管线程',
    };
  }
  const evCap = await probeTargetThreadEvidenceCapability(client, threadId);
  if (!evCap.ok) {
    return {
      status: 'unverified',
      dispatchExclusivity: 'unverified',
      userTakenOver: false,
      isLegacyNoEvidence: false,
      reason: `目标线程归属证据探查失败：${evCap.reason}`,
    };
  }
  const check = await verifyCodexThreadOptionACleanup(client, {
    threadId,
    ownedClientIds,
    checkForks: true,
  });
  if (check.status === 'taken_over' || check.status === 'active_turn') {
    return {
      status: 'taken_over',
      dispatchExclusivity: 'unverified',
      userTakenOver: check.status === 'taken_over',
      activeForeignTurn: check.status === 'active_turn',
      reason: check.reason,
    };
  }
  if (check.status === 'clean_owned') {
    return {
      status: 'idle_safe_reuse',
      dispatchExclusivity: 'idle_checked_toctou_window',
      userTakenOver: false,
      beforeTurnIds: check.turnIds || [],
    };
  }
  return {
    status: 'unverified',
    dispatchExclusivity: 'unverified',
    userTakenOver: false,
    isLegacyNoEvidence: false,
    reason: check.reason || '无法核实目标线程排他状态',
  };
}

/**
 * Online-only cleanup proof for a recorded hidden exec session.
 * A missing local rollout or a generic RPC/file error is never proof of deletion.
 */
export async function verifyHiddenExecCodexThreadForCleanup(client, { threadId } = {}) {
  if (!client || !threadId) {
    return { status: 'unverified', reason: '无法连接 Codex 官方协议确认后台会话状态' };
  }
  let thread;
  try {
    const res = await client.rpc('thread/read', { threadId, includeTurns: false }, 8000);
    thread = res?.thread;
  } catch (err) {
    const rawMsg = getCodexRpcErrorMessage(err);
    if (!isCodexRpcMethodUnsupported(err) &&
        !/\bfile not found\b/i.test(rawMsg) &&
        /(?:thread|session)[^.\n]{0,40}(?:not found|does not exist|missing)|no (?:such )?(?:thread|session)/i.test(rawMsg)) {
      return { status: 'already_absent' };
    }
    return { status: 'unverified', reason: '无法核实后台 Codex 会话是否存在' };
  }
  if (!thread || (thread.id && thread.id !== threadId)) {
    return { status: 'unverified', reason: 'Codex 未返回有效目标会话证据' };
  }
  if (thread.status?.type === 'active') {
    return { status: 'active_turn', reason: '目标后台 Codex 会话当前仍在运行' };
  }
  const turnsRes = await listAllTurnsPaginated(client, threadId, { timeoutBudgetMs: 8000 });
  if (!turnsRes.complete) return { status: 'unverified', reason: '后台 Codex 回合历史未查全' };
  if (turnsRes.items.some((turn) => turn.status === 'inProgress')) {
    return { status: 'active_turn', reason: '目标后台 Codex 会话当前仍在运行' };
  }
  if (thread.source !== 'exec') {
    return { status: 'taken_over', reason: '目标会话来源非受管后台 exec，按方案 A 永久保护' };
  }
  return { status: 'clean_hidden_exec' };
}

/**
 * Extracts exact turn reply from `thread/items/list`:
 *  - Checks ALL `userMessage` items match `item.clientId === clientUserMessageId` (else foreign interjection!)
 *  - Prefers last `phase === 'final_answer'`, fallback last `phase == null` in that exact `turnId`
 *    (strictly excluding `commentary` and `partial_answer`).
 */
export function extractCodexTurnReplyFromItems(items = [], expectedOwned = '') {
  let foreignUserMessage = false;
  let foreignClientId = null;
  let sawOwnedUserMessage = false;
  let finalAnswerText = '';
  let nullPhaseText = '';
  const hasOwnershipCheck = Boolean(
    expectedOwned instanceof Set || Array.isArray(expectedOwned) || (typeof expectedOwned === 'string' && expectedOwned),
  );

  for (const rawEntry of items) {
    const item = unwrapCodexThreadItem(rawEntry);
    if (!item) continue;
    if (item.type === 'userMessage') {
      if (hasOwnershipCheck) {
        if (isOwnedCodexUserMessage(item, expectedOwned)) {
          sawOwnedUserMessage = true;
        } else {
          foreignUserMessage = true;
          if (!foreignClientId) {
            foreignClientId = String(item.clientId || item.clientUserMessageId || '').trim() || null;
          }
        }
      }
    } else if (item.type === 'agentMessage') {
      const text =
        typeof item.text === 'string'
          ? item.text.trim()
          : Array.isArray(item.content)
            ? item.content
                .filter((c) => c?.type === 'text' || c?.type === 'output_text')
                .map((c) => c.text || '')
                .join('\n')
                .trim()
            : '';
      if (!text) continue;
      if (item.phase === 'final_answer') {
        finalAnswerText = text;
      } else if (item.phase == null) {
        nullPhaseText = text;
      }
    }
  }

  return {
    foreignUserMessage,
    foreignClientId,
    sawOwnedUserMessage,
    replyText: finalAnswerText || nullPhaseText || '',
  };
}

/**
 * Probes server-side terminal state (and optionally recovers exact reply text) for a Codex `app-server` turn.
 * Used by BOTH unified `canReleaseSessionLock` (R2-10) and partial-crash reply recovery (R2-20).
 */
export async function probeCodexTurnTerminalState({
  threadId,
  turnId = null,
  clientUserMessageId = '',
  beforeTurnIds = [],
  expectedReplySha256 = '',
  allowExecSingleTurnMatch = false,
  runtimePaths = DEFAULT_RUNTIME_PATHS,
  client = null,
} = {}) {
  const rp = resolveRuntimePaths(runtimePaths);
  if (!threadId) {
    return { provenTerminal: false, turnStatus: 'unknown', replyText: '', reason: 'missing_exe_or_thread' };
  }
  let probe = client;
  const ownsProbe = !probe;
  if (ownsProbe) {
    const codexExe = await resolveCodexExe(rp);
    if (!codexExe) {
      return { provenTerminal: false, turnStatus: 'unknown', replyText: '', reason: 'missing_exe_or_thread' };
    }
    const startupFlags = await buildCodexReadonlyStartupFlags({ runtimePaths: rp, workspacePath: rp.tmpBaseDir });
    const env = { ...process.env, CODEX_HOME: rp.codexHomeDir };
    probe = new CodexAppServerClient({ codexExe, startupFlags, cwd: rp.tmpBaseDir, env });
  }
  const beforeSet = new Set(beforeTurnIds || []);
  try {
    if (ownsProbe) {
      await probe.start();
      await probe.initialize({ experimentalApi: true });
    }
    if (allowExecSingleTurnMatch) {
      const meta = await probe.rpc('thread/read', { threadId, includeTurns: false }, 8000);
      if (meta?.thread?.source !== 'exec') {
        return { provenTerminal: false, turnStatus: 'unknown', replyText: '', reason: 'exec_source_unverified' };
      }
    }
    const turnsRes = await listAllTurnsPaginated(probe, threadId, { timeoutBudgetMs: 8000 });
    if (!turnsRes.complete) {
      return { provenTerminal: false, turnStatus: 'unknown', replyText: '', reason: turnsRes.reason };
    }
    const turns = turnsRes.items;
    const newTurns = turns.filter((t) => !beforeSet.has(t.id));
    let target = turnId ? turns.find((t) => t.id === turnId) || null : null;

    // An official turnId survives later legitimate resume turns. Without it, require the
    // sole new turn after the persisted boundary. Both paths verify the exact reply hash.
    if (allowExecSingleTurnMatch) {
      if (!turnId && newTurns.length > 1) {
        return {
          provenTerminal: false, turnStatus: 'not_located', replyText: '',
          foreignUserMessage: true, reason: 'exec_extra_turns',
        };
      }
      const cand = turnId ? target : newTurns.length === 1 ? newTurns[0] : null;
      if (!cand) {
        return { provenTerminal: false, turnStatus: 'not_located', replyText: '', reason: 'target_turn_not_found' };
      }
      if (cand.status === 'inProgress') {
        return {
          provenTerminal: false,
          turnStatus: 'inProgress',
          turnId: cand.id,
          replyText: '',
          foreignUserMessage: false,
          reason: 'turn_in_progress',
        };
      }
      if (cand.status !== 'completed') {
        return {
          provenTerminal: cand.status === 'failed' || cand.status === 'interrupted',
          turnStatus: cand.status || 'unknown',
          turnId: cand.id,
          replyText: '',
          foreignUserMessage: false,
        };
      }
      const itemsRes = await listAllItemsForTurn(probe, threadId, cand.id, { timeoutBudgetMs: 6000 });
      const ev = inspectCodexTurnItemsEvidence(itemsRes, '');
      const userMsgCount = (itemsRes?.items || []).filter((it) => it?.type === 'userMessage').length;
      if (userMsgCount > 1) {
        return {
          provenTerminal: true,
          turnStatus: cand.status,
          turnId: cand.id,
          replyText: '',
          foreignUserMessage: true,
          reason: 'exec_extra_user_message',
        };
      }
      const candidateHash = ev.replyText
        ? crypto.createHash('sha256').update(ev.replyText, 'utf8').digest('hex')
        : '';
      if (!candidateHash || candidateHash !== expectedReplySha256) {
        if (!target) {
          return {
            provenTerminal: false,
            turnStatus: 'not_located',
            replyText: '',
            foreignUserMessage: false,
            reason: 'exec_reply_hash_mismatch',
          };
        }
        return {
          provenTerminal: true,
          turnStatus: cand.status,
          turnId: cand.id,
          replyText: '',
          foreignUserMessage: false,
          reason: 'exec_reply_hash_mismatch',
        };
      }
      return {
        provenTerminal: true,
        turnStatus: cand.status,
        turnId: cand.id,
        replyText: ev.replyText,
        foreignUserMessage: false,
      };
    }

    if (!target && clientUserMessageId) {
      for (const cand of newTurns) {
        const itemsRes = await listAllItemsForTurn(probe, threadId, cand.id, { timeoutBudgetMs: 6000 });
        const ev = inspectCodexTurnItemsEvidence(itemsRes, clientUserMessageId);
        if (ev.sawOwnedUserMessage) {
          target = cand;
          if (ev.foreignUserMessage) {
            return {
              provenTerminal: cand.status === 'completed' || cand.status === 'failed' || cand.status === 'interrupted',
              turnStatus: cand.status || 'unknown',
              turnId: cand.id,
              replyText: '',
              foreignUserMessage: true,
            };
          }
          break;
        }
      }
    }
    if (!target) {
      // Strict terminal proof (R2-10): if target turn was NOT located, NEVER guess it is terminal
      // just because no turn is currently marked inProgress (it may still be queueing or unpersisted)!
      return { provenTerminal: false, turnStatus: 'not_located', replyText: '', reason: 'target_turn_not_found' };
    }
    if (target.status === 'inProgress') {
      const itemsRes = await listAllItemsForTurn(probe, threadId, target.id, { timeoutBudgetMs: 4000 });
      const ev = inspectCodexTurnItemsEvidence(itemsRes, clientUserMessageId);
      return {
        provenTerminal: false,
        turnStatus: 'inProgress',
        turnId: target.id,
        replyText: '',
        foreignUserMessage: ev.foreignUserMessage,
        reason: 'turn_in_progress',
      };
    }
    const itemsRes = await listAllItemsForTurn(probe, threadId, target.id, { timeoutBudgetMs: 6000 });
    const ev = inspectCodexTurnItemsEvidence(itemsRes, clientUserMessageId);
    return {
      provenTerminal: target.status === 'completed' || target.status === 'failed' || target.status === 'interrupted',
      turnStatus: target.status || 'unknown',
      turnId: target.id,
      replyText: ev.foreignUserMessage ? '' : ev.replyText,
      foreignUserMessage: ev.foreignUserMessage,
    };
  } catch (err) {
    return { provenTerminal: false, turnStatus: 'unknown', replyText: '', reason: err?.message || String(err) };
  } finally {
    if (ownsProbe && probe) await probe.close().catch(() => {});
  }
}

/**
 * Bounded post-dispatch reconciliation across ALL 4 post-dispatch anomalies (R2-30, R2-59):
 * pipe drop, child exit, `turn/start` 20s timeout (no `turnId`), and 90s business-state probe timeout.
 * Enforces strict at-most-once (`<= 1`) invariant: NEVER silently falls back to `exec` or auto-resends!
 */
export async function reconcileUnconfirmedCodexTurn({
  codexExe,
  startupFlags = [],
  cwd,
  env = process.env,
  threadId,
  turnId = null,
  clientUserMessageId,
  beforeTurnIds = [],
  approvalStyle = 'v2_object_denied',
  windowMs = 20_000,
  createClientFn = null,
}) {
  if ((!codexExe && typeof createClientFn !== 'function') || !threadId) {
    return { outcome: 'unconfirmed_ambiguous', reason: '缺少线程或可执行文件，无法核对' };
  }
  const beforeSet = new Set(beforeTurnIds || []);
  const boundedWindowMs = Math.min(30_000, Math.max(1000, Number(windowMs) || 20_000));
  const deadline = Date.now() + boundedWindowMs;

  while (Date.now() < deadline) {
    const probe =
      typeof createClientFn === 'function'
        ? await createClientFn({ codexExe, startupFlags, cwd, env, approvalStyle })
        : new CodexAppServerClient({ codexExe, startupFlags, cwd, env, approvalStyle });
    try {
      const remainingBeforeInit = deadline - Date.now();
      if (remainingBeforeInit <= 0) break;
      await probe.start();
      const remainingForInit = deadline - Date.now();
      if (remainingForInit <= 0) break;
      await probe.initialize({ experimentalApi: true, timeoutMs: Math.min(10_000, remainingForInit) });
      if (Date.now() >= deadline) break;

      const turnsRes = await listAllTurnsPaginated(probe, threadId, { deadlineMs: deadline });
      if (turnsRes.complete && Date.now() <= deadline) {
        const turns = turnsRes.items;
        const newTurns = turns.filter((t) => !beforeSet.has(t.id));

        // Scan ALL post-dispatch turns for explicit foreign user interjection FIRST so an earlier completed owned turn
        // can NEVER mask a concurrent desktop takeover on the same thread (R2-2, R2-9)!
        let matchedTurn = turnId ? turns.find((t) => t.id === turnId) || null : null;
        let matchedTurnEv = null;
        const scannedIds = new Set();
        const turnsToInspect = matchedTurn && !newTurns.some((t) => t.id === matchedTurn.id)
          ? [...newTurns, matchedTurn]
          : newTurns;

        let hadIncompleteScan = false;
        for (const cand of turnsToInspect) {
          if (scannedIds.has(cand.id)) continue;
          scannedIds.add(cand.id);
          const itemsRes = await listAllItemsForTurn(probe, threadId, cand.id, { deadlineMs: deadline });
          const ev = inspectCodexTurnItemsEvidence(itemsRes, clientUserMessageId);
          if (ev.foreignUserMessage) {
            return { outcome: 'foreign_active_turn', turnId: cand.id, userTakenOver: true };
          }
          if (Date.now() > deadline) {
            return {
              outcome: 'unconfirmed_ambiguous',
              reason: '在有界核查窗口内未能确认原回合受理状态，已保留账本与会话锁禁止盲目补发',
            };
          }
          if (!ev.complete) {
            hadIncompleteScan = true;
          }
          if (matchedTurn && cand.id === matchedTurn.id) {
            matchedTurnEv = ev;
          } else if (!matchedTurn && ev.sawOwnedUserMessage) {
            matchedTurn = cand;
            matchedTurnEv = ev;
          }
        }

        if (Date.now() > deadline) break;
        if (!hadIncompleteScan && matchedTurn && matchedTurnEv && matchedTurnEv.complete) {
          if (matchedTurn.status === 'completed') {
            return {
              outcome: 'accepted_1',
              turnStatus: 'completed',
              turnId: matchedTurn.id,
              replyText: matchedTurnEv.replyText,
            };
          }
          if (matchedTurn.status === 'failed' || matchedTurn.status === 'interrupted') {
            return {
              outcome: 'accepted_1',
              turnStatus: matchedTurn.status,
              turnId: matchedTurn.id,
              error: matchedTurn.error?.message || `Codex 回合结束状态：${matchedTurn.status}`,
            };
          }
          return {
            outcome: 'accepted_1',
            turnStatus: 'inProgress',
            turnId: matchedTurn.id,
          };
        }
      }
    } catch {
      // Retry within bounded window
    } finally {
      await probe.close().catch(() => {});
    }
    const remAfterLoop = deadline - Date.now();
    if (remAfterLoop <= 0) break;
    await sleep(Math.min(1500, remAfterLoop));
  }

  return {
    outcome: 'unconfirmed_ambiguous',
    reason: '在有界核查窗口内未能确认原回合受理状态，已保留账本与会话锁禁止盲目补发',
  };
}

