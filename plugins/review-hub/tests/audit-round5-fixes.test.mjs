import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRuntimePaths } from '../scripts/paths.mjs';
import {
  ReviewHubStore,
  ReviewHubRunner,
  normalizeParticipant,
  normalizeStep,
  applyRunPatch,
  migrateLegacyRun,
  canReleaseSessionLock,
} from '../scripts/engine.mjs';
import {
  probeCodexTurnTerminalState,
  inspectCodexTurnItemsEvidence,
  listAllItemsForTurn,
} from '../scripts/providers.mjs';
import {
  executeCleanup,
  scanCleanupCandidates,
  retryCleanupTask,
  listPendingCleanupTasks,
} from '../scripts/cleanup.mjs';
import {
  buildInitialUiState,
  reconcileDraftWorkspaceBeforeSubmit,
  acceptHubState,
} from '../ui-src/ui-logic.mjs';

test('R1-1 & R2-4: partial-crash review recovery settles leftover failed attempt so next round dispatches both reviewers without wasting maxLoops', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r5-r1-1-'));
  try {
    const ws = path.join(base, 'ws');
    await fs.mkdir(ws, { recursive: true });
    await fs.writeFile(path.join(ws, 'spec.md'), 'SPEC-V1', 'utf8');
    const rp = createRuntimePaths({ stateDir: path.join(base, 'state'), defaultWorkspace: ws });
    const store = new ReviewHubStore(rp);

    const run = await store.createRun({
      title: 'R1-1/R2-4 断点恢复后回环复审测试',
      workspacePath: ws,
      extraDocPaths: ['spec.md'],
      autoFlow: true,
      participants: {
        r1: normalizeParticipant('r1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }),
        r2: normalizeParticipant('r2', { label: 'R2', provider: 'agy', defaultWritePolicy: 'read-only' }),
        owner: normalizeParticipant('owner', { label: 'D', provider: 'agy', defaultWritePolicy: 'workspace-write' }),
      },
      steps: [
        normalizeStep({ id: 'rev', name: '双审', kind: 'parallel_review', writePolicy: 'read-only', participants: ['r1', 'r2'], maxLoops: 2, onPass: 'complete' }, 0),
        normalizeStep({ id: 'fix', name: '修订', kind: 'triage', writePolicy: 'workspace-write', participants: ['owner'], loopTargetStepId: 'rev' }, 1),
      ],
    });

    const r1Issues = 'R1\n```review-hub-json\n{"verdict":"issues_found","patch_risk":"none","issues":[{"id":"I1","severity":"P1","title":"bug","file_refs":["spec.md"],"evidence":"e","is_patch_smell":false,"suggestion":"fix"}],"summary":"1 issue"}\n```';
    const r2Issues = 'R2\n```review-hub-json\n{"verdict":"issues_found","patch_risk":"none","issues":[{"id":"I2","severity":"P1","title":"bug2","file_refs":["spec.md"],"evidence":"e2","is_patch_smell":false,"suggestion":"fix2"}],"summary":"1 issue"}\n```';
    const r2Pass = 'R2\n```review-hub-json\n{"verdict":"pass","patch_risk":"none","issues":[],"summary":"ok"}\n```';
    const r1Pass = 'R1\n```review-hub-json\n{"verdict":"pass","patch_risk":"none","issues":[],"summary":"all fixed"}\n```';
    const triageReply = 'T\n```review-hub-json\n{"invariants":[],"dispositions":[{"issue_id":"I1","action":"ACCEPT_FIX","reason":"ok","entry_point_check":"single"},{"issue_id":"I2","action":"ACCEPT_FIX","reason":"ok2","entry_point_check":"single"}],"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true,"notes":"fixed"},"needs_user_decision":false,"decision_questions":[],"summary":"done"}\n```';

    let round1R2FailedOnce = false;
    let revRound2Calls = 0;
    let triageCalls = 0;
    const runner = new ReviewHubRunner({
      store,
      recoverSlotReply: async ({ pid }) => (pid === 'r1' ? r1Issues : ''),
      runTurn: async ({ role, shortTitle }) => {
        if (role === 'owner') {
          triageCalls++;
          return { provider: 'agy', sessionId: 's-owner', replyText: triageReply, processStopped: true, workCompletedEvidence: true };
        }
        if (triageCalls === 0) {
          if (role === 'r1') {
            return { provider: 'agy', sessionId: 's-r1', replyText: r1Issues, processStopped: true, workCompletedEvidence: true };
          }
          if (!round1R2FailedOnce) {
            round1R2FailedOnce = true;
            throw new Error('r2 transient failure');
          }
          return { provider: 'agy', sessionId: 's-r2', replyText: r2Issues, processStopped: true, workCompletedEvidence: true };
        }
        // Round 2 after triage loop-back MUST actually dispatch BOTH reviewers!
        revRound2Calls++;
        return {
          provider: 'agy',
          sessionId: `s-${role}`,
          replyText: role === 'r1' ? r1Pass : r2Pass,
          processStopped: true,
          workCompletedEvidence: true,
        };
      },
    });

    // Attempt 1: R1 succeeds, R2 fails -> leaves failed ex-1/r2 ledger with same manifestId
    const afterFail = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
    assert.equal(afterFail.status, 'error');

    // Attempt 2: recovers R1, completes R2 -> runs triage -> loops back to Round 2 rev (maxLoops=2) -> BOTH reviewers run & pass!
    const done = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
    assert.equal(done.status, 'completed', 'Round 2 must complete cleanly instead of false custom_loop_max_reached');
    assert.equal(triageCalls, 1);
    assert.equal(revRound2Calls, 2, 'Round 2 MUST genuinely dispatch both reviewers');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R2-2 & R2-3: paused review_input_changed upgrades legacy buttons on reload AND refreshes pinned targetStepId when steps are edited', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r5-r2-2-'));
  try {
    const ws = path.join(base, 'ws');
    await fs.mkdir(ws, { recursive: true });
    const spec = path.join(ws, 'spec.md');
    await fs.writeFile(spec, 'V1', 'utf8');
    const rp = createRuntimePaths({ stateDir: path.join(base, 'state'), defaultWorkspace: ws });
    const store = new ReviewHubStore(rp);

    const run = await store.createRun({
      title: 'R2-2 漂移暂停后插步测试',
      workspacePath: ws,
      extraDocPaths: ['spec.md'],
      autoFlow: false,
      participants: {
        r1: normalizeParticipant('r1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }),
        owner: normalizeParticipant('owner', { label: 'D', provider: 'agy', defaultWritePolicy: 'workspace-write' }),
      },
      steps: [
        normalizeStep({ id: 'rev', name: '双审', kind: 'parallel_review', writePolicy: 'read-only', participants: ['r1'], onPass: 'next' }, 0),
        normalizeStep({ id: 'gate1', name: '人工闸门', kind: 'gate', writePolicy: 'read-only', participants: [] }, 1),
      ],
    });

    const passReply = 'OK\n```review-hub-json\n{"verdict":"pass","patch_risk":"none","issues":[],"summary":"ok"}\n```';
    const runner = new ReviewHubRunner({
      store,
      runTurn: async () => {
        await fs.writeFile(spec, 'V2', 'utf8');
        return { provider: 'agy', sessionId: 's-r1', replyText: passReply, processStopped: true, workCompletedEvidence: true };
      },
    });

    const paused = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
    assert.equal(paused.pauseKind, 'review_input_changed');
    assert.equal(paused.pauseMeta?.frozenReviewDecision?.transition?.targetStepId, 'gate1');
    assert.match(paused.pauseActionSpec?.secondaryActions?.[0]?.label || '', /人工闸门/);

    // Edit workflow while paused: insert a writable execute step between `rev` and `gate1`
    const edited = await store.mutateRun(run.id, (cur) =>
      applyRunPatch(cur, {
        steps: [
          cur.steps[0],
          normalizeStep({ id: 'exec_inserted', name: '新增可写实施', kind: 'execute', writePolicy: 'workspace-write', participants: ['owner'] }, 1),
          cur.steps[1],
        ],
      }),
    );
    // Button label AND pinned targetStepId MUST immediately refresh in lockstep to `exec_inserted`!
    assert.match(edited.pauseActionSpec?.secondaryActions?.[0]?.label || '', /新增可写实施/);
    assert.equal(edited.pauseMeta?.frozenReviewDecision?.transition?.targetStepId, 'exec_inserted');

    // R2-3: Legacy pre-upgrade v2 run saved with old `start_or_resume` secondary button upgrades automatically on read
    const legacyPausedRaw = {
      ...paused,
      pauseMeta: null,
      steps: [
        { ...paused.steps[0], onPass: 'complete' },
        normalizeStep({ id: 'w1', name: '可写修订', kind: 'triage', writePolicy: 'workspace-write', participants: ['owner'] }, 1),
      ],
      pauseActionSpec: {
        pauseKind: 'review_input_changed',
        needsNoteInput: true,
        primaryAction: { action: 'start_or_resume', targetStepId: 'rev', targetStepIndex: 0, payloadFlags: {} },
        secondaryActions: [{ action: 'start_or_resume', label: '旧沿用按钮', targetStepId: 'w1', targetStepIndex: 1, payloadFlags: {} }],
      },
    };
    const migrated = migrateLegacyRun(legacyPausedRaw);
    assert.equal(migrated.pauseActionSpec?.secondaryActions?.[0]?.action, 'accept_frozen_review');
    assert.match(migrated.pauseActionSpec?.secondaryActions?.[0]?.label || '', /直接完成工单/);

    // Legacy blind_review_contaminated without discardCorruptReviewRound also upgrades on read
    const legacyContam = migrateLegacyRun({
      ...paused,
      pauseKind: 'blind_review_contaminated',
      pauseActionSpec: {
        pauseKind: 'blind_review_contaminated',
        primaryAction: { action: 'start_or_resume', label: '旧重跑', targetStepId: 'rev', targetStepIndex: 0, payloadFlags: {} },
        secondaryActions: [],
      },
    });
    assert.equal(legacyContam.pauseActionSpec?.primaryAction?.payloadFlags?.discardCorruptReviewRound, true);
    assert.equal(legacyContam.pauseActionSpec?.primaryAction?.payloadFlags?.userConfirmedRecoveryOverride, true);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R2-5, R2-8 & R2-10: persistPreDispatchGatePause restores recovery actions on B, explicit discard abandons readable old manifest, and completeReceiptOnly passes userDecisionNote', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r5-r2-5-'));
  try {
    const ws = path.join(base, 'ws');
    await fs.mkdir(ws, { recursive: true });
    await fs.writeFile(path.join(ws, 'doc.md'), 'DOC-V1', 'utf8');
    const rp = createRuntimePaths({ stateDir: path.join(base, 'state'), defaultWorkspace: ws });
    const store = new ReviewHubStore(rp);

    // R2-5: after accept_frozen_review advances to writable B which has unsettled stopped attempt, persistPreDispatchGatePause restores recovery UI
    const runB = await store.createRun({
      title: 'R2-5 续跑门禁恢复动作测试',
      workspacePath: ws,
      participants: { owner: normalizeParticipant('owner', { label: 'D', provider: 'agy', defaultWritePolicy: 'workspace-write' }) },
      steps: [normalizeStep({ id: 'stepB', name: '可写B', kind: 'execute', writePolicy: 'workspace-write', participants: ['owner'] }, 0)],
    });
    await store.writeAttemptLedger(runB.id, 'ex-b1', 'stepB', 1, 'owner', {
      stepKind: 'execute',
      deliveryState: 'running',
      executionStopState: 'confirmed_stopped',
      settlementState: 'unsettled',
      effectiveWritePolicy: 'workspace-write',
      workCompletedEvidence: true,
    });
    const runner = new ReviewHubRunner({ store, runTurn: async () => ({ replyText: '{}' }) });
    let caughtErr = null;
    try {
      await runner.executeWorkflow(runB.id, { forceSkipContextCheck: true });
    } catch (e) {
      caughtErr = e;
    }
    assert.ok(caughtErr?.preDispatchGate);
    await runner.persistPreDispatchGatePause(runB.id, caughtErr);
    const updatedB = await store.getRun(runB.id);
    assert.equal(updatedB.status, 'paused_for_user');
    assert.equal(updatedB.pauseActionSpec?.primaryAction?.action, 'complete_receipt_only');
    assert.equal(updatedB.pauseActionSpec?.secondaryActions?.[0]?.payloadFlags?.userConfirmedRecoveryOverride, true);

    // R2-10: completeReceiptOnly forwards userDecisionNote to Tier-2 repair prompt and records it in userDecisions
    let seenPrompt = '';
    const runnerRepair = new ReviewHubRunner({
      store,
      runTurn: async ({ promptText }) => {
        seenPrompt = promptText;
        return {
          provider: 'agy',
          sessionId: 's-rep',
          replyText: '```review-hub-json\n{"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true},"summary":"repaired"}\n```',
          processStopped: true,
          workCompletedEvidence: true,
        };
      },
    });
    const repaired = await runnerRepair.completeReceiptOnly(runB.id, {
      sourceAttemptId: `${runB.id}:ex-b1:stepB:1:owner`,
      userDecisionNote: '请按只读核查补齐执行回执说明',
      autoContinue: false,
    });
    assert.match(seenPrompt, /请按只读核查补齐执行回执说明/);
    assert.ok((repaired.userDecisions || []).some((d) => d.note.includes('请按只读核查补齐执行回执说明')));

    // R2-8: explicit discardCorruptReviewRound abandons old round EVEN IF its frozen manifest became readable again!
    const runD = await store.createRun({
      title: 'R2-8 确认放弃后不再复用恢复可读的旧清单',
      workspacePath: ws,
      extraDocPaths: ['doc.md'],
      participants: {
        r1: normalizeParticipant('r1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }),
        r2: normalizeParticipant('r2', { label: 'R2', provider: 'agy', defaultWritePolicy: 'read-only' }),
      },
      steps: [normalizeStep({ id: 'rev', name: '双审', kind: 'parallel_review', writePolicy: 'read-only', participants: ['r1', 'r2'], onPass: 'complete' }, 0)],
    });
    // Create a VALID readable frozen manifest on disk for ex-old-readable
    const snap = await runner.freezeReviewInputSnapshot(runD, runD.steps[0], '', {
      artifactsDir: path.join(base, 'art-old'),
      executionId: 'ex-old-readable',
      stepRunCount: 1,
    });
    await store.writeAttemptLedger(runD.id, 'ex-old-readable', 'rev', 1, 'r1', {
      deliveryState: 'terminal',
      executionStopState: 'confirmed_stopped',
      settlementState: 'turn_completed_pending_publish',
      reviewInputManifestId: snap.manifest.manifestId,
      reviewInputManifestExecId: 'ex-old-readable',
      reviewInputManifestStepRunCount: 1,
      receiptSha256: 'unused',
      workCompletedEvidence: true,
    });
    let calledRoles = [];
    const runnerDiscard = new ReviewHubRunner({
      store,
      recoverSlotReply: async () => {
        throw new Error('MUST NOT recover old reply when user explicitly confirmed discard!');
      },
      runTurn: async ({ role }) => {
        calledRoles.push(role);
        return {
          provider: 'agy',
          sessionId: `s-${role}`,
          replyText: '```review-hub-json\n{"verdict":"pass","patch_risk":"none","issues":[],"summary":"fresh"}\n```',
          processStopped: true,
          workCompletedEvidence: true,
        };
      },
    });
    const freshDone = await runnerDiscard.executeWorkflow(runD.id, {
      forceSkipContextCheck: true,
      userConfirmedRecoveryOverride: true,
      discardCorruptReviewRound: true,
      discardManifestId: snap.manifest.manifestId,
    });
    assert.equal(freshDone.status, 'completed');
    assert.deepEqual(calledRoles.sort(), ['r1', 'r2']);
    const attemptsAfter = await store.listRunAttempts(runD.id);
    const oldR1 = attemptsAfter.find((a) => a.executionId === 'ex-old-readable' && a.participantId === 'r1');
    assert.equal(oldR1?.settlementState, 'discarded_corrupt_round');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R2-6 & R2-7: Codex exec aborted pre-stdout releases lock without sessionId, and probeCodexTurnTerminalState preserves page-1 foreign takeover across page-2 failure', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r5-codex-'));
  try {
    const rp = createRuntimePaths({ stateDir: path.join(base, 'state') });

    // R2-6: private Codex exec aborted before stdout emitted sessionId still verifies local process/Job stop and releases lock!
    const rel = await canReleaseSessionLock({
      provider: 'codex',
      sessionId: '',
      attempt: {
        attemptId: 'rh-test:ex-1:rev:1:r2',
        codexChannel: 'exec',
        deliveryState: 'running',
        sessionId: null,
        processStopped: true,
        rootStopped: true,
        jobReleased: true,
        workCompletedEvidence: false,
        childProcessFingerprint: {
          childPid: 999999,
          exePath: 'codex.exe',
          jobOrCgroupContained: true,
          containmentMode: 'windows_job_object',
        },
      },
      runtimePaths: rp,
    });
    assert.equal(rel.canRelease, true, 'pre-stdout aborted Codex exec with confirmed stop/reap MUST release lock');

    // R2-7: probeCodexTurnTerminalState preserves explicit foreignUserMessage on page 1 even when page 2 fails!
    let itemCalls = 0;
    const fakeProbeClient = {
      async rpc(method) {
        if (method === 'thread/turns/list') {
          return { data: [{ id: 'turn-1', status: 'completed' }] };
        }
        if (method === 'thread/items/list') {
          itemCalls++;
          if (itemCalls === 1) {
            return {
              data: [{ type: 'userMessage', clientId: 'foreign-user-x', content: [{ type: 'text', text: 'hey' }] }],
              nextCursor: 'p2',
            };
          }
          throw new Error('disconnect on page 2');
        }
        return {};
      },
      async close() {},
    };
    const probeRes = await probeCodexTurnTerminalState({
      client: fakeProbeClient,
      threadId: 'thread-1',
      turnId: 'turn-1',
      clientUserMessageId: 'hub-nonce-1',
    });
    assert.equal(probeRes.foreignUserMessage, true, 'terminal probe MUST preserve page-1 takeover evidence on page-2 failure');
    assert.equal(probeRes.replyText, '', 'partial pagination must NOT publish reply text');

    // Direct helper verification
    const itemsPartial = await listAllItemsForTurn(
      {
        async rpc() {
          return {
            data: [{ type: 'userMessage', clientId: 'other-client', content: [{ type: 'text', text: 'x' }] }],
            nextCursor: 'loop-cursor',
          };
        },
      },
      't1',
      'turn1',
      { maxPages: 2 },
    );
    const ev = inspectCodexTurnItemsEvidence(itemsPartial, 'hub-nonce-1');
    assert.equal(ev.complete, false);
    assert.equal(ev.foreignUserMessage, true);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R2-9 & R2-13: retryCleanupTask writes completed before unlink & saves per-item progress on throw; executeCleanup reports deleted diagnostics files/bytes accurately', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r5-clean-'));
  try {
    const ws = path.join(base, 'ws');
    await fs.mkdir(ws, { recursive: true });
    const rp = createRuntimePaths({ stateDir: path.join(base, 'state'), defaultWorkspace: ws });
    const store = new ReviewHubStore(rp);

    // R2-13: run with ONLY a 27-byte private diagnostic file reports 1 file & 27 bytes in BOTH preview AND executeCleanup!
    const runDiag = await store.createRun({
      title: 'R2-13 诊断计入释放空间测试',
      workspacePath: ws,
      participants: { r1: normalizeParticipant('r1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }) },
      steps: [normalizeStep({ id: 's1', name: '审', kind: 'parallel_review', writePolicy: 'read-only', participants: ['r1'] }, 0)],
    });
    const diagDir = path.join(rp.stateDir, 'diagnostics', runDiag.id, 'ex-1', 's1-1');
    await fs.mkdir(diagDir, { recursive: true });
    const diagPayload = '{"at":"now","unparsed":[]}!'; // 27 bytes
    assert.equal(Buffer.byteLength(diagPayload, 'utf8'), 27);
    await fs.writeFile(path.join(diagDir, 'private-receipt-validation-diag.json'), diagPayload, 'utf8');

    const preview = await scanCleanupCandidates({ store, workspacePath: ws, runtimePaths: rp, agyConversations: [] });
    const item = preview.runs.find((r) => r.id === runDiag.id);
    assert.equal(item?.artifactFiles, 1);
    assert.equal(item?.artifactBytes, 27);

    const execReport = await executeCleanup({
      store,
      workspacePath: ws,
      runIds: [runDiag.id],
      runVersions: { [runDiag.id]: runDiag.version },
      runtimePaths: rp,
      agyConversations: [],
    });
    assert.equal(execReport.removedFiles, 1, 'executeCleanup MUST count deleted diagnostics files');
    assert.equal(execReport.freedBytes, 27, 'executeCleanup MUST count deleted diagnostics bytes');
    assert.equal(execReport.deletedArtifactDirs, 1);

    // R2-9 (part A): when item 1 succeeds and item 2 throws, catch persists ONLY item 2 (never re-dispatches item 1!)
    await fs.mkdir(rp.cleanupTasksDir, { recursive: true });
    const partialTaskId = 'cln-r29-partial';
    await fs.writeFile(
      path.join(rp.cleanupTasksDir, `${partialTaskId}.json`),
      JSON.stringify({
        recordType: 'cleanup_task',
        taskId: partialTaskId,
        status: 'pending_retry',
        items: [
          { provider: 'agy', sessionId: 'agy-ok-1', action: 'archive' },
          { provider: 'agy', sessionId: 'agy-boom-2', action: 'archive' },
        ],
      }),
      'utf8',
    );
    const dispatchedIds = [];
    await assert.rejects(
      () =>
        retryCleanupTask({
          taskId: partialTaskId,
          store,
          runtimePaths: rp,
          dispatchConversationCleanup: async ({ agyIds }) => {
            dispatchedIds.push(agyIds[0]);
            if (agyIds[0] === 'agy-boom-2') throw new Error('transient crash');
            return { ok: true, archivedCount: 1, archivedIds: agyIds, failedIds: [], protectedIds: [], warnings: [] };
          },
        }),
      /transient crash/,
    );
    const afterCrash = JSON.parse(await fs.readFile(path.join(rp.cleanupTasksDir, `${partialTaskId}.json`), 'utf8'));
    assert.deepEqual(afterCrash.items.map((i) => i.sessionId), ['agy-boom-2'], 'already-succeeded item 1 must NOT stay in retry queue');

    // R2-9 (part B): if task file persists `completed` + empty items after unlink failure, retrying NEVER re-dispatches!
    const doneTaskId = 'cln-r29-done';
    const donePath = path.join(rp.cleanupTasksDir, `${doneTaskId}.json`);
    await fs.writeFile(
      donePath,
      JSON.stringify({
        recordType: 'cleanup_task',
        taskId: doneTaskId,
        status: 'completed',
        items: [],
      }),
      'utf8',
    );
    const listed = await listPendingCleanupTasks(rp);
    assert.equal(listed.some((t) => t.taskId === doneTaskId), false, 'completed task file left by unlink failure must not appear as pending');
    let extraCalls = 0;
    const retryDone = await retryCleanupTask({
      taskId: doneTaskId,
      store,
      runtimePaths: rp,
      dispatchConversationCleanup: async () => {
        extraCalls++;
        return { ok: true };
      },
    });
    assert.equal(retryDone.status, 'completed');
    assert.equal(extraCalls, 0);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R2-1, R2-11 & R2-12: empty->A submit rebinds auto owner from B to A, stale snapshot seq rejects deleted-run resurrection, and sidecar/list changes mark structuralChanged', () => {
  // R2-1: initial empty workspace with auto-bound B conversation -> user types project A -> MUST rebind to A (or new)!
  const recA = reconcileDraftWorkspaceBeforeSubmit(
    {
      workspacePath: 'D:/proj-A',
      confirmedWorkspacePath: '',
      attachments: { workspacePath: '', checked: [], manualText: '' },
      participants: {
        designer: { id: 'designer', provider: 'agy', mode: 'existing', sessionId: 'conv-B' },
      },
      autoBoundParticipantMap: { designer: { sessionId: 'conv-B', workspacePath: 'D:/proj-B' } },
    },
    {
      defaultWorkspace: '',
      pickers: {
        agyConversations: [
          { id: 'conv-A', cwd: 'D:/proj-A' },
          { id: 'conv-B', cwd: 'D:/proj-B' },
        ],
      },
      currentHostConvId: 'conv-B',
    },
  );
  assert.equal(recA.workspaceChangedWithoutSwitch, true);
  assert.equal(recA.participants.designer.sessionId, 'conv-A', 'typing project A from empty must rebind auto-bound B to A');

  // R2-11: stale older snapshot (hubStateSeq=4) arriving after deletion snapshot (hubStateSeq=5) with same requestSeq MUST be rejected!
  const ui = buildInitialUiState();
  const rDel = acceptHubState(
    ui,
    {
      hubStateSeq: 5,
      generatedAtMs: 2000,
      runs: [],
      selectedRunId: null,
      system: { sidecarOnline: true },
    },
    { source: 'manual', requestSeq: 1 },
  );
  assert.equal(rDel.accepted, true);
  assert.equal(ui.hub.runs.length, 0);

  const rLate = acceptHubState(
    ui,
    {
      hubStateSeq: 4,
      generatedAtMs: 1000,
      runs: [{ id: 'run-A', version: 7, status: 'idle', title: 'A' }],
      selectedRunId: 'run-A',
      selectedRun: { id: 'run-A', version: 7, status: 'idle', title: 'A', steps: [] },
      system: { sidecarOnline: true },
    },
    { source: 'background', requestSeq: 1 },
  );
  assert.equal(rLate.accepted, false);
  assert.equal(rLate.reason, 'STALE_HUB_SNAPSHOT');
  assert.equal(ui.hub.runs.length, 0, 'deleted run A must NEVER resurrect from late snapshot');
  assert.equal(ui.selectedRunId, null);

  // R2-12: when current run A version is unchanged, adding run B or sidecar going offline MUST set structuralChanged=true (liveOnlyUpdate=false)!
  const ui2 = buildInitialUiState();
  acceptHubState(
    ui2,
    {
      hubStateSeq: 1,
      runs: [{ id: 'run-A', version: 3, status: 'running', title: 'A' }],
      selectedRunId: 'run-A',
      selectedRun: { id: 'run-A', version: 3, status: 'running', title: 'A', steps: [{ id: 's1', runCount: 1 }] },
      system: { sidecarOnline: true, codexAvailable: true, sidecarHasLsEnv: true },
      pendingCleanupTasks: [],
    },
    { source: 'manual', requestSeq: 1 },
  );
  const pollChanged = acceptHubState(
    ui2,
    {
      hubStateSeq: 2,
      runs: [
        { id: 'run-A', version: 3, status: 'running', title: 'A' },
        { id: 'run-B', version: 1, status: 'idle', title: 'B' },
      ],
      selectedRunId: 'run-A',
      selectedRunVersion: 3,
      selectedRunUnchanged: true,
      system: { sidecarOnline: false, codexAvailable: true, sidecarHasLsEnv: false },
      pendingCleanupTasks: [],
    },
    { source: 'background', requestSeq: 1 },
  );
  assert.equal(pollChanged.accepted, true);
  assert.equal(pollChanged.structuralChanged, true, 'added run B + sidecar offline must trigger structural render');
  assert.equal(pollChanged.liveOnlyUpdate, false);
});
