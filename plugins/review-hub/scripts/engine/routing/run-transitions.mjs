import {
  resolveEffectiveWritePolicy,
  migrateLegacyRun as migrateLegacyRunBase,
  applyRunPatch as applyRunPatchBase,
} from '../schema-and-policy.mjs';
import { getEffectiveStepParticipantIds } from './roles-and-sidebar.mjs';
import {
  evaluateParallelReviewStep,
  evaluateBackEdgeLoopLimit,
} from './step-evaluators.mjs';
import { buildPauseActionSpec } from './pause-actions.mjs';
import { findPriorTriageForReviewStep } from './projections-and-handoff.mjs';

// =============================================================================
// Run Transitions, Paused-Action Reconciliation, Migration & Patching
// =============================================================================

/**
 * Single authoritative parallel-review state-machine transition applier (R2-2):
 * Shared by BOTH normal `_runParallelReviewStep` settlement AND `acceptFrozenReviewAtomic`,
 * so "沿用冻结结论" honors `onPass: 'complete'`, `onPass: 'goto:<stepId>'`, skipped steps,
 * `maxLoops`, `autoFlow`, and step status identically to normal unblinding!
 */
export function applyParallelReviewTransitionInMutation(
  cur,
  stepIdx,
  transition,
  { fromAcceptFrozen = false } = {},
) {
  const step = cur.steps?.[stepIdx];
  if (!step) return { shouldContinue: false };

  // Single authoritative writer for `step.consecutiveRejectCount` (shared by normal unblinding & acceptFrozenReviewAtomic):
  // - `passed === true` clears streak to 0
  // - `isReviewRejection === true` records the committed rejection count
  // - non-committed pauses (`review_input_changed`, `invalid_receipt_readonly`, `blind_review_contaminated`) leave streak untouched
  if (transition.passed === true) {
    step.consecutiveRejectCount = 0;
  } else if (transition.isReviewRejection === true) {
    step.consecutiveRejectCount = Math.max(
      1,
      Number(transition.consecutiveRejectCount) || (Number(step.consecutiveRejectCount) || 0) + 1,
    );
  }

  if (transition.action === 'pause_for_user') {
    step.status = 'paused';
    cur.status = 'paused_for_user';
    cur.activeExecutionId = null;
    cur.pauseKind = transition.pauseKind || 'generic';
    cur.pauseReason = transition.pauseReason || `阶段「${step.name}」暂停等待你裁决`;
    cur.pauseDetails = transition.details || '';
    cur.pauseResumeStepId = transition.continueTargetStepId || '';
    cur.pauseMeta = transition.pauseMeta || null;
    cur.pauseActionSpec = buildPauseActionSpec(cur, {
      pauseKind: cur.pauseKind,
      curStepIdx: stepIdx,
      continueTargetStepId: cur.pauseResumeStepId,
      frozenReviewDecision: transition.pauseMeta?.frozenReviewDecision || null,
    });
    cur.statusMessage = cur.pauseReason;
    cur.logs = [...(cur.logs || []).slice(-80), { at: new Date().toISOString(), text: `⏸ 暂停：${cur.pauseReason}` }];
    return { shouldContinue: false };
  }

  if (transition.action === 'complete') {
    step.status = transition.passed ? 'passed' : 'done';
    cur.currentStepIndex = cur.steps.length;
    cur.status = 'completed';
    cur.activeExecutionId = null;
    cur.pauseKind = '';
    cur.pauseMeta = null;
    cur.pauseResumeStepId = '';
    cur.pauseReason = transition.pauseReason || '工作流已全部完成';
    cur.pauseDetails = transition.details || '';
    cur.pauseActionSpec = null;
    cur.statusMessage = cur.pauseReason;
    cur.logs = [...(cur.logs || []).slice(-80), { at: new Date().toISOString(), text: `✅ ${cur.pauseReason}` }];
    return { shouldContinue: false };
  }

  step.status = transition.passed ? 'passed' : 'done';
  cur.pauseKind = '';
  cur.pauseMeta = null;
  cur.pauseResumeStepId = '';
  cur.pauseActionSpec = null;

  let targetIdx = stepIdx + 1;
  if ((transition.action === 'goto' || transition.action === 'next') && transition.targetStepId) {
    targetIdx = cur.steps.findIndex((s) => s.id === transition.targetStepId);
    if (targetIdx < 0) throw new Error(`跳转目标阶段不存在：${transition.targetStepId}`);
    if (transition.passed && targetIdx > stepIdx + 1) {
      for (let k = stepIdx + 1; k < targetIdx; k++) {
        if (cur.steps[k].status === 'pending') cur.steps[k].status = 'skipped';
      }
    }
  }
  cur.currentStepIndex = targetIdx;

  if (cur.currentStepIndex >= cur.steps.length) {
    cur.status = 'completed';
    cur.activeExecutionId = null;
    cur.pauseReason = '工作流所有阶段已执行完毕';
    cur.pauseDetails = '';
    cur.pauseActionSpec = null;
    cur.statusMessage = cur.pauseReason;
    cur.logs = [...(cur.logs || []).slice(-80), { at: new Date().toISOString(), text: `✅ ${cur.pauseReason}` }];
    return { shouldContinue: false };
  }

  if (targetIdx <= stepIdx) {
    const tStep = cur.steps[targetIdx];
    const loopCheck = evaluateBackEdgeLoopLimit(tStep, { sourceStep: step, allSteps: cur.steps });
    if (loopCheck.exceeded) {
      tStep.status = 'paused';
      cur.status = 'paused_for_user';
      cur.activeExecutionId = null;
      cur.pauseKind = 'custom_loop_max_reached';
      cur.pauseReason = loopCheck.pauseReason;
      cur.pauseDetails = loopCheck.pauseDetails;
      cur.pauseActionSpec = buildPauseActionSpec(cur, {
        pauseKind: 'custom_loop_max_reached',
        curStepIdx: targetIdx,
      });
      cur.statusMessage = cur.pauseReason;
      return { shouldContinue: false };
    }
  }

  const ns = cur.steps[cur.currentStepIndex];
  if (!cur.autoFlow) {
    cur.status = 'paused_step';
    cur.activeExecutionId = null;
    cur.pauseKind = 'step';
    cur.pauseReason = `单步模式暂停：已完成「${step.name}」，下一步将执行「${ns.name}」`;
    cur.pauseDetails = '你可直接点「继续执行」，或趁暂停调整后续阶段顺序与槽位。';
    cur.pauseActionSpec = null;
    cur.statusMessage = cur.pauseReason;
    cur.logs = [...(cur.logs || []).slice(-80), { at: new Date().toISOString(), text: `⏸ ${cur.pauseReason}` }];
    return { shouldContinue: false };
  }

  if (fromAcceptFrozen) {
    // Keep status safely in `paused_step` until `executeWorkflow` acquires `runLock` & claims `running` (R2-2, R2-15)!
    cur.status = 'paused_step';
    cur.activeExecutionId = null;
    cur.pauseKind = 'step';
    cur.pauseReason = `已沿用本轮冻结评审结论，待进入「${ns.name}」`;
    cur.pauseDetails = '';
    cur.pauseActionSpec = null;
    cur.statusMessage = cur.pauseReason;
    cur.logs = [...(cur.logs || []).slice(-80), { at: new Date().toISOString(), text: `▶ ${cur.pauseReason}` }];
  }
  return { shouldContinue: true };
}

/**
 * Single authoritative paused-run action reconciler (R2-2, R2-3):
 * 1) On load (`migrateLegacyRun`), upgrades legacy pre-upgrade `pauseActionSpec` buttons saved on disk
 *    (e.g. old `review_input_changed` -> `accept_frozen_review`, old `blind_review_contaminated` -> `discardCorruptReviewRound`,
 *    old writable `agy_external_interjection` -> `userConfirmedRecoveryOverride`) so the VERY FIRST click after reload is safe!
 * 2) On workflow edits (`applyRunPatch` with `forceRefresh: true`), refreshes `frozenReviewDecision` (with pinned `targetStepId`)
 *    and `pauseActionSpec` so the button label shown to the user ALWAYS matches the exact step ID that will be dispatched!
 */
export function reconcilePausedRunActionSpec(run, { forceRefresh = false } = {}) {
  if (!run || typeof run !== 'object') return run;
  const pausedStepDeleted = Boolean(run._pausedStepDeletedByEdit);
  if ('_pausedStepDeletedByEdit' in run) delete run._pausedStepDeletedByEdit;
  const pausedStatuses = ['paused_for_user', 'paused_interrupted', 'paused_step', 'paused_gate', 'error'];
  if (!pausedStatuses.includes(run.status)) return run;
  const steps = Array.isArray(run.steps) ? run.steps : [];
  const curIdx = Math.min(run.currentStepIndex || 0, Math.max(0, steps.length - 1));
  const curStep = steps[curIdx] || null;
  if (!curStep) {
    if (forceRefresh) {
      run.pauseActionSpec = null;
      run.pauseMeta = null;
    }
    return run;
  }

  let pauseKind = String(run.pauseKind || '').trim();
  const prevSpec = run.pauseActionSpec || null;
  const prevPrimaryStepId = String(prevSpec?.primaryAction?.targetStepId || '').trim();
  const primaryStepDeletedOrMoved = Boolean(
    forceRefresh && (pausedStepDeleted || (prevPrimaryStepId && prevPrimaryStepId !== curStep.id)),
  );
  const reviewOnlyPauseKinds = [
    'review_input_changed',
    'blind_review_contaminated',
    'review_deadlock',
    'review_max_loops',
    'review_no_next_step',
    'pre_review_check_failed',
  ];
  const gateNoLongerActive = Boolean(run.status === 'paused_gate' && (pausedStepDeleted || curStep.kind !== 'gate'));
  if (
    forceRefresh &&
    (pausedStepDeleted || gateNoLongerActive || (reviewOnlyPauseKinds.includes(pauseKind) && curStep.kind !== 'parallel_review'))
  ) {
    // Original paused step (or active human gate) was deleted or changed kind -> atomically update status, pauseKind & actions (R2-1, R2-3)!
    if (gateNoLongerActive) {
      run.status = 'paused_for_user';
      run.pauseReason = `原人工确认闸门已移除或变更，当前停在阶段「${curStep.name}」，可确认继续`;
      run.pauseDetails = '';
      run.statusMessage = run.pauseReason;
    }
    pauseKind = 'generic';
    run.pauseKind = 'generic';
    run.pauseMeta = null;
    run.pauseResumeStepId = '';
    run.pauseActionSpec = buildPauseActionSpec(run, {
      pauseKind: 'generic',
      curStepIdx: curIdx,
    });
    return run;
  }

  if (run.status !== 'paused_for_user' && !forceRefresh) return run;

  if (pauseKind === 'review_input_changed' && curStep.kind === 'parallel_review') {
    const existingSec = run.pauseActionSpec?.secondaryActions?.[0] || null;
    const cachedDec = run.pauseMeta?.frozenReviewDecision || null;
    const missingPinnedTarget = Boolean(
      cachedDec?.transition?.action === 'next' && !cachedDec.transition.targetStepId,
    );
    const needsUpgrade =
      forceRefresh ||
      !existingSec ||
      existingSec.action !== 'accept_frozen_review' ||
      !cachedDec ||
      cachedDec.stepId !== curStep.id ||
      missingPinnedTarget;

    if (needsUpgrade) {
      let histEntry = null;
      for (let i = (run.history || []).length - 1; i >= 0; i--) {
        const h = run.history[i];
        if (h.kind !== 'parallel_review' || h.stepId !== curStep.id) continue;
        if (cachedDec?.reviewInputManifestId && h.reviewInputManifestId && h.reviewInputManifestId !== cachedDec.reviewInputManifestId) {
          continue;
        }
        histEntry = h;
        break;
      }
      if (histEntry && Array.isArray(histEntry.reviewers)) {
        const priorTriage =
          findPriorTriageForReviewStep(run, curStep.id, histEntry.iteration || curStep.runCount || 1, {
            beforeHistorySeq: histEntry.seq,
          })?.parsed || null;
        const evaluated = evaluateParallelReviewStep({
          step: curStep,
          iteration: histEntry.iteration || curStep.runCount || 1,
          autoLoopCount: curStep.autoLoopCount || 1,
          priorRejectCount: Number(curStep.consecutiveRejectCount) || 0,
          reviewers: histEntry.reviewers,
          priorTriage,
          hasNextStep: curIdx + 1 < steps.length,
        });
        const pinnedTransition =
          evaluated.action === 'next'
            ? { ...evaluated, targetStepId: steps[curIdx + 1]?.id || null }
            : evaluated;
        run.pauseMeta = {
          ...(run.pauseMeta || {}),
          frozenReviewDecision: {
            stepId: curStep.id,
            reviewInputManifestId: histEntry.reviewInputManifestId || cachedDec?.reviewInputManifestId || '',
            transition: pinnedTransition,
          },
        };
      }
      run.pauseActionSpec = buildPauseActionSpec(run, {
        pauseKind: 'review_input_changed',
        curStepIdx: curIdx,
        frozenReviewDecision: run.pauseMeta?.frozenReviewDecision || null,
      });
    }
    return run;
  }

  if (pauseKind === 'blind_review_contaminated') {
    const flags = run.pauseActionSpec?.primaryAction?.payloadFlags || {};
    const missingManifestBind = Boolean(run.pauseMeta?.corruptManifestId && !flags.discardManifestId);
    if (forceRefresh || !flags.discardCorruptReviewRound || !flags.userConfirmedRecoveryOverride || missingManifestBind) {
      run.pauseActionSpec = buildPauseActionSpec(run, {
        pauseKind: 'blind_review_contaminated',
        curStepIdx: curIdx,
      });
    }
    return run;
  }

  if (pauseKind === 'readonly_enforcement_required') {
    const secs = Array.isArray(run.pauseActionSpec?.secondaryActions) ? run.pauseActionSpec.secondaryActions : [];
    const hasAllowOverride = secs.some((a) => a?.payloadFlags?.allowPromptOnlyReadonly === true);
    if (forceRefresh || !hasAllowOverride) {
      run.pauseActionSpec = buildPauseActionSpec(run, {
        pauseKind: 'readonly_enforcement_required',
        curStepIdx: curIdx,
      });
    }
    return run;
  }

  if (pauseKind === 'agy_external_interjection') {
    const firstPid =
      run.pauseMeta?.targetParticipantId || getEffectiveStepParticipantIds(run, curStep)[0] || curStep.participants?.[0];
    const effPol = resolveEffectiveWritePolicy(curStep, run.participants?.[firstPid], run).effectivePolicy;
    const isWritable = effPol === 'workspace-write';
    const prim = run.pauseActionSpec?.primaryAction || null;
    const secs = Array.isArray(run.pauseActionSpec?.secondaryActions) ? run.pauseActionSpec.secondaryActions : [];
    const staleWritableBtn =
      isWritable && prim?.action !== 'complete_receipt_only' && !prim?.payloadFlags?.userConfirmedRecoveryOverride;
    const missingEscEscape = Boolean(
      isWritable &&
        curStep?.kind === 'execute' &&
        run.pendingDesignerEscalation?.stepId === curStep.id &&
        !secs.some((a) => a?.payloadFlags?.clearDesignerEscalation === true),
    );
    if (forceRefresh || staleWritableBtn || missingEscEscape) {
      const hadReceiptRepair =
        run.pauseActionSpec?.hasWorkCompletedEvidence === true ||
        prim?.action === 'complete_receipt_only' ||
        secs.some((a) => a?.action === 'complete_receipt_only');
      run.pauseActionSpec = buildPauseActionSpec(run, {
        pauseKind: 'agy_external_interjection',
        curStepIdx: curIdx,
        sourceAttemptId: run.pauseActionSpec?.sourceAttemptId || '',
        sourceAttemptStepId:
          run.pauseActionSpec?.sourceAttemptStepId ||
          (prim?.action === 'complete_receipt_only' ? prim?.targetStepId || '' : ''),
        sourceAttemptStepKind: run.pauseActionSpec?.sourceAttemptStepKind || '',
        sourceAttemptParticipantId: run.pauseActionSpec?.sourceAttemptParticipantId || '',
        hasWorkCompletedEvidence: hadReceiptRepair,
        canRerunCurrent: !isWritable,
        isReconcile: true,
      });
    }
    return run;
  }

  if (forceRefresh && (run.pauseActionSpec || primaryStepDeletedOrMoved) && pauseKind) {
    const firstPid =
      run.pauseMeta?.targetParticipantId || getEffectiveStepParticipantIds(run, curStep)[0] || curStep.participants?.[0];
    const effPol = resolveEffectiveWritePolicy(curStep, run.participants?.[firstPid], run).effectivePolicy;
    const isWritable = effPol === 'workspace-write';
    const prim = run.pauseActionSpec?.primaryAction || null;
    const hadReceiptRepair =
      run.pauseActionSpec?.hasWorkCompletedEvidence === true ||
      prim?.action === 'complete_receipt_only' ||
      (run.pauseActionSpec?.secondaryActions || []).some((a) => a?.action === 'complete_receipt_only');
    run.pauseActionSpec = buildPauseActionSpec(run, {
      pauseKind,
      curStepIdx: curIdx,
      continueTargetStepId: run.pauseResumeStepId || '',
      sourceAttemptId: run.pauseActionSpec?.sourceAttemptId || '',
      sourceAttemptStepId:
        run.pauseActionSpec?.sourceAttemptStepId ||
        (prim?.action === 'complete_receipt_only' ? prim?.targetStepId || '' : ''),
      sourceAttemptStepKind: run.pauseActionSpec?.sourceAttemptStepKind || '',
      sourceAttemptParticipantId: run.pauseActionSpec?.sourceAttemptParticipantId || '',
      hasWorkCompletedEvidence: hadReceiptRepair,
      canRerunCurrent: !isWritable,
      isReconcile: true,
    });
  }
  return run;
}

export function migrateLegacyRun(raw) {
  const migrated = migrateLegacyRunBase(raw);
  return reconcilePausedRunActionSpec(migrated, { forceRefresh: false });
}

export function applyRunPatch(cur, patch = {}, opts = {}) {
  const updated = applyRunPatchBase(cur, patch, opts);
  if (Array.isArray(patch?.steps) || patch?.participants || typeof patch?.currentStepIndex === 'number') {
    reconcilePausedRunActionSpec(updated, { forceRefresh: true });
  }
  return updated;
}
