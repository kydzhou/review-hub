import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  DEFAULT_RUNTIME_PATHS,
  readJsonSafe,
  ensureDir,
  getRunArtifactsDir,
} from '../paths.mjs';
import { getEndpointContext } from '../context-tail.mjs';
import { analyzeWorkspaceImpact, formatImpactForPrompt, summarizeImpactForRun } from '../coupling.mjs';
import { acquireAtomicLock, releaseAtomicLock, takeoverDeadLock } from './locks.mjs';
import { LiveActivityBuffer, sanitizePublicError } from './live-and-blind.mjs';
import { validateWorkflowRun, resolveEffectiveWritePolicy } from './schema-and-policy.mjs';
import {
  getEffectiveStepParticipantIds,
  buildPauseActionSpec,
  getVerifiedRunHandoffMaterial,
  shouldResetReviewRejectCountOnResume,
  shouldForceFullReviewOnEntry,
  evaluateBackEdgeLoopLimit,
} from './receipts-and-routing.mjs';
import { markRunAsInterrupted } from './store.mjs';
import { applyRunnerTurnMethods } from './runner-turns.mjs';
import { applyRunnerStepMethods } from './runner-steps.mjs';
import { applyRunnerControlAndOutboxMethods } from './runner/control-and-outbox.mjs';
import { applyRunnerReceiptRepairMethods } from './runner/receipt-repair.mjs';
import { applyRunnerPreflightMethods } from './runner/preflight.mjs';

// =============================================================================
// 7. ReviewHubRunner (Single-Writer Versioned Execution, Blind Review, Freeze,
//    Zero-Exception Read-Only Gate, Shared `settleStepReceipt`, `passGate`,
//    `completeReceiptOnly`, Central `maxLoops`, One-Shot `rotateReviewersNextTurn`)
// =============================================================================

export class ReviewHubRunner {
  constructor({
    store,
    runTurn,
    getContext = null,
    notifyAgyStop = null,
    recoverSlotReply = null,
    runPreReviewCheck = null,
    reapMarkedDescendantsFn = undefined,
    maxAutoReceiptRepairs = 2,
  }) {
    this.store = store;
    this.runtimePaths = store?.runtimePaths || DEFAULT_RUNTIME_PATHS;
    this.runTurn = runTurn;
    this.getContext =
      getContext || ((ep, opts) => getEndpointContext(ep, this.runtimePaths, opts));
    this.notifyAgyStop = notifyAgyStop;
    this.recoverSlotReply = recoverSlotReply;
    this.runPreReviewCheck = runPreReviewCheck;
    this.reapMarkedDescendantsFn = reapMarkedDescendantsFn;
    this.maxAutoReceiptRepairs =
      typeof maxAutoReceiptRepairs === 'number' && Number.isFinite(maxAutoReceiptRepairs)
        ? Math.max(0, Math.min(3, Math.floor(maxAutoReceiptRepairs)))
        : 2;
    this.activeControllers = new Map(); // runId -> { ctrl, executionId, lockToken }
    this.activeAgyTurns = new Map();
    this.drainingRuns = new Set();
    this.pendingProgressMutations = new Map(); // runId -> Set<Promise>
    this.drainWaiters = new Map(); // runId -> Set<Function>
  }

  async executeWorkflow(
    runId,
    {
      expectedVersion = null,
      forceSkipContextCheck = false,
      userDecisionNote = '',
      startFromStepIndex = null,
      targetStepId = '',
      userConfirmedRecoveryOverride = false,
      clearDesignerEscalation = false,
      resetSlotSessionPid = '',
      discardCorruptReviewRound = false,
      discardManifestId = '',
      useEphemeralReadonlySession = false,
      allowPromptOnlyReadonly = false,
      useManagedNewCodexThread = false,
      skipPreReviewCheckOnce = false,
      targetParticipantId = null,
      preStartSignal = null,
      onClaimedStart = null,
    } = {},
  ) {
    // Acquire exclusive `run-<runId>.lock` FIRST so all pre-dispatch checks & version fencing are race-free (R1-5, R2-14, R2-16, R2-33)!
    const executionId = `ex-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const runLockPath = this.store.getRunLockPath(runId);
    let runLock = await acquireAtomicLock(runLockPath, {
      owner: 'runner',
      runId,
      executionId,
      state: 'running',
    });
    if (!runLock.ok && runLock.code === 'LOCKED') {
      runLock = await takeoverDeadLock(runLockPath, {
        owner: 'runner',
        runId,
        executionId,
        state: 'running',
      });
    }
    if (!runLock.ok) {
      const lockErr = new Error('该工单当前正在运行或清理中，禁止并发重复启动');
      lockErr.code = 'RUN_LOCK_ACTIVE';
      lockErr.preDispatchGate = true;
      throw lockErr;
    }

    const lockToken = runLock.lockToken;
    const ctrl = new AbortController();
    this.activeControllers.set(runId, { ctrl, executionId, lockToken });
    const signal = ctrl.signal;
    let liveBuffer = null;
    let blindReviewInFlight = false;
    let run = null;
    let claimedStart = false;

    try {
      run = await this.store.getRun(runId);
      if (!run) {
        const e = new Error(`工单不存在: ${runId}`);
        e.preDispatchGate = true;
        throw e;
      }

      if (typeof expectedVersion === 'number' && Number(run.version || 1) !== expectedVersion) {
        const verErr = new Error(`工单版本冲突（期望 v${expectedVersion}，当前最新为 v${run.version || 1}），请刷新后重试`);
        verErr.code = 'VERSION_CONFLICT';
        verErr.preDispatchGate = true;
        throw verErr;
      }

      const errs = validateWorkflowRun(run);
      if (errs.length > 0) {
        const e = new Error(errs.join('；'));
        e.preDispatchGate = true;
        throw e;
      }

      const resolveTargetIdx = (stepsList, fallbackIdx) => {
        const cleanTargetId = String(targetStepId || '').trim();
        if (cleanTargetId) {
          const foundIdx = (stepsList || []).findIndex((s) => s.id === cleanTargetId);
          if (foundIdx < 0) {
            const e = new Error(`目标阶段（${cleanTargetId}）已不存在或已被移除，请刷新后重新操作`);
            e.code = 'TARGET_STEP_MISMATCH';
            e.preDispatchGate = true;
            throw e;
          }
          return foundIdx;
        }
        return typeof startFromStepIndex === 'number' && startFromStepIndex >= 0 && startFromStepIndex < (stepsList || []).length
          ? startFromStepIndex
          : fallbackIdx;
      };

      const prevStepIdx = run.currentStepIndex || 0;
      const prevStep = run.steps?.[prevStepIdx] || null;
      const curTargetIdx = resolveTargetIdx(run.steps, prevStepIdx);
      const curTargetStep = run.steps[curTargetIdx];

      // Unified per-dispatch gate at entry (R1-1, R2-1, R2-2, R2-7, R2-16)
      const entryGateRes = await this._assertCanDispatchStep(run, curTargetStep, {
        userConfirmedRecoveryOverride,
        currentExecutionId: executionId,
        isPreClaimEntry: true,
      });

      // Check preStartSignal right before claiming run ownership (prevents timeout split-brain! R1-4, R2-21)
      if (preStartSignal?.aborted) {
        const ce = new Error('启动等待已取消，已放弃认领执行权');
        ce.code = 'PRE_START_CANCELLED';
        ce.preDispatchGate = true;
        throw ce;
      }

      // When user explicitly confirms skipping past a paused step or clearing an interrupted designer escalation,
      // retire any ALREADY confirmed_stopped unsettled attempts on that abandoned step so later back-edge loops
      // never trip on ancient abandoned ledgers (never touches still_running/unverified attempts!).
      if (userConfirmedRecoveryOverride && Array.isArray(entryGateRes?.existingAttempts)) {
        const skippedStepId = prevStep && curTargetIdx !== prevStepIdx ? prevStep.id : '';
        const clearedEscStepId = clearDesignerEscalation && curTargetStep ? curTargetStep.id : '';
        for (const att of entryGateRes.existingAttempts) {
          if (att.executionId === executionId) continue;
          if (att.executionStopState !== 'confirmed_stopped') continue;
          if (att.settlementState === 'committed_to_history' || att.settlementState === 'discarded_corrupt_round') continue;
          const isSkippedOld = Boolean(skippedStepId && att.stepId === skippedStepId);
          const isClearedEscOld = Boolean(
            clearedEscStepId && att.stepId === clearedEscStepId && att.stepKind === 'designer_escalation',
          );
          if ((isSkippedOld || isClearedEscOld) && att.executionId && att.stepId && att.participantId) {
            await this.store
              .writeAttemptLedger(runId, att.executionId, att.stepId, att.stepRunCount || 1, att.participantId, {
                settlementState: 'discarded_corrupt_round',
              })
              .catch(() => {});
          }
        }
      }

      // Initial versioned state setup (enforces `expectedVersion` inside commit lock! R2-33)
      let pendingNote = String(userDecisionNote || '').trim();
      const prevStatus = run.status || '';
      const prevPauseKind = run.pauseKind || '';
      const prevCorruptManifestId = String(run.pauseMeta?.corruptManifestId || '').trim();
      const resolvedDiscardManifestId = String(discardManifestId || prevCorruptManifestId || '').trim();
      const resolvedDiscardFlag = Boolean(
        discardCorruptReviewRound || (userConfirmedRecoveryOverride && prevPauseKind === 'blind_review_contaminated'),
      );
      const explicitStepTarget = Boolean(
        String(targetStepId || '').trim() ||
          (typeof startFromStepIndex === 'number' && startFromStepIndex >= 0),
      );
      let forceFullReviewOnce = shouldForceFullReviewOnEntry(run, curTargetStep, {
        prevStatus,
        prevPauseKind,
        prevStepIdx,
        targetStepIdx: curTargetIdx,
        hasUserDecisionNote: Boolean(pendingNote),
        discardCorruptReviewRound: resolvedDiscardFlag,
        explicitStepTarget,
      });
      const resolvedRotatePid = targetParticipantId || run.pauseMeta?.targetParticipantId || null;
      const preLoopRotatedHandoffs = new Map();
      run = await this.store.mutateRun(
        runId,
        (cur) => {
          preLoopRotatedHandoffs.clear();
          const resolvedMutIdx = resolveTargetIdx(cur.steps, cur.currentStepIndex || 0);
          if (String(targetStepId || '').trim() || (typeof startFromStepIndex === 'number' && startFromStepIndex >= 0 && startFromStepIndex < cur.steps.length)) {
            cur.currentStepIndex = resolvedMutIdx;
            const jumpedStep = cur.steps?.[resolvedMutIdx];
            if (cur.pendingDesignerEscalation && jumpedStep?.id !== cur.pendingDesignerEscalation.stepId) {
              cur.pendingDesignerEscalation = null;
            }
          }
          if (clearDesignerEscalation && cur.pendingDesignerEscalation) {
            cur.pendingDesignerEscalation = null;
            cur.logs = [
              ...(cur.logs || []).slice(-80),
              { at: new Date().toISOString(), text: '↩️ 已按你的操作结束本轮设计核实，交回实施方直接执行' },
            ];
          }
          if (userConfirmedRecoveryOverride) {
            cur.legacyStopUnverified = false;
            cur.legacyStopVerified = true;
            // Bind user's recovery confirmation to the exact confirmed-stopped attempt IDs until actual dispatch (R2-7)!
            if (curTargetStep && Array.isArray(entryGateRes?.confirmedRecoveryAttemptIds) && entryGateRes.confirmedRecoveryAttemptIds.length > 0) {
              cur.pendingRecoveryOverride = {
                stepId: curTargetStep.id,
                attemptIds: Array.from(new Set(entryGateRes.confirmedRecoveryAttemptIds)),
              };
            }
          }
          if (resolvedDiscardFlag) {
            // Persist corrupt-round discard confirmation across intermediate pre-dispatch pauses (e.g. AgY readonly gate! R2-4)
            const discardStep = cur.steps?.[cur.currentStepIndex];
            if (discardStep) {
              cur.pendingCorruptReviewDiscard = {
                stepId: discardStep.id,
                manifestId: resolvedDiscardManifestId,
              };
            }
          }
          const activeTargetStep = cur.steps?.[cur.currentStepIndex];
          if (forceFullReviewOnce && activeTargetStep?.kind === 'parallel_review') {
            // Persist explicit full-review intent across intermediate pre-dispatch pauses (e.g. AgY readonly gate)
            cur.pendingFullReviewStepId = activeTargetStep.id;
          } else if (cur.pendingFullReviewStepId && activeTargetStep?.id !== cur.pendingFullReviewStepId) {
            cur.pendingFullReviewStepId = '';
          }
          const wasPausedOrError = [
            'paused_for_user',
            'paused_interrupted',
            'paused_gate',
            'paused_step',
            'paused_context_high',
            'error',
          ].includes(cur.status);
          if (wasPausedOrError) {
            const shouldResetRejects = shouldResetReviewRejectCountOnResume(cur, {
              hasUserDecisionNote: Boolean(pendingNote),
            });
            const hadNonZeroLoop = (cur.steps || []).some(
              (s) => (s.autoLoopCount || 0) > 0 || (shouldResetRejects && (s.consecutiveRejectCount || 0) > 0),
            );
            for (const s of cur.steps || []) {
              s.autoLoopCount = 0;
              s.escalationLoopCount = 0;
              s.preCheckBounceCount = 0;
              if (shouldResetRejects) s.consecutiveRejectCount = 0;
            }
            if (cur.pendingDesignerEscalation && cur.pendingDesignerEscalation.awaitingUserDecision) {
              cur.pendingDesignerEscalation = {
                ...cur.pendingDesignerEscalation,
                awaitingUserDecision: false,
                loopCount: 0,
              };
            }
            cur.pauseKind = '';
            cur.pauseResumeStepId = '';
            cur.pauseActionSpec = null;
            cur.pauseMeta = null;
            if (hadNonZeroLoop) {
              cur.logs = [
                ...(cur.logs || []).slice(-80),
                { at: new Date().toISOString(), text: '🔁 恢复执行：自动循环计数已重置' },
              ];
            }
          }
          if (useManagedNewCodexThread) {
            this._applyExactSlotOptionARotation(cur, {
              prevPauseKind,
              resolvedRotatePid,
              preLoopRotatedHandoffs,
            });
          }
          const cleanResetPid = String(resetSlotSessionPid || '').trim();
          if (cleanResetPid && cur.participants?.[cleanResetPid]) {
            const resetEp = cur.participants[cleanResetPid];
            const oldSid = resetEp.sessionId;
            if (oldSid) {
              this._markSpawnedSessionRotated(cur, resetEp.provider, oldSid);
            }
            const curSt = cur.steps?.[cur.currentStepIndex];
            preLoopRotatedHandoffs.set(
              cleanResetPid,
              getVerifiedRunHandoffMaterial(cur, {
                forRole: curSt?.kind === 'parallel_review' ? 'reviewer' : 'implementer',
                pid: cleanResetPid,
                reason: '用户选择切换全新干净会话重跑本阶段',
              }),
            );
            resetEp.sessionId = null;
            resetEp.mode = 'new';
            resetEp.creationOrigin = 'hub_spawned';
            resetEp.title = '';
            resetEp.userTakenOver = false;
            cur.logs = [
              ...(cur.logs || []).slice(-80),
              { at: new Date().toISOString(), text: `♻️ 已为槽位「${resetEp.label}」切换全新干净会话` },
            ];
          }
          if (pendingNote) {
            const targetStep = cur.steps[cur.currentStepIndex];
            cur.userDecisions = [
              ...(cur.userDecisions || []),
              {
                at: new Date().toISOString(),
                stepId: targetStep?.id || '',
                stepName: targetStep?.name || '',
                note: pendingNote,
              },
            ];
          }
          cur.activeExecutionId = executionId;
          cur.lastExecutionId = executionId;
        },
        { expectedVersion, lockToken },
      );

      claimedStart = true;
      await onClaimedStart?.({ runId, executionId, version: run.version });

      // Production wiring (R1-2, R2-2, R2-6): silently drain any deferred Zone C public copies / ledger settlements under held lockToken!
      if ((run.pendingPublicCopies?.length || 0) > 0 || (run.pendingLedgerSettlements?.length || 0) > 0) {
        const drainRes = await this.retryPendingPublicCopies(runId, { lockToken }).catch(() => null);
        if (drainRes?.run) run = drainRes.run;
      }

      let skipCtxOnce = Boolean(forceSkipContextCheck);
      let ephemeralOnce = Boolean(useEphemeralReadonlySession);
      let allowPromptReadonlyOnce = Boolean(allowPromptOnlyReadonly);
      let overrideOnce = Boolean(userConfirmedRecoveryOverride);
      let skipPreCheckOnce = Boolean(skipPreReviewCheckOnce);
      let discardCorruptOnce = resolvedDiscardFlag;
      let discardManifestIdOnce = resolvedDiscardManifestId;

      while (run.currentStepIndex < run.steps.length) {
        if (signal.aborted) throw new Error('ABORTED');

        run = await this.store.getRun(runId);
        if (!run) throw new Error(`工单已不存在：${runId}`);

        const stepIdx = run.currentStepIndex;
        const step = run.steps[stepIdx];
        if (!step) break;

        // 1~3. Gate check, attempt/ledger integrity check, zero-exception security gates, 0-token pre-review check & context guard
        const preflight = await this._runStepPreDispatchChecks(runId, run, step, stepIdx, {
          lockToken,
          executionId,
          signal,
          preLoopRotatedHandoffs,
          overrideOnce,
          ephemeralOnce,
          allowPromptReadonlyOnce,
          skipCtxOnce,
          skipPreReviewCheckOnce: skipPreCheckOnce,
          forceFullReviewOnce,
          discardCorruptOnce,
          discardManifestIdOnce,
        });
        if (preflight.paused) {
          return preflight.run;
        }
        run = preflight.run;
        if (step.kind === 'parallel_review') {
          skipPreCheckOnce = false;
        }
        if (preflight.bounced) {
          continue;
        }
        const { activeEsc, ephemeralSlotSet, rotatedHandoffs, reviewSkipPlan, preReviewCheckMarkdown = '' } = preflight;
        overrideOnce = false;
        ephemeralOnce = false;
        allowPromptReadonlyOnce = false;
        skipCtxOnce = false;
        forceFullReviewOnce = false;

        // 4. Mark step running via versioned commit
        const escDesignerLabel = activeEsc
          ? run.participants?.[activeEsc.designerPid || 'designer']?.label || '设计统筹'
          : '';
        const defaultRunningStatusMsg = activeEsc
          ? `正在由设计统筹「${escDesignerLabel}」核实 [${stepIdx + 1}/${run.steps.length}] ${step.name} 上报的阻断...`
          : `正在执行 [${stepIdx + 1}/${run.steps.length}] ${step.name}（第 ${(step.runCount || 0) + 1} 次）...`;
        run = await this.store.mutateRun(
          runId,
          (cur) => {
            cur.steps[stepIdx].status = 'running';
            if (!activeEsc) {
              cur.steps[stepIdx].runCount = (cur.steps[stepIdx].runCount || 0) + 1;
              cur.steps[stepIdx].autoLoopCount = (cur.steps[stepIdx].autoLoopCount || 0) + 1;
            }
            cur.status = 'running';
            cur.activeExecutionId = executionId;
            cur.pauseKind = '';
            cur.pauseReason = '';
            cur.pauseDetails = '';
            cur.pauseResumeStepId = '';
            cur.pauseActionSpec = null;
            // Consume persisted per-attempt recovery override & full-review intent atomically right when actual step dispatch starts (R2-7)!
            if (cur.pendingRecoveryOverride?.stepId === cur.steps[stepIdx]?.id) {
              cur.pendingRecoveryOverride = null;
            }
            if (cur.pendingFullReviewStepId && cur.pendingFullReviewStepId === cur.steps[stepIdx]?.id) {
              cur.pendingFullReviewStepId = '';
            }
            cur.statusMessage = defaultRunningStatusMsg;
            cur.logs = [...(cur.logs || []).slice(-80), { at: new Date().toISOString(), text: `▶ ${defaultRunningStatusMsg}` }];
          },
          { lockToken },
        );

        const activeStep = run.steps[stepIdx];
        const seq = (run.history?.length || 0) + 1;
        const stepArtifactsDir = path.join(
          getRunArtifactsDir(run.workspacePath, run.id, this.runtimePaths),
          `seq-${String(seq).padStart(2, '0')}-${activeStep.id}`,
        );
        await ensureDir(stepArtifactsDir);

        blindReviewInFlight = activeStep.kind === 'parallel_review';
        liveBuffer = new LiveActivityBuffer({
          runId,
          executionId,
          stepId: activeStep.id,
          stepRunCount: activeStep.runCount,
          blindReviewInFlight,
          runtimePaths: this.runtimePaths,
          lockCheckFn: async () => {
            const lk = await readJsonSafe(runLockPath, null);
            return Boolean(lk && lk.lockToken === lockToken);
          },
        });

        let impactPromptMarkdown = '';
        if (activeStep.attachCoupling) {
          const impact = await analyzeWorkspaceImpact(run.workspacePath);
          const impactFilePath = path.join(stepArtifactsDir, 'coupling-impact.md');
          await fs.writeFile(impactFilePath, impact.markdown, 'utf8');
          impactPromptMarkdown = formatImpactForPrompt(impact, impactFilePath);
          run = await this.store.mutateRun(
            runId,
            (cur) => {
              cur.lastImpact = summarizeImpactForRun(impact);
            },
            { lockToken },
          );
        }

        const noteForThisStep = pendingNote;
        pendingNote = '';

        let transition;
        if (activeStep.kind === 'parallel_review') {
          const shouldDiscardCorrupt = discardCorruptOnce;
          const targetDiscardManifestId = discardManifestIdOnce;
          discardCorruptOnce = false;
          discardManifestIdOnce = '';
          transition = await this._runParallelReviewStep(run, activeStep, stepIdx, {
            impactPromptMarkdown,
            preReviewCheckMarkdown,
            rotatedHandoffs,
            noteForThisStep,
            artifactsDir: stepArtifactsDir,
            seq,
            signal,
            lockToken,
            executionId,
            liveBuffer,
            defaultRunningStatusMsg,
            ephemeralSlotSet,
            reviewSkipPlan,
            discardCorruptReviewRound: shouldDiscardCorrupt,
            discardManifestId: targetDiscardManifestId,
          });
        } else if (activeStep.kind === 'triage') {
          transition = await this._runTriageStep(run, activeStep, stepIdx, {
            impactPromptMarkdown,
            rotatedHandoffs,
            noteForThisStep,
            artifactsDir: stepArtifactsDir,
            seq,
            signal,
            lockToken,
            executionId,
            liveBuffer,
            defaultRunningStatusMsg,
            ephemeralSlotSet,
          });
        } else if (activeStep.kind === 'execute' && activeEsc) {
          transition = await this._runDesignerEscalationStep(run, activeStep, stepIdx, activeEsc, {
            impactPromptMarkdown,
            rotatedHandoffs,
            noteForThisStep,
            artifactsDir: stepArtifactsDir,
            seq,
            signal,
            lockToken,
            executionId,
            liveBuffer,
            defaultRunningStatusMsg,
            ephemeralSlotSet,
          });
        } else if (activeStep.kind === 'execute') {
          transition = await this._runExecuteStep(run, activeStep, stepIdx, {
            rotatedHandoffs,
            noteForThisStep,
            artifactsDir: stepArtifactsDir,
            seq,
            signal,
            lockToken,
            executionId,
            liveBuffer,
            defaultRunningStatusMsg,
            ephemeralSlotSet,
          });
        } else if (activeStep.kind === 'handoff') {
          transition = await this._runHandoffStep(run, activeStep, stepIdx, {
            noteForThisStep,
            artifactsDir: stepArtifactsDir,
            seq,
            signal,
            lockToken,
            executionId,
            liveBuffer,
            defaultRunningStatusMsg,
            ephemeralSlotSet,
          });
        } else {
          throw new Error(`未知阶段类型：${activeStep.kind}`);
        }

        blindReviewInFlight = false;
        await liveBuffer.shutdown({ deleteFile: true });
        liveBuffer = null;

        // If step already settled & transitioned inside `_settleStepReceipt`, reload and check status
        if (transition?.alreadySettled) {
          run = await this.store.getRun(runId);
          if (!run || run.status !== 'running') return run;
          // Central scheduler back-edge maxLoops guard (R2-41):
          // Skip when staying on `activeStep` for A->D escalation or D->A return (governed by `MAX_DESIGNER_ESCALATION_LOOPS`).
          const targetIdx = run.currentStepIndex;
          const isDesignerEscalationHop = Boolean(
            (targetIdx === stepIdx && run.pendingDesignerEscalation?.stepId === activeStep.id) ||
              (targetIdx === stepIdx && transition?.fromDesignerEscalation),
          );
          if (!isDesignerEscalationHop && targetIdx <= stepIdx && run.steps[targetIdx]) {
            const targetStep = run.steps[targetIdx];
            const loopCheck = evaluateBackEdgeLoopLimit(targetStep, {
              sourceStep: activeStep,
              allSteps: run.steps,
            });
            if (loopCheck.exceeded) {
              run = await this.store.mutateRun(
                runId,
                (cur) => {
                  cur.steps[targetIdx].status = 'paused';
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
                },
                { lockToken },
              );
              return run;
            }
          }
          continue;
        }

        // Apply transition for `parallel_review` / `handoff` via versioned commit
        if (transition.action === 'pause_for_user') {
          run = await this.store.mutateRun(
            runId,
            (cur) => {
              cur.steps[stepIdx].status = 'paused';
              cur.status = 'paused_for_user';
              cur.activeExecutionId = null;
              cur.pauseKind = transition.pauseKind || 'generic';
              cur.pauseReason = transition.pauseReason || `阶段「${activeStep.name}」暂停等待你裁决`;
              cur.pauseDetails = transition.details || '';
              cur.pauseMeta = transition.pauseMeta || null;
              cur.pauseResumeStepId = transition.continueTargetStepId || '';
              cur.pauseActionSpec = buildPauseActionSpec(cur, {
                pauseKind: cur.pauseKind,
                curStepIdx: stepIdx,
                continueTargetStepId: cur.pauseResumeStepId,
              });
              cur.statusMessage = cur.pauseReason;
              cur.logs = [...(cur.logs || []).slice(-80), { at: new Date().toISOString(), text: `⏸ 暂停：${cur.pauseReason}` }];
            },
            { lockToken },
          );
          return run;
        }

        if (transition.action === 'complete') {
          run = await this.store.mutateRun(
            runId,
            (cur) => {
              cur.steps[stepIdx].status = transition.passed ? 'passed' : 'done';
              cur.currentStepIndex = cur.steps.length;
              cur.status = 'completed';
              cur.activeExecutionId = null;
              cur.pauseKind = '';
              cur.pauseReason = transition.pauseReason || '工作流已全部完成';
              cur.pauseDetails = transition.details || '';
              cur.pauseActionSpec = null;
              cur.statusMessage = cur.pauseReason;
              cur.logs = [...(cur.logs || []).slice(-80), { at: new Date().toISOString(), text: `✅ ${cur.pauseReason}` }];
            },
            { lockToken },
          );
          await this._writeClosingAuditSummaryBestEffort(run);
          return run;
        }

        // Compute next index + central scheduler back-edge maxLoops guard (R2-41)
        let pausedByLoopCap = false;
        let pausedBySingleStep = false;
        run = await this.store.mutateRun(
          runId,
          (cur) => {
            cur.steps[stepIdx].status = transition.passed ? 'passed' : 'done';
            let targetIdx = stepIdx + 1;
            if (transition.action === 'goto' && transition.targetStepId) {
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
              return;
            }

            if (targetIdx <= stepIdx) {
              const tStep = cur.steps[targetIdx];
              const loopCheck = evaluateBackEdgeLoopLimit(tStep, {
                sourceStep: cur.steps[stepIdx],
                allSteps: cur.steps,
              });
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
                pausedByLoopCap = true;
                return;
              }
            }

            // Single-writer `mutateRun` reads the LATEST `cur.autoFlow` from disk — NEVER flips single-step back to auto!
            if (!cur.autoFlow) {
              const ns = cur.steps[cur.currentStepIndex];
              cur.status = 'paused_step';
              cur.activeExecutionId = null;
              cur.pauseKind = 'step';
              cur.pauseReason = `单步模式暂停：已完成「${activeStep.name}」，下一步将执行「${ns.name}」`;
              cur.pauseDetails = '你可直接点「继续执行」，或趁暂停调整后续阶段顺序与槽位。';
              cur.pauseActionSpec = null;
              cur.statusMessage = cur.pauseReason;
              cur.logs = [...(cur.logs || []).slice(-80), { at: new Date().toISOString(), text: `⏸ ${cur.pauseReason}` }];
              pausedBySingleStep = true;
            }
          },
          { lockToken },
        );

        if (run.status === 'completed' || pausedByLoopCap || pausedBySingleStep) {
          if (run.status === 'completed') {
            await this._writeClosingAuditSummaryBestEffort(run);
          }
          return run;
        }
      }

      return run;
    } catch (err) {
      if (liveBuffer) {
        await liveBuffer.shutdown({ deleteFile: true });
        liveBuffer = null;
      }
      if (err?.preDispatchGate && !claimedStart) {
        // Pre-dispatch gate rejection (version conflict, re-exec blocked, invalid workflow, session lock):
        // rethrow cleanly to caller WITHOUT overwriting the run's existing pause/error state!
        throw err;
      }
      const latestAttemptsForPause = await this.store.listRunAttempts(runId).catch(() => []);
      const findLatestUnsettledForStep = (stepId) =>
        this._selectBlockedAttemptForPause(err, latestAttemptsForPause, stepId);

      if (err?.message === 'ABORTED' || signal.aborted) {
        return (
          (await this.store
            .mutateRun(
              runId,
              (cur) => {
                const curStepId = cur.steps?.[cur.currentStepIndex || 0]?.id || '';
                const matched = findLatestUnsettledForStep(curStepId);
                markRunAsInterrupted(cur, {
                  source: 'manual_stop',
                  sourceAttempt: matched || null,
                });
                cur.logs = [...(cur.logs || []).slice(-80), { at: new Date().toISOString(), text: '⏹ 已手动急停' }];
              },
              { lockToken },
            )
            .catch(() => null)) || run
        );
      }

      // All public error writes pass through `sanitizePublicError` while `blindReviewInFlight === true` (R2-52)!
      const { publicMessage } = sanitizePublicError(err, { blindReviewInFlight });
      const pauseKind = err?.pauseKind || '';

      return (
        (await this.store
          .mutateRun(
            runId,
            (cur) => {
              const idx = cur.currentStepIndex || 0;
              const curStep = cur.steps?.[idx];
              cur.activeExecutionId = null;
              // Ensure Option A permanent protection flag is persisted even if error bypassed inner catch (R1-1, R2-7)
              if (err?.userTakenOver && err?.takenOverSessionId) {
                this._markSpawnedSessionRotated(cur, 'codex', err.takenOverSessionId, { userTakenOver: true });
              }
              const matched = curStep ? findLatestUnsettledForStep(curStep.id) : null;
              if (pauseKind) {
                if (curStep) curStep.status = 'paused';
                cur.status = 'paused_for_user';
                cur.pauseKind = pauseKind;
                cur.pauseReason = publicMessage;
                cur.pauseMeta = err?.takenOverParticipantId
                  ? {
                      targetParticipantId: err.takenOverParticipantId,
                      targetSessionId: err.takenOverSessionId || err.writerLockedSessionId || '',
                    }
                  : null;
                cur.pauseDetails = err?.userTakenOver
                  ? '检测到你在 Codex 桌面端接管了该对话，已按方案 A 永久保护原对话。'
                  : pauseKind === 'codex_thread_writer_locked'
                    ? '该 Codex 对话当前正被另一进程（通常是 Codex 桌面端打开查看）持有写入锁；你可以切走桌面端该对话后重试沿用，或直接改用新受管对话继续（原对话保留不动）。'
                    : '';
                const firstPid =
                  err?.takenOverParticipantId ||
                  getEffectiveStepParticipantIds(cur, curStep)[0] ||
                  curStep?.participants?.[0];
                const effPol = curStep ? resolveEffectiveWritePolicy(curStep, cur.participants?.[firstPid], cur) : null;
                cur.pauseActionSpec = buildPauseActionSpec(cur, {
                  pauseKind,
                  curStepIdx: idx,
                  sourceAttempt: matched || null,
                  canRerunCurrent: effPol ? effPol.effectivePolicy !== 'workspace-write' : curStep?.writePolicy !== 'workspace-write',
                });
                cur.statusMessage = publicMessage;
                cur.logs = [...(cur.logs || []).slice(-80), { at: new Date().toISOString(), text: `⏸ ${publicMessage}` }];
              } else {
                if (curStep) curStep.status = 'error';
                cur.status = 'error';
                const firstPid = getEffectiveStepParticipantIds(cur, curStep)[0] || curStep?.participants?.[0];
                const effPol = curStep ? resolveEffectiveWritePolicy(curStep, cur.participants?.[firstPid], cur).effectivePolicy : 'read-only';
                const isWritableError = effPol === 'workspace-write';
                cur.pauseKind = err?.effectUnknown ? 'effect_unknown' : isWritableError ? 'error_writable' : 'error';
                cur.pauseReason = publicMessage;
                cur.pauseDetails = isWritableError
                  ? '本阶段具有工作区写入权限，请先核查工作区实际改动，再点击下方按钮确认重跑或仅补回执。'
                  : '';
                cur.pauseActionSpec = isWritableError
                  ? buildPauseActionSpec(cur, {
                      pauseKind: cur.pauseKind,
                      curStepIdx: idx,
                      sourceAttempt: matched || null,
                      canRerunCurrent: false,
                    })
                  : null;
                cur.statusMessage = `执行出错：${publicMessage}`;
                cur.logs = [...(cur.logs || []).slice(-80), { at: new Date().toISOString(), text: `❌ 错误：${publicMessage}` }];
              }
            },
            { lockToken },
          )
          .catch(() => null)) || run
      );
    } finally {
      this.drainingRuns.add(runId);
      try {
        if (liveBuffer) await liveBuffer.shutdown({ deleteFile: true });
        // Wait for all in-flight `handleTurnProgress` mutations BEFORE releasing `run-*.lock` (R1-5, R2-20)!
        await this._awaitPendingProgressMutations(runId);
        this.activeControllers.delete(runId);
        await releaseAtomicLock(runLockPath, lockToken);
      } finally {
        this.drainingRuns.delete(runId);
        this._notifyDrainComplete(runId);
      }
    }
  }
}

applyRunnerControlAndOutboxMethods(ReviewHubRunner);
applyRunnerPreflightMethods(ReviewHubRunner);
applyRunnerReceiptRepairMethods(ReviewHubRunner);
applyRunnerTurnMethods(ReviewHubRunner);
applyRunnerStepMethods(ReviewHubRunner);
