import fs from 'node:fs/promises';
import { formatCodexModelDisplay } from '../../paths.mjs';
import { parseReviewHubJson, normalizeDesignIdeasList } from '../../prompts.mjs';
import { isIssueBlockingForFocus, classifyReviewIssuesForFocus } from './roles-and-sidebar.mjs';

// =============================================================================
// Structured Receipt Validation, Settlement Boundaries & Repair Eligibility
// =============================================================================

export const MAX_DESIGNER_ESCALATION_LOOPS = 5;

export function validateStructuredReceipt(stepKind, parsed, { expectedIssueIds = null, focus = 'code' } = {}) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, errors: ['缺少合法 JSON 对象'] };
  }
  const errors = [];

  if (stepKind === 'parallel_review') {
    if (!['pass', 'issues_found', 'needs_user_decision'].includes(parsed.verdict)) {
      errors.push('缺少合法 verdict（须为 pass / issues_found / needs_user_decision）');
    }
    if (!Array.isArray(parsed.issues)) {
      errors.push('缺少 issues 数组');
    } else {
      const seenIds = new Set();
      for (const iss of parsed.issues) {
        const id = String(iss?.id || '').trim();
        if (!id) errors.push('存在缺少 id 的问题条目');
        else if (seenIds.has(id)) errors.push(`单评审内问题 ID 重复：${id}`);
        else seenIds.add(id);
      }
      const hasBlocking = parsed.issues.some((i) => isIssueBlockingForFocus(i, focus));
      if (parsed.verdict === 'pass' && (hasBlocking || parsed.patch_risk === 'confirmed_patch' || parsed.needs_user_decision)) {
        errors.push('verdict=pass 与阻塞项/confirmed_patch/needs_user_decision 冲突');
      }
    }
    if (!['none', 'suspect', 'confirmed_patch'].includes(parsed.patch_risk)) {
      errors.push('缺少合法 patch_risk');
    }
    if (!String(parsed.summary || '').trim()) {
      errors.push('缺少非空 summary');
    }
    return { valid: errors.length === 0, errors };
  }

  if (stepKind === 'triage') {
    if (!Array.isArray(parsed.dispositions)) {
      errors.push('缺少 dispositions 数组');
    } else if (Array.isArray(expectedIssueIds)) {
      const expectedSet = new Set(expectedIssueIds);
      const seen = new Set();
      for (const d of parsed.dispositions) {
        const id = String(d?.issue_id || '').trim();
        const act = String(d?.action || '').toUpperCase();
        if (!id) errors.push('裁决条目缺少 issue_id');
        else if (seen.has(id)) errors.push(`裁决条目重复覆盖 issue_id：${id}`);
        else seen.add(id);
        if (!['ACCEPT_FIX', 'ACCEPT_ALT', 'REJECT', 'ESCALATE_USER'].includes(act)) {
          errors.push(`裁决条目 ${id} 的 action 非法：${act}`);
        }
        if (expectedSet.size > 0 && !expectedSet.has(id)) {
          errors.push(`裁决条目包含未知或串轮 issue_id：${id}`);
        }
      }
      for (const eid of expectedSet) {
        if (!seen.has(eid)) errors.push(`裁决遗漏上游问题：${eid}`);
      }
    }
    if (
      typeof parsed.anti_patch_self_check?.single_entry_preserved !== 'boolean' ||
      typeof parsed.anti_patch_self_check?.duplicate_branches_cleaned !== 'boolean'
    ) {
      errors.push('缺少 anti_patch_self_check 两个布尔字段');
    }
    if (
      parsed.pragmatism_self_check !== undefined &&
      (typeof parsed.pragmatism_self_check !== 'object' ||
        parsed.pragmatism_self_check === null ||
        Array.isArray(parsed.pragmatism_self_check))
    ) {
      errors.push('pragmatism_self_check 须为合法对象');
    }
    if (!String(parsed.summary || '').trim()) {
      errors.push('缺少非空 summary');
    }
    return { valid: errors.length === 0, errors };
  }

  if (stepKind === 'execute') {
    if (
      typeof parsed.anti_patch_self_check?.single_entry_preserved !== 'boolean' ||
      typeof parsed.anti_patch_self_check?.duplicate_branches_cleaned !== 'boolean'
    ) {
      errors.push('缺少 anti_patch_self_check 两个布尔字段');
    }
    if (
      parsed.pragmatism_self_check !== undefined &&
      (typeof parsed.pragmatism_self_check !== 'object' ||
        parsed.pragmatism_self_check === null ||
        Array.isArray(parsed.pragmatism_self_check))
    ) {
      errors.push('pragmatism_self_check 须为合法对象');
    }
    if (!String(parsed.summary || '').trim()) {
      errors.push('缺少非空 summary');
    }
    return { valid: errors.length === 0, errors };
  }

  if (stepKind === 'designer_escalation') {
    const res = String(parsed.resolution || '').trim();
    if (!['proceed_next', 'return_to_implementer', 'escalate_user'].includes(res)) {
      errors.push('缺少合法 resolution（须为 proceed_next / return_to_implementer / escalate_user）');
    }
    if (res === 'return_to_implementer') {
      const directives = Array.isArray(parsed.fix_directives)
        ? parsed.fix_directives.map((s) => String(s || '').trim()).filter(Boolean)
        : [];
      if (directives.length === 0) {
        errors.push('resolution=return_to_implementer 时必须提供非空 fix_directives 返修指令');
      }
    }
    if (res === 'escalate_user') {
      const qs = Array.isArray(parsed.decision_questions)
        ? parsed.decision_questions.map((s) => String(s || '').trim()).filter(Boolean)
        : [];
      if (qs.length === 0) {
        errors.push('resolution=escalate_user 时必须提供非空 decision_questions 向用户说明选项');
      }
    }
    if (!String(parsed.summary || '').trim()) {
      errors.push('缺少非空 summary');
    }
    return { valid: errors.length === 0, errors };
  }

  if (stepKind === 'precompact_sync') {
    if (!Array.isArray(parsed.invariants)) errors.push('缺少 invariants 数组');
    if (!Array.isArray(parsed.updated_docs)) errors.push('缺少 updated_docs 数组');
    if (!String(parsed.summary || '').trim()) errors.push('缺少非空 summary');
    return { valid: errors.length === 0, errors };
  }

  return { valid: true, errors: [] };
}

export async function readStructuredResult(resultFilePath, rawReply) {
  if (resultFilePath) {
    try {
      const raw = await fs.readFile(resultFilePath, 'utf8');
      const trimmed = raw.trim();
      if (trimmed) {
        try {
          const obj = JSON.parse(trimmed);
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            return { parsed: obj, parseOk: true, source: 'file' };
          }
        } catch {
          const fenced = parseReviewHubJson(trimmed);
          if (fenced.parseOk) return { ...fenced, source: 'file' };
        }
      }
    } catch {
      // Fall back to parsing reply text
    }
  }
  const inline = parseReviewHubJson(rawReply);
  return { ...inline, source: 'reply' };
}

/**
 * Single authoritative committed-settlement boundary resolver (R2-3):
 * Uses immutable business settlement times from `run.history` (`completedAt`) and
 * `attempt.committedAt` / `attempt.createdAt` — NEVER maintenance `attempt.updatedAt`!
 */
export function computeLatestCommittedBoundary(
  run,
  attempts = [],
  { stepId = '', kind = null, perParticipant = false } = {},
) {
  const committedManifestIds = new Set();
  const committedAttemptIds = new Set();
  const historyCompletedMsByManifest = new Map();
  const historyCompletedMsByAttempt = new Map();

  let latestOverall = null;
  const latestByPid = new Map();

  const record = (pidKey, committedMs, stepRunCount) => {
    const ms = Number(committedMs) || 0;
    const rc = Number(stepRunCount) || 0;
    if (perParticipant) {
      const prev = latestByPid.get(pidKey);
      if (!prev || ms > prev.committedMs || (ms === prev.committedMs && rc > prev.stepRunCount)) {
        latestByPid.set(pidKey, { committedMs: ms, stepRunCount: rc });
      }
    } else if (
      !latestOverall ||
      ms > latestOverall.committedMs ||
      (ms === latestOverall.committedMs && rc > latestOverall.stepRunCount)
    ) {
      latestOverall = { committedMs: ms, stepRunCount: rc };
    }
  };

  for (const h of run?.history || []) {
    const hMs = Date.parse(h.completedAt || '') || 0;
    if (h.sourceAttemptId) {
      committedAttemptIds.add(h.sourceAttemptId);
      if (hMs > 0) historyCompletedMsByAttempt.set(h.sourceAttemptId, hMs);
    }
    if (h.repairedFromAttemptId) {
      committedAttemptIds.add(h.repairedFromAttemptId);
      if (hMs > 0) historyCompletedMsByAttempt.set(h.repairedFromAttemptId, hMs);
    }
    if (h.stepId !== stepId) continue;
    if (kind && h.kind !== kind) continue;
    if (h.reviewInputManifestId) {
      committedManifestIds.add(h.reviewInputManifestId);
      if (hMs > 0) historyCompletedMsByManifest.set(h.reviewInputManifestId, hMs);
    }
    if (perParticipant) {
      if (h.participantId) {
        record(String(h.participantId), hMs, Number(h.iteration) || 0);
      } else if (Array.isArray(h.reviewers)) {
        for (const r of h.reviewers) {
          if (r?.participantId) record(String(r.participantId), hMs, Number(h.iteration) || 0);
        }
      }
    } else {
      record('', hMs, Number(h.iteration) || 0);
    }
  }

  for (const a of attempts || []) {
    if (a.stepId !== stepId || a.settlementState !== 'committed_to_history') continue;
    if (a.attemptId) committedAttemptIds.add(a.attemptId);
    if (a.reviewInputManifestId) committedManifestIds.add(a.reviewInputManifestId);
    const histMs =
      (a.reviewInputManifestId ? historyCompletedMsByManifest.get(a.reviewInputManifestId) : 0) ||
      (a.attemptId ? historyCompletedMsByAttempt.get(a.attemptId) : 0) ||
      0;
    const immutableCommittedMs =
      histMs || Date.parse(a.committedAt || '') || Date.parse(a.createdAt || '') || 0;
    record(String(a.participantId || ''), immutableCommittedMs, Number(a.stepRunCount) || 0);
  }

  return {
    latest: latestOverall,
    latestByPid,
    committedManifestIds,
    committedAttemptIds,
  };
}

/**
 * Single authoritative settlement-dominance predicate (R2-1):
 * Returns true ONLY when an unsettled attempt was created strictly BEFORE a newer committed
 * settlement on the same step (using immutable creation time, NOT raw `stepRunCount` alone,
 * so resetting/editing counters can NEVER falsely hide a newer unsettled writable attempt!).
 */
export function isAttemptSupersededBySettlement(attempt, latestCommitted) {
  if (!attempt || !latestCommitted) return false;
  const committedMs = Number(latestCommitted.committedMs) || 0;
  const committedRc = Number(latestCommitted.stepRunCount) || 0;
  const createdMs = Date.parse(attempt.createdAt || '') || 0;
  const updatedMs = Date.parse(attempt.updatedAt || '') || 0;
  const attOriginMs =
    createdMs > 0 && updatedMs > 0
      ? Math.min(createdMs, updatedMs)
      : createdMs || updatedMs || 0;
  const attRc = Number(attempt.stepRunCount) || 0;

  if (committedMs > 0 && attOriginMs > 0) {
    if (attOriginMs < committedMs) return true;
    if (attOriginMs > committedMs) return false;
  }
  return committedRc > 0 && attRc > 0 && attRc < committedRc;
}

/**
 * Single authoritative unsettled parallel-review manifest batch resolver:
 * Shared by `preflight.mjs` and `parallel-review-step.mjs` so preflight skip-plan checks
 * and partial-crash resume ALWAYS agree on which manifest batch (and participant slots)
 * belong to an active in-flight crashed review round.
 */
export function findActiveUnsettledReviewManifestBatch(
  run,
  step,
  allAttempts = [],
  { currentExecutionId = '' } = {},
) {
  const { latest: latestCommittedForStep, committedManifestIds } = computeLatestCommittedBoundary(
    run,
    allAttempts,
    {
      stepId: step?.id || '',
      kind: 'parallel_review',
      perParticipant: false,
    },
  );
  const activeUnsettledForStep = (Array.isArray(allAttempts) ? allAttempts : [])
    .filter((a) => {
      if (
        a.stepId !== step?.id ||
        (currentExecutionId && a.executionId === currentExecutionId) ||
        a.settlementState === 'committed_to_history' ||
        a.settlementState === 'discarded_corrupt_round'
      ) {
        return false;
      }
      if (a.reviewInputManifestId && committedManifestIds.has(a.reviewInputManifestId)) {
        return false;
      }
      if (isAttemptSupersededBySettlement(a, latestCommittedForStep)) {
        return false;
      }
      return true;
    })
    .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));

  const activeByManifest = new Map();
  for (const a of activeUnsettledForStep) {
    const mfId = a.reviewInputManifestId || '';
    if (!mfId) continue;
    if (!activeByManifest.has(mfId)) activeByManifest.set(mfId, []);
    activeByManifest.get(mfId).push(a);
  }

  let resumeManifestId = '';
  let resumeManifestBatch = [];
  for (const [mfId, batch] of activeByManifest.entries()) {
    const hasSubmittedOrUnrec = batch.some(
      (a) => a.settlementState === 'turn_completed_pending_publish' || a.settlementState === 'receipt_unrecoverable',
    );
    if (hasSubmittedOrUnrec) {
      resumeManifestId = mfId;
      resumeManifestBatch = batch;
      break;
    }
  }

  return {
    resumeManifestId,
    resumeManifestBatch,
    latestCommittedForStep,
    committedManifestIds,
  };
}

/**
 * Single authoritative step-kind integrity verifier for `completeReceiptOnly` (R2-3):
 * Prevents an old `triage` receipt from settling a step that was subsequently changed to `execute` (or vice versa)!
 */
export function verifyAttemptStepKindMatch(attempt, currentStepKind, parsedReceipt = null) {
  const curKind = String(currentStepKind || '').trim();
  if (curKind !== 'triage' && curKind !== 'execute' && curKind !== 'designer_escalation') {
    return { ok: false, reason: '当前阶段类型不支持补录结构化回执' };
  }
  const recordedKind = String(attempt?.stepKind || '').trim();
  if (recordedKind) {
    if (recordedKind !== curKind) {
      return {
        ok: false,
        reason: `原尝试执行阶段类型为「${recordedKind}」，与当前阶段类型「${curKind}」不一致，拒绝跨类型补录结案`,
      };
    }
    return { ok: true, inferredKind: recordedKind };
  }

  // Legacy attempt without recorded `stepKind`: require positive provenance from original file path or receipt shape!
  const paths = [String(attempt?.resultFilePath || ''), String(attempt?.replyFilePath || '')].join(' ').toLowerCase();
  let inferredFromPath = '';
  if (/-triage-(?:result\.json|reply\.md)\b/.test(paths)) inferredFromPath = 'triage';
  else if (/-escalation-(?:result\.json|reply\.md)\b/.test(paths)) inferredFromPath = 'designer_escalation';
  else if (/-execute-(?:result\.json|reply\.md)\b/.test(paths)) inferredFromPath = 'execute';

  if (inferredFromPath) {
    if (inferredFromPath !== curKind) {
      return {
        ok: false,
        reason: `旧尝试产物归属为「${inferredFromPath}」，与当前阶段类型「${curKind}」不一致，拒绝跨类型补录结案`,
      };
    }
    return { ok: true, inferredKind: inferredFromPath };
  }

  if (parsedReceipt && typeof parsedReceipt === 'object') {
    const looksLikeTriage = Array.isArray(parsedReceipt.dispositions);
    const looksLikeDesignerEscalation =
      !looksLikeTriage &&
      typeof parsedReceipt.resolution === 'string' &&
      ['proceed_next', 'return_to_implementer', 'escalate_user'].includes(parsedReceipt.resolution);
    const looksLikeExecute =
      !looksLikeTriage &&
      !looksLikeDesignerEscalation &&
      (Array.isArray(parsedReceipt.changed_files) ||
        Array.isArray(parsedReceipt.files_changed) ||
        typeof parsedReceipt.verification === 'string' ||
        Array.isArray(parsedReceipt.verification));
    if (curKind === 'triage' && looksLikeTriage) return { ok: true, inferredKind: 'triage' };
    if (curKind === 'designer_escalation' && looksLikeDesignerEscalation) {
      return { ok: true, inferredKind: 'designer_escalation' };
    }
    if (curKind === 'execute' && looksLikeExecute) return { ok: true, inferredKind: 'execute' };
    if (curKind === 'execute' && looksLikeTriage) {
      return {
        ok: false,
        reason: '检测到旧回执为裁决（triage）格式，拒绝用其直接把实施（execute）阶段结案',
      };
    }
  }

  return {
    ok: false,
    reason: '旧尝试缺少阶段类型记录且无法从原回执证明与当前阶段一致，拒绝盲目补录结案',
  };
}

export function isReadonlyReceiptRepairAttempt(att) {
  if (!att || typeof att !== 'object') return false;
  if (att.effectiveWritePolicy !== 'read-only') return false;
  return att.stepKind === 'receipt_repair' || String(att.executionId || '').startsWith('repair-');
}

/**
 * Single authoritative receipt-repair fidelity guard shared by BOTH automatic and manual
 * read-only receipt repair: preserves existing `needs_user_decision`, `decision_questions`,
 * and triage `dispositions` from a partially-valid original receipt, and rejects conflicts!
 */
export function reconcileRepairedReceiptWithOriginal(stepKind, originalParsed, repairedParsed) {
  if (!originalParsed || typeof originalParsed !== 'object' || Array.isArray(originalParsed)) {
    return { ok: true, receipt: repairedParsed, errors: [] };
  }
  if (!repairedParsed || typeof repairedParsed !== 'object' || Array.isArray(repairedParsed)) {
    return { ok: false, receipt: null, errors: ['补录回执必须为 JSON 对象'] };
  }

  const errors = [];
  const merged = { ...repairedParsed };
  const origQuestions = Array.isArray(originalParsed.decision_questions)
    ? originalParsed.decision_questions.map((q) => String(q || '').trim()).filter(Boolean)
    : [];
  const origNeedsDecision = originalParsed.needs_user_decision === true || origQuestions.length > 0;

  if (origNeedsDecision) {
    if (repairedParsed.needs_user_decision !== true) {
      errors.push('补录回执擅自将原回执的 needs_user_decision=true 改为了 false，已阻断覆盖');
    } else if (origQuestions.length > 0) {
      const repQuestions = Array.isArray(repairedParsed.decision_questions)
        ? repairedParsed.decision_questions.map((q) => String(q || '').trim()).filter(Boolean)
        : [];
      if (repQuestions.length === 0) {
        errors.push('补录回执遗漏了原回执已写明的待确认问题（decision_questions）');
      } else {
        const unionQuestions = [...origQuestions];
        for (const q of repQuestions) {
          if (!unionQuestions.includes(q)) unionQuestions.push(q);
        }
        merged.decision_questions = unionQuestions;
      }
    }
  }

  const origInvs = Array.isArray(originalParsed.invariants)
    ? originalParsed.invariants.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  if (origInvs.length > 0) {
    const repInvs = Array.isArray(repairedParsed.invariants)
      ? repairedParsed.invariants.map((s) => String(s || '').trim()).filter(Boolean)
      : [];
    const mergedInvs = [...origInvs];
    for (const inv of repInvs) {
      if (!mergedInvs.includes(inv)) mergedInvs.push(inv);
    }
    merged.invariants = mergedInvs;
  }

  for (const optArrayField of ['review_focus_hints', 'sample_outputs']) {
    const origArr = Array.isArray(originalParsed[optArrayField])
      ? originalParsed[optArrayField].map((s) => String(s || '').trim()).filter(Boolean)
      : [];
    if (origArr.length > 0) {
      const repArr = Array.isArray(repairedParsed[optArrayField])
        ? repairedParsed[optArrayField].map((s) => String(s || '').trim()).filter(Boolean)
        : [];
      const unionArr = [...origArr];
      for (const item of repArr) {
        if (!unionArr.includes(item)) unionArr.push(item);
      }
      merged[optArrayField] = unionArr;
    }
  }

  if (
    originalParsed.anti_patch_self_check &&
    typeof originalParsed.anti_patch_self_check === 'object' &&
    !Array.isArray(originalParsed.anti_patch_self_check)
  ) {
    const origCheck = originalParsed.anti_patch_self_check;
    const repCheck =
      repairedParsed.anti_patch_self_check &&
      typeof repairedParsed.anti_patch_self_check === 'object' &&
      !Array.isArray(repairedParsed.anti_patch_self_check)
        ? { ...repairedParsed.anti_patch_self_check }
        : null;
    if (origCheck.single_entry_preserved === false && repCheck?.single_entry_preserved !== false) {
      errors.push('补录回执擅自将原回执的 single_entry_preserved=false 改为了 true，已阻断覆盖');
    }
    if (origCheck.duplicate_branches_cleaned === false && repCheck?.duplicate_branches_cleaned !== false) {
      errors.push('补录回执擅自将原回执的 duplicate_branches_cleaned=false 改为了 true，已阻断覆盖');
    }
    if (errors.length === 0 && repCheck) {
      const origNotes = String(origCheck.notes || '').trim();
      if (origNotes && !String(repCheck.notes || '').trim()) {
        repCheck.notes = origNotes;
      }
      merged.anti_patch_self_check = repCheck;
    }
  }

  if (stepKind === 'designer_escalation') {
    const origRes = String(originalParsed.resolution || '').trim();
    const repRes = String(repairedParsed.resolution || '').trim();
    if (['escalate_user', 'return_to_implementer', 'proceed_next'].includes(origRes) && repRes && repRes !== origRes) {
      errors.push(`补录回执擅自将原设计统筹裁决 resolution 从 ${origRes} 改为了 ${repRes}，已阻断覆盖`);
    }
    const origDirectives = Array.isArray(originalParsed.fix_directives)
      ? originalParsed.fix_directives.map((s) => String(s || '').trim()).filter(Boolean)
      : [];
    if (origDirectives.length > 0) {
      const repDirectives = Array.isArray(repairedParsed.fix_directives)
        ? repairedParsed.fix_directives.map((s) => String(s || '').trim()).filter(Boolean)
        : [];
      const unionDirs = [...origDirectives];
      for (const d of repDirectives) {
        if (!unionDirs.includes(d)) unionDirs.push(d);
      }
      merged.fix_directives = unionDirs;
    }
  }

  if (stepKind === 'triage' && Array.isArray(originalParsed.dispositions)) {
    const VALID_ACTIONS = new Set(['ACCEPT_FIX', 'ACCEPT_ALT', 'REJECT', 'ESCALATE_USER']);
    const repDisps = Array.isArray(repairedParsed.dispositions)
      ? repairedParsed.dispositions.map((d) => (d && typeof d === 'object' ? { ...d } : d))
      : [];
    const repById = new Map();
    for (const rd of repDisps) {
      const id = String(rd?.issue_id || '').trim();
      if (id && !repById.has(id)) repById.set(id, rd);
    }

    for (const od of originalParsed.dispositions) {
      const id = String(od?.issue_id || '').trim();
      const origAction = String(od?.action || '').trim().toUpperCase();
      if (!id || !VALID_ACTIONS.has(origAction)) continue;
      const rd = repById.get(id);
      const repAction = String(rd?.action || '').trim().toUpperCase();
      if (!rd || repAction !== origAction) {
        errors.push(
          `补录回执擅自变更了原回执对 ${id} 的裁决（原为 ${origAction}，补录为 ${repAction || '缺失'}）`,
        );
        continue;
      }
      if (origAction === 'ESCALATE_USER' && Array.isArray(od.user_options)) {
        const origOpts = od.user_options.map((o) => String(o || '').trim()).filter(Boolean);
        const repOpts = Array.isArray(rd.user_options)
          ? rd.user_options.map((o) => String(o || '').trim()).filter(Boolean)
          : [];
        if (origOpts.length > 0 && repOpts.length === 0) {
          rd.user_options = origOpts;
        }
      }
    }
    if (errors.length === 0) {
      merged.dispositions = repDisps;
    }
  }

  if (errors.length > 0) {
    return { ok: false, receipt: null, errors };
  }
  return { ok: true, receipt: merged, errors: [] };
}

/**
 * Single authoritative receipt-repair eligibility predicate (R1-2, R2-8):
 * Shared by `buildPauseActionSpec`, `reconcilePausedRunActionSpec`, `completeReceiptOnly`,
 * and `_settleStepReceipt` so UI buttons and server repair NEVER diverge on step kind
 * or participant membership (missing metadata fails closed!).
 */
export function evaluateReceiptRepairEligibility({
  step = null,
  attempt = null,
  sourceAttemptId = '',
  sourceAttemptStepId = '',
  sourceAttemptStepKind = '',
  sourceAttemptParticipantId = '',
  hasWorkCompletedEvidence = false,
  parsedReceipt = null,
  pendingDesignerEscalation = null,
} = {}) {
  const effAttemptId = String(attempt?.attemptId || sourceAttemptId || '').trim();
  const effCompleted = attempt ? attempt.workCompletedEvidence === true : Boolean(hasWorkCompletedEvidence);
  const effStepId = String(attempt?.stepId || sourceAttemptStepId || '').trim();
  const effStepKind = String(attempt?.stepKind || sourceAttemptStepKind || '').trim();
  const effPid = String(attempt?.participantId || sourceAttemptParticipantId || '').trim();

  if (!step || (step.kind !== 'triage' && step.kind !== 'execute')) {
    return { ok: false, reason: '当前阶段不支持补录结构化回执' };
  }
  if (!effAttemptId) {
    return { ok: false, reason: '缺少原尝试编号，无法补录结构化回执' };
  }
  if (!effStepId || effStepId !== step.id) {
    return { ok: false, reason: '补录请求与当前工单阶段不匹配' };
  }
  if (!effCompleted) {
    return { ok: false, reason: '原回合缺少工作正常完成的正面证据（如曾被急停或中断），拒绝直接补录为已完成' };
  }
  const isActiveDesignerEscalation = Boolean(
    step.kind === 'execute' &&
      effStepKind === 'designer_escalation' &&
      pendingDesignerEscalation &&
      pendingDesignerEscalation.stepId === step.id &&
      effPid === (pendingDesignerEscalation.designerPid || 'designer'),
  );
  if (!isActiveDesignerEscalation && (!effPid || !(Array.isArray(step.participants) && step.participants.includes(effPid)))) {
    return {
      ok: false,
      reason: `该尝试原执行角色（${effPid || '未知'}）已不再属于当前阶段「${step.name || step.id}」，拒绝错位结案`,
    };
  }
  const expectedKind = isActiveDesignerEscalation ? 'designer_escalation' : step.kind;
  if (attempt) {
    const kindCheck = verifyAttemptStepKindMatch(attempt, expectedKind, parsedReceipt);
    if (!kindCheck.ok) return { ok: false, reason: kindCheck.reason };
  } else if (!effStepKind || effStepKind !== expectedKind) {
    return {
      ok: false,
      reason: effStepKind
        ? `原尝试执行阶段类型为「${effStepKind}」，与当前阶段类型「${expectedKind}」不一致，拒绝跨类型补录结案`
        : '缺少原尝试阶段类型记录，无法确认与当前阶段一致，已拒绝提供补录入口',
    };
  }
  return {
    ok: true,
    sourceAttemptId: effAttemptId,
    sourceAttemptStepId: effStepId,
    sourceAttemptStepKind: effStepKind || expectedKind,
    sourceAttemptParticipantId: effPid,
  };
}

export function normalizeReviewerOutcome(label, endpoint, rawReply, { tagPrefix = '', focus = 'code' } = {}) {
  const { parsed, parseOk: jsonOk } = parseReviewHubJson(rawReply);
  const receiptCheck = jsonOk
    ? validateStructuredReceipt('parallel_review', parsed, { focus })
    : { valid: false, errors: ['无法解析 JSON'] };
  const parseOk = Boolean(jsonOk && receiptCheck.valid);

  const issues = Array.isArray(parsed?.issues)
    ? parsed.issues.map((iss, idx) => ({
        id: String(iss?.id || `${tagPrefix || label}-${idx + 1}`).trim(),
        severity: ['P0', 'P1', 'P2'].includes(String(iss?.severity || '').toUpperCase())
          ? String(iss.severity).toUpperCase()
          : 'P1',
        title: String(iss?.title || '未命名问题'),
        trigger_scenario: String(iss?.trigger_scenario || '').trim(),
        file_refs: Array.isArray(iss?.file_refs) ? iss.file_refs.map(String) : [],
        evidence: String(iss?.evidence || ''),
        is_patch_smell: Boolean(iss?.is_patch_smell),
        suggestion: String(iss?.suggestion || ''),
      }))
    : [];

  const patchRisk = ['none', 'suspect', 'confirmed_patch'].includes(parsed?.patch_risk)
    ? parsed.patch_risk
    : issues.some((i) => i.is_patch_smell)
      ? 'suspect'
      : 'none';

  const { blockingIssues } = classifyReviewIssuesForFocus(issues, focus);
  let verdict = parsed?.verdict;
  if (!parseOk) {
    verdict = 'needs_user_decision';
  } else if (!['pass', 'issues_found', 'needs_user_decision'].includes(verdict)) {
    if (parsed?.needs_user_decision) verdict = 'needs_user_decision';
    else if (blockingIssues.length > 0) verdict = 'issues_found';
    else verdict = 'pass';
  }

  const verificationCoverage = Array.isArray(parsed?.verification_coverage)
    ? parsed.verification_coverage
        .map((s) => String(s || '').trim())
        .filter(Boolean)
        .slice(0, 12)
    : [];

  const designIdeas = normalizeDesignIdeasList(parsed?.design_ideas ?? parsed?.designIdeas, { maxItems: 4 });

  return {
    participantId: endpoint.id,
    tagPrefix: tagPrefix || endpoint.id,
    label,
    provider: endpoint.provider,
    sessionId: endpoint.sessionId,
    modelDisplay: formatCodexModelDisplay(endpoint),
    parseOk,
    validationErrors: receiptCheck.errors || [],
    verdict,
    patchRisk,
    patchNotes: String(parsed?.patch_notes || ''),
    needsUserDecision: Boolean(parsed?.needs_user_decision),
    decisionQuestions: Array.isArray(parsed?.decision_questions)
      ? parsed.decision_questions.map(String).filter(Boolean)
      : [],
    verificationCoverage,
    designIdeas,
    issues,
    blockingCount: blockingIssues.length,
    summary: String(parsed?.summary || ''),
    rawPreview: String(rawReply || '').slice(0, 1200),
  };
}

/**
 * Ensures mathematical uniqueness of `expectedIssueIds` across parallel reviewers (R1-3):
 * if Reviewer 1 and Reviewer 2 emit colliding raw IDs (e.g. both emit `ISSUE-1`),
 * automatically prefixes colliding entries with `${tagPrefix}:${id}`.
 */
export function deduplicateRoundIssueIds(reviewerOutcomes = []) {
  const counts = new Map();
  for (const r of reviewerOutcomes) {
    for (const iss of r.issues || []) {
      counts.set(iss.id, (counts.get(iss.id) || 0) + 1);
    }
  }
  const hasCollision = Array.from(counts.values()).some((c) => c > 1);
  if (!hasCollision) return reviewerOutcomes;

  return reviewerOutcomes.map((r, idx) => {
    const prefix = r.tagPrefix || `R${idx + 1}`;
    return {
      ...r,
      issues: (r.issues || []).map((iss) =>
        (counts.get(iss.id) || 0) > 1 ? { ...iss, originalId: iss.id, id: `${prefix}:${iss.id}` } : iss,
      ),
    };
  });
}
