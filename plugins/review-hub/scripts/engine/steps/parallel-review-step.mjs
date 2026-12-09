import path from 'node:path';
import { writeJsonAtomic } from '../../paths.mjs';
import { canReexecuteAttempt } from '../../providers.mjs';
import { sha256Hex } from '../locks.mjs';
import {
  deduplicateRoundIssueIds,
  classifyReviewIssuesForFocus,
  evaluateParallelReviewStep,
  findActiveUnsettledReviewManifestBatch,
  resolveParallelReviewSkipPlan,
  applyParallelReviewTransitionInMutation,
  findPriorTriageForReviewStep,
} from '../receipts-and-routing.mjs';

// =============================================================================
// Parallel Blind-Review Round Orchestration & Single Atomic Unblinding Commit
// =============================================================================

class ParallelReviewStepMixin {
  async _runParallelReviewStep(
    run,
    step,
    stepIdx,
    {
      impactPromptMarkdown,
      preReviewCheckMarkdown = '',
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
      reviewSkipPlan = null,
      discardCorruptReviewRound = false,
      discardManifestId = '',
    },
  ) {
    // Re-check parallel slot uniqueness right before dispatch (R2-58)
    const uniqueSlots = new Set(step.participants || []);
    if (uniqueSlots.size !== (step.participants || []).length) {
      throw new Error(`并行评审阶段「${step.name}」包含重复槽位 ID，派发前已拦截`);
    }

    const sourceReplyText = this.getUpstreamSummaryForStep(run);

    // Partial-crash resume support (R1-5, R1-14, R2-6, R2-17, R2-18, R2-20):
    // 1) Ignore obsolete unsettled attempts from earlier rounds ALREADY superseded by a newer committed round on `step.id`.
    // 2) If an active unsettled batch's manifest ALREADY committed to `run.history` (crashed while writing Zone C files),
    //    finish derived ledgers idempotently without re-running reviewers or appending duplicate history!
    // 3) Aggregate active unfinished attempts by `reviewInputManifestId` (survives multi-failure retries ex-1 -> ex-2 -> ex-3!)
    //    and preserve the original round's `frozen-manifest` whenever ANY peer submitted or became `receipt_unrecoverable`!
    let frozen = null;
    const recoveredRepliesByPid = new Map();
    const priorPendingLedgers = [];
    const allAttempts = await this.store.listRunAttempts(run.id);

    // Compute latest committed parallel_review boundary & active unsettled manifest batch via single shared helper
    const {
      resumeManifestId,
      resumeManifestBatch,
      committedManifestIds,
    } = findActiveUnsettledReviewManifestBatch(run, step, allAttempts, {
      currentExecutionId: executionId,
    });
    const historyCompletedAtByManifest = new Map();
    for (const h of run.history || []) {
      if (h.kind === 'parallel_review' && h.stepId === step.id && h.reviewInputManifestId && h.completedAt) {
        historyCompletedAtByManifest.set(h.reviewInputManifestId, h.completedAt);
      }
    }

    // Clean up any leftover unsettled attempts whose `reviewInputManifestId` ALREADY committed to `run.history`
    // (preserve original immutable `committedAt` so backfill NEVER advances business settlement time! R2-3)
    for (const a of allAttempts) {
      if (
        a.stepId !== step.id ||
        a.executionId === executionId ||
        a.settlementState === 'committed_to_history' ||
        a.settlementState === 'discarded_corrupt_round'
      ) {
        continue;
      }
      if (a.reviewInputManifestId && committedManifestIds.has(a.reviewInputManifestId)) {
        const origCommittedAt = historyCompletedAtByManifest.get(a.reviewInputManifestId) || a.createdAt || undefined;
        await this.store
          .writeAttemptLedger(run.id, a.executionId, a.stepId, a.stepRunCount || 1, a.participantId, {
            settlementState: 'committed_to_history',
            ...(origCommittedAt ? { committedAt: origCommittedAt } : {}),
          })
          .catch(() => {});
      }
    }

    if (resumeManifestId && resumeManifestBatch.length > 0) {
      // Honor explicit user confirmation to abandon the damaged old round FIRST (including persisted confirmation
      // preserved across intermediate pre-dispatch pauses like `readonly_enforcement_required`! R1-1, R2-4),
      // and NEVER swallow ledger write errors when marking the old round discarded!
      const persistedDiscard =
        run.pendingCorruptReviewDiscard && run.pendingCorruptReviewDiscard.stepId === step.id
          ? run.pendingCorruptReviewDiscard
          : null;
      const effectiveDiscardFlag = Boolean(discardCorruptReviewRound || persistedDiscard);
      const effectiveDiscardManifestId = String(discardManifestId || persistedDiscard?.manifestId || '').trim();
      const shouldExplicitlyDiscard = Boolean(
        effectiveDiscardFlag && (!effectiveDiscardManifestId || effectiveDiscardManifestId === resumeManifestId),
      );
      if (shouldExplicitlyDiscard) {
        for (const pAtt of resumeManifestBatch) {
          const recStop =
            pAtt.executionStopState === 'confirmed_stopped' || pAtt.deliveryState === 'not_sent'
              ? pAtt
              : await this._reconcileAttemptStopState(run, pAtt);
          if (recStop.executionStopState !== 'confirmed_stopped' && recStop.deliveryState !== 'not_sent') {
            throw new Error(`受损旧轮中槽位「${pAtt.participantLabel || pAtt.participantId}」尚未证实停机，暂不能作废旧轮`);
          }
        }
        for (const pAtt of resumeManifestBatch) {
          await this.store.writeAttemptLedger(run.id, pAtt.executionId, pAtt.stepId, pAtt.stepRunCount || 1, pAtt.participantId, {
            settlementState: 'discarded_corrupt_round',
          });
        }
        // Consume persisted corrupt-round discard confirmation ONLY AFTER all damaged attempts are durably discarded (R2-4)!
        if (persistedDiscard) {
          await this.store.mutateRun(
            run.id,
            (cur) => {
              if (cur.pendingCorruptReviewDiscard?.stepId === step.id) {
                cur.pendingCorruptReviewDiscard = null;
              }
            },
            { lockToken },
          );
          run.pendingCorruptReviewDiscard = null;
        }
        frozen = null;
      } else {
        // Try originating manifest pointer first (`reviewInputManifestExecId`), then any attempt in this manifest group (R1-5, R2-6)
        const candidates = [];
        const seenCand = new Set();
        const pushCand = (execId, rc) => {
          if (!execId) return;
          const key = `${execId}:${rc || 1}`;
          if (seenCand.has(key)) return;
          seenCand.add(key);
          candidates.push({ priorExecutionId: execId, priorStepRunCount: rc || 1 });
        };
        for (const a of resumeManifestBatch) {
          if (a.reviewInputManifestExecId) {
            pushCand(a.reviewInputManifestExecId, a.reviewInputManifestStepRunCount || a.stepRunCount || 1);
          }
        }
        // Prefer earliest attempt in this manifest group as origin fallback
        const ascBatch = [...resumeManifestBatch].sort(
          (a, b) => Date.parse(a.createdAt || a.updatedAt || 0) - Date.parse(b.createdAt || b.updatedAt || 0),
        );
        for (const a of ascBatch) {
          pushCand(a.executionId, a.stepRunCount || 1);
        }

        let reloaded = null;
        for (const cand of candidates) {
          const loaded = await this.loadFrozenReviewSnapshot(run, step, {
            priorExecutionId: cand.priorExecutionId,
            priorStepRunCount: cand.priorStepRunCount,
            artifactsDir,
          });
          if (loaded?.ok && loaded.manifest?.manifestId === resumeManifestId) {
            reloaded = loaded;
            break;
          }
        }

        if (!reloaded?.ok) {
          // Active unfinished round had submitted/unrecoverable peer(s), but its frozen manifest is missing/corrupted ->
          // Fail-Closed pause instead of silently re-freezing mutated live workspace files (R1-5, R2-6, R2-8)!
          return {
            action: 'pause_for_user',
            pauseKind: 'blind_review_contaminated',
            pauseReason: '断点恢复未找到原轮次冻结送审清单（可能已被清理或哈希校验失败），已阻断静默重冻活动文件',
            details: '原未结案轮次已有已交卷同伴，为确保两位评审基于完全一致的冻结副本，请点击下方确认按钮放弃受损旧轮并重跑完整双审。',
            pauseMeta: { corruptManifestId: resumeManifestId },
          };
        }

        // ALWAYS preserve the original round's frozen manifest across multi-failure retries!
        frozen = reloaded;
        // Pick the latest submitted attempt per participantId across ALL executions sharing this manifestId
        const submittedByPid = new Map();
        for (const pAtt of resumeManifestBatch) {
          if (pAtt.settlementState !== 'turn_completed_pending_publish') continue;
          if (pAtt.reviewInputManifestId !== reloaded.manifest.manifestId) continue;
          if (!submittedByPid.has(pAtt.participantId)) {
            submittedByPid.set(pAtt.participantId, pAtt);
          }
        }
        for (const pAtt of submittedByPid.values()) {
          const ep = run.participants?.[pAtt.participantId];
          if (!ep) continue;
          const rec = await this._recoverSubmittedReviewSlotReply(run, pAtt.participantId, ep, pAtt);
          if (rec?.recovered) {
            recoveredRepliesByPid.set(pAtt.participantId, {
              replyText: rec.replyText,
              sessionId: pAtt.sessionId || ep.sessionId,
              priorAttempt: pAtt,
            });
            priorPendingLedgers.push(pAtt);
          } else {
            // Recovery failed -> ledger is now `receipt_unrecoverable`; MUST re-verify stop state before re-running (R2-17)!
            const reconciled = await this._reconcileAttemptStopState(run, { ...pAtt, settlementState: 'receipt_unrecoverable' });
            const gate = canReexecuteAttempt(reconciled, 'manual_resume', { userConfirmedRecoveryOverride: false });
            if (!gate.allowed) {
              throw new Error(`已交卷槽位「${pAtt.participantLabel || pAtt.participantId}」答卷无法取回且停机未证实：${gate.reason}`);
            }
          }
        }
      }
    }

    if (!frozen) {
      frozen = await this.freezeReviewInputSnapshot(run, step, sourceReplyText, {
        artifactsDir,
        executionId,
        stepRunCount: step.runCount,
      });
      // Strict Fail-Closed when ANY selected review attachment fails to freeze (R2-19)!
      if (!frozen.ok) {
        const failedList = (frozen.failedDocs || []).map((f) => `${f.originalPath} (${f.error})`).join('、');
        return {
          action: 'pause_for_user',
          pauseKind: 'review_input_freeze_failed',
          pauseReason: `送审附件冻结失败，已拦截派发以防漏审或双审版本不一致：${failedList}`,
          details: '请确认上述送审文件路径存在且可读后重试，或在「更多」中更新关联文档列表。',
        };
      }
    }

    if (frozen.reusedFromPriorBatch) {
      await this.appendLog(
        run.id,
        `♻️ 断点恢复：已核验并复用原轮冻结副本与 ${recoveredRepliesByPid.size} 份已交卷评审答复，仅单槽补跑剩余评审`,
        { lockToken, blindReviewInFlight: true },
      );
    } else if (frozen.autoDetectedDocs.length > 0) {
      await this.appendLog(run.id, `📎 已冻结 ${frozen.allDocs.length} 份送审文档副本（含自动识别 ${frozen.autoDetectedDocs.length} 份）`, {
        lockToken,
        blindReviewInFlight: true,
      });
    }

    const priorTriageRec = findPriorTriageForReviewStep(run, step.id, step.runCount || 1);
    const priorTriage = priorTriageRec?.parsed || null;
    let priorTriageSummaryPath = '';
    if (priorTriage) {
      priorTriageSummaryPath = path.join(artifactsDir, 'prior-triage-summary.json');
      await writeJsonAtomic(priorTriageSummaryPath, priorTriage);
    }

    // Finalize single authoritative skip plan (carrying prior-round clean passes at 0 token cost
    // while guaranteeing any slot already in an active resumed manifest batch is never skipped!)
    const inFlightManifestPids =
      frozen.reusedFromPriorBatch && resumeManifestBatch.length > 0
        ? new Set(resumeManifestBatch.map((a) => a.participantId).filter(Boolean))
        : null;
    const planHasInFlightConflict = Boolean(
      reviewSkipPlan &&
        inFlightManifestPids &&
        (reviewSkipPlan.skippedPids || []).some((pid) => inFlightManifestPids.has(pid)),
    );
    const effectiveSkipPlan =
      reviewSkipPlan && !planHasInFlightConflict
        ? reviewSkipPlan
        : resolveParallelReviewSkipPlan(run, step, {
            forceFullReview: Boolean(discardCorruptReviewRound),
            rotatedPids: new Set(rotatedHandoffs?.keys() || []),
            excludedSkipPids: inFlightManifestPids,
          });
    const carriedByPid = new Map(
      (effectiveSkipPlan.carriedReviewers || []).map((r) => [r.participantId, r]),
    );
    const activeSlotEntries = (step.participants || [])
      .map((pid, idx) => ({ pid, idx }))
      .filter(({ pid }) => !carriedByPid.has(pid));

    if (effectiveSkipPlan.skippedPids.length > 0) {
      const skippedLabels = effectiveSkipPlan.carriedReviewers
        .map((r) => r.label || r.participantId)
        .join('、');
      const activeLabels = activeSlotEntries
        .map(({ pid }) => run.participants?.[pid]?.label || pid)
        .join('、');
      await this.appendLog(
        run.id,
        `⚡ 沿用第 ${effectiveSkipPlan.priorIteration || 1} 轮已通过评审「${skippedLabels}」（已跳过重复派发），本轮仅复审：${activeLabels}`,
        { lockToken, blindReviewInFlight: true },
      );
    }

    // Initialize live cards for all peer reviewers right away so user sees every slot live!
    const startedAtMs = Date.now();
    for (const pid of step.participants) {
      const ep = run.participants[pid];
      liveBuffer?.push({
        slotId: pid,
        slotLabel: ep?.label || pid,
        provider: ep?.provider || '',
        phase: carriedByPid.has(pid)
          ? 'skipped_prior_pass'
          : recoveredRepliesByPid.has(pid)
            ? 'submitted_waiting_peer'
            : 'dispatching',
        startedAtMs,
        elapsedSec: 0,
      });
    }

    // Run only active (non-skipped) reviewers in parallel with Zone A isolation & Zone B zero-plaintext checkpointing!
    // Preserves each slot's original `idx` so `tagPrefix` (R1/R2/...) stays stable across rounds.
    const settledList = await Promise.allSettled(
      activeSlotEntries.map(({ pid, idx }) =>
        this._executeParallelReviewSlot(run, step, pid, idx, {
          recovered: recoveredRepliesByPid.get(pid) || null,
          frozen,
          sourceReplyText,
          impactPromptMarkdown,
          preReviewCheckMarkdown,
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
        }),
      ),
    );

    const rejected = settledList.find((r) => r.status === 'rejected');
    if (rejected) {
      throw rejected.reason;
    }

    const rawItems = settledList.map((r) => r.value);
    const activeOutcomeByPid = new Map(rawItems.map((x) => [x.pid, x.outcome]));
    const mergedOutcomes = (step.participants || [])
      .map((pid) => activeOutcomeByPid.get(pid) || carriedByPid.get(pid))
      .filter(Boolean);
    const dedupedOutcomes = deduplicateRoundIssueIds(mergedOutcomes);

    // Strict Blind-Review Unblinding Gate (R1-13, R2-15, R2-18):
    // Validate ALL paired receipts & manifest consistency BEFORE committing `run.history` or writing ANY Zone C reply file!
    // NEVER leak raw validation errors (issue IDs / verdict / blocking terms) into public `pauseDetails` before unblinding!
    const unparsed = dedupedOutcomes.filter((r) => !r.parseOk);
    if (unparsed.length > 0) {
      // Store private diagnostics in dedicated `diagnostics/` root OUTSIDE `attemptsDir` so the strict
      // attempt-ledger scanner never misclassifies diagnostics as corrupt attempt ledgers (R2-5)!
      const diagPath = path.join(
        this.runtimePaths.stateDir,
        'diagnostics',
        run.id,
        executionId,
        `${step.id}-${step.runCount}`,
        'private-receipt-validation-diag.json',
      );
      await writeJsonAtomic(diagPath, {
        at: new Date().toISOString(),
        unparsed: unparsed.map((r) => ({ label: r.label, validationErrors: r.validationErrors || [] })),
      }).catch(() => {});
      const actualNudgesUsed = Math.max(
        0,
        ...rawItems.filter((item) => !item.outcome?.parseOk).map((item) => Number(item.nudgesAttempted || 0)),
      );
      return {
        action: 'pause_for_user',
        pauseKind: 'invalid_receipt_readonly',
        pauseReason: `${unparsed.map((r) => r.label).join('、')} 未输出合法结构化评审回执，已保持双盲密封（未公开任何单边正文）`,
        details:
          actualNudgesUsed > 0
            ? `已自动在原只读会话内催补 ${actualNudgesUsed} 次仍未通过结构化格式校验；为严守双盲原则本轮暂保持密封。已完成合规交卷的另一评审成果已自动保留，点击重跑时将优先复用已交卷成果、仅补跑未合规评审。`
            : '部分评审员的结构化回执校验未通过（本通道未执行同会话自动催补），为严守双盲原则本轮已保持密封；已完成合规交卷的另一评审成果已自动保留，请重跑本轮评审。',
      };
    }

    const manifestMismatch = rawItems.some((item) => item.manifestId !== frozen.manifest.manifestId);
    if (manifestMismatch) {
      return {
        action: 'pause_for_user',
        pauseKind: 'blind_review_contaminated',
        pauseReason: '检测到双评审引用的冻结送审清单不一致，已阻断解盲并暂停核查',
        details: '请重跑本轮评审以确保两位评审基于同一份冻结副本独立交卷。',
      };
    }

    // Always compute the authoritative routing decision for this frozen review round FIRST (R2-2),
    // pinning stable `targetStepId` even on `'next'` transitions so later step insertions never silently divert recipient!
    const rawEvaluated = evaluateParallelReviewStep({
      step,
      iteration: step.runCount,
      autoLoopCount: step.autoLoopCount,
      priorRejectCount: Number(step.consecutiveRejectCount) || 0,
      reviewers: dedupedOutcomes,
      priorTriage,
      hasNextStep: stepIdx + 1 < run.steps.length,
    });
    const evaluatedTransition =
      rawEvaluated.action === 'next'
        ? { ...rawEvaluated, targetStepId: run.steps[stepIdx + 1]?.id || null }
        : rawEvaluated;

    // Check observable workspace drift since freeze (R2-46)
    const drifted = await frozen.verifyWorkspaceDrift();
    const transition =
      drifted.length > 0
        ? {
            action: 'pause_for_user',
            pauseKind: 'review_input_changed',
            pauseReason: `评审期间原工作区送审文件发生变更（${drifted.map((d) => d.path).join('、')}），本轮评审针对的是修改前冻结副本`,
            details: '两位评审已严格基于同一份冻结副本交卷（已保留），请确认是沿用该评审结论还是针对最新修改重跑本轮评审。',
            pauseMeta: {
              frozenReviewDecision: {
                stepId: step.id,
                reviewInputManifestId: frozen.manifest.manifestId,
                transition: evaluatedTransition,
              },
            },
          }
        : evaluatedTransition;

    // Single Atomic Unblinding + Transition + Outbox Registration Commit (R1-13, R2-1, R2-2, R2-6, R2-7, R2-18):
    // `run.history`, step state transition, AND expected post-commit ledger/public-copy outbox items ALL commit
    // together in ONE atomic write — so even a crash/restart right after commit leaves missing copies & ledgers
    // durably queued for idempotent recovery!
    let outboxLedgerItems = [];
    let outboxPublicCopyItems = [];
    let skippedReviewCommitDueToStop = false;
    const inlineRepliesByKey = new Map();
    for (const item of rawItems) {
      inlineRepliesByKey.set(`${frozen.manifest.manifestId}:${item.pid}`, item.replyText);
    }

    const updatedAfterReview = await this.store.mutateRun(
      run.id,
      (cur) => {
        const nowIso = new Date().toISOString();
        skippedReviewCommitDueToStop = false;
        if (!this._canCommitExecutionSettlement(cur, executionId)) {
          skippedReviewCommitDueToStop = true;
          outboxLedgerItems = [];
          outboxPublicCopyItems = [];
          return;
        }
        const existingHist = (cur.history || []).find(
          (h) => h.kind === 'parallel_review' && h.reviewInputManifestId === frozen.manifest.manifestId,
        );
        const committedAtIso = existingHist?.completedAt || nowIso;
        if (!existingHist) {
          const revFocus = step.focus || 'code';
          cur.history = [
            ...(cur.history || []),
            {
              seq,
              stepId: step.id,
              stepName: step.name,
              kind: 'parallel_review',
              focus: revFocus,
              iteration: step.runCount,
              completedAt: committedAtIso,
              reviewInputManifestId: frozen.manifest.manifestId,
              reviewers: dedupedOutcomes,
              summary: dedupedOutcomes
                .map((r) => {
                  if (r.carriedPass) return `${r.label}=pass(沿用第${r.carriedFromIteration || 1}轮)`;
                  const cls = classifyReviewIssuesForFocus(r.issues || [], revFocus);
                  const blk = Array.isArray(r.issues) && r.issues.length > 0 ? cls.blockingCount : r.blockingCount || 0;
                  const advTag = cls.advisoryP1Count > 0 ? `,提醒${cls.advisoryP1Count}` : '';
                  return `${r.label}=${r.verdict}(${revFocus === 'design' ? 'P0阻塞' : '阻塞'}${blk}${advTag},补丁:${r.patchRisk})`;
                })
                .join(' | '),
            },
          ];
        }

        // Build deduped outbox ledger items + exact immutable public-copy provenance inside the SAME atomic commit!
        const ledgerMap = new Map();
        const addLedger = (execId, sId, rc, pid) => {
          const effRc = rc || 1;
          const k = `${execId}:${sId}:${effRc}:${pid}`;
          if (!ledgerMap.has(k)) {
            ledgerMap.set(k, {
              manifestId: frozen.manifest.manifestId,
              executionId: execId,
              stepId: sId,
              stepRunCount: effRc,
              pid,
              committedAt: committedAtIso,
              recordedAt: nowIso,
            });
          }
        };
        for (const item of rawItems) {
          if (item.reusedAttempt) {
            addLedger(
              item.reusedAttempt.executionId,
              item.reusedAttempt.stepId,
              item.reusedAttempt.stepRunCount,
              item.reusedAttempt.participantId,
            );
          } else {
            addLedger(item.executionId || executionId, step.id, step.runCount, item.pid);
          }
        }
        for (const oldAtt of allAttempts) {
          if (
            oldAtt.stepId === step.id &&
            oldAtt.reviewInputManifestId === frozen.manifest.manifestId &&
            oldAtt.settlementState !== 'committed_to_history' &&
            oldAtt.settlementState !== 'discarded_corrupt_round'
          ) {
            addLedger(oldAtt.executionId, oldAtt.stepId, oldAtt.stepRunCount || 1, oldAtt.participantId);
          }
        }
        outboxLedgerItems = Array.from(ledgerMap.values());

        outboxPublicCopyItems = rawItems.map((item) => {
          const ra = item.reusedAttempt || null;
          const effExecId = ra?.executionId || item.executionId || executionId;
          const effStepRunCount = ra?.stepRunCount || step.runCount;
          const canonicalAttemptId =
            ra?.attemptId || item.attemptId || `${run.id}:${effExecId}:${step.id}:${effStepRunCount}:${item.pid}`;
          const effProvider =
            ra?.provider || (ra?.codexChannel ? 'codex' : item.ep?.provider || cur.participants?.[item.pid]?.provider || 'agy');
          return {
            manifestId: frozen.manifest.manifestId,
            stepId: step.id,
            stepRunCount: effStepRunCount,
            executionId: effExecId,
            pid: item.pid,
            attemptId: canonicalAttemptId,
            receiptSha256: ra?.receiptSha256 || item.receiptSha256 || sha256Hex(item.replyText || ''),
            provider: effProvider,
            codexChannel: ra?.codexChannel || item.codexChannel || '',
            sessionId: ra?.sessionId || item.sessionId || item.ep?.sessionId || null,
            replyStepIndex: ra?.replyStepIndex ?? item.replyStepIndex ?? null,
            turnId: ra?.turnId ?? item.turnId ?? null,
            beforeTurnIds: ra?.beforeTurnIds || item.beforeTurnIds || [],
            attemptNonce: ra?.attemptNonce || item.attemptNonce || '',
            targetPath: path.join(artifactsDir, `${item.pid}-reply.md`),
            recordedAt: nowIso,
          };
        });

        this._registerPostCommitOutboxInMutation(cur, {
          ledgerItems: outboxLedgerItems,
          publicCopyItems: outboxPublicCopyItems,
        });

        applyParallelReviewTransitionInMutation(cur, stepIdx, transition);
      },
      { lockToken },
    );

    if (skippedReviewCommitDueToStop) {
      return { alreadySettled: true, abortedByInterrupt: true };
    }

    // Drain Zone C public copies & post-commit ledger marks via unified shared outbox drainer (R2-1, R2-2, R2-3, R2-6):
    // NEVER rolls back or flips the committed run to `error` on EBUSY/IO failure; clears succeeded items atomically!
    await this._drainPostCommitOutbox(run.id, {
      ledgerItems: outboxLedgerItems,
      publicCopyItems: outboxPublicCopyItems,
      inlineRepliesByKey,
      lockToken,
    });

    if (updatedAfterReview?.status === 'completed') {
      await this._writeClosingAuditSummaryBestEffort(updatedAfterReview);
    }

    return { alreadySettled: true };
  }
}

export function applyParallelReviewStepMethods(TargetClass) {
  const descs = Object.getOwnPropertyDescriptors(ParallelReviewStepMixin.prototype);
  delete descs.constructor;
  Object.defineProperties(TargetClass.prototype, descs);
}
