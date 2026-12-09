import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_RUNTIME_PATHS,
  resolveRuntimePaths,
  readJsonSafe,
} from '../paths.mjs';

const AGY_MODEL_LIMITS = [
  { match: /^gemini-4-neon/i, limit: 512_000 },
  { match: /^gemini-4-carbon/i, limit: 1_000_000 },
  { match: /^gemini-4-hydrogen/i, limit: 1_000_000 },
  { match: /^gemini-4-argon/i, limit: 1_048_576 },
  { match: /^gemini-3/i, limit: 1_048_576 },
  { match: /^claude-opus-5/i, limit: 1_000_000 },
  { match: /^claude-sonnet-5/i, limit: 1_000_000 },
  { match: /^claude-/i, limit: 200_000 },
];

export function resolveAgyLimit(modelName, overrides = {}) {
  if (modelName && typeof overrides?.[modelName] === 'number' && overrides[modelName] >= 8000) {
    return Math.round(overrides[modelName]);
  }
  const m = String(modelName || '').trim();
  for (const r of AGY_MODEL_LIMITS) {
    if (r.match.test(m)) return r.limit;
  }
  return 512_000;
}

function classifyHealth(pct, warnPct = 75, critPct = 90) {
  if (pct >= critPct) return 'critical';
  if (pct >= warnPct) return 'warning';
  return 'healthy';
}

/**
 * Shared Codex context percentage calculator (returns `available: false` when no token_count exists).
 */
export function computeCodexContextPct({ used = 0, limit = 258_400, hasTokenCount = false, warnPct = 75, critPct = 90 } = {}) {
  if (!hasTokenCount || !limit || limit <= 0) {
    return {
      used: 0,
      limit: limit || 258_400,
      pct: 0,
      remaining: limit || 258_400,
      health: 'healthy',
      available: false,
    };
  }
  const pct = Math.min(999, Number(((used / limit) * 100).toFixed(1)));
  return {
    used,
    limit,
    pct,
    remaining: Math.max(0, limit - used),
    health: classifyHealth(pct, warnPct, critPct),
    available: true,
  };
}

// Module caches strictly namespaced by runtime root so dual isolated RuntimePaths NEVER collide.
const agyTailCache = new Map(); // `${agyBrainDir}::${convId}` -> { size, mtimeMs, data }
const codexFileIndexByRoot = new Map(); // codexSessionsDir -> { scannedAt, files: Map<id, fp> }
const codexTailCache = new Map(); // `${codexSessionsDir}::${sessionId}` -> { size, mtimeMs, data }

export function clearContextTailCaches() {
  agyTailCache.clear();
  codexFileIndexByRoot.clear();
  codexTailCache.clear();
}

async function loadSharedThresholds(runtimePaths = DEFAULT_RUNTIME_PATHS) {
  const rp = resolveRuntimePaths(runtimePaths);
  const saved = await readJsonSafe(path.join(rp.contextMeterDataDir, 'settings.json'), null);
  return {
    warnPct: typeof saved?.warnPct === 'number' ? saved.warnPct : 75,
    critPct: typeof saved?.critPct === 'number' ? saved.critPct : 90,
    overrides: saved?.modelLimitOverrides || {},
  };
}

/**
 * Tail-only (<2ms) exact context meter for an Antigravity conversation.
 */
export async function getAgyContextCapacity(convId, runtimePaths = DEFAULT_RUNTIME_PATHS, { forceRefresh = false } = {}) {
  if (!convId) return null;
  const rp = resolveRuntimePaths(runtimePaths);
  const tp = path.join(rp.agyBrainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
  const cacheKey = `${rp.agyBrainDir}::${convId}`;

  let stat;
  try {
    stat = await fs.stat(tp);
  } catch {
    return {
      provider: 'agy',
      sessionId: convId,
      used: 0,
      limit: 512_000,
      pct: 0,
      remaining: 512_000,
      model: '',
      health: 'healthy',
      justCompacted: false,
      latestStepIndex: 0,
      updatedMs: 0,
      sampledAtMs: Date.now(),
      available: false,
    };
  }

  const cached = agyTailCache.get(cacheKey);
  if (!forceRefresh && cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return { ...cached.data, sampledAtMs: Date.now() };
  }

  const { warnPct, critPct, overrides } = await loadSharedThresholds(rp);
  const chunkSizes = [128 * 1024, 512 * 1024, 2 * 1024 * 1024, 8 * 1024 * 1024];
  let latestPlanner = null;
  let latestCheckpoint = null;
  let justCompacted = false;

  const handle = await fs.open(tp, 'r');
  try {
    for (const chunkSize of chunkSizes) {
      const readLen = Math.min(stat.size, chunkSize);
      const offset = stat.size - readLen;
      const buf = Buffer.allocUnsafe(readLen);
      const { bytesRead } = await handle.read(buf, 0, readLen, offset);
      const lines = buf.subarray(0, bytesRead).toString('utf8').split(/\r?\n/);
      const startIdx = offset > 0 ? 1 : 0;

      latestPlanner = null;
      latestCheckpoint = null;
      justCompacted = false;

      for (let i = lines.length - 1; i >= startIdx; i--) {
        const line = lines[i];
        if (!line || line[0] !== '{') continue;
        const isPlanner = line.includes('"type":"PLANNER_RESPONSE"');
        const isCp = !isPlanner && line.includes('"type":"CHECKPOINT"');
        if (!isPlanner && !isCp) continue;

        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }

        if (isCp && !latestCheckpoint) {
          latestCheckpoint = {
            step: Number(obj.step_index) || 0,
            summaryTokens: Number(obj.output_tokens) || 0,
          };
          if (!latestPlanner) justCompacted = true;
        } else if (isPlanner && !latestPlanner) {
          const inTok = Number(obj.input_tokens) || 0;
          const cacheTok = Number(obj.cache_read_tokens) || 0;
          latestPlanner = {
            step: Number(obj.step_index) || 0,
            model: obj.model || '',
            used: inTok + cacheTok,
            outputTokens: Number(obj.output_tokens) || 0,
            hasToolCalls: Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0,
            ts: obj.created_at || '',
          };
          break;
        }
      }
      if (latestPlanner || offset === 0) break;
    }
  } finally {
    await handle.close();
  }

  const model = latestPlanner?.model || '';
  const limit = resolveAgyLimit(model, overrides);
  const used = justCompacted ? latestCheckpoint?.summaryTokens || 0 : latestPlanner?.used || 0;
  const pct = limit > 0 ? Math.min(999, Number(((used / limit) * 100).toFixed(1))) : 0;

  const data = {
    provider: 'agy',
    sessionId: convId,
    used,
    limit,
    pct,
    remaining: Math.max(0, limit - used),
    model,
    health: classifyHealth(pct, warnPct, critPct),
    justCompacted,
    latestStepIndex: latestPlanner?.step || latestCheckpoint?.step || 0,
    latestHasToolCalls: Boolean(latestPlanner?.hasToolCalls),
    updatedMs: stat.mtimeMs,
    sampledAtMs: Date.now(),
    available: true,
  };
  agyTailCache.set(cacheKey, { size: stat.size, mtimeMs: stat.mtimeMs, data });
  return data;
}

async function refreshCodexFileIndex(sessionsDir, force = false) {
  let bucket = codexFileIndexByRoot.get(sessionsDir);
  if (!bucket) {
    bucket = { scannedAt: 0, files: new Map() };
    codexFileIndexByRoot.set(sessionsDir, bucket);
  }
  if (!force && bucket.files.size > 0 && Date.now() - bucket.scannedAt < 15_000) {
    return bucket;
  }
  bucket.scannedAt = Date.now();
  async function walk(dir, depth = 0) {
    if (depth > 4) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        await walk(full, depth + 1);
      } else if (e.isFile() && e.name.endsWith('.jsonl')) {
        const m = e.name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
        if (m) bucket.files.set(m[1], full);
      }
    }
  }
  await walk(sessionsDir, 0);
  return bucket;
}

export async function findCodexSessionFile(sessionId, runtimePaths = DEFAULT_RUNTIME_PATHS) {
  if (!sessionId) return null;
  const rp = resolveRuntimePaths(runtimePaths);
  const bucket = await refreshCodexFileIndex(rp.codexSessionsDir, false);
  if (bucket.files.has(sessionId)) {
    const p = bucket.files.get(sessionId);
    try {
      await fs.access(p);
      return p;
    } catch {
      bucket.files.delete(sessionId);
    }
  }
  const refreshed = await refreshCodexFileIndex(rp.codexSessionsDir, true);
  return refreshed.files.get(sessionId) || null;
}

/**
 * Tail-only (<2ms) exact context meter for a Codex session rollout JSONL.
 */
export async function getCodexContextCapacity(sessionId, runtimePaths = DEFAULT_RUNTIME_PATHS, { forceRefresh = false } = {}) {
  if (!sessionId) return null;
  const rp = resolveRuntimePaths(runtimePaths);
  const fp = await findCodexSessionFile(sessionId, rp);
  if (!fp) {
    return {
      provider: 'codex',
      sessionId,
      used: 0,
      limit: 258_400,
      pct: 0,
      remaining: 258_400,
      model: '',
      health: 'healthy',
      justCompacted: false,
      updatedMs: 0,
      sampledAtMs: Date.now(),
      available: false,
    };
  }

  let stat;
  try {
    stat = await fs.stat(fp);
  } catch {
    return null;
  }

  const cacheKey = `${rp.codexSessionsDir}::${sessionId}`;
  const cached = codexTailCache.get(cacheKey);
  if (!forceRefresh && cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return { ...cached.data, sampledAtMs: Date.now() };
  }

  const { warnPct, critPct } = await loadSharedThresholds(rp);
  const chunkSizes = [128 * 1024, 512 * 1024, 2 * 1024 * 1024];
  let used = 0;
  let limit = 258_400;
  let model = '';
  let foundTokenCount = false;

  const handle = await fs.open(fp, 'r');
  try {
    for (const chunkSize of chunkSizes) {
      const readLen = Math.min(stat.size, chunkSize);
      const offset = stat.size - readLen;
      const buf = Buffer.allocUnsafe(readLen);
      const { bytesRead } = await handle.read(buf, 0, readLen, offset);
      const lines = buf.subarray(0, bytesRead).toString('utf8').split(/\r?\n/);
      const startIdx = offset > 0 ? 1 : 0;

      for (let i = lines.length - 1; i >= startIdx; i--) {
        const line = lines[i];
        if (!line || line[0] !== '{') continue;
        if (!foundTokenCount && line.includes('"token_count"')) {
          try {
            const obj = JSON.parse(line);
            const info = obj?.payload?.info;
            if (info?.last_token_usage && typeof info.last_token_usage.input_tokens === 'number') {
              used = info.last_token_usage.input_tokens;
              if (typeof info.model_context_window === 'number' && info.model_context_window > 0) {
                limit = info.model_context_window;
              }
              foundTokenCount = true;
            }
          } catch {
            // skip
          }
        } else if (!model && line.includes('"model"')) {
          try {
            const obj = JSON.parse(line);
            const m = obj?.payload?.model || obj?.model;
            if (typeof m === 'string' && m.length > 0 && m.length < 64) model = m;
          } catch {
            // skip
          }
        }
        if (foundTokenCount && model) break;
      }
      if (foundTokenCount || offset === 0) break;
    }
  } finally {
    await handle.close();
  }

  const computed = computeCodexContextPct({ used, limit, hasTokenCount: foundTokenCount, warnPct, critPct });
  const data = {
    provider: 'codex',
    sessionId,
    used: computed.used,
    limit: computed.limit,
    pct: computed.pct,
    remaining: computed.remaining,
    model,
    health: computed.health,
    justCompacted: false,
    updatedMs: stat.mtimeMs,
    sampledAtMs: Date.now(),
    available: computed.available,
  };
  codexTailCache.set(cacheKey, { size: stat.size, mtimeMs: stat.mtimeMs, data });
  return data;
}

export async function getEndpointContext(endpoint, runtimePaths = DEFAULT_RUNTIME_PATHS, opts = {}) {
  if (!endpoint?.sessionId) return null;
  if (endpoint.provider === 'codex') {
    return getCodexContextCapacity(endpoint.sessionId, runtimePaths, opts);
  }
  return getAgyContextCapacity(endpoint.sessionId, runtimePaths, opts);
}
