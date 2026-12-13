import fs from 'node:fs/promises';
import path from 'node:path';
import { CODEX_HOME, DEFAULT_RUNTIME_PATHS, resolveRuntimePaths } from './paths.mjs';
import { CodexAppServerClient } from './providers/codex-surface.mjs';

// =============================================================================
// Single Authoritative Codex Quota / Rate-Limits Reader & Smart Cache
// - Primary: official `codex app-server` JSON-RPC `account/rateLimits/read`
//   (headless, zero token cost, works without Codex/ChatGPT desktop app open!)
// - Fast cold-start / offline fallback: tail-read latest `~/.codex/sessions/*.jsonl`
// - Privacy guarantee: NEVER exposes `accountId` UUIDs or auth tokens.
// =============================================================================

const JSONL_TAIL_BYTES = 64 * 1024;
const DEFAULT_QUOTA_TTL_MS = 5 * 60_000;
const DEFAULT_ERROR_BACKOFF_MS = 60_000;
const DEFAULT_RPC_TIMEOUT_MS = 10_000;

function normalizeResetTimestampMs(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return null;
  // Unix seconds (~1.79e9) vs milliseconds (~1.79e12)
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
}

function normalizeRateLimitWindow(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawUsed = raw.usedPercent ?? raw.used_percent;
  const usedNum = Number(rawUsed);
  if (!Number.isFinite(usedNum)) return null;
  const usedPercent = Math.max(0, Math.min(100, Math.round(usedNum * 10) / 10));
  const remainingPercent = Math.max(0, Math.min(100, Math.round((100 - usedPercent) * 10) / 10));
  const rawDur = raw.windowDurationMins ?? raw.window_minutes ?? raw.windowDurationMinutes;
  const durNum = Number(rawDur);
  const windowDurationMins = Number.isFinite(durNum) && durNum > 0 ? Math.round(durNum) : null;
  const resetsAtMs = normalizeResetTimestampMs(raw.resetsAt ?? raw.resets_at);
  return {
    usedPercent,
    remainingPercent,
    windowDurationMins,
    resetsAtMs,
  };
}

function normalizeCredits(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const hasCredits = Boolean(raw.hasCredits ?? raw.has_credits);
  const unlimited = Boolean(raw.unlimited);
  const rawBal = raw.balance;
  let balance = '';
  if (rawBal !== undefined && rawBal !== null && String(rawBal).trim() !== '') {
    const num = Number(rawBal);
    balance = Number.isFinite(num) ? num.toFixed(2) : String(rawBal).trim();
  }
  if (!hasCredits && !unlimited && !balance) return null;
  return { hasCredits, unlimited, balance };
}

/**
 * Single authoritative normalizer for Codex rate-limits payloads from BOTH
 * `codex app-server` (`account/rateLimits/read`, camelCase) and session `.jsonl` (`rate_limits`, snake_case).
 * Strips `accountId` and any sensitive metadata so output is 100% public-projection safe.
 */
export function normalizeCodexRateLimitsPayload(
  raw,
  { source = 'app-server', fetchedAtMs = Date.now(), stale = false } = {},
) {
  if (!raw || typeof raw !== 'object') return null;
  const root =
    raw.rateLimits ||
    raw.rate_limits ||
    raw.payload?.rate_limits ||
    raw.payload?.rateLimits ||
    raw;
  if (!root || typeof root !== 'object') return null;

  const primary = normalizeRateLimitWindow(root.primary);
  const secondary = normalizeRateLimitWindow(root.secondary);
  if (!primary && !secondary) return null;

  const credits = normalizeCredits(root.credits);
  const planType = String(root.planType ?? root.plan_type ?? '').trim().toLowerCase();
  const spendControlReached = Boolean(root.spendControlReached ?? root.spend_control_reached);
  const rateLimitReachedType = String(root.rateLimitReachedType ?? root.rate_limit_reached_type ?? '').trim();
  const ordinaryUsageAllowed =
    raw.ordinaryUsageAllowed !== undefined
      ? Boolean(raw.ordinaryUsageAllowed)
      : !spendControlReached && !rateLimitReachedType;

  const peakUsed = Math.max(primary?.usedPercent ?? 0, secondary?.usedPercent ?? 0);
  const health =
    !ordinaryUsageAllowed || spendControlReached || Boolean(rateLimitReachedType) || peakUsed >= 90
      ? 'critical'
      : peakUsed >= 75
        ? 'warning'
        : 'healthy';

  return {
    available: true,
    source: String(source || 'app-server'),
    planType,
    primary,
    secondary,
    credits,
    ordinaryUsageAllowed,
    spendControlReached,
    rateLimitReachedType,
    health,
    fetchedAtMs: Number(fetchedAtMs) || Date.now(),
    stale: Boolean(stale),
    error: '',
  };
}

async function readTailUtf8(filePath, maxBytes = JSONL_TAIL_BYTES) {
  let fh;
  try {
    fh = await fs.open(filePath, 'r');
    const st = await fh.stat();
    const size = Number(st.size) || 0;
    if (size <= 0) return '';
    const start = Math.max(0, size - maxBytes);
    const len = size - start;
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await fh.read(buf, 0, len, start);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

async function collectRecentJsonlFiles(dir, { maxDepth = 4, depth = 0 } = {}) {
  const out = [];
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (depth < maxDepth) {
        const sub = await collectRecentJsonlFiles(full, { maxDepth, depth: depth + 1 });
        for (const item of sub) out.push(item);
      }
    } else if (ent.name.endsWith('.jsonl')) {
      try {
        const st = await fs.stat(full);
        out.push({ path: full, mtimeMs: st.mtimeMs });
      } catch {
        // skip disappearing file
      }
    }
  }
  return out;
}

/**
 * Fast read-only fallback (~3ms): scans the tail of the newest 3 Codex session `.jsonl` files
 * under `rp.codexSessionsDir` for the latest `rate_limits` snapshot.
 */
export async function readLatestCodexSessionRateLimits(runtimePaths = DEFAULT_RUNTIME_PATHS) {
  const rp = resolveRuntimePaths(runtimePaths);
  const sessDir = rp.codexSessionsDir;
  if (!sessDir) return null;
  const files = await collectRecentJsonlFiles(sessDir, { maxDepth: 4 });
  if (files.length === 0) return null;
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const f of files.slice(0, 3)) {
    const tail = await readTailUtf8(f.path, JSONL_TAIL_BYTES).catch(() => '');
    if (!tail || !tail.includes('rate_limits')) continue;
    const lines = tail.split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const ln = lines[i].trim();
      if (!ln || !ln.includes('rate_limits')) continue;
      try {
        const obj = JSON.parse(ln);
        const tsMs = Date.parse(obj?.timestamp || '') || f.mtimeMs;
        const norm = normalizeCodexRateLimitsPayload(obj, {
          source: 'session_jsonl',
          fetchedAtMs: tsMs,
          stale: true,
        });
        if (norm) return norm;
      } catch {
        // partial tail line or malformed line; skip
      }
    }
  }
  return null;
}

/**
 * Live official `codex app-server` quota query (`account/rateLimits/read`):
 * Works headlessly without ChatGPT/Codex desktop running and consumes 0 tokens.
 */
export async function fetchCodexRateLimitsLive(
  codexExe,
  { timeoutMs = DEFAULT_RPC_TIMEOUT_MS, ClientClass = CodexAppServerClient } = {},
) {
  const exe = String(codexExe || '').trim();
  if (!exe) {
    throw new Error('未找到可用的 Codex 可执行程序');
  }
  const client = new ClientClass({ codexExe: exe, startupFlags: [] });
  try {
    await client.start();
    await client.initialize();
    const res = await client.rpc('account/rateLimits/read', {}, timeoutMs);
    const norm = normalizeCodexRateLimitsPayload(res, {
      source: 'app-server',
      fetchedAtMs: Date.now(),
      stale: false,
    });
    if (!norm) {
      throw new Error('Codex 返回的额度数据为空或格式未识别');
    }
    return norm;
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * Creates an isolated, deduplicated, zero-poll-blocking Codex quota monitor bound to one `runtimePaths`.
 * - Normal background polls (`forceRefresh: false`) NEVER block waiting for `codex app-server`:
 *   returns fresh cache in 0ms, or returns previous/jsonl snapshot immediately while refreshing in background.
 * - Explicit refresh (`forceRefresh: true`, user clicked pill or Refresh) awaits live `account/rateLimits/read`.
 * - Isolated test paths (`rp.isIsolated` without an injected `liveFetcher`) NEVER spawn real `codex.exe`.
 */
export function createCodexQuotaMonitor({
  runtimePaths = DEFAULT_RUNTIME_PATHS,
  ttlMs = DEFAULT_QUOTA_TTL_MS,
  errorBackoffMs = DEFAULT_ERROR_BACKOFF_MS,
  rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  liveFetcher = null,
} = {}) {
  const rp = resolveRuntimePaths(runtimePaths);
  let cached = null;
  let lastErrorAtMs = 0;
  let lastErrorMsg = '';
  let inflightPromise = null;

  function canRunLiveRpc(codexExe) {
    if (typeof liveFetcher === 'function') return true;
    if (!codexExe) return false;
    if (rp.isIsolated) return false;
    return path.resolve(rp.codexHomeDir || '') === path.resolve(CODEX_HOME);
  }

  function startLiveRefresh(codexExe) {
    if (inflightPromise) return inflightPromise;
    const run = async () => {
      try {
        const res =
          typeof liveFetcher === 'function'
            ? await liveFetcher(codexExe)
            : await fetchCodexRateLimitsLive(codexExe, { timeoutMs: rpcTimeoutMs });
        const norm =
          res && res.available && res.primary !== undefined
            ? res
            : normalizeCodexRateLimitsPayload(res, { source: 'app-server', fetchedAtMs: Date.now(), stale: false });
        if (!norm) throw new Error('Codex 额度解析为空');
        cached = { ...norm, stale: false, error: '' };
        lastErrorAtMs = 0;
        lastErrorMsg = '';
        return cached;
      } catch (err) {
        lastErrorAtMs = Date.now();
        lastErrorMsg = String(err?.message || err || '查询 Codex 额度失败').slice(0, 180);
        throw err;
      } finally {
        inflightPromise = null;
      }
    };
    inflightPromise = run();
    return inflightPromise;
  }

  async function getQuota({ codexExe = '', forceRefresh = false } = {}) {
    const now = Date.now();
    const allowLive = canRunLiveRpc(codexExe);

    if (forceRefresh) {
      if (allowLive) {
        try {
          return await startLiveRefresh(codexExe);
        } catch {
          const fallback = cached || (await readLatestCodexSessionRateLimits(rp).catch(() => null));
          if (fallback) {
            return { ...fallback, stale: true, error: lastErrorMsg };
          }
          return {
            available: false,
            source: 'none',
            error: lastErrorMsg || '查询 Codex 额度失败',
            fetchedAtMs: now,
          };
        }
      }
      const snap = await readLatestCodexSessionRateLimits(rp).catch(() => null);
      if (snap) {
        cached = snap;
        return snap;
      }
      return { available: false, source: 'none', error: '', fetchedAtMs: now };
    }

    // Non-blocking fast path for UI polls & initial paint
    const isFresh = Boolean(cached && cached.source === 'app-server' && now - cached.fetchedAtMs < ttlMs);
    if (isFresh) {
      return { ...cached, refreshing: false };
    }

    if (allowLive && !inflightPromise && now - lastErrorAtMs >= errorBackoffMs) {
      startLiveRefresh(codexExe).catch(() => {});
    }

    if (cached) {
      return {
        ...cached,
        stale: cached.source !== 'app-server' || now - cached.fetchedAtMs >= ttlMs,
        refreshing: Boolean(inflightPromise),
        ...(lastErrorMsg ? { error: lastErrorMsg } : {}),
      };
    }

    const jsonlSnap = await readLatestCodexSessionRateLimits(rp).catch(() => null);
    if (jsonlSnap) {
      cached = jsonlSnap;
      return {
        ...jsonlSnap,
        refreshing: Boolean(inflightPromise),
      };
    }

    return {
      available: false,
      source: 'none',
      refreshing: Boolean(inflightPromise),
      error: lastErrorMsg,
      fetchedAtMs: now,
    };
  }

  return {
    getQuota,
    clearCache() {
      cached = null;
      lastErrorAtMs = 0;
      lastErrorMsg = '';
    },
  };
}
