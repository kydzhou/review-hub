import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_RUNTIME_PATHS,
  resolveRuntimePaths,
  writeTextAtomic,
  ensureDir,
} from '../paths.mjs';

// =============================================================================
// 2. Public Progress Sanitization & Serialized Single-Writer LiveActivityBuffer
//    (R2-52, R2-53, R2-63, R2-66)
// =============================================================================

const LIVE_MAX_EVENTS = 40;
const LIVE_MAX_SUMMARY_CHARS = 160;
const LIVE_MAX_ACTION_CHARS = 56;
const LIVE_MAX_RECENT_ACTIONS = 6;
const LIVE_MAX_FILE_BYTES = 32 * 1024;

const ALLOWED_PUBLIC_STATUS_CODES = new Set([
  '',
  'OK',
  'PROVIDER_ERROR',
  'PROVIDER_TRANSIENT_ERROR',
  'PROVIDER_FATAL_ERROR',
  'CODEX_THREAD_WRITER_LOCKED',
  'ABORTED',
  'RATE_LIMITED',
  'CONTEXT_HIGH',
  'TIMEOUT',
  'UNVERIFIED',
  'NETWORK_ERROR',
]);

const ALLOWED_ACTION_KINDS = new Set([
  'initializing',
  'read_file',
  'edit_file',
  'write_file',
  'list_dir',
  'search_code',
  'run_readonly_cmd',
  'run_cmd',
  'subagent',
  'web_search',
  'reasoning',
  'writing_reply',
  'waiting_bg',
  'tool_generic',
]);

const SAFE_BASENAME_RE = /^[A-Za-z0-9._\-\u4e00-\u9fa5]{1,36}$/;
const SAFE_LINERANGE_RE = /^#L\d{1,6}(?:-\d{1,6})?$/;
// Non-alphanumeric separator boundaries so underscore-delimited filenames like `foo_P1_bar.mjs` or `issues_found.mjs` are ALWAYS caught (R2-16)!
const VERDICT_BEARING_TOKEN_RE =
  /(?:^|[^A-Za-z0-9])(?:p0|p1|p2|pass|issues[_-]?found|needs[_-]?user[_-]?decision|confirmed[_-]?patch|suspect|review[_-]?hub[_-]?json)(?=$|[^A-Za-z0-9])/i;

function sanitizeTargetFileForTemplate(rawFile, { blindReviewInFlight = false } = {}) {
  const f = String(rawFile || '');
  if (!SAFE_BASENAME_RE.test(f)) return '';
  if (blindReviewInFlight && VERDICT_BEARING_TOKEN_RE.test(f)) return '';
  return f;
}

function renderStructuredActionLabel(spec = {}, { blindReviewInFlight = false } = {}) {
  const kind = ALLOWED_ACTION_KINDS.has(spec.actionKind) ? spec.actionKind : 'tool_generic';
  const file = sanitizeTargetFileForTemplate(spec.targetFile, { blindReviewInFlight });
  const range = SAFE_LINERANGE_RE.test(String(spec.lineRange || '')) ? String(spec.lineRange) : '';
  const count = Math.max(1, Math.min(99, Math.floor(Number(spec.count) || 1)));
  const mult = count > 1 ? ` ×${count}` : '';
  const extra = count > 1 ? ` 等 ${count} 项` : '';
  switch (kind) {
    case 'initializing':
      return '正在理解任务并准备核查';
    case 'read_file':
      return file ? `查看 ${file}${range ? ` ${range}` : ''}${extra}` : `查看源码文件${extra}`;
    case 'edit_file':
      return file ? `修改 ${file}${extra}` : '修改工作区文件';
    case 'write_file':
      return file ? `写入 ${file}${extra}` : '写入文件';
    case 'list_dir':
      return file ? `浏览目录 ${file}` : '浏览目录结构';
    case 'search_code':
      return `检索源码引用${extra}`;
    case 'run_readonly_cmd':
      return `执行只读核查命令${mult}`;
    case 'run_cmd':
      return `执行命令核查${mult}`;
    case 'subagent':
      return `派发并行子核查${mult}`;
    case 'web_search':
      return '查阅参考资料';
    case 'reasoning':
      return '深度思考分析';
    case 'writing_reply':
      return '整理最终答复';
    case 'waiting_bg':
      return `等待 ${count} 个后台核查任务完成`;
    default:
      return `执行核查工具${mult}`;
  }
}

/**
 * Strict allowlist sanitizer for per-slot action telemetry (R2-23 Option A, user confirmed 2026-12-03):
 * Generates fixed Chinese templates strictly from allowlisted `actionKind` + verified basename/range tokens;
 * while `blindReviewInFlight === true`, rejects arbitrary raw strings & verdict-bearing filenames completely.
 */
export function sanitizeSafeActionLabel(raw, { blindReviewInFlight = false } = {}) {
  if (raw && typeof raw === 'object' && raw.actionKind) {
    return renderStructuredActionLabel(raw, { blindReviewInFlight }).slice(0, LIVE_MAX_ACTION_CHARS);
  }
  if (blindReviewInFlight) {
    return '';
  }
  const s = String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[`{}[\]"']/g, '')
    .replace(/\b(?:P0|P1|P2|pass|issues_found|needs_user_decision|confirmed_patch|suspect|review-hub-json)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.slice(0, LIVE_MAX_ACTION_CHARS);
}

function sanitizeRecentActions(rawList, { blindReviewInFlight = false } = {}) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const item of rawList.slice(-LIVE_MAX_RECENT_ACTIONS)) {
    if (item && typeof item === 'object' && item.actionKind) {
      const actionKind = ALLOWED_ACTION_KINDS.has(item.actionKind) ? item.actionKind : 'tool_generic';
      const targetFile = sanitizeTargetFileForTemplate(item.targetFile, { blindReviewInFlight });
      const lineRange = SAFE_LINERANGE_RE.test(String(item.lineRange || '')) ? String(item.lineRange) : '';
      const count = Math.max(1, Math.min(99, Math.floor(Number(item.count) || 1)));
      const label = renderStructuredActionLabel({ actionKind, targetFile, lineRange, count }, { blindReviewInFlight }).slice(
        0,
        LIVE_MAX_ACTION_CHARS,
      );
      out.push({
        actionKind,
        targetFile,
        lineRange,
        count,
        label,
        at: item.at ? String(item.at).slice(0, 32) : '',
        done: Boolean(item.done),
      });
      continue;
    }
    if (blindReviewInFlight) continue;
    const label = sanitizeSafeActionLabel(typeof item === 'string' ? item : item?.label, { blindReviewInFlight });
    if (!label) continue;
    out.push({
      actionKind: 'tool_generic',
      targetFile: '',
      lineRange: '',
      count: 1,
      label,
      at: typeof item === 'object' && item?.at ? String(item.at).slice(0, 32) : '',
      done: Boolean(typeof item === 'object' && item?.done),
    });
  }
  return out;
}

/**
 * Shared single-entry public progress projector used by ALL public write/read surfaces
 * (`LiveActivityBuffer`, `handleTurnProgress`, `engine.mjs`/`orchestrator.mjs` catch blocks, `app_get_state`).
 * While `blindReviewInFlight === true`, strips ALL reply text, reasoning, tool outputs & raw error text,
 * strictly allowlisting `phase`, `statusCode`, and structured action descriptors (Option A: human-only safe basename/range).
 */
export function projectPublicProgressEvent(ev = {}, { blindReviewInFlight = false } = {}) {
  const allowedPhases = new Set([
    'dispatching',
    'running',
    'retrying',
    'submitted_waiting_peer',
    'skipped_prior_pass',
    'failed',
    'completed',
  ]);
  const rawPhase = String(ev.phase || ev.stage || 'running');
  const phase = allowedPhases.has(rawPhase) ? rawPhase : 'running';
  const rawCode = String(ev.statusCode || '').trim().toUpperCase();
  const statusCode = ALLOWED_PUBLIC_STATUS_CODES.has(rawCode) ? rawCode : rawCode ? 'PROVIDER_ERROR' : '';
  const currentAction = ev.currentActionSpec
    ? sanitizeSafeActionLabel(ev.currentActionSpec, { blindReviewInFlight })
    : sanitizeSafeActionLabel(ev.currentAction || '', { blindReviewInFlight });
  const recentActions = sanitizeRecentActions(ev.recentActions, { blindReviewInFlight });
  const safeBase = {
    at: ev.at || new Date().toISOString(),
    atMs: Number(ev.atMs) || Date.now(),
    slotId: String(ev.slotId || ev.pid || '').slice(0, 48),
    slotLabel: String(ev.slotLabel || ev.label || ev.slotId || '').slice(0, 48),
    provider: ev.provider === 'codex' ? 'codex' : ev.provider === 'agy' ? 'agy' : '',
    phase,
    startedAtMs: Number(ev.startedAtMs) || 0,
    elapsedSec: Math.max(0, Math.round(Number(ev.elapsedSec) || 0)),
    toolCallCount: Math.max(0, Number(ev.toolCallCount) || 0),
    eventCount: Math.max(0, Number(ev.eventCount) || 0),
    statusCode,
    retryCount: Math.max(0, Number(ev.retryCount) || 0),
    currentAction,
    recentActions,
  };

  if (blindReviewInFlight) {
    const safeLabels = {
      dispatching: '正在派发独立评审任务',
      running: '独立评审进行中',
      retrying: `瞬时波动，正在重试（第 ${safeBase.retryCount || 1} 次）`,
      submitted_waiting_peer: '本轮已交卷（等待另一位评审）',
      skipped_prior_pass: '上轮已通过，本轮自动跳过',
      failed: `执行遇到异常（${safeBase.statusCode || 'PROVIDER_ERROR'}）`,
      completed: '本轮已完成',
    };
    return {
      ...safeBase,
      summary: safeLabels[phase] || '评审进行中',
    };
  }

  const rawSummary = String(ev.summary || ev.message || '').replace(/\s+/g, ' ').trim();
  return {
    ...safeBase,
    summary: rawSummary.slice(0, LIVE_MAX_SUMMARY_CHARS),
  };
}

const RAW_UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/**
 * Redacts full 36-char session/thread UUIDs from public free-text messages so
 * `open_review_hub` / `summaryOnly` NEVER leak raw private sessionId UUIDs (R2-23).
 */
export function redactRawSessionUuids(text) {
  return String(text || '').replace(RAW_UUID_RE, (m) => `[id:${m.slice(0, 8)}]`);
}

const STRICT_MACHINE_CODE_RE = /^[A-Z][A-Z0-9_]{1,47}$/;

const BLIND_SAFE_ERROR_TEMPLATES = {
  borrowed_codex_thread_guard: '原 Codex 桌面对话已按安全策略保留，请新建静默后台对话继续，未公布答卷已保护',
  codex_thread_writer_locked: '原 Codex 评审对话正被另一进程（如 Codex 桌面端打开查看）占用写入锁，已保护未公布答卷内容',
  CODEX_THREAD_WRITER_LOCKED: '原 Codex 评审对话正被另一进程（如 Codex 桌面端打开查看）占用写入锁，已保护未公布答卷内容',
  codex_readonly_surface_unverified: 'Codex 只读安全边界核验未通过，已阻断派发并保护未公布答卷内容',
  thread_exclusivity_unverified: '暂无法核实原 Codex 对话排他状态，已暂停并保护未公布答卷内容',
  hub_thread_taken_over: '检测到原 Codex 对话已被桌面端接管，已按方案 A 永久保护原对话与未公布答卷内容',
  foreign_active_turn: '检测到原 Codex 对话在桌面端出现外部插话，已按方案 A 永久保护原对话与未公布答卷内容',
  CONTAINMENT_FAILED: '本地子进程安全收容绑定失败，已在派发前中止并保护未公布答卷内容',
  SESSION_LOCK_ACTIVE: '目标会话正被另一任务占用，已阻止并发串话并保护未公布答卷内容',
};

export function sanitizePublicError(err, { blindReviewInFlight = false } = {}) {
  const rawMachineCode =
    typeof err?.code === 'string' && STRICT_MACHINE_CODE_RE.test(err.code.trim()) ? err.code.trim() : '';
  const code = String(err?.errorCode || err?.pauseKind || rawMachineCode || 'PROVIDER_ERROR');
  if (blindReviewInFlight) {
    const safeTemplate = BLIND_SAFE_ERROR_TEMPLATES[code] || BLIND_SAFE_ERROR_TEMPLATES[err?.pauseKind || ''] || '';
    return {
      code,
      publicMessage: safeTemplate || `并行评审阶段遇到异常（${code}），已保护未公布答卷内容`,
    };
  }
  const msg = redactRawSessionUuids(String(err?.message || err || '未知执行异常'))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 260);
  return { code, publicMessage: msg };
}

/**
 * Single-writer serialized per-generation LiveActivityBuffer (R2-52, R2-53, R2-63):
 *  - Writes strictly to `<stateDir>/live/<runId>--<executionId>.json`
 *  - Guarantees AT MOST 1 flush in flight at any instant (eliminates out-of-order overwrite!)
 *  - Enforces >=800ms normal flush throttle, max 40 events, max 32KB file size
 *  - 4-step ordered shutdown: close intake & bump generation -> clear timer -> await in-flight -> delete own file
 */
export class LiveActivityBuffer {
  constructor({
    runId,
    executionId,
    stepId,
    stepRunCount = 1,
    blindReviewInFlight = false,
    runtimePaths = DEFAULT_RUNTIME_PATHS,
    throttleMs = 800,
    lockCheckFn = null,
  }) {
    this.rp = resolveRuntimePaths(runtimePaths);
    this.runId = runId;
    this.executionId = executionId;
    this.stepId = stepId;
    this.stepRunCount = stepRunCount;
    this.blindReviewInFlight = Boolean(blindReviewInFlight);
    this.throttleMs = Math.max(800, Number(throttleMs) || 800);
    this.lockCheckFn = lockCheckFn;

    this.filePath = path.join(this.rp.liveDir, `${runId}--${executionId}.json`);
    this.bufferGeneration = 1;
    this.seq = 0;
    this.slots = {};
    this.events = [];
    this.closed = false;
    this.dirty = false;
    this.timer = null;
    this.lastFlushAt = 0;
    this.inFlightPromise = null;
    this.flushCount = 0;
  }

  push(rawEv) {
    if (this.closed) return;
    const projected = projectPublicProgressEvent(rawEv, {
      blindReviewInFlight: this.blindReviewInFlight,
    });
    this.seq += 1;
    const prevSlot = projected.slotId ? this.slots[projected.slotId] || null : null;
    if (projected.slotId) {
      const prev = prevSlot || {};
      this.slots[projected.slotId] = {
        ...prev,
        ...projected,
        currentAction: projected.currentAction || prev.currentAction || '',
        recentActions:
          projected.recentActions && projected.recentActions.length > 0
            ? projected.recentActions
            : prev.recentActions || [],
        startedAtMs: projected.startedAtMs || prev.startedAtMs || projected.atMs,
        seq: this.seq,
      };
    }
    // Coalesce identical consecutive heartbeats per slot so `events` only records meaningful phase/action changes
    const prevSig = prevSlot ? `${prevSlot.phase}|${prevSlot.summary}|${prevSlot.currentAction || ''}` : '';
    const nextSig = `${projected.phase}|${projected.summary}|${projected.currentAction || ''}`;
    if (!prevSlot || prevSig !== nextSig) {
      this.events.push({ seq: this.seq, ...projected });
      if (this.events.length > LIVE_MAX_EVENTS) {
        this.events = this.events.slice(-LIVE_MAX_EVENTS);
      }
    }
    this.dirty = true;
    this._scheduleFlush();
  }

  _buildSerializedSnapshot() {
    let events = this.events.slice(-LIVE_MAX_EVENTS).map((e) => ({
      ...e,
      // Events log doesn't need nested recentActions duplicates (they live on `slots[pid]`)
      recentActions: undefined,
    }));
    const cloneSlots = () => {
      const out = {};
      for (const [k, v] of Object.entries(this.slots || {})) {
        out[k] = {
          ...v,
          recentActions: Array.isArray(v?.recentActions) ? v.recentActions.slice(-LIVE_MAX_RECENT_ACTIONS) : [],
        };
      }
      return out;
    };
    let slots = cloneSlots();
    const makeSnap = () => ({
      runId: this.runId,
      executionId: this.executionId,
      stepId: this.stepId,
      stepRunCount: this.stepRunCount,
      bufferGeneration: this.bufferGeneration,
      seq: this.seq,
      blindReviewInFlight: this.blindReviewInFlight,
      updatedAt: new Date().toISOString(),
      updatedAtMs: Date.now(),
      slots,
      events,
    });

    // Enforce hard 32KB cap on the EXACT serialized pretty-printed bytes written to disk (R2-34)!
    let snap = makeSnap();
    let serialized = JSON.stringify(snap, null, 2);
    while (Buffer.byteLength(serialized, 'utf8') > LIVE_MAX_FILE_BYTES && events.length > 0) {
      events = events.length > 1 ? events.slice(Math.ceil(events.length / 2)) : [];
      snap = makeSnap();
      serialized = JSON.stringify(snap, null, 2);
    }
    // If slots alone still exceed 32KB, iteratively trim `recentActions` across slots!
    let maxActs = LIVE_MAX_RECENT_ACTIONS;
    while (Buffer.byteLength(serialized, 'utf8') > LIVE_MAX_FILE_BYTES && maxActs > 0) {
      maxActs -= 1;
      for (const k of Object.keys(slots)) {
        if (Array.isArray(slots[k].recentActions)) {
          slots[k].recentActions = slots[k].recentActions.slice(-maxActs);
        }
      }
      snap = makeSnap();
      serialized = JSON.stringify(snap, null, 2);
    }
    if (Buffer.byteLength(serialized, 'utf8') > LIVE_MAX_FILE_BYTES) {
      serialized = JSON.stringify(snap);
    }
    // Hard byte-ceiling guarantee even for high-slot-count runs (e.g. 128+ slots, R2-34):
    // 1) Compact each slot to minimal status summary; 2) If still over 32KB, drop oldest inactive slots & record `omittedSlotCount`.
    if (Buffer.byteLength(serialized, 'utf8') > LIVE_MAX_FILE_BYTES) {
      const compactSlots = {};
      for (const [k, v] of Object.entries(slots)) {
        compactSlots[k] = {
          slotId: v.slotId || k,
          slotLabel: String(v.slotLabel || k).slice(0, 24),
          provider: v.provider || '',
          phase: v.phase || 'running',
          elapsedSec: Number(v.elapsedSec) || 0,
          statusCode: v.statusCode || '',
          atMs: Number(v.atMs) || 0,
        };
      }
      slots = compactSlots;
      snap = makeSnap();
      serialized = JSON.stringify(snap);
    }
    if (Buffer.byteLength(serialized, 'utf8') > LIVE_MAX_FILE_BYTES) {
      const sortedEntries = Object.entries(slots).sort((a, b) => (Number(b[1]?.atMs) || 0) - (Number(a[1]?.atMs) || 0));
      let keepCount = sortedEntries.length;
      while (Buffer.byteLength(serialized, 'utf8') > LIVE_MAX_FILE_BYTES && keepCount > 0) {
        keepCount = keepCount > 2 ? Math.floor(keepCount / 2) : keepCount - 1;
        slots = Object.fromEntries(sortedEntries.slice(0, keepCount));
        snap = { ...makeSnap(), omittedSlotCount: sortedEntries.length - keepCount };
        serialized = JSON.stringify(snap);
      }
    }
    return { snap, serialized };
  }

  _buildSnapshot() {
    return this._buildSerializedSnapshot().snap;
  }

  _scheduleFlush() {
    if (this.closed || this.inFlightPromise || this.timer) return;
    const elapsed = Date.now() - this.lastFlushAt;
    const delay = this.lastFlushAt === 0 ? 0 : Math.max(0, this.throttleMs - elapsed);
    if (delay === 0) {
      this._triggerFlush();
    } else {
      this.timer = setTimeout(() => {
        this.timer = null;
        if (!this.closed && this.dirty) this._triggerFlush();
      }, delay);
    }
  }

  _triggerFlush() {
    if (this.closed || this.inFlightPromise || !this.dirty) return;
    this.dirty = false;
    const { serialized } = this._buildSerializedSnapshot();
    const myGen = this.bufferGeneration;
    this.inFlightPromise = (async () => {
      try {
        if (typeof this.lockCheckFn === 'function') {
          const ok = await this.lockCheckFn();
          if (!ok) return;
        }
        if (this.closed || this.bufferGeneration !== myGen) return;
        await ensureDir(this.rp.liveDir);
        await writeTextAtomic(this.filePath, serialized);
        this.lastFlushAt = Date.now();
        this.flushCount += 1;
      } catch {
        // non-fatal telemetry write error
      } finally {
        this.inFlightPromise = null;
        if (!this.closed && this.dirty) {
          this._scheduleFlush();
        }
      }
    })();
  }

  /**
   * Strict 4-step ordered shutdown:
   * 1) Stop intake & bump bufferGeneration -> 2) Cancel timer -> 3) Await in-flight flush -> 4) Delete own generation file
   */
  async shutdown({ deleteFile = true } = {}) {
    this.closed = true;
    this.bufferGeneration += 1;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlightPromise) {
      await this.inFlightPromise.catch(() => {});
    }
    if (deleteFile) {
      await fs.unlink(this.filePath).catch(() => {});
    }
  }
}
