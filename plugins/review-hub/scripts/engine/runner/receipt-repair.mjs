import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureDir, getRunArtifactsDir } from '../../paths.mjs';
import { analyzeWorkspaceImpact } from '../../coupling.mjs';
import { parseReviewHubJson, buildReceiptRepairPrompt } from '../../prompts.mjs';
import { acquireAtomicLock, releaseAtomicLock, takeoverDeadLock } from '../locks.mjs';
import { resolveEffectiveWritePolicy } from '../schema-and-policy.mjs';
import {
  validateStructuredReceipt,
  readStructuredResult,
  isReadonlyReceiptRepairAttempt,
  reconcileRepairedReceiptWithOriginal,
  evaluateReceiptRepairEligibility,
} from '../receipts-and-routing.mjs';

// =============================================================================
// Unified Automatic & Manual Read-Only Receipt Repair Domain
// =============================================================================

class WritableReceiptRepairMixin {
  /**
   * Single authoritative attempt eligibility & stop-state verifier shared identically by
   * BOTH manual `completeReceiptOnly` AND automatic `_tryAutoRepairWritableReceipt`!
   */
  async _verifyAttemptEligibleForReceiptRepair(run, step, sourceAttempt, { pid = '', parsedReceipt = null } = {}) {
    if (!sourceAttempt) {
      return { ok: false, code: 'missing_attempt', reason: '未找到对应的待补录尝试记录', attempt: null };
    }
    if (sourceAttempt.runId !== run.id || sourceAttempt.stepId !== step.id) {
      return { ok: false, code: 'step_mismatch', reason: '补录请求与当前工单阶段不匹配', attempt: sourceAttempt };
    }
    if (
      sourceAttempt.settlementState === 'committed_to_history' ||
      (run.history || []).some(
        (h) => h.sourceAttemptId === sourceAttempt.attemptId || h.repairedFromAttemptId === sourceAttempt.attemptId,
      )
    ) {
      return { ok: false, code: 'already_settled', reason: '该尝试已结算入历史，无需重复补录', attempt: sourceAttempt };
    }

    const reconciled = await this._reconcileAttemptStopState(run, sourceAttempt);
    if (reconciled.executionStopState !== 'confirmed_stopped') {
      return {
        ok: false,
        code: 'stop_unverified',
        reason: '原回合停机状态尚未证实，请先核查停机后再补录回执',
        attempt: reconciled,
      };
    }

    const effPid = pid || reconciled.participantId || step.participants?.[0] || '';
    const elig = evaluateReceiptRepairEligibility({
      step,
      attempt: { ...reconciled, participantId: effPid },
      parsedReceipt,
      pendingDesignerEscalation: run?.pendingDesignerEscalation || null,
    });
    if (!elig.ok) {
      return { ok: false, code: 'not_eligible', reason: elig.reason, attempt: reconciled };
    }

    return { ok: true, attempt: reconciled, pid: effPid };
  }

  /**
   * Single shared strictly read-only ephemeral auto-repair helper for completed `triage` / `execute` turns
   * whose JSON receipt is missing or malformed:
   *  - Shares `_verifyAttemptEligibleForReceiptRepair` (stop proof + completion evidence) with manual `completeReceiptOnly`
   *  - Uses unified `repair-auto-*` / `stepKind: 'receipt_repair'` ledger & `resolveEffectiveWritePolicy(..., { attemptKind: 'receipt_repair' })`
   *  - Preserves original partial receipt decisions via `buildReceiptRepairPrompt` + `reconcileRepairedReceiptWithOriginal`
   *  - NEVER re-runs writable edits or overwrites D/A's bound `sessionId` or original reply text!
   */
  async _tryAutoRepairWritableReceipt(
    run,
    step,
    {
      pid,
      ep,
      sourceAttempt = null,
      originalPreParsed = null,
      resultFilePath = '',
      originalPromptText = '',
      originalReplyText = '',
      expectedIssueIds = null,
      validationErrors = [],
      artifactsDir = '',
      signal = null,
      lockToken = null,
      executionId = '',
      liveBuffer = null,
      defaultRunningStatusMsg = '',
      receiptStepKind = '',
    } = {},
  ) {
    const maxRepairs = Math.max(0, Number(this.maxAutoReceiptRepairs ?? 2) || 0);
    if (maxRepairs <= 0 || signal?.aborted) return { repaired: false, verifiedAttempt: sourceAttempt };
    const effectiveReceiptKind = String(receiptStepKind || step?.kind || '').trim();
    const effStepRunCount = step?.runCount || 1;

    const originalParsedReceipt =
      originalPreParsed?.parseOk && originalPreParsed.parsed && typeof originalPreParsed.parsed === 'object'
        ? originalPreParsed.parsed
        : null;

    // Shared stop-state + completion-evidence eligibility gate identical to manual `completeReceiptOnly`!
    const verify = await this._verifyAttemptEligibleForReceiptRepair(run, step, sourceAttempt, {
      pid,
      parsedReceipt: originalParsedReceipt,
    });
    if (!verify.ok) {
      await this.appendLog(
        run.id,
        `⏸️ 跳过自动回执补录（${verify.reason}），保留原尝试与安全恢复选项`,
        { lockToken },
      ).catch(() => {});
      return { repaired: false, verifiedAttempt: verify.attempt || sourceAttempt, skippedReason: verify.reason };
    }
    const verifiedAttempt = verify.attempt;

    let originalRawResultFileText = '';
    if (!originalParsedReceipt && resultFilePath) {
      originalRawResultFileText = await fs.readFile(resultFilePath, 'utf8').catch(() => '');
    }

    let workspaceDiffSummary = '';
    try {
      const impact = await analyzeWorkspaceImpact(run.workspacePath);
      if (impact?.changedFiles?.length) {
        workspaceDiffSummary = `当前工作区变更文件（${impact.changedFiles.length} 个）：${impact.changedFiles.slice(0, 20).join('、')}`;
      }
    } catch {
      // non-fatal
    }

    let currentErrors = Array.isArray(validationErrors) ? validationErrors : [];
    const repairPolicy = resolveEffectiveWritePolicy(step, ep, run, { attemptKind: 'receipt_repair' });

    for (let repairIdx = 1; repairIdx <= maxRepairs && !signal?.aborted; repairIdx++) {
      await this.appendLog(
        run.id,
        `🔄 阶段「${step.name}」已完成工作但回执格式未通过，正在自动发起只读补录（第 ${repairIdx}/${maxRepairs} 次）...`,
        { lockToken },
      ).catch(() => {});

      const repairExecId = `repair-auto-${executionId}-${repairIdx}`;
      const repairPromptFilePath = path.join(artifactsDir, `${pid}-auto-receipt-repair-${repairIdx}-prompt.md`);
      const repairReplyFilePath = path.join(artifactsDir, `${pid}-auto-receipt-repair-${repairIdx}-reply.md`);
      const repairPromptText = buildReceiptRepairPrompt({
        run,
        step,
        stepKindOverride: effectiveReceiptKind,
        originalPromptSummary: String(originalPromptText || '').slice(0, 4000),
        originalReplyText: String(originalReplyText || '').slice(0, 12_000),
        originalParsedReceipt,
        originalRawResultFileText,
        expectedIssueIds: Array.isArray(expectedIssueIds) ? expectedIssueIds : [],
        validationErrors: currentErrors,
        workspaceDiffSummary,
      });

      try {
        const repairRes = await this._runTrackedTurn(
          run,
          pid,
          ep,
          `[自动补回执#${repairIdx}] ${step.name.slice(0, 12)}`,
          {
            role: pid,
            writePolicy: repairPolicy.effectivePolicy, // Strictly 'read-only'!
            useReadonlyProfile: true,
            expectStructuredJson: true,
            resultFilePath: '', // Strictly NO file writes!
            workspacePath: run.workspacePath,
            promptText: repairPromptText,
            promptFilePath: repairPromptFilePath,
            replyFilePath: repairReplyFilePath,
            shortTitle: `[自动补回执#${repairIdx}] ${step.name.slice(0, 12)}`,
            signal,
          },
          {
            lockToken,
            liveBuffer,
            blindReviewInFlight: false,
            ephemeralSession: true,
            extraLedgerMeta: { repairedFromAttemptId: verifiedAttempt.attemptId },
            executionId: repairExecId,
            stepId: step.id,
            stepKind: 'receipt_repair',
            stepRunCount: effStepRunCount,
            defaultRunningStatusMsg,
          },
        );
        const parsed = parseReviewHubJson(repairRes.replyText || '');
        const val = parsed.parseOk
          ? validateStructuredReceipt(effectiveReceiptKind, parsed.parsed, { expectedIssueIds })
          : { valid: false, errors: ['补录回复仍缺少合法 review-hub-json 代码块'] };
        if (val.valid) {
          const fidelity = reconcileRepairedReceiptWithOriginal(effectiveReceiptKind, originalParsedReceipt, parsed.parsed);
          if (fidelity.ok) {
            return {
              repaired: true,
              verifiedAttempt,
              preParsed: { ...parsed, parsed: fidelity.receipt, source: 'auto_receipt_repair' },
              replyText: repairRes.replyText,
              repairedByAttemptId: repairRes.attemptId || `${run.id}:${repairExecId}:${step.id}:${effStepRunCount}:${pid}`,
            };
          }
          currentErrors = fidelity.errors || ['补录回执与原回执已有决定冲突'];
        } else {
          currentErrors = val.errors || [];
        }
        await this.store
          .writeAttemptLedger(run.id, repairExecId, step.id, effStepRunCount, pid, {
            settlementState: 'discarded_corrupt_round',
          })
          .catch(() => {});
      } catch (err) {
        await this.store
          .writeAttemptLedger(run.id, repairExecId, step.id, effStepRunCount, pid, {
            settlementState: 'discarded_corrupt_round',
          })
          .catch(() => {});
        if (signal?.aborted || err?.message === 'ABORTED') {
          throw err;
        }
        break;
      }
    }
    return { repaired: false, verifiedAttempt };
  }
}

class ManualReceiptRepairMixin {
  /**
   * Dedicated read-only receipt completion for writable turns whose work completed
   * but structured JSON receipt failed validation (R1-2, R1-4, R2-5, R2-17):
   *  - Acquires exclusive `run-<runId>.lock` & registers `activeControllers` (zero race with delete/resume/dup repair!)
   *  - Strictly matches `sourceAttemptId` (NEVER falls back to picking a different attempt!)
   *  - Reconciles stop state via `_reconcileAttemptStopState`, verifies `confirmed_stopped` & `workCompletedEvidence === true`
   *  - Atomically commits with `expectedVersion`, step-ID match, idempotency key (`sourceAttemptId`), and central `maxLoops` guard!
   */
  async completeReceiptOnly(
    runId,
    { expectedVersion = null, sourceAttemptId = '', userDecisionNote = '', cmdId = '', autoContinue = true, onClaimed = null } = {},
  ) {
    const repairExecId = `repair-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const runLockPath = this.store.getRunLockPath(runId);
    let runLock = await acquireAtomicLock(runLockPath, {
      owner: 'runner_receipt_repair',
      runId,
      executionId: repairExecId,
      state: 'repairing_receipt',
    });
    if (!runLock.ok && runLock.code === 'LOCKED') {
      runLock = await takeoverDeadLock(runLockPath, {
        owner: 'runner_receipt_repair',
        runId,
        executionId: repairExecId,
        state: 'repairing_receipt',
      });
    }
    if (!runLock.ok) {
      const err = new Error('该工单当前正在运行、补录或清理中，禁止并发补录回执');
      err.code = 'RUN_LOCK_ACTIVE';
      throw err;
    }

    const lockToken = runLock.lockToken;
    const ctrl = new AbortController();
    this.activeControllers.set(runId, { ctrl, executionId: repairExecId, lockToken });
    let shouldContinueWorkflow = false;
    let settledRun = null;
    let repairClaimed = false;

    try {
      const run = await this.store.getRun(runId);
      if (!run) throw new Error(`工单不存在: ${runId}`);
      if (typeof expectedVersion === 'number' && Number(run.version || 1) !== expectedVersion) {
        const verErr = new Error(`工单版本冲突（期望 v${expectedVersion}，当前 v${run.version || 1}）`);
        verErr.code = 'VERSION_CONFLICT';
        throw verErr;
      }

      const stepIdx = run.currentStepIndex || 0;
      const step = run.steps?.[stepIdx];
      if (!step || (step.kind !== 'triage' && step.kind !== 'execute')) {
        throw new Error('当前阶段不支持补录结构化回执');
      }

      const attempts = await this.store.listRunAttempts(runId);
      let targetAttempt = null;
      if (sourceAttemptId) {
        // Strict match ONLY — NEVER silently fall back to another attempt (R2-17)!
        targetAttempt = attempts.find((a) => a.attemptId === sourceAttemptId) || null;
        if (!targetAttempt) {
          throw new Error(`未找到指定的原尝试记录（${sourceAttemptId}），拒绝错选其他尝试`);
        }
      } else {
        targetAttempt =
          attempts
            .filter(
              (a) =>
                a.stepId === step.id &&
                a.settlementState !== 'committed_to_history' &&
                a.settlementState !== 'discarded_corrupt_round' &&
                !isReadonlyReceiptRepairAttempt(a),
            )
            .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0))[0] || null;
      }

      if (!targetAttempt) {
        throw new Error('未找到对应的待补录尝试记录');
      }
      let originalReplyText = '';
      if (targetAttempt.replyFilePath) {
        originalReplyText = await fs.readFile(targetAttempt.replyFilePath, 'utf8').catch(() => '');
      }
      let candidateParsed = await readStructuredResult(targetAttempt.resultFilePath || '', originalReplyText);
      const originalParsedBeforeRepair =
        candidateParsed?.parseOk && candidateParsed.parsed && typeof candidateParsed.parsed === 'object'
          ? candidateParsed.parsed
          : null;
      // Single authoritative stop-state & receipt-repair eligibility guard shared with `_tryAutoRepairWritableReceipt`!
      const verified = await this._verifyAttemptEligibleForReceiptRepair(run, step, targetAttempt, {
        parsedReceipt: originalParsedBeforeRepair,
      });
      if (!verified.ok) {
        throw new Error(verified.reason);
      }
      targetAttempt = verified.attempt;
      const pid = verified.pid;
      const ep = run.participants?.[pid];
      if (!ep) throw new Error(`槽位不存在：${pid}`);

      // Persist user's repair note under held lock BEFORE acking `onClaimed` (idempotent by `cmdId`) so a subsequent
      // Tier-2 session or validation failure NEVER loses the note after UI clears the draft (R2-11)!
      let activeRun = run;
      const cleanRepairNote = String(userDecisionNote || '').trim();
      let notePersistedEarly = false;
      if (cleanRepairNote) {
        activeRun = await this.store.mutateRun(
          runId,
          (cur) => {
            const alreadyByCmd =
              cmdId && (cur.userDecisions || []).some((d) => d?.cmdId && d.cmdId === cmdId);
            if (!alreadyByCmd) {
              cur.userDecisions = [
                ...(cur.userDecisions || []),
                {
                  at: new Date().toISOString(),
                  stepId: step.id,
                  stepName: step.name,
                  note: cleanRepairNote,
                  ...(cmdId ? { cmdId } : {}),
                },
              ];
            }
            cur.pauseMeta = {
              ...(cur.pauseMeta || {}),
              lastReceiptRepairNote: cleanRepairNote,
              ...(cmdId ? { lastReceiptRepairCmdId: cmdId } : {}),
            };
          },
          { expectedVersion, lockToken },
        );
        notePersistedEarly = true;
      }
      const effectiveRepairNote = cleanRepairNote || String(activeRun.pauseMeta?.lastReceiptRepairNote || '').trim();

      // Notify caller (orchestrator) that eligibility, note persistence & lock claim succeeded cleanly before slow Tier 2 model turn!
      await onClaimed?.({ runId, version: activeRun.version, sourceAttemptId: targetAttempt.attemptId });
      repairClaimed = true;

      const isDesignerEscalation = Boolean(
        step.kind === 'execute' &&
          targetAttempt.stepKind === 'designer_escalation' &&
          activeRun.pendingDesignerEscalation?.stepId === step.id &&
          pid === (activeRun.pendingDesignerEscalation.designerPid || 'designer'),
      );
      const receiptStepKind = isDesignerEscalation ? 'designer_escalation' : step.kind;
      const lastReview = receiptStepKind === 'triage' ? this.findLatestHistoryByKind(activeRun, ['parallel_review']) : null;
      const expectedIssueIds =
        receiptStepKind === 'triage'
          ? (lastReview?.reviewers || []).flatMap((r) => (r.issues || []).map((i) => i.id))
          : null;

      let check = candidateParsed.parseOk
        ? validateStructuredReceipt(receiptStepKind, candidateParsed.parsed, { expectedIssueIds })
        : { valid: false };

      let repairedByAttemptId = null;

      // Tier 2: Strict host-enforced read-only `ephemeralSession: true` sub-attempt
      if (!check.valid) {
        const repairDir = path.join(getRunArtifactsDir(activeRun.workspacePath, activeRun.id, this.runtimePaths), repairExecId);
        await ensureDir(repairDir);
        const repairPromptPath = path.join(repairDir, `${pid}-receipt-repair-prompt.md`);
        const repairReplyPath = path.join(repairDir, `${pid}-receipt-repair-reply.md`);
        let originalRawResultFileText = '';
        if (!originalParsedBeforeRepair && targetAttempt.resultFilePath) {
          originalRawResultFileText = await fs.readFile(targetAttempt.resultFilePath, 'utf8').catch(() => '');
        }

        const diffImpact = await analyzeWorkspaceImpact(activeRun.workspacePath).catch(() => null);
        const repairPrompt = buildReceiptRepairPrompt({
          run: activeRun,
          step,
          stepKindOverride: receiptStepKind,
          originalPromptSummary: step.instructions || activeRun.goal || '',
          originalReplyText,
          originalParsedReceipt: originalParsedBeforeRepair,
          originalRawResultFileText,
          expectedIssueIds: expectedIssueIds || [],
          validationErrors: check?.errors || [],
          workspaceDiffSummary: diffImpact?.markdown || '',
          userDecisionNote: effectiveRepairNote,
        });

        const policy = resolveEffectiveWritePolicy(step, ep, activeRun, { attemptKind: 'receipt_repair' });
        const repairRes = await this._runTrackedTurn(
          activeRun,
          pid,
          ep,
          `[只读补回执] ${activeRun.title.slice(0, 18)}`,
          {
            role: pid,
            writePolicy: policy.effectivePolicy, // Strictly 'read-only'!
            useReadonlyProfile: true,
            expectStructuredJson: true,
            resultFilePath: '', // Strictly NO file writes!
            workspacePath: activeRun.workspacePath,
            promptText: repairPrompt,
            promptFilePath: repairPromptPath,
            replyFilePath: repairReplyPath,
            shortTitle: `[只读补回执] ${activeRun.title.slice(0, 18)}`,
            signal: ctrl.signal,
          },
          {
            lockToken,
            ephemeralSession: true, // NEVER overwrites `participants[pid].sessionId`!
            extraLedgerMeta: { repairedFromAttemptId: targetAttempt.attemptId },
            executionId: repairExecId,
            stepId: step.id,
            stepKind: 'receipt_repair',
            stepRunCount: step.runCount || 1,
          },
        );
        repairedByAttemptId = repairRes.attemptId;
        candidateParsed = parseReviewHubJson(repairRes.replyText);
        check = candidateParsed.parseOk
          ? validateStructuredReceipt(receiptStepKind, candidateParsed.parsed, { expectedIssueIds })
          : { valid: false, errors: ['只读补录仍未产出合法回执'] };
        if (!check.valid) {
          await this.store
            .writeAttemptLedger(runId, repairExecId, step.id, step.runCount || 1, pid, {
              settlementState: 'discarded_corrupt_round',
            })
            .catch(() => {});
          throw new Error(`只读回执补录校验仍未通过：${(check.errors || []).join('；')}`);
        }
        const fidelity = reconcileRepairedReceiptWithOriginal(
          receiptStepKind,
          originalParsedBeforeRepair,
          candidateParsed.parsed,
        );
        if (!fidelity.ok) {
          await this.store
            .writeAttemptLedger(runId, repairExecId, step.id, step.runCount || 1, pid, {
              settlementState: 'discarded_corrupt_round',
            })
            .catch(() => {});
          throw new Error(`只读回执补录与原回执决定冲突：${(fidelity.errors || []).join('；')}`);
        }
        candidateParsed = { ...candidateParsed, parsed: fidelity.receipt };
      }

      // Shared atomic settlement inside commit lock with idempotency key & step-ID verification!
      settledRun = await this._settleStepReceipt(runId, {
        stepIdx,
        expectedStepId: step.id,
        expectedVersion: repairedByAttemptId || notePersistedEarly ? null : expectedVersion,
        pid,
        ep,
        sourceAttempt: targetAttempt,
        repairedByAttemptId,
        preParsed: candidateParsed,
        replyText: originalReplyText || JSON.stringify(candidateParsed.parsed),
        expectedIssueIds,
        lockToken,
        fromReceiptRepair: true,
        userDecisionNote: effectiveRepairNote,
        // Avoid duplicating an inherited `lastReceiptRepairNote` already stored in `cur.userDecisions` on empty-input retry (R1-3, R2-10)!
        noteAlreadyPersisted: Boolean(notePersistedEarly || (!cleanRepairNote && effectiveRepairNote)),
        isDesignerEscalation,
        escalation: isDesignerEscalation ? activeRun.pendingDesignerEscalation : null,
      });

      shouldContinueWorkflow = Boolean(
        autoContinue &&
          (settledRun.status === 'paused_step' || settledRun.status === 'running') &&
          settledRun.autoFlow &&
          settledRun.currentStepIndex < settledRun.steps.length,
      );
    } catch (err) {
      // Persist pause reason inside held `lockToken` ONLY if Tier 2 repair failed after claim (R1-4)!
      if (repairClaimed && err?.code !== 'VERSION_CONFLICT' && err?.code !== 'RUN_LOCK_ACTIVE') {
        await this.store
          .mutateRun(
            runId,
            (cur) => {
              cur.status = 'paused_for_user';
              cur.activeExecutionId = null;
              cur.pauseReason = `仅补回执失败：${err?.message || String(err)}`;
              cur.statusMessage = cur.pauseReason;
            },
            { lockToken },
          )
          .catch(() => {});
      }
      throw err;
    } finally {
      this.drainingRuns.add(runId);
      try {
        await this._awaitPendingProgressMutations(runId);
        this.activeControllers.delete(runId);
        await releaseAtomicLock(runLockPath, lockToken);
      } finally {
        this.drainingRuns.delete(runId);
        this._notifyDrainComplete(runId);
      }
    }

    if (shouldContinueWorkflow) {
      try {
        return await this.executeWorkflow(runId, { expectedVersion: settledRun.version });
      } catch (contErr) {
        // Persist target step's real recovery actions on pre-dispatch gate rejection (R1-6, R2-5)!
        if (contErr?.preDispatchGate || contErr?.code === 'VERSION_CONFLICT' || contErr?.code === 'RUN_LOCK_ACTIVE') {
          await this.persistPreDispatchGatePause(runId, contErr);
          return (await this.store.getRun(runId)) || settledRun;
        }
        throw contErr;
      }
    }
    return settledRun;
  }
}

export function applyWritableReceiptRepairMethods(TargetClass) {
  const descs = Object.getOwnPropertyDescriptors(WritableReceiptRepairMixin.prototype);
  delete descs.constructor;
  Object.defineProperties(TargetClass.prototype, descs);
}

export function applyRunnerReceiptRepairMethods(TargetClass) {
  const descs = Object.getOwnPropertyDescriptors(ManualReceiptRepairMixin.prototype);
  delete descs.constructor;
  Object.defineProperties(TargetClass.prototype, descs);
}
