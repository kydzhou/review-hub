import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Writable } from 'node:stream';

import { createRuntimePaths } from '../scripts/paths.mjs';
import {
  ReviewHubStore,
  ReviewHubRunner,
  normalizeParticipant,
  normalizeStep,
  markRunAsInterrupted,
  buildPauseActionSpec,
  projectRunSummariesForHost,
  resolveDefaultRunIdForConversation,
  sanitizePublicError,
  acquireAtomicLock,
} from '../scripts/engine.mjs';
import {
  collectTomlExternalSurface,
  CodexAppServerClient,
} from '../scripts/providers.mjs';
import { inspectAgyTurnState } from '../scripts/context-tail.mjs';
import { executeCleanup, cleanupAgyConversationsSafely } from '../scripts/cleanup.mjs';
import {
  acceptHubState,
  reconcileDraftWorkspaceBeforeSubmit,
} from '../ui-src/ui-logic.mjs';

function makeTestUiState() {
  return {
    hub: null,
    pickers: null,
    pickersWorkspacePath: '',
    selectedRunId: null,
    selectedRunVersion: null,
    selectedRunFull: null,
    selectedParticipantContexts: {},
    contextsSampledAtMsByRunId: {},
    selectionSource: 'auto',
    noBoundRunForCurrentConv: false,
    liveActivity: null,
    liveCursor: null,
    staleRunning: false,
    lastActivityAtMs: 0,
    latestUserActionSeq: 0,
    pendingCmdIdByRunId: {},
    pendingCleanupTasks: [],
    draftGeneration: 0,
  };
}

test('R1-1 & Live Bug #2: writable interruption/error emits explicit recovery override spec; review_input_changed includes continue-with-frozen action', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r3-r1-1-'));
  try {
    const rp = createRuntimePaths({ stateDir: path.join(base, 'state'), defaultWorkspace: path.join(base, 'ws') });
    await fs.mkdir(rp.defaultWorkspace, { recursive: true });
    const store = new ReviewHubStore(rp);

    const run = await store.createRun({
      title: 'R1-1 可写中断恢复测试',
      workspacePath: rp.defaultWorkspace,
      participants: {
        owner: normalizeParticipant('owner', {
          label: 'D',
          provider: 'agy',
          sessionId: 'conv-owner-1',
          defaultWritePolicy: 'workspace-write',
        }),
        r1: normalizeParticipant('r1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }),
      },
      steps: [
        normalizeStep({ id: 'review', name: '双审', kind: 'parallel_review', writePolicy: 'read-only', participants: ['r1'] }, 0),
        normalizeStep({ id: 'triage', name: '可写修订', kind: 'triage', writePolicy: 'workspace-write', participants: ['owner'] }, 1),
      ],
    });

    // 1. Live Bug #2 & R2-2: review_input_changed provides BOTH rerun AND single-entry `accept_frozen_review` button
    const driftSpec = buildPauseActionSpec(run, { pauseKind: 'review_input_changed', curStepIdx: 0 });
    assert.equal(driftSpec.primaryAction?.targetStepId, 'review');
    assert.equal(driftSpec.secondaryActions.length, 1);
    assert.equal(driftSpec.secondaryActions[0].action, 'accept_frozen_review');
    assert.equal(driftSpec.secondaryActions[0].payloadFlags?.stepId, 'review');

    // 2. R1-1: markRunAsInterrupted on workspace-write step generates explicit userConfirmedRecoveryOverride spec
    run.currentStepIndex = 1;
    markRunAsInterrupted(run, { source: 'manual_stop', sourceAttemptId: 'att-w-1', hasWorkCompletedEvidence: false });
    assert.equal(run.pauseKind, 'interrupted_writable');
    assert.equal(run.pauseActionSpec?.primaryAction?.payloadFlags?.userConfirmedRecoveryOverride, true);

    // 3. R1-1 with workCompletedEvidence=true prioritizes complete_receipt_only + keeps override secondary
    markRunAsInterrupted(run, { source: 'restart', sourceAttemptId: 'att-w-2', hasWorkCompletedEvidence: true });
    assert.equal(run.pauseActionSpec?.primaryAction?.action, 'complete_receipt_only');
    assert.equal(run.pauseActionSpec?.primaryAction?.payloadFlags?.sourceAttemptId, 'att-w-2');
    assert.equal(run.pauseActionSpec?.secondaryActions?.[0]?.payloadFlags?.userConfirmedRecoveryOverride, true);

    // 4. R1-1: executeWorkflow error catch on workspace-write step populates pauseActionSpec so UI can recover
    const runner = new ReviewHubRunner({
      store,
      runtimePaths: rp,
      runTurn: async ({ onAttemptState }) => {
        await onAttemptState?.({ deliveryState: 'running', executionStopState: 'still_running' });
        throw new Error('simulated_writable_failure');
      },
    });
    const runErr = await store.createRun({
      title: 'R1-1 错误恢复测试',
      workspacePath: rp.defaultWorkspace,
      participants: {
        owner: normalizeParticipant('owner', {
          label: 'D',
          provider: 'agy',
          sessionId: 'conv-err-1',
          defaultWritePolicy: 'workspace-write',
        }),
      },
      steps: [
        normalizeStep({ id: 'triage', name: '可写修订', kind: 'triage', writePolicy: 'workspace-write', participants: ['owner'] }, 0),
      ],
    });
    const failed = await runner.executeWorkflow(runErr.id, { forceSkipContextCheck: true });
    assert.equal(failed.status, 'error');
    assert.equal(failed.pauseActionSpec?.primaryAction?.payloadFlags?.userConfirmedRecoveryOverride, true);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R1-3 & R2-24: collectTomlExternalSurface ignores [features] plugins=true/false and handles quoted braces in inline tables', () => {
  const toml = `
mcp_servers = { "alpha" = { command = "node", args = ["-e", "{a: 1, b: 2}"] }, "beta" = { command = "uvx", args = ['{literal}'] }, "gamma" = { command = "py" } }

[features]
plugins = true
multi_agent = true

[other]
plugins = false
notify = ["not-top-level"]
`;
  const surf = collectTomlExternalSurface(toml);
  assert.equal(surf.unparseableExternalSurface, false, '[features] plugins=true & quoted braces must parse cleanly');
  assert.equal(surf.hasNotify, false, '[other] notify must not be treated as top-level notify');
  assert.deepEqual(surf.plugins, [], '[features] plugins=true must not be added to plugins set');
  assert.deepEqual(surf.mcps.sort(), ['alpha', 'beta', 'gamma']);

  const brokenQuote = `mcp_servers = { "a" = { args = ["unterminated } }`;
  assert.equal(collectTomlExternalSurface(brokenQuote).unparseableExternalSurface, true);
});

test('R1-5, R2-6, R2-5 & Live Bug #1: multi-failure partial resume preserves original manifest, ignores superseded ancient aborted attempts, and keeps diagnostics outside attemptsDir', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r3-manifest-'));
  try {
    const ws = path.join(base, 'ws');
    await fs.mkdir(ws, { recursive: true });
    const specPath = path.join(ws, 'spec.md');
    await fs.writeFile(specPath, 'V1-SPEC', 'utf8');

    const rp = createRuntimePaths({ stateDir: path.join(base, 'state'), defaultWorkspace: ws });
    const store = new ReviewHubStore(rp);

    const run = await store.createRun({
      title: 'R1-5/R2-6 多次断点恢复测试',
      workspacePath: ws,
      extraDocPaths: ['spec.md'],
      participants: {
        r1: normalizeParticipant('r1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }),
        r2: normalizeParticipant('r2', { label: 'R2', provider: 'agy', defaultWritePolicy: 'read-only' }),
      },
      steps: [
        normalizeStep({ id: 'rev', name: '双盲审', kind: 'parallel_review', writePolicy: 'read-only', participants: ['r1', 'r2'], onPass: 'complete' }, 0),
      ],
    });

    const r1Reply = 'R1-OK\n```review-hub-json\n{"verdict":"pass","patch_risk":"none","issues":[],"summary":"ok"}\n```';
    const r2Reply = 'R2-OK\n```review-hub-json\n{"verdict":"pass","patch_risk":"none","issues":[],"summary":"ok"}\n```';
    let r1Calls = 0;
    let r2Calls = 0;
    let r2SawBytesOnThirdAttempt = '';

    const runner = new ReviewHubRunner({
      store,
      runtimePaths: rp,
      recoverSlotReply: async ({ pid }) => (pid === 'r1' ? r1Reply : ''),
      runTurn: async ({ role, promptText }) => {
        if (role === 'r1') {
          r1Calls++;
          return { provider: 'agy', sessionId: 's-r1', replyText: r1Reply, processStopped: true, workCompletedEvidence: true };
        }
        r2Calls++;
        if (r2Calls <= 2) {
          // Simulate clean pre-send failure so R2 is confirmed stopped while R1 already submitted under ex-1's manifest
          throw new Error(`r2_fail_${r2Calls}`);
        }
        // Extract frozen doc path from prompt and verify it STILL has V1-SPEC even after live file changed to V2-MUTATED!
        const m = promptText.match(/([^\s"'`]+01-spec\.md)/);
        if (m) r2SawBytesOnThirdAttempt = await fs.readFile(m[1], 'utf8');
        return { provider: 'agy', sessionId: 's-r2', replyText: r2Reply, processStopped: true, workCompletedEvidence: true };
      },
    });

    // Attempt 1 (ex-1): R1 submits, R2 fails
    await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
    // Mutate live spec between retries
    await fs.writeFile(specPath, 'V2-MUTATED', 'utf8');
    // Attempt 2 (ex-2): reuses ex-1 manifest, R2 fails AGAIN
    await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
    // Attempt 3 (ex-3): MUST still locate ex-1 frozen manifest & R1 reply without re-freezing V2-MUTATED!
    const after3 = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });

    assert.equal(r1Calls, 1, 'R1 must never re-run across multiple R2 retries');
    assert.equal(r2Calls, 3, 'R2 ran on attempts 1, 2, 3');
    assert.equal(r2SawBytesOnThirdAttempt, 'V1-SPEC', '3rd attempt must still read V1-SPEC from ex-1 frozen manifest');
    assert.equal(after3.pauseKind, 'review_input_changed', 'drift against original V1-SPEC detected cleanly');

    // Live Bug #1: Once a round has committed to history, an older aborted attempt from an earlier runCount MUST NOT resurrect!
    await store.writeAttemptLedger(run.id, 'ex-ancient-aborted', 'rev', 1, 'r1', {
      deliveryState: 'running',
      executionStopState: 'confirmed_stopped',
      settlementState: 'unsettled',
      reviewInputManifestId: 'mf-ancient-stale',
      updatedAt: '2020-01-01T00:00:00.000Z',
    });
    // Force updatedAt timestamp back on disk for the ancient aborted ledger
    const ancPath = store.getAttemptLedgerPath(run.id, 'ex-ancient-aborted', 'rev', 1, 'r1');
    const ancObj = JSON.parse(await fs.readFile(ancPath, 'utf8'));
    ancObj.updatedAt = '2020-01-01T00:00:00.000Z';
    await fs.writeFile(ancPath, JSON.stringify(ancObj), 'utf8');

    // Next fresh review round MUST freeze V2-MUTATED cleanly (NOT resurrect mf-ancient-stale!)
    let freshSawBytes = '';
    const runnerFresh = new ReviewHubRunner({
      store,
      runtimePaths: rp,
      runTurn: async ({ role, promptText }) => {
        const m = promptText.match(/([^\s"'`]+01-spec\.md)/);
        if (m && role === 'r1') freshSawBytes = await fs.readFile(m[1], 'utf8');
        return {
          provider: 'agy',
          sessionId: `s-${role}`,
          replyText: role === 'r1' ? r1Reply : r2Reply,
          processStopped: true,
          workCompletedEvidence: true,
        };
      },
    });
    const freshDone = await runnerFresh.executeWorkflow(run.id, { forceSkipContextCheck: true, startFromStepIndex: 0 });
    assert.equal(freshSawBytes, 'V2-MUTATED', 'new round must freeze fresh V2-MUTATED, not resurrect superseded ancient attempt');
    assert.equal(freshDone.status, 'completed');

    // R2-5: Invalid blind receipt writes diagnostic OUTSIDE attemptsDir so rerun is NOT blocked by ATTEMPT_LEDGER_CORRUPT
    const runBad = await store.createRun({
      title: 'R2-5 诊断隔离测试',
      workspacePath: ws,
      extraDocPaths: ['spec.md'],
      participants: { r1: normalizeParticipant('r1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }) },
      steps: [normalizeStep({ id: 'rev', name: '审', kind: 'parallel_review', writePolicy: 'read-only', participants: ['r1'], onPass: 'complete' }, 0)],
    });
    const runnerBad = new ReviewHubRunner({
      store,
      runtimePaths: rp,
      runTurn: async () => ({ provider: 'agy', sessionId: 's-b', replyText: 'NOT-JSON', processStopped: true, workCompletedEvidence: true }),
    });
    const pausedBad = await runnerBad.executeWorkflow(runBad.id, { forceSkipContextCheck: true });
    assert.equal(pausedBad.pauseKind, 'invalid_receipt_readonly');
    const attDiag = await store.listRunAttemptsWithDiagnostics(runBad.id);
    assert.equal(attDiag.hasReadFailures, false, 'private diagnostics must NEVER corrupt attempt ledger scan');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R2-1, R2-3, R2-8, R2-15, R2-23, R1-6 & R2-7: monotonic attempt ledger, atomic handoff, legacy writable sibling edit, gate pass, UUID redaction & repair participant check', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r3-engine-'));
  try {
    const ws = path.join(base, 'ws');
    await fs.mkdir(ws, { recursive: true });
    const rp = createRuntimePaths({ stateDir: path.join(base, 'state'), defaultWorkspace: ws });
    const store = new ReviewHubStore(rp);

    // R2-1: deliveryState cannot regress from running -> not_sent, and corrupt file rejects instead of resetting
    const run = await store.createRun({
      title: '引擎边界测试',
      workspacePath: ws,
      participants: {
        owner: normalizeParticipant('owner', { label: 'D', provider: 'agy', defaultWritePolicy: 'workspace-write' }),
      },
      steps: [
        normalizeStep({ id: 'g1', name: '闸门', kind: 'gate', writePolicy: 'read-only', participants: [] }, 0),
        normalizeStep({ id: 'h1', name: '收口', kind: 'handoff', writePolicy: 'workspace-write', participants: ['owner'], onPass: 'complete' }, 1),
      ],
    });
    await store.writeAttemptLedger(run.id, 'ex-1', 'h1', 1, 'owner', {
      deliveryState: 'running',
      sessionId: 'sid-keep-1',
      interruptAccepted: true,
    });
    const merged = await store.writeAttemptLedger(run.id, 'ex-1', 'h1', 1, 'owner', {
      deliveryState: 'not_sent',
      interruptAccepted: false,
      executionStopState: 'confirmed_stopped',
    });
    assert.equal(merged.deliveryState, 'running', 'deliveryState must never regress back to not_sent');
    assert.equal(merged.interruptAccepted, true, 'interruptAccepted=true must not be clobbered by false');
    assert.equal(merged.sessionId, 'sid-keep-1');

    // Corrupt attempt file throws instead of silently recreating not_sent
    const ledgerPath = store.getAttemptLedgerPath(run.id, 'ex-1', 'h1', 1, 'owner');
    await fs.writeFile(ledgerPath, '{corrupt', 'utf8');
    await assert.rejects(
      () => store.writeAttemptLedger(run.id, 'ex-1', 'h1', 1, 'owner', { executionStopState: 'confirmed_stopped' }),
      /ATTEMPT_LEDGER_READ_ERROR|读取原记录失败/,
    );
    await fs.unlink(ledgerPath);

    // R2-15: passGateAtomic leaves paused_gate -> paused_step on non-final gate
    await store.mutateRun(run.id, (cur) => {
      cur.status = 'paused_gate';
      cur.currentStepIndex = 0;
    });
    const runner = new ReviewHubRunner({
      store,
      runtimePaths: rp,
      runTurn: async () => ({ provider: 'agy', sessionId: 'sid-h1', replyText: 'HANDOFF-OK', processStopped: true, workCompletedEvidence: true }),
    });
    const { updated: afterGate, shouldContinue } = await runner.passGateAtomic(run.id, { gateStepId: 'g1' });
    assert.equal(shouldContinue, true);
    assert.equal(afterGate.currentStepIndex, 1);
    assert.equal(afterGate.status, 'paused_step', 'non-final gate pass must atomically leave paused_gate');

    // R2-3: atomic handoff commits history + completed in single commit and marks attempt settled
    const completed = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
    assert.equal(completed.status, 'completed');
    assert.equal(completed.history.length, 1);
    assert.ok(completed.history[0].sourceAttemptId, 'handoff history records sourceAttemptId for idempotency');

    // R2-8: run with BOTH a read-only triage AND a workspace-write triage allows editing title cleanly
    const mixedRun = await store.createRun({
      title: '混排裁决标题修改测试',
      workspacePath: ws,
      participants: {
        d: normalizeParticipant('d', { label: 'D', provider: 'agy', defaultWritePolicy: 'workspace-write' }),
      },
      steps: [
        normalizeStep({ id: 't_ro', name: '只读裁决', kind: 'triage', writePolicy: 'read-only', participants: ['d'] }, 0),
        normalizeStep({ id: 't_rw', name: '可写裁决', kind: 'triage', writePolicy: 'workspace-write', participants: ['d'] }, 1),
      ],
    });
    const renamed = await store.mutateRun(mixedRun.id, (cur) => {
      cur.title = '混排裁决新标题';
    });
    assert.equal(renamed.title, '混排裁决新标题');

    // R2-23: raw 36-char UUIDs redacted in sanitizePublicError & projectRunSummariesForHost
    const secretUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const san = sanitizePublicError(new Error(`thread ${secretUuid} not found`));
    assert.equal(san.publicMessage.includes(secretUuid), false);
    const proj = projectRunSummariesForHost([{ id: 'r1', statusMessage: `error on ${secretUuid}`, _boundSessionIds: [] }]);
    assert.equal(proj[0].statusMessage.includes(secretUuid), false);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R2-10, R2-11, R2-14, R2-16 & R2-26: Codex stdin EPIPE & single-flight close, AgY downgrade guard, cleanup unaccounted retry & dead cleanup lock takeover', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r3-prov-'));
  try {
    const rp = createRuntimePaths({ stateDir: path.join(base, 'state'), defaultWorkspace: path.join(base, 'ws') });
    await fs.mkdir(rp.defaultWorkspace, { recursive: true });
    const store = new ReviewHubStore(rp);

    // R2-10: stdin async EPIPE rejects pending rpc cleanly without uncaughtException
    const client = new CodexAppServerClient({ codexExe: 'codex', cwd: rp.defaultWorkspace });
    const fakeStdin = new Writable({
      write(_chunk, _enc, cb) {
        const e = new Error('broken pipe');
        e.code = 'EPIPE';
        cb(e);
      },
    });
    fakeStdin.on('error', () => {});
    client.child = { stdin: fakeStdin, pid: 0 };
    await assert.rejects(() => client.rpc('ping', {}, 2000), /broken pipe|EPIPE/);

    // R2-11: concurrent close() calls share ONE single-flight close result (no contradictory jobReleased=true/false)
    let releaseCalls = 0;
    const client2 = new CodexAppServerClient({ codexExe: 'codex', cwd: rp.defaultWorkspace });
    client2.processExited = true;
    client2.child = { stdin: { end() {} }, pid: 0 };
    client2.jobContainment = {
      release: async () => {
        releaseCalls++;
        await new Promise((r) => setTimeout(r, 30));
        return { released: false };
      },
    };
    const [c1, c2] = await Promise.all([client2.close(), client2.close()]);
    assert.equal(releaseCalls, 1);
    assert.deepEqual(c1, c2);
    assert.equal(c1.jobReleased, false);
    assert.equal(c1.stopped, false);

    // R2-14: AgY inspectAgyTurnState refuses downgrade from transcript_full.jsonl -> compact transcript.jsonl
    const convId = 'agy-downgrade-1';
    const logsDir = path.join(rp.agyBrainDir, convId, '.system_generated', 'logs');
    await fs.mkdir(logsDir, { recursive: true });
    await fs.writeFile(path.join(logsDir, 'transcript.jsonl'), '{"step_index":0,"type":"USER_INPUT"}\n', 'utf8');
    const st = await inspectAgyTurnState(convId, 20, {
      runtimePaths: rp,
      expectedTranscriptIdentity: {
        transcriptPath: path.join(logsDir, 'transcript_full.jsonl'),
        byteOffset: 100,
      },
      fullScanForLockRelease: true,
    });
    assert.notEqual(st.backgroundTasksEvidence, 'confirmed_empty');

    // R2-16: executeCleanup preserves unaccounted AgY IDs when dispatcher returns ok:false without failedIds
    const runDel = await store.createRun({
      title: 'R2-16 清理失败保单测试',
      workspacePath: rp.defaultWorkspace,
      participants: { r1: normalizeParticipant('r1', { label: 'R1', provider: 'agy', sessionId: 'agy-tmp-1', defaultWritePolicy: 'read-only' }) },
      steps: [normalizeStep({ id: 's1', name: '审', kind: 'parallel_review', writePolicy: 'read-only', participants: ['r1'] }, 0)],
      spawnedSessions: [{ provider: 'agy', sessionId: 'agy-tmp-1', creationOrigin: 'hub_spawned' }],
    });
    const rep = await executeCleanup({
      store,
      runtimePaths: rp,
      runIds: [runDel.id],
      runVersions: { [runDel.id]: runDel.version },
      conversationAction: 'archive',
      dispatchConversationCleanup: async () => ({ ok: false, error: 'sidecar_failed' }),
    });
    assert.ok(rep.createdCleanupTaskId, 'failed dispatch without failedIds MUST keep retry cleanup task on disk');

    // R2-26: cleanupAgyConversationsSafely reclaims dead cleanup_conversations session lock (never live runner_session)
    const deadLockPath = store.getSessionLockPath('agy', 'agy-dead-clean-1');
    await acquireAtomicLock(deadLockPath, {
      owner: 'cleanup_conversations',
      provider: 'agy',
      sessionId: 'agy-dead-clean-1',
      state: 'cleaning',
      pid: 999999,
      processStartTimeMs: 1,
    });
    const cleanRes = await cleanupAgyConversationsSafely({
      store,
      action: 'archive',
      agyIds: ['agy-dead-clean-1'],
      runtimePaths: rp,
    });
    // Lock was reclaimed (not rejected with "当前正被活动任务锁定")
    assert.equal(
      cleanRes.warnings.some((w) => w.includes('正被活动任务锁定')),
      false,
      'dead cleanup_conversations lock must be safely reclaimed on retry',
    );
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R2-18, R2-19, R2-20 & R2-22: auto-select follows host conversation switch, clearing workspace resets attachments/owner, force cannot regress version/context, stale step liveActivity cleared', () => {
  // R2-18: resolveDefaultRunIdForConversation ignores stale selectedRunId when selectionSource==='auto'
  const summaries = [
    { id: 'run-A', _boundSessionIds: ['host-A'], _boundPrimarySessionIds: ['host-A'], status: 'idle' },
    { id: 'run-B', _boundSessionIds: ['host-B'], _boundPrimarySessionIds: ['host-B'], status: 'idle' },
  ];
  const autoB = resolveDefaultRunIdForConversation(summaries, {
    selectedRunId: 'run-A',
    currentConversationId: 'host-B',
    selectionSource: 'auto',
  });
  assert.equal(autoB.resolvedRunId, 'run-B');

  // R2-19: clearing workspace input back to empty resolves defaultWorkspace and strips project B's attachments & auto owner
  const rec = reconcileDraftWorkspaceBeforeSubmit(
    {
      workspacePath: '',
      confirmedWorkspacePath: 'D:/proj-B',
      attachments: { workspacePath: 'D:/proj-B', checked: ['B.md'], manualText: '' },
      participants: {
        owner: { id: 'owner', provider: 'agy', mode: 'existing', sessionId: 'conv-B' },
      },
      autoBoundParticipantMap: { owner: { sessionId: 'conv-B' } },
    },
    {
      defaultWorkspace: 'D:/proj-A',
      pickers: { agyConversations: [{ id: 'conv-A', cwd: 'D:/proj-A' }] },
      currentHostConvId: 'conv-A',
    },
  );
  assert.equal(rec.workspacePath.toLowerCase(), 'd:\\proj-a');
  assert.deepEqual(rec.extraDocPaths, [], 'project B attachments cleared when workspace falls back to project A');
  assert.equal(rec.participants.owner.sessionId, 'conv-A', 'auto-bound owner rebound to project A');

  // R2-20: force:true CANNOT regress same-run version v8 -> v7 or context sample timestamp
  const ui = makeTestUiState();
  const baseRuns = [{ id: 'r1', version: 8, status: 'running' }];
  acceptHubState(
    ui,
    {
      runs: baseRuns,
      selectedRunId: 'r1',
      selectedRun: { id: 'r1', version: 8, status: 'running', activeExecutionId: 'ex-1', currentStepIndex: 0, steps: [{ id: 's1', runCount: 1 }, { id: 's2', runCount: 1 }], participants: { d: { id: 'd', sessionId: 'c1' } } },
      selectedParticipantContexts: { d: { sessionId: 'c1', pct: 80 } },
      contextsSampledAtMs: 2000,
      liveActivity: { cursor: { executionId: 'ex-1', stepId: 's1', stepRunCount: 1, bufferGeneration: 1, seq: 5 }, slots: { d: { phase: 'completed' } } },
    },
    { source: 'background', requestSeq: 0 },
  );
  acceptHubState(
    ui,
    {
      runs: [{ id: 'r1', version: 7, status: 'running' }],
      selectedRunId: 'r1',
      selectedRun: { id: 'r1', version: 7, status: 'running', activeExecutionId: 'ex-1', currentStepIndex: 0, steps: [{ id: 's1', runCount: 1 }], participants: { d: { id: 'd', sessionId: 'c1' } } },
      selectedParticipantContexts: { d: { sessionId: 'c1', pct: 20 } },
      contextsSampledAtMs: 1000,
    },
    { source: 'manual', force: true, requestSeq: 0 },
  );
  assert.equal(ui.selectedRunVersion, 8, 'stale v7 response must NEVER regress v8 even with force:true');
  assert.equal(ui.selectedParticipantContexts.d.pct, 80, 'older context timestamp must NEVER overwrite newer 80%');

  // R2-22: advancing from step s1 to step s2 with null liveActivity immediately clears s1's completed badge
  acceptHubState(
    ui,
    {
      runs: [{ id: 'r1', version: 9, status: 'running' }],
      selectedRunId: 'r1',
      selectedRun: { id: 'r1', version: 9, status: 'running', activeExecutionId: 'ex-1', currentStepIndex: 1, steps: [{ id: 's1', runCount: 1 }, { id: 's2', runCount: 1 }], participants: { d: { id: 'd', sessionId: 'c1' } } },
      liveActivity: null,
    },
    { source: 'background', requestSeq: 0 },
  );
  assert.equal(ui.liveActivity, null, 'previous step completed liveActivity must be cleared when step advances');
});
