import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import {
  DEFAULT_RUNTIME_PATHS,
  resolveRuntimePaths,
} from '../paths.mjs';
import { analyzeAgyTranscriptTurn } from './agy-transcript-parser.mjs';
import { isAgyTerminalState } from '../providers/process-guard.mjs';

/**
 * Shared fresh valid JSON file check used by BOTH `agy-provider.mjs` polling and
 * `locks.mjs` stop verification so ghost background-task clearance follows one rule.
 */
export async function hasFreshValidJsonFile(filePath, minMtimeMs = 0) {
  if (!filePath) return false;
  try {
    const st = await fs.stat(filePath);
    if (!st.isFile() || st.size < 2) return false;
    if (minMtimeMs && st.mtimeMs < minMtimeMs - 1000) return false;
    const raw = await fs.readFile(filePath, 'utf8');
    const obj = JSON.parse(raw);
    return Boolean(obj && typeof obj === 'object');
  } catch {
    return false;
  }
}

/**
 * Single authoritative evaluator for AgY background-task evidence shared across:
 *  - `agy-provider.mjs` (live polling loop)
 *  - `locks.mjs` (`canReleaseSessionLock` & `acquireSessionLockWithReclaim`)
 *  - `runner-turns.mjs` (via `canReleaseSessionLock`)
 *
 * Antigravity can finish short inline `run_command` tasks without ever writing a closing
 * `SYSTEM_MESSAGE` to `transcript_full.jsonl`. This helper stays strictly Fail-Closed for
 * missing/rotated/malformed/truncated transcripts and genuinely active background tasks, while
 * resolving ghost `has_pending` tasks in two bounded cases:
 *  A) Deliverable-settled ghost task: live LS is strictly terminal, transcript coverage is intact,
 *     the turn did not end in error or mid-turn, AND a fresh structured deliverable exists
 *     (`hasFreshResultFile` or `turnState.hasStructuredJson` or `workCompletedEvidence`) after
 *     the last pending task start step.
 *  B) Explicit user recovery on strictly IDLE AgY: `userConfirmedRecoveryOverride === true` AND
 *     live LS is strictly `RUN_STATE_IDLE` (NEVER `RUN_STATE_RUNNING`, `null`, or corrupt log).
 */
export function resolveEffectiveAgyBgTasksEvidence({
  lsState = null,
  turnState = null,
  hasFreshResultFile = false,
  workCompletedEvidence = false,
  userConfirmedRecoveryOverride = false,
} = {}) {
  const rawEvidence = turnState?.backgroundTasksEvidence || 'unknown';
  if (rawEvidence === 'confirmed_empty') {
    return { settled: true, evidence: 'confirmed_empty', reason: 'confirmed_empty', isGhostCleared: false };
  }
  if (rawEvidence !== 'has_pending') {
    return { settled: false, evidence: rawEvidence, reason: 'transcript_incomplete', isGhostCleared: false };
  }
  if (!isAgyTerminalState(lsState)) {
    return { settled: false, evidence: 'has_pending', reason: 'ls_not_terminal', isGhostCleared: false };
  }

  const hasDeliverable = Boolean(
    hasFreshResultFile || turnState?.hasStructuredJson || workCompletedEvidence,
  );
  const replyStep = typeof turnState?.latestReply?.stepIndex === 'number' ? turnState.latestReply.stepIndex : -1;
  const maxPendingStep =
    typeof turnState?.maxPendingTaskStepIndex === 'number' ? turnState.maxPendingTaskStepIndex : -1;
  const replyAfterPending = replyStep > maxPendingStep;
  const cleanTurnEnd = !turnState?.endedWithError && !turnState?.endedMidTurn;
  const coverageOk = turnState?.coveredFromStart !== false;

  if (
    coverageOk &&
    hasDeliverable &&
    cleanTurnEnd &&
    (replyAfterPending || (hasFreshResultFile && lsState === 'RUN_STATE_IDLE'))
  ) {
    return {
      settled: true,
      evidence: 'confirmed_empty',
      reason: 'agy_deliverable_settled_ghost_bg',
      isGhostCleared: true,
    };
  }

  if (userConfirmedRecoveryOverride && lsState === 'RUN_STATE_IDLE') {
    return {
      settled: true,
      evidence: 'confirmed_empty',
      reason: 'agy_idle_user_confirmed_ghost_bg',
      isGhostCleared: true,
    };
  }

  return { settled: false, evidence: 'has_pending', reason: 'pending_tasks_active', isGhostCleared: false };
}

async function resolveAgyTranscriptPath(convId, runtimePaths = DEFAULT_RUNTIME_PATHS) {
  const rp = resolveRuntimePaths(runtimePaths);
  const fullPath = path.join(rp.agyBrainDir, convId, '.system_generated', 'logs', 'transcript_full.jsonl');
  const compactPath = path.join(rp.agyBrainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
  try {
    await fs.access(fullPath);
    return fullPath;
  } catch {
    return compactPath;
  }
}

async function hashFirstLine(filePath) {
  let fh;
  try {
    fh = await fs.open(filePath, 'r');
    const buf = Buffer.allocUnsafe(8192);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (bytesRead <= 0) return '';
    const slice = buf.subarray(0, bytesRead);
    const nl = slice.indexOf(0x0a);
    const first = nl >= 0 ? slice.subarray(0, nl) : slice;
    return crypto.createHash('sha256').update(first).digest('hex').slice(0, 16);
  } catch {
    return '';
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

export async function getAgyTranscriptIdentity(convId, runtimePaths = DEFAULT_RUNTIME_PATHS) {
  if (!convId) return null;
  const targetPath = await resolveAgyTranscriptPath(convId, runtimePaths);
  try {
    const stat = await fs.stat(targetPath);
    const firstLineHash = await hashFirstLine(targetPath);
    let atLineBoundary = stat.size === 0;
    if (stat.size > 0) {
      const fh = await fs.open(targetPath, 'r');
      try {
        const lastBuf = Buffer.allocUnsafe(1);
        const { bytesRead } = await fh.read(lastBuf, 0, 1, stat.size - 1);
        atLineBoundary = bytesRead === 1 && lastBuf[0] === 0x0a;
      } finally {
        await fh.close().catch(() => {});
      }
    }
    return {
      transcriptPath: targetPath,
      byteOffset: stat.size,
      birthtimeMs: Math.round(stat.birthtimeMs || 0),
      ino: Number(stat.ino) || 0,
      firstLineHash,
      atLineBoundary,
    };
  } catch {
    return null;
  }
}

async function readLinesFromOffsetStreaming(filePath, startOffset, fileSize, { atLineBoundary = null } = {}) {
  const CHUNK_SIZE = 256 * 1024;
  const lines = [];
  let carry = '';
  const decoder = new StringDecoder('utf8');
  const fh = await fs.open(filePath, 'r');
  try {
    let pos = Math.max(0, startOffset);
    // Determine exact line-boundary alignment right at `pos - 1` (R2-5):
    // When the cursor sits right after `\n` (or at byte 0), the VERY FIRST appended line is complete
    // and MUST NOT be dropped if malformed — otherwise a corrupted first line would silently vanish!
    let isAtBoundary = pos === 0 ? true : typeof atLineBoundary === 'boolean' ? atLineBoundary : false;
    if (pos > 0 && atLineBoundary === null) {
      const prevByte = Buffer.allocUnsafe(1);
      const { bytesRead } = await fh.read(prevByte, 0, 1, pos - 1);
      isAtBoundary = bytesRead === 1 && prevByte[0] === 0x0a;
    }
    let droppedPartialFirst = false;
    while (pos < fileSize) {
      const toRead = Math.min(CHUNK_SIZE, fileSize - pos);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await fh.read(buf, 0, toRead, pos);
      if (bytesRead <= 0) break;
      pos += bytesRead;
      const chunkStr = carry + decoder.write(buf.subarray(0, bytesRead));
      const parts = chunkStr.split(/\r?\n/);
      carry = parts.pop() || '';
      if (startOffset > 0 && !isAtBoundary && !droppedPartialFirst) {
        droppedPartialFirst = true;
        // Mid-line cursor only (e.g. 4MB tail window): discard the leading partial fragment.
        if (parts.length > 0) parts.shift();
      }
      for (const p of parts) {
        if (p) lines.push(p);
      }
    }
    carry += decoder.end();
    if (carry.trim()) lines.push(carry);
  } finally {
    await fh.close();
  }
  return lines;
}

/**
 * Inspects an Antigravity conversation's turn completion state including verifiable
 * `backgroundTasksEvidence` (never conflating missing/truncated/rotated/malformed logs with empty!).
 */
export async function inspectAgyTurnState(convId, afterStepIndex = -1, opts = {}) {
  const {
    runtimePaths = DEFAULT_RUNTIME_PATHS,
    sinceByteOffset = null,
    expectedTranscriptIdentity = null,
    knownPendingTaskIds = [],
    fullScanForLockRelease = false,
  } = opts || {};

  const missingState = (evidence) => ({
    latestReply: null,
    latestStepIndex: afterStepIndex,
    latestActionStepIndex: afterStepIndex,
    latestError: null,
    endedWithError: false,
    endedMidTurn: false,
    pendingBackgroundTaskIds: Array.isArray(knownPendingTaskIds) ? [...knownPendingTaskIds] : [],
    maxPendingTaskStepIndex: -1,
    backgroundTasksEvidence: evidence,
    coveredFromStart: false,
    fileByteOffset: 0,
    malformedLineCount: 0,
    parsedSteps: [],
    recentActivities: [],
    hasStructuredJson: false,
  });

  if (!convId) return missingState('incomplete_log_missing');

  const targetPath = await resolveAgyTranscriptPath(convId, runtimePaths);
  let stat;
  try {
    stat = await fs.stat(targetPath);
  } catch {
    return missingState('incomplete_log_missing');
  }

  // Verify transcript continuity against pre-dispatch identity if provided (R1-10, R2-5, R2-35):
  //  - If transcript switched files (`transcript.jsonl` -> `transcript_full.jsonl`), NEVER reuse old byteOffset;
  //    re-anchor cleanly from byte 0 of the new full transcript!
  //  - On the same file, verify `firstLineHash`, `size >= sinceByteOffset`, `birthtimeMs`, and `ino`.
  const switchedFile = Boolean(
    expectedTranscriptIdentity?.transcriptPath &&
      path.resolve(expectedTranscriptIdentity.transcriptPath) !== path.resolve(targetPath),
  );
  // NEVER downgrade from `transcript_full.jsonl` to lagging compact `transcript.jsonl` as covered (R2-14)!
  const downgradedToCompact = Boolean(
    switchedFile &&
      path.basename(expectedTranscriptIdentity.transcriptPath) === 'transcript_full.jsonl' &&
      path.basename(targetPath) === 'transcript.jsonl',
  );
  if (downgradedToCompact) {
    return missingState('incomplete_log_rotated');
  }
  if (!switchedFile && expectedTranscriptIdentity?.firstLineHash) {
    const currentHash = await hashFirstLine(targetPath);
    const birthMismatch =
      expectedTranscriptIdentity.birthtimeMs > 0 &&
      stat.birthtimeMs > 0 &&
      Math.abs(Math.round(stat.birthtimeMs) - expectedTranscriptIdentity.birthtimeMs) > 2;
    const inoMismatch =
      expectedTranscriptIdentity.ino > 0 &&
      Number(stat.ino) > 0 &&
      Number(stat.ino) !== expectedTranscriptIdentity.ino;
    if (
      !currentHash ||
      currentHash !== expectedTranscriptIdentity.firstLineHash ||
      stat.size < (sinceByteOffset || 0) ||
      birthMismatch ||
      inoMismatch
    ) {
      return missingState('incomplete_log_rotated');
    }
  }

  let offset = 0;
  let coveredFromStart = false;
  let lines = [];

  try {
    if (switchedFile) {
      offset = 0;
      coveredFromStart = true;
      lines = await readLinesFromOffsetStreaming(targetPath, 0, stat.size, { atLineBoundary: true });
    } else if (fullScanForLockRelease) {
      // Full verifiable scan from pre-dispatch byte cursor (when identity verified) or byte 0
      if (
        typeof sinceByteOffset === 'number' &&
        sinceByteOffset >= 0 &&
        sinceByteOffset <= stat.size &&
        expectedTranscriptIdentity?.firstLineHash
      ) {
        offset = sinceByteOffset;
        coveredFromStart = true;
      } else {
        offset = 0;
        coveredFromStart = true;
      }
      lines = await readLinesFromOffsetStreaming(targetPath, offset, stat.size, {
        atLineBoundary: offset === 0 ? true : (expectedTranscriptIdentity?.atLineBoundary ?? null),
      });
    } else if (
      typeof sinceByteOffset === 'number' &&
      sinceByteOffset >= 0 &&
      sinceByteOffset <= stat.size
    ) {
      offset = sinceByteOffset;
      coveredFromStart = true;
      lines = await readLinesFromOffsetStreaming(targetPath, offset, stat.size, {
        atLineBoundary: offset === 0 ? true : (expectedTranscriptIdentity?.atLineBoundary ?? null),
      });
    } else {
      const MAX_TAIL = 4 * 1024 * 1024;
      const readLen = Math.min(stat.size, MAX_TAIL);
      offset = stat.size - readLen;
      coveredFromStart = offset === 0;
      lines = await readLinesFromOffsetStreaming(targetPath, offset, stat.size, {
        atLineBoundary: offset === 0 ? true : false,
      });
    }
  } catch {
    return missingState('read_error');
  }

  const res = analyzeAgyTranscriptTurn(lines, afterStepIndex, { knownPendingTaskIds });
  // When transcript switched files (`transcript.jsonl` -> `transcript_full.jsonl`), require the new file
  // to actually contain an observed step >= pre-dispatch `afterStepIndex` before trusting `confirmed_empty` (R1-1, R2-4)!
  const switchedFileLagging = Boolean(
    switchedFile && typeof afterStepIndex === 'number' && afterStepIndex >= 0 && (res.maxObservedStepIndex ?? -1) < afterStepIndex,
  );
  let backgroundTasksEvidence;
  if (res.malformedLineCount > 0) {
    backgroundTasksEvidence = 'read_error';
  } else if (res.pendingBackgroundTaskIds.length > 0) {
    backgroundTasksEvidence = 'has_pending';
  } else if (switchedFileLagging) {
    backgroundTasksEvidence = 'incomplete_log_rotated';
  } else if (!coveredFromStart) {
    backgroundTasksEvidence = 'incomplete_window_truncated';
  } else {
    backgroundTasksEvidence = 'confirmed_empty';
  }

  return {
    ...res,
    backgroundTasksEvidence,
    coveredFromStart,
    fileByteOffset: stat.size,
  };
}

/**
 * Scans newly created AgY conversations in `runtimePaths.agyBrainDir` for a unique
 * `[RH-ATTEMPT:<nonce>]` launcher marker (R2-47 crash-before-convId recovery).
 */
export async function findAgyConversationByAttemptNonce(
  attemptNonce,
  { minMtimeMs = 0, runtimePaths = DEFAULT_RUNTIME_PATHS } = {},
) {
  if (!attemptNonce) return { status: 'not_found', matches: [] };
  const rp = resolveRuntimePaths(runtimePaths);
  const needle = `[RH-ATTEMPT:${attemptNonce}]`;
  const matches = [];
  let entries = [];
  try {
    entries = await fs.readdir(rp.agyBrainDir, { withFileTypes: true });
  } catch {
    return { status: 'read_error', matches: [] };
  }

  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const candidates = [
      path.join(rp.agyBrainDir, e.name, '.system_generated', 'logs', 'transcript_full.jsonl'),
      path.join(rp.agyBrainDir, e.name, '.system_generated', 'logs', 'transcript.jsonl'),
    ];
    for (const tp of candidates) {
      try {
        const st = await fs.stat(tp);
        if (minMtimeMs && st.mtimeMs < minMtimeMs - 5000) continue;
        const fh = await fs.open(tp, 'r');
        try {
          const readLen = Math.min(st.size, 32 * 1024);
          const buf = Buffer.allocUnsafe(readLen);
          const { bytesRead } = await fh.read(buf, 0, readLen, 0);
          const head = buf.subarray(0, bytesRead).toString('utf8');
          if (head.includes(needle)) {
            matches.push({ convId: e.name, mtimeMs: st.mtimeMs });
            break;
          }
        } finally {
          await fh.close();
        }
      } catch {
        // skip unreadable candidate
      }
    }
  }

  if (matches.length === 1) return { status: 'unique', convId: matches[0].convId, matches };
  if (matches.length > 1) return { status: 'ambiguous', convId: null, matches };
  return { status: 'not_found', convId: null, matches: [] };
}

/**
 * Exact pointer-based AgY reply recovery for partial-crash parallel review resume (R2-20).
 */
export async function readAgyReplyAtStep(convId, targetStepIndex, runtimePaths = DEFAULT_RUNTIME_PATHS) {
  if (!convId || typeof targetStepIndex !== 'number' || targetStepIndex < 0) return null;
  const state = await inspectAgyTurnState(convId, Math.max(-1, targetStepIndex - 1), {
    runtimePaths,
    fullScanForLockRelease: true,
  });
  for (const s of state.parsedSteps || []) {
    if (Number(s?.step_index) === targetStepIndex && s?.type === 'PLANNER_RESPONSE') {
      const content = typeof s.content === 'string' ? s.content : '';
      if (content.trim()) return { stepIndex: targetStepIndex, content };
    }
  }
  return null;
}
