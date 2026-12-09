import fs from 'node:fs/promises';
import path from 'node:path';
import {
  BRAIN_DIR,
  RUNTIME_STATE_PATH,
  LS_CACHE_PATH,
  readJsonSafe,
  writeJsonAtomic,
  fetchConversationsFromLS,
} from './paths.mjs';

export const DEFAULT_SETTINGS = {
  warnPct: 75,
  critPct: 90,
  showSubagents: false,
  showArchived: false,
  autoRefreshSec: 4,
  chatAlertEnabled: true,
  modelLimitOverrides: {},
};

const BUILTIN_MODEL_LIMITS = [
  { match: /^gemini-4-neon/i, limit: 512_000 },
  { match: /^gemini-4-carbon/i, limit: 1_000_000 },
  { match: /^gemini-4-hydrogen/i, limit: 1_000_000 },
  { match: /^gemini-4-argon/i, limit: 1_048_576 },
  { match: /^gemini-3/i, limit: 1_048_576 },
  { match: /^claude-opus-5/i, limit: 1_000_000 },
  { match: /^claude-sonnet-5/i, limit: 1_000_000 },
  { match: /^claude-/i, limit: 200_000 },
];

export function resolveModelLimit(modelName, overrides = {}) {
  if (modelName && typeof overrides?.[modelName] === 'number' && overrides[modelName] >= 8_000) {
    return Math.round(overrides[modelName]);
  }
  const m = String(modelName || '').trim();
  for (const rule of BUILTIN_MODEL_LIMITS) {
    if (rule.match.test(m)) return rule.limit;
  }
  return 512_000;
}

export function formatModelDisplay(modelName) {
  if (!modelName) return '未知模型';
  const raw = String(modelName).trim();
  const effortMap = { xhigh: 'XHigh', high: 'High', medium: 'Medium', low: 'Low' };
  const parts = raw.split('-');
  const last = parts[parts.length - 1]?.toLowerCase();
  let effort = '';
  let baseParts = parts;
  if (effortMap[last]) {
    effort = effortMap[last];
    baseParts = parts.slice(0, -1);
  }
  baseParts = baseParts.filter((p) => p.toLowerCase() !== 'tiered');
  const titled = baseParts.map((p) => (p.length ? p[0].toUpperCase() + p.slice(1) : p)).join(' ');
  return effort ? `${titled} (${effort})` : titled;
}

export function formatTokens(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function extractRequestTitle(content) {
  if (!content || typeof content !== 'string') return '';
  const m = content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  let text = m ? m[1] : content;
  text = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > 76 ? `${text.slice(0, 73)}...` : text;
}

// Permanent head cache (step 0 never changes) and mtime-keyed tail cache
const headCache = new Map(); // convId -> { hasEarlyUserExplicit, fallbackTitle }
const tailCache = new Map(); // convId -> { size, mtimeMs, tail }
let lastLsLiveFetchAt = 0;
let liveLsCache = null;
let lsRefreshInFlight = false;

async function readHeadInfo(convId, filePath) {
  const cached = headCache.get(convId);
  if (cached) return cached;

  let hasEarlyUserExplicit = false;
  let fallbackTitle = '';
  try {
    const handle = await fs.open(filePath, 'r');
    try {
      const buf = Buffer.alloc(16 * 1024);
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      const text = buf.subarray(0, bytesRead).toString('utf8');
      const lines = text.split(/\r?\n/).filter(Boolean).slice(0, 5);
      for (const line of lines) {
        if (!line.startsWith('{')) continue;
        try {
          const obj = JSON.parse(line);
          if (obj.source === 'USER_EXPLICIT' && obj.type === 'USER_INPUT') {
            hasEarlyUserExplicit = true;
          }
          if (!fallbackTitle && obj.type === 'USER_INPUT' && obj.content) {
            fallbackTitle = extractRequestTitle(obj.content);
          } else if (!fallbackTitle && obj.type === 'SYSTEM_MESSAGE' && obj.content) {
            fallbackTitle = extractRequestTitle(obj.content);
          }
        } catch {
          // Truncated first line larger than 16KB; check raw substring safely
          if (line.includes('"USER_EXPLICIT"') && line.includes('"USER_INPUT"')) {
            hasEarlyUserExplicit = true;
          }
          if (!fallbackTitle) {
            const m = line.match(/<USER_REQUEST>\\n([\s\S]{1,160}?)(?:\\n<\/USER_REQUEST>|$)/);
            if (m) fallbackTitle = m[1].replace(/\\n/g, ' ').trim().slice(0, 76);
          }
        }
      }
    } finally {
      await handle.close();
    }
  } catch {
    // Unreadable
  }

  const info = { hasEarlyUserExplicit, fallbackTitle };
  if (fallbackTitle || hasEarlyUserExplicit) {
    headCache.set(convId, info);
  }
  return info;
}

/**
 * Ultra-fast tail reader: reads only the last 128 KB (expanding only if the latest
 * PLANNER_RESPONSE lies further back behind huge tool output lines).
 * Handles 40 MB transcripts in ~1–2 ms.
 */
export async function readTranscriptTailFast(convId, filePath, knownStat = null) {
  const stat = knownStat || (await fs.stat(filePath));
  const cached = tailCache.get(convId);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return cached.tail;
  }

  const chunkSizes = [128 * 1024, 512 * 1024, 2 * 1024 * 1024, 8 * 1024 * 1024];
  let latestPlanner = null;
  let latestCheckpoint = null;
  let justCompacted = false;
  let lastCreatedAt = '';

  const handle = await fs.open(filePath, 'r');
  try {
    for (const chunkSize of chunkSizes) {
      const readLen = Math.min(stat.size, chunkSize);
      const offset = stat.size - readLen;
      const buf = Buffer.allocUnsafe(readLen);
      const { bytesRead } = await handle.read(buf, 0, readLen, offset);
      const text = buf.subarray(0, bytesRead).toString('utf8');
      const lines = text.split(/\r?\n/);
      // If we started mid-file, drop the first partial line
      const startIdx = offset > 0 ? 1 : 0;

      latestPlanner = null;
      latestCheckpoint = null;
      justCompacted = false;

      for (let i = lines.length - 1; i >= startIdx; i--) {
        const line = lines[i];
        if (!line || line[0] !== '{') continue;

        const isPlanner = line.includes('"type":"PLANNER_RESPONSE"');
        const isCheckpoint = !isPlanner && line.includes('"type":"CHECKPOINT"');
        if (!isPlanner && !isCheckpoint) continue;

        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }

        if (!lastCreatedAt && obj.created_at) lastCreatedAt = obj.created_at;

        if (isCheckpoint && !latestCheckpoint) {
          latestCheckpoint = {
            step: Number(obj.step_index) || 0,
            ts: obj.created_at || '',
            summaryTokens: Number(obj.output_tokens) || 0,
            cpInputTokens: Number(obj.input_tokens) || 0,
            cpCacheTokens: Number(obj.cache_read_tokens) || 0,
          };
          if (!latestPlanner) {
            justCompacted = true;
          }
        } else if (isPlanner && !latestPlanner) {
          const inTok = Number(obj.input_tokens) || 0;
          const cacheTok = Number(obj.cache_read_tokens) || 0;
          const outTok = Number(obj.output_tokens) || 0;
          latestPlanner = {
            step: Number(obj.step_index) || 0,
            ts: obj.created_at || '',
            model: obj.model || '',
            inputTokens: inTok,
            cacheReadTokens: cacheTok,
            outputTokens: outTok,
            contextTokens: inTok + cacheTok,
          };
          // Once we have the latest PLANNER_RESPONSE, we are done!
          break;
        }
      }

      if (latestPlanner || offset === 0) {
        break;
      }
    }
  } finally {
    await handle.close();
  }

  const tail = {
    conversationId: convId,
    latestModel: latestPlanner?.model || '',
    latestContextTokens: latestPlanner?.contextTokens || 0,
    latestInputTokens: latestPlanner?.inputTokens || 0,
    latestCacheReadTokens: latestPlanner?.cacheReadTokens || 0,
    latestOutputTokens: latestPlanner?.outputTokens || 0,
    latestStepIndex: latestPlanner?.step || latestCheckpoint?.step || 0,
    lastCreatedAt: latestPlanner?.ts || latestCheckpoint?.ts || lastCreatedAt || '',
    justCompacted,
    lastCheckpoint: latestCheckpoint
      ? {
          ...latestCheckpoint,
          preContext:
            latestPlanner?.contextTokens ||
            latestCheckpoint.cpInputTokens + latestCheckpoint.cpCacheTokens,
        }
      : null,
    transcriptBytes: stat.size,
    mtimeMs: stat.mtimeMs,
  };

  tailCache.set(convId, { size: stat.size, mtimeMs: stat.mtimeMs, tail });
  return tail;
}

export class ContextMeterStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.settingsPath = path.join(dataDir, 'settings.json');
  }

  async getSettings() {
    const saved = await readJsonSafe(this.settingsPath, {});
    return {
      ...DEFAULT_SETTINGS,
      ...(saved && typeof saved === 'object' ? saved : {}),
      modelLimitOverrides: {
        ...DEFAULT_SETTINGS.modelLimitOverrides,
        ...(saved?.modelLimitOverrides && typeof saved.modelLimitOverrides === 'object'
          ? saved.modelLimitOverrides
          : {}),
      },
    };
  }

  async saveSettings(patch) {
    const current = await this.getSettings();
    const next = { ...current };

    if (typeof patch.warnPct === 'number' && Number.isFinite(patch.warnPct)) {
      next.warnPct = Math.max(10, Math.min(95, Math.round(patch.warnPct)));
    }
    if (typeof patch.critPct === 'number' && Number.isFinite(patch.critPct)) {
      next.critPct = Math.max(next.warnPct + 1, Math.min(100, Math.round(patch.critPct)));
    }
    if (typeof patch.showSubagents === 'boolean') {
      next.showSubagents = patch.showSubagents;
    }
    if (typeof patch.showArchived === 'boolean') {
      next.showArchived = patch.showArchived;
    }
    if (typeof patch.chatAlertEnabled === 'boolean') {
      next.chatAlertEnabled = patch.chatAlertEnabled;
    }
    if (typeof patch.autoRefreshSec === 'number' && Number.isFinite(patch.autoRefreshSec)) {
      next.autoRefreshSec = Math.max(0, Math.min(60, Math.round(patch.autoRefreshSec)));
    }
    if (patch.modelLimitOverrides && typeof patch.modelLimitOverrides === 'object') {
      const cleaned = {};
      for (const [k, v] of Object.entries(patch.modelLimitOverrides)) {
        const num = Number(v);
        if (k && Number.isFinite(num) && num >= 8_000 && num <= 20_000_000) {
          cleaned[k] = Math.round(num);
        }
      }
      next.modelLimitOverrides = cleaned;
    }

    await writeJsonAtomic(this.settingsPath, next);
    return next;
  }

  triggerBackgroundLsRefresh() {
    const now = Date.now();
    if (
      lsRefreshInFlight ||
      now - lastLsLiveFetchAt < 15_000 ||
      !process.env.ANTIGRAVITY_LS_ADDRESS ||
      !process.env.ANTIGRAVITY_CSRF_TOKEN
    ) {
      return;
    }
    lsRefreshInFlight = true;
    lastLsLiveFetchAt = now;
    fetchConversationsFromLS(6000)
      .then((fresh) => {
        if (fresh) {
          liveLsCache = fresh;
          return writeJsonAtomic(LS_CACHE_PATH, fresh).catch(() => {});
        }
      })
      .catch(() => {})
      .finally(() => {
        lsRefreshInFlight = false;
      });
  }

  async getLsMetadata() {
    this.triggerBackgroundLsRefresh();
    const disk = await readJsonSafe(LS_CACHE_PATH, null);
    if (liveLsCache && (!disk || liveLsCache.fetchedAt >= (disk.fetchedAt || 0))) {
      return liveLsCache;
    }
    return disk || liveLsCache || { fetchedAt: 0, conversations: {} };
  }

  buildConversationMetric(id, tail, head, ls, hook, settings, lsFetchedAt = 0) {
    const now = Date.now();
    let isSubagent;
    if (ls) {
      isSubagent = Boolean(
        ls.parentConversationId || (ls.rootConversationId && ls.rootConversationId !== id),
      );
    } else if (head) {
      isSubagent = !head.hasEarlyUserExplicit;
    } else if (typeof hook?.isMain === 'boolean') {
      isSubagent = !hook.isMain;
    } else {
      isSubagent = false;
    }

    const model = tail?.latestModel || hook?.modelName || '';
    const contextLimit = resolveModelLimit(model, settings.modelLimitOverrides);
    const effectiveContextTokens = tail?.justCompacted
      ? tail.lastCheckpoint?.summaryTokens || 0
      : tail?.latestContextTokens || 0;

    const usagePct =
      contextLimit > 0
        ? Math.min(999, Number(((effectiveContextTokens / contextLimit) * 100).toFixed(1)))
        : 0;
    const remainingTokens = Math.max(0, contextLimit - effectiveContextTokens);
    const health =
      usagePct >= settings.critPct
        ? 'critical'
        : usagePct >= settings.warnPct
          ? 'warning'
          : 'healthy';

    const lastPromptTotal = (tail?.latestInputTokens || 0) + (tail?.latestCacheReadTokens || 0);
    const lastCacheHitPct =
      lastPromptTotal > 0
        ? Number((((tail?.latestCacheReadTokens || 0) / lastPromptTotal) * 100).toFixed(1))
        : 0;

    const updatedMs = Math.max(
      tail?.mtimeMs || 0,
      tail?.lastCreatedAt ? Date.parse(tail.lastCreatedAt) || 0 : 0,
      ls?.updateTime ? Date.parse(ls.updateTime) || 0 : 0,
      hook?.updatedAt || 0,
    );

    // Real-time hook state takes strict precedence over stale ls-cache snapshots
    let isRunning = false;
    if (hook && typeof hook.running === 'boolean') {
      isRunning = hook.running && now - (hook.updatedAt || 0) < 180_000;
    } else if (ls?.runState === 'RUN_STATE_RUNNING' && lsFetchedAt > 0 && now - lsFetchedAt < 20_000) {
      isRunning = true;
    }

    const title =
      ls?.customTitle ||
      ls?.summary ||
      head?.fallbackTitle ||
      (isSubagent ? `子代理 (${id.slice(0, 8)})` : `未命名对话 (${id.slice(0, 8)})`);

    return {
      id,
      shortId: id.slice(0, 8),
      title,
      isSubagent,
      archived: Boolean(ls?.archived),
      isRunning,
      model,
      modelDisplay: formatModelDisplay(model),
      contextLimit,
      isLimitOverridden: Boolean(model && settings.modelLimitOverrides?.[model]),
      latestContextTokens: effectiveContextTokens,
      latestInputTokens: tail?.latestInputTokens || 0,
      latestCacheReadTokens: tail?.latestCacheReadTokens || 0,
      latestOutputTokens: tail?.latestOutputTokens || 0,
      latestStepIndex: tail?.latestStepIndex || 0,
      lastCacheHitPct,
      usagePct,
      remainingTokens,
      health,
      justCompacted: Boolean(tail?.justCompacted),
      lastCheckpoint: tail?.lastCheckpoint || null,
      transcriptBytes: tail?.transcriptBytes || 0,
      updatedAt: updatedMs ? new Date(updatedMs).toISOString() : '',
      updatedMs,
    };
  }

  /**
   * Ultra-fast single-conversation mode for the Side Panel (`aux_pane`).
   * Reads ONLY ONE transcript tail (typically 128 KB, ~1-2 ms) instead of scanning all 77 files!
   * When `owningConversationId` is provided by Antigravity (`extra._meta['antigravity.google/conversation_id']`),
   * binds directly to that conversation instead of jumping to the latest active conversation.
   */
  async getSingleMeter({ selectedId, owningConversationId, artifactsDir } = {}) {
    const [settings, runtimeState, lsData] = await Promise.all([
      this.getSettings(),
      readJsonSafe(RUNTIME_STATE_PATH, null),
      this.getLsMetadata(),
    ]);

    const lsConvs = lsData?.conversations || {};
    const lsFetchedAt = lsData?.fetchedAt || 0;
    const hookConvs = runtimeState?.conversations || {};
    const now = Date.now();

    // Build lightweight dropdown options from ls-cache (zero transcript I/O!)
    const options = Object.values(lsConvs)
      .filter((c) => {
        const isSub = Boolean(
          c.parentConversationId || (c.rootConversationId && c.rootConversationId !== c.id),
        );
        if (!settings.showSubagents && isSub) return false;
        if (!settings.showArchived && c.archived) return false;
        return true;
      })
      .map((c) => {
        const h = hookConvs[c.id];
        const liveRunning =
          h && typeof h.running === 'boolean'
            ? h.running && now - (h.updatedAt || 0) < 180_000
            : c.runState === 'RUN_STATE_RUNNING' && lsFetchedAt > 0 && now - lsFetchedAt < 20_000;
        return {
          id: c.id,
          title: c.customTitle || c.summary || `未命名 (${c.id.slice(0, 8)})`,
          isRunning: liveRunning,
          archived: Boolean(c.archived),
          updatedMs: c.updateTime ? Date.parse(c.updateTime) || 0 : 0,
        };
      })
      .sort((a, b) => b.updatedMs - a.updatedMs);

    // Pick target conversation ID:
    // 1. Explicit user selection (`selectedId`)
    // 2. Exact owning conversation from Antigravity host metadata (`owningConversationId`)
    // 3. Fallback to most recently active main conversation
    let activeMainId = runtimeState?.lastActiveMainId || null;
    if (!activeMainId && options.length > 0) {
      activeMainId = options.find((o) => o.isRunning)?.id || options[0].id;
    }

    let targetId = selectedId || owningConversationId || activeMainId;

    // Fallback if neither metadata, runtimeState, nor ls-cache has an ID yet
    if (!targetId) {
      try {
        const entries = await fs.readdir(BRAIN_DIR, { withFileTypes: true });
        let bestId = null;
        let bestMtime = 0;
        for (const e of entries) {
          if (!e.isDirectory()) continue;
          const tp = path.join(BRAIN_DIR, e.name, '.system_generated', 'logs', 'transcript.jsonl');
          try {
            const st = await fs.stat(tp);
            if (st.mtimeMs > bestMtime) {
              const head = await readHeadInfo(e.name, tp);
              if (head.hasEarlyUserExplicit || settings.showSubagents) {
                bestMtime = st.mtimeMs;
                bestId = e.name;
              }
            }
          } catch {
            // Skip
          }
        }
        targetId = bestId;
        if (!activeMainId) activeMainId = bestId;
      } catch {
        // Empty brain dir
      }
    }

    let current = null;
    if (targetId) {
      const baseDir =
        artifactsDir && targetId === owningConversationId
          ? artifactsDir
          : path.join(BRAIN_DIR, targetId);
      const tp = path.join(baseDir, '.system_generated', 'logs', 'transcript.jsonl');
      let tail = null;
      let head = null;
      try {
        tail = await readTranscriptTailFast(targetId, tp);
        if (!lsConvs[targetId]) {
          head = await readHeadInfo(targetId, tp);
        }
      } catch {
        // Brand new conversation without transcript yet
      }
      current = this.buildConversationMetric(
        targetId,
        tail,
        head,
        lsConvs[targetId] || null,
        hookConvs[targetId] || null,
        settings,
        lsFetchedAt,
      );

      // Make sure targetId appears in dropdown options even if archived or not yet in ls-cache
      if (!options.some((o) => o.id === targetId)) {
        options.unshift({
          id: current.id,
          title: current.title,
          isRunning: current.isRunning,
          archived: current.archived,
          updatedMs: current.updatedMs,
        });
      }
    }

    return {
      generatedAt: new Date().toISOString(),
      viewMode: 'aux_pane',
      owningConversationId: owningConversationId || null,
      activeMainId,
      selectedId: current?.id || null,
      settings,
      current,
      options: options.slice(0, 40),
    };
  }

  /**
   * Full-page dashboard (`global`): scans all conversations using fast tail-only reads
   * (never reads whole 40 MB transcripts).
   */
  async getDashboardSnapshot({ includeSubagents, includeArchived } = {}) {
    const [settings, runtimeState, lsData] = await Promise.all([
      this.getSettings(),
      readJsonSafe(RUNTIME_STATE_PATH, null),
      this.getLsMetadata(),
    ]);

    const showSubagents = typeof includeSubagents === 'boolean' ? includeSubagents : settings.showSubagents;
    const showArchived = typeof includeArchived === 'boolean' ? includeArchived : settings.showArchived;

    const lsConvs = lsData?.conversations || {};
    const lsFetchedAt = lsData?.fetchedAt || 0;
    const hookConvs = runtimeState?.conversations || {};

    let brainEntries = [];
    try {
      brainEntries = await fs.readdir(BRAIN_DIR, { withFileTypes: true });
    } catch {
      brainEntries = [];
    }

    const itemsAll = [];
    const seenIds = new Set();

    await Promise.all(
      brainEntries.map(async (entry) => {
        if (!entry.isDirectory()) return;
        const convId = entry.name;
        const tp = path.join(BRAIN_DIR, convId, '.system_generated', 'logs', 'transcript.jsonl');
        let stat;
        try {
          stat = await fs.stat(tp);
        } catch {
          return;
        }
        seenIds.add(convId);

        const ls = lsConvs[convId] || null;
        // Skip reading tail of subagents altogether when showSubagents is false!
        if (!showSubagents && !ls) {
          const head = await readHeadInfo(convId, tp);
          if (!head.hasEarlyUserExplicit) {
            itemsAll.push({ id: convId, isSubagent: true, archived: false, _skipped: true });
            return;
          }
        }
        if (!showSubagents && ls && (ls.parentConversationId || (ls.rootConversationId && ls.rootConversationId !== convId))) {
          itemsAll.push({ id: convId, isSubagent: true, archived: Boolean(ls.archived), _skipped: true });
          return;
        }
        if (!showArchived && ls?.archived) {
          itemsAll.push({ id: convId, isSubagent: false, archived: true, _skipped: true });
          return;
        }

        try {
          const [tail, head] = await Promise.all([
            readTranscriptTailFast(convId, tp, stat),
            ls ? Promise.resolve(null) : readHeadInfo(convId, tp),
          ]);
          itemsAll.push(
            this.buildConversationMetric(convId, tail, head, ls, hookConvs[convId] || null, settings, lsFetchedAt),
          );
        } catch {
          // Skip unreadable
        }
      }),
    );

    // Include brand-new LS conversations without transcript yet
    for (const [id, ls] of Object.entries(lsConvs)) {
      if (seenIds.has(id)) continue;
      if (!showArchived && ls.archived) continue;
      itemsAll.push(this.buildConversationMetric(id, null, null, ls, hookConvs[id] || null, settings, lsFetchedAt));
    }

    const totalMain = itemsAll.filter((c) => !c.isSubagent).length;
    const totalSubagents = itemsAll.filter((c) => c.isSubagent).length;
    const archivedMain = itemsAll.filter((c) => !c.isSubagent && c.archived).length;

    const visible = itemsAll
      .filter((c) => !c._skipped)
      .filter((c) => (showSubagents ? true : !c.isSubagent))
      .filter((c) => (showArchived ? true : !c.archived))
      .sort((a, b) => b.updatedMs - a.updatedMs);

    return {
      generatedAt: new Date().toISOString(),
      viewMode: 'global',
      activeMainId: runtimeState?.lastActiveMainId || visible[0]?.id || null,
      settings: {
        ...settings,
        showSubagents,
        showArchived,
      },
      counts: {
        totalMain,
        totalSubagents,
        archivedMain,
        visible: visible.length,
        warning: visible.filter((c) => c.health === 'warning').length,
        critical: visible.filter((c) => c.health === 'critical').length,
        running: visible.filter((c) => c.isRunning).length,
      },
      conversations: visible,
    };
  }

  buildSingleTextSummary(data) {
    const c = data.current;
    if (!c) return '当前未找到可统计的对话日志。';
    const tag = c.health === 'critical' ? '[高危]' : c.health === 'warning' ? '[预警]' : '[正常]';
    return `${tag} ${c.title} [${c.shortId}]：${formatTokens(c.latestContextTokens)} / ${formatTokens(c.contextLimit)} (${c.usagePct}%) · 剩余 ${formatTokens(c.remainingTokens)} · 模型 ${c.modelDisplay}`;
  }

  buildDashboardTextSummary(snap) {
    const { counts, settings, conversations } = snap;
    const lines = [
      `Context Meter 总览（主对话 ${counts.totalMain}，隐藏子代理 ${settings.showSubagents ? 0 : counts.totalSubagents}，预警线 ${settings.warnPct}%/${settings.critPct}%）：`,
      `- 可见 ${counts.visible} 条 | 预警 ${counts.warning} 条 | 高危 ${counts.critical} 条 | 运行中 ${counts.running} 条`,
    ];
    for (const c of conversations.slice(0, 10)) {
      const tag = c.health === 'critical' ? '[高危]' : c.health === 'warning' ? '[预警]' : '[正常]';
      lines.push(
        `  ${tag} ${c.title} [${c.shortId}]: ${formatTokens(c.latestContextTokens)} / ${formatTokens(c.contextLimit)} (${c.usagePct}%, ${c.modelDisplay})`,
      );
    }
    return lines.join('\n');
  }
}
