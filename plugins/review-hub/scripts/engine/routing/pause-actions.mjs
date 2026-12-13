import { getEffectiveStepParticipantIds } from './roles-and-sidebar.mjs';
import { evaluateReceiptRepairEligibility } from './receipts-validation.mjs';

// =============================================================================
// Authoritative Pause-Action Contract Builder
// =============================================================================

/**
 * Single authoritative engine pause-action descriptor (R1-6, R2-5, R2-27, R2-56).
 * UI renders buttons & exact recipient directly from `run.pauseActionSpec` (ZERO ad-hoc UI routing guesswork!).
 */
export function buildPauseActionSpec(
  run,
  {
    pauseKind = 'generic',
    curStepIdx = 0,
    continueTargetStepId = '',
    sourceAttempt = null,
    sourceAttemptId = '',
    sourceAttemptStepId = '',
    sourceAttemptStepKind = '',
    sourceAttemptParticipantId = '',
    canRerunCurrent = true,
    hasWorkCompletedEvidence = false,
    frozenReviewDecision = null,
    isReconcile = false,
  } = {},
) {
  const steps = run?.steps || [];
  const curStep = steps[curStepIdx] || null;
  const effAttemptId = String(sourceAttempt?.attemptId || sourceAttemptId || '').trim();
  const effAttemptStepId = String(
    sourceAttempt?.stepId || sourceAttemptStepId || (!isReconcile && effAttemptId && curStep?.id ? curStep.id : ''),
  ).trim();
  const effAttemptStepKind = String(sourceAttempt?.stepKind || sourceAttemptStepKind || '').trim();
  const effAttemptParticipantId = String(sourceAttempt?.participantId || sourceAttemptParticipantId || '').trim();
  const effWorkCompleted = sourceAttempt ? sourceAttempt.workCompletedEvidence === true : Boolean(hasWorkCompletedEvidence);
  const nextIdx = curStepIdx + 1 < steps.length ? curStepIdx + 1 : -1;
  const nextStep = nextIdx >= 0 ? steps[nextIdx] : null;
  const contIdx = continueTargetStepId ? steps.findIndex((s) => s.id === continueTargetStepId) : -1;
  const contStep = contIdx >= 0 ? steps[contIdx] : nextStep;
  const contStepIndex = contIdx >= 0 ? contIdx : nextIdx;

  const recipientOf = (step, { useEffective = false } = {}) => {
    if (!step) return '下一阶段';
    const pids = useEffective ? getEffectiveStepParticipantIds(run, step) : step.participants || [];
    const names = pids
      .map((pid) => run?.participants?.[pid]?.label || pid)
      .filter(Boolean);
    return names.length ? names.join(' + ') : step.name;
  };

  const curRecipient = recipientOf(curStep, { useEffective: true });
  const contRecipient = recipientOf(contStep);
  const execContId = continueTargetStepId || curStep?.loopTargetStepId || '';
  const execContIdx = execContId ? steps.findIndex((s) => s.id === execContId) : -1;
  const execContStep = execContIdx >= 0 ? steps[execContIdx] : contStep;
  const execContStepIndex = execContIdx >= 0 ? execContIdx : contStepIndex;

  switch (pauseKind) {
    case 'review_deadlock':
    case 'review_max_loops': {
      const passTargetId =
        curStep?.onPass && curStep.onPass.startsWith('goto:') ? curStep.onPass.slice(5).trim() : '';
      const passTargetIdx = passTargetId ? steps.findIndex((s) => s.id === passTargetId) : -1;
      const passTargetStep =
        passTargetIdx >= 0 &&
        steps[passTargetIdx]?.id !== curStep?.id &&
        steps[passTargetIdx]?.id !== contStep?.id
          ? steps[passTargetIdx]
          : null;
      return {
        pauseKind,
        needsNoteInput: true,
        primaryAction: contStep
          ? {
              action: 'start_or_resume',
              label: `▶ 把决定交给「${contRecipient}」继续（${contStep.name}）`,
              recipientLabel: contRecipient,
              targetStepId: contStep.id,
              targetStepIndex: contStepIndex,
              payloadFlags: {},
            }
          : null,
        secondaryActions: [
          ...(curStep
            ? [
                {
                  action: 'start_or_resume',
                  label: `↻ 重跑本轮评审（${curStep.name}）`,
                  recipientLabel: curRecipient,
                  targetStepId: curStep.id,
                  targetStepIndex: curStepIdx,
                  payloadFlags: {},
                },
              ]
            : []),
          ...(passTargetStep
            ? [
                {
                  action: 'start_or_resume',
                  label: `⏭ 我已确认放行，直接进入「${passTargetStep.name}」`,
                  recipientLabel: recipientOf(passTargetStep),
                  targetStepId: passTargetStep.id,
                  targetStepIndex: passTargetIdx,
                  payloadFlags: {},
                },
              ]
            : []),
        ],
      };
    }

    case 'escalation_needs_revision': {
      const loopIdx = curStep?.loopTargetStepId ? steps.findIndex((s) => s.id === curStep.loopTargetStepId) : -1;
      const loopStep = loopIdx >= 0 && loopIdx !== curStepIdx ? steps[loopIdx] : null;
      const secActions = [];
      if (loopStep) {
        secActions.push({
          action: 'start_or_resume',
          label: `↻ 直接放行进入复审（${loopStep.name}）`,
          recipientLabel: recipientOf(loopStep),
          targetStepId: loopStep.id,
          targetStepIndex: loopIdx,
          payloadFlags: {},
        });
      }
      if (nextStep && (!loopStep || nextStep.id !== loopStep.id)) {
        secActions.push({
          action: 'start_or_resume',
          label: `⏭ 跳过本步进入「${nextStep.name}」`,
          recipientLabel: recipientOf(nextStep),
          targetStepId: nextStep.id,
          targetStepIndex: nextIdx,
          payloadFlags: {},
        });
      }
      return {
        pauseKind,
        needsNoteInput: true,
        primaryAction: curStep
          ? {
              action: 'start_or_resume',
              label: `▶ 把决定交给「${curRecipient}」修订（${curStep.name}）`,
              recipientLabel: curRecipient,
              targetStepId: curStep.id,
              targetStepIndex: curStepIdx,
              payloadFlags: {},
            }
          : null,
        secondaryActions: secActions,
      };
    }

    case 'rejection_confirm':
      return {
        pauseKind,
        needsNoteInput: true,
        primaryAction: contStep
          ? {
              action: 'start_or_resume',
              label: `▶ 同意驳回并继续下一步（${contStep.name}）`,
              recipientLabel: contRecipient,
              targetStepId: contStep.id,
              targetStepIndex: contStepIndex,
              payloadFlags: {},
            }
          : null,
        secondaryActions: curStep
          ? [
              {
                action: 'start_or_resume',
                label: `↻ 不同意 / 带指示退回「${curRecipient}」（${curStep.name}）`,
                recipientLabel: curRecipient,
                targetStepId: curStep.id,
                targetStepIndex: curStepIdx,
                payloadFlags: {},
              },
            ]
          : [],
      };

    case 'execute_needs_user_decision':
      return {
        pauseKind,
        needsNoteInput: true,
        primaryAction: execContStep
          ? {
              action: 'start_or_resume',
              label: `▶ 确认并进入下一阶段（${execContStep.name} · ${recipientOf(execContStep)}）`,
              recipientLabel: recipientOf(execContStep),
              targetStepId: execContStep.id,
              targetStepIndex: execContStepIndex,
              payloadFlags: {},
            }
          : null,
        secondaryActions: curStep
          ? [
              {
                action: 'start_or_resume',
                label: `↻ 带指示退回「${curRecipient}」重做（${curStep.name}）`,
                recipientLabel: curRecipient,
                targetStepId: curStep.id,
                targetStepIndex: curStepIdx,
                payloadFlags: {},
              },
            ]
          : [],
      };

    case 'designer_escalation_needs_user': {
      const hasActiveEsc = Boolean(
        run?.pendingDesignerEscalation &&
          curStep &&
          run.pendingDesignerEscalation.stepId === curStep.id &&
          run.participants?.[run.pendingDesignerEscalation.designerPid || 'designer'],
      );
      if (hasActiveEsc) {
        return {
          pauseKind,
          needsNoteInput: true,
          primaryAction: {
            action: 'start_or_resume',
            label: `▶ 把决定交回「${curRecipient}」定调并推进`,
            recipientLabel: curRecipient,
            targetStepId: curStep.id,
            targetStepIndex: curStepIdx,
            payloadFlags: {},
          },
          secondaryActions: execContStep
            ? [
                {
                  action: 'start_or_resume',
                  label: `⏭ 确认现状，直接进入下一阶段（${execContStep.name} · ${recipientOf(execContStep)}）`,
                  recipientLabel: recipientOf(execContStep),
                  targetStepId: execContStep.id,
                  targetStepIndex: execContStepIndex,
                  payloadFlags: {},
                },
              ]
            : [],
        };
      }
      return {
        pauseKind,
        needsNoteInput: true,
        primaryAction: execContStep
          ? {
              action: 'start_or_resume',
              label: `▶ 确认现状并进入下一阶段（${execContStep.name} · ${recipientOf(execContStep)}）`,
              recipientLabel: recipientOf(execContStep),
              targetStepId: execContStep.id,
              targetStepIndex: execContStepIndex,
              payloadFlags: {},
            }
          : curStep
            ? {
                action: 'start_or_resume',
                label: `↻ 按设计最新指令让「${curRecipient}」再执行一轮（${curStep.name}）`,
                recipientLabel: curRecipient,
                targetStepId: curStep.id,
                targetStepIndex: curStepIdx,
                payloadFlags: {},
              }
            : null,
        secondaryActions:
          execContStep && curStep
            ? [
                {
                  action: 'start_or_resume',
                  label: `↻ 按设计最新指令让「${curRecipient}」再执行一轮（${curStep.name}）`,
                  recipientLabel: curRecipient,
                  targetStepId: curStep.id,
                  targetStepIndex: curStepIdx,
                  payloadFlags: {},
                },
              ]
            : [],
      };
    }

    case 'readonly_enforcement_required':
      return {
        pauseKind,
        needsNoteInput: false,
        primaryAction: curStep
          ? {
              action: 'start_or_resume',
              label: '🛡️ 改由独立只读临时会话执行（推荐，不改原对话）',
              recipientLabel: '独立只读会话',
              targetStepId: curStep.id,
              targetStepIndex: curStepIdx,
              payloadFlags: { useEphemeralReadonlySession: true },
            }
          : null,
        secondaryActions: curStep
          ? [
              {
                action: 'start_or_resume',
                label: '⚠️ 放行，直接用当前已有对话只读执行（本工单生效）',
                recipientLabel: curRecipient,
                targetStepId: curStep.id,
                targetStepIndex: curStepIdx,
                payloadFlags: { allowPromptOnlyReadonly: true },
              },
            ]
          : [],
      };

    case 'workspace_required':
      return {
        pauseKind,
        needsNoteInput: false,
        primaryAction: curStep
          ? {
              action: 'start_or_resume',
              label: `▶ 已在「⚙ 更多」填好工作区目录，继续执行（${curStep.name}）`,
              recipientLabel: curRecipient,
              targetStepId: curStep.id,
              targetStepIndex: curStepIdx,
              payloadFlags: {},
            }
          : null,
        secondaryActions: [],
      };

    // Locked 1.A: NO force-borrow button on user_existing Codex Desktop thread!
    case 'borrowed_codex_thread_guard':
      return {
        pauseKind,
        needsNoteInput: false,
        primaryAction: curStep
          ? {
              action: 'start_or_resume',
              label: '🛡️ 新建静默后台 Codex 对话接班（保留原桌面对话）',
              recipientLabel: '新建后台 Codex 对话',
              targetStepId: curStep.id,
              targetStepIndex: curStepIdx,
              payloadFlags: { useManagedNewCodexThread: true },
            }
          : null,
        secondaryActions: [],
      };

    case 'thread_exclusivity_unverified':
      return {
        pauseKind,
        needsNoteInput: false,
        primaryAction: curStep
          ? {
              action: 'start_or_resume',
              label: '↻ 重试核查原对话排他状态',
              recipientLabel: curRecipient,
              targetStepId: curStep.id,
              targetStepIndex: curStepIdx,
              payloadFlags: {},
            }
          : null,
        secondaryActions: curStep
          ? [
              {
                action: 'start_or_resume',
                label: '🛡️ 改用新受管对话继续（原对话保留不动）',
                recipientLabel: '新建独立 Codex 对话',
                targetStepId: curStep.id,
                targetStepIndex: curStepIdx,
                payloadFlags: { useManagedNewCodexThread: true },
              },
            ]
          : [],
      };

    case 'codex_thread_writer_locked':
      return {
        pauseKind,
        needsNoteInput: false,
        primaryAction: curStep
          ? {
              action: 'start_or_resume',
              label: '↻ 我已在 Codex 桌面端切走该对话，重试沿用原对话',
              recipientLabel: curRecipient,
              targetStepId: curStep.id,
              targetStepIndex: curStepIdx,
              payloadFlags: {},
            }
          : null,
        secondaryActions: curStep
          ? [
              {
                action: 'start_or_resume',
                label: '🛡️ 保留原对话不动，改用新受管对话继续',
                recipientLabel: '新建独立 Codex 对话',
                targetStepId: curStep.id,
                targetStepIndex: curStepIdx,
                payloadFlags: { useManagedNewCodexThread: true },
              },
            ]
          : [],
      };

    // Locked 2.A: pre-reuse takeover or runtime collision still respects `canReexecuteAttempt` (R1-1, R2-7)!
    case 'hub_thread_taken_over':
    case 'foreign_active_turn':
      return {
        pauseKind,
        needsNoteInput: false,
        primaryAction:
          curStep && canRerunCurrent
            ? {
                action: 'start_or_resume',
                label: '🛡️ 永久保护原对话并改由新受管对话重跑本步',
                recipientLabel: '新建独立 Codex 对话',
                targetStepId: curStep.id,
                targetStepIndex: curStepIdx,
                payloadFlags: { useManagedNewCodexThread: true },
              }
            : curStep
              ? {
                  action: 'start_or_resume',
                  label: '⚠️ 我已核对工作区改动，永久保护原对话并用新对话续做',
                  recipientLabel: '新建独立 Codex 对话',
                  targetStepId: curStep.id,
                  targetStepIndex: curStepIdx,
                  payloadFlags: { useManagedNewCodexThread: true, userConfirmedRecoveryOverride: true },
                }
              : null,
        secondaryActions: [],
      };

    case 'review_input_freeze_failed':
      return {
        pauseKind,
        needsNoteInput: false,
        primaryAction: curStep
          ? {
              action: 'start_or_resume',
              label: '↻ 重新读取并冻结送审附件后继续',
              recipientLabel: curRecipient,
              targetStepId: curStep.id,
              targetStepIndex: curStepIdx,
              payloadFlags: {},
            }
          : null,
        secondaryActions: [],
      };

    case 'invalid_receipt_writable': {
      // Single authoritative server-aligned receipt-repair eligibility guard (R1-2, R2-8, R2-11)
      const effectiveCompleted = sourceAttempt ? sourceAttempt.workCompletedEvidence !== false : hasWorkCompletedEvidence !== false;
      const elig = evaluateReceiptRepairEligibility({
        step: curStep,
        attempt: sourceAttempt ? { ...sourceAttempt, workCompletedEvidence: effectiveCompleted } : null,
        sourceAttemptId: effAttemptId,
        sourceAttemptStepId: effAttemptStepId,
        sourceAttemptStepKind: effAttemptStepKind,
        sourceAttemptParticipantId: effAttemptParticipantId,
        hasWorkCompletedEvidence: effectiveCompleted,
        pendingDesignerEscalation: run?.pendingDesignerEscalation || null,
      });
      const canOfferRepair = elig.ok;
      const rerunAction = curStep
        ? {
            action: 'start_or_resume',
            label: '⚠️ 我已核对工作区，确认重跑本可写阶段',
            recipientLabel: curRecipient,
            targetStepId: curStep.id,
            targetStepIndex: curStepIdx,
            payloadFlags: { userConfirmedRecoveryOverride: true },
          }
        : null;
      return {
        pauseKind,
        needsNoteInput: true,
        ...(effAttemptId ? { sourceAttemptId: effAttemptId } : {}),
        ...(effAttemptStepId ? { sourceAttemptStepId: effAttemptStepId } : {}),
        ...(effAttemptStepKind ? { sourceAttemptStepKind: effAttemptStepKind } : {}),
        ...(effAttemptParticipantId ? { sourceAttemptParticipantId: effAttemptParticipantId } : {}),
        hasWorkCompletedEvidence: effectiveCompleted,
        primaryAction: canOfferRepair
          ? {
              action: 'complete_receipt_only',
              label: '📋 仅补齐结构化回执（强制只读，不重复改文件）',
              recipientLabel: '只读回执补录',
              targetStepId: curStep.id,
              targetStepIndex: curStepIdx,
              payloadFlags: { sourceAttemptId: effAttemptId },
            }
          : rerunAction,
        secondaryActions: canOfferRepair && rerunAction ? [rerunAction] : [],
      };
    }

    case 'codex_readonly_surface_unverified':
      return {
        pauseKind,
        needsNoteInput: false,
        primaryAction: curStep
          ? {
              action: 'start_or_resume',
              label: '↻ 重新核验只读安全环境并执行',
              recipientLabel: curRecipient,
              targetStepId: curStep.id,
              targetStepIndex: curStepIdx,
              payloadFlags: {},
            }
          : null,
        secondaryActions: [],
      };

    case 'implementer_noop_turn': {
      const noopPid = String(run?.pauseMeta?.targetParticipantId || curStep?.participants?.[0] || '').trim();
      const noopLabel = run?.participants?.[noopPid]?.label || curRecipient;
      return {
        pauseKind,
        needsNoteInput: true,
        ...(effAttemptId ? { sourceAttemptId: effAttemptId } : {}),
        ...(effAttemptStepId ? { sourceAttemptStepId: effAttemptStepId } : {}),
        ...(effAttemptStepKind ? { sourceAttemptStepKind: effAttemptStepKind } : {}),
        ...(effAttemptParticipantId ? { sourceAttemptParticipantId: effAttemptParticipantId } : {}),
        hasWorkCompletedEvidence: false,
        primaryAction: curStep
          ? {
              action: 'start_or_resume',
              label: `♻️ 换全新干净会话重试本阶段（${curStep.name} · ${noopLabel}）`,
              recipientLabel: noopLabel,
              targetStepId: curStep.id,
              targetStepIndex: curStepIdx,
              payloadFlags: {
                userConfirmedRecoveryOverride: true,
                ...(noopPid ? { resetSlotSessionPid: noopPid } : {}),
              },
            }
          : null,
        secondaryActions: [
          ...(curStep
            ? [
                {
                  action: 'start_or_resume',
                  label: `↻ 沿用当前会话重跑本阶段（${curStep.name}）`,
                  recipientLabel: noopLabel,
                  targetStepId: curStep.id,
                  targetStepIndex: curStepIdx,
                  payloadFlags: { userConfirmedRecoveryOverride: true },
                },
              ]
            : []),
          ...(nextStep
            ? [
                {
                  action: 'start_or_resume',
                  label: `⏭ 跳过当前步，进入下一阶段（${nextStep.name}）`,
                  recipientLabel: recipientOf(nextStep),
                  targetStepId: nextStep.id,
                  targetStepIndex: nextIdx,
                  payloadFlags: { userConfirmedRecoveryOverride: true },
                },
              ]
            : []),
        ],
      };
    }

    case 'interrupted_writable':
    case 'effect_unknown':
    case 'error_writable':
    case 'agy_external_interjection': {
      // Read-only AgY external interjection only needs plain rerun; writable interjection shares the unified writable recovery spec (R2-8)!
      if (pauseKind === 'agy_external_interjection' && canRerunCurrent !== false) {
        return {
          pauseKind,
          needsNoteInput: true,
          primaryAction: curStep
            ? {
                action: 'start_or_resume',
                label: `↻ 重跑本阶段（${curStep.name} · ${curRecipient}）`,
                recipientLabel: curRecipient,
                targetStepId: curStep.id,
                targetStepIndex: curStepIdx,
                payloadFlags: {},
              }
            : null,
          secondaryActions: [],
        };
      }
      // Single authoritative eligibility predicate shared with `completeReceiptOnly` & `_settleStepReceipt` (R1-2, R2-8)!
      const elig = evaluateReceiptRepairEligibility({
        step: curStep,
        attempt: sourceAttempt,
        sourceAttemptId: effAttemptId,
        sourceAttemptStepId: effAttemptStepId,
        sourceAttemptStepKind: effAttemptStepKind,
        sourceAttemptParticipantId: effAttemptParticipantId,
        hasWorkCompletedEvidence: effWorkCompleted,
        pendingDesignerEscalation: run?.pendingDesignerEscalation || null,
      });
      const canOfferReceiptRepair = elig.ok;
      const hasActiveEsc = Boolean(
        curStep?.kind === 'execute' &&
          run?.pendingDesignerEscalation?.stepId === curStep.id &&
          run?.participants?.[run.pendingDesignerEscalation.designerPid || 'designer'],
      );
      const implPid = curStep?.participants?.[0] || '';
      const implLabel = run?.participants?.[implPid]?.label || '实施方';
      const rerunConfirmLabel =
        pauseKind === 'agy_external_interjection'
          ? `⚠️ 我已核查工作区与对话插话，确认继续/重跑本可写阶段（${curStep?.name || ''}）`
          : `⚠️ 我已核查工作区，确认继续/重跑本可写阶段（${curStep?.name || ''}）`;
      return {
        pauseKind,
        needsNoteInput: true,
        ...(effAttemptId ? { sourceAttemptId: effAttemptId } : {}),
        ...(effAttemptStepId ? { sourceAttemptStepId: effAttemptStepId } : {}),
        ...(effAttemptStepKind ? { sourceAttemptStepKind: effAttemptStepKind } : {}),
        ...(effAttemptParticipantId ? { sourceAttemptParticipantId: effAttemptParticipantId } : {}),
        hasWorkCompletedEvidence: Boolean(effWorkCompleted),
        primaryAction: canOfferReceiptRepair
          ? {
              action: 'complete_receipt_only',
              label: '📋 仅补齐结构化回执（强制只读，不重复改文件）',
              recipientLabel: '只读回执补录',
              targetStepId: curStep.id,
              targetStepIndex: curStepIdx,
              payloadFlags: { sourceAttemptId: effAttemptId },
            }
          : curStep
            ? {
                action: 'start_or_resume',
                label: rerunConfirmLabel,
                recipientLabel: curRecipient,
                targetStepId: curStep.id,
                targetStepIndex: curStepIdx,
                payloadFlags: { userConfirmedRecoveryOverride: true },
              }
            : null,
        secondaryActions: [
          ...(canOfferReceiptRepair
            ? [
                {
                  action: 'start_or_resume',
                  label: `⚠️ 我已核对工作区，确认重跑本可写阶段（${curStep.name}）`,
                  recipientLabel: curRecipient,
                  targetStepId: curStep.id,
                  targetStepIndex: curStepIdx,
                  payloadFlags: { userConfirmedRecoveryOverride: true },
                },
              ]
            : []),
          ...(hasActiveEsc && curStep
            ? [
                {
                  action: 'start_or_resume',
                  label: `↻ 结束设计核实，改由「${implLabel}」直接重跑本阶段（${curStep.name}）`,
                  recipientLabel: implLabel,
                  targetStepId: curStep.id,
                  targetStepIndex: curStepIdx,
                  payloadFlags: {
                    userConfirmedRecoveryOverride: true,
                    clearDesignerEscalation: true,
                  },
                },
              ]
            : []),
          ...(nextStep
            ? [
                {
                  action: 'start_or_resume',
                  label: `⏭ 跳过当前步，进入下一阶段（${nextStep.name}）`,
                  recipientLabel: recipientOf(nextStep),
                  targetStepId: nextStep.id,
                  targetStepIndex: nextIdx,
                  payloadFlags: { userConfirmedRecoveryOverride: true },
                },
              ]
            : []),
        ],
      };
    }

    case 'review_input_changed': {
      // Route "沿用冻结结论" strictly through the single `accept_frozen_review` settlement entry (R2-2)!
      const dec = frozenReviewDecision || run?.pauseMeta?.frozenReviewDecision || null;
      const tr = dec?.transition || null;
      let acceptAction = null;
      if (curStep) {
        if (tr?.action === 'complete') {
          acceptAction = {
            action: 'accept_frozen_review',
            label: '✅ 沿用本轮冻结评审结论，直接完成工单',
            recipientLabel: '完成工单',
            payloadFlags: {
              stepId: curStep.id,
              ...(dec?.reviewInputManifestId ? { reviewInputManifestId: dec.reviewInputManifestId } : {}),
            },
          };
        } else if (tr?.action === 'goto' && tr.targetStepId) {
          const gotoStep = steps.find((s) => s.id === tr.targetStepId) || null;
          acceptAction = {
            action: 'accept_frozen_review',
            label: `▶ 沿用本轮冻结评审结论，按路由跳转至「${gotoStep?.name || tr.targetStepId}」`,
            recipientLabel: recipientOf(gotoStep),
            payloadFlags: {
              stepId: curStep.id,
              ...(dec?.reviewInputManifestId ? { reviewInputManifestId: dec.reviewInputManifestId } : {}),
            },
          };
        } else if (tr?.action === 'pause_for_user') {
          acceptAction = {
            action: 'accept_frozen_review',
            label: '▶ 沿用本轮冻结评审结论（转入该结论的裁决暂停）',
            recipientLabel: '人工裁决',
            payloadFlags: {
              stepId: curStep.id,
              ...(dec?.reviewInputManifestId ? { reviewInputManifestId: dec.reviewInputManifestId } : {}),
            },
          };
        } else if (tr?.action === 'next' && tr.targetStepId) {
          const pinnedNext = steps.find((s) => s.id === tr.targetStepId) || nextStep;
          acceptAction = {
            action: 'accept_frozen_review',
            label: `▶ 沿用本轮冻结评审结论，进入下一阶段（${pinnedNext?.name || tr.targetStepId}）`,
            recipientLabel: recipientOf(pinnedNext),
            payloadFlags: {
              stepId: curStep.id,
              ...(dec?.reviewInputManifestId ? { reviewInputManifestId: dec.reviewInputManifestId } : {}),
            },
          };
        } else if (nextStep) {
          acceptAction = {
            action: 'accept_frozen_review',
            label: `▶ 沿用本轮冻结评审结论，进入下一阶段（${nextStep.name}）`,
            recipientLabel: recipientOf(nextStep),
            payloadFlags: {
              stepId: curStep.id,
              ...(dec?.reviewInputManifestId ? { reviewInputManifestId: dec.reviewInputManifestId } : {}),
            },
          };
        } else {
          // Last-step review with no cached transition (legacy pause): still allow atomic settlement via `accept_frozen_review`!
          acceptAction = {
            action: 'accept_frozen_review',
            label: '✅ 沿用本轮冻结评审结论并按规则结算',
            recipientLabel: '按规则结算',
            payloadFlags: {
              stepId: curStep.id,
              ...(dec?.reviewInputManifestId ? { reviewInputManifestId: dec.reviewInputManifestId } : {}),
            },
          };
        }
      }
      return {
        pauseKind,
        needsNoteInput: true,
        primaryAction: curStep
          ? {
              action: 'start_or_resume',
              label: `↻ 重跑本阶段（${curStep.name} · ${curRecipient}）`,
              recipientLabel: curRecipient,
              targetStepId: curStep.id,
              targetStepIndex: curStepIdx,
              payloadFlags: {},
            }
          : null,
        secondaryActions: acceptAction ? [acceptAction] : [],
      };
    }

    case 'blind_review_contaminated': {
      // Explicit confirmation to discard the exact damaged/missing-manifest round and re-freeze a full fresh dual review (R1-2, R2-8, R2-11)!
      const corruptManifestId = String(run?.pauseMeta?.corruptManifestId || '').trim();
      return {
        pauseKind,
        needsNoteInput: true,
        primaryAction: curStep
          ? {
              action: 'start_or_resume',
              label: `⚠️ 确认放弃受损旧轮并重跑本轮完整双审（${curStep.name}）`,
              recipientLabel: curRecipient,
              targetStepId: curStep.id,
              targetStepIndex: curStepIdx,
              payloadFlags: {
                userConfirmedRecoveryOverride: true,
                discardCorruptReviewRound: true,
                ...(corruptManifestId ? { discardManifestId: corruptManifestId } : {}),
              },
            }
          : null,
        secondaryActions: [],
      };
    }

    case 'pre_review_check_failed':
      return {
        pauseKind,
        needsNoteInput: true,
        primaryAction: curStep
          ? {
              action: 'start_or_resume',
              label: `↻ 重新运行送审前机检并送审（${curStep.name}）`,
              recipientLabel: curRecipient,
              targetStepId: curStep.id,
              targetStepIndex: curStepIdx,
              payloadFlags: {},
            }
          : null,
        secondaryActions: [
          ...(contStep
            ? [
                {
                  action: 'start_or_resume',
                  label: `🔧 交给「${contRecipient}」修复机检报错（${contStep.name}）`,
                  recipientLabel: contRecipient,
                  targetStepId: contStep.id,
                  targetStepIndex: contStepIndex,
                  payloadFlags: {},
                },
              ]
            : []),
          ...(curStep
            ? [
                {
                  action: 'start_or_resume',
                  label: '⏭ 跳过本次机检，直接送审',
                  recipientLabel: curRecipient,
                  targetStepId: curStep.id,
                  targetStepIndex: curStepIdx,
                  payloadFlags: { skipPreReviewCheckOnce: true },
                },
              ]
            : []),
        ],
      };

    case 'anti_patch_self_check_failed':
      return {
        pauseKind,
        needsNoteInput: true,
        primaryAction: curStep
          ? {
              action: 'start_or_resume',
              label: `↻ 重跑本阶段（${curStep.name} · ${curRecipient}）`,
              recipientLabel: curRecipient,
              targetStepId: curStep.id,
              targetStepIndex: curStepIdx,
              payloadFlags: {},
            }
          : null,
        secondaryActions: execContStep
          ? [
              {
                action: 'start_or_resume',
                label: `⏭ 忽略警告继续下一阶段（${execContStep.name}）`,
                recipientLabel: recipientOf(execContStep),
                targetStepId: execContStep.id,
                targetStepIndex: execContStepIndex,
                payloadFlags: {},
              },
            ]
          : [],
      };

    case 'custom_loop_max_reached': {
      const passTargetId =
        curStep?.kind === 'parallel_review' && curStep?.onPass?.startsWith('goto:')
          ? curStep.onPass.slice(5).trim()
          : '';
      const passTargetIdx = passTargetId ? steps.findIndex((s) => s.id === passTargetId) : -1;
      const forwardStep =
        passTargetIdx >= 0 && steps[passTargetIdx]?.id !== curStep?.id
          ? steps[passTargetIdx]
          : contStep && contStep.id !== curStep?.id
            ? contStep
            : null;
      const forwardIdx = forwardStep ? steps.findIndex((s) => s.id === forwardStep.id) : -1;
      return {
        pauseKind,
        needsNoteInput: true,
        primaryAction: curStep
          ? {
              action: 'start_or_resume',
              label: `↻ 重置计数并继续本阶段（${curStep.name} · ${curRecipient}）`,
              recipientLabel: curRecipient,
              targetStepId: curStep.id,
              targetStepIndex: curStepIdx,
              payloadFlags: {},
            }
          : null,
        secondaryActions: forwardStep
          ? [
              {
                action: 'start_or_resume',
                label: `⏭ 跳过循环，直接进入「${forwardStep.name}」`,
                recipientLabel: recipientOf(forwardStep),
                targetStepId: forwardStep.id,
                targetStepIndex: forwardIdx,
                payloadFlags: {},
              },
            ]
          : [],
      };
    }

    case 'review_no_next_step':
    case 'invalid_receipt_readonly':
    default:
      return {
        pauseKind,
        needsNoteInput: true,
        primaryAction: curStep
          ? {
              action: 'start_or_resume',
              label: `↻ 重跑本阶段（${curStep.name} · ${curRecipient}）`,
              recipientLabel: curRecipient,
              targetStepId: curStep.id,
              targetStepIndex: curStepIdx,
              payloadFlags: {},
            }
          : null,
        secondaryActions: [],
      };
  }
}
