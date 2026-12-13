import fs from 'node:fs/promises';
import path from 'node:path';
import { isAbsoluteWorkspacePath, ensureDir, getRunArtifactsDir } from '../../paths.mjs';
import {
  resolvePreReviewCheckCommand,
  runPreReviewMachineCheck,
  formatPreReviewCheckMarkdown,
} from '../../pre-review-check.mjs';
import {
  resolveParticipantCreationOrigin,
  resolveEffectiveWritePolicy,
  resolveEffectiveTriageMode,
  resolveEffectiveDelegateTargetStepId,
} from '../schema-and-policy.mjs';
import {
  getEffectiveStepParticipantIds,
  buildPauseActionSpec,
  getVerifiedRunHandoffMaterial,
  isSeparatedImplementerSlot,
  shouldPauseOnContextHigh,
  findActiveUnsettledReviewManifestBatch,
  resolveParallelReviewSkipPlan,
  applyParallelReviewTransitionInMutation,
} from '../receipts-and-routing.mjs';

// =============================================================================
// Pre-Dispatch Security Gates, Option A Slot Rotation & Context Guard
// =============================================================================

function requiresNewManagedCodexThread(run, ep) {
  if (ep?.provider !== 'codex' || !ep.sessionId) return false;
  const spawned = (run.spawnedSessions || []).find(
    (s) => s.provider === 'codex' && s.sessionId === ep.sessionId,
  );
  return resolveParticipantCreationOrigin(ep, run.spawnedSessions) !== 'hub_spawned' ||
    spawned?.codexChannel !== 'exec';
}

class RunnerPreflightMixin {
  /**
   * Exact-slot Option A rotation (R1-1, R2-7, R2-14):
   * Rotate ONLY the affected slot (never healthy peer Codex slots!), and ONLY persist `userTakenOver: true`
   * when the pause was actually caused by takeover/collision (not transient `thread_exclusivity_unverified`)!
   */
  _applyExactSlotOptionARotation(
    cur,
    { prevPauseKind = '', resolvedRotatePid = null, preLoopRotatedHandoffs = null } = {},
  ) {
    const st = cur.steps?.[cur.currentStepIndex];
    const isConfirmedTakeoverPause =
      prevPauseKind === 'hub_thread_taken_over' || prevPauseKind === 'foreign_active_turn';
    const candidatePids = resolvedRotatePid
      ? [resolvedRotatePid]
      : getEffectiveStepParticipantIds(cur, st).filter((pid) => {
          const ep = cur.participants?.[pid];
          if (ep?.provider !== 'codex' || !ep.sessionId) return false;
          if (prevPauseKind === 'borrowed_codex_thread_guard') {
            return requiresNewManagedCodexThread(cur, ep);
          }
          if (isConfirmedTakeoverPause) {
            const sp = (cur.spawnedSessions || []).find((s) => s.provider === 'codex' && s.sessionId === ep.sessionId);
            return Boolean(ep.userTakenOver || sp?.userTakenOver);
          }
          return true;
        });
    for (const pid of candidatePids) {
      const ep = cur.participants?.[pid];
      if (ep?.provider === 'codex' && ep.sessionId) {
        const oldSid = ep.sessionId;
        const rotateRole = st?.kind === 'parallel_review' ? 'reviewer' : 'implementer';
        const rotateReason =
          prevPauseKind === 'codex_thread_writer_locked'
            ? '原 Codex 对话正被 Codex 桌面端占用写入锁（已保留原对话不动，改用新受管对话接班）'
            : isConfirmedTakeoverPause
              ? '原 Codex 对话已在桌面接管（按方案 A 永久保护）'
              : '切换全新受管 Codex 对话接班';
        preLoopRotatedHandoffs?.set(
          pid,
          getVerifiedRunHandoffMaterial(cur, { forRole: rotateRole, pid, reason: rotateReason }),
        );
        this._markSpawnedSessionRotated(cur, 'codex', oldSid, {
          userTakenOver: isConfirmedTakeoverPause,
        });
        ep.sessionId = null;
        ep.mode = 'new';
        ep.creationOrigin = 'hub_spawned';
        ep.userTakenOver = false;
      }
    }
  }

  /**
   * Executes all pre-dispatch checks before incrementing `step.runCount`:
   *  1. Human `gate` pause
   *  1b. `_assertCanDispatchStep` attempt/ledger integrity gate
   *  2a. Codex borrowed/non-exec thread guard
   *  2b. Zero-exception AgY read-only enforcement gate
   *  2c. Explicit absolute workspace requirement for writable steps
   *  3. Context guard, one-shot `rotateReviewersNextTurn` & Pre-Compact Sync
   */
  async _runStepPreDispatchChecks(
    runId,
    initialRun,
    step,
    stepIdx,
    {
      lockToken,
      executionId,
      signal,
      preLoopRotatedHandoffs,
      overrideOnce = false,
      ephemeralOnce = false,
      allowPromptReadonlyOnce = false,
      skipCtxOnce = false,
      skipPreReviewCheckOnce = false,
      forceFullReviewOnce = false,
      discardCorruptOnce = false,
      discardManifestIdOnce = '',
    },
  ) {
    let run = initialRun;

    // 1. Human Gate step
    if (step.kind === 'gate') {
      run = await this.store.mutateRun(
        runId,
        (cur) => {
          cur.steps[stepIdx].status = 'paused';
          cur.status = 'paused_gate';
          cur.activeExecutionId = null;
          cur.pauseKind = 'gate';
          cur.pauseReason = `到达人工闸门：${step.name}`;
          cur.pauseDetails = step.instructions || '请确认当前产出无误后点击「通过闸门，继续下一步」。';
          cur.pauseActionSpec = null;
          cur.statusMessage = cur.pauseReason;
          cur.logs = [...(cur.logs || []).slice(-80), { at: new Date().toISOString(), text: `🚧 ${cur.pauseReason}` }];
        },
        { lockToken },
      );
      return { paused: true, run };
    }

    // 1b. Per-step dispatch attempt & ledger integrity gate BEFORE `step.runCount++` (R1-1, R2-1, R2-2)!
    // Covers auto-advance and back-edge loops so starting from step 0 can NEVER bypass an unsettled writable step 1!
    const stepGateRes = await this._assertCanDispatchStep(run, step, {
      userConfirmedRecoveryOverride: overrideOnce,
      currentExecutionId: executionId,
      isPreClaimEntry: false,
    });

    const activeEsc =
      step.kind === 'execute' &&
      run.pendingDesignerEscalation &&
      run.pendingDesignerEscalation.stepId === step.id &&
      run.participants?.[run.pendingDesignerEscalation.designerPid || 'designer']
        ? run.pendingDesignerEscalation
        : null;

    let reviewSkipPlan = null;
    let isResumingPriorReviewBatch = false;
    if (step.kind === 'parallel_review') {
      const persistedDiscard =
        run.pendingCorruptReviewDiscard && run.pendingCorruptReviewDiscard.stepId === step.id
          ? run.pendingCorruptReviewDiscard
          : null;
      const effectiveDiscardFlag = Boolean(discardCorruptOnce || persistedDiscard);
      const effectiveDiscardManifestId = String(discardManifestIdOnce || persistedDiscard?.manifestId || '').trim();
      const { resumeManifestId, resumeManifestBatch } = findActiveUnsettledReviewManifestBatch(
        run,
        step,
        stepGateRes?.existingAttempts || [],
        { currentExecutionId: executionId },
      );
      const willDiscardResumeBatch = Boolean(
        resumeManifestId &&
          effectiveDiscardFlag &&
          (!effectiveDiscardManifestId || effectiveDiscardManifestId === resumeManifestId),
      );
      isResumingPriorReviewBatch = Boolean(resumeManifestId && !willDiscardResumeBatch);
      const inFlightManifestPids = isResumingPriorReviewBatch
        ? new Set(resumeManifestBatch.map((a) => a.participantId).filter(Boolean))
        : null;
      const hasPersistedFullReview = Boolean(
        run.pendingFullReviewStepId && run.pendingFullReviewStepId === step.id,
      );
      reviewSkipPlan = resolveParallelReviewSkipPlan(run, step, {
        forceFullReview: Boolean(
          forceFullReviewOnce || hasPersistedFullReview || run.rotateReviewersNextTurn || effectiveDiscardFlag,
        ),
        rotatedPids: new Set(preLoopRotatedHandoffs.keys()),
        excludedSkipPids: inFlightManifestPids,
      });
    }

    const effectivePids = activeEsc
      ? [activeEsc.designerPid || 'designer']
      : reviewSkipPlan
        ? reviewSkipPlan.activeParticipantIds
        : step.participants || [];

    // 2. Zero-exception pre-dispatch gates BEFORE `step.runCount++`!
    const ephemeralSlotSet = new Set();
    for (const pid of effectivePids) {
      const ep = run.participants?.[pid];
      if (!ep) continue;
      const policy = resolveEffectiveWritePolicy(step, ep, run);

      // Only server-recorded, managed exec sessions can be resumed.
      if (requiresNewManagedCodexThread(run, ep)) {
        const isUserExisting = resolveParticipantCreationOrigin(ep, run.spawnedSessions) === 'user_existing';
        run = await this.store.mutateRun(
          runId,
          (cur) => {
            cur.steps[stepIdx].status = 'paused';
            cur.status = 'paused_for_user';
            cur.activeExecutionId = null;
            cur.pauseKind = 'borrowed_codex_thread_guard';
            cur.pauseReason = `槽位「${ep.label}」绑定了${isUserExisting ? '你已有的' : '旧版受管'} Codex 桌面对话（${ep.sessionId.slice(0, 8)}），原对话已按安全策略保留`;
            cur.pauseDetails = '点击下方按钮改由新版静默后台通道新建受管对话接班。';
            cur.pauseActionSpec = buildPauseActionSpec(cur, {
              pauseKind: 'borrowed_codex_thread_guard',
              curStepIdx: stepIdx,
            });
            cur.statusMessage = cur.pauseReason;
          },
          { lockToken },
        );
        return { paused: true, run };
      }

      // 2b. AgY read-only enforcement gate (default Fail-Closed; supports ephemeral readonly OR explicit user-confirmed prompt-only reuse per sessionId on this run)
      if (policy.effectivePolicy === 'read-only' && ep.provider === 'agy' && ep.sessionId) {
        const spawned = (run.spawnedSessions || []).find((s) => s.provider === 'agy' && s.sessionId === ep.sessionId);
        const isProfileEnforced = Boolean(spawned?.readonlyProfile);
        const isUserApprovedPromptReadonly =
          Array.isArray(run.allowedPromptReadonlySessions) && run.allowedPromptReadonlySessions.includes(ep.sessionId);
        if (!isProfileEnforced && !isUserApprovedPromptReadonly) {
          if (ephemeralOnce) {
            ephemeralSlotSet.add(pid);
          } else if (allowPromptReadonlyOnce) {
            const approvedSid = ep.sessionId;
            run = await this.store.mutateRun(
              runId,
              (cur) => {
                const prev = Array.isArray(cur.allowedPromptReadonlySessions) ? cur.allowedPromptReadonlySessions : [];
                if (!prev.includes(approvedSid)) {
                  cur.allowedPromptReadonlySessions = [...prev, approvedSid];
                }
                cur.logs = [
                  ...(cur.logs || []).slice(-80),
                  {
                    at: new Date().toISOString(),
                    text: `⚠️ 已按你的放行确认，本工单允许直接复用已有 AgY 对话（${ep.label} · ${approvedSid.slice(0, 8)}）执行只读阶段（由提示词严格约束只读）`,
                  },
                ];
              },
              { lockToken },
            );
          } else {
            run = await this.store.mutateRun(
              runId,
              (cur) => {
                cur.steps[stepIdx].status = 'paused';
                cur.status = 'paused_for_user';
                cur.activeExecutionId = null;
                cur.pauseKind = 'readonly_enforcement_required';
                cur.pauseReason = `只读阶段「${step.name}」命中了已有的可写 AgY 对话（${ep.label}），已先暂停等你确认`;
                cur.pauseDetails =
                  '推荐点击绿色按钮改由独立只读临时会话执行（严格工具级只读，不改动原对话）；如果你希望保留原对话上下文来审，也可点击下方放行按钮，由提示词严格约束只读直接执行（仅对本工单该对话生效）。';
                cur.pauseActionSpec = buildPauseActionSpec(cur, {
                  pauseKind: 'readonly_enforcement_required',
                  curStepIdx: stepIdx,
                });
                cur.statusMessage = cur.pauseReason;
              },
              { lockToken },
            );
            return { paused: true, run };
          }
        }
      }

      // 2c. Explicit absolute workspace requirement for any writable step (R2-3, R2-4):
      // Drafts may omit workspacePath, but NEVER dispatch writable turns against empty/relative paths or process.cwd()!
      if (policy.effectivePolicy === 'workspace-write' && !isAbsoluteWorkspacePath(run.workspacePath || '')) {
        run = await this.store.mutateRun(
          runId,
          (cur) => {
            cur.steps[stepIdx].status = 'paused';
            cur.status = 'paused_for_user';
            cur.activeExecutionId = null;
            cur.pauseKind = 'workspace_required';
            cur.pauseReason = run.workspacePath
              ? `阶段「${step.name}」包含可写操作，但当前工作区路径（${run.workspacePath}）不是明确的绝对目录，已拦截派发`
              : `阶段「${step.name}」包含可写操作，但当前工单尚未指定工作区目录，已拦截派发`;
            cur.pauseDetails =
              '请先点击右上角「⚙ 更多」在「工作区」处填好项目真实绝对目录路径并保存，再点击下方按钮继续执行。';
            cur.pauseActionSpec = buildPauseActionSpec(cur, {
              pauseKind: 'workspace_required',
              curStepIdx: stepIdx,
            });
            cur.statusMessage = cur.pauseReason;
          },
          { lockToken },
        );
        return { paused: true, run };
      }
    }

    // 2d. 0-token local pre-review machine check gate (code review steps only, skipped on crash-resume or explicit skip):
    // Runs BEFORE `rotateReviewersNextTurn`, `step.runCount++`, AST coupling scan, and doc freezing so
    // failed local checks NEVER consume one-shot rotation, inflate first real review into "Round 2",
    // or burn LLM review `consecutiveRejectCount` / `maxLoops`!
    let preReviewCheckMarkdown = '';
    const isCodeReviewStep =
      step.kind === 'parallel_review' && (step.focus === 'code' || Boolean(step.attachCoupling));
    if (
      isCodeReviewStep &&
      !skipPreReviewCheckOnce &&
      !isResumingPriorReviewBatch &&
      isAbsoluteWorkspacePath(run.workspacePath || '')
    ) {
      const preCheckResolved = await resolvePreReviewCheckCommand(run, this.runtimePaths).catch(() => ({
        command: '',
        source: 'none',
      }));
      if (preCheckResolved.command) {
        run = await this.store.mutateRun(
          runId,
          (cur) => {
            cur.status = 'running';
            cur.activeExecutionId = executionId;
            cur.statusMessage = `🔎 正在执行送审前本地机检（0 token）：${preCheckResolved.command}`;
            cur.logs = [
              ...(cur.logs || []).slice(-80),
              { at: new Date().toISOString(), text: `🔎 正在执行送审前本地机检（0 token）：${preCheckResolved.command}` },
            ];
          },
          { lockToken },
        );
        const execCheckFn =
          typeof this.runPreReviewCheck === 'function' ? this.runPreReviewCheck : runPreReviewMachineCheck;
        const checkRes = await execCheckFn({
          command: preCheckResolved.command,
          workspacePath: run.workspacePath,
          signal,
        });
        if (signal?.aborted) throw new Error('ABORTED');
        const nextSeq = (run.history?.length || 0) + 1;
        const preCheckDir = path.join(
          getRunArtifactsDir(run.workspacePath, run.id, this.runtimePaths),
          `seq-${String(nextSeq).padStart(2, '0')}-${step.id}`,
        );
        await ensureDir(preCheckDir);
        const checkReportPath = path.join(preCheckDir, 'pre-review-check.md');
        const checkMd = formatPreReviewCheckMarkdown(checkRes, { reportPath: checkReportPath });
        await fs.writeFile(checkReportPath, checkMd, 'utf8').catch(() => {});
        const durSec = ((Number(checkRes.durationMs) || 0) / 1000).toFixed(1);

        if (checkRes.ok) {
          preReviewCheckMarkdown = checkMd;
          if ((Number(step.preCheckBounceCount) || 0) > 0) {
            run = await this.store.mutateRun(
              runId,
              (cur) => {
                if (cur.steps?.[stepIdx]) cur.steps[stepIdx].preCheckBounceCount = 0;
              },
              { lockToken },
            );
          }
          await this.appendLog(
            run.id,
            `✅ 送审前机检通过（${durSec}s）：${preCheckResolved.command}`,
            { lockToken, blindReviewInFlight: true },
          );
        } else {
          await this.appendLog(
            run.id,
            `❌ 送审前机检未通过（退出码 ${checkRes.exitCode}，耗时 ${durSec}s），已拦截送审以节省评审额度`,
            { lockToken, blindReviewInFlight: false },
          );
          const nextStep = run.steps?.[stepIdx + 1] || null;
          let fixTargetStep = null;
          if (nextStep?.kind === 'triage') {
            const tMode = resolveEffectiveTriageMode(nextStep, run.steps?.[stepIdx + 2] || null);
            if (tMode === 'delegate_to_execute') {
              const delId = resolveEffectiveDelegateTargetStepId(nextStep, run.steps?.[stepIdx + 2] || null);
              const delStep = delId ? run.steps.find((s) => s.id === delId && s.kind === 'execute') : null;
              fixTargetStep = delStep || nextStep;
            } else {
              fixTargetStep = nextStep;
            }
          } else if (nextStep?.kind === 'execute') {
            fixTargetStep = nextStep;
          }

          const nextBounceCount = (Number(step.preCheckBounceCount) || 0) + 1;
          const maxAutoPreCheckBounces = 2; // Fails 1 & 2 auto-bounce straight to fix; fail 3 pauses cleanly for user
          const canAutoBounce = Boolean(fixTargetStep && nextBounceCount <= maxAutoPreCheckBounces);
          const checkTransition = canAutoBounce
            ? {
                action: 'goto',
                targetStepId: fixTargetStep.id,
                passed: false,
                isReviewRejection: false, // Dedicated counter — NEVER burns LLM review `consecutiveRejectCount` / `maxLoops`!
                details: `送审前机检未通过（退出码 ${checkRes.exitCode}，第 ${nextBounceCount} 次），已直接退回「${fixTargetStep.name}」修复，未唤醒评审员。`,
              }
            : {
                action: 'pause_for_user',
                pauseKind: 'pre_review_check_failed',
                isReviewRejection: false,
                continueTargetStepId: fixTargetStep?.id || '',
                pauseReason: `送审前本地机检未通过（退出码 ${checkRes.exitCode}），已拦截送审以防白花评审额度`,
                details: checkRes.outputTail
                  ? `命令：${preCheckResolved.command}\n\n${checkRes.outputTail.slice(-900)}`
                  : `命令：${preCheckResolved.command}`,
              };

          let shouldContinueAfterBounce = false;
          let skippedCheckCommit = false;
          run = await this.store.mutateRun(
            runId,
            (cur) => {
              if (!this._canCommitExecutionSettlement(cur, executionId)) {
                skippedCheckCommit = true;
                return;
              }
              if (cur.steps?.[stepIdx]) {
                cur.steps[stepIdx].preCheckBounceCount = nextBounceCount;
              }
              cur.history = [
                ...(cur.history || []),
                {
                  seq: (cur.history?.length || 0) + 1,
                  stepId: step.id,
                  stepName: step.name,
                  kind: 'pre_review_check',
                  iteration: nextBounceCount,
                  completedAt: new Date().toISOString(),
                  passed: false,
                  command: preCheckResolved.command,
                  exitCode: checkRes.exitCode,
                  durationMs: checkRes.durationMs,
                  timedOut: Boolean(checkRes.timedOut),
                  outputTail: checkRes.outputTail || '',
                  reportPath: checkReportPath,
                  summary: `送审前机检未通过（退出码 ${checkRes.exitCode}）：${preCheckResolved.command}`,
                },
              ];
              const trRes = applyParallelReviewTransitionInMutation(cur, stepIdx, checkTransition);
              shouldContinueAfterBounce = Boolean(trRes?.shouldContinue);
            },
            { lockToken },
          );
          if (skippedCheckCommit || !shouldContinueAfterBounce || run.status !== 'running') {
            return { paused: true, run };
          }
          return { bounced: true, run };
        }
      }
    }

    // 3. Context guard & One-Shot `rotateReviewersNextTurn` (user confirmed!)
    const rotatedHandoffs = new Map(preLoopRotatedHandoffs);
    preLoopRotatedHandoffs.clear();
    const rotatePct = run.reviewerAutoRotatePct === 0 ? 0 : Math.max(40, Math.min(95, Number(run.reviewerAutoRotatePct) || 0));
    const implRotatePct =
      run.implementerAutoRotatePct === 0 ? 0 : Math.max(40, Math.min(95, Number(run.implementerAutoRotatePct) || 0));

    if (step.kind === 'parallel_review') {
      const forceRotateThisReview = Boolean(run.rotateReviewersNextTurn);
      const slotsToRotate = [];
      const reviewActivePids = reviewSkipPlan ? reviewSkipPlan.activeParticipantIds : step.participants || [];
      for (const pid of reviewActivePids) {
        if (ephemeralSlotSet.has(pid)) continue;
        const ep = run.participants?.[pid];
        if (!ep?.sessionId) continue;
        if (forceRotateThisReview) {
          slotsToRotate.push({ pid, oldId: ep.sessionId, pct: 0, reason: '用户点击了「下次评审换新对话（仅一次）」' });
          continue;
        }
        if (rotatePct > 0) {
          const ctx = await this.getContext(ep);
          if (ctx?.available && ctx.pct >= rotatePct) {
            slotsToRotate.push({ pid, oldId: ep.sessionId, pct: ctx.pct, reason: `上下文达 ${ctx.pct.toFixed(1)}%（≥${rotatePct}%）` });
          }
        }
      }
      if (slotsToRotate.length > 0 || forceRotateThisReview) {
        for (const rot of slotsToRotate) {
          rotatedHandoffs.set(
            rot.pid,
            getVerifiedRunHandoffMaterial(run, {
              forRole: 'reviewer',
              pid: rot.pid,
              oldPct: rot.pct,
              reason: rot.reason,
            }),
          );
        }
        // Atomically rotate sessions AND reset `rotateReviewersNextTurn` back to false!
        run = await this.store.mutateRun(
          runId,
          (cur) => {
            for (const rot of slotsToRotate) {
              const ep = cur.participants?.[rot.pid];
              if (!ep) continue;
              this._markSpawnedSessionRotated(cur, ep.provider, rot.oldId);
              ep.sessionId = null;
              ep.mode = 'new';
              ep.creationOrigin = 'hub_spawned';
              ep.title = '';
              ep.lastFullAnchorKey = '';
              cur.logs = [
                ...(cur.logs || []).slice(-80),
                {
                  at: new Date().toISOString(),
                  text: `♻️ 评审槽位「${ep.label}」已切换新干净会话（${rot.reason}）`,
                },
              ];
            }
            if (forceRotateThisReview) {
              cur.rotateReviewersNextTurn = false;
            }
          },
          { lockToken },
        );
      }
    } else {
      const defaultWarn = run.participants?.designer ? 70 : 65;
      const warnPct = Number(run.contextWarnPct) || defaultWarn;
      for (const pid of effectivePids) {
        if (ephemeralSlotSet.has(pid)) continue;
        const ep = run.participants?.[pid];
        if (!ep?.sessionId) continue;
        const ctx = await this.getContext(ep);
        if (!ctx?.available) continue;

        if (isSeparatedImplementerSlot(run, pid, ep) && implRotatePct > 0 && ctx.pct >= implRotatePct) {
          const oldId = ep.sessionId;
          rotatedHandoffs.set(
            pid,
            getVerifiedRunHandoffMaterial(run, {
              forRole: 'implementer',
              pid,
              oldPct: ctx.pct,
              reason: `上下文达 ${ctx.pct.toFixed(1)}%（≥${implRotatePct}%）`,
            }),
          );
          run = await this.store.mutateRun(
            runId,
            (cur) => {
              this._markSpawnedSessionRotated(cur, ep.provider, oldId);
              cur.participants[pid].sessionId = null;
              cur.participants[pid].mode = 'new';
              cur.participants[pid].creationOrigin = 'hub_spawned';
              cur.participants[pid].title = '';
              cur.participants[pid].lastFullAnchorKey = '';
              cur.logs = [
                ...(cur.logs || []).slice(-80),
                { at: new Date().toISOString(), text: `♻️ 实施槽位「${ep.label}」水位达 ${ctx.pct.toFixed(1)}%，已自动换新会话` },
              ];
            },
            { lockToken },
          );
          continue;
        }

        if (shouldPauseOnContextHigh(run, pid, ep, { ephemeralSession: ephemeralSlotSet.has(pid), stepKind: step.kind }) && !skipCtxOnce && ctx.pct >= warnPct) {
          const alreadySyncedAtLevel =
            ep.lastPreCompactUsedTokens &&
            Math.abs((Number(ctx.used) || 0) - Number(ep.lastPreCompactUsedTokens)) <= 15_000;
          let syncResult = null;
          if (ctx.pct < 85 && !alreadySyncedAtLevel) {
            await this.store.mutateRun(
              runId,
              (cur) => {
                cur.status = 'running';
                cur.statusMessage = `💾 槽位「${ep.label}」水位达 ${ctx.pct.toFixed(1)}%，正在执行压缩前精简落盘...`;
              },
              { lockToken },
            );
            syncResult = await this._runPreCompactSync(run, step, pid, ep, ctx, signal, { lockToken, executionId });
          }
          // Re-check manual stop AND live `pauseOnContextHigh` under held lock BEFORE committing `paused_context_high` (R2-5)!
          if (signal.aborted) throw new Error('ABORTED');
          let shouldPauseForContext = true;
          run = await this.store.mutateRun(
            runId,
            (cur) => {
              if (signal.aborted) {
                shouldPauseForContext = false;
                return;
              }
              if (!shouldPauseOnContextHigh(cur, pid, null, { ephemeralSession: ephemeralSlotSet.has(pid), stepKind: step.kind })) {
                shouldPauseForContext = false;
                cur.logs = [
                  ...(cur.logs || []).slice(-80),
                  { at: new Date().toISOString(), text: '⚡ 已切换为自动压缩不停模式，跳过手动压缩暂停并继续执行本阶段' },
                ];
                return;
              }
              if (cur.participants?.[pid]) {
                cur.participants[pid].lastFullAnchorKey = '';
              }
              cur.steps[stepIdx].status = 'paused';
              cur.status = 'paused_context_high';
              cur.activeExecutionId = null;
              cur.pauseKind = 'context_high';
              cur.pauseReason = syncResult?.ok
                ? `✅ 已为「${ep.label}」完成压缩前精简落盘（当前水位 ${ctx.pct.toFixed(1)}%），请去原对话敲 /compact`
                : ctx.pct >= 85
                  ? `槽位「${ep.label}」上下文已达 ${ctx.pct.toFixed(1)}%（≥85% 高危，已跳过压缩前落盘以防自动压缩），请先手动 /compact`
                  : `槽位「${ep.label}」上下文已达 ${ctx.pct.toFixed(1)}%（≥${warnPct}%），请先手动 /compact`;
              cur.pauseDetails =
                '点下方「📋 一键复制 /compact」→ 切到原对话粘贴回车 → 压完回来点「继续执行本阶段」（点「↻ 刷新上下文水位」可立即查看最新容量）。';
              cur.statusMessage = cur.pauseReason;
              cur.logs = [...(cur.logs || []).slice(-80), { at: new Date().toISOString(), text: `⚠️ ${cur.pauseReason}` }];
            },
            { lockToken },
          );
          if (signal.aborted) throw new Error('ABORTED');
          if (shouldPauseForContext) return { paused: true, run };
          break;
        }
      }
    }

    return {
      paused: false,
      bounced: false,
      run,
      activeEsc,
      effectivePids,
      ephemeralSlotSet,
      rotatedHandoffs,
      reviewSkipPlan,
      preReviewCheckMarkdown,
    };
  }
}

export function applyRunnerPreflightMethods(TargetClass) {
  const descs = Object.getOwnPropertyDescriptors(RunnerPreflightMixin.prototype);
  delete descs.constructor;
  Object.defineProperties(TargetClass.prototype, descs);
}
