import { formatCodexModelDisplay } from '../../paths.mjs';
import { parseReviewHubJson } from '../../prompts.mjs';
import {
  resolveEffectiveTriageMode,
  resolveEffectiveDelegateTargetStepId,
} from '../schema-and-policy.mjs';
import {
  resolveDesignerEscalationTarget,
  classifyReviewIssuesForFocus,
} from './roles-and-sidebar.mjs';
import {
  MAX_DESIGNER_ESCALATION_LOOPS,
  validateStructuredReceipt,
} from './receipts-validation.mjs';

// =============================================================================
// Pure Step Evaluators (Parallel Review / Triage / Execute / Designer Escalation)
// =============================================================================

const REVIEW_REJECT_RESET_PAUSE_KINDS = new Set([
  'review_max_loops',
  'review_deadlock', // legacy paused runs saved on disk
  'pre_review_check_failed',
  'custom_loop_max_reached',
  'review_no_next_step',
  'escalation_needs_revision',
  'rejection_confirm',
  'execute_needs_user_decision',
  'designer_escalation_needs_user',
  'generic',
  '',
]);

/**
 * Single authoritative rule for resetting `step.consecutiveRejectCount` on resume:
 * ONLY human adjudication / loop-ceiling confirmation (or an explicit user decision note) resets
 * consecutive review rejections; technical pauses (`paused_context_high`, `paused_step`,
 * `paused_interrupted`, `error`, receipt/drift/lock guards) preserve the true rejection streak.
 */
export function shouldResetReviewRejectCountOnResume(run, { hasUserDecisionNote = false } = {}) {
  if (hasUserDecisionNote) return true;
  if (!run) return false;
  if (run.status === 'paused_gate') return true;
  if (run.status === 'paused_for_user') {
    return REVIEW_REJECT_RESET_PAUSE_KINDS.has(String(run.pauseKind || '').trim());
  }
  return false;
}

/**
 * Single authoritative central back-edge loop-limit evaluator:
 * - `parallel_review` targets are governed strictly by true committed `consecutiveRejectCount`
 * - non-review custom back-edge targets continue using `autoLoopCount`
 */
export function evaluateBackEdgeLoopLimit(targetStep, { sourceStep = null, allSteps = null } = {}) {
  if (!targetStep) {
    return { exceeded: false, count: 0, cap: 5, pauseReason: '', pauseDetails: '' };
  }
  const cap = Math.max(1, Number(targetStep.maxLoops) || 5);
  if (targetStep.kind === 'parallel_review') {
    const count = Math.max(0, Number(targetStep.consecutiveRejectCount) || 0);
    return {
      exceeded: count >= cap,
      count,
      cap,
      pauseReason: `回环目标评审「${targetStep.name}」已连续打回 ${count}/${cap} 次达上限，暂停请你确认`,
      pauseDetails: '点击继续将重置连续打回计数并再跑新一轮。',
    };
  }
  // When a `triage` step delegates back to an earlier `execute` step inside a review-fix cycle
  // that ALREADY contains a `parallel_review` step, let that `parallel_review`'s `consecutiveRejectCount`
  // be the single authoritative loop cap (avoid spurious 1/1 pauses on the execute step!).
  if (targetStep.kind === 'execute' && sourceStep?.kind === 'triage' && Array.isArray(allSteps)) {
    const tIdx = allSteps.findIndex((s) => s?.id === targetStep.id);
    const sIdx = allSteps.findIndex((s) => s?.id === sourceStep.id);
    if (tIdx >= 0 && sIdx > tIdx) {
      const hasReviewInCycle = allSteps.slice(tIdx, sIdx + 1).some((s) => s?.kind === 'parallel_review');
      if (hasReviewInCycle) {
        return { exceeded: false, count: 0, cap, pauseReason: '', pauseDetails: '' };
      }
    }
  }
  const count = Math.max(0, Number(targetStep.autoLoopCount) || 0);
  return {
    exceeded: count >= cap,
    count,
    cap,
    pauseReason: `回环目标阶段「${targetStep.name}」已连续运行 ${count}/${cap} 轮达上限，暂停请你确认`,
    pauseDetails: '点击继续将重置自动循环计数并再跑新一轮。',
  };
}

/**
 * Single authoritative clean-pass predicate for a single reviewer outcome.
 * Shared by `evaluateParallelReviewStep`, `resolveParallelReviewSkipPlan`, and `_runHandoffStep`.
 *
 * Focus-aware Route B rule for `design`:
 * - ONLY `P0` fatal flaws, `confirmed_patch`, or unspecified empty-issue `issues_found` block design!
 * - `P1` reminders, `P2` notes, and `design_ideas` pass straight to Designer D without re-review loops.
 * - When `allowDesignNeedsUserPass` is true (`evaluateParallelReviewStep`), design-stage `needs_user_decision`
 *   also routes directly to Designer D (`step_design_finalize`) to present options to the user without looping.
 */
export function isCleanReviewerPass(r, { focus = '', allowDesignNeedsUserPass = false } = {}) {
  if (!r || r.parseOk === false || r.patchRisk === 'confirmed_patch') return false;
  const effFocus = String(focus || '').trim().toLowerCase();
  if (effFocus === 'design') {
    const issues = Array.isArray(r.issues) ? r.issues : [];
    const { blockingCount: p0Count } = classifyReviewIssuesForFocus(issues, 'design');
    const hasUnspecifiedBlock = r.verdict === 'issues_found' && issues.length === 0;
    const legacyBlockingWithoutIssues = issues.length === 0 && (Number(r.blockingCount) || 0) > 0;
    if (p0Count > 0 || hasUnspecifiedBlock || legacyBlockingWithoutIssues) return false;
    return allowDesignNeedsUserPass || !r.needsUserDecision;
  }
  return Boolean(
    r.verdict === 'pass' &&
      (Number(r.blockingCount) || 0) === 0 &&
      !r.needsUserDecision,
  );
}

const FORCE_FULL_REVIEW_PAUSE_KINDS = new Set([
  'review_max_loops',
  'review_deadlock',
  'review_input_changed',
  'review_no_next_step',
  'blind_review_contaminated',
  'custom_loop_max_reached',
]);

/**
 * Single authoritative rule deciding whether entering/resuming `targetStep` from the run's
 * pre-resume state must force a full review (running ALL reviewers instead of skipping prior passes).
 */
export function shouldForceFullReviewOnEntry(
  run,
  targetStep,
  {
    prevStatus = '',
    prevPauseKind = '',
    prevStepIdx = null,
    targetStepIdx = null,
    hasUserDecisionNote = false,
    discardCorruptReviewRound = false,
    explicitStepTarget = false,
  } = {},
) {
  if (!targetStep || targetStep.kind !== 'parallel_review') return false;
  if (discardCorruptReviewRound || Boolean(run?.rotateReviewersNextTurn)) return true;
  if (hasUserDecisionNote) return true;
  const effStatus = String(prevStatus || run?.status || '').trim();
  const effPauseKind = String(prevPauseKind || run?.pauseKind || '').trim();
  if (effStatus === 'completed') return true;
  if (FORCE_FULL_REVIEW_PAUSE_KINDS.has(effPauseKind)) return true;
  if (
    explicitStepTarget &&
    typeof prevStepIdx === 'number' &&
    typeof targetStepIdx === 'number' &&
    prevStepIdx !== targetStepIdx
  ) {
    return true;
  }
  return false;
}

/**
 * Single authoritative skip-plan resolver for same-step `parallel_review` re-reviews.
 * Enabled by default: when re-entering the exact same `parallel_review` step after a partial-pass
 * round, skips reviewers who already achieved a clean `pass` (`patchRisk === 'none'`) and carries
 * over their verdict at 0 token cost, dispatching only non-passing reviewer(s).
 *
 * Resets automatically to a full review whenever:
 *  - `forceFullReview` is true (e.g. `rotateReviewersNextTurn`, explicit full re-run, user note, or step jump)
 *  - Only 1 reviewer is configured
 *  - The most recent committed `parallel_review` in `run.history` belongs to a different `step.id`
 *  - Every current participant already passed in that prior round (e.g. re-run after gate rejection)
 *  - A previously passed reviewer's provider/model/effort/tier/session changed, was rotated, or already has
 *    an in-flight attempt in an active crashed manifest batch (`excludedSkipPids`)
 */
export function resolveParallelReviewSkipPlan(
  run,
  step,
  { forceFullReview = false, rotatedPids = null, excludedSkipPids = null } = {},
) {
  const allPids = Array.isArray(step?.participants) ? [...step.participants] : [];
  const fullPlan = (reason = 'full_review') => ({
    activeParticipantIds: allPids,
    carriedReviewers: [],
    skippedPids: [],
    priorIteration: null,
    reason,
  });

  if (!step || step.kind !== 'parallel_review') return fullPlan('not_parallel_review');
  if (allPids.length < 2) return fullPlan('single_reviewer');
  if (forceFullReview) return fullPlan('forced_full_review');

  const history = Array.isArray(run?.history) ? run.history : [];
  let lastRevHist = null;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i]?.kind === 'parallel_review') {
      lastRevHist = history[i];
      break;
    }
  }
  if (!lastRevHist) return fullPlan('no_prior_review');
  if (lastRevHist.stepId !== step.id) return fullPlan('different_review_step');

  const prevRevs = Array.isArray(lastRevHist.reviewers) ? lastRevHist.reviewers : [];
  if (prevRevs.length === 0) return fullPlan('empty_prior_reviewers');

  const prevByPid = new Map();
  for (const r of prevRevs) {
    if (r?.participantId && !prevByPid.has(r.participantId)) {
      prevByPid.set(r.participantId, r);
    }
  }

  // Never skip when all current reviewers already passed in the prior round (e.g. gate rejection return)
  const stepFocus = step?.focus || 'code';
  if (allPids.every((pid) => isCleanReviewerPass(prevByPid.get(pid), { focus: stepFocus }))) {
    return fullPlan('prior_round_all_passed');
  }

  // If the user injected a NEW human decision/direction strictly AFTER `lastRevHist` settled
  // (e.g. during triage escalation or a human gate), reset to full review so all reviewers verify it!
  const lastRevCompletedMs = Date.parse(lastRevHist.completedAt || '') || 0;
  if (lastRevCompletedMs > 0) {
    const hasNewUserDecision = (run?.userDecisions || []).some(
      (d) => d && String(d.note || '').trim() && (Date.parse(d.at || '') || 0) > lastRevCompletedMs,
    );
    if (hasNewUserDecision) {
      return fullPlan('new_user_decision_after_prior_review');
    }
  }

  const spawned = Array.isArray(run?.spawnedSessions) ? run.spawnedSessions : [];
  const isEphemeralSpawned = (sid) =>
    Boolean(sid && spawned.some((s) => s?.sessionId === sid && s?.ephemeral === true));

  const activeParticipantIds = [];
  const carriedReviewers = [];
  const skippedPids = [];

  allPids.forEach((pid, idx) => {
    const prevRev = prevByPid.get(pid);
    const ep = run?.participants?.[pid] || null;
    const isSkippablePass =
      Boolean(prevRev) &&
      isCleanReviewerPass(prevRev, { focus: stepFocus }) &&
      (!prevRev.patchRisk || prevRev.patchRisk === 'none');

    let configChanged = !ep;
    if (!configChanged && prevRev) {
      const directChatMs = Date.parse(ep.lastDirectChatAt || '') || 0;
      if (rotatedPids && rotatedPids.has(pid)) configChanged = true;
      else if (excludedSkipPids && excludedSkipPids.has(pid)) configChanged = true;
      else if (lastRevCompletedMs > 0 && directChatMs > lastRevCompletedMs) configChanged = true;
      else if (prevRev.provider && ep.provider && prevRev.provider !== ep.provider) configChanged = true;
      else {
        const curModelDisplay = formatCodexModelDisplay(ep);
        if (prevRev.modelDisplay && curModelDisplay && prevRev.modelDisplay !== curModelDisplay) {
          configChanged = true;
        } else if (prevRev.sessionId) {
          if (!ep.sessionId) {
            configChanged = true;
          } else if (ep.sessionId !== prevRev.sessionId && !isEphemeralSpawned(prevRev.sessionId)) {
            configChanged = true;
          }
        }
      }
    }

    if (isSkippablePass && !configChanged) {
      const origIter = Number(prevRev.carriedFromIteration) || Number(lastRevHist.iteration) || 1;
      const origSummary = String(
        prevRev.carriedOriginalSummary ?? (prevRev.carriedPass ? '' : prevRev.summary || ''),
      ).trim();
      const carriedSummary =
        prevRev.carriedPass && prevRev.summary
          ? prevRev.summary
          : `沿用第 ${origIter} 轮通过（已跳过重复送审）${origSummary ? `：${origSummary}` : ''}`;
      skippedPids.push(pid);
      carriedReviewers.push({
        participantId: pid,
        tagPrefix: `R${idx + 1}`,
        label: ep.label || prevRev.label || pid,
        provider: ep.provider || prevRev.provider || 'agy',
        sessionId: prevRev.sessionId || ep.sessionId || null,
        modelDisplay: formatCodexModelDisplay(ep) || prevRev.modelDisplay || '',
        parseOk: true,
        validationErrors: [],
        verdict: 'pass',
        patchRisk: 'none',
        patchNotes: '',
        needsUserDecision: false,
        decisionQuestions: [],
        verificationCoverage: Array.isArray(prevRev.verificationCoverage) ? [...prevRev.verificationCoverage] : [],
        designIdeas: [],
        issues: [],
        blockingCount: 0,
        summary: carriedSummary,
        rawPreview: '',
        carriedPass: true,
        carriedFromIteration: origIter,
        carriedOriginalSummary: origSummary,
      });
    } else {
      activeParticipantIds.push(pid);
    }
  });

  if (activeParticipantIds.length === 0) {
    return fullPlan('safety_no_active_reviewers');
  }

  return {
    activeParticipantIds,
    carriedReviewers,
    skippedPids,
    priorIteration: Number(lastRevHist.iteration) || 1,
    reason: skippedPids.length > 0 ? 'skip_prior_pass' : 'no_skippable_pass',
  };
}

export function evaluateParallelReviewStep({
  step,
  iteration,
  autoLoopCount = null,
  priorRejectCount = null,
  reviewers,
  priorTriage = null,
  hasNextStep = true,
}) {
  void priorTriage;
  const confirmedPatchRevs = reviewers.filter((r) => r.patchRisk === 'confirmed_patch');
  const maxLoops = Math.max(1, Number(step.maxLoops) || 5);
  const nextRejectCount =
    typeof priorRejectCount === 'number' && Number.isFinite(priorRejectCount) && priorRejectCount >= 0
      ? Math.floor(priorRejectCount) + 1
      : typeof autoLoopCount === 'number' && autoLoopCount > 0
        ? Math.floor(autoLoopCount)
        : Math.max(1, Number(iteration) || 1);

  const unparsed = reviewers.filter((r) => !r.parseOk);
  if (unparsed.length > 0) {
    return {
      action: 'pause_for_user',
      pauseKind: 'invalid_receipt_readonly',
      pauseReason: `${unparsed.map((r) => r.label).join('、')} 未输出合法结构化评审回执，请人工核阅或重跑本轮`,
      details: unparsed
        .map((r) => `【${r.label}】${(r.validationErrors || []).join('；') || '回执格式无效'}`)
        .join('\n'),
    };
  }

  const stepFocus = String(step?.focus || 'code').trim().toLowerCase();
  const isDesignStep = stepFocus === 'design';
  const totalBlocking = reviewers.reduce((sum, r) => {
    const issues = Array.isArray(r.issues) ? r.issues : [];
    if (issues.length > 0) return sum + classifyReviewIssuesForFocus(issues, stepFocus).blockingCount;
    return sum + (Number(r.blockingCount) || 0);
  }, 0);
  const totalAdvisoryP1 = isDesignStep
    ? reviewers.reduce((sum, r) => sum + classifyReviewIssuesForFocus(r.issues || [], 'design').advisoryP1Count, 0)
    : 0;
  const anyNeedsUser = reviewers.some((r) => r.needsUserDecision || r.verdict === 'needs_user_decision');
  const allPass =
    reviewers.length > 0 &&
    confirmedPatchRevs.length === 0 &&
    reviewers.every((r) =>
      isCleanReviewerPass(r, { focus: stepFocus, allowDesignNeedsUserPass: isDesignStep }),
    );

  if (allPass) {
    const designAdvisoryNote =
      isDesignStep && (totalAdvisoryP1 > 0 || anyNeedsUser)
        ? `（无 P0 阻塞与补丁架构${totalAdvisoryP1 > 0 ? `，附 ${totalAdvisoryP1} 条 P1 重点提醒` : ''}${anyNeedsUser ? '，含待用户拍板分歧' : ''}，直通设计方定稿吸收）`
        : '';
    if (step.onPass === 'complete') {
      return {
        action: 'complete',
        passed: true,
        isReviewRejection: false,
        consecutiveRejectCount: 0,
        pauseReason: `阶段「${step.name}」全部通过（0 阻塞项、无补丁味告警）${designAdvisoryNote}`,
        details: '工作流已顺利通过所有评审节点。',
      };
    }
    if (step.onPass && step.onPass.startsWith('goto:')) {
      return {
        action: 'goto',
        targetStepId: step.onPass.slice(5),
        passed: true,
        isReviewRejection: false,
        consecutiveRejectCount: 0,
        details: `阶段「${step.name}」通过${designAdvisoryNote}，按流转规则跳转下一步。`,
      };
    }
    return {
      action: 'next',
      passed: true,
      isReviewRejection: false,
      consecutiveRejectCount: 0,
      details: `阶段「${step.name}」通过${designAdvisoryNote}，进入下一阶段。`,
    };
  }

  if (!hasNextStep) {
    return {
      action: 'pause_for_user',
      pauseKind: 'review_no_next_step',
      isReviewRejection: true,
      consecutiveRejectCount: nextRejectCount,
      pauseReason: `阶段「${step.name}」检出未通过项但后续没有修复阶段，请审阅处理`,
      details: confirmedPatchRevs.length
        ? confirmedPatchRevs.map((r) => (r.patchNotes ? `【${r.label}】${r.patchNotes}` : '')).filter(Boolean).join('\n')
        : `剩余 ${totalBlocking} 项阻塞问题。`,
    };
  }

  if (nextRejectCount >= maxLoops) {
    const patchNote = confirmedPatchRevs.length
      ? `（含 ${confirmedPatchRevs.map((r) => r.label).join('、')} 标出补丁味风险）`
      : '';
    return {
      action: 'pause_for_user',
      pauseKind: 'review_max_loops',
      isReviewRejection: true,
      consecutiveRejectCount: nextRejectCount,
      pauseReason: `阶段「${step.name}」已连续打回 ${nextRejectCount}/${maxLoops} 次仍未通过${patchNote}，暂停请你确认`,
      details: '若确认方向没问题，点击主按钮可将你的补充指示交给下一阶段继续推进（同时重置连续打回计数）。',
    };
  }

  if (confirmedPatchRevs.length > 0) {
    return {
      action: 'next',
      passed: false,
      isReviewRejection: true,
      consecutiveRejectCount: nextRejectCount,
      hasConfirmedPatch: true,
      details: `第 ${iteration} 轮检测到补丁式修复风险（${confirmedPatchRevs.map((r) => r.label).join('、')}），已附带高危反补丁告警直接打回要求按单一入口根治。`,
    };
  }

  return {
    action: 'next',
    passed: false,
    isReviewRejection: true,
    consecutiveRejectCount: nextRejectCount,
    details: `发现 ${totalBlocking} 项 P0/P1 阻塞问题，转交下一阶段独立裁决与修复。`,
  };
}

export function evaluateTriageStep({
  step,
  nextStep = null,
  allSteps = [],
  rawReply,
  preParsed = null,
  expectedIssueIds = null,
  effectiveWritePolicy = null,
}) {
  const { parsed, parseOk: jsonOk } = preParsed ? preParsed : parseReviewHubJson(rawReply);
  const receiptCheck = jsonOk ? validateStructuredReceipt('triage', parsed, { expectedIssueIds }) : { valid: false, errors: ['未提取到合法裁决 JSON'] };

  if (!jsonOk || !parsed || !receiptCheck.valid) {
    const isWritable = (effectiveWritePolicy || step.writePolicy) === 'workspace-write';
    return {
      action: 'pause_for_user',
      pauseKind: isWritable ? 'invalid_receipt_writable' : 'invalid_receipt_readonly',
      pauseReason: `阶段「${step.name}」未输出完整合法的结构化裁决回执（${receiptCheck.errors.slice(0, 2).join('；')}）`,
      details: isWritable
        ? '该可写阶段已完成回复但回执校验未通过；优先使用「仅补齐结构化回执（强制只读，不重复改文件）」，避免重复修改工作区文件。'
        : '请核阅回复内容或重跑本阶段。',
      parsed: null,
      extractedInvariants: [],
      escalations: [],
      decisionQuestions: [],
    };
  }

  const dispositions = Array.isArray(parsed.dispositions) ? parsed.dispositions : [];
  const escalations = dispositions.filter((d) => String(d?.action || '').toUpperCase() === 'ESCALATE_USER');
  const rejections = dispositions.filter((d) => String(d?.action || '').toUpperCase() === 'REJECT');
  const acceptedFixes = dispositions.filter((d) =>
    ['ACCEPT_FIX', 'ACCEPT_ALT'].includes(String(d?.action || '').toUpperCase()),
  );
  const fixDirectives = Array.isArray(parsed.fix_directives)
    ? parsed.fix_directives.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  const hasDelegatedWork = acceptedFixes.length > 0 || fixDirectives.length > 0;
  const extractedInvariants = Array.isArray(parsed.invariants)
    ? parsed.invariants.map((s) => String(s || '').trim()).filter(Boolean)
    : [];

  const triageMode = resolveEffectiveTriageMode(step, nextStep);
  const delegateTargetId = resolveEffectiveDelegateTargetStepId(step, nextStep);
  const delegateTargetStep =
    (delegateTargetId && (allSteps.find((s) => s.id === delegateTargetId) || (nextStep?.id === delegateTargetId ? nextStep : null))) ||
    null;

  // Smart bypass target strictly driven by explicit `triageMode === 'delegate_to_execute'` + `delegateTargetStepId`!
  let continueTargetStepId = null;
  if (triageMode === 'delegate_to_execute' && dispositions.length > 0 && !hasDelegatedWork) {
    if (delegateTargetStep?.loopTargetStepId) {
      continueTargetStepId = delegateTargetStep.loopTargetStepId;
    } else if (step.loopTargetStepId) {
      continueTargetStepId = step.loopTargetStepId;
    }
  } else if (triageMode === 'delegate_to_execute' && delegateTargetStep?.id && hasDelegatedWork) {
    continueTargetStepId = delegateTargetStep.id;
  } else if (step.loopTargetStepId) {
    continueTargetStepId = step.loopTargetStepId;
  } else if (nextStep?.id) {
    continueTargetStepId = nextStep.id;
  }

  // Only explicit user escalations (`ESCALATE_USER` / `needs_user_decision`) pause for the user.
  // Routine `REJECT` flows automatically into downstream fixes/re-review (persistent loops are caught by the consecutive rejection ceiling).
  const hasEsc = Boolean(parsed.needs_user_decision) || escalations.length > 0;
  if (hasEsc) {
    const dedup = new Set();
    const qList = [];
    const pushQ = (q) => {
      const clean = String(q || '').trim();
      if (clean && !dedup.has(clean)) {
        dedup.add(clean);
        qList.push(clean);
      }
    };
    for (const q of Array.isArray(parsed.decision_questions) ? parsed.decision_questions : []) pushQ(q);
    for (const e of escalations) pushQ(`【待你拍板 ${e.issue_id}】${e.reason || '需用户取舍'}`);

    return {
      action: 'pause_for_user',
      pauseKind: 'escalation_needs_revision',
      pauseReason: `裁决方提出 ${Math.max(1, qList.length)} 项需你拍板的问题（决定将交回本阶段修订落地）`,
      continueTargetStepId: step.id,
      parsed,
      extractedInvariants,
      escalations,
      rejections,
      decisionQuestions: qList,
    };
  }

  if (parsed.anti_patch_self_check?.single_entry_preserved === false) {
    return {
      action: 'pause_for_user',
      pauseKind: 'anti_patch_self_check_failed',
      pauseReason: '自检提示未能保持单一入口（single_entry_preserved=false），暂停请你确认架构方案',
      continueTargetStepId: continueTargetStepId || '',
      parsed,
      extractedInvariants,
      escalations,
      decisionQuestions: [parsed.anti_patch_self_check?.notes || '请确认是否需要重构唯一入口'],
    };
  }

  // Smart bypass ONLY for `delegate_to_execute` with 0 accepted fixes and 0 fix directives — skips specifically `delegateTargetStepId`
  if (triageMode === 'delegate_to_execute' && dispositions.length > 0 && !hasDelegatedWork) {
    if (delegateTargetStep?.loopTargetStepId) {
      return {
        action: 'goto',
        targetStepId: delegateTargetStep.loopTargetStepId,
        skippedStepId: delegateTargetStep.id,
        skippedNextExecute: true,
        parsed,
        extractedInvariants,
        escalations,
        rejections,
        decisionQuestions: [],
        details: `裁决方未采纳任何需改码问题（0 项需改码），自动跳过「${delegateTargetStep.name}」进入复议。`,
      };
    }
    if (step.loopTargetStepId) {
      return {
        action: 'goto',
        targetStepId: step.loopTargetStepId,
        parsed,
        extractedInvariants,
        escalations,
        rejections,
        decisionQuestions: [],
      };
    }
    return {
      action: 'pause_for_user',
      pauseKind: 'rejection_confirm',
      pauseReason: '委托裁决驳回了全部问题且未配置复审回环，请人工确认是否直接收口',
      continueTargetStepId: continueTargetStepId || '',
      parsed,
      extractedInvariants,
      escalations,
      rejections,
      decisionQuestions: rejections.map((r) => `【拟驳回 ${r.issue_id}】${r.reason || '裁决方认为该评审意见不成立'}`),
    };
  }

  // Unified explicit delegate routing (R2-29): when `triageMode === 'delegate_to_execute'` has accepted fixes
  // OR explicit `fix_directives` (e.g. after gate rejection with 0 review issues), route directly via `goto`!
  if (triageMode === 'delegate_to_execute' && delegateTargetStep && hasDelegatedWork) {
    return {
      action: 'goto',
      targetStepId: delegateTargetStep.id,
      parsed,
      extractedInvariants,
      escalations,
      decisionQuestions: [],
    };
  }

  if (step.loopTargetStepId) {
    return {
      action: 'goto',
      targetStepId: step.loopTargetStepId,
      parsed,
      extractedInvariants,
      escalations,
      decisionQuestions: [],
    };
  }

  return {
    action: 'next',
    parsed,
    extractedInvariants,
    escalations,
    decisionQuestions: [],
  };
}

export function evaluateExecuteStep({
  step,
  run = null,
  pid = '',
  rawReply,
  preParsed = null,
  effectiveWritePolicy = null,
}) {
  const { parsed, parseOk: jsonOk } = preParsed ? preParsed : parseReviewHubJson(rawReply);
  const receiptCheck = jsonOk ? validateStructuredReceipt('execute', parsed) : { valid: false, errors: ['未提取到合法执行回执 JSON'] };

  if (!jsonOk || !parsed || !receiptCheck.valid) {
    const isWritable = (effectiveWritePolicy || step.writePolicy) === 'workspace-write';
    return {
      action: 'pause_for_user',
      pauseKind: isWritable ? 'invalid_receipt_writable' : 'invalid_receipt_readonly',
      pauseReason: `阶段「${step.name}」未输出合法结构化回执（${receiptCheck.errors.slice(0, 2).join('；')}）`,
      details: isWritable
        ? '该可写阶段已执行完毕但缺少合法回执；请优先点「仅补齐结构化回执（强制只读，不重复改文件）」。'
        : '请核阅回复内容或重跑本阶段。',
      parsed: null,
      extractedInvariants: [],
      decisionQuestions: [],
    };
  }

  const extractedInvariants = Array.isArray(parsed?.invariants)
    ? parsed.invariants.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  const effPid = String(pid || step?.participants?.[0] || '').trim();
  const designerTarget = resolveDesignerEscalationTarget(run, effPid);
  const continueTargetStepId = step?.loopTargetStepId || '';

  if (parsed?.needs_user_decision) {
    const questions = Array.isArray(parsed.decision_questions)
      ? parsed.decision_questions.map((q) => String(q || '').trim()).filter(Boolean)
      : [];
    if (designerTarget) {
      return {
        action: 'escalate_to_designer',
        escalationKind: 'implementer_needs_decision',
        escalationReason: `阶段「${step.name}」实施方上报了需核实或裁决的阻断/边界问题，已自动转交设计统筹「${designerTarget.endpoint.label}」处理`,
        designerPid: designerTarget.pid,
        parsed,
        extractedInvariants,
        decisionQuestions: questions,
      };
    }
    return {
      action: 'pause_for_user',
      pauseKind: 'execute_needs_user_decision',
      pauseReason: `阶段「${step.name}」执行方发现需你确认的变更或边界问题`,
      continueTargetStepId,
      parsed,
      extractedInvariants,
      decisionQuestions: questions,
    };
  }

  if (parsed?.anti_patch_self_check?.single_entry_preserved === false) {
    const antiPatchNote = String(parsed.anti_patch_self_check?.notes || '').trim() || '实施自检未能保持唯一入口，请核实架构落点';
    if (designerTarget) {
      return {
        action: 'escalate_to_designer',
        escalationKind: 'anti_patch_self_check_failed',
        escalationReason: `阶段「${step.name}」实施方自检提示未能保持单一入口，已自动转交设计统筹「${designerTarget.endpoint.label}」核实定调`,
        designerPid: designerTarget.pid,
        parsed,
        extractedInvariants,
        decisionQuestions: [antiPatchNote],
      };
    }
    return {
      action: 'pause_for_user',
      pauseKind: 'anti_patch_self_check_failed',
      pauseReason: `阶段「${step.name}」自检提示未能保持单一入口，暂停请你确认`,
      continueTargetStepId,
      parsed,
      extractedInvariants,
      decisionQuestions: [antiPatchNote],
    };
  }

  if (step.loopTargetStepId) {
    return {
      action: 'goto',
      targetStepId: step.loopTargetStepId,
      parsed,
      extractedInvariants,
      decisionQuestions: [],
    };
  }

  return {
    action: 'next',
    parsed,
    extractedInvariants,
    decisionQuestions: [],
  };
}

export function evaluateDesignerEscalationStep({
  step,
  nextStep = null,
  escalation = null,
  rawReply,
  preParsed = null,
  effectiveWritePolicy = null,
}) {
  const { parsed, parseOk: jsonOk } = preParsed ? preParsed : parseReviewHubJson(rawReply);
  const receiptCheck = jsonOk
    ? validateStructuredReceipt('designer_escalation', parsed)
    : { valid: false, errors: ['未提取到合法设计核实回执 JSON'] };

  if (!jsonOk || !parsed || !receiptCheck.valid) {
    const isWritable = (effectiveWritePolicy || step.writePolicy) === 'workspace-write';
    return {
      action: 'pause_for_user',
      pauseKind: isWritable ? 'invalid_receipt_writable' : 'invalid_receipt_readonly',
      pauseReason: `设计统筹核实「${step.name}」阻断时未输出合法结构化回执（${receiptCheck.errors.slice(0, 2).join('；')}）`,
      details: isWritable
        ? '设计统筹已完成回复但缺少合法回执；请优先点「仅补齐结构化回执（强制只读，不重复改文件）」。'
        : '请核阅回复内容或重跑本次核实。',
      parsed: null,
      extractedInvariants: [],
      decisionQuestions: [],
    };
  }

  const extractedInvariants = Array.isArray(parsed?.invariants)
    ? parsed.invariants.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  const continueTargetStepId = step?.loopTargetStepId || nextStep?.id || '';
  const resolution = String(parsed.resolution || '').trim();

  if (resolution === 'proceed_next') {
    if (step?.loopTargetStepId) {
      return {
        action: 'goto',
        targetStepId: step.loopTargetStepId,
        parsed,
        extractedInvariants,
        decisionQuestions: [],
      };
    }
    return {
      action: 'next',
      parsed,
      extractedInvariants,
      decisionQuestions: [],
    };
  }

  if (resolution === 'return_to_implementer') {
    const fixDirectives = Array.isArray(parsed.fix_directives)
      ? parsed.fix_directives.map((d) => String(d || '').trim()).filter(Boolean)
      : [];
    const curLoops = Math.max(1, Number(escalation?.loopCount || step?.escalationLoopCount || 1));
    if (curLoops >= MAX_DESIGNER_ESCALATION_LOOPS) {
      return {
        action: 'pause_for_user',
        pauseKind: 'designer_escalation_needs_user',
        loopCapReached: true,
        pauseReason: `阶段「${step.name}」实施方与设计统筹已连续往返核实 ${curLoops}/${MAX_DESIGNER_ESCALATION_LOOPS} 轮仍未收口，暂停请你拍板`,
        continueTargetStepId,
        parsed,
        extractedInvariants,
        decisionQuestions: [
          parsed.summary ? `【设计统筹最新核实】${parsed.summary}` : '',
          ...fixDirectives.map((d, i) => `【待执行指令 ${i + 1}】${d}`),
        ].filter(Boolean),
      };
    }
    return {
      action: 'return_to_implementer',
      targetStepId: step.id,
      fixDirectives,
      parsed,
      extractedInvariants,
      decisionQuestions: [],
    };
  }

  const qList = Array.isArray(parsed.decision_questions)
    ? parsed.decision_questions.map((q) => String(q || '').trim()).filter(Boolean)
    : [];
  if (qList.length === 0 && parsed.summary) {
    qList.push(String(parsed.summary).trim());
  }
  return {
    action: 'pause_for_user',
    pauseKind: 'designer_escalation_needs_user',
    loopCapReached: false,
    pauseReason: `设计统筹已核实「${step.name}」上报的问题，提出 ${Math.max(1, qList.length)} 项需你拍板的取舍`,
    continueTargetStepId,
    parsed,
    extractedInvariants,
    decisionQuestions: qList,
  };
}
