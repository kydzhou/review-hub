import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createRuntimePaths,
  ensureDir,
} from '../scripts/paths.mjs';
import {
  ReviewHubStore,
  ReviewHubRunner,
  applyRunPatch,
  buildPauseActionSpec,
  evaluateReceiptRepairEligibility,
} from '../scripts/engine.mjs';
import { sha256Hex } from '../scripts/engine/locks.mjs';
import { executeCleanup } from '../scripts/cleanup.mjs';
import { probeCodexTurnTerminalState } from '../scripts/providers.mjs';
import { runCodexTurn } from '../scripts/providers/codex-runner.mjs';
import { installExecFixture } from './fixtures/exec-cli.mjs';
import {
  buildInitialUiState,
  acceptHubState,
  setDecisionDraft,
  bindPendingDecisionCommand,
  resetDraftForWorkspaceChange,
  reconcileDraftWorkspaceBeforeSubmit,
} from '../ui-src/ui-logic.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const fenceJson = (obj) => '```json\n' + JSON.stringify(obj) + '\n```';

async function makeIsolatedEnv(prefix = 'rh-r9-') {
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

test('R2-1: Exec abort gate prevents stdin dispatch during ledger await and preserves terminal evidence when stopped during the post-turn probe', async (t) => {
  const { root, ws, rp } = await makeIsolatedEnv('rh-r9-r21-');
  try {
    const fixture = await installExecFixture(t, rp);
    const common = {
      endpoint: { provider: 'codex', mode: 'new', model: 'fixture-model', effort: 'high' },
      workspacePath: ws, promptText: 'fixture prompt', promptFilePath: path.join(root, 'prompt.md'),
      runtimePaths: rp,
    };
    const ctrlA = new AbortController();
    const patchesA = [];
    await assert.rejects(() => runCodexTurn({
      ...common, writePolicy: 'workspace-write', signal: ctrlA.signal,
      onAttemptState: async (patch) => {
        patchesA.push(patch);
        if (patch.deliveryState === 'running') ctrlA.abort();
      },
    }), /ABORTED/);
    assert.equal((await fixture.invocations()).length, 0, 'No prompt bytes reach a stopped exec');
    assert.equal(patchesA.some((patch) => patch.workCompletedEvidence), false);

    const ctrlB = new AbortController();
    const patchesB = [];
    fixture.setRpcOverride((method) => {
      if (method === 'thread/turns/list') ctrlB.abort();
    });
    await assert.rejects(() => runCodexTurn({
      ...common, writePolicy: 'read-only', needTurnBoundary: true, signal: ctrlB.signal,
      onAttemptState: async (patch) => patchesB.push(patch),
    }), /ABORTED/);
    assert.equal((await fixture.invocations()).length, 1);
    assert.equal(patchesB.some((patch) => patch.turnTerminalProven && patch.turnId === 'turn-1'), true);
    assert.equal((await fs.readdir(rp.tmpBaseDir)).some((name) => name.startsWith('rh-codex-out-')), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test('R2-2, R2-6 & R2-7: Manual retryPendingPublicCopies holds run lock against deleteRunSafely; verifies already-written disk hash first; recovers codex exec single-turn by SHA-256', async () => {
  const { root, ws, rp, store } = await makeIsolatedEnv('rh-r9-retry-');
  try {
    // --- R2-2: Concurrent deleteRunSafely is blocked while retryPendingPublicCopies holds run-<runId>.lock ---
    const replyA = fenceJson({ verdict: 'pass', issues: [], patch_risk: 'none', summary: '原文A', needs_user_decision: false });
    const runLockTest = await store.createRun({
      title: 'R2-2 补写与删除共享工单锁',
      workspacePath: ws,
      participants: {
        r1: { id: 'r1', label: '评审1', provider: 'agy', mode: 'new', model: 'm1', defaultWritePolicy: 'read-only' },
      },
      steps: [
        { id: 'rev1', name: '评审', kind: 'parallel_review', participants: ['r1'], writePolicy: 'read-only', onPass: 'complete' },
      ],
    });
    const outPathA = path.join(ws, '_local', 'review-hub', runLockTest.id, 'seq-1-rev1', 'r1-reply.md');
    await store.writeAttemptLedger(runLockTest.id, 'ex-a1', 'rev1', 1, 'r1', {
      attemptId: `${runLockTest.id}:ex-a1:rev1:1:r1`,
      provider: 'agy',
      sessionId: 'sess-a1',
      replyStepIndex: 1,
      reviewInputManifestId: 'mf-a1',
      settlementState: 'committed_to_history',
      receiptSha256: sha256Hex(replyA),
    });
    const updatedRunA = await store.mutateRun(runLockTest.id, (cur) => {
      cur.status = 'completed';
      cur.pendingPublicCopies = [
        {
          manifestId: 'mf-a1',
          stepId: 'rev1',
          stepRunCount: 1,
          executionId: 'ex-a1',
          pid: 'r1',
          attemptId: `${runLockTest.id}:ex-a1:rev1:1:r1`,
          receiptSha256: sha256Hex(replyA),
          provider: 'agy',
          sessionId: 'sess-a1',
          replyStepIndex: 1,
          targetPath: outPathA,
        },
      ];
    });

    let releaseRecover = null;
    let enteredRecover = null;
    const enteredPromise = new Promise((r) => { enteredRecover = r; });
    const releasePromise = new Promise((r) => { releaseRecover = r; });
    const runnerA = new ReviewHubRunner({
      store,
      recoverSlotReply: async () => {
        enteredRecover();
        await releasePromise;
        return replyA;
      },
    });

    const retryTask = runnerA.retryPendingPublicCopies(runLockTest.id);
    await enteredPromise;
    // While retryPendingPublicCopies holds run-<runId>.lock, deleteRunSafely MUST be rejected with LOCK_ACTIVE!
    const concurrentDel = await store.deleteRunSafely(runLockTest.id, {
      expectedVersion: updatedRunA.version,
      requireExpectedVersion: true,
      removeArtifacts: true,
    });
    assert.equal(concurrentDel.deleted, false);
    assert.equal(concurrentDel.code, 'LOCK_ACTIVE');

    releaseRecover();
    const retryResA = await retryTask;
    assert.equal(retryResA.ok, true);
    assert.equal(retryResA.written, 1);
    assert.equal(await fs.readFile(outPathA, 'utf8'), replyA);

    // After lock releases, deleting succeeds cleanly and artifact does NOT reappear!
    const afterDel = await store.deleteRunSafely(runLockTest.id, {
      expectedVersion: retryResA.run.version,
      requireExpectedVersion: true,
      removeArtifacts: true,
    });
    assert.equal(afterDel.deleted, true);
    await assert.rejects(() => fs.access(outPathA));

    // --- R2-6: Target file already written with exact SHA-256 clears pending item even if provider session is unreachable ---
    const replyDisk = fenceJson({ verdict: 'pass', issues: [], patch_risk: 'none', summary: '磁盘已存在原文', needs_user_decision: false });
    const runDisk = await store.createRun({
      title: 'R2-6 已有同哈希文件直接销账',
      workspacePath: ws,
      participants: {
        r1: { id: 'r1', label: '评审1', provider: 'agy', mode: 'new', model: 'm1', defaultWritePolicy: 'read-only' },
      },
      steps: [
        { id: 'rev1', name: '评审', kind: 'parallel_review', participants: ['r1'], writePolicy: 'read-only', onPass: 'complete' },
      ],
    });
    const outPathDisk = path.join(root, 'already-on-disk', 'r1-reply.md');
    await ensureDir(path.dirname(outPathDisk));
    await fs.writeFile(outPathDisk, replyDisk, 'utf8');
    await store.mutateRun(runDisk.id, (cur) => {
      cur.status = 'completed';
      cur.pendingPublicCopies = [
        {
          manifestId: 'mf-disk',
          stepId: 'rev1',
          stepRunCount: 1,
          executionId: 'ex-disk',
          pid: 'r1',
          attemptId: `${runDisk.id}:ex-disk:rev1:1:r1`,
          receiptSha256: sha256Hex(replyDisk),
          provider: 'agy',
          sessionId: 'sess-unreachable',
          targetPath: outPathDisk,
        },
      ];
    });
    let providerCalls = 0;
    const runnerDisk = new ReviewHubRunner({
      store,
      recoverSlotReply: async () => {
        providerCalls += 1;
        return '';
      },
    });
    const diskRes = await runnerDisk.retryPendingPublicCopies(runDisk.id);
    assert.equal(diskRes.ok, true);
    assert.equal(diskRes.written, 1);
    assert.equal(diskRes.remaining, 0);
    assert.equal(providerCalls, 0, 'Already-valid file on disk MUST clear outbox without querying provider');

    // --- R2-7: codex exec fallback single-turn thread without clientId recovers via exact SHA-256 cryptographic match ---
    const execReply = fenceJson({ verdict: 'pass', issues: [], patch_risk: 'none', summary: 'exec 原文', needs_user_decision: false });
    const execClient = {
      rpc: async (method) => {
        if (method === 'thread/read') return { thread: { id: 'thr-exec-1', source: 'exec' } };
        if (method === 'thread/turns/list') {
          return { data: [{ id: 'turn-exec-only', status: 'completed' }], nextCursor: null };
        }
        if (method === 'thread/items/list') {
          return {
            data: [
              { item: { type: 'userMessage', text: 'review prompt' } },
              { item: { type: 'agentMessage', phase: 'final_answer', text: execReply } },
            ],
            nextCursor: null,
          };
        }
        return { data: [], nextCursor: null };
      },
    };
    const probedExec = await probeCodexTurnTerminalState({
      threadId: 'thr-exec-1',
      turnId: null,
      clientUserMessageId: 'cid-never-echoed-by-exec',
      beforeTurnIds: [],
      expectedReplySha256: sha256Hex(execReply),
      allowExecSingleTurnMatch: true,
      client: execClient,
    });
    assert.equal(probedExec.provenTerminal, true);
    assert.equal(probedExec.turnStatus, 'completed');
    assert.equal(probedExec.replyText, execReply);
    assert.equal(probedExec.foreignUserMessage, false);

    // Counterexample: mismatched hash MUST NOT recover
    const probedMismatch = await probeCodexTurnTerminalState({
      threadId: 'thr-exec-1',
      turnId: null,
      clientUserMessageId: 'cid-never-echoed-by-exec',
      beforeTurnIds: [],
      expectedReplySha256: sha256Hex('DIFFERENT TEXT'),
      allowExecSingleTurnMatch: true,
      client: execClient,
    });
    assert.equal(probedMismatch.turnStatus, 'not_located');
    assert.equal(probedMismatch.replyText, '');
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test('R2-5 & R2-8: Pre-compact sync honors mid-sync toggle to auto-compact and manual stop; inserting same-kind/same-participant step revokes old step complete_receipt_only', async () => {
  const { root, ws, store } = await makeIsolatedEnv('rh-r9-r25-r28-');
  try {
    // --- R2-5 (a): Toggling pauseOnContextHigh=false DURING pre-compact sync continues straight to business step ---
    const runToggle = await store.createRun({
      title: 'R2-5 同步期间关闭暂停开关继续执行',
      workspacePath: ws,
      autoFlow: true,
      contextWarnPct: 70,
      participants: {
        designer: { id: 'designer', label: 'D', provider: 'agy', mode: 'existing', sessionId: 'conv-d1', model: 'm1', defaultWritePolicy: 'workspace-write' },
      },
      steps: [
        { id: 'exec_main', name: '业务实施', kind: 'execute', participants: ['designer'], writePolicy: 'workspace-write', onPass: 'complete' },
      ],
    });
    let businessTurns = 0;
    const runnerToggle = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: true, pct: 77, used: 154000, limit: 200000, health: 'warning' }),
      runTurn: async ({ promptFilePath }) => {
        const isPreCompact = String(promptFilePath || '').includes('precompact');
        if (isPreCompact) {
          // User flips the topbar switch to "自动压缩不停" while pre-compact sync is running!
          await store.mutateRun(runToggle.id, (cur) => applyRunPatch(cur, { pauseOnContextHigh: false }, { isRunning: true }));
          return {
            sessionId: 'conv-d1',
            replyText: fenceJson({ invariants: [], updated_docs: [], summary: '同步完毕' }),
          };
        }
        businessTurns += 1;
        return {
          sessionId: 'conv-d1',
          workCompletedEvidence: true,
          replyText: fenceJson({
            summary: '业务阶段执行完成',
            anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: 'ok' },
            needs_user_decision: false,
            decision_questions: [],
          }),
        };
      },
    });
    const resToggle = await runnerToggle.executeWorkflow(runToggle.id);
    assert.equal(resToggle.status, 'completed', 'Toggling pauseOnContextHigh=false during sync MUST continue into business step');
    assert.equal(businessTurns, 1);

    // --- R2-5 (b): Calling stopRun DURING pre-compact sync ends in paused_interrupted (NEVER paused_context_high!) ---
    const runStop = await store.createRun({
      title: 'R2-5 同步期间急停转中断',
      workspacePath: ws,
      autoFlow: true,
      contextWarnPct: 70,
      participants: {
        designer: { id: 'designer', label: 'D', provider: 'agy', mode: 'existing', sessionId: 'conv-d2', model: 'm1', defaultWritePolicy: 'workspace-write' },
      },
      steps: [
        { id: 'exec_main', name: '业务实施', kind: 'execute', participants: ['designer'], writePolicy: 'workspace-write', onPass: 'complete' },
      ],
    });
    let stopBusinessTurns = 0;
    const runnerStop = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: true, pct: 77, used: 154000, limit: 200000, health: 'warning' }),
      runTurn: async ({ promptFilePath }) => {
        if (String(promptFilePath || '').includes('precompact')) {
          runnerStop.stopRun(runStop.id);
          throw new Error('ABORTED');
        }
        stopBusinessTurns += 1;
        return { sessionId: 'conv-d2', replyText: 'should not run' };
      },
    });
    const resStop = await runnerStop.executeWorkflow(runStop.id);
    assert.equal(resStop.status, 'paused_interrupted', 'Manual stop during pre-compact sync MUST end in paused_interrupted');
    assert.equal(stopBusinessTurns, 0);

    // --- R2-8: Inserting a new triage step with SAME kind & SAME participant revokes old step's complete_receipt_only ---
    const runStepId = await store.createRun({
      title: 'R2-8 插入同类型同角色裁决撤销旧补录按钮',
      workspacePath: ws,
      participants: {
        designer: { id: 'designer', label: 'D', provider: 'agy', mode: 'new', model: 'm1', defaultWritePolicy: 'workspace-write' },
      },
      steps: [
        { id: 'triage_old', name: '原裁决', kind: 'triage', triageMode: 'direct_fix', participants: ['designer'], writePolicy: 'workspace-write', onPass: 'complete' },
      ],
    });
    await store.mutateRun(runStepId.id, (cur) => {
      cur.status = 'paused_for_user';
      cur.pauseKind = 'invalid_receipt_writable';
      cur.pauseActionSpec = buildPauseActionSpec(cur, {
        pauseKind: 'invalid_receipt_writable',
        curStepIdx: 0,
        sourceAttemptId: `${runStepId.id}:ex-1:triage_old:1:designer`,
        sourceAttemptStepId: 'triage_old',
        sourceAttemptStepKind: 'triage',
        sourceAttemptParticipantId: 'designer',
        hasWorkCompletedEvidence: true,
      });
    });
    const beforeInsert = await store.getRun(runStepId.id);
    assert.equal(beforeInsert.pauseActionSpec?.primaryAction?.action, 'complete_receipt_only');
    assert.equal(beforeInsert.pauseActionSpec?.sourceAttemptStepId, 'triage_old');

    const insertedStep = {
      id: 'triage_new_inserted',
      name: '临时插入：独立核实与修改',
      kind: 'triage',
      triageMode: 'direct_fix',
      participants: ['designer'],
      writePolicy: 'workspace-write',
      onPass: 'next',
    };
    const afterInsert = await store.mutateRun(
      runStepId.id,
      (cur) => applyRunPatch(cur, { steps: [insertedStep, ...cur.steps], currentStepIndex: 0 }),
      { validate: true },
    );
    assert.equal(afterInsert.steps[afterInsert.currentStepIndex].id, 'triage_new_inserted');
    assert.equal(
      afterInsert.pauseActionSpec?.primaryAction?.action,
      'start_or_resume',
      'Inserted same-kind/same-participant step MUST NOT inherit old step complete_receipt_only button',
    );
    const mismatchElig = evaluateReceiptRepairEligibility({
      step: afterInsert.steps[0],
      sourceAttemptId: `${runStepId.id}:ex-1:triage_old:1:designer`,
      sourceAttemptStepId: 'triage_old',
      sourceAttemptStepKind: 'triage',
      sourceAttemptParticipantId: 'designer',
      hasWorkCompletedEvidence: true,
    });
    assert.equal(mismatchElig.ok, false);
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test('R2-3, R2-9, R2-4 & R2-10: Draft preserves preferHostOnly across template/workspace/submit; versioned decision draft survives late ack; orchestrator background dispatch & batch-end LS refresh', async () => {
  const { root, ws, rp, store } = await makeIsolatedEnv('rh-r9-ui-orch-');
  try {
    // --- R2-3: draft.preferHostOnly prevents silent fallback to conv-old across directory change and submit ---
    const projB = path.join(root, 'proj-B');
    await ensureDir(projB);
    const draft = {
      presetId: 'fast_code_review',
      workspacePath: projB,
      confirmedWorkspacePath: '',
      preferHostOnly: true,
      attachments: { workspacePath: '', checked: [], manualText: '' },
      autoBoundParticipantMap: {
        implementer: { mode: 'new', sessionId: null, workspacePath: '' },
      },
      participants: {
        implementer: { id: 'implementer', provider: 'agy', mode: 'new', sessionId: null },
      },
    };
    const pickersWithOldB = {
      pickersWorkspacePath: projB,
      projectMatchedAgyConversationId: 'conv-old-b',
      agyConversations: [{ id: 'conv-old-b', cwd: projB, workspacePaths: [projB] }],
    };
    resetDraftForWorkspaceChange(draft, projB, {
      pickers: pickersWithOldB,
      currentHostConvId: 'conv-new-unverified',
      currentHostWorkspace: '',
      defaultWorkspace: ws,
    });
    assert.equal(draft.participants.implementer.sessionId, null, 'Workspace switch MUST respect draft.preferHostOnly and not hijack conv-old-b');

    const submitted = reconcileDraftWorkspaceBeforeSubmit(draft, {
      pickers: pickersWithOldB,
      currentHostConvId: 'conv-new-unverified',
      currentHostWorkspace: '',
      defaultWorkspace: ws,
    });
    assert.equal(submitted.participants.implementer.sessionId, null, 'Submit reconcile MUST respect draft.preferHostOnly');

    // Verify ui-state.mjs buildDraftFromPreset persists & inherits prevDraft.preferHostOnly across template switches
    const uiStateSrc = await fs.readFile(path.join(PLUGIN_ROOT, 'ui-src', 'ui-state.mjs'), 'utf8');
    assert.ok(uiStateSrc.includes('Boolean(prevDraft?.preferHostOnly)'), 'buildDraftFromPreset must inherit prevDraft.preferHostOnly');
    assert.ok(uiStateSrc.includes('preferHostOnly: effectivePreferHost'), 'buildDraftFromPreset must persist preferHostOnly on draft');

    // --- R2-9: Editing decisionInput while cmd-1 is in flight MUST NOT be wiped when cmd-1 ack returns ---
    const st = buildInitialUiState();
    setDecisionDraft(st, 'rh-r9', '第一段说明');
    bindPendingDecisionCommand(st, 'rh-r9', 'gate-cmd-1');
    // User types a new second note before gate-cmd-1 confirms!
    setDecisionDraft(st, 'rh-r9', '第二段新说明');
    acceptHubState(
      st,
      {
        serverEpoch: 'ep-1',
        hubStateSeq: 1,
        generatedAtMs: Date.now(),
        runs: [{ id: 'rh-r9', version: 2, status: 'running', title: 'R2-9' }],
        selectedRunId: 'rh-r9',
        acceptedCmdId: 'gate-cmd-1',
        acceptedRunId: 'rh-r9',
      },
      { source: 'manual', requestSeq: 1, force: true, expectedRunId: 'rh-r9' },
    );
    assert.equal(st.decisionDraftByRunId['rh-r9'], '第二段新说明', 'Late ack for cmd-1 MUST preserve newer edited draft');
    assert.equal(st.pendingCmdIdByRunId['rh-r9'], undefined);

    // Unedited draft DOES clear cleanly when its own cmd acks
    bindPendingDecisionCommand(st, 'rh-r9', 'gate-cmd-2');
    acceptHubState(
      st,
      {
        serverEpoch: 'ep-1',
        hubStateSeq: 2,
        generatedAtMs: Date.now() + 10,
        runs: [{ id: 'rh-r9', version: 3, status: 'running', title: 'R2-9' }],
        selectedRunId: 'rh-r9',
        acceptedCmdId: 'gate-cmd-2',
        acceptedRunId: 'rh-r9',
      },
      { source: 'manual', requestSeq: 2, force: true, expectedRunId: 'rh-r9' },
    );
    assert.equal(st.decisionDraftByRunId['rh-r9'], undefined, 'Unedited draft must clear on matching ack');

    // --- R2-4 & R2-10: orchestrator background dispatch for retry_pending_public_copies + batch-end LS refresh ---
    const orchSrc = await fs.readFile(path.join(PLUGIN_ROOT, 'scripts', 'orchestrator.mjs'), 'utf8');
    assert.ok(orchSrc.includes("'retry_pending_public_copies'"), 'orchestrator must dispatch retry_pending_public_copies in background');
    assert.ok(orchSrc.includes('BACKGROUND_DISPATCH_ACTIONS.has(peek?.action)'));
    assert.ok(orchSrc.includes('payload.refreshCacheAfter !== false && lsCacheDirtyAfterCleanup'));
    assert.ok(orchSrc.includes('scheduleLsCacheRefresh(1200)'), 'Debounce delay must exceed 500ms command poll interval');

    // Verify executeCleanup sends isLastInBatch = [false, false, true] for a 3-conversation AgY batch
    const runClean = await store.createRun({
      title: 'R2-10 批删结束单次刷新缓存',
      workspacePath: ws,
      participants: {
        r1: { id: 'r1', label: 'R1', provider: 'agy', mode: 'new', model: 'm1', defaultWritePolicy: 'read-only' },
      },
      steps: [
        { id: 'rev', name: '评审', kind: 'parallel_review', participants: ['r1'], writePolicy: 'read-only', onPass: 'complete' },
      ],
      spawnedSessions: [
        { provider: 'agy', sessionId: 'c-1', creationOrigin: 'hub_spawned' },
        { provider: 'agy', sessionId: 'c-2', creationOrigin: 'hub_spawned' },
        { provider: 'agy', sessionId: 'c-3', creationOrigin: 'hub_spawned' },
      ],
    });
    const doneClean = await store.mutateRun(runClean.id, (cur) => { cur.status = 'completed'; });
    const batchFlags = [];
    await executeCleanup({
      store,
      workspacePath: ws,
      runIds: [runClean.id],
      runVersions: { [runClean.id]: doneClean.version },
      conversationAction: 'archive',
      dispatchConversationCleanup: async ({ agyIds, refreshCacheAfter }) => {
        batchFlags.push({ agyIds, refreshCacheAfter: refreshCacheAfter !== false });
        return { ok: true, archivedCount: agyIds.length, archivedIds: [...agyIds], deletedCount: 0, deletedIds: [], failedIds: [], protectedIds: [], warnings: [] };
      },
      runtimePaths: rp,
    });
    assert.deepEqual(
      batchFlags.map((x) => x.refreshCacheAfter),
      [false, false, true],
      'executeCleanup MUST mark ONLY the final AgY item with refreshCacheAfter=true',
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
});
