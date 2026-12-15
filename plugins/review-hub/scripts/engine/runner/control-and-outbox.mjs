import fs from 'node:fs/promises';
import path from 'node:path';
import { ensureDir } from '../../paths.mjs';
import { acquireAtomicLock, releaseAtomicLock, takeoverDeadLock, sha256Hex } from '../locks.mjs';
import { sanitizePublicError } from '../live-and-blind.mjs';
import { resolveEffectiveWritePolicy } from '../schema-and-policy.mjs';
import {
  getEffectiveStepParticipantIds,
  evaluateParallelReviewStep,
  buildPauseActionSpec,
  isReadonlyReceiptRepairAttempt,
  applyParallelReviewTransitionInMutation,
  findPriorTriageForReviewStep,
} from '../receipts-and-routing.mjs';
import { recordSpawnedSessionOnRun } from '../store.mjs';

// =============================================================================
// Runner Lifecycle Control, Stop Notices, Atomic Gates & Public-Copy Outbox
// =============================================================================

class RunnerControlAndOutboxMixin {
  hasActiveController(runId) {
    return this.activeControllers.has(runId);
  }

  _notifyDrainComplete(runId) {
    const waiters = this.drainWaiters.get(runId);
    if (waiters) {
      this.drainWaiters.delete(runId);
      for (const fn of waiters) {
        try { fn(); } catch {}
      }
    }
  }

  async waitForDrain(runId, timeoutMs = 4000) {
    if (!this.drainingRuns.has(runId)) return true;
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const set = this.drainWaiters.get(runId);
        if (set) set.delete(onDone);
        resolve(ok);
      };
      const onDone = () => done(true);
      const timer = setTimeout(() => done(!this.drainingRuns.has(runId)), Math.max(200, timeoutMs));
      let set = this.drainWaiters.get(runId);
      if (!set) {
        set = new Set();
        this.drainWaiters.set(runId, set);
      }
      set.add(onDone);
      if (!this.drainingRuns.has(runId)) done(true);
    });
  }

  _trackProgressMutation(runId, promise) {
    let set = this.pendingProgressMutations.get(runId);
    if (!set) {
      set = new Set();
      this.pendingProgressMutations.set(runId, set);
    }
    set.add(promise);
    promise.finally(() => {
      const s = this.pendingProgressMutations.get(runId);
      if (s) {
        s.delete(promise);
        if (s.size === 0) this.pendingProgressMutations.delete(runId);
      }
    });
  }

  async _awaitPendingProgressMutations(runId) {
    const set = this.pendingProgressMutations.get(runId);
    if (!set || set.size === 0) return;
    await Promise.allSettled(Array.from(set));
  }

  isRunning(runId) {
    return this.activeControllers.has(runId) || this.drainingRuns.has(runId);
  }

  getActiveAgyTargets(runId) {
    const map = this.activeAgyTurns.get(runId);
    if (!map || map.size === 0) return [];
    const seen = new Set();
    const out = [];
    for (const entry of map.values()) {
      if (!entry?.sessionId || seen.has(entry.sessionId)) continue;
      seen.add(entry.sessionId);
      out.push({ ...entry });
    }
    return out;
  }

  hasActiveAgyTurn(runId, pid) {
    const map = this.activeAgyTurns.get(runId);
    if (!map || map.size === 0) return false;
    const cleanPid = String(pid || '').trim();
    for (const entry of map.values()) {
      if (entry?.pid === cleanPid && typeof entry?.nudgeFn === 'function') return true;
    }
    return false;
  }

  async nudgeActiveAgyTurn(runId, pid, { message = '', blindSafeWake = false } = {}) {
    const map = this.activeAgyTurns.get(runId);
    const cleanPid = String(pid || '').trim();
    let target = null;
    if (map) {
      for (const entry of map.values()) {
        if (entry?.pid === cleanPid && typeof entry?.nudgeFn === 'function') {
          target = entry;
          break;
        }
      }
    }
    if (!target) {
      throw new Error('该对话当前没有运行中的 AgY 回合（可能刚刚已结束），请刷新后再试');
    }
    // Server-authoritative blind-review zero-leak guard: during active blind review, ALWAYS force fixed neutral prompt!
    const forceBlindSafe = Boolean(target.blindReview || blindSafeWake);
    const res = await target.nudgeFn({
      message: forceBlindSafe ? '' : String(message || '').trim(),
      blindSafeWake: forceBlindSafe,
    });
    return {
      ok: true,
      mode: 'live_nudge',
      blindSafeWake: forceBlindSafe,
      provider: 'agy',
      sessionId: res?.sessionId || target.sessionId,
      label: target.label || cleanPid,
    };
  }

  stopRun(runId, expectedExecutionId = null) {
    const entry = this.activeControllers.get(runId);
    if (!entry) return false;
    if (expectedExecutionId && entry.executionId && entry.executionId !== expectedExecutionId) {
      return false;
    }
    entry.ctrl.abort();
    return true;
  }

  stopAll() {
    const ids = Array.from(this.activeControllers.keys());
    for (const id of ids) {
      this.stopRun(id);
    }
    return ids;
  }

  async appendLog(runIdOrRun, text, { lockToken = null, blindReviewInFlight = false } = {}) {
    const runId = typeof runIdOrRun === 'string' ? runIdOrRun : runIdOrRun?.id;
    if (!runId) return null;
    const safeText = blindReviewInFlight
      ? String(text || '').slice(0, 160)
      : String(text || '');
    try {
      return await this.store.mutateRun(
        runId,
        (cur) => {
          cur.logs = [...(cur.logs || []).slice(-80), { at: new Date().toISOString(), text: safeText }];
        },
        { lockToken },
      );
    } catch (err) {
      if (err?.code === 'RUN_DELETED' || err?.code === 'LOCK_FENCED') return null;
      throw err;
    }
  }

  async sendStopNoticesForRun(runId, { activeAgyTargets = [], run = null } = {}) {
    if (typeof this.notifyAgyStop !== 'function') {
      return { sent: [], skippedIdle: [], failed: [] };
    }
    const baseRun = run || (await this.store.getRun(runId));
    const candidates = new Map();
    for (const t of activeAgyTargets || []) {
      if (!t?.sessionId) continue;
      candidates.set(t.sessionId, {
        sessionId: t.sessionId,
        pid: t.pid || '',
        label: t.label || t.pid || 'AgY 对话',
        fallback: false,
      });
    }
    const curStep = baseRun?.steps?.[baseRun.currentStepIndex];
    const stopCandidatePids = Array.from(
      new Set([...(curStep?.participants || []), ...getEffectiveStepParticipantIds(baseRun, curStep)]),
    );
    for (const pid of stopCandidatePids) {
      const ep = baseRun?.participants?.[pid];
      if (ep?.provider === 'agy' && ep.sessionId && !candidates.has(ep.sessionId)) {
        candidates.set(ep.sessionId, {
          sessionId: ep.sessionId,
          pid,
          label: ep.label || pid,
          fallback: true,
        });
      }
    }
    if (candidates.size === 0) return { sent: [], skippedIdle: [], failed: [] };

    const results = await Promise.all(
      Array.from(candidates.values()).map(async (t) => {
        try {
          const res = await this.notifyAgyStop(t.sessionId, {
            checkRunning: true,
            requireConfirmedRunning: Boolean(t.fallback),
            label: t.label,
            runtimePaths: this.runtimePaths,
          });
          return { target: t, res: res || { ok: false, error: 'empty_result' } };
        } catch (err) {
          return { target: t, res: { ok: false, skipped: false, error: err?.message || String(err) } };
        }
      }),
    );

    const sent = [];
    const skippedIdle = [];
    const failed = [];
    for (const { target, res } of results) {
      if (res.skipped) skippedIdle.push({ ...target, reason: res.reason || 'skipped' });
      else if (res.ok) sent.push(target);
      else failed.push({ ...target, error: res.error || '发送失败' });
    }

    await this.store
      .mutateRun(runId, (latest) => {
        if (sent.length > 0) {
          const names = sent.map((t) => `${t.label}(${t.sessionId.slice(0, 8)})`).join('、');
          latest.logs = [
            ...(latest.logs || []).slice(-80),
            { at: new Date().toISOString(), text: `🛑 已向运行中的 AgY 对话发送急停消息：${names}` },
          ];
          if (
            latest.status === 'paused_interrupted' &&
            !String(latest.pauseDetails || '').includes('已向运行中的 AgY 对话')
          ) {
            latest.pauseDetails = `${latest.pauseDetails ? `${latest.pauseDetails}\n` : ''}已向运行中的 AgY 对话（${names}）发送停止消息，对方收到后会尽快停下。`;
          }
        } else if (skippedIdle.length > 0 && activeAgyTargets.length > 0) {
          latest.logs = [
            ...(latest.logs || []).slice(-80),
            { at: new Date().toISOString(), text: 'ℹ️ 对应 AgY 对话已处于空闲态，无需额外发送急停消息' },
          ];
        }
        if (failed.length > 0) {
          const errs = failed.map((f) => `${f.label}(${f.sessionId.slice(0, 8)}): ${f.error}`).join('；');
          latest.logs = [
            ...(latest.logs || []).slice(-80),
            { at: new Date().toISOString(), text: `⚠️ 向 AgY 对话发送急停消息失败：${errs}` },
          ];
        }
      })
      .catch(() => {});

    return { sent, skippedIdle, failed };
  }

  _recordSpawnedSessionOnRun(run, record) {
    return recordSpawnedSessionOnRun(run, record);
  }

  _markSpawnedSessionRotated(run, provider, sessionId, { userTakenOver = false } = {}) {
    if (!sessionId || !Array.isArray(run.spawnedSessions)) return;
    const rec = run.spawnedSessions.find((s) => s.provider === provider && s.sessionId === sessionId);
    if (rec) {
      rec.rotatedOut = true;
      if (userTakenOver) rec.userTakenOver = true;
    }
  }

  _recordOwnedClientId(run, provider, sessionId, clientId) {
    if (!sessionId || !clientId || !Array.isArray(run.spawnedSessions)) return;
    const rec = run.spawnedSessions.find((s) => s.provider === provider && s.sessionId === sessionId);
    if (rec) {
      if (!Array.isArray(rec.ownedClientIds)) rec.ownedClientIds = [];
      if (!rec.ownedClientIds.includes(clientId)) rec.ownedClientIds.push(clientId);
    }
  }

  /**
   * Dedicated atomic Human Gate commit (R1-6, R2-24, R2-56):
   * Validates version & gate identity, records user note ONCE, marks gate `done`,
   * and advances `currentStepIndex` (reaching `completed` if last step) BEFORE any background continuation!
   */
  async passGateAtomic(runId, { expectedVersion = null, gateStepId = '', userDecisionNote = '' } = {}) {
    const cleanNote = String(userDecisionNote || '').trim();
    let advancedToCompleted = false;
    const updated = await this.store.mutateRun(
      runId,
      (cur) => {
        const idx = cur.currentStepIndex || 0;
        const step = cur.steps?.[idx];
        if (cur.status !== 'paused_gate' || !step || step.kind !== 'gate') {
          throw new Error('当前工单未停在人工闸门，无法执行放行');
        }
        if (gateStepId && step.id !== gateStepId) {
          throw new Error(`闸门 ID 不匹配（当前为 ${step.id}，请求为 ${gateStepId}）`);
        }
        step.status = 'done';
        step.runCount = (step.runCount || 0) + 1;
        cur.currentStepIndex = idx + 1;
        cur.pauseKind = '';
        cur.pauseReason = '';
        cur.pauseDetails = '';
        cur.pauseActionSpec = null;
        if (cleanNote) {
          const nextStep = cur.steps?.[cur.currentStepIndex];
          cur.userDecisions = [
            ...(cur.userDecisions || []),
            {
              at: new Date().toISOString(),
              stepId: nextStep?.id || step.id,
              stepName: nextStep?.name || step.name,
              note: cleanNote,
            },
          ];
        }
        cur.logs = [
          ...(cur.logs || []).slice(-80),
          { at: new Date().toISOString(), text: `✅ 已通过人工闸门「${step.name}」` },
        ];
        if (cur.currentStepIndex >= cur.steps.length) {
          cur.status = 'completed';
          cur.pauseReason = '工作流所有阶段已执行完毕';
          cur.statusMessage = cur.pauseReason;
          advancedToCompleted = true;
        } else {
          // Atomically leave `paused_gate` so a restart before background execution never strands on a non-gate step (R2-15)!
          const nextStep = cur.steps?.[cur.currentStepIndex];
          cur.status = 'paused_step';
          cur.activeExecutionId = null;
          cur.pauseKind = 'step';
          cur.pauseReason = nextStep ? `已通过人工闸门，待继续执行「${nextStep.name}」` : '已通过人工闸门，待继续执行下一阶段';
          cur.statusMessage = cur.pauseReason;
        }
      },
      { expectedVersion },
    );
    if (advancedToCompleted && updated?.status === 'completed') {
      await this._writeClosingAuditSummaryBestEffort(updated);
    }
    return { updated, shouldContinue: !advancedToCompleted };
  }

  async passGate(runId, { expectedVersion = null, gateStepId = '', userDecisionNote = '' } = {}) {
    const { updated, shouldContinue } = await this.passGateAtomic(runId, {
      expectedVersion,
      gateStepId,
      userDecisionNote,
    });
    if (!shouldContinue) return updated;
    // Note already recorded atomically in `passGateAtomic` — do NOT duplicate into `userDecisions` (R1-6)!
    return this.executeWorkflow(runId, { expectedVersion: updated.version });
  }

  /**
   * Dedicated single-entry atomic settlement for "沿用本轮冻结评审结论" (`review_input_changed`, R2-2):
   * Reuses `applyParallelReviewTransitionInMutation` so `onPass: 'complete'`, `onPass: 'goto:<stepId>'`,
   * skipped intermediate steps, `maxLoops`, `autoFlow`, and step status match normal unblinding 100%!
   */
  async acceptFrozenReviewAtomic(
    runId,
    { expectedVersion = null, stepId = '', reviewInputManifestId = '', userDecisionNote = '' } = {},
  ) {
    const cleanNote = String(userDecisionNote || '').trim();
    let shouldContinue = false;
    const updated = await this.store.mutateRun(
      runId,
      (cur) => {
        const idx = cur.currentStepIndex || 0;
        const step = cur.steps?.[idx];
        if (cur.status !== 'paused_for_user' || cur.pauseKind !== 'review_input_changed' || !step || step.kind !== 'parallel_review') {
          throw new Error('当前工单未处于冻结评审结论待确认状态，无法沿用');
        }
        if (stepId && step.id !== stepId) {
          throw new Error(`阶段 ID 不匹配（当前为 ${step.id}，请求为 ${stepId}）`);
        }

        const cached = cur.pauseMeta?.frozenReviewDecision || null;
        if (reviewInputManifestId && cached?.reviewInputManifestId && cached.reviewInputManifestId !== reviewInputManifestId) {
          throw new Error('冻结评审清单标识不匹配，请刷新后重试');
        }

        let resolvedTransition = cached?.stepId === step.id && cached?.transition ? cached.transition : null;
        if (!resolvedTransition) {
          // Legacy pre-upgrade pause fallback: re-evaluate directly from the committed history entry!
          let histEntry = null;
          for (let i = (cur.history || []).length - 1; i >= 0; i--) {
            const h = cur.history[i];
            if (h.kind !== 'parallel_review' || h.stepId !== step.id) continue;
            if (reviewInputManifestId && h.reviewInputManifestId !== reviewInputManifestId) continue;
            histEntry = h;
            break;
          }
          if (!histEntry || !Array.isArray(histEntry.reviewers)) {
            throw new Error('未找到本轮已落盘的冻结评审历史记录，无法沿用');
          }
          const priorTriage =
            findPriorTriageForReviewStep(cur, step.id, histEntry.iteration || step.runCount || 1, {
              beforeHistorySeq: histEntry.seq,
            })?.parsed || null;
          const rawEval = evaluateParallelReviewStep({
            step,
            iteration: histEntry.iteration || step.runCount || 1,
            autoLoopCount: step.autoLoopCount || 1,
            priorRejectCount: Number(step.consecutiveRejectCount) || 0,
            reviewers: histEntry.reviewers,
            priorTriage,
            hasNextStep: idx + 1 < cur.steps.length,
          });
          resolvedTransition =
            rawEval.action === 'next' ? { ...rawEval, targetStepId: cur.steps[idx + 1]?.id || null } : rawEval;
        }

        const applyRes = applyParallelReviewTransitionInMutation(cur, idx, resolvedTransition, {
          fromAcceptFrozen: true,
        });
        shouldContinue = Boolean(applyRes?.shouldContinue);
        if (cleanNote) {
          const destStep = cur.steps?.[cur.currentStepIndex] || step;
          cur.userDecisions = [
            ...(cur.userDecisions || []),
            {
              at: new Date().toISOString(),
              stepId: destStep.id,
              stepName: destStep.name,
              note: cleanNote,
            },
          ];
        }
      },
      { expectedVersion },
    );
    if (updated?.status === 'completed') {
      await this._writeClosingAuditSummaryBestEffort(updated);
    }
    return { updated, shouldContinue };
  }

  async acceptFrozenReview(
    runId,
    { expectedVersion = null, stepId = '', reviewInputManifestId = '', userDecisionNote = '' } = {},
  ) {
    const { updated, shouldContinue } = await this.acceptFrozenReviewAtomic(runId, {
      expectedVersion,
      stepId,
      reviewInputManifestId,
      userDecisionNote,
    });
    if (!shouldContinue) return updated;
    return this.executeWorkflow(runId, { expectedVersion: updated.version });
  }

  _selectBlockedAttemptForPause(err, latestAttempts = [], stepId = '') {
    if (err?.blockedAttempt && (!stepId || err.blockedAttempt.stepId === stepId)) {
      return err.blockedAttempt;
    }
    const candidates = (Array.isArray(latestAttempts) ? latestAttempts : []).filter(
      (a) =>
        (!stepId || a.stepId === stepId) &&
        a.settlementState !== 'committed_to_history' &&
        a.settlementState !== 'discarded_corrupt_round' &&
        !isReadonlyReceiptRepairAttempt(a),
    );
    candidates.sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));
    return candidates[0] || null;
  }

  /**
   * Retries writing any deferred Zone C public review copies (AND any deferred post-commit ledger settlements)
   * that previously hit transient EBUSY/IO errors, keyed by `manifestId`, WITHOUT ever re-running or rolling back
   * the already-committed review (R1-2, R2-2, R2-3, R2-6)!
   * Strictly recovers the exact original reply verified by `receiptSha256` (`allowCommitted: true`) — never fabricates
   * a synthetic summary copy that would silently drop original reply prose!
   */
  async retryPendingPublicCopies(runId, { manifestId = '', lockToken = null } = {}) {
    // Acquire shared exclusive `run-<runId>.lock` when invoked standalone so manual retry and
    // `deleteRunSafely` / batch cleanup NEVER race or resurrect deleted artifacts (R2-2)!
    let ownedLockPath = null;
    let ownedLockToken = null;
    if (!lockToken) {
      const runLockPath = this.store.getRunLockPath(runId);
      let acquired = await acquireAtomicLock(runLockPath, {
        owner: 'runner_retry_public_copies',
        runId,
        state: 'retrying_public_copies',
      });
      if (!acquired.ok && acquired.code === 'LOCKED') {
        acquired = await takeoverDeadLock(runLockPath, {
          owner: 'runner_retry_public_copies',
          runId,
          state: 'retrying_public_copies',
        });
      }
      if (!acquired.ok) {
        const err = new Error('该工单当前正在运行、补录或清理删除中，禁止并发补写公开副本');
        err.code = 'RUN_LOCK_ACTIVE';
        throw err;
      }
      ownedLockPath = runLockPath;
      ownedLockToken = acquired.lockToken;
    }
    const effectiveLockToken = lockToken || ownedLockToken;

    try {
      const run = await this.store.getRun(runId);
      if (!run) throw new Error(`工单不存在: ${runId}`);
      const pendingCopies = Array.isArray(run.pendingPublicCopies) ? run.pendingPublicCopies : [];
      const pendingLedgers = Array.isArray(run.pendingLedgerSettlements) ? run.pendingLedgerSettlements : [];
      const targetCopies = manifestId ? pendingCopies.filter((p) => p.manifestId === manifestId) : pendingCopies;
      const targetLedgers = manifestId ? pendingLedgers.filter((p) => p.manifestId === manifestId) : pendingLedgers;
      if (targetCopies.length === 0 && targetLedgers.length === 0) {
        return { ok: true, written: 0, settledLedgers: 0, remaining: pendingCopies.length, remainingLedgers: pendingLedgers.length, run };
      }

      // 1. Drain any deferred post-commit attempt ledger settlements idempotently, preserving immutable `committedAt` (R2-1, R2-2, R2-3)
      const historyCompletedAtByManifest = new Map();
      const historyCompletedAtByAttempt = new Map();
      for (const h of run.history || []) {
        if (h.reviewInputManifestId && h.completedAt) {
          historyCompletedAtByManifest.set(h.reviewInputManifestId, h.completedAt);
        }
        if (h.sourceAttemptId && h.completedAt) historyCompletedAtByAttempt.set(h.sourceAttemptId, h.completedAt);
        if (h.repairedFromAttemptId && h.completedAt) historyCompletedAtByAttempt.set(h.repairedFromAttemptId, h.completedAt);
      }
      const settledLedgerKeys = new Set();
      const ledgerFailures = [];
      for (const item of targetLedgers) {
        const effRc = item.stepRunCount || 1;
        const k = `${item.executionId}:${item.stepId}:${effRc}:${item.pid}`;
        const canonicalAid = `${runId}:${item.executionId}:${item.stepId}:${effRc}:${item.pid}`;
        const immutableCommittedAt =
          item.committedAt ||
          (item.manifestId ? historyCompletedAtByManifest.get(item.manifestId) : '') ||
          historyCompletedAtByAttempt.get(canonicalAid) ||
          item.recordedAt ||
          undefined;
        try {
          await this.store.writeAttemptLedger(runId, item.executionId, item.stepId, effRc, item.pid, {
            settlementState: 'committed_to_history',
            ...(immutableCommittedAt ? { committedAt: immutableCommittedAt } : {}),
            ...(item.repairedByAttemptId ? { repairedByAttemptId: item.repairedByAttemptId } : {}),
          });
          settledLedgerKeys.add(k);
        } catch (err) {
          ledgerFailures.push({ key: k, error: err?.code || err?.message || 'LEDGER_WRITE_ERROR' });
        }
      }

      // 2. Retry deferred Zone C public copies: verify already-written file hash FIRST, else recover from adopted attempt (R2-6, R2-7)
      const allAttempts = targetCopies.length > 0 ? await this.store.listRunAttempts(runId).catch(() => []) : [];
      const succeededCopyKeys = new Set();
      const failures = [];
      const failureReasonsByKey = new Map();
      const isAdoptedState = (a) =>
        a?.settlementState === 'committed_to_history' || a?.settlementState === 'turn_completed_pending_publish';
      for (const item of targetCopies) {
        const copyKey = `${item.manifestId}:${item.pid}`;
        try {
          const matchesManifestAndHash = (a) =>
            (!item.manifestId || !a.reviewInputManifestId || a.reviewInputManifestId === item.manifestId) &&
            (!item.receiptSha256 || a.receiptSha256 === item.receiptSha256);
          let att = null;
          if (item.attemptId) {
            const byId = allAttempts.find((a) => a.attemptId === item.attemptId) || null;
            if (byId && isAdoptedState(byId) && matchesManifestAndHash(byId)) {
              att = byId;
            }
          }
          if (!att && item.executionId) {
            const byTuple = allAttempts.filter(
              (a) =>
                a.executionId === item.executionId &&
                a.stepId === item.stepId &&
                Number(a.stepRunCount || 1) === Number(item.stepRunCount || 1) &&
                a.participantId === item.pid &&
                isAdoptedState(a) &&
                matchesManifestAndHash(a),
            );
            if (byTuple.length === 1) att = byTuple[0];
          }
          if (!att && !item.attemptId && !item.executionId) {
            // Legacy item without attempt/execution identity: accept ONLY if uniquely resolved among adopted attempts!
            const legacyAdopted = allAttempts.filter(
              (a) =>
                a.stepId === item.stepId &&
                a.participantId === item.pid &&
                a.reviewInputManifestId === item.manifestId &&
                isAdoptedState(a) &&
                a.receiptSha256 &&
                matchesManifestAndHash(a),
            );
            if (legacyAdopted.length === 1) att = legacyAdopted[0];
          }

          // Check existing target file on disk FIRST (R2-6): if already written byte-identically to expected SHA-256, clear without re-querying provider!
          const expectedHash = item.receiptSha256 || att?.receiptSha256 || '';
          if (expectedHash && item.targetPath) {
            const existingDiskText = await fs.readFile(item.targetPath, 'utf8').catch(() => null);
            if (existingDiskText !== null && sha256Hex(existingDiskText) === expectedHash) {
              succeededCopyKeys.add(copyKey);
              continue;
            }
          }

          let replyText = '';
          const effectiveAtt = att
            ? {
                ...att,
                ...(item.codexChannel && !att.codexChannel ? { codexChannel: item.codexChannel } : {}),
                ...(item.turnId && !att.turnId ? { turnId: item.turnId } : {}),
                ...(Array.isArray(item.beforeTurnIds) && !Array.isArray(att.beforeTurnIds)
                  ? { beforeTurnIds: item.beforeTurnIds } : {}),
              }
            : item.receiptSha256 && item.sessionId
              ? {
                  attemptId: item.attemptId || '',
                  executionId: item.executionId || '',
                  stepId: item.stepId || '',
                  stepRunCount: item.stepRunCount || 1,
                  participantId: item.pid,
                  provider: item.provider || 'agy',
                  codexChannel: item.codexChannel || '',
                  sessionId: item.sessionId,
                  replyStepIndex: item.replyStepIndex ?? null,
                  turnId: item.turnId ?? null,
                  beforeTurnIds: item.beforeTurnIds || [],
                  attemptNonce: item.attemptNonce || '',
                  receiptSha256: item.receiptSha256,
                  settlementState: 'committed_to_history',
                }
              : null;
          if (effectiveAtt) {
            // Use immutable persisted attempt/outbox provider & sessionId so recovery succeeds even if slot was deleted (R2-7)!
            const resolvedProvider =
              effectiveAtt.provider ||
              (effectiveAtt.codexChannel ? 'codex' : item.provider || run.participants?.[item.pid]?.provider || 'agy');
            const recoveryEp = {
              ...(run.participants?.[item.pid] || { id: item.pid }),
              provider: resolvedProvider,
              sessionId: effectiveAtt.sessionId || item.sessionId || run.participants?.[item.pid]?.sessionId || null,
            };
            const rec = await this._recoverSubmittedReviewSlotReply(run, item.pid, recoveryEp, effectiveAtt, {
              allowCommitted: true,
            }).catch(() => null);
            if (
              rec?.recovered &&
              rec.replyText &&
              (!item.receiptSha256 || sha256Hex(rec.replyText) === item.receiptSha256)
            ) {
              replyText = rec.replyText;
            }
          }
          if (!replyText) {
            throw new Error('无法按原采纳尝试与校验哈希还原完整原文，已保留待补写项（拒绝发布未采纳旧稿或拼造摘要）');
          }
          await ensureDir(path.dirname(item.targetPath));
          await fs.writeFile(item.targetPath, replyText, 'utf8');
          succeededCopyKeys.add(copyKey);
        } catch (err) {
          const msg = err?.code || err?.message || 'WRITE_ERROR';
          failures.push({ manifestId: item.manifestId, pid: item.pid, error: msg });
          failureReasonsByKey.set(copyKey, msg);
        }
      }

      let updatedRun = run;
      if (succeededCopyKeys.size > 0 || settledLedgerKeys.size > 0 || failureReasonsByKey.size > 0) {
        updatedRun = await this.store.mutateRun(
          runId,
          (cur) => {
            if (succeededCopyKeys.size > 0 || failureReasonsByKey.size > 0) {
              cur.pendingPublicCopies = (cur.pendingPublicCopies || [])
                .filter((p) => !succeededCopyKeys.has(`${p.manifestId}:${p.pid}`))
                .map((p) => {
                  const k = `${p.manifestId}:${p.pid}`;
                  return failureReasonsByKey.has(k)
                    ? { ...p, lastError: failureReasonsByKey.get(k), lastRetryAt: new Date().toISOString() }
                    : p;
                });
            }
            if (settledLedgerKeys.size > 0) {
              cur.pendingLedgerSettlements = (cur.pendingLedgerSettlements || []).filter(
                (p) => !settledLedgerKeys.has(`${p.executionId}:${p.stepId}:${p.stepRunCount || 1}:${p.pid}`),
              );
            }
            if (succeededCopyKeys.size > 0 || settledLedgerKeys.size > 0) {
              cur.logs = [
                ...(cur.logs || []).slice(-80),
                {
                  at: new Date().toISOString(),
                  text: `✅ 已幂等补齐 ${succeededCopyKeys.size} 份公开评审副本${settledLedgerKeys.size > 0 ? `、${settledLedgerKeys.size} 条结案账本` : ''}`,
                },
              ];
            }
          },
          { lockToken: effectiveLockToken },
        );
      }
      return {
        ok: failures.length === 0 && ledgerFailures.length === 0,
        written: succeededCopyKeys.size,
        settledLedgers: settledLedgerKeys.size,
        remaining: (updatedRun.pendingPublicCopies || []).length,
        remainingLedgers: (updatedRun.pendingLedgerSettlements || []).length,
        failures,
        ledgerFailures,
        run: updatedRun,
      };
    } finally {
      if (ownedLockPath && ownedLockToken) {
        await releaseAtomicLock(ownedLockPath, ownedLockToken).catch(() => {});
      }
    }
  }

  /**
   * Single authoritative pre-dispatch gate pause persister for background auto-continuations
   * (`pass_gate`, `accept_frozen_review`, `complete_receipt_only`! R2-5):
   * Keeps the already-settled upstream history & target step intact while surfacing the exact
   * gate reason and actionable recovery buttons (`complete_receipt_only` / `userConfirmedRecoveryOverride`) to the UI!
   */
  async persistPreDispatchGatePause(runId, err) {
    if (!runId || !err) return null;
    if (err?.code === 'RUN_LOCK_ACTIVE' || err?.code === 'VERSION_CONFLICT') return null;
    const latestAttempts = await this.store.listRunAttempts(runId).catch(() => []);
    const { publicMessage } = sanitizePublicError(err, { blindReviewInFlight: false });
    return this.store
      .mutateRun(runId, (cur) => {
        if (cur.status === 'running' && this.isRunning(runId)) return;
        const idx = Math.min(cur.currentStepIndex || 0, Math.max(0, (cur.steps?.length || 1) - 1));
        const curStep = cur.steps?.[idx] || null;
        if (!curStep) return;
        const firstPid = getEffectiveStepParticipantIds(cur, curStep)[0] || curStep.participants?.[0];
        const effPol = resolveEffectiveWritePolicy(curStep, cur.participants?.[firstPid], cur).effectivePolicy;
        const matched = this._selectBlockedAttemptForPause(err, latestAttempts, curStep.id);
        const isLegacyStop = err?.code === 'LEGACY_STOP_UNVERIFIED';
        const isWritable = effPol === 'workspace-write';
        curStep.status = 'paused';
        cur.status = isLegacyStop ? 'paused_interrupted' : 'paused_for_user';
        cur.activeExecutionId = null;
        cur.pauseKind = isLegacyStop
          ? 'legacy_stop_unverified'
          : isWritable
            ? 'effect_unknown'
            : 'generic';
        cur.pauseReason = publicMessage;
        cur.pauseDetails = isWritable
          ? '已进入下一可写阶段，但派发前安全核查检测到未结算尝试。请先核查工作区改动，再点击下方按钮仅补回执或确认续跑。'
          : '';
        cur.pauseActionSpec = isLegacyStop
          ? null
          : buildPauseActionSpec(cur, {
              pauseKind: cur.pauseKind,
              curStepIdx: idx,
              sourceAttempt: matched || null,
              canRerunCurrent: !isWritable,
            });
        cur.statusMessage = `暂未自动续跑：${publicMessage}`;
        cur.logs = [...(cur.logs || []).slice(-80), { at: new Date().toISOString(), text: `⏸ ${publicMessage}` }];
      })
      .catch(() => null);
  }
}

export function applyRunnerControlAndOutboxMethods(TargetClass) {
  const descs = Object.getOwnPropertyDescriptors(RunnerControlAndOutboxMixin.prototype);
  delete descs.constructor;
  Object.defineProperties(TargetClass.prototype, descs);
}
