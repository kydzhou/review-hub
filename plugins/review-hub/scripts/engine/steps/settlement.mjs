import fs from 'node:fs/promises';
import path from 'node:path';
import { ensureDir, getRunArtifactsDir } from '../../paths.mjs';
import {
  evaluateBackEdgeLoopLimit,
  evaluateTriageStep,
  evaluateExecuteStep,
  evaluateDesignerEscalationStep,
  buildPauseActionSpec,
  evaluateReceiptRepairEligibility,
  buildClosingAuditSummaryMarkdown,
} from '../receipts-and-routing.mjs';

// =============================================================================
// Closing Summary, Post-Commit Outbox, Settlement Guard & Shared Step Settlement
// =============================================================================

class SettlementStepMixin {
  /**
   * 0-token best-effort closing audit summary writer:
   * Persists `<runArtifactsDir>/closing-audit-summary.md` whenever a run transitions to `completed`,
   * without mutating `run.version` or ever failing settlement on disk IO issues.
   */
  async _writeClosingAuditSummaryBestEffort(run) {
    if (!run || run.status !== 'completed' || !run.id) return '';
    try {
      const artifactsRoot = getRunArtifactsDir(run.workspacePath, run.id, this.runtimePaths);
      await ensureDir(artifactsRoot);
      const outPath = path.join(artifactsRoot, 'closing-audit-summary.md');
      const md = buildClosingAuditSummaryMarkdown(run);
      await fs.writeFile(outPath, md, 'utf8');
      return outPath;
    } catch {
      return '';
    }
  }

  /**
   * Single authoritative post-commit outbox registrar called INSIDE the same atomic `mutateRun`
   * that commits `run.history` + step transition (R2-1, R2-6):
   * Guarantees that even an immediate crash/restart before the first derived write leaves every
   * expected Zone-C public copy & ledger mark durably recorded for idempotent retry!
   */
  _registerPostCommitOutboxInMutation(cur, { ledgerItems = [], publicCopyItems = [] } = {}) {
    if (Array.isArray(publicCopyItems) && publicCopyItems.length > 0) {
      const existing = Array.isArray(cur.pendingPublicCopies) ? cur.pendingPublicCopies : [];
      const byKey = new Map(existing.map((x) => [`${x.manifestId}:${x.pid}`, x]));
      for (const item of publicCopyItems) {
        if (!item?.manifestId || !item?.pid) continue;
        byKey.set(`${item.manifestId}:${item.pid}`, item);
      }
      cur.pendingPublicCopies = Array.from(byKey.values());
    }
    if (Array.isArray(ledgerItems) && ledgerItems.length > 0) {
      const existingL = Array.isArray(cur.pendingLedgerSettlements) ? cur.pendingLedgerSettlements : [];
      const byLKey = new Map(
        existingL.map((x) => [`${x.executionId}:${x.stepId}:${x.stepRunCount || 1}:${x.pid}`, x]),
      );
      for (const item of ledgerItems) {
        if (!item?.executionId || !item?.stepId || !item?.pid) continue;
        const key = `${item.executionId}:${item.stepId}:${item.stepRunCount || 1}:${item.pid}`;
        byLKey.set(key, item);
      }
      cur.pendingLedgerSettlements = Array.from(byLKey.values());
    }
  }

  /**
   * Single authoritative post-commit outbox drainer shared by ALL step kinds
   * (`parallel_review`, `triage`, `execute`, `handoff`, and `completeReceiptOnly`, R2-1, R2-6):
   * NEVER throws back to `executeWorkflow` — any EBUSY/IO failure keeps the already-committed run
   * intact (e.g. `completed`) and leaves the failed derived items queued with `lastError` for retry!
   */
  async _drainPostCommitOutbox(
    runId,
    { ledgerItems = [], publicCopyItems = [], inlineRepliesByKey = null, lockToken = null } = {},
  ) {
    const settledLedgerKeys = new Set();
    const failedLedgerErrors = new Map();
    for (const item of ledgerItems || []) {
      const k = `${item.executionId}:${item.stepId}:${item.stepRunCount || 1}:${item.pid}`;
      try {
        await this.store.writeAttemptLedger(runId, item.executionId, item.stepId, item.stepRunCount || 1, item.pid, {
          settlementState: 'committed_to_history',
          ...(item.committedAt ? { committedAt: item.committedAt } : {}),
          ...(item.repairedByAttemptId ? { repairedByAttemptId: item.repairedByAttemptId } : {}),
        });
        settledLedgerKeys.add(k);
      } catch (err) {
        failedLedgerErrors.set(k, err?.code || err?.message || 'LEDGER_WRITE_ERROR');
      }
    }

    const succeededCopyKeys = new Set();
    const failedCopyErrors = new Map();
    for (const item of publicCopyItems || []) {
      const k = `${item.manifestId}:${item.pid}`;
      const text = inlineRepliesByKey instanceof Map ? inlineRepliesByKey.get(k) : '';
      try {
        if (!text) throw new Error('MISSING_INLINE_REPLY');
        await ensureDir(path.dirname(item.targetPath));
        await fs.writeFile(item.targetPath, text, 'utf8');
        succeededCopyKeys.add(k);
      } catch (err) {
        failedCopyErrors.set(k, err?.code || err?.message || 'WRITE_ERROR');
      }
    }

    let updatedRun = null;
    if (
      settledLedgerKeys.size > 0 ||
      succeededCopyKeys.size > 0 ||
      failedLedgerErrors.size > 0 ||
      failedCopyErrors.size > 0
    ) {
      const nowIso = new Date().toISOString();
      updatedRun = await this.store
        .mutateRun(
          runId,
          (cur) => {
            if (settledLedgerKeys.size > 0 || failedLedgerErrors.size > 0) {
              cur.pendingLedgerSettlements = (cur.pendingLedgerSettlements || [])
                .filter((p) => !settledLedgerKeys.has(`${p.executionId}:${p.stepId}:${p.stepRunCount || 1}:${p.pid}`))
                .map((p) => {
                  const k = `${p.executionId}:${p.stepId}:${p.stepRunCount || 1}:${p.pid}`;
                  return failedLedgerErrors.has(k)
                    ? { ...p, lastError: failedLedgerErrors.get(k), lastRetryAt: nowIso }
                    : p;
                });
            }
            if (succeededCopyKeys.size > 0 || failedCopyErrors.size > 0) {
              cur.pendingPublicCopies = (cur.pendingPublicCopies || [])
                .filter((p) => !succeededCopyKeys.has(`${p.manifestId}:${p.pid}`))
                .map((p) => {
                  const k = `${p.manifestId}:${p.pid}`;
                  return failedCopyErrors.has(k)
                    ? { ...p, lastError: failedCopyErrors.get(k), lastRetryAt: nowIso }
                    : p;
                });
            }
            if (failedCopyErrors.size > 0) {
              const summary = Array.from(failedCopyErrors.entries())
                .map(([k, err]) => `${k.split(':').slice(1).join(':')}:${err}`)
                .join('、');
              cur.logs = [
                ...(cur.logs || []).slice(-80),
                {
                  at: nowIso,
                  text: `⚠️ 阶段结论已正式提交，但 ${failedCopyErrors.size} 份公开答卷副本写入失败（${summary}），已保留待补写项，无需重跑`,
                },
              ];
            }
            if (failedLedgerErrors.size > 0) {
              cur.logs = [
                ...(cur.logs || []).slice(-80),
                {
                  at: nowIso,
                  text: `⚠️ 阶段结论已正式提交，但 ${failedLedgerErrors.size} 条结案账本落盘失败，已保留幂等补账待办，不影响已完成状态`,
                },
              ];
            }
          },
          lockToken ? { lockToken } : {},
        )
        .catch(() => null);
    }

    return {
      ok: failedLedgerErrors.size === 0 && failedCopyErrors.size === 0,
      written: succeededCopyKeys.size,
      settledLedgers: settledLedgerKeys.size,
      run: updatedRun,
    };
  }

  /**
   * Single authoritative lock-held settlement guard (R2-1):
   * Ensures `stop_run` and step settlement are strictly mutually exclusive under `mutateRun`:
   * whichever commits first (`paused_interrupted` vs `completed`/step advance) wins atomically!
   */
  _canCommitExecutionSettlement(cur, executionId = '', { fromReceiptRepair = false } = {}) {
    if (fromReceiptRepair) return true;
    if (!cur) return false;
    const isRunningNow = cur.status === 'running' || String(cur.status || '').startsWith('running_');
    if (!isRunningNow) return false;
    if (executionId && cur.activeExecutionId !== executionId) return false;
    return true;
  }

  /**
   * Shared single-entry step settlement & state-machine transition (R1-2, R1-4, R2-1, R2-17):
   * Used by BOTH normal triage/execute completion AND `completeReceiptOnly`!
   * Enforces step-ID match, idempotency on `sourceAttempt.attemptId`, central `maxLoops` check,
   * and atomic outbox registration + safe post-commit ledger drain!
   */
  async _settleStepReceipt(
    runId,
    {
      stepIdx,
      expectedStepId = '',
      expectedVersion = null,
      pid,
      ep,
      sourceAttempt,
      repairedByAttemptId = null,
      preParsed,
      replyText,
      expectedIssueIds = null,
      lockToken = null,
      executionId = '',
      fromReceiptRepair = false,
      userDecisionNote = '',
      noteAlreadyPersisted = false,
      isDesignerEscalation = false,
      escalation = null,
    },
  ) {
    let transition = null;
    let alreadyCommittedIdempotent = false;
    let skippedDueToInterrupt = false;
    let outboxLedgerItems = [];
    const updated = await this.store.mutateRun(
      runId,
      (cur) => {
        const nowIso = new Date().toISOString();
        outboxLedgerItems = [];
        skippedDueToInterrupt = false;
        if (!this._canCommitExecutionSettlement(cur, executionId, { fromReceiptRepair })) {
          skippedDueToInterrupt = true;
          return;
        }
        // Authoritative idempotency check inside commit lock (R2-17)!
        const existingHist = sourceAttempt?.attemptId
          ? (cur.history || []).find(
              (h) => h.sourceAttemptId === sourceAttempt.attemptId || h.repairedFromAttemptId === sourceAttempt.attemptId,
            )
          : null;
        if (existingHist) {
          alreadyCommittedIdempotent = true;
          if (sourceAttempt?.executionId && sourceAttempt?.stepId && sourceAttempt?.participantId) {
            const item = {
              manifestId: '',
              executionId: sourceAttempt.executionId,
              stepId: sourceAttempt.stepId,
              stepRunCount: sourceAttempt.stepRunCount || 1,
              pid: sourceAttempt.participantId,
              committedAt: existingHist.completedAt || nowIso,
              ...(repairedByAttemptId ? { repairedByAttemptId } : {}),
              recordedAt: nowIso,
            };
            outboxLedgerItems = [item];
            this._registerPostCommitOutboxInMutation(cur, { ledgerItems: outboxLedgerItems });
          }
          return;
        }

        const resolvedIdx = expectedStepId
          ? cur.steps.findIndex((s) => s.id === expectedStepId)
          : stepIdx;
        if (resolvedIdx < 0 || !cur.steps[resolvedIdx]) {
          throw new Error(`待结算阶段不存在或已被移除：${expectedStepId || stepIdx}`);
        }
        if (fromReceiptRepair || repairedByAttemptId) {
          if (cur.currentStepIndex !== resolvedIdx) {
            throw new Error('当前工单步骤位置已变化，拒绝把回执落到错位阶段');
          }
          if (sourceAttempt?.executionStopState !== 'confirmed_stopped') {
            throw new Error('原回合停机状态尚未证实，拒绝通过补录回执结案');
          }
          const curStepObj = cur.steps[resolvedIdx];
          const elig = evaluateReceiptRepairEligibility({
            step: curStepObj,
            attempt: sourceAttempt
              ? { ...sourceAttempt, participantId: sourceAttempt.participantId || pid || '' }
              : null,
            sourceAttemptId: sourceAttempt?.attemptId || '',
            sourceAttemptStepKind: sourceAttempt?.stepKind || '',
            sourceAttemptParticipantId: sourceAttempt?.participantId || pid || '',
            hasWorkCompletedEvidence: sourceAttempt?.workCompletedEvidence === true,
            parsedReceipt: preParsed?.parsed || null,
            pendingDesignerEscalation: cur.pendingDesignerEscalation || null,
          });
          if (!elig.ok) {
            throw new Error(elig.reason);
          }
        }

        const step = cur.steps[resolvedIdx];
        const nextStep = cur.steps[resolvedIdx + 1] || null;
        const needExtractInvariants = !cur.invariantsLocked && (!cur.invariants || cur.invariants.length === 0);

        transition = isDesignerEscalation
          ? evaluateDesignerEscalationStep({
              step,
              nextStep,
              escalation: escalation || cur.pendingDesignerEscalation || null,
              rawReply: replyText,
              preParsed,
              effectiveWritePolicy: sourceAttempt?.effectiveWritePolicy || step.writePolicy,
            })
          : step.kind === 'triage'
            ? evaluateTriageStep({
                step,
                nextStep,
                allSteps: cur.steps,
                rawReply: replyText,
                preParsed,
                expectedIssueIds,
                effectiveWritePolicy: sourceAttempt?.effectiveWritePolicy || step.writePolicy,
              })
            : evaluateExecuteStep({
                step,
                run: cur,
                pid,
                rawReply: replyText,
                preParsed,
                effectiveWritePolicy: sourceAttempt?.effectiveWritePolicy || step.writePolicy,
              });

        if (needExtractInvariants && transition.extractedInvariants?.length > 0) {
          cur.invariants = transition.extractedInvariants;
          cur.logs = [
            ...(cur.logs || []).slice(-80),
            { at: new Date().toISOString(), text: `📌 已自动提炼 ${cur.invariants.length} 条架构不变量写入工单` },
          ];
        }

        const isInvalidReceipt =
          transition.pauseKind === 'invalid_receipt_writable' || transition.pauseKind === 'invalid_receipt_readonly';

        const cleanRepairNote = fromReceiptRepair && !noteAlreadyPersisted ? String(userDecisionNote || '').trim() : '';
        if (cleanRepairNote) {
          cur.userDecisions = [
            ...(cur.userDecisions || []),
            {
              at: new Date().toISOString(),
              stepId: step.id,
              stepName: step.name,
              note: cleanRepairNote,
            },
          ];
        }

        if (!isInvalidReceipt) {
          const seq = (cur.history?.length || 0) + 1;
          cur.history = [
            ...(cur.history || []),
            {
              seq,
              stepId: step.id,
              stepName: step.name,
              kind: isDesignerEscalation ? 'designer_escalation' : step.kind,
              writePolicy: step.writePolicy,
              participantId: pid,
              participantLabel: ep.label,
              iteration: step.runCount,
              completedAt: nowIso,
              parsed: transition.parsed,
              replyText,
              rawPreview: String(replyText || '').slice(0, 1200),
              summary: transition.parsed?.summary || String(replyText || '').slice(0, 200),
              ...(transition.action === 'escalate_to_designer' ? { escalatedToDesigner: true } : {}),
              ...(sourceAttempt?.attemptId ? { sourceAttemptId: sourceAttempt.attemptId } : {}),
              ...(fromReceiptRepair ? { repairedFromAttemptId: sourceAttempt?.attemptId || '' } : {}),
            },
          ];
          if (sourceAttempt?.executionId && sourceAttempt?.stepId && sourceAttempt?.participantId) {
            const item = {
              manifestId: '',
              executionId: sourceAttempt.executionId,
              stepId: sourceAttempt.stepId,
              stepRunCount: sourceAttempt.stepRunCount || 1,
              pid: sourceAttempt.participantId,
              committedAt: nowIso,
              ...(repairedByAttemptId ? { repairedByAttemptId } : {}),
              recordedAt: nowIso,
            };
            outboxLedgerItems = [item];
            this._registerPostCommitOutboxInMutation(cur, { ledgerItems: outboxLedgerItems });
          }
        }

        if (transition.action === 'escalate_to_designer') {
          step.escalationLoopCount = (Number(step.escalationLoopCount) || 0) + 1;
          const designerPid = transition.designerPid || 'designer';
          const designerLabel = cur.participants?.[designerPid]?.label || designerPid;
          cur.pendingDesignerEscalation = {
            stepId: step.id,
            stepIndex: resolvedIdx,
            stepName: step.name,
            implementerPid: pid,
            implementerLabel: ep.label,
            designerPid,
            kind: transition.escalationKind || 'implementer_needs_decision',
            reason: transition.escalationReason || '',
            summary: transition.parsed?.summary || '',
            notes: transition.parsed?.anti_patch_self_check?.notes || '',
            decisionQuestions: transition.decisionQuestions || [],
            sourceAttemptId: sourceAttempt?.attemptId || '',
            createdAt: nowIso,
            loopCount: step.escalationLoopCount,
            awaitingUserDecision: false,
          };
          cur.currentStepIndex = resolvedIdx;
          cur.pauseMeta = null;
          cur.pauseResumeStepId = '';
          cur.pauseActionSpec = null;
          cur.logs = [
            ...(cur.logs || []).slice(-80),
            {
              at: nowIso,
              text: `📨 实施方「${ep.label}」在「${step.name}」上报阻断/待核实项，已自动转交设计统筹「${designerLabel}」核实处置（不打扰用户）`,
            },
          ];
          if (!cur.autoFlow) {
            step.status = 'paused';
            cur.status = 'paused_step';
            cur.activeExecutionId = null;
            cur.pauseKind = 'step';
            cur.pauseReason = `单步模式暂停：实施方「${ep.label}」已上报待核实项，下一步将交由设计统筹「${designerLabel}」核实定调`;
            cur.pauseDetails = '点击「继续执行」后将由设计统筹核实并决定放行、退回实施或向你请示。';
            cur.statusMessage = cur.pauseReason;
          } else if (fromReceiptRepair) {
            cur.status = 'paused_step';
            cur.activeExecutionId = null;
            cur.pauseKind = 'step';
            cur.pauseReason = `已补录回执并自动转交设计统筹「${designerLabel}」核实，待续跑...`;
            cur.pauseDetails = '';
            cur.statusMessage = cur.pauseReason;
          } else {
            cur.pauseKind = '';
            cur.pauseReason = '';
            cur.pauseDetails = '';
            cur.statusMessage = `📨 实施方上报待核实项，正在自动转交设计统筹「${designerLabel}」核实处置...`;
          }
          return;
        }

        if (transition.action === 'return_to_implementer') {
          cur.pendingDesignerEscalation = null;
          cur.currentStepIndex = resolvedIdx;
          cur.pauseMeta = null;
          cur.pauseResumeStepId = '';
          cur.pauseActionSpec = null;
          const dirCount = Array.isArray(transition.fixDirectives) ? transition.fixDirectives.length : 0;
          cur.logs = [
            ...(cur.logs || []).slice(-80),
            {
              at: nowIso,
              text: `↩️ 设计统筹「${ep.label}」已完成核实，已下发 ${dirCount} 条返修指令自动退回实施方执行「${step.name}」`,
            },
          ];
          if (!cur.autoFlow) {
            step.status = 'paused';
            cur.status = 'paused_step';
            cur.activeExecutionId = null;
            cur.pauseKind = 'step';
            cur.pauseReason = `单步模式暂停：设计统筹「${ep.label}」已下发返修指令，下一步将退回实施方重跑「${step.name}」`;
            cur.pauseDetails = '点击「继续执行」将自动把设计统筹的返修指令派发给实施方。';
            cur.statusMessage = cur.pauseReason;
          } else if (fromReceiptRepair) {
            step.status = 'pending';
            cur.status = 'paused_step';
            cur.activeExecutionId = null;
            cur.pauseKind = 'step';
            cur.pauseReason = `已补录设计核实回执，待自动退回实施方执行「${step.name}」`;
            cur.pauseDetails = '';
            cur.statusMessage = cur.pauseReason;
          } else {
            step.status = 'pending';
            cur.pauseKind = '';
            cur.pauseReason = '';
            cur.pauseDetails = '';
            cur.statusMessage = `↩️ 设计统筹已下发返修指令，正在自动退回实施方执行「${step.name}」...`;
          }
          return;
        }

        if (transition.action === 'pause_for_user') {
          if (isDesignerEscalation && transition.pauseKind === 'designer_escalation_needs_user') {
            const baseEsc = cur.pendingDesignerEscalation || escalation || { stepId: step.id, designerPid: pid };
            if (transition.loopCapReached) {
              step.escalationLoopCount = 0;
            }
            cur.pendingDesignerEscalation = {
              ...baseEsc,
              awaitingUserDecision: true,
              loopCapReached: Boolean(transition.loopCapReached),
              lastDesignerSummary: transition.parsed?.summary || '',
              lastDecisionQuestions: transition.decisionQuestions || [],
            };
          }
          step.status = 'paused';
          cur.status = 'paused_for_user';
          cur.activeExecutionId = null;
          cur.pauseKind = transition.pauseKind || 'generic';
          cur.pauseReason = transition.pauseReason || `阶段「${step.name}」暂停等待你裁决`;
          cur.pauseDetails =
            transition.details ||
            (transition.decisionQuestions?.length ? transition.decisionQuestions.join('\n') : '');
          cur.pauseResumeStepId = transition.continueTargetStepId || '';
          cur.pauseActionSpec = buildPauseActionSpec(cur, {
            pauseKind: cur.pauseKind,
            curStepIdx: resolvedIdx,
            continueTargetStepId: cur.pauseResumeStepId,
            sourceAttempt: sourceAttempt || null,
            sourceAttemptId: sourceAttempt?.attemptId || '',
            sourceAttemptStepId: sourceAttempt?.stepId || step.id,
            sourceAttemptStepKind: sourceAttempt?.stepKind || (isDesignerEscalation ? 'designer_escalation' : step.kind),
            sourceAttemptParticipantId: sourceAttempt?.participantId || pid || '',
            hasWorkCompletedEvidence: sourceAttempt?.workCompletedEvidence !== false,
          });
          cur.statusMessage = cur.pauseReason;
          cur.logs = [...(cur.logs || []).slice(-80), { at: new Date().toISOString(), text: `⏸ 暂停：${cur.pauseReason}` }];
          return;
        }

        step.escalationLoopCount = 0;
        if (isDesignerEscalation) {
          cur.pendingDesignerEscalation = null;
          cur.logs = [
            ...(cur.logs || []).slice(-80),
            { at: nowIso, text: `✅ 设计统筹「${ep.label}」核实放行「${step.name}」，继续推进下一阶段` },
          ];
        }
        step.status = transition.passed ? 'passed' : 'done';
        let targetIdx = resolvedIdx + 1;
        if (transition.action === 'goto' && transition.targetStepId) {
          targetIdx = cur.steps.findIndex((s) => s.id === transition.targetStepId);
          if (targetIdx < 0) throw new Error(`跳转目标阶段不存在：${transition.targetStepId}`);
          if (transition.skippedStepId) {
            const skipTarget = cur.steps.find((s) => s.id === transition.skippedStepId);
            if (skipTarget) skipTarget.status = 'skipped';
          }
        }
        cur.currentStepIndex = targetIdx;

        // Central back-edge maxLoops guard (also protects `completeReceiptOnly` loops! R1-4)
        if (targetIdx <= resolvedIdx && cur.steps[targetIdx]) {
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
            return;
          }
        }

        if (cur.currentStepIndex >= cur.steps.length) {
          cur.status = 'completed';
          cur.activeExecutionId = null;
          cur.pauseKind = '';
          cur.pauseMeta = null;
          cur.pauseReason = '工作流所有阶段已执行完毕';
          cur.pauseDetails = '';
          cur.pauseActionSpec = null;
          cur.statusMessage = cur.pauseReason;
        } else if (!cur.autoFlow) {
          const ns = cur.steps[cur.currentStepIndex];
          cur.status = 'paused_step';
          cur.activeExecutionId = null;
          cur.pauseKind = 'step';
          cur.pauseMeta = null;
          cur.pauseReason = `单步模式暂停：已完成「${step.name}」，下一步将执行「${ns.name}」`;
          cur.pauseDetails = '你可直接点「继续执行」，或趁暂停调整后续阶段顺序与槽位。';
          cur.pauseActionSpec = null;
          cur.statusMessage = cur.pauseReason;
        } else if (fromReceiptRepair) {
          // Keep status safely in `paused_step` until `executeWorkflow` acquires `runLock` & claims `running` (R1-6)!
          const ns = cur.steps[cur.currentStepIndex];
          cur.status = 'paused_step';
          cur.activeExecutionId = null;
          cur.pauseKind = 'step';
          cur.pauseMeta = null;
          cur.pauseReason = ns ? `已补录回执，待续跑下一阶段「${ns.name}」` : '已补录回执';
          cur.pauseDetails = '';
          cur.pauseActionSpec = null;
          cur.statusMessage = cur.pauseReason;
        } else {
          cur.pauseMeta = null;
        }
      },
      { expectedVersion, lockToken },
    );

    if (skippedDueToInterrupt) {
      return updated;
    }

    let finalSettled = updated;
    if (outboxLedgerItems.length > 0) {
      const drainRes = await this._drainPostCommitOutbox(runId, {
        ledgerItems: outboxLedgerItems,
        lockToken,
      });
      if (drainRes?.run) finalSettled = drainRes.run;
    }

    if (finalSettled?.status === 'completed') {
      await this._writeClosingAuditSummaryBestEffort(finalSettled);
    }

    return finalSettled;
  }
}

export function applySettlementStepMethods(TargetClass) {
  const descs = Object.getOwnPropertyDescriptors(SettlementStepMixin.prototype);
  delete descs.constructor;
  Object.defineProperties(TargetClass.prototype, descs);
}
