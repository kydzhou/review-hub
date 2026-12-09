import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createRuntimePaths, ensureDir, readJsonSafe, writeJsonAtomic } from '../scripts/paths.mjs';
import {
  ReviewHubStore,
  ReviewHubRunner,
  applyRunPatch,
  buildPauseActionSpec,
} from '../scripts/engine.mjs';
import {
  verifyCodexThreadOptionACleanup,
  reconcileUnconfirmedCodexTurn,
} from '../scripts/providers.mjs';
import { scanCleanupCandidates, executeCleanup, retryCleanupTask } from '../scripts/cleanup.mjs';
import { buildReceiptRepairPrompt } from '../scripts/prompts.mjs';
import {
  buildInitialUiState,
  acceptHubState,
  resolveEffectiveWorkspaceClient,
  resetDraftForWorkspaceChange,
  reconcileDraftWorkspaceBeforeSubmit,
} from '../ui-src/ui-logic.mjs';

async function makeIsolatedEnv(prefix = 'rh-r6-') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const ws = path.join(root, 'workspace');
  const stateDir = path.join(root, 'state');
  const agyDataDir = path.join(root, 'agy');
  const codexHomeDir = path.join(root, 'codex');
  await Promise.all([ensureDir(ws), ensureDir(stateDir), ensureDir(agyDataDir), ensureDir(codexHomeDir)]);
  const rp = createRuntimePaths({
    defaultWorkspace: ws,
    stateDir,
    agyDataDir,
    codexHomeDir,
    tmpBaseDir: path.join(root, 'tmp'),
    isolated: true,
  });
  return { root, ws, rp, store: new ReviewHubStore(rp) };
}

test('R2-1: Moving or deleting a paused review step tracks stable step ID, refreshes pause buttons, and rejects mismatched targetStepId', async () => {
  const { root, ws, rp, store } = await makeIsolatedEnv('rh-r6-r21-');
  try {
    const run = await store.createRun({
      title: 'R2-1 移动暂停阶段测试',
      workspacePath: ws,
      participants: {
        reviewer1: { id: 'reviewer1', label: '评审1', provider: 'agy', mode: 'new', model: 'm1', defaultWritePolicy: 'read-only' },
        reviewer2: { id: 'reviewer2', label: '评审2', provider: 'agy', mode: 'new', model: 'm1', defaultWritePolicy: 'read-only' },
        owner: { id: 'owner', label: '实施方', provider: 'agy', mode: 'new', model: 'm1', defaultWritePolicy: 'workspace-write' },
      },
      steps: [
        { id: 'rev_step', name: '双盲评审', kind: 'parallel_review', participants: ['reviewer1', 'reviewer2'], writePolicy: 'read-only', onPass: 'next' },
        { id: 'impl_step', name: '可写实施', kind: 'execute', participants: ['owner'], writePolicy: 'workspace-write', onPass: 'complete' },
      ],
    });

    // Pause on step 0 (`rev_step`) with `review_input_changed`
    await store.mutateRun(run.id, (cur) => {
      cur.status = 'paused_for_user';
      cur.currentStepIndex = 0;
      cur.pauseKind = 'review_input_changed';
      cur.pauseReason = '送审文件发生变更';
      cur.history = [
        {
          seq: 1,
          stepId: 'rev_step',
          stepName: '双盲评审',
          kind: 'parallel_review',
          iteration: 1,
          reviewInputManifestId: 'mf-r21-1',
          reviewers: [
            { participantId: 'reviewer1', verdict: 'pass', blockingCount: 0, patchRisk: 'none', issues: [] },
            { participantId: 'reviewer2', verdict: 'pass', blockingCount: 0, patchRisk: 'none', issues: [] },
          ],
        },
      ];
      cur.pauseMeta = {
        frozenReviewDecision: {
          stepId: 'rev_step',
          reviewInputManifestId: 'mf-r21-1',
          transition: { action: 'next', targetStepId: 'impl_step', passed: true },
        },
      };
      cur.pauseActionSpec = buildPauseActionSpec(cur, {
        pauseKind: 'review_input_changed',
        curStepIdx: 0,
        frozenReviewDecision: cur.pauseMeta.frozenReviewDecision,
      });
    });

    // Reorder steps to [impl_step, rev_step] WITHOUT changing currentStepIndex explicitly
    const reordered = await store.mutateRun(
      run.id,
      (cur) => applyRunPatch(cur, { steps: [cur.steps[1], cur.steps[0]] }),
      { validate: true },
    );

    assert.equal(reordered.currentStepIndex, 1, 'currentStepIndex must follow rev_step by stable step ID');
    assert.equal(reordered.steps[reordered.currentStepIndex].id, 'rev_step');
    assert.equal(reordered.pauseActionSpec?.primaryAction?.targetStepId, 'rev_step');
    assert.equal(reordered.pauseActionSpec?.primaryAction?.targetStepIndex, 1);

    // Clicking a stale button with deleted/unknown targetStepId must reject instead of launching index 0 (writable impl_step)!
    const runner = new ReviewHubRunner({ store, runtimePaths: rp });
    await assert.rejects(
      () => runner.executeWorkflow(run.id, { startFromStepIndex: 0, targetStepId: 'deleted_step_id' }),
      (err) => err?.code === 'TARGET_STEP_MISMATCH' && err?.preDispatchGate === true,
    );

    // Deleting the paused review step clears stale review_input_changed pause and rebuilds safe actions for impl_step
    const afterDel = await store.mutateRun(
      run.id,
      (cur) => applyRunPatch(cur, { steps: [cur.steps[0]] }),
      { validate: true },
    );
    assert.equal(afterDel.currentStepIndex, 0);
    assert.equal(afterDel.pauseKind, 'generic');
    assert.equal(afterDel.pauseActionSpec?.primaryAction?.targetStepId, 'impl_step');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('R1-1 & R2-4: blind_review_contaminated persists pauseMeta.corruptManifestId into button payload AND preserves discard confirmation across readonly_enforcement_required pause', async () => {
  const { root, ws, rp, store } = await makeIsolatedEnv('rh-r6-r24-');
  try {
    await fs.writeFile(path.join(ws, 'spec.md'), '# spec v1\n', 'utf8');
    const run = await store.createRun({
      title: 'R1-1 & R2-4 弃轮跨只读门禁测试',
      workspacePath: ws,
      extraDocPaths: ['spec.md'],
      participants: {
        reviewer1: {
          id: 'reviewer1',
          label: '评审1(已有可写AgY)',
          provider: 'agy',
          mode: 'existing',
          sessionId: 'agy-existing-writable-1',
          model: 'm1',
          defaultWritePolicy: 'read-only',
        },
        reviewer2: {
          id: 'reviewer2',
          label: '评审2',
          provider: 'agy',
          mode: 'new',
          model: 'm1',
          defaultWritePolicy: 'read-only',
        },
      },
      steps: [
        { id: 'rev_step', name: '双盲评审', kind: 'parallel_review', participants: ['reviewer1', 'reviewer2'], writePolicy: 'read-only', onPass: 'complete' },
      ],
    });

    // Seed an unfinished damaged round (submitted peer whose manifest is missing on disk!)
    const damagedMf = 'mf-damaged-r24';
    await store.writeAttemptLedger(run.id, 'ex-old-1', 'rev_step', 1, 'reviewer1', {
      provider: 'agy',
      participantLabel: '评审1',
      stepKind: 'parallel_review',
      deliveryState: 'terminal',
      executionStopState: 'confirmed_stopped',
      settlementState: 'turn_completed_pending_publish',
      reviewInputManifestId: damagedMf,
      reviewInputManifestExecId: 'ex-old-1',
      reviewInputManifestStepRunCount: 1,
      workCompletedEvidence: true,
    });

    const runner = new ReviewHubRunner({ store, runtimePaths: rp });
    let dispatchedCount = 0;
    runner._runTrackedTurn = async (_r, pid) => {
      dispatchedCount += 1;
      return {
        provider: 'agy',
        sessionId: `ephemeral-${pid}`,
        replyText: '通过\n```review-hub-json\n{"verdict":"pass","patch_risk":"none","patch_notes":"","needs_user_decision":false,"decision_questions":[],"issues":[],"summary":"通过"}\n```',
        workCompletedEvidence: true,
      };
    };

    // Pass 1: Use ephemeral readonly session so we reach `_runParallelReviewStep` and hit `blind_review_contaminated`
    const pausedContam = await runner.executeWorkflow(run.id, { useEphemeralReadonlySession: true });
    assert.equal(pausedContam.status, 'paused_for_user');
    assert.equal(pausedContam.pauseKind, 'blind_review_contaminated');
    // R1-1: `pauseMeta.corruptManifestId` MUST be persisted and wired into button `payloadFlags.discardManifestId`!
    assert.equal(pausedContam.pauseMeta?.corruptManifestId, damagedMf);
    assert.equal(pausedContam.pauseActionSpec?.primaryAction?.payloadFlags?.discardCorruptReviewRound, true);
    assert.equal(pausedContam.pauseActionSpec?.primaryAction?.payloadFlags?.discardManifestId, damagedMf);

    // Pass 2 (R2-4): User clicks "确认放弃受损旧轮" (no ephemeral flag yet) -> hits `readonly_enforcement_required`
    const pausedReadonly = await runner.executeWorkflow(run.id, {
      expectedVersion: pausedContam.version,
      ...pausedContam.pauseActionSpec.primaryAction.payloadFlags,
    });
    assert.equal(pausedReadonly.status, 'paused_for_user');
    assert.equal(pausedReadonly.pauseKind, 'readonly_enforcement_required');
    assert.equal(pausedReadonly.pendingCorruptReviewDiscard?.stepId, 'rev_step');
    assert.equal(pausedReadonly.pendingCorruptReviewDiscard?.manifestId, damagedMf);
    assert.equal(dispatchedCount, 0);

    // Pass 3 (R2-4): User clicks "改由只读临时会话继续" -> MUST honor persisted discard confirmation, NOT loop back!
    const completed = await runner.executeWorkflow(run.id, {
      expectedVersion: pausedReadonly.version,
      ...pausedReadonly.pauseActionSpec.primaryAction.payloadFlags,
    });
    assert.equal(completed.status, 'completed');
    assert.equal(completed.pendingCorruptReviewDiscard, null);
    assert.equal(dispatchedCount, 2);

    const allAtts = await store.listRunAttempts(run.id);
    const oldAtt = allAtts.find((a) => a.executionId === 'ex-old-1' && a.participantId === 'reviewer1');
    assert.equal(oldAtt?.settlementState, 'discarded_corrupt_round');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('R2-3, R2-6, R2-11: Public reply EBUSY keeps completed run & retries by manifestId; failed repair does not shadow blocked writable attempt; repair note persists before claim', async () => {
  const { root, ws, rp, store } = await makeIsolatedEnv('rh-r6-r23-');
  try {
    // --- R2-3: EBUSY on public reply copy MUST NOT turn a committed completed run into error ---
    const runRev = await store.createRun({
      title: 'R2-3 公开副本 EBUSY 测试',
      workspacePath: ws,
      participants: {
        reviewer1: { id: 'reviewer1', label: '评审1', provider: 'agy', mode: 'new', model: 'm1', defaultWritePolicy: 'read-only' },
        reviewer2: { id: 'reviewer2', label: '评审2', provider: 'agy', mode: 'new', model: 'm1', defaultWritePolicy: 'read-only' },
      },
      steps: [
        { id: 'rev_final', name: '终审', kind: 'parallel_review', participants: ['reviewer1', 'reviewer2'], writePolicy: 'read-only', onPass: 'complete' },
      ],
    });
    const runner = new ReviewHubRunner({ store, runtimePaths: rp });
    const fullReplyByPid = {
      reviewer1: '详细审查说明(reviewer1)：全部入口核验通过。\n```review-hub-json\n{"verdict":"pass","patch_risk":"none","patch_notes":"","needs_user_decision":false,"decision_questions":[],"issues":[],"summary":"通过"}\n```',
      reviewer2: '详细审查说明(reviewer2)：全部入口核验通过。\n```review-hub-json\n{"verdict":"pass","patch_risk":"none","patch_notes":"","needs_user_decision":false,"decision_questions":[],"issues":[],"summary":"通过"}\n```',
    };
    runner._runTrackedTurn = async (_r, pid) => ({
      provider: 'agy',
      sessionId: `sess-${pid}`,
      replyText: fullReplyByPid[pid],
      workCompletedEvidence: true,
    });

    const origWriteFile = fs.writeFile;
    let ebusyInjected = false;
    fs.writeFile = async function patchedWriteFile(filePath, ...rest) {
      if (!ebusyInjected && String(filePath).endsWith('reviewer1-reply.md')) {
        ebusyInjected = true;
        const e = new Error('EBUSY: resource busy or locked');
        e.code = 'EBUSY';
        throw e;
      }
      return origWriteFile.call(this, filePath, ...rest);
    };
    let afterRev;
    try {
      afterRev = await runner.executeWorkflow(runRev.id);
    } finally {
      fs.writeFile = origWriteFile;
    }

    assert.equal(ebusyInjected, true);
    assert.equal(afterRev.status, 'completed', 'Committed completed run must NEVER be flipped to error by public copy EBUSY');
    assert.equal(afterRev.currentStepIndex, 1);
    assert.equal(afterRev.history.length, 1);
    assert.equal(afterRev.pendingPublicCopies?.length, 1);
    const pendingManifestId = afterRev.pendingPublicCopies[0].manifestId;
    // Without recoverable exact original reply, retry MUST fail and retain pending item (NEVER fabricate summary copy! R2-6)
    const failRetryRes = await runner.retryPendingPublicCopies(runRev.id, { manifestId: pendingManifestId });
    assert.equal(failRetryRes.ok, false);
    assert.equal(failRetryRes.remaining, 1);
    // With exact hash-verified original reply recovery, retry writes exact original text and drains pending list!
    runner.recoverSlotReply = async ({ pid }) => fullReplyByPid[pid] || '';
    const retryRes = await runner.retryPendingPublicCopies(runRev.id, { manifestId: pendingManifestId });
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.written, 1);
    assert.equal(retryRes.remaining, 0);
    const writtenCopy = await fs.readFile(afterRev.pendingPublicCopies[0].targetPath, 'utf8');
    assert.equal(writtenCopy, fullReplyByPid.reviewer1);

    // --- R2-6 & R2-11: Blocked writable attempt not shadowed by newer failed repair + repair note persisted before claim ---
    const runExec = await store.createRun({
      title: 'R2-6 & R2-11 补录门禁与用户说明测试',
      workspacePath: ws,
      participants: {
        owner: { id: 'owner', label: '实施方', provider: 'agy', mode: 'new', model: 'm1', defaultWritePolicy: 'workspace-write' },
      },
      steps: [
        { id: 'exec_step', name: '可写实施', kind: 'execute', participants: ['owner'], writePolicy: 'workspace-write', onPass: 'complete' },
      ],
    });
    const execAtt = await store.writeAttemptLedger(runExec.id, 'ex-orig-1', 'exec_step', 1, 'owner', {
      provider: 'agy',
      participantLabel: '实施方',
      stepKind: 'execute',
      effectiveWritePolicy: 'workspace-write',
      deliveryState: 'terminal',
      executionStopState: 'confirmed_stopped',
      settlementState: 'unsettled',
      workCompletedEvidence: true,
      updatedAt: '2026-12-03T10:00:00.000Z',
    });
    await store.writeAttemptLedger(runExec.id, 'repair-failed-1', 'exec_step', 1, 'owner', {
      provider: 'agy',
      participantLabel: '实施方',
      stepKind: 'receipt_repair',
      effectiveWritePolicy: 'read-only',
      deliveryState: 'terminal',
      executionStopState: 'confirmed_stopped',
      settlementState: 'unsettled',
      workCompletedEvidence: false,
      updatedAt: '2026-12-03T10:05:00.000Z',
    });

    const curExecRun = await store.getRun(runExec.id);
    let gateErr = null;
    try {
      await runner._assertCanDispatchStep(curExecRun, curExecRun.steps[0], { isPreClaimEntry: true });
    } catch (e) {
      gateErr = e;
    }
    assert.ok(gateErr, 'Unsettled writable execute attempt must block re-dispatch');
    assert.equal(gateErr.blockedAttempt?.attemptId, execAtt.attemptId);
    assert.equal(gateErr.blockedAttempt?.workCompletedEvidence, true);

    const pausedExec = await runner.persistPreDispatchGatePause(runExec.id, gateErr);
    assert.equal(pausedExec.pauseActionSpec?.primaryAction?.action, 'complete_receipt_only');
    assert.equal(pausedExec.pauseActionSpec?.primaryAction?.payloadFlags?.sourceAttemptId, execAtt.attemptId);

    // R2-11: completeReceiptOnly persists userDecisionNote BEFORE onClaimed even if Tier-2 fails!
    let sawNoteAtClaim = false;
    runner._runTrackedTurn = async () => ({
      provider: 'agy',
      sessionId: 'repair-ephemeral',
      replyText: '没有结构化 JSON 的失败回复',
      workCompletedEvidence: false,
    });
    await assert.rejects(
      () =>
        runner.completeReceiptOnly(runExec.id, {
          expectedVersion: pausedExec.version,
          sourceAttemptId: execAtt.attemptId,
          userDecisionNote: '请按只读工作区实际改动补齐回执，不要动业务代码',
          cmdId: 'cmd-repair-note-1',
          autoContinue: false,
          onClaimed: async () => {
            const snap = await store.getRun(runExec.id);
            sawNoteAtClaim = (snap.userDecisions || []).some((d) => d.cmdId === 'cmd-repair-note-1');
          },
        }),
      /只读回执补录校验仍未通过/,
    );
    assert.equal(sawNoteAtClaim, true, 'userDecisionNote must be persisted to run BEFORE onClaimed ack');
    const afterFailedRepair = await store.getRun(runExec.id);
    assert.equal(afterFailedRepair.userDecisions?.length, 1);
    assert.equal(afterFailedRepair.pauseMeta?.lastReceiptRepairNote, '请按只读工作区实际改动补齐回执，不要动业务代码');

    // Retry prompt picks up the persisted note even when the second click has empty input
    const retryPrompt = buildReceiptRepairPrompt({
      run: afterFailedRepair,
      step: afterFailedRepair.steps[0],
      userDecisionNote: '',
    });
    assert.match(retryPrompt, /请按只读工作区实际改动补齐回执/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('R2-2, R2-9, R2-14: Codex multi-page takeover wins over partial disconnect, reconcile scans ALL new turns for takeover, and enforces strict deadline budget', async () => {
  // R2-9: Page 1 has explicit foreign userMessage, Page 2 disconnects -> MUST return taken_over (NOT unverified)
  const partialTakeoverClient = {
    rpc: async (method, params) => {
      if (method === 'thread/turns/list') {
        return { data: [{ id: 'turn-1', status: 'completed' }], nextCursor: null };
      }
      if (method === 'thread/items/list') {
        if (!params.cursor) {
          return {
            data: [{ item: { type: 'userMessage', clientId: 'desktop-foreign-cid' } }],
            nextCursor: 'page-2',
          };
        }
        throw new Error('socket disconnected on page 2');
      }
      throw new Error(`unexpected method: ${method}`);
    },
  };
  const optACheck = await verifyCodexThreadOptionACleanup(partialTakeoverClient, {
    threadId: 'thr-r29',
    ownedClientIds: ['hub-owned-1'],
    checkForks: false,
  });
  assert.equal(optACheck.status, 'taken_over');
  assert.equal(optACheck.userTakenOver, true);

  // R2-2: Reconcile sees [ourCompletedTurn, foreignDesktopTurn] -> MUST report foreign_active_turn instead of early-returning accepted_1!
  const recBoth = await reconcileUnconfirmedCodexTurn({
    codexExe: 'mock',
    threadId: 'thr-r22',
    clientUserMessageId: 'hub-cid-1',
    beforeTurnIds: [],
    windowMs: 5000,
    createClientFn: async () => ({
      start: async () => {},
      initialize: async () => {},
      close: async () => {},
      rpc: async (method, params) => {
        if (method === 'thread/turns/list') {
          return {
            data: [
              { id: 't-owned', status: 'completed' },
              { id: 't-desktop', status: 'completed' },
            ],
            nextCursor: null,
          };
        }
        if (method === 'thread/items/list' && params.turnId === 't-owned') {
          return {
            data: [
              { item: { type: 'userMessage', clientId: 'hub-cid-1' } },
              { item: { type: 'agentMessage', phase: 'final_answer', text: 'owned reply' } },
            ],
            nextCursor: null,
          };
        }
        if (method === 'thread/items/list' && params.turnId === 't-desktop') {
          return {
            data: [{ item: { type: 'userMessage', clientId: 'desktop-user-99' } }],
            nextCursor: null,
          };
        }
        return { data: [], nextCursor: null };
      },
    }),
  });
  assert.equal(recBoth.outcome, 'foreign_active_turn');
  assert.equal(recBoth.userTakenOver, true);

  // R2-14: Reconcile strictly enforces absolute deadline across paginated turns & items (never publishes past deadline!)
  const realDateNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;
  let rpcCount = 0;
  try {
    const recBudget = await reconcileUnconfirmedCodexTurn({
      codexExe: 'mock',
      threadId: 'thr-r214',
      clientUserMessageId: 'hub-cid-2',
      beforeTurnIds: [],
      windowMs: 20_000,
      createClientFn: async () => ({
        start: async () => {},
        initialize: async () => {},
        close: async () => {},
        rpc: async (method, params, timeoutMs) => {
          rpcCount += 1;
          assert.ok(timeoutMs <= 20_000, 'Per-RPC timeout must respect remaining reconcile deadline');
          fakeNow += 14_000; // Each page takes 14s -> 2 pages = 28s > 20s deadline!
          if (method === 'thread/turns/list') {
            return params.cursor
              ? { data: [{ id: 't-slow', status: 'completed' }], nextCursor: null }
              : { data: [], nextCursor: 'turn-p2' };
          }
          return {
            data: [
              { item: { type: 'userMessage', clientId: 'hub-cid-2' } },
              { item: { type: 'agentMessage', phase: 'final_answer', text: 'too late' } },
            ],
            nextCursor: null,
          };
        },
      }),
    });
    assert.equal(recBudget.outcome, 'unconfirmed_ambiguous');
    assert.ok(rpcCount <= 2, `Should stop immediately once 20s budget expires (saw ${rpcCount} RPCs)`);
  } finally {
    Date.now = realDateNow;
  }
});

test('R2-8 & R2-13: Initial & retry cleanup share per-item checkpointing and completed-before-unlink; preview and execution share managed-dir containment', async () => {
  const { root, ws, rp, store } = await makeIsolatedEnv('rh-r6-r28-');
  try {
    // --- R2-8 Part A: Initial executeCleanup persists completed+empty BEFORE unlink EBUSY so retry never re-dispatches ---
    const run = await store.createRun({
      title: 'R2-8 首轮清理完成落盘测试',
      workspacePath: ws,
      participants: {
        reviewer1: { id: 'reviewer1', label: '评审1', provider: 'agy', mode: 'new', model: 'm1', defaultWritePolicy: 'read-only' },
      },
      steps: [
        { id: 's1', name: '评审', kind: 'parallel_review', participants: ['reviewer1'], writePolicy: 'read-only', onPass: 'complete' },
      ],
    });
    const completedRun = await store.mutateRun(run.id, (cur) => {
      cur.status = 'completed';
      cur.spawnedSessions = [{ provider: 'agy', sessionId: 'agy-temp-r28-1', role: 'reviewer1', createdAt: new Date().toISOString() }];
    });

    const origUnlink = fs.unlink;
    let unlinkBlocked = false;
    let blockedTaskFile = '';
    fs.unlink = async function patchedUnlink(p, ...rest) {
      if (String(p).includes('cleanup-tasks') && String(p).endsWith('.json')) {
        unlinkBlocked = true;
        blockedTaskFile = String(p);
        const e = new Error('EBUSY');
        e.code = 'EBUSY';
        throw e;
      }
      return origUnlink.call(this, p, ...rest);
    };

    const dispatchedIds = [];
    let execRes;
    try {
      execRes = await executeCleanup({
        store,
        workspacePath: ws,
        runIds: [run.id],
        runVersions: { [run.id]: completedRun.version },
        conversationAction: 'archive',
        runtimePaths: rp,
        agyConversations: [],
        dispatchConversationCleanup: async ({ agyIds }) => {
          dispatchedIds.push(...agyIds);
          return { ok: true, archivedCount: agyIds.length, archivedIds: agyIds, deletedCount: 0, protectedIds: [], failedIds: [] };
        },
      });
    } finally {
      fs.unlink = origUnlink;
    }

    assert.equal(unlinkBlocked, true);
    assert.equal(execRes.archivedConversations, 1);
    assert.ok(execRes.warnings.some((w) => w.includes('已落盘完成态不会重复派发')));
    const persisted = await readJsonSafe(blockedTaskFile, null);
    assert.equal(persisted?.status, 'completed');
    assert.deepEqual(persisted?.items, []);

    const taskId = path.basename(blockedTaskFile, '.json');
    const retryAfterDone = await retryCleanupTask({
      taskId,
      store,
      runtimePaths: rp,
      dispatchConversationCleanup: async ({ agyIds }) => {
        dispatchedIds.push(...agyIds);
        return { ok: true, archivedCount: agyIds.length, archivedIds: agyIds, deletedCount: 0, protectedIds: [], failedIds: [] };
      },
    });
    assert.equal(retryAfterDone.status, 'completed');
    assert.deepEqual(dispatchedIds, ['agy-temp-r28-1'], 'Completed journal MUST NOT re-dispatch archived conversation');

    // --- R2-8 Part B: retryCleanupTask checkpoints item 1 off disk BEFORE item 2 finishes ---
    const retryTaskId = 'cln-r28-two-items';
    const retryTaskPath = path.join(rp.cleanupTasksDir, `${retryTaskId}.json`);
    await ensureDir(rp.cleanupTasksDir);
    await writeJsonAtomic(retryTaskPath, {
      recordType: 'cleanup_task',
      taskId: retryTaskId,
      status: 'pending_retry',
      createdAt: new Date().toISOString(),
      items: [
        { provider: 'agy', sessionId: 'agy-item-1', action: 'archive' },
        { provider: 'agy', sessionId: 'agy-item-2', action: 'archive' },
      ],
    });
    let diskItemsDuringSecond = null;
    await retryCleanupTask({
      taskId: retryTaskId,
      store,
      runtimePaths: rp,
      dispatchConversationCleanup: async ({ agyIds }) => {
        if (agyIds[0] === 'agy-item-2') {
          const midTask = await readJsonSafe(retryTaskPath, null);
          diskItemsDuringSecond = (midTask?.items || []).map((i) => i.sessionId);
        }
        return { ok: true, archivedCount: 1, archivedIds: agyIds, deletedCount: 0, protectedIds: [], failedIds: [] };
      },
    });
    assert.deepEqual(diskItemsDuringSecond, ['agy-item-2'], 'Item 1 must already be removed from disk journal during item 2');

    // --- R2-13: Escaping junction/symlink under workspace _local is excluded identically by preview & execution ---
    const outsideDir = path.join(root, 'outside-secret');
    await ensureDir(path.join(outsideDir, 'review-hub'));
    const runSym = await store.createRun({
      title: 'R2-13 联接越界预览一致测试',
      workspacePath: ws,
      participants: {
        reviewer1: { id: 'reviewer1', label: '评审1', provider: 'agy', mode: 'new', model: 'm1', defaultWritePolicy: 'read-only' },
      },
      steps: [
        { id: 's1', name: '评审', kind: 'parallel_review', participants: ['reviewer1'], writePolicy: 'read-only', onPass: 'complete' },
      ],
    });
    const symCompleted = await store.mutateRun(runSym.id, (cur) => {
      cur.status = 'completed';
    });
    await ensureDir(path.join(outsideDir, 'review-hub', runSym.id));
    await fs.writeFile(path.join(outsideDir, 'review-hub', runSym.id, 'keep.txt'), '12345678901', 'utf8');
    await fs.symlink(outsideDir, path.join(ws, '_local'), process.platform === 'win32' ? 'junction' : 'dir');

    const preview = await scanCleanupCandidates({ store, workspacePath: ws, runtimePaths: rp, agyConversations: [] });
    const symItem = preview.runs.find((r) => r.id === runSym.id);
    assert.ok(symItem);
    assert.equal(symItem.artifactBytes, 0, 'Preview must NOT count bytes inside escaping junction/symlink');
    assert.equal(symItem.artifactFiles, 0);

    const execSym = await executeCleanup({
      store,
      workspacePath: ws,
      runIds: [runSym.id],
      runVersions: { [runSym.id]: symCompleted.version },
      conversationAction: 'keep',
      runtimePaths: rp,
      agyConversations: [],
    });
    assert.equal(execSym.freedBytes, 0);
    assert.equal(await fs.readFile(path.join(outsideDir, 'review-hub', runSym.id, 'keep.txt'), 'utf8'), '12345678901');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('R2-5, R2-7, R2-10, R2-12: Unified workspace priority, serverEpoch restart recovery, picker acceptance alongside faster poll, and manual-new preservation on workspace switch', () => {
  // --- R2-5: Unified workspace priority matching store.createRun (`input || currentHostWorkspace || defaultWorkspace`) ---
  assert.equal(
    resolveEffectiveWorkspaceClient({ inputWorkspacePath: '', currentHostWorkspace: 'D:\\proj-B', defaultWorkspace: 'D:\\proj-A', preferHost: true }),
    'D:\\proj-B',
  );
  assert.equal(
    resolveEffectiveWorkspaceClient({ inputWorkspacePath: '', currentHostWorkspace: 'D:\\proj-B', defaultWorkspace: '' }),
    'D:\\proj-B',
  );
  const draftNoDefault = {
    workspacePath: '',
    confirmedWorkspacePath: 'D:\\proj-B',
    attachments: { workspacePath: 'D:\\proj-B', checked: [], manualText: '' },
    autoBoundParticipantMap: {
      designer: { mode: 'existing', sessionId: 'conv-host-b', workspacePath: 'D:\\proj-B' },
    },
    participants: {
      designer: { id: 'designer', provider: 'agy', mode: 'existing', sessionId: 'conv-host-b' },
    },
  };
  const recNoDefault = reconcileDraftWorkspaceBeforeSubmit(draftNoDefault, {
    pickers: { agyConversations: [{ id: 'conv-host-b', cwd: 'D:\\proj-B' }] },
    currentHostConvId: 'conv-host-b',
    currentHostWorkspace: 'D:\\proj-B',
    defaultWorkspace: '',
  });
  assert.equal(recNoDefault.workspacePath, 'D:\\proj-B');
  assert.equal(recNoDefault.participants.designer.mode, 'existing');
  assert.equal(recNoDefault.participants.designer.sessionId, 'conv-host-b');

  // --- R2-7: Server restart into newer serverEpoch resets sequence while rejecting late responses from retired epoch ---
  const st = buildInitialUiState();
  const r1 = acceptHubState(
    st,
    {
      summaryOnly: false,
      serverEpoch: '1000-old',
      serverStartedAtMs: 1000,
      hubStateSeq: 320,
      generatedAtMs: 2000,
      runs: [{ id: 'rh-20261203-aaaaaa', version: 1, status: 'idle', title: 'Old' }],
    },
    { source: 'manual', requestSeq: 1 },
  );
  assert.equal(r1.accepted, true);
  assert.equal(st.lastAcceptedHubSeq, 320);

  const rNew1 = acceptHubState(
    st,
    {
      summaryOnly: false,
      serverEpoch: '5000-new',
      serverStartedAtMs: 5000,
      hubStateSeq: 1,
      generatedAtMs: 5100,
      runs: [{ id: 'rh-20261203-bbbbbb', version: 1, status: 'idle', title: 'New' }],
    },
    { source: 'manual', requestSeq: 2 },
  );
  assert.equal(rNew1.accepted, true, 'Long-lived pane MUST accept snapshots from newer restarted MCP serverEpoch');
  assert.equal(st.lastAcceptedServerEpoch, '5000-new');
  assert.equal(st.lastAcceptedHubSeq, 1);

  const rLateOld = acceptHubState(
    st,
    {
      summaryOnly: false,
      serverEpoch: '1000-old',
      serverStartedAtMs: 1000,
      hubStateSeq: 321,
      generatedAtMs: 5200,
      runs: [{ id: 'rh-20261203-aaaaaa', version: 1, status: 'idle', title: 'Stale Old' }],
    },
    { source: 'background', requestSeq: 2 },
  );
  assert.equal(rLateOld.accepted, false);
  assert.equal(rLateOld.reason, 'STALE_HUB_SNAPSHOT');

  // --- R2-10: Faster pickerless poll seq 12 does NOT drop valid pickers from slower modal fetch seq 11 ---
  st.draftGeneration = 3;
  const rFast = acceptHubState(
    st,
    {
      summaryOnly: false,
      serverEpoch: '5000-new',
      serverStartedAtMs: 5000,
      hubStateSeq: 12,
      generatedAtMs: 6000,
      runs: [{ id: 'rh-20261203-bbbbbb', version: 2, status: 'idle', title: 'Fresh' }],
    },
    { source: 'background', requestSeq: 2 },
  );
  assert.equal(rFast.accepted, true);

  const rPickers = acceptHubState(
    st,
    {
      summaryOnly: false,
      serverEpoch: '5000-new',
      serverStartedAtMs: 5000,
      hubStateSeq: 11,
      generatedAtMs: 5900,
      runs: [{ id: 'rh-20261203-bbbbbb', version: 1, status: 'idle', title: 'Older' }],
      pickers: {
        pickersWorkspacePath: 'D:\\proj-B',
        agyConversations: [{ id: 'conv-b-1', cwd: 'D:\\proj-B' }],
      },
    },
    {
      source: 'manual',
      requestSeq: 2,
      expectedWorkspacePath: 'D:\\proj-B',
      expectedDraftGeneration: 3,
    },
  );
  assert.equal(rPickers.accepted, false);
  assert.equal(rPickers.pickersAccepted, true);
  assert.equal(st.hub.runs[0].version, 2, 'Run list remains at newer seq 12');
  assert.equal(st.pickers?.agyConversations?.[0]?.id, 'conv-b-1', 'Modal pickers are accepted cleanly');

  // --- R2-12: Manual "新建干净对话" preserved identically by BOTH workspace switch and submit ---
  const baseDraft = {
    workspacePath: 'D:\\proj-A',
    confirmedWorkspacePath: 'D:\\proj-A',
    attachments: { workspacePath: 'D:\\proj-A', checked: [], manualText: '' },
    autoBoundParticipantMap: {}, // User manually chose "new", deleting `designer` from autoBoundParticipantMap
    participants: {
      designer: { id: 'designer', provider: 'agy', mode: 'new', sessionId: null },
    },
  };
  const pickersB = {
    pickersWorkspacePath: 'D:\\proj-B',
    agyConversations: [{ id: 'conv-b-existing', cwd: 'D:\\proj-B' }],
  };
  const directSubmit = reconcileDraftWorkspaceBeforeSubmit(
    { ...structuredClone(baseDraft), workspacePath: 'D:\\proj-B' },
    { pickers: pickersB, defaultWorkspace: 'D:\\proj-A' },
  );
  assert.equal(directSubmit.participants.designer.mode, 'new');
  assert.equal(directSubmit.participants.designer.sessionId, null);

  const switched = resetDraftForWorkspaceChange(structuredClone(baseDraft), 'D:\\proj-B', {
    pickers: pickersB,
    defaultWorkspace: 'D:\\proj-A',
  });
  assert.equal(switched.participants.designer.mode, 'new', 'Workspace switch MUST preserve user-chosen new conversation');
  assert.equal(switched.participants.designer.sessionId, null);
});
