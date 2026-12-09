import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import {
  createRuntimePaths,
  resolveConversationWorkspace,
} from '../scripts/paths.mjs';
import {
  ReviewHubStore,
  ReviewHubRunner,
  normalizeParticipant,
  normalizeStep,
  applyRunPatch,
  buildPauseActionSpec,
  canReleaseSessionLock,
  serializeRunForModel,
  resolveDefaultRunIdForConversation,
} from '../scripts/engine.mjs';
import {
  inspectAgyTurnState,
  analyzeAgyTranscriptTurn,
} from '../scripts/context-tail.mjs';
import {
  CodexAppServerClient,
  listAllItemsForTurn,
  extractCodexTurnReplyFromItems,
} from '../scripts/providers.mjs';
import {
  listPendingCleanupTasks,
  retryCleanupTask,
  scanCleanupCandidates,
  executeCleanup,
} from '../scripts/cleanup.mjs';
import {
  getParticipantCardStatus,
  reconcileDraftWorkspaceBeforeSubmit,
  allocateNextParticipantId,
  acceptHubState,
} from '../ui-src/ui-logic.mjs';

function makeTestUiState() {
  return {
    hub: null,
    pickers: null,
    pickersWorkspacePath: '',
    selectedRunId: null,
    selectedRunFull: null,
    selectedRunVersion: null,
    selectionSource: 'auto',
    noBoundRunForCurrentConv: false,
    selectedParticipantContexts: {},
    contextsSampledAtMsByRunId: {},
    liveActivity: null,
    liveCursor: null,
    staleRunning: false,
    lastActivityAtMs: 0,
    pendingCleanupTasks: [],
    latestUserActionSeq: 0,
    draftGeneration: 0,
    decisionDraftByRunId: {},
    pendingCmdIdByRunId: {},
  };
}

test('R1-1 & R2-4: AgY switched transcript_full.jsonl lagging behind afterStepIndex MUST NOT report confirmed_empty', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r4-tail-'));
  try {
    const rp = createRuntimePaths({ stateDir: path.join(base, 'state'), agyDataDir: path.join(base, 'agy') });
    const convId = 'agy-lag-1';
    const logsDir = path.join(rp.agyBrainDir, convId, '.system_generated', 'logs');
    await fs.mkdir(logsDir, { recursive: true });
    // Pre-dispatch transcript.jsonl was at step 20; newly appearing transcript_full.jsonl only flushed up to step 3!
    await fs.writeFile(
      path.join(logsDir, 'transcript_full.jsonl'),
      '{"step_index":0,"type":"USER_INPUT"}\n{"step_index":3,"type":"PLANNER_RESPONSE","content":"old"}\n',
      'utf8',
    );
    const parsed = analyzeAgyTranscriptTurn(
      ['{"step_index":0,"type":"USER_INPUT"}', '{"step_index":3,"type":"PLANNER_RESPONSE"}'],
      20,
    );
    assert.equal(parsed.maxObservedStepIndex, 3);

    const st = await inspectAgyTurnState(convId, 20, {
      runtimePaths: rp,
      expectedTranscriptIdentity: {
        transcriptPath: path.join(logsDir, 'transcript.jsonl'),
        byteOffset: 500,
      },
      fullScanForLockRelease: true,
    });
    assert.equal(st.backgroundTasksEvidence, 'incomplete_log_rotated');

    // Empty transcript_full.jsonl must also be rejected as lagging
    await fs.writeFile(path.join(logsDir, 'transcript_full.jsonl'), '', 'utf8');
    const stEmpty = await inspectAgyTurnState(convId, 20, {
      runtimePaths: rp,
      expectedTranscriptIdentity: {
        transcriptPath: path.join(logsDir, 'transcript.jsonl'),
        byteOffset: 500,
      },
      fullScanForLockRelease: true,
    });
    assert.equal(stEmpty.backgroundTasksEvidence, 'incomplete_log_rotated');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R1-2 & R2-11: blind_review_contaminated offers explicit discard-and-rerun confirmation that unblocks full dual review', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r4-corrupt-'));
  try {
    const ws = path.join(base, 'ws');
    await fs.mkdir(ws, { recursive: true });
    await fs.writeFile(path.join(ws, 'doc.md'), 'DOC-V1', 'utf8');
    const rp = createRuntimePaths({ stateDir: path.join(base, 'state'), defaultWorkspace: ws });
    const store = new ReviewHubStore(rp);

    const run = await store.createRun({
      title: '受损冻结清单脱困测试',
      workspacePath: ws,
      extraDocPaths: ['doc.md'],
      participants: {
        r1: normalizeParticipant('r1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }),
        r2: normalizeParticipant('r2', { label: 'R2', provider: 'agy', defaultWritePolicy: 'read-only' }),
      },
      steps: [
        normalizeStep({ id: 'rev', name: '双审', kind: 'parallel_review', writePolicy: 'read-only', participants: ['r1', 'r2'], onPass: 'complete' }, 0),
      ],
    });

    // Seed an active unfinished submitted attempt whose frozen manifest directory is missing
    await store.writeAttemptLedger(run.id, 'ex-old-1', 'rev', 1, 'r1', {
      deliveryState: 'terminal',
      executionStopState: 'confirmed_stopped',
      settlementState: 'turn_completed_pending_publish',
      reviewInputManifestId: 'mf-missing-1',
      reviewInputManifestExecId: 'ex-old-1',
      reviewInputManifestStepRunCount: 1,
      workCompletedEvidence: true,
    });

    const okReply = 'OK\n```review-hub-json\n{"verdict":"pass","patch_risk":"none","issues":[],"summary":"ok"}\n```';
    let calls = [];
    const runner = new ReviewHubRunner({
      store,
      runTurn: async ({ role }) => {
        calls.push(role);
        return { provider: 'agy', sessionId: `s-${role}`, replyText: okReply, processStopped: true, workCompletedEvidence: true };
      },
    });

    // 1) Normal resume pauses Fail-Closed on blind_review_contaminated
    const paused = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
    assert.equal(paused.status, 'paused_for_user');
    assert.equal(paused.pauseKind, 'blind_review_contaminated');
    assert.equal(paused.pauseActionSpec?.primaryAction?.payloadFlags?.discardCorruptReviewRound, true);
    assert.equal(paused.pauseActionSpec?.primaryAction?.payloadFlags?.userConfirmedRecoveryOverride, true);
    assert.deepEqual(calls, []);

    // 2) Clicking the explicit confirmation button discards damaged round & runs full fresh dual review
    const done = await runner.executeWorkflow(run.id, {
      forceSkipContextCheck: true,
      ...paused.pauseActionSpec.primaryAction.payloadFlags,
    });
    assert.equal(done.status, 'completed');
    assert.deepEqual(calls.sort(), ['r1', 'r2']);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R2-1: renaming step via outline edit preserves engine runCount and NEVER bypasses newer unsettled writable attempt', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r4-r2-1-'));
  try {
    const ws = path.join(base, 'ws');
    await fs.mkdir(ws, { recursive: true });
    const rp = createRuntimePaths({ stateDir: path.join(base, 'state'), defaultWorkspace: ws });
    const store = new ReviewHubStore(rp);

    const run = await store.createRun({
      title: 'R2-1 步骤改名防漏拦测试',
      workspacePath: ws,
      participants: {
        owner: normalizeParticipant('owner', { label: 'D', provider: 'agy', defaultWritePolicy: 'workspace-write' }),
      },
      steps: [
        normalizeStep({ id: 'triage1', name: '原名裁决', kind: 'triage', writePolicy: 'workspace-write', participants: ['owner'], runCount: 4 }, 0),
      ],
    });

    // Simulate historical committed round #4 at t=1000
    await store.writeAttemptLedger(run.id, 'ex-old-4', 'triage1', 4, 'owner', {
      deliveryState: 'terminal',
      executionStopState: 'confirmed_stopped',
      settlementState: 'committed_to_history',
      effectiveWritePolicy: 'workspace-write',
    });
    const oldPath = store.getAttemptLedgerPath(run.id, 'ex-old-4', 'triage1', 4, 'owner');
    const oldObj = JSON.parse(await fs.readFile(oldPath, 'utf8'));
    oldObj.createdAt = '2026-01-01T00:00:00.000Z';
    oldObj.updatedAt = '2026-01-01T00:01:00.000Z';
    await fs.writeFile(oldPath, JSON.stringify(oldObj), 'utf8');

    // Apply model-outline step rename (outline has no runCount!)
    const outline = serializeRunForModel(run);
    const editedSteps = outline.stepsOutline.map((s) => ({ ...s, name: '新名裁决' }));
    const patched = await store.mutateRun(run.id, (cur) => applyRunPatch(cur, { steps: editedSteps }));
    assert.equal(patched.steps[0].runCount, 4, 'engine-owned runCount must survive outline rename');

    // Even if a legacy unsettled writable attempt somehow had stepRunCount=1 AFTER the old committed round, it MUST STILL BLOCK!
    await store.writeAttemptLedger(run.id, 'ex-new-unsettled', 'triage1', 1, 'owner', {
      deliveryState: 'running',
      executionStopState: 'confirmed_stopped',
      settlementState: 'unsettled',
      effectiveWritePolicy: 'workspace-write',
    });
    const runner = new ReviewHubRunner({
      store,
      runTurn: async () => ({ provider: 'agy', sessionId: 's1', replyText: '{}', processStopped: true }),
    });
    await assert.rejects(
      () => runner.executeWorkflow(run.id, { forceSkipContextCheck: true }),
      /工作区|确认|未知|effect/i,
    );
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R2-2: accepting frozen review honors onPass goto/complete routing via single atomic settlement entry', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r4-r2-2-'));
  try {
    const ws = path.join(base, 'ws');
    await fs.mkdir(ws, { recursive: true });
    const specFile = path.join(ws, 'spec.md');
    await fs.writeFile(specFile, 'V1', 'utf8');
    const rp = createRuntimePaths({ stateDir: path.join(base, 'state'), defaultWorkspace: ws });
    const store = new ReviewHubStore(rp);

    const run = await store.createRun({
      title: 'R2-2 沿用冻结结论路由测试',
      workspacePath: ws,
      extraDocPaths: ['spec.md'],
      autoFlow: false,
      participants: {
        r1: normalizeParticipant('r1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }),
        owner: normalizeParticipant('owner', { label: 'D', provider: 'agy', defaultWritePolicy: 'workspace-write' }),
      },
      steps: [
        normalizeStep({ id: 'rev', name: '评审', kind: 'parallel_review', writePolicy: 'read-only', participants: ['r1'], onPass: 'goto:handoff' }, 0),
        normalizeStep({ id: 'fix', name: '中间修订', kind: 'triage', writePolicy: 'workspace-write', participants: ['owner'] }, 1),
        normalizeStep({ id: 'handoff', name: '收尾', kind: 'handoff', writePolicy: 'workspace-write', participants: ['owner'], onPass: 'complete' }, 2),
      ],
    });

    const passReply = 'OK\n```review-hub-json\n{"verdict":"pass","patch_risk":"none","issues":[],"summary":"all pass"}\n```';
    const runner = new ReviewHubRunner({
      store,
      runTurn: async () => {
        // Mutate workspace file DURING review to trigger `review_input_changed`
        await fs.writeFile(specFile, 'V2-DRIFTED', 'utf8');
        return { provider: 'agy', sessionId: 's-r1', replyText: passReply, processStopped: true, workCompletedEvidence: true };
      },
    });

    const paused = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
    assert.equal(paused.status, 'paused_for_user');
    assert.equal(paused.pauseKind, 'review_input_changed');
    const acceptBtn = paused.pauseActionSpec?.secondaryActions?.[0];
    assert.equal(acceptBtn?.action, 'accept_frozen_review');
    assert.match(acceptBtn?.label || '', /收尾/);

    const { updated } = await runner.acceptFrozenReviewAtomic(run.id, {
      expectedVersion: paused.version,
      ...(acceptBtn.payloadFlags || {}),
    });
    assert.equal(updated.steps[0].status, 'passed', 'review step marked passed, not stuck paused');
    assert.equal(updated.steps[1].status, 'skipped', 'intermediate writable fix step MUST be skipped per onPass=goto:handoff');
    assert.equal(updated.currentStepIndex, 2, 'must jump directly to handoff step');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R2-3, R1-5, R2-7, R2-8, R2-9 & R2-18: stepKind receipt-repair guard, handoff single button, /compact preserves recovery override, writable agy interjection recovery, legacy diag tolerance & diagnostics deletion', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r4-engine-'));
  try {
    const ws = path.join(base, 'ws');
    await fs.mkdir(ws, { recursive: true });
    const rp = createRuntimePaths({ stateDir: path.join(base, 'state'), defaultWorkspace: ws });
    const store = new ReviewHubStore(rp);

    // R1-5: handoff writable pause with workCompletedEvidence MUST NOT produce duplicate rerun buttons
    const handoffRun = await store.createRun({
      title: 'R1-5 handoff',
      workspacePath: ws,
      participants: { d: normalizeParticipant('d', { label: 'D', provider: 'agy', defaultWritePolicy: 'workspace-write' }) },
      steps: [normalizeStep({ id: 'h1', name: '收尾', kind: 'handoff', writePolicy: 'workspace-write', participants: ['d'] }, 0)],
    });
    const hSpec = buildPauseActionSpec(handoffRun, {
      pauseKind: 'interrupted_writable',
      curStepIdx: 0,
      sourceAttemptId: 'att-1',
      hasWorkCompletedEvidence: true,
      canRerunCurrent: false,
    });
    assert.equal(hSpec.primaryAction?.action, 'start_or_resume');
    assert.equal(hSpec.secondaryActions.length, 0, 'handoff must NOT generate duplicate secondary rerun button');

    // R2-8: writable agy_external_interjection produces explicit userConfirmedRecoveryOverride button
    const interjSpec = buildPauseActionSpec(handoffRun, {
      pauseKind: 'agy_external_interjection',
      curStepIdx: 0,
      sourceAttemptId: 'att-int-1',
      hasWorkCompletedEvidence: false,
      canRerunCurrent: false,
    });
    assert.equal(interjSpec.primaryAction?.payloadFlags?.userConfirmedRecoveryOverride, true);

    // R2-3: changing triage -> execute blocks completeReceiptOnly using old triage attempt
    const rKind = await store.createRun({
      title: 'R2-3 阶段类型守卫',
      workspacePath: ws,
      participants: { d: normalizeParticipant('d', { label: 'D', provider: 'agy', defaultWritePolicy: 'workspace-write' }) },
      steps: [normalizeStep({ id: 's1', name: '裁决', kind: 'triage', writePolicy: 'workspace-write', participants: ['d'] }, 0)],
    });
    const fakeResult = path.join(base, 'd-triage-result.json');
    await fs.writeFile(
      fakeResult,
      JSON.stringify({
        dispositions: [],
        anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true },
        summary: 'old triage',
      }),
      'utf8',
    );
    await store.writeAttemptLedger(rKind.id, 'ex-t1', 's1', 1, 'd', {
      stepKind: 'triage',
      deliveryState: 'terminal',
      executionStopState: 'confirmed_stopped',
      settlementState: 'unsettled',
      workCompletedEvidence: true,
      resultFilePath: fakeResult,
    });
    // User edits step kind from triage -> execute while keeping same id & participant
    await store.mutateRun(rKind.id, (cur) => {
      cur.steps[0].kind = 'execute';
    });
    const runnerKind = new ReviewHubRunner({ store, runTurn: async () => ({ replyText: '{}' }) });
    await assert.rejects(
      () => runnerKind.completeReceiptOnly(rKind.id, { sourceAttemptId: `${rKind.id}:ex-t1:s1:1:d` }),
      /阶段类型/,
    );

    // R2-7: userConfirmedRecoveryOverride survives paused_context_high until actual step dispatch
    const rCtx = await store.createRun({
      title: 'R2-7 确认后容量暂停续跑',
      workspacePath: ws,
      contextWarnPct: 70,
      participants: { d: normalizeParticipant('d', { label: 'D', provider: 'agy', sessionId: 'c-hi', defaultWritePolicy: 'workspace-write' }) },
      steps: [normalizeStep({ id: 's1', name: '实施', kind: 'execute', writePolicy: 'workspace-write', participants: ['d'] }, 0)],
    });
    await store.writeAttemptLedger(rCtx.id, 'ex-prev', 's1', 1, 'd', {
      stepKind: 'execute',
      deliveryState: 'running',
      executionStopState: 'confirmed_stopped',
      settlementState: 'unsettled',
      effectiveWritePolicy: 'workspace-write',
    });
    let ctxPct = 90;
    let execCalls = 0;
    const runnerCtx = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: true, pct: ctxPct, used: ctxPct * 1000, limit: 100_000 }),
      runTurn: async () => {
        execCalls++;
        return {
          provider: 'agy',
          sessionId: 'c-hi',
          replyText: '```review-hub-json\n{"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true},"summary":"done"}\n```',
          processStopped: true,
          workCompletedEvidence: true,
        };
      },
    });
    const pausedHi = await runnerCtx.executeWorkflow(rCtx.id, { userConfirmedRecoveryOverride: true });
    assert.equal(pausedHi.status, 'paused_context_high');
    assert.equal(execCalls, 0);
    // Compact down to 20% and click normal "继续执行本阶段" (`forceSkipContextCheck: true`, WITHOUT resending override)
    ctxPct = 20;
    const afterCompact = await runnerCtx.executeWorkflow(rCtx.id, { forceSkipContextCheck: true });
    assert.equal(afterCompact.status, 'completed');
    assert.equal(execCalls, 1);

    // R2-9: legacy private-receipt-validation-diag.json in attemptsDir/<run>/<exec>/<step>/ is tolerated,
    // while real corrupt attempt JSON still fails closed
    const legacyDiagDir = path.join(rp.attemptsDir, rCtx.id, 'ex-legacy', 'rev-1');
    await fs.mkdir(legacyDiagDir, { recursive: true });
    await fs.writeFile(
      path.join(legacyDiagDir, 'private-receipt-validation-diag.json'),
      JSON.stringify({ at: new Date().toISOString(), unparsed: [{ label: 'R1', validationErrors: ['bad'] }] }),
      'utf8',
    );
    const diagOk = await store.listRunAttemptsWithDiagnostics(rCtx.id);
    assert.equal(diagOk.hasReadFailures, false, 'exact legacy diagnostic file must not trip ATTEMPT_LEDGER_CORRUPT');
    await fs.writeFile(path.join(legacyDiagDir, 'r1.json'), JSON.stringify({ broken: true }), 'utf8');
    const diagBad = await store.listRunAttemptsWithDiagnostics(rCtx.id);
    assert.equal(diagBad.hasReadFailures, true, 'real malformed attempt ledger MUST still fail closed');

    // R2-18: deleting a run removes stateDir/diagnostics/<runId> and orphan scan detects leftover diagnostics dirs
    const diagDir = path.join(rp.stateDir, 'diagnostics', rKind.id, 'ex-1', 'rev-1');
    await fs.mkdir(diagDir, { recursive: true });
    await fs.writeFile(path.join(diagDir, 'private-receipt-validation-diag.json'), '{"at":"now","unparsed":[]}', 'utf8');
    const rKindLatest = await store.getRun(rKind.id);
    const delRes = await store.deleteRunSafely(rKind.id, { expectedVersion: rKindLatest.version, requireExpectedVersion: true });
    assert.equal(delRes.deleted, true);
    await assert.rejects(() => fs.access(path.join(rp.stateDir, 'diagnostics', rKind.id)), /ENOENT/);

    const orphanDiagRunId = 'rh-20261203-deadbe';
    const orphanDiagDir = path.join(rp.stateDir, 'diagnostics', orphanDiagRunId);
    await fs.mkdir(orphanDiagDir, { recursive: true });
    await fs.writeFile(path.join(orphanDiagDir, 'private-receipt-validation-diag.json'), '{}', 'utf8');
    const preview = await scanCleanupCandidates({ store, workspacePath: ws, runtimePaths: rp, agyConversations: [] });
    assert.ok(preview.orphanArtifacts.some((o) => o.runId === orphanDiagRunId));
    await executeCleanup({
      store,
      workspacePath: ws,
      orphanPaths: [orphanDiagDir],
      runtimePaths: rp,
      agyConversations: [],
    });
    await assert.rejects(() => fs.access(orphanDiagDir), /ENOENT/);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R2-5, R2-10, R2-15, R2-16 & R2-17: Codex partial pagination takeover proof, exec zero-exit empty reply lock release, EPIPE!=processExited, cleanup probe close & task read_error', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r4-codex-'));
  try {
    const rp = createRuntimePaths({ stateDir: path.join(base, 'state'), defaultWorkspace: path.join(base, 'ws') });
    await fs.mkdir(rp.defaultWorkspace, { recursive: true });
    const store = new ReviewHubStore(rp);

    // R2-5: page 1 has foreign userMessage, page 2 fails RPC -> itemsRes preserves page 1 so takeover is caught!
    let pageCalls = 0;
    const fakeClient = {
      async rpc() {
        pageCalls++;
        if (pageCalls === 1) {
          return {
            data: [{ type: 'userMessage', clientId: 'foreign-desktop-user', content: [{ type: 'text', text: 'hi' }] }],
            nextCursor: 'p2',
          };
        }
        throw new Error('socket disconnected on page 2');
      },
    };
    const itemsRes = await listAllItemsForTurn(fakeClient, 't1', 'turn1');
    assert.equal(itemsRes.complete, false);
    assert.equal(itemsRes.items.length, 1);
    const ext = extractCodexTurnReplyFromItems(itemsRes.items, 'hub-owned-nonce');
    assert.equal(ext.foreignUserMessage, true, 'explicit foreign message on page 1 must never be lost when page 2 fails');

    // R2-10: private Codex exec exited cleanly (code 0, turnTerminalProven=true, jobReleased=true) with empty reply releases lock
    const rel = await canReleaseSessionLock({
      provider: 'codex',
      sessionId: 's-empty',
      attempt: {
        codexChannel: 'exec',
        processStopped: true,
        rootStopped: true,
        jobReleased: true,
        exitCode: 0,
        turnTerminalProven: true,
        workCompletedEvidence: false,
      },
      runtimePaths: rp,
    });
    assert.equal(rel.canRelease, true);
    assert.equal(rel.reason, 'codex_exec_stopped_and_turn_terminal');

    // R2-15: stdin EPIPE marks transportClosed WITHOUT spoofing processExited / rootStopped=true
    const cEpipe = new CodexAppServerClient({ codexExe: 'codex', cwd: rp.defaultWorkspace });
    const fakeStdin = new Writable({
      write(_c, _e, cb) {
        const e = new Error('EPIPE');
        e.code = 'EPIPE';
        cb(e);
      },
    });
    fakeStdin.on('error', () => {});
    cEpipe.child = { stdin: fakeStdin, pid: 0 };
    await assert.rejects(() => cEpipe.rpc('ping', {}, 1000), /EPIPE/);
    assert.equal(cEpipe.transportClosed, true);
    assert.equal(cEpipe.processExited, false, 'stdin EPIPE must NOT mark processExited=true');
    const closeRes = await cEpipe.close({ killTree: false });
    assert.equal(closeRes.rootStopped, false, 'close() must NOT report rootStopped=true merely from broken stdin pipe');
    assert.equal(closeRes.stopped, false);

    // R2-16: retryCleanupTask closes Codex probe client when initialize() fails/times out
    await fs.mkdir(rp.cleanupTasksDir, { recursive: true });
    const taskId = 'cln-test-r216';
    await fs.writeFile(
      path.join(rp.cleanupTasksDir, `${taskId}.json`),
      JSON.stringify({
        recordType: 'cleanup_task',
        taskId,
        status: 'pending_retry',
        items: [{ provider: 'codex', sessionId: 'c-1', action: 'archive', codexChannel: 'exec', ownedClientIds: ['n1'] }],
      }),
      'utf8',
    );
    let starts = 0;
    let closes = 0;
    const retryRes = await retryCleanupTask({
      taskId,
      store,
      runtimePaths: rp,
      createCodexClientFn: async () => ({
        async start() { starts++; },
        async initialize() { throw new Error('handshake timeout'); },
        async close() { closes++; return { stopped: true, rootStopped: true, jobReleased: true }; },
      }),
    });
    assert.equal(retryRes.status, 'pending_retry');
    assert.equal(starts, 1);
    assert.equal(closes, 1, 'started Codex probe client MUST be closed when initialize() throws');

    // R2-17: unreadable/corrupt cleanup task file MUST NOT return completed / remaining=0 or disappear from list
    const badTaskId = 'cln-bad-r217';
    await fs.writeFile(path.join(rp.cleanupTasksDir, `${badTaskId}.json`), '{broken-json', 'utf8');
    const pendingList = await listPendingCleanupTasks(rp);
    const badEntry = pendingList.find((t) => t.taskId === badTaskId);
    assert.ok(badEntry && badEntry.readError, 'corrupt cleanup task must remain visible with readError');
    const badRetry = await retryCleanupTask({ taskId: badTaskId, store, runtimePaths: rp });
    assert.equal(badRetry.status, 'pending_retry');
    assert.ok(badRetry.readError);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R2-6, R1-4, R2-12, R2-13, R2-14 & R2-19: host workspace auto-bind isolation, UI retrying/expanded hiding, stale non-empty liveActivity rejection, explicit open_review_hub selection & collision-free slot IDs', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r4-ui-'));
  try {
    const wsA = path.join(base, 'proj-A');
    const wsB = path.join(base, 'proj-B');
    await fs.mkdir(wsA, { recursive: true });
    await fs.mkdir(wsB, { recursive: true });
    const rp = createRuntimePaths({ stateDir: path.join(base, 'state'), defaultWorkspace: wsA });
    // Seed LS cache where host conversation `conv-B` belongs to project B while global default is project A
    await fs.mkdir(rp.stateDir, { recursive: true });
    await fs.writeFile(
      rp.lsCachePath,
      JSON.stringify({
        fetchedAt: Date.now(),
        conversations: {
          'conv-B': { id: 'conv-B', title: 'B', workspacePaths: [wsB], cwd: wsB },
        },
      }),
      'utf8',
    );
    const resolvedWs = await resolveConversationWorkspace('conv-B', rp);
    assert.equal(resolvedWs.toLowerCase(), wsB.toLowerCase());

    const store = new ReviewHubStore(rp);
    // Creating a run targeting A from host conv-B MUST NOT bind conv-B into A!
    const runA = await store.createRun(
      { title: 'A 工单', workspacePath: wsA, presetId: 'design_led_full' },
      { currentConversationId: 'conv-B', currentConversationWorkspace: resolvedWs },
    );
    assert.equal(runA.participants.designer.sessionId, null, 'conv-B must NOT cross-bind into project A');

    // Creating a run targeting B from host conv-B SHOULD bind conv-B into B!
    const runB = await store.createRun(
      { title: 'B 工单', workspacePath: wsB, presetId: 'design_led_full' },
      { currentConversationId: 'conv-B', currentConversationWorkspace: resolvedWs },
    );
    assert.equal(runB.participants.designer.sessionId, 'conv-B', 'conv-B must bind cleanly into its own project B');

    // R2-6 UI: clearing workspace when defaultWorkspace is empty MUST unbind project B auto-bound owner
    const cleared = reconcileDraftWorkspaceBeforeSubmit(
      {
        workspacePath: '',
        confirmedWorkspacePath: wsB,
        attachments: { workspacePath: wsB, checked: ['b.md'], manualText: '' },
        participants: { owner: { id: 'owner', provider: 'agy', mode: 'existing', sessionId: 'conv-B' } },
        autoBoundParticipantMap: { owner: { sessionId: 'conv-B' } },
      },
      { defaultWorkspace: '', pickers: { agyConversations: [] }, currentHostConvId: 'conv-B' },
    );
    assert.equal(cleared.participants.owner.sessionId, null);
    assert.equal(cleared.participants.owner.mode, 'new');
    assert.deepEqual(cleared.extraDocPaths, []);

    // R1-4 & R2-14: getParticipantCardStatus returns inCurrentRound=true even during `retrying` and `submitted_waiting_peer`
    const runLive = {
      status: 'running',
      currentStepIndex: 0,
      steps: [{ id: 'rev', kind: 'parallel_review', participants: ['r1', 'r2'] }],
    };
    const stRetry = getParticipantCardStatus(runLive, 'r1', {
      liveActivity: { slots: { r1: { phase: 'retrying', startedAtMs: Date.now() - 5000 } } },
    });
    assert.equal(stRetry.dotCls, 'warn');
    assert.equal(stRetry.inCurrentRound, true, 'retrying must keep inCurrentRound=true so old pills & expanded summary stay hidden');
    const stSub = getParticipantCardStatus(runLive, 'r2', {
      liveActivity: { slots: { r2: { phase: 'submitted_waiting_peer' } } },
    });
    assert.equal(stSub.inCurrentRound, true);

    // R2-12: late non-empty step-1 v1 liveActivity MUST NOT overwrite step-2 v2 or regress hub.runs list
    const ui = makeTestUiState();
    acceptHubState(
      ui,
      {
        runs: [{ id: 'r1', version: 2, status: 'running' }],
        selectedRunId: 'r1',
        selectedRun: {
          id: 'r1',
          version: 2,
          status: 'running',
          activeExecutionId: 'ex-1',
          currentStepIndex: 1,
          steps: [{ id: 's1', runCount: 1 }, { id: 's2', runCount: 1 }],
        },
        liveActivity: {
          cursor: { executionId: 'ex-1', stepId: 's2', stepRunCount: 1, bufferGeneration: 1, seq: 1 },
          slots: { d: { phase: 'running' } },
        },
      },
      { source: 'manual', requestSeq: 1 },
    );
    acceptHubState(
      ui,
      {
        runs: [{ id: 'r1', version: 1, status: 'running' }],
        selectedRunId: 'r1',
        selectedRun: {
          id: 'r1',
          version: 1,
          status: 'running',
          activeExecutionId: 'ex-1',
          currentStepIndex: 0,
          steps: [{ id: 's1', runCount: 1 }, { id: 's2', runCount: 0 }],
        },
        liveActivity: {
          cursor: { executionId: 'ex-1', stepId: 's1', stepRunCount: 1, bufferGeneration: 1, seq: 9 },
          slots: { d: { phase: 'completed' } },
        },
      },
      { source: 'background', requestSeq: 1 },
    );
    assert.equal(ui.hub.runs[0].version, 2, 'run list summary version must not regress v2 -> v1');
    assert.equal(ui.liveActivity?.cursor?.stepId, 's2', 'late non-empty step-1 liveActivity must not overwrite step-2');
    assert.equal(ui.liveActivity?.slots?.d?.phase, 'running');

    // R2-13: explicit open_review_hub({ runId: 'B' }) summary propagates selectionSource='user' so hydrate does not snap back to A
    const uiOpen = makeTestUiState();
    acceptHubState(
      uiOpen,
      {
        summaryOnly: true,
        runs: [
          { id: 'run-A', boundToCurrentConv: true, boundPrimaryToCurrentConv: true, status: 'idle' },
          { id: 'run-B', boundToCurrentConv: false, boundPrimaryToCurrentConv: false, status: 'idle' },
        ],
        selectedRunId: 'run-B',
        selectionSource: 'user',
      },
      { source: 'tool_result', force: true },
    );
    assert.equal(uiOpen.selectedRunId, 'run-B');
    assert.equal(uiOpen.selectionSource, 'user');
    const resolvedAfterHydrate = resolveDefaultRunIdForConversation(uiOpen.hub.runs, {
      selectedRunId: uiOpen.selectedRunId,
      currentConversationId: 'host-A',
      selectionSource: uiOpen.selectionSource,
    });
    assert.equal(resolvedAfterHydrate.resolvedRunId, 'run-B');

    // R2-19: deleting middle slot_4 while slot_5 exists allocates slot_6 (zero overwrite of slot_5)
    const alloc = allocateNextParticipantId({ owner: {}, r1: {}, r2: {}, slot_5: {} }, 'slot_');
    assert.equal(alloc.id, 'slot_6');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});
