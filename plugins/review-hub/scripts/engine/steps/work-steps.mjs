import fs from 'node:fs/promises';
import path from 'node:path';
import { analyzeWorkspaceImpact, formatImpactForPrompt } from '../../coupling.mjs';
import { formatPreReviewCheckMarkdown } from '../../pre-review-check.mjs';
import {
  buildTriageStepPrompt,
  buildExecuteStepPrompt,
  buildExecuteZeroToolKickPrompt,
  buildDesignerEscalationPrompt,
  buildHandoffStepPrompt,
} from '../../prompts.mjs';
import { resolveEffectiveTriageMode, resolveEffectiveWritePolicy } from '../schema-and-policy.mjs';
import {
  resolveDesignerEscalationTarget,
  resolveHistoryReviewFocus,
  shouldUseCompactInvariantsAnchor,
  isCleanReviewerPass,
  validateStructuredReceipt,
  readStructuredResult,
  getVerifiedRunHandoffMaterial,
  buildPauseActionSpec,
} from '../receipts-and-routing.mjs';

// =============================================================================
// Work Steps: Triage, Execute, Designer Escalation & Handoff
// =============================================================================

class WorkStepsMixin {
  async _runTriageStep(
    run,
    step,
    stepIdx,
    {
      impactPromptMarkdown,
      rotatedHandoffs,
      noteForThisStep,
      artifactsDir,
      seq,
      signal,
      lockToken,
      executionId,
      liveBuffer,
      defaultRunningStatusMsg,
      ephemeralSlotSet,
      discardCorruptReviewRound = false,
    },
  ) {
    const pid = step.participants[0];
    const ep = { ...run.participants[pid] };
    const shortTitle = `[${step.name.slice(0, 12)}#${step.runCount}] ${run.title.slice(0, 18)}`;

    const lastHist = run.history?.[run.history.length - 1] || null;
    const isPreReviewCheckBounce = Boolean(lastHist?.kind === 'pre_review_check' && !lastHist.passed);
    const lastReview = isPreReviewCheckBounce ? null : this.findLatestHistoryByKind(run, ['parallel_review']);
    const reviewOutcomes = lastReview?.reviewers || [];
    const expectedIssueIds = reviewOutcomes.flatMap((r) => (r.issues || []).map((i) => i.id));
    const preReviewCheckMarkdown = isPreReviewCheckBounce
      ? formatPreReviewCheckMarkdown(
          {
            ok: false,
            command: lastHist.command || '',
            exitCode: lastHist.exitCode ?? 1,
            timedOut: Boolean(lastHist.timedOut),
            durationMs: lastHist.durationMs || 0,
            outputTail: lastHist.outputTail || '',
          },
          { reportPath: lastHist.reportPath || '' },
        )
      : '';
    const { allDocs } = await this.resolveEffectiveDocPaths(run, this.getUpstreamSummaryForStep(run));

    const nextStep = run.steps[stepIdx + 1] || null;
    const triageMode = resolveEffectiveTriageMode(step, nextStep);
    const policy = resolveEffectiveWritePolicy(step, ep, run);
    const needExtractInvariants = !run.invariantsLocked && (!run.invariants || run.invariants.length === 0);

    const promptFilePath = path.join(artifactsDir, `${pid}-triage-prompt.md`);
    const replyFilePath = path.join(artifactsDir, `${pid}-triage-reply.md`);
    const resultFilePath = policy.canWriteResultFile ? path.join(artifactsDir, `${pid}-triage-result.json`) : '';
    if (resultFilePath) await fs.unlink(resultFilePath).catch(() => {});

    const triageHandoff = rotatedHandoffs?.get(pid) || '';
    const triageFocus = step.focus || 'code';
    const triageCompactInvariants = shouldUseCompactInvariantsAnchor(ep, {
      focus: triageFocus,
      ephemeralSession: ephemeralSlotSet.has(pid),
      priorSessionHandoff: triageHandoff,
    });
    const promptText = buildTriageStepPrompt({
      run,
      step,
      participantLabel: ep.label,
      reviewOutcomes,
      impactMarkdown: impactPromptMarkdown || '',
      preReviewCheckMarkdown,
      priorSessionHandoff: triageHandoff,
      docPaths: allDocs,
      userDecisionNote: noteForThisStep,
      needExtractInvariants,
      triageMode,
      canWriteResultFile: policy.canWriteResultFile,
      resultFilePath,
      compactInvariants: triageCompactInvariants,
    });

    const res = await this._runTrackedTurn(
      run,
      pid,
      ep,
      shortTitle,
      {
        role: pid,
        writePolicy: policy.effectivePolicy,
        useReadonlyProfile: policy.effectivePolicy === 'read-only',
        expectStructuredJson: true,
        resultFilePath,
        workspacePath: run.workspacePath,
        promptText,
        promptFilePath,
        replyFilePath,
        shortTitle,
        signal,
      },
      {
        lockToken,
        liveBuffer,
        blindReviewInFlight: false,
        ephemeralSession: ephemeralSlotSet.has(pid),
        executionId,
        stepId: step.id,
        stepKind: step.kind,
        stepRunCount: step.runCount,
        defaultRunningStatusMsg,
        fullAnchorFocus: triageCompactInvariants ? '' : triageFocus,
      },
    );

    let attemptRecord = await this.store.writeAttemptLedger(run.id, executionId, step.id, step.runCount, pid, {
      replyFilePath,
      resultFilePath,
    });

    if (signal?.aborted) throw new Error('ABORTED');

    let preParsed = await readStructuredResult(resultFilePath, res.replyText);
    let effectiveReplyText = res.replyText;
    let repairedByAttemptId = null;
    const initialVal = preParsed?.parseOk
      ? validateStructuredReceipt('triage', preParsed.parsed, { expectedIssueIds })
      : { valid: false, errors: ['缺少合法结构化 JSON 回执'] };
    if (!initialVal.valid && !signal?.aborted) {
      const autoRep = await this._tryAutoRepairWritableReceipt(run, step, {
        pid,
        ep,
        sourceAttempt: attemptRecord,
        originalPreParsed: preParsed,
        resultFilePath,
        originalPromptText: promptText,
        originalReplyText: res.replyText,
        expectedIssueIds,
        validationErrors: initialVal.errors,
        artifactsDir,
        signal,
        lockToken,
        executionId,
        liveBuffer,
        defaultRunningStatusMsg,
      });
      if (autoRep.verifiedAttempt) attemptRecord = autoRep.verifiedAttempt;
      if (autoRep.repaired) {
        preParsed = autoRep.preParsed;
        effectiveReplyText = res.replyText || autoRep.replyText;
        repairedByAttemptId = autoRep.repairedByAttemptId;
      }
    }

    if (signal?.aborted) throw new Error('ABORTED');

    await this._settleStepReceipt(run.id, {
      stepIdx,
      expectedStepId: step.id,
      pid,
      ep,
      sourceAttempt: attemptRecord,
      repairedByAttemptId,
      preParsed,
      replyText: effectiveReplyText,
      expectedIssueIds,
      lockToken,
      executionId,
      fromReceiptRepair: false,
    });

    return { alreadySettled: true };
  }

  async _runExecuteStep(
    run,
    step,
    stepIdx,
    {
      rotatedHandoffs,
      noteForThisStep,
      artifactsDir,
      seq,
      signal,
      lockToken,
      executionId,
      liveBuffer,
      defaultRunningStatusMsg,
      ephemeralSlotSet,
      discardCorruptReviewRound = false,
    },
  ) {
    const pid = step.participants[0];
    const ep = { ...run.participants[pid] };
    const shortTitle = `[${step.name.slice(0, 12)}#${step.runCount}] ${run.title.slice(0, 18)}`;

    const lastHist = run.history?.[run.history.length - 1] || null;
    const designerTarget = resolveDesignerEscalationTarget(run, pid);
    const upstreamDesignerEscalation =
      lastHist?.kind === 'designer_escalation' &&
      lastHist.stepId === step.id &&
      lastHist.parsed?.resolution === 'return_to_implementer'
        ? lastHist.parsed
        : null;
    const upstreamTriage = lastHist?.kind === 'triage' && lastHist.parsed ? lastHist.parsed : null;
    const upstreamReviewOutcomes =
      lastHist?.kind === 'parallel_review' && Array.isArray(lastHist.reviewers) ? lastHist.reviewers : null;
    const hadPriorDesignRevision = (run.history || []).some(
      (h) => h.kind === 'triage' && (h.stepId === 'step_design_triage' || h.stepName?.includes('设计')),
    );
    const upstreamSummary = this.getUpstreamSummaryForStep(run);
    const { allDocs } = await this.resolveEffectiveDocPaths(run, upstreamSummary);

    const policy = resolveEffectiveWritePolicy(step, ep, run);
    const needExtractInvariants = !run.invariantsLocked && (!run.invariants || run.invariants.length === 0);
    const promptFilePath = path.join(artifactsDir, `${pid}-execute-prompt.md`);
    const replyFilePath = path.join(artifactsDir, `${pid}-execute-reply.md`);
    const resultFilePath = policy.canWriteResultFile ? path.join(artifactsDir, `${pid}-execute-result.json`) : '';
    if (resultFilePath) await fs.unlink(resultFilePath).catch(() => {});

    const execHandoff = rotatedHandoffs?.get(pid) || '';
    const execFocus = step.focus || 'code';
    const execCompactInvariants = shouldUseCompactInvariantsAnchor(ep, {
      focus: execFocus,
      ephemeralSession: ephemeralSlotSet.has(pid),
      priorSessionHandoff: execHandoff,
    });
    const promptText = buildExecuteStepPrompt({
      run,
      step,
      participantLabel: ep.label,
      designerLabel: designerTarget?.endpoint?.label || '',
      upstreamSummary,
      upstreamTriage,
      upstreamDesignerEscalation,
      upstreamReviewOutcomes,
      priorSessionHandoff: execHandoff,
      hadPriorDesignRevision,
      docPaths: allDocs,
      userDecisionNote: noteForThisStep,
      needExtractInvariants,
      canWriteResultFile: policy.canWriteResultFile,
      resultFilePath,
      compactInvariants: execCompactInvariants,
    });

    let currentEp = ep;
    let hadExistingSessionBeforeTurn = Boolean(ep.sessionId);
    let currentExecId = executionId;
    let currentPromptText = promptText;

    let res = await this._runTrackedTurn(
      run,
      pid,
      currentEp,
      shortTitle,
      {
        role: pid,
        writePolicy: policy.effectivePolicy,
        useReadonlyProfile: policy.effectivePolicy === 'read-only',
        expectStructuredJson: true,
        resultFilePath,
        workspacePath: run.workspacePath,
        promptText: currentPromptText,
        promptFilePath,
        replyFilePath,
        shortTitle,
        signal,
      },
      {
        lockToken,
        liveBuffer,
        blindReviewInFlight: false,
        ephemeralSession: ephemeralSlotSet.has(pid),
        executionId: currentExecId,
        stepId: step.id,
        stepKind: step.kind,
        stepRunCount: step.runCount,
        defaultRunningStatusMsg,
        fullAnchorFocus: execCompactInvariants ? '' : execFocus,
      },
    );

    let attemptRecord = await this.store.writeAttemptLedger(run.id, currentExecId, step.id, step.runCount, pid, {
      replyFilePath,
      resultFilePath,
    });

    if (signal?.aborted) throw new Error('ABORTED');

    let preParsed = await readStructuredResult(resultFilePath, res.replyText);
    let effectiveReplyText = res.replyText;
    let repairedByAttemptId = null;
    let initialVal = preParsed?.parseOk
      ? validateStructuredReceipt('execute', preParsed.parsed)
      : { valid: false, errors: ['缺少合法结构化 JSON 回执'] };

    // Detect 0-tool-call empty refusal / poisoned-context instant bounce on writable execute turns:
    //  1) If it happened on a reused session, auto-rotate ONCE to a fresh clean session with verified handoff.
    //  2) If still 0 tool calls & missing valid receipt, NEVER auto-repair it into `single_entry_preserved: false`
    //     (which falsely escalates back to Designer D); pause cleanly with a fresh-session retry button!
    const isZeroToolEmptyBounce = (turnRes, valRes) =>
      policy.effectivePolicy === 'workspace-write' &&
      typeof turnRes?.toolCallCount === 'number' &&
      turnRes.toolCallCount === 0 &&
      !valRes.valid;

    if (
      isZeroToolEmptyBounce(res, initialVal) &&
      hadExistingSessionBeforeTurn &&
      !ephemeralSlotSet.has(pid) &&
      !signal?.aborted
    ) {
      const oldSid = currentEp.sessionId;
      const bounceReason = '实施方在旧会话中未调用任何工具且未写出回执即空回结束（疑似旧上下文拒答污染），已自动切换全新干净会话重试';
      const freshHandoff = getVerifiedRunHandoffMaterial(run, {
        forRole: 'implementer',
        pid,
        reason: bounceReason,
      });
      await this.store
        .writeAttemptLedger(run.id, currentExecId, step.id, step.runCount, pid, {
          settlementState: 'discarded_corrupt_round',
        })
        .catch(() => {});
      run = await this.store.mutateRun(
        run.id,
        (cur) => {
          if (oldSid) this._markSpawnedSessionRotated(cur, currentEp.provider, oldSid);
          if (cur.participants?.[pid]) {
            cur.participants[pid].sessionId = null;
            cur.participants[pid].mode = 'new';
            cur.participants[pid].creationOrigin = 'hub_spawned';
            cur.participants[pid].title = '';
            cur.participants[pid].lastFullAnchorKey = '';
          }
          cur.logs = [
            ...(cur.logs || []).slice(-80),
            {
              at: new Date().toISOString(),
              text: `♻️ 检测到实施方「${currentEp.label}」未调用任何工具即空回结束，已自动换全新干净会话重试 1 次...`,
            },
          ];
        },
        { lockToken },
      );
      currentEp = { ...run.participants[pid] };
      hadExistingSessionBeforeTurn = false;
      currentExecId = `${executionId}-fresh1`;
      if (resultFilePath) await fs.unlink(resultFilePath).catch(() => {});
      currentPromptText = buildExecuteStepPrompt({
        run,
        step,
        participantLabel: currentEp.label,
        designerLabel: designerTarget?.endpoint?.label || '',
        upstreamSummary,
        upstreamTriage,
        upstreamDesignerEscalation,
        upstreamReviewOutcomes,
        priorSessionHandoff: freshHandoff,
        hadPriorDesignRevision,
        docPaths: allDocs,
        userDecisionNote: noteForThisStep,
        needExtractInvariants,
        canWriteResultFile: policy.canWriteResultFile,
        resultFilePath,
      });
      res = await this._runTrackedTurn(
        run,
        pid,
        currentEp,
        shortTitle,
        {
          role: pid,
          writePolicy: policy.effectivePolicy,
          useReadonlyProfile: policy.effectivePolicy === 'read-only',
          expectStructuredJson: true,
          resultFilePath,
          workspacePath: run.workspacePath,
          promptText: currentPromptText,
          promptFilePath,
          replyFilePath,
          shortTitle,
          signal,
        },
        {
          lockToken,
          liveBuffer,
          blindReviewInFlight: false,
          ephemeralSession: false,
          executionId: currentExecId,
          stepId: step.id,
          stepKind: step.kind,
          stepRunCount: step.runCount,
          defaultRunningStatusMsg,
          fullAnchorFocus: execFocus,
        },
      );
      attemptRecord = await this.store.writeAttemptLedger(run.id, currentExecId, step.id, step.runCount, pid, {
        replyFilePath,
        resultFilePath,
      });
      if (signal?.aborted) throw new Error('ABORTED');
      preParsed = await readStructuredResult(resultFilePath, res.replyText);
      effectiveReplyText = res.replyText;
      initialVal = preParsed?.parseOk
        ? validateStructuredReceipt('execute', preParsed.parsed)
        : { valid: false, errors: ['缺少合法结构化 JSON 回执'] };
    }

    // Same-session 3-line direct coding kick (ZERO JSON template!) when a fast model (e.g. gpt-6.2-sol)
    // mistakes the receipt template for a premature sign-off request and exits with 0 tool calls on a new session.
    const kickSessionId = String(res?.sessionId || currentEp.sessionId || '').trim();
    if (
      isZeroToolEmptyBounce(res, initialVal) &&
      kickSessionId &&
      !ephemeralSlotSet.has(pid) &&
      !signal?.aborted
    ) {
      await this.store
        .writeAttemptLedger(run.id, currentExecId, step.id, step.runCount, pid, {
          settlementState: 'discarded_corrupt_round',
        })
        .catch(() => {});
      await this.appendLog(
        run.id,
        `⚡ 检测到实施方「${currentEp.label}」未调用工具即提前拒签（疑似误判回执模板为提前放行），自动补发极简开工纠偏指令 1 次...`,
        { lockToken },
      ).catch(() => {});
      const kickEp = {
        ...currentEp,
        sessionId: kickSessionId,
        mode: 'existing',
        creationOrigin: 'hub_spawned',
      };
      currentExecId = `${executionId}-kick1`;
      if (resultFilePath) await fs.unlink(resultFilePath).catch(() => {});
      const kickPromptPath = path.join(artifactsDir, `${pid}-execute-kick-prompt.md`);
      const kickPromptText = buildExecuteZeroToolKickPrompt({
        stepName: step.name,
        resultFilePath,
      });
      res = await this._runTrackedTurn(
        run,
        pid,
        kickEp,
        shortTitle,
        {
          role: pid,
          writePolicy: policy.effectivePolicy,
          useReadonlyProfile: policy.effectivePolicy === 'read-only',
          expectStructuredJson: true,
          resultFilePath,
          workspacePath: run.workspacePath,
          promptText: kickPromptText,
          promptFilePath: kickPromptPath,
          replyFilePath,
          shortTitle,
          requireSameSession: true,
          signal,
        },
        {
          lockToken,
          liveBuffer,
          blindReviewInFlight: false,
          ephemeralSession: false,
          executionId: currentExecId,
          stepId: step.id,
          stepKind: step.kind,
          stepRunCount: step.runCount,
          defaultRunningStatusMsg,
          fullAnchorFocus: execFocus,
        },
      );
      attemptRecord = await this.store.writeAttemptLedger(run.id, currentExecId, step.id, step.runCount, pid, {
        replyFilePath,
        resultFilePath,
      });
      if (signal?.aborted) throw new Error('ABORTED');
      preParsed = await readStructuredResult(resultFilePath, res.replyText);
      effectiveReplyText = res.replyText;
      initialVal = preParsed?.parseOk
        ? validateStructuredReceipt('execute', preParsed.parsed)
        : { valid: false, errors: ['缺少合法结构化 JSON 回执'] };
    }

    if (isZeroToolEmptyBounce(res, initialVal) && !signal?.aborted) {
      const replyPreview = String(res.replyText || '').replace(/\s+/g, ' ').trim().slice(0, 220);
      await this.store.mutateRun(
        run.id,
        (cur) => {
          cur.steps[stepIdx].status = 'paused';
          cur.status = 'paused_for_user';
          cur.activeExecutionId = null;
          cur.pauseKind = 'implementer_noop_turn';
          cur.pauseReason = `实施方「${currentEp.label}」未调用任何工具且未写出回执就结束了回合（已拦截空回，未误转交设计方）`;
          cur.pauseDetails = replyPreview
            ? `原回复摘要：${replyPreview}\n建议点击下方按钮换全新干净会话重跑，或在「参与对话」中为该实施槽位调整模型或思考强度后再试。`
            : '建议点击下方按钮换全新干净会话重跑，或在「参与对话」中调整模型或思考强度后再试。';
          cur.pauseMeta = { targetParticipantId: pid };
          cur.pauseActionSpec = buildPauseActionSpec(cur, {
            pauseKind: 'implementer_noop_turn',
            curStepIdx: stepIdx,
            sourceAttempt: attemptRecord,
            canRerunCurrent: false,
          });
          cur.statusMessage = cur.pauseReason;
          cur.logs = [...(cur.logs || []).slice(-80), { at: new Date().toISOString(), text: `⏸ ${cur.pauseReason}` }];
        },
        { lockToken },
      );
      return { alreadySettled: true };
    }

    if (!initialVal.valid && !signal?.aborted) {
      const autoRep = await this._tryAutoRepairWritableReceipt(run, step, {
        pid,
        ep: currentEp,
        sourceAttempt: attemptRecord,
        originalPreParsed: preParsed,
        resultFilePath,
        originalPromptText: currentPromptText,
        originalReplyText: res.replyText,
        expectedIssueIds: null,
        validationErrors: initialVal.errors,
        artifactsDir,
        signal,
        lockToken,
        executionId: currentExecId,
        liveBuffer,
        defaultRunningStatusMsg,
      });
      if (autoRep.verifiedAttempt) attemptRecord = autoRep.verifiedAttempt;
      if (autoRep.repaired) {
        preParsed = autoRep.preParsed;
        effectiveReplyText = res.replyText || autoRep.replyText;
        repairedByAttemptId = autoRep.repairedByAttemptId;
      }
    }

    if (signal?.aborted) throw new Error('ABORTED');

    await this._settleStepReceipt(run.id, {
      stepIdx,
      expectedStepId: step.id,
      pid,
      ep: currentEp,
      sourceAttempt: attemptRecord,
      repairedByAttemptId,
      preParsed,
      replyText: effectiveReplyText,
      expectedIssueIds: null,
      lockToken,
      executionId,
      fromReceiptRepair: false,
    });

    return { alreadySettled: true };
  }

  async _runDesignerEscalationStep(
    run,
    step,
    stepIdx,
    escalation,
    {
      impactPromptMarkdown = '',
      rotatedHandoffs,
      noteForThisStep,
      artifactsDir,
      seq,
      signal,
      lockToken,
      executionId,
      liveBuffer,
      defaultRunningStatusMsg,
      ephemeralSlotSet,
    },
  ) {
    const pid = escalation?.designerPid || 'designer';
    const ep = { ...run.participants[pid] };
    const effStepRunCount = step.runCount || 1;
    const shortTitle = `[设计核实#${escalation?.loopCount || 1}] ${run.title.slice(0, 16)}`;

    const upstreamSummary = this.getUpstreamSummaryForStep(run);
    const { allDocs } = await this.resolveEffectiveDocPaths(run, upstreamSummary);
    let effectiveImpactMd = impactPromptMarkdown || '';
    if (!effectiveImpactMd && run.workspacePath) {
      const impact = await analyzeWorkspaceImpact(run.workspacePath).catch(() => null);
      if (impact?.markdown) {
        const impactFilePath = path.join(artifactsDir, 'escalation-impact.md');
        await fs.writeFile(impactFilePath, impact.markdown, 'utf8').catch(() => {});
        effectiveImpactMd = formatImpactForPrompt(impact, impactFilePath);
      }
    }

    const policy = resolveEffectiveWritePolicy(step, ep, run);
    const promptFilePath = path.join(artifactsDir, `${pid}-escalation-prompt.md`);
    const replyFilePath = path.join(artifactsDir, `${pid}-escalation-reply.md`);
    const resultFilePath = policy.canWriteResultFile ? path.join(artifactsDir, `${pid}-escalation-result.json`) : '';
    if (resultFilePath) await fs.unlink(resultFilePath).catch(() => {});

    const escHandoff = rotatedHandoffs?.get(pid) || '';
    const escFocus = step.focus || 'code';
    const escCompactInvariants = shouldUseCompactInvariantsAnchor(ep, {
      focus: escFocus,
      ephemeralSession: ephemeralSlotSet.has(pid),
      priorSessionHandoff: escHandoff,
    });
    const promptText = buildDesignerEscalationPrompt({
      run,
      step,
      designerLabel: ep.label,
      escalation,
      docPaths: allDocs,
      impactMarkdown: effectiveImpactMd,
      priorSessionHandoff: escHandoff,
      userDecisionNote: noteForThisStep,
      canWriteResultFile: policy.canWriteResultFile,
      resultFilePath,
      compactInvariants: escCompactInvariants,
    });

    const res = await this._runTrackedTurn(
      run,
      pid,
      ep,
      shortTitle,
      {
        role: pid,
        writePolicy: policy.effectivePolicy,
        useReadonlyProfile: policy.effectivePolicy === 'read-only',
        expectStructuredJson: true,
        resultFilePath,
        workspacePath: run.workspacePath,
        promptText,
        promptFilePath,
        replyFilePath,
        shortTitle,
        signal,
      },
      {
        lockToken,
        liveBuffer,
        blindReviewInFlight: false,
        ephemeralSession: ephemeralSlotSet.has(pid),
        executionId,
        stepId: step.id,
        stepKind: 'designer_escalation',
        stepRunCount: effStepRunCount,
        defaultRunningStatusMsg,
        fullAnchorFocus: escCompactInvariants ? '' : escFocus,
      },
    );

    let attemptRecord = await this.store.writeAttemptLedger(run.id, executionId, step.id, effStepRunCount, pid, {
      replyFilePath,
      resultFilePath,
    });

    if (signal?.aborted) throw new Error('ABORTED');

    let preParsed = await readStructuredResult(resultFilePath, res.replyText);
    let effectiveReplyText = res.replyText;
    let repairedByAttemptId = null;
    const initialVal = preParsed?.parseOk
      ? validateStructuredReceipt('designer_escalation', preParsed.parsed)
      : { valid: false, errors: ['缺少合法设计核实 JSON 回执'] };
    if (!initialVal.valid && !signal?.aborted) {
      const autoRep = await this._tryAutoRepairWritableReceipt(run, step, {
        pid,
        ep,
        sourceAttempt: attemptRecord,
        originalPreParsed: preParsed,
        resultFilePath,
        originalPromptText: promptText,
        originalReplyText: res.replyText,
        expectedIssueIds: null,
        validationErrors: initialVal.errors,
        artifactsDir,
        signal,
        lockToken,
        executionId,
        liveBuffer,
        defaultRunningStatusMsg,
        receiptStepKind: 'designer_escalation',
      });
      if (autoRep.verifiedAttempt) attemptRecord = autoRep.verifiedAttempt;
      if (autoRep.repaired) {
        preParsed = autoRep.preParsed;
        effectiveReplyText = res.replyText || autoRep.replyText;
        repairedByAttemptId = autoRep.repairedByAttemptId;
      }
    }

    if (signal?.aborted) throw new Error('ABORTED');

    await this._settleStepReceipt(run.id, {
      stepIdx,
      expectedStepId: step.id,
      pid,
      ep,
      sourceAttempt: attemptRecord,
      repairedByAttemptId,
      preParsed,
      replyText: effectiveReplyText,
      expectedIssueIds: null,
      lockToken,
      executionId,
      fromReceiptRepair: false,
      isDesignerEscalation: true,
      escalation,
    });

    return { alreadySettled: true, fromDesignerEscalation: true };
  }

  async _runHandoffStep(
    run,
    step,
    stepIdx,
    {
      noteForThisStep,
      artifactsDir,
      seq,
      signal,
      lockToken,
      executionId,
      liveBuffer,
      defaultRunningStatusMsg,
      ephemeralSlotSet,
      discardCorruptReviewRound = false,
    },
  ) {
    const pid = step.participants[0];
    const ep = { ...run.participants[pid] };
    const shortTitle = `[收口回执] ${run.title.slice(0, 20)}`;

    const latestWorkRec = this.findLatestHistoryByKind(run, ['execute', 'triage']);
    const latestReview = this.findLatestHistoryByKind(run, ['parallel_review']);
    const reviewSummaries = (latestReview?.reviewers || []).map((r) => `${r.label}：${r.summary || r.verdict}`);
    const hasReviewStepInWorkflow = (run.steps || []).some((s) => s.kind === 'parallel_review');
    let reviewOutcomeStatus = 'not_run';
    if (latestReview && Array.isArray(latestReview.reviewers) && latestReview.reviewers.length > 0) {
      const latestReviewFocus = resolveHistoryReviewFocus(run, latestReview);
      const allPassed = latestReview.reviewers.every((r) =>
        isCleanReviewerPass(r, { focus: latestReviewFocus }),
      );
      reviewOutcomeStatus = allPassed ? 'passed' : 'issues_remaining';
    } else if (hasReviewStepInWorkflow) {
      reviewOutcomeStatus = 'skipped';
    }
    const finalSummary =
      latestWorkRec?.summary ||
      latestReview?.summary ||
      (reviewOutcomeStatus === 'passed' ? '前置阶段已全部通过并收口' : '已进入收口阶段（无前置评审通过记录）');
    const impact = await analyzeWorkspaceImpact(run.workspacePath);

    const promptFilePath = path.join(artifactsDir, `${pid}-handoff-prompt.md`);
    const replyFilePath = path.join(artifactsDir, `${pid}-handoff-reply.md`);
    const policy = resolveEffectiveWritePolicy(step, ep, run);
    const lastHist = run.history?.[run.history.length - 1] || null;
    const promptText = buildHandoffStepPrompt({
      run,
      step,
      finalSummary,
      reviewSummaries,
      reviewOutcomes: lastHist?.kind === 'parallel_review' && Array.isArray(lastHist.reviewers) ? lastHist.reviewers : [],
      reviewOutcomeStatus,
      impact,
      userDecisionNote: noteForThisStep,
    });

    const res = await this._runTrackedTurn(
      run,
      pid,
      ep,
      shortTitle,
      {
        role: pid,
        writePolicy: policy.effectivePolicy, // Honest permission model (no forced read-only hardcoding!)
        useReadonlyProfile: policy.effectivePolicy === 'read-only',
        expectStructuredJson: false,
        workspacePath: run.workspacePath,
        promptText,
        promptFilePath,
        replyFilePath,
        shortTitle,
        signal,
      },
      {
        lockToken,
        liveBuffer,
        blindReviewInFlight: false,
        ephemeralSession: ephemeralSlotSet.has(pid),
        executionId,
        stepId: step.id,
        stepKind: step.kind,
        stepRunCount: step.runCount,
        defaultRunningStatusMsg,
      },
    );

    // Atomic single-commit handoff settlement + outbox registration (R2-1, R2-3, R2-6):
    // Commit history + step advancement + completion + pending ledger outbox in ONE atomic write,
    // then drain ledger settlement safely without EVER flipping completed run back to `error`!
    const sourceAttemptId = res?.attemptId || `${run.id}:${executionId}:${step.id}:${step.runCount}:${pid}`;
    let handoffLedgerItems = [];
    let skippedHandoffDueToStop = false;
    const updatedAfterHandoff = await this.store.mutateRun(
      run.id,
      (cur) => {
        const nowIso = new Date().toISOString();
        skippedHandoffDueToStop = false;
        if (!this._canCommitExecutionSettlement(cur, executionId)) {
          skippedHandoffDueToStop = true;
          handoffLedgerItems = [];
          return;
        }
        const existingHist = (cur.history || []).find((h) => h.sourceAttemptId === sourceAttemptId);
        const committedAtIso = existingHist?.completedAt || nowIso;
        handoffLedgerItems = [
          {
            manifestId: '',
            executionId,
            stepId: step.id,
            stepRunCount: step.runCount || 1,
            pid,
            committedAt: committedAtIso,
            recordedAt: nowIso,
          },
        ];
        this._registerPostCommitOutboxInMutation(cur, { ledgerItems: handoffLedgerItems });
        if (existingHist) {
          return;
        }
        const curStepObj = cur.steps?.[stepIdx];
        if (curStepObj) curStepObj.status = 'passed';
        const nextSeq = (cur.history?.length || 0) + 1;
        cur.history = [
          ...(cur.history || []),
          {
            seq: nextSeq,
            stepId: step.id,
            stepName: step.name,
            kind: 'handoff',
            participantId: pid,
            participantLabel: ep.label,
            iteration: step.runCount,
            completedAt: committedAtIso,
            replyText: res.replyText,
            rawPreview: String(res.replyText || '').slice(0, 600),
            summary: `已向 ${ep.label} 同步轻量落地摘要`,
            sourceAttemptId,
          },
        ];
        cur.logs = [
          ...(cur.logs || []).slice(-80),
          { at: nowIso, text: `📝 已向 ${ep.label} 同步轻量落地摘要` },
        ];
        if (step.onPass === 'complete' || stepIdx + 1 >= (cur.steps?.length || 0)) {
          cur.currentStepIndex = cur.steps.length;
          cur.status = 'completed';
          cur.activeExecutionId = null;
          cur.pauseKind = '';
          cur.pauseReason = '已完成全部评审与轻量收口回传';
          cur.pauseDetails = '';
          cur.pauseActionSpec = null;
          cur.statusMessage = cur.pauseReason;
          cur.logs = [...(cur.logs || []).slice(-80), { at: nowIso, text: `✅ ${cur.pauseReason}` }];
        } else {
          cur.currentStepIndex = stepIdx + 1;
          if (!cur.autoFlow) {
            const ns = cur.steps[cur.currentStepIndex];
            cur.status = 'paused_step';
            cur.activeExecutionId = null;
            cur.pauseKind = 'step';
            cur.pauseReason = `单步模式暂停：已完成「${step.name}」，下一步将执行「${ns?.name || ''}」`;
            cur.pauseDetails = '你可直接点「继续执行」，或趁暂停调整后续阶段顺序与槽位。';
            cur.pauseActionSpec = null;
            cur.statusMessage = cur.pauseReason;
          }
        }
      },
      { lockToken },
    );

    if (skippedHandoffDueToStop) {
      return { alreadySettled: true, abortedByInterrupt: true };
    }

    await this._drainPostCommitOutbox(run.id, {
      ledgerItems: handoffLedgerItems,
      lockToken,
    });

    if (updatedAfterHandoff?.status === 'completed') {
      await this._writeClosingAuditSummaryBestEffort(updatedAfterHandoff);
    }

    return { alreadySettled: true };
  }
}

export function applyWorkStepMethods(TargetClass) {
  const descs = Object.getOwnPropertyDescriptors(WorkStepsMixin.prototype);
  delete descs.constructor;
  Object.defineProperties(TargetClass.prototype, descs);
}
