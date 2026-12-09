import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_WORKSPACE,
  DEFAULT_PROJECT_ID,
  DEFAULT_RUNTIME_PATHS,
  resolveRuntimePaths,
  normalizeWorkspacePath,
  workspacePathsEqual,
  readJsonSafe,
  readHubSettings,
  resolveDefaultWorkspace,
  resolveDefaultProjectId,
} from './core-io.mjs';

export async function resolveAgentApiBin(runtimePaths = DEFAULT_RUNTIME_PATHS) {
  const rp = resolveRuntimePaths(runtimePaths);
  if (rp.agentApiBin) return rp.agentApiBin;
  if (process.platform === 'win32') {
    const bat = path.join(rp.agyBinDir, 'agentapi.bat');
    try {
      await fs.access(bat);
      return bat;
    } catch {
      return 'agentapi';
    }
  }
  const bin = path.join(rp.agyBinDir, 'agentapi');
  try {
    await fs.access(bin);
    return bin;
  } catch {
    return 'agentapi';
  }
}

export const AGY_MODELS = [
  { id: 'gemini-4-neon-xhigh', display: 'Gemini 4 Neon (XHigh)' },
  { id: 'gemini-4-neon-high', display: 'Gemini 4 Neon (High)' },
  { id: 'gemini-4-neon-medium', display: 'Gemini 4 Neon (Medium)' },
  { id: 'gemini-4-carbon-high', display: 'Gemini 4 Carbon (High)' },
  { id: 'gemini-4-hydrogen-high', display: 'Gemini 4 Hydrogen (High)' },
  { id: 'claude-opus-5.5', display: 'Claude Opus 5.5' },
  { id: 'claude-sonnet-5.5', display: 'Claude Sonnet 5.5' },
  { id: 'pro', display: '默认 Pro 档位（自动跟进新模型）' },
  { id: 'flash', display: '默认 Flash 档位（轻量快速）' },
];

/**
 * Merges built-in AgY models, user-saved custom AgY models, and newly used model IDs
 * auto-discovered from recent local AgY conversation transcripts.
 */
export async function listAgyModels(runtimePaths = DEFAULT_RUNTIME_PATHS, discoveredModels = []) {
  const rp = resolveRuntimePaths(runtimePaths);
  const settings = await readHubSettings(rp);
  const out = [...AGY_MODELS];
  const seen = new Set(out.map((m) => m.id));

  const pushModel = (id, tag) => {
    const clean = String(id || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push({ id: clean, display: tag ? `${clean}（${tag}）` : clean, discovered: tag === '近期使用' });
  };

  for (const dm of discoveredModels || []) {
    pushModel(dm, '近期使用');
  }
  const customModels = Array.isArray(settings?.customAgyModels) ? settings.customAgyModels : [];
  for (const cm of customModels) {
    pushModel(cm, '自定义');
  }

  // Also scan a handful of newest transcript tails if no discoveredModels were passed
  if (!discoveredModels || discoveredModels.length === 0) {
    try {
      const entries = await fs.readdir(rp.agyBrainDir, { withFileTypes: true });
      const stats = [];
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const tp = path.join(rp.agyBrainDir, e.name, '.system_generated', 'logs', 'transcript.jsonl');
        try {
          const st = await fs.stat(tp);
          stats.push({ tp, size: st.size, mtimeMs: st.mtimeMs });
        } catch {
          // skip
        }
      }
      stats.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const item of stats.slice(0, 12)) {
        try {
          const readLen = Math.min(item.size, 64 * 1024);
          const fh = await fs.open(item.tp, 'r');
          try {
            const buf = Buffer.allocUnsafe(readLen);
            const { bytesRead } = await fh.read(buf, 0, readLen, item.size - readLen);
            const lines = buf.subarray(0, bytesRead).toString('utf8').split(/\r?\n/);
            for (let i = lines.length - 1; i >= 0; i--) {
              const l = lines[i];
              if (!l || !l.includes('"PLANNER_RESPONSE"') || !l.includes('"model"')) continue;
              try {
                const obj = JSON.parse(l);
                if (typeof obj.model === 'string' && obj.model.trim()) {
                  pushModel(obj.model, '近期使用');
                  break;
                }
              } catch {
                // skip
              }
            }
          } finally {
            await fh.close();
          }
        } catch {
          // skip
        }
      }
    } catch {
      // ignore
    }
  }

  return out;
}

export async function fetchAgyConversationsFromLS(timeoutMs = 6000, runtimePaths = DEFAULT_RUNTIME_PATHS) {
  const rp = resolveRuntimePaths(runtimePaths);
  if (rp.agyClient?.listConversations) {
    return rp.agyClient.listConversations();
  }
  if (rp.isolated) return null;

  const rawAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!rawAddr || !csrf) return null;

  const lsAddr = rawAddr.replace(/^localhost:/i, '127.0.0.1:');
  const baseUrl = `http://${lsAddr}/product.v1.ConversationService/ListConversations`;
  const headers = {
    'Content-Type': 'application/json',
    'Connect-Protocol-Version': '1',
    'x-antigravity-csrf-token': csrf,
  };

  const map = {};
  let pageToken = '';
  let pages = 0;
  while (pages < 5) {
    pages++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const body = { pageSize: 100, includeArchived: false };
      if (pageToken) body.pageToken = pageToken;
      const res = await fetch(baseUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const json = await res.json();
      const list = Array.isArray(json.conversations) ? json.conversations : [];
      for (const c of list) {
        if (!c?.id) continue;
        const workspaces = Array.isArray(c.metadata?.workspacePaths)
          ? c.metadata.workspacePaths.map((w) => normalizeWorkspacePath(w)).filter(Boolean)
          : c.metadata?.workspacePath
            ? [normalizeWorkspacePath(c.metadata.workspacePath)]
            : [];
        map[c.id] = {
          id: c.id,
          title: c.annotations?.title || c.state?.summary || `未命名 (${c.id.slice(0, 8)})`,
          runState: c.state?.runState || 'RUN_STATE_IDLE',
          updateTime: c.state?.updateTime || '',
          projectId: c.metadata?.projectId || '',
          workspacePaths: workspaces,
          cwd: workspaces[0] || '',
          parentConversationId: c.metadata?.parentConversationId || '',
          rootConversationId: c.metadata?.rootConversationId || '',
          archived: Boolean(c.annotations?.archived),
        };
      }
      if (!json.nextPageToken) break;
      pageToken = json.nextPageToken;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return { fetchedAt: Date.now(), conversations: map };
}

export async function listAgyMainConversations(
  limit = 50,
  runtimePaths = DEFAULT_RUNTIME_PATHS,
  { ensureConvId = null } = {},
) {
  const rp = resolveRuntimePaths(runtimePaths);
  const hubCache = await readJsonSafe(rp.lsCachePath, null);
  const cmCache = await readJsonSafe(path.join(rp.contextMeterStateDir, 'ls-cache.json'), null);
  const cmRuntime = await readJsonSafe(path.join(rp.contextMeterStateDir, 'runtime-state.json'), null);
  const chosen =
    hubCache && (!cmCache || (hubCache.fetchedAt || 0) >= (cmCache.fetchedAt || 0))
      ? hubCache
      : cmCache;

  const map = chosen?.conversations || {};
  const list = Object.values(map)
    .filter((c) => !c.archived)
    .filter((c) => !c.parentConversationId && (!c.rootConversationId || c.rootConversationId === c.id))
    .map((c) => {
      const rt = cmRuntime?.conversations?.[c.id];
      const wsPaths = Array.from(
        new Set(
          [
            ...(Array.isArray(c.workspacePaths) ? c.workspacePaths : []),
            ...(Array.isArray(rt?.workspacePaths) ? rt.workspacePaths : []),
            c.cwd,
            rt?.cwd,
          ]
            .map((w) => normalizeWorkspacePath(w))
            .filter(Boolean),
        ),
      );
      return {
        provider: 'agy',
        id: c.id,
        shortId: c.id.slice(0, 8),
        title: c.customTitle || c.title || c.summary || `未命名 (${c.id.slice(0, 8)})`,
        updatedAt: c.updateTime || '',
        updatedMs: c.updateTime ? Date.parse(c.updateTime) || 0 : 0,
        projectId: c.projectId || '',
        workspacePaths: wsPaths,
        cwd: wsPaths[0] || '',
      };
    })
    .sort((a, b) => b.updatedMs - a.updatedMs);

  const synthesizeHostFromRuntime = (convId) => {
    if (!convId) return null;
    const rt = cmRuntime?.conversations?.[convId];
    const rawLs = hubCache?.conversations?.[convId] || cmCache?.conversations?.[convId] || null;
    if (
      rawLs?.archived ||
      rawLs?.parentConversationId ||
      (rawLs?.rootConversationId && rawLs.rootConversationId !== convId)
    ) {
      return null;
    }
    if (!rt) return null;
    const wsPaths = Array.from(
      new Set(
        [...(Array.isArray(rt.workspacePaths) ? rt.workspacePaths : []), rt.cwd]
          .map((w) => normalizeWorkspacePath(w))
          .filter(Boolean),
      ),
    );
    return {
      provider: 'agy',
      id: convId,
      shortId: convId.slice(0, 8),
      title: rt.customTitle || rt.title || rt.summary || `当前对话 (${convId.slice(0, 8)})`,
      updatedAt: rt.updatedAt || rt.updateTime || '',
      updatedMs: rt.updatedAt ? Date.parse(rt.updatedAt) || Date.now() : Date.now(),
      projectId: rt.projectId || '',
      workspacePaths: wsPaths,
      cwd: wsPaths[0] || '',
    };
  };

  if (list.length > 0) {
    const sliced = list.slice(0, limit);
    if (ensureConvId && !sliced.some((c) => c.id === ensureConvId)) {
      const foundHost = list.find((c) => c.id === ensureConvId) || synthesizeHostFromRuntime(ensureConvId);
      if (foundHost) sliced.unshift(foundHost);
    }
    return sliced;
  }

  // Fallback: scan brain dir heads inside `rp.agyBrainDir`
  const fallback = [];
  try {
    const entries = await fs.readdir(rp.agyBrainDir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const tp = path.join(rp.agyBrainDir, e.name, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        const st = await fs.stat(tp);
        const h = await fs.open(tp, 'r');
        try {
          const buf = Buffer.alloc(4096);
          const { bytesRead } = await h.read(buf, 0, buf.length, 0);
          const head = buf.subarray(0, bytesRead).toString('utf8');
          if (!head.includes('"USER_EXPLICIT"')) continue;
          const m = head.match(/<USER_REQUEST>\\n([\s\S]{1,120}?)(?:\\n<\/USER_REQUEST>|$)/);
          const rt = cmRuntime?.conversations?.[e.name];
          const wsPaths = Array.from(
            new Set(
              [...(Array.isArray(rt?.workspacePaths) ? rt.workspacePaths : []), rt?.cwd]
                .map((w) => normalizeWorkspacePath(w))
                .filter(Boolean),
            ),
          );
          fallback.push({
            provider: 'agy',
            id: e.name,
            shortId: e.name.slice(0, 8),
            title: m ? m[1].replace(/\\n/g, ' ').trim().slice(0, 64) : `对话 (${e.name.slice(0, 8)})`,
            updatedAt: new Date(st.mtimeMs).toISOString(),
            updatedMs: st.mtimeMs,
            projectId: '',
            workspacePaths: wsPaths,
            cwd: wsPaths[0] || '',
          });
        } finally {
          await h.close();
        }
      } catch {
        // skip
      }
    }
  } catch {
    // ignore
  }
  const sortedFallback = fallback.sort((a, b) => b.updatedMs - a.updatedMs);
  const slicedFallback = sortedFallback.slice(0, limit);
  if (ensureConvId && !slicedFallback.some((c) => c.id === ensureConvId)) {
    const foundHost = sortedFallback.find((c) => c.id === ensureConvId) || synthesizeHostFromRuntime(ensureConvId);
    if (foundHost) slicedFallback.unshift(foundHost);
  }
  return slicedFallback;
}

/**
 * Single-entry project-matched conversation resolver (R2-4, R2-39):
 * NEVER blindly binds the most recent machine-wide AgY conversation, AND preserves verified
 * `currentHostConvId` identity even when `ls-cache.json` lags behind `runtime-state.json`!
 */
export function resolveProjectMatchedConversation({
  workspacePath,
  conversations = [],
  currentHostConvId = null,
  currentHostWorkspace = '',
  preferHostOnly = false,
  defaultProjectId = DEFAULT_PROJECT_ID,
  defaultWorkspace = DEFAULT_WORKSPACE,
} = {}) {
  const normWs = normalizeWorkspacePath(workspacePath);
  if (!normWs) return null;

  const matchesWorkspace = (c) => {
    if (!c) return false;
    const list = [
      ...(Array.isArray(c.workspacePaths) ? c.workspacePaths : []),
      c.cwd,
    ].filter(Boolean);
    if (list.some((w) => workspacePathsEqual(w, normWs))) return true;
    // Only fall back to defaultProjectId match when target workspace IS the defaultWorkspace
    if (
      defaultProjectId &&
      defaultWorkspace &&
      workspacePathsEqual(normWs, defaultWorkspace) &&
      c.projectId &&
      c.projectId === defaultProjectId
    ) {
      return true;
    }
    return false;
  };

  if (currentHostConvId) {
    const hostConv = conversations.find((c) => c.id === currentHostConvId);
    if (hostConv && matchesWorkspace(hostConv)) return hostConv.id;
    // Even if `ls-cache.json` hasn't synced the brand-new host chat yet, NEVER fall back to ANOTHER chat in the same project (R2-4)!
    if (currentHostWorkspace && workspacePathsEqual(currentHostWorkspace, normWs)) {
      return currentHostConvId;
    }
    if (preferHostOnly) return null;
  }

  const matched = conversations.find((c) => matchesWorkspace(c));
  return matched ? matched.id : null;
}

const hostWorkspaceCache = new Map(); // key -> { workspace, expiresAt }

/**
 * Resolves the actual workspace path owned by a specific AgY conversation ID directly from local LS/runtime records (R2-6, R2-13).
 * Uses O(1) keyed lookups in `ls-cache.json` and `runtime-state.json` (plus short TTL cache) without scanning all brain transcripts.
 * Returns '' (unknown) when ownership cannot be positively verified — NEVER falls back to global defaultWorkspace!
 */
export async function resolveConversationWorkspace(convId, runtimePaths = DEFAULT_RUNTIME_PATHS, { bypassCache = false } = {}) {
  const cid = String(convId || '').trim();
  if (!cid) return '';
  const rp = resolveRuntimePaths(runtimePaths);
  const cacheKey = `${rp.stateDir}|${rp.contextMeterStateDir}|${cid}`;
  const now = Date.now();
  if (!bypassCache) {
    const cached = hostWorkspaceCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.workspace;
    }
  }
  const [hubCache, cmCache, cmRuntime] = await Promise.all([
    readJsonSafe(rp.lsCachePath, null),
    readJsonSafe(path.join(rp.contextMeterStateDir, 'ls-cache.json'), null),
    readJsonSafe(path.join(rp.contextMeterStateDir, 'runtime-state.json'), null),
  ]);
  const chosen =
    hubCache && (!cmCache || (hubCache.fetchedAt || 0) >= (cmCache.fetchedAt || 0))
      ? hubCache
      : cmCache;
  const lsRec = chosen?.conversations?.[cid] || hubCache?.conversations?.[cid] || cmCache?.conversations?.[cid] || null;
  const rtRec = cmRuntime?.conversations?.[cid] || null;
  const wsList = Array.from(
    new Set(
      [
        ...(Array.isArray(lsRec?.workspacePaths) ? lsRec.workspacePaths : []),
        ...(Array.isArray(rtRec?.workspacePaths) ? rtRec.workspacePaths : []),
        lsRec?.cwd,
        rtRec?.cwd,
      ]
        .map((w) => normalizeWorkspacePath(w))
        .filter(Boolean),
    ),
  );
  let resolved = wsList[0] || '';
  let fromDirectWs = Boolean(resolved);
  if (!resolved && lsRec?.projectId) {
    const [effProjectId, effDefaultWs] = await Promise.all([
      resolveDefaultProjectId(rp),
      resolveDefaultWorkspace(rp),
    ]);
    if (effProjectId && lsRec.projectId === effProjectId && effDefaultWs) {
      resolved = normalizeWorkspacePath(effDefaultWs);
    }
  }
  if (fromDirectWs) {
    if (hostWorkspaceCache.size > 200) hostWorkspaceCache.clear();
    hostWorkspaceCache.set(cacheKey, {
      workspace: resolved,
      expiresAt: now + 15_000,
    });
  }
  return resolved;
}

export async function callAgyConversationService(method, body, timeoutMs = 6000, runtimePaths = DEFAULT_RUNTIME_PATHS) {
  const rp = resolveRuntimePaths(runtimePaths);
  if (rp.agyClient?.callService) {
    return rp.agyClient.callService(method, body, timeoutMs);
  }
  if (rp.isolated) {
    return { ok: false, noLsEnv: true, error: '隔离测试环境未注入假 AgY 服务' };
  }

  const rawAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!rawAddr || !csrf) {
    return { ok: false, noLsEnv: true, error: '当前进程未注入 Antigravity LS 环境变量' };
  }
  const lsAddr = rawAddr.replace(/^localhost:/i, '127.0.0.1:');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: JSON.stringify(body || {}),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { ok: false, status: res.status, error: text.slice(0, 200) || `HTTP ${res.status}` };
    }
    const json = await res.json().catch(() => ({}));
    return { ok: true, data: json };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function updateAgyConversationArchived(convId, archived = true, timeoutMs = 6000, runtimePaths = DEFAULT_RUNTIME_PATHS) {
  if (!convId) return { ok: false, error: '缺少 conversationId' };
  return callAgyConversationService(
    'UpdateConversation',
    { conversationId: convId, annotations: { archived: Boolean(archived) } },
    timeoutMs,
    runtimePaths,
  );
}

export async function deleteAgyConversation(convId, timeoutMs = 6000, runtimePaths = DEFAULT_RUNTIME_PATHS) {
  if (!convId) return { ok: false, error: '缺少 conversationId' };
  return callAgyConversationService('DeleteConversation', { conversationId: convId }, timeoutMs, runtimePaths);
}
