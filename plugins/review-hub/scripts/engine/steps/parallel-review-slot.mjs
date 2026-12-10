import path from 'node:path';
import { readAgyReplyAtStep } from '../../context-tail.mjs';
import { buildParallelReviewPrompt, buildReviewFormatNudgePrompt } from '../../prompts.mjs';
import { probeCodexTurnTerminalState } from '../../providers.mjs';
import { sha256Hex } from '../locks.mjs';
import {
  normalizeReviewerOutcome,
  getVerifiedRunHandoffMaterial,
  shouldUseCompactInvariantsAnchor,
} from '../receipts-and-routing.mjs';

// =============================================================================
// Parallel Blind-Review Single-Slot Execution & Submitted-Reply Recovery
// =============================================================================

class ParallelReviewSlotMixin {
  async _recoverSubmittedReviewSlotReply(run, pid, ep, priorAtt, { allowCommitted = false } = {}) {
    const allowedState =
      priorAtt?.settlementState === 'turn_completed_pending_publish' ||
      (allowCommitted && priorAtt?.settlementState === 'committed_to_history');
    if (!priorAtt || !allowedState || !priorAtt.receiptSha256) {
      return null;
    }
    // Prefer immutable attempt provider over editable/deletable `run.participants[pid]` (R2-7)!
    const resolvedProvider =
      priorAtt.provider || (priorAtt.codexChannel ? 'codex' : ep?.provider || 'agy');
    const resolvedEp = {
      ...(ep || { id: pid }),
      provider: resolvedProvider,
      sessionId: priorAtt.sessionId || ep?.sessionId || null,
    };
    let replyText = '';
    try {
      if (typeof this.recoverSlotReply === 'function') {
        replyText = String((await this.recoverSlotReply({ run, pid, ep: resolvedEp, attempt: priorAtt })) || '');
      } else if (resolvedProvider === 'agy' && priorAtt.sessionId && typeof priorAtt.replyStepIndex === 'number') {
        const rec = await readAgyReplyAtStep(priorAtt.sessionId, priorAtt.replyStepIndex, this.runtimePaths);
        replyText = rec?.content || '';
      } else if (resolvedProvider === 'codex' && priorAtt.sessionId) {
        const probed = await probeCodexTurnTerminalState({
          threadId: priorAtt.sessionId,
          turnId: priorAtt.turnId || null,
          clientUserMessageId: priorAtt.attemptNonce || '',
          beforeTurnIds: priorAtt.beforeTurnIds || [],
          expectedReplySha256: priorAtt.receiptSha256 || '',
          allowExecSingleTurnMatch: priorAtt.codexChannel === 'exec',
          runtimePaths: this.runtimePaths,
        });
        if (!probed.foreignUserMessage) replyText = probed.replyText || '';
      }
    } catch {
      replyText = '';
    }
    if (replyText && sha256Hex(replyText) === priorAtt.receiptSha256) {
      return { replyText, recovered: true };
    }
    // Strictly decouple `settlementState` from `executionStopState` (v11 spec line 54, R2-20):
    // NEVER touch `executionStopState`, AND NEVER downgrade an already `committed_to_history` attempt back to `receipt_unrecoverable` (R2-6)!
    if (
      priorAtt.settlementState !== 'committed_to_history' &&
      priorAtt.executionId &&
      priorAtt.stepId &&
      priorAtt.participantId
    ) {
      await this.store
        .writeAttemptLedger(
          run.id,
          priorAtt.executionId,
          priorAtt.stepId,
          priorAtt.stepRunCount || 1,
          priorAtt.participantId,
          { settlementState: 'receipt_unrecoverable' },
        )
        .catch(() => {});
    }
    return null;
  }

  async _executeParallelReviewSlot(
    run,
    step,
    pid,
    idx,
    {
      recovered = null,
      frozen,
      sourceReplyText,
      impactPromptMarkdown,
      preReviewCheckMarkdown = '',
      priorTriage,
      priorTriageSummaryPath,
      rotatedHandoffs,
      noteForThisStep,
      signal,
      lockToken,
      liveBuffer,
      ephemeralSlotSet,
      executionId,
      defaultRunningStatusMsg,
      startedAtMs,
    },
  ) {
    let ep = { ...run.participants[pid] };
    const tagPrefix = `R${idx + 1}`;
    if (recovered) {
      const stableLabel = recovered.priorAttempt?.participantLabel || ep.label;
      return {
        pid,
        tagPrefix,
        ep: { ...ep, label: stableLabel },
        replyText: recovered.replyText,
        manifestId: frozen.manifest.manifestId,
        reusedAttempt: recovered.priorAttempt,
        outcome: normalizeReviewerOutcome(
          stableLabel,
          { ...ep, label: stableLabel, sessionId: recovered.sessionId || ep.sessionId },
          recovered.replyText,
          { tagPrefix, focus: step.focus || 'code' },
        ),
      };
    }

    const shortTitle = `[${ep.label.slice(0, 10)}#${step.runCount}] ${run.title.slice(0, 18)}`;
    const { zoneADir, reviewerFrozenDocs } = await frozen.materializeForReviewer();
    const promptFilePath = path.join(zoneADir, 'prompt.md');

    const effFocus = step.focus || 'code';
    const buildPrompt = (handoffOverride = '', targetEp = ep, isEphemeral = ephemeralSlotSet.has(pid)) => {
      const effectiveHandoff = handoffOverride || rotatedHandoffs?.get(pid) || '';
      const compactInvariants = shouldUseCompactInvariantsAnchor(targetEp, {
        focus: effFocus,
        ephemeralSession: isEphemeral,
        priorSessionHandoff: effectiveHandoff,
      });
      return {
        compactInvariants,
        promptText: buildParallelReviewPrompt({
          run,
          step,
          iteration: step.runCount,
          tagPrefix,
          sourceReplyText,
          impactMarkdown: impactPromptMarkdown || '',
          preReviewCheckMarkdown,
          priorTriage,
          priorTriageSummaryPath,
          priorSessionHandoff: effectiveHandoff,
          docPaths: frozen.allDocs,
          frozenDocs: reviewerFrozenDocs,
          userDecisionNote: noteForThisStep,
          existingSessionWarning: targetEp.provider === 'agy' && Boolean(targetEp.sessionId),
          compactInvariants,
        }),
      };
    };

    let { promptText, compactInvariants } = buildPrompt();
    let res;
    try {
      res = await this._runTrackedTurn(
        run,
        pid,
        ep,
        shortTitle,
        {
          role: pid,
          writePolicy: 'read-only',
          useReadonlyProfile: true,
          expectStructuredJson: true,
          workspacePath: run.workspacePath,
          promptText,
          promptFilePath,
          replyFilePath: '', // Zone B zero plaintext reply on disk until ALL reviewers pass validation!
          shortTitle,
          reviewInputManifestId: frozen.manifest.manifestId,
          reviewInputManifestExecId: frozen.manifest.executionId || executionId,
          reviewInputManifestStepRunCount: frozen.manifest.stepRunCount || step.runCount,
          signal,
        },
        {
          lockToken,
          liveBuffer,
          blindReviewInFlight: true,
          ephemeralSession: ephemeralSlotSet.has(pid),
          executionId,
          stepId: step.id,
          stepKind: step.kind,
          stepRunCount: step.runCount,
          defaultRunningStatusMsg,
          fullAnchorFocus: compactInvariants ? '' : effFocus,
        },
      );
    } catch (err) {
      // Locked Strategy 2.A & Codex 0.173+ writer-lock conflict:
      // If a `hub_spawned` Codex reviewer thread was taken over on desktop (`hub_thread_taken_over`)
      // OR is currently held open by Codex Desktop (`codex_thread_writer_locked`, positively `not_sent`),
      // leave the original desktop thread untouched, detach this slot cleanly, and seamlessly continue
      // this read-only parallel review on a brand-new managed Codex thread with verified handoff!
      const canAutoRotateCodexReviewer =
        (err?.pauseKind === 'hub_thread_taken_over' || err?.pauseKind === 'codex_thread_writer_locked') &&
        ep.provider === 'codex' &&
        Boolean(ep.sessionId) &&
        !ephemeralSlotSet.has(pid);
      if (canAutoRotateCodexReviewer) {
        const isWriterLock = err.pauseKind === 'codex_thread_writer_locked';
        const oldSid = ep.sessionId;
        const digest = getVerifiedRunHandoffMaterial(run, {
          forRole: 'reviewer',
          pid,
          reason: isWriterLock
            ? '原 Codex 评审对话正被 Codex 桌面端打开占用写入锁（已保留原对话不动，自动换新受管对话续审）'
            : '原 Codex 对话已在桌面接管（按方案 A 永久保护）',
        });
        await this.store.mutateRun(
          run.id,
          (cur) => {
            this._markSpawnedSessionRotated(cur, 'codex', oldSid, {
              userTakenOver: !isWriterLock,
            });
            if (cur.participants?.[pid]) {
              cur.participants[pid].sessionId = null;
              cur.participants[pid].mode = 'new';
              cur.participants[pid].creationOrigin = 'hub_spawned';
              cur.participants[pid].userTakenOver = false;
              cur.participants[pid].lastFullAnchorKey = '';
            }
            cur.logs = [
              ...(cur.logs || []).slice(-80),
              {
                at: new Date().toISOString(),
                text: isWriterLock
                  ? `♻️ 槽位「${ep.label}」原 Codex 对话正被桌面端占用写入锁，已保留原对话不动并自动切换新受管对话继续`
                  : `♻️ 槽位「${ep.label}」原 Codex 对话已按方案 A 永久保护，自动切换新受管对话继续`,
              },
            ];
          },
          { lockToken },
        );
        ep = { ...ep, sessionId: null, mode: 'new', creationOrigin: 'hub_spawned', lastFullAnchorKey: '' };
        ({ promptText, compactInvariants } = buildPrompt(digest, ep, false));
        try {
          res = await this._runTrackedTurn(
            run,
            pid,
            ep,
            shortTitle,
            {
              role: pid,
              writePolicy: 'read-only',
              useReadonlyProfile: true,
              expectStructuredJson: true,
              workspacePath: run.workspacePath,
              promptText,
              promptFilePath,
              replyFilePath: '',
              shortTitle,
              reviewInputManifestId: frozen.manifest.manifestId,
              reviewInputManifestExecId: frozen.manifest.executionId || executionId,
              reviewInputManifestStepRunCount: frozen.manifest.stepRunCount || step.runCount,
              signal,
            },
            {
              lockToken,
              liveBuffer,
              blindReviewInFlight: true,
              ephemeralSession: false,
              executionId,
              stepId: step.id,
              stepKind: step.kind,
              stepRunCount: step.runCount,
              defaultRunningStatusMsg,
              fullAnchorFocus: compactInvariants ? '' : effFocus,
            },
          );
        } catch (retryErr) {
          liveBuffer?.push({
            slotId: pid,
            slotLabel: ep.label || pid,
            provider: ep.provider,
            phase: 'failed',
            statusCode: retryErr?.errorCode || '',
            startedAtMs,
            elapsedSec: Math.round((Date.now() - startedAtMs) / 1000),
          });
          throw retryErr;
        }
      } else {
        liveBuffer?.push({
          slotId: pid,
          slotLabel: ep.label || pid,
          provider: ep.provider,
          phase: 'failed',
          statusCode: err?.errorCode || '',
          startedAtMs,
          elapsedSec: Math.round((Date.now() - startedAtMs) / 1000),
        });
        throw err;
      }
    }

    let winningExecId = executionId;
    let outcome = normalizeReviewerOutcome(ep.label, { ...ep, sessionId: res.sessionId || ep.sessionId }, res.replyText, {
      tagPrefix,
      focus: step.focus || 'code',
    });

    // Bounded in-place strictly read-only format nudge (default up to 2 tries):
    // Lets a reviewer self-correct missing/invalid JSON inside its own verified read-only session
    // WITHOUT aborting or stalling peer reviewers and WITHOUT leaking peer info!
    const maxNudges = Math.max(0, Number(this.maxAutoReceiptRepairs ?? 2) || 0);
    const initialSessionId = res.sessionId || ep.sessionId || '';
    const isEphemeralSlot = ephemeralSlotSet.has(pid);
    let nudgesAttempted = 0;
    for (let nudgeIdx = 1; !outcome.parseOk && !signal?.aborted && nudgeIdx <= maxNudges; nudgeIdx++) {
      if (!initialSessionId) {
        break;
      }
      liveBuffer?.push({
        slotId: pid,
        slotLabel: ep.label || pid,
        provider: ep.provider,
        phase: 'running',
        startedAtMs,
        elapsedSec: Math.round((Date.now() - startedAtMs) / 1000),
        message: `正在自动催补结构化评审回执（第 ${nudgeIdx}/${maxNudges} 次）...`,
      });
      const nudgeExecId = `${executionId}-fmt${nudgeIdx}`;
      const nudgePromptFilePath = path.join(zoneADir, `prompt-nudge-${nudgeIdx}.md`);
      const nudgeEp = {
        ...ep,
        sessionId: initialSessionId,
        mode: 'existing',
      };
      const nudgePromptText = buildReviewFormatNudgePrompt({
        run,
        step,
        iteration: step.runCount,
        tagPrefix,
        validationErrors: outcome.validationErrors || [],
        attemptNumber: nudgeIdx,
        maxAttempts: maxNudges,
      });
      let sentThisNudge = false;
      try {
        const nudgeRes = await this._runTrackedTurn(
          run,
          pid,
          nudgeEp,
          shortTitle,
          {
            role: pid,
            writePolicy: 'read-only',
            useReadonlyProfile: true,
            expectStructuredJson: true,
            requireSameSession: true,
            workspacePath: run.workspacePath,
            promptText: nudgePromptText,
            promptFilePath: nudgePromptFilePath,
            replyFilePath: '',
            shortTitle,
            reviewInputManifestId: frozen.manifest.manifestId,
            reviewInputManifestExecId: frozen.manifest.executionId || executionId,
            reviewInputManifestStepRunCount: frozen.manifest.stepRunCount || step.runCount,
            signal,
          },
          {
            lockToken,
            liveBuffer,
            blindReviewInFlight: true,
            ephemeralSession: isEphemeralSlot,
            continueEphemeralSessionId: isEphemeralSlot ? initialSessionId : '',
            executionId: nudgeExecId,
            stepId: step.id,
            stepKind: step.kind,
            stepRunCount: step.runCount,
            defaultRunningStatusMsg,
          },
        );
        sentThisNudge = true;
        nudgesAttempted += 1;
        if (nudgeRes?.sessionId && nudgeRes.sessionId !== initialSessionId) {
          await this.store
            .writeAttemptLedger(run.id, nudgeExecId, step.id, step.runCount, pid, {
              settlementState: 'discarded_corrupt_round',
            })
            .catch(() => {});
          break;
        }
        const nextOutcome = normalizeReviewerOutcome(
          ep.label,
          { ...nudgeEp, sessionId: initialSessionId },
          nudgeRes.replyText,
          { tagPrefix, focus: step.focus || 'code' },
        );
        if (nextOutcome.parseOk) {
          await this.store
            .writeAttemptLedger(run.id, winningExecId, step.id, step.runCount, pid, {
              settlementState: 'discarded_corrupt_round',
            })
            .catch(() => {});
          winningExecId = nudgeExecId;
          res = nudgeRes;
          ep = { ...nudgeEp, sessionId: initialSessionId };
          outcome = nextOutcome;
        } else {
          await this.store
            .writeAttemptLedger(run.id, nudgeExecId, step.id, step.runCount, pid, {
              settlementState: 'discarded_corrupt_round',
            })
            .catch(() => {});
          outcome = nextOutcome;
        }
      } catch (nudgeErr) {
        if (nudgeErr?.code === 'SAME_SESSION_MISMATCH') {
          await this.store
            .writeAttemptLedger(run.id, nudgeExecId, step.id, step.runCount, pid, {
              settlementState: 'discarded_corrupt_round',
            })
            .catch(() => {});
        }
        const isHardSecurityPause = Boolean(
          nudgeErr?.userTakenOver ||
            [
              'hub_thread_taken_over',
              'foreign_active_turn',
              'codex_readonly_surface_unverified',
              'thread_exclusivity_unverified',
              'codex_thread_writer_locked',
            ].includes(nudgeErr?.pauseKind),
        );
        if (signal?.aborted || nudgeErr?.message === 'ABORTED' || isHardSecurityPause) {
          throw nudgeErr;
        }
        if (!sentThisNudge && nudgeErr?.code === 'SAME_SESSION_REQUIRED') {
          break;
        }
        // Non-abort, non-takeover nudge failure: stop nudging and fall back cleanly to blind-sealed pause!
        break;
      }
    }

    // Zone B checkpoint: store ONLY pointer + manifestId + origin + receiptSha256 (ZERO plaintext reply on disk!)
    const receiptSha256 = sha256Hex(res.replyText || '');
    await this.store.writeAttemptLedger(run.id, winningExecId, step.id, step.runCount, pid, {
      settlementState: outcome.parseOk ? 'turn_completed_pending_publish' : 'unsettled',
      reviewInputManifestId: frozen.manifest.manifestId,
      reviewInputManifestExecId: frozen.manifest.executionId || executionId,
      reviewInputManifestStepRunCount: frozen.manifest.stepRunCount || step.runCount,
      receiptSha256,
      replyStepIndex: res.replyStepIndex ?? null,
      turnId: res.turnId ?? null,
    });

    // Emit safe blind-review-compliant "submitted, waiting for peer" status badge!
    liveBuffer?.push({
      slotId: pid,
      slotLabel: ep.label || pid,
      provider: ep.provider,
      phase: 'submitted_waiting_peer',
      startedAtMs,
      elapsedSec: Math.round((Date.now() - startedAtMs) / 1000),
    });

    return {
      pid,
      tagPrefix,
      ep,
      executionId: winningExecId,
      replyText: res.replyText,
      manifestId: frozen.manifest.manifestId,
      attemptId: res.attemptId || `${run.id}:${winningExecId}:${step.id}:${step.runCount}:${pid}`,
      receiptSha256,
      codexChannel: res.channel || '',
      beforeTurnIds: res.beforeTurnIds || [],
      sessionId: res.sessionId || ep.sessionId || null,
      replyStepIndex: res.replyStepIndex ?? null,
      turnId: res.turnId ?? null,
      attemptNonce: res.attemptNonce || '',
      nudgesAttempted,
      outcome,
    };
  }
}

export function applyParallelReviewSlotMethods(TargetClass) {
  const descs = Object.getOwnPropertyDescriptors(ParallelReviewSlotMixin.prototype);
  delete descs.constructor;
  Object.defineProperties(TargetClass.prototype, descs);
}
