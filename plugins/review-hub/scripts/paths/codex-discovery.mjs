import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  CODEX_SESSIONS_DIR,
  DEFAULT_RUNTIME_PATHS,
  resolveRuntimePaths,
  normalizeWorkspacePath,
  readJsonSafe,
  readHubSettings,
} from './core-io.mjs';

const execFileAsync = promisify(execFile);

let cachedCodexExe = null;
let cachedCodexCheckedAt = 0;

export function clearCodexExeCache() {
  cachedCodexExe = null;
  cachedCodexCheckedAt = 0;
}

/**
 * Resolves the native `codex` binary, prioritizing `.exe` over `.cmd`/`.bat` shims on Windows.
 */
export async function resolveCodexExe(runtimePaths = DEFAULT_RUNTIME_PATHS) {
  const rp = resolveRuntimePaths(runtimePaths);
  if (rp.codexExe !== null && rp.codexExe !== undefined) {
    if (!rp.codexExe) return null;
    try {
      await fs.access(rp.codexExe);
      return rp.codexExe;
    } catch {
      return null;
    }
  }
  if (rp.isolated) return null;

  if (cachedCodexExe && Date.now() - cachedCodexCheckedAt < 60_000) {
    return cachedCodexExe;
  }
  cachedCodexCheckedAt = Date.now();

  if (process.env.REVIEW_HUB_CODEX_EXE) {
    try {
      await fs.access(process.env.REVIEW_HUB_CODEX_EXE);
      cachedCodexExe = process.env.REVIEW_HUB_CODEX_EXE;
      return cachedCodexExe;
    } catch {
      // fall through
    }
  }

  // 1. Check `codex` on PATH, preferring native `.exe` over `.cmd`/`.bat`
  try {
    const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
    const { stdout } = await execFileAsync(cmd, ['codex'], { timeout: 3000, windowsHide: true });
    const candidates = stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (candidates.length > 0) {
      const preferred =
        process.platform === 'win32'
          ? candidates.find((c) => /\.exe$/i.test(c)) ||
            candidates.find((c) => !/\.(ps1)$/i.test(c)) ||
            candidates[0]
          : candidates[0];
      if (preferred) {
        cachedCodexExe = preferred;
        return cachedCodexExe;
      }
    }
  } catch {
    // Not on PATH
  }

  // 2. Check Microsoft Store OpenAI.Codex package on Windows
  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          "(Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation",
        ],
        { timeout: 5000, windowsHide: true },
      );
      const loc = stdout.trim();
      if (loc) {
        const candidate = path.join(loc, 'app', 'resources', 'codex.exe');
        await fs.access(candidate);
        cachedCodexExe = candidate;
        return cachedCodexExe;
      }
    } catch {
      try {
        const winApps = 'C:\\Program Files\\WindowsApps';
        const entries = await fs.readdir(winApps);
        const codexDirs = entries
          .filter((e) => /^OpenAI\.Codex_\d/i.test(e))
          .sort()
          .reverse();
        for (const d of codexDirs) {
          const candidate = path.join(winApps, d, 'app', 'resources', 'codex.exe');
          try {
            await fs.access(candidate);
            cachedCodexExe = candidate;
            return cachedCodexExe;
          } catch {
            // next
          }
        }
      } catch {
        // Unable to list WindowsApps
      }
    }
  } else if (process.platform === 'darwin') {
    const macApp = '/Applications/Codex.app/Contents/Resources/codex';
    try {
      await fs.access(macApp);
      cachedCodexExe = macApp;
      return cachedCodexExe;
    } catch {
      // ignore
    }
  }

  return null;
}

/**
 * Safe spawn wrapper for Codex binary: runs `.exe` / POSIX binaries directly without shell,
 * and safely wraps `.cmd`/`.bat` npm shims on Windows only when no native `.exe` was found.
 */
export function buildCodexSpawnSpec(codexExe, args) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(codexExe)) {
    return {
      cmd: 'cmd.exe',
      args: ['/d', '/s', '/c', codexExe, ...args],
      viaCmd: true,
    };
  }
  return {
    cmd: codexExe,
    args: [...args],
    viaCmd: false,
  };
}

const codexMetaCache = new Map(); // filePath -> { size, mtimeMs, cwd, source }

/**
 * Reads the first line (`session_meta`) of a Codex rollout JSONL using 16KB chunked reads
 * up to 512KB cap (real `session_meta` lines are 28-29KB on Codex 0.171), cached by (mtimeMs, size).
 */
export async function readCodexRolloutMeta(rolloutPath) {
  if (!rolloutPath) return { cwd: '', source: '' };
  let stat;
  try {
    stat = await fs.stat(rolloutPath);
  } catch {
    return { cwd: '', source: '' };
  }
  const cached = codexMetaCache.get(rolloutPath);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return { cwd: cached.cwd, source: cached.source };
  }

  const CHUNK_SIZE = 16 * 1024;
  const MAX_BYTES = 512 * 1024;
  const maxRead = Math.min(stat.size, MAX_BYTES);
  const chunks = [];
  let totalRead = 0;
  let newlineIdx = -1;

  const fh = await fs.open(rolloutPath, 'r');
  try {
    while (totalRead < maxRead) {
      const toRead = Math.min(CHUNK_SIZE, maxRead - totalRead);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await fh.read(buf, 0, toRead, totalRead);
      if (bytesRead <= 0) break;
      const slice = buf.subarray(0, bytesRead);
      const nl = slice.indexOf(0x0a);
      if (nl >= 0) {
        chunks.push(slice.subarray(0, nl));
        newlineIdx = totalRead + nl;
        break;
      }
      chunks.push(slice);
      totalRead += bytesRead;
    }
  } finally {
    await fh.close();
  }

  let cwd = '';
  let source = '';
  if (chunks.length > 0 && (newlineIdx >= 0 || totalRead === stat.size)) {
    const firstLine = Buffer.concat(chunks).toString('utf8').trim();
    if (firstLine.startsWith('{')) {
      try {
        const obj = JSON.parse(firstLine);
        const p = obj?.payload || obj;
        if (typeof p?.cwd === 'string') cwd = normalizeWorkspacePath(p.cwd);
        if (typeof p?.source === 'string') source = p.source;
      } catch {
        // ignore malformed meta line
      }
    }
  }
  codexMetaCache.set(rolloutPath, { size: stat.size, mtimeMs: stat.mtimeMs, cwd, source });
  return { cwd, source };
}

export async function findCodexSessionFiles(sessionIds, sessionsRoot = CODEX_SESSIONS_DIR) {
  const targetIds = Array.from(new Set((sessionIds || []).map((s) => String(s || '').trim()).filter(Boolean)));
  const found = new Map();
  if (!targetIds.length) return found;

  async function walk(dir, depth = 0) {
    if (depth > 5 || found.size >= targetIds.length) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (found.size >= targetIds.length) break;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        await walk(full, depth + 1);
      } else if (e.isFile() && e.name.endsWith('.jsonl')) {
        for (const id of targetIds) {
          if (!found.has(id) && e.name.includes(id)) {
            found.set(id, full);
          }
        }
      }
    }
  }

  await walk(sessionsRoot, 0);
  return found;
}

export async function listCodexSessions(limit = 60, runtimePaths = DEFAULT_RUNTIME_PATHS) {
  const rp = resolveRuntimePaths(runtimePaths);
  const map = new Map();
  try {
    const raw = await fs.readFile(rp.codexIndexPath, 'utf8');
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      if (!line || line[0] !== '{') continue;
      try {
        const obj = JSON.parse(line);
        if (!obj.id) continue;
        const updatedMs = obj.updated_at ? Date.parse(obj.updated_at) || 0 : 0;
        const prev = map.get(obj.id);
        if (!prev || updatedMs >= prev.updatedMs) {
          const inlineCwd = obj.cwd ? normalizeWorkspacePath(obj.cwd) : '';
          const inlineSource = obj.source || '';
          map.set(obj.id, {
            provider: 'codex',
            id: obj.id,
            shortId: obj.id.slice(0, 8),
            title: obj.thread_name || `Codex (${obj.id.slice(0, 8)})`,
            updatedAt: obj.updated_at || '',
            updatedMs,
            cwd: inlineCwd,
            source: inlineSource,
            _hasInlineMeta: Boolean(inlineCwd && inlineSource),
          });
        }
      } catch {
        // skip bad line
      }
    }
  } catch {
    // no codex index
  }

  const sorted = Array.from(map.values()).sort((a, b) => b.updatedMs - a.updatedMs);
  const visible = [];
  const maxCount = Math.max(0, Math.floor(Number(limit) || 0));
  const batchSize = Math.max(60, maxCount);
  const archivedDir = path.join(rp.codexHomeDir, 'archived_sessions');
  for (let offset = 0; offset < sorted.length && visible.length < maxCount; offset += batchSize) {
    const batch = sorted.slice(offset, offset + batchSize);
    const candidates = batch.filter((s) => s.source !== 'exec');
    const activeFiles =
      candidates.length > 0
        ? await findCodexSessionFiles(candidates.map((s) => s.id), rp.codexSessionsDir)
        : new Map();
    const notActiveIds = candidates.filter((s) => !activeFiles.has(s.id)).map((s) => s.id);
    const archivedFiles =
      notActiveIds.length > 0 ? await findCodexSessionFiles(notActiveIds, archivedDir) : new Map();

    const needMeta = candidates.filter((s) => activeFiles.has(s.id) && (!s.cwd || !s.source));
    if (needMeta.length > 0) {
      await Promise.all(
        needMeta.map(async (s) => {
          const fp = activeFiles.get(s.id);
          if (!fp) return;
          const meta = await readCodexRolloutMeta(fp).catch(() => ({ cwd: '', source: '' }));
          if (!s.cwd && meta.cwd) s.cwd = meta.cwd;
          if (!s.source && meta.source) s.source = meta.source;
        }),
      );
    }

    for (const s of batch) {
      // Exclude background exec threads, archived rollouts (any source), and deleted ghost index rows
      // whose rollout file no longer exists in active `sessions/`!
      if (s.source === 'exec') continue;
      if (archivedFiles.has(s.id)) continue;
      if (!activeFiles.has(s.id) && !s._hasInlineMeta) continue;
      const { _hasInlineMeta, ...clean } = s;
      visible.push(clean);
      if (visible.length >= maxCount) break;
    }
  }

  return visible;
}

const CODEX_EFFORT_RANK = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

const DEFAULT_CODEX_SERVICE_TIERS = Object.freeze([
  { id: 'priority', name: 'Fast', description: '2x speed, increased usage' },
  { id: 'ultrafast', name: 'Ultrafast', description: 'Ultra fast speed, higher usage' },
]);

/**
 * Single authoritative normalizer for per-slot Codex `service_tier` overrides.
 * Maps empty / "default" -> '' (omit flag so user global config applies),
 * "fast" / "priority" -> 'priority' (canonical Codex CLI tier ID),
 * "ultrafast" / "ultra-fast" / "ultra_fast" -> 'ultrafast',
 * and strips TOML-breaking quotes/newlines on any future custom tier ID.
 */
export function normalizeCodexServiceTier(raw) {
  const clean = String(raw ?? '').replace(/[\r\n"'\\]/g, '').trim();
  if (!clean) return '';
  const lower = clean.toLowerCase();
  if (lower === 'default' || lower === 'standard' || lower === 'normal') return '';
  if (lower === 'fast' || lower === 'priority') return 'priority';
  if (lower === 'ultrafast' || lower === 'ultra_fast' || lower === 'ultra-fast') return 'ultrafast';
  return clean;
}

export function formatCodexServiceTierLabel(tier) {
  const norm = normalizeCodexServiceTier(tier);
  if (!norm) return '';
  if (norm === 'priority') return 'Fast';
  if (norm === 'ultrafast') return 'Ultrafast';
  return norm;
}

export function formatCodexModelDisplay(endpoint = {}) {
  const model = String(endpoint?.model || '').trim();
  if (endpoint?.provider !== 'codex') return model;
  const effort = String(endpoint?.effort || 'ultra').trim();
  const tierLabel = formatCodexServiceTierLabel(endpoint?.serviceTier);
  const meta = [effort, tierLabel].filter(Boolean).join(' · ');
  return meta ? `${model} (${meta})` : model;
}

function extractCodexServiceTiers(rawModel) {
  const hasExplicit =
    Array.isArray(rawModel?.service_tiers) || Array.isArray(rawModel?.additional_speed_tiers);
  if (!hasExplicit) {
    return DEFAULT_CODEX_SERVICE_TIERS.map((t) => ({ ...t }));
  }
  const list = Array.isArray(rawModel?.service_tiers)
    ? rawModel.service_tiers
    : rawModel.additional_speed_tiers;
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const rawId = typeof item === 'string' ? item : item?.id || item?.name || '';
    const id = normalizeCodexServiceTier(rawId);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: (typeof item === 'object' && item?.name ? String(item.name).trim() : '') || formatCodexServiceTierLabel(id),
      description: typeof item === 'object' && item?.description ? String(item.description).trim() : '',
    });
  }
  return out;
}

/**
 * Picks the highest supported Codex reasoning effort from an efforts list
 * (ultra > max > xhigh > high > medium > low; falls back to the last entry or 'ultra').
 */
export function pickHighestCodexEffort(efforts = []) {
  const clean = (Array.isArray(efforts) ? efforts : [])
    .map((e) => String(typeof e === 'string' ? e : e?.effort || '').trim())
    .filter(Boolean);
  if (clean.length === 0) return 'ultra';
  let best = clean[clean.length - 1];
  let bestRank = CODEX_EFFORT_RANK.indexOf(best.toLowerCase());
  for (const e of clean) {
    const rank = CODEX_EFFORT_RANK.indexOf(e.toLowerCase());
    if (rank > bestRank) {
      bestRank = rank;
      best = e;
    }
  }
  return best;
}

export async function listCodexModels(runtimePaths = DEFAULT_RUNTIME_PATHS) {
  const rp = resolveRuntimePaths(runtimePaths);
  const fallback = [
    { slug: 'gpt-6.3-astra', display: 'GPT-6.3-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], highestEffort: 'ultra', defaultEffort: 'ultra', serviceTiers: DEFAULT_CODEX_SERVICE_TIERS.map((t) => ({ ...t })) },
    { slug: 'gpt-6.2-astra', display: 'GPT-6.2-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], highestEffort: 'ultra', defaultEffort: 'ultra', serviceTiers: DEFAULT_CODEX_SERVICE_TIERS.map((t) => ({ ...t })) },
    { slug: 'gpt-6.2-sol', display: 'GPT-6.2-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], highestEffort: 'ultra', defaultEffort: 'ultra', serviceTiers: DEFAULT_CODEX_SERVICE_TIERS.map((t) => ({ ...t })) },
  ];
  const [cached, settings] = await Promise.all([
    readJsonSafe(rp.codexModelsCachePath, null),
    readHubSettings(rp),
  ]);
  const rawList = Array.isArray(cached?.models) ? cached.models : Array.isArray(cached) ? cached : [];
  const customEfforts = Array.isArray(settings?.customCodexEfforts)
    ? settings.customCodexEfforts.map((e) => String(e || '').trim()).filter(Boolean)
    : [];
  const customModels = Array.isArray(settings?.customCodexModels)
    ? settings.customCodexModels.map((m) => String(m || '').trim()).filter(Boolean)
    : [];

  const out = [];
  const seen = new Set();
  for (let idx = 0; idx < rawList.length; idx += 1) {
    const m = rawList[idx];
    const slug = m?.slug || m?.id;
    if (!slug || seen.has(slug)) continue;
    if (m.visibility === 'hide' || m.hidden === true) continue;
    seen.add(slug);
    const efforts = Array.isArray(m.supported_reasoning_levels)
      ? m.supported_reasoning_levels.map((r) => r.effort).filter(Boolean)
      : ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
    const mergedEfforts = Array.from(new Set([...(efforts.length ? efforts : ['low', 'medium', 'high', 'ultra']), ...customEfforts]));
    const highestEffort = pickHighestCodexEffort(mergedEfforts);
    const priority = typeof m.priority === 'number' && Number.isFinite(m.priority) ? m.priority : Number.POSITIVE_INFINITY;
    out.push({
      slug,
      display: m.display_name || m.name || slug,
      efforts: mergedEfforts,
      highestEffort,
      defaultEffort: highestEffort,
      serviceTiers: extractCodexServiceTiers(m),
      _priority: priority,
      _order: idx,
    });
  }
  // Honor Codex CLI's own `priority` order (latest official flagship first) without hardcoding any model version!
  out.sort((a, b) => (a._priority !== b._priority ? a._priority - b._priority : a._order - b._order));
  const cleanOut = out.map(({ _priority, _order, ...rest }) => rest);
  const baseList = cleanOut.length ? cleanOut : fallback;
  for (const b of baseList) seen.add(b.slug);

  for (const cm of customModels) {
    if (!seen.has(cm)) {
      seen.add(cm);
      const customMerged = Array.from(new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', ...customEfforts]));
      const highestEffort = pickHighestCodexEffort(customMerged);
      baseList.push({
        slug: cm,
        display: `${cm}（自定义）`,
        efforts: customMerged,
        highestEffort,
        defaultEffort: highestEffort,
        serviceTiers: DEFAULT_CODEX_SERVICE_TIERS.map((t) => ({ ...t })),
        custom: true,
      });
    }
  }

  return baseList;
}
