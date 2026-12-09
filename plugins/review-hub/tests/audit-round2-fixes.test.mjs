import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  createRuntimePaths,
  isPathInsideDir,
  resolveRealPathInsideRoot,
  isManagedRunArtifactDir,
  listAgyMainConversations,
  writeJsonAtomic,
  writeJsonExclusiveAtomic,
  readJsonSafe,
  ensureDir,
} from '../scripts/paths.mjs';
import {
  ReviewHubStore,
  ReviewHubRunner,
  LiveActivityBuffer,
  acquireAtomicLock,
  releaseAtomicLock,
  normalizeParticipant,
  normalizeStep,
  applyRunPatch,
  canReleaseSessionLock,
  projectPublicProgressEvent,
  recoverInterruptedRunsInStore,
  evaluateTriageStep,
} from '../scripts/engine.mjs';
import {
  collectTomlExternalSurface,
  buildCodexReadonlyDisableFlags,
  evaluateAgyPollState,
  probeCodexTurnTerminalState,
} from '../scripts/providers.mjs';
import {
  inspectAgyTurnState,
  matchAgyAttemptReply,
} from '../scripts/context-tail.mjs';
import {
  executeCleanup,
  retryCleanupTask,
  cleanupAgyConversationsSafely,
  listPendingCleanupTasks,
} from '../scripts/cleanup.mjs';
import { buildHandoffStepPrompt } from '../scripts/prompts.mjs';
import {
  buildInitialUiState,
  bumpUserActionSeq,
  acceptHubState,
  reconcileDraftWorkspaceBeforeSubmit,
  detectDraftReviewerMode,
  applyReviewerCompositionPreset,
  addReviewerToDraft,
  getParticipantActivityView,
} from '../ui-src/ui-logic.mjs';

function mkPart(id, provider, sessionId = null, defaultWritePolicy = 'workspace-write') {
  return normalizeParticipant(id, {
    label: id,
    provider,
    mode: sessionId ? 'existing' : 'new',
    sessionId,
    defaultWritePolicy,
    creationOrigin: sessionId ? 'user_existing' : 'hub_spawned',
  });
}

test('R1-1, R2-1, R2-2: unified pre-dispatch gate blocks older unsettled attempts, cross-step/precompact attempts, and corrupt attempt ledger', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r2-gate-'));
  try {
    const rp = createRuntimePaths({ stateDir: path.join(base, 'state') });
    const store = new ReviewHubStore(rp);
    const run = await store.createRun({
      title: 'R2统一门禁测试',
      workspacePath: base,
      participants: {
        owner: mkPart('owner', 'agy', 'agy-owner-1', 'workspace-write'),
      },
      steps: [
        normalizeStep({ id: 'step_a', name: '步骤A', kind: 'execute', participants: ['owner'], writePolicy: 'workspace-write' }),
        normalizeStep({ id: 'step_b', name: '步骤B', kind: 'execute', participants: ['owner'], writePolicy: 'workspace-write' }),
      ],
    });

    // 1. Older unsettled writable attempt followed by newer `not_sent` attempt -> MUST NOT shadow older attempt!
    await store.writeAttemptLedger(run.id, 'ex-old-1', 'step_a', 1, 'owner', {
      provider: 'agy',
      sessionId: 'agy-owner-1',
      effectiveWritePolicy: 'workspace-write',
      deliveryState: 'dispatched_unknown',
      executionStopState: 'still_running',
      settlementState: 'pending',
      updatedAt: '2026-12-03T01:00:00.000Z',
    });
    await store.writeAttemptLedger(run.id, 'ex-new-2', 'step_a', 2, 'owner', {
      provider: 'agy',
      sessionId: 'agy-owner-1',
      effectiveWritePolicy: 'workspace-write',
      deliveryState: 'not_sent',
      executionStopState: 'confirmed_stopped',
      settlementState: 'pending',
      updatedAt: '2026-12-03T02:00:00.000Z',
    });

    const runner = new ReviewHubRunner({
      store,
      runTurn: async () => {
        throw new Error('SHOULD_NOT_DISPATCH');
      },
    });

    // Dispatching step_a MUST be blocked by older ex-old-1 (not shadowed by ex-new-2)!
    await assert.rejects(
      () => runner.executeWorkflow(run.id, { forceSkipContextCheck: true, startFromStepIndex: 0 }),
      (err) => err?.preDispatchGate === true && /未证实|停机|阻塞/.test(err.message),
    );

    // Cross-step dispatch to step_b MUST ALSO be blocked by step_a's unverified attempt!
    await assert.rejects(
      () => runner.executeWorkflow(run.id, { forceSkipContextCheck: true, startFromStepIndex: 1 }),
      (err) => err?.preDispatchGate === true && /未证实|停机/.test(err.message),
    );

    // Historical confirmed_stopped effect_unknown attempt superseded by a LATER committed_to_history attempt
    // on the same (stepId, participantId) MUST NOT self-lock subsequent rounds!
    await store.writeAttemptLedger(run.id, 'ex-old-1', 'step_a', 1, 'owner', {
      executionStopState: 'confirmed_stopped',
      settlementState: 'effect_unknown',
      updatedAt: '2026-12-03T01:00:00.000Z',
    });
    await store.writeAttemptLedger(run.id, 'ex-committed-3', 'step_a', 2, 'owner', {
      provider: 'agy',
      sessionId: 'agy-owner-1',
      effectiveWritePolicy: 'workspace-write',
      deliveryState: 'terminal',
      executionStopState: 'confirmed_stopped',
      settlementState: 'committed_to_history',
      workCompletedEvidence: true,
      updatedAt: '2026-12-03T03:00:00.000Z',
    });
    let supersededDispatched = 0;
    const runnerSuperseded = new ReviewHubRunner({
      store,
      runTurn: async ({ endpoint }) => {
        supersededDispatched += 1;
        return {
          sessionId: endpoint.sessionId,
          replyText: '```review-hub-json\n{"summary":"ok","anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true},"needs_user_decision":false}\n```',
        };
      },
    });
    const completedAfterSuperseded = await runnerSuperseded.executeWorkflow(run.id, {
      forceSkipContextCheck: true,
      startFromStepIndex: 0,
    });
    assert.equal(completedAfterSuperseded.status, 'completed');
    assert.ok(supersededDispatched >= 1, 'superseded historical effect_unknown must NOT self-lock later rounds');

    // Inject a corrupt JSON file in attemptsDir -> Fail-Closed!
    const attDir = path.dirname(store.getAttemptLedgerPath(run.id, 'ex-old-1', 'step_a', 1, 'owner'));
    await fs.writeFile(path.join(attDir, 'att-corrupt.json'), '{not-valid-json', 'utf8');
    await assert.rejects(
      () => runner.executeWorkflow(run.id, { forceSkipContextCheck: true, startFromStepIndex: 0 }),
      (err) => err?.preDispatchGate === true && /损坏|读取失败/.test(err.message),
    );
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R1-2, R2-14, R2-19: Codex ownedClientIds backfilled, single-slot takeover rotation preserves peer, and completeReceiptOnly verifies membership', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r2-codex-'));
  try {
    const rp = createRuntimePaths({ stateDir: path.join(base, 'state') });
    const store = new ReviewHubStore(rp);
    const run = await store.createRun({
      title: 'R2接管轮换单槽测试',
      workspacePath: base,
      participants: {
        reviewer1: { ...mkPart('reviewer1', 'codex', 'codex-r1-orig', 'read-only'), creationOrigin: 'hub_spawned' },
        reviewer2: { ...mkPart('reviewer2', 'codex', 'codex-r2-healthy', 'read-only'), creationOrigin: 'hub_spawned' },
      },
      steps: [
        normalizeStep({
          id: 'rev',
          name: '双审',
          kind: 'parallel_review',
          participants: ['reviewer1', 'reviewer2'],
          writePolicy: 'read-only',
        }),
      ],
    });
    await store.mutateRun(run.id, (cur) => {
      cur.status = 'running';
      cur.activeExecutionId = 'ex-old-crash';
      cur.spawnedSessions = [
        { provider: 'codex', sessionId: 'codex-r1-orig', role: 'reviewer1', creationOrigin: 'hub_spawned', codexChannel: 'exec', ownedClientIds: [] },
        { provider: 'codex', sessionId: 'codex-r2-healthy', role: 'reviewer2', creationOrigin: 'hub_spawned', codexChannel: 'exec', ownedClientIds: [] },
      ];
    });
    const writtenCrashAtt = await store.writeAttemptLedger(run.id, 'ex-old-crash', 'rev', 1, 'reviewer1', {
      provider: 'codex',
      sessionId: 'codex-r1-orig',
      codexChannel: 'exec',
      attemptNonce: 'nonce-r1-owned-123',
      effectiveWritePolicy: 'read-only',
      deliveryState: 'completed',
      executionStopState: 'confirmed_stopped',
      settlementState: 'committed_to_history',
    });

    // R1-2: recoverInterruptedRunsInStore backfills attemptNonce into spawnedSessions[].ownedClientIds!
    await recoverInterruptedRunsInStore(store);
    const afterRec = await store.getRun(run.id);
    const spR1 = afterRec.spawnedSessions.find((s) => s.sessionId === 'codex-r1-orig');
    assert.ok(spR1.ownedClientIds.includes('nonce-r1-owned-123'), 'attemptNonce must be backfilled into ownedClientIds');

    // R2-14: Pause caused by reviewer1 takeover sets pauseKind='hub_thread_taken_over' & pauseMeta.targetParticipantId='reviewer1';
    // resuming with useManagedNewCodexThread MUST rotate ONLY reviewer1 and keep reviewer2's healthy session!
    await store.mutateRun(run.id, (cur) => {
      cur.status = 'paused_for_user';
      cur.pauseKind = 'hub_thread_taken_over';
      cur.pauseMeta = { targetParticipantId: 'reviewer1', targetSessionId: 'codex-r1-orig' };
    });
    const seenBindings = {};
    const runner = new ReviewHubRunner({
      store,
      runTurn: async ({ endpoint }) => {
        seenBindings[endpoint.id] = endpoint.sessionId;
        return {
          sessionId: endpoint.sessionId || `${endpoint.id}-fresh`,
          channel: 'exec',
          replyText: '```review-hub-json\n{"verdict":"pass","patch_risk":"none","summary":"ok","issues":[]}\n```',
        };
      },
    });
    const completed = await runner.executeWorkflow(run.id, {
      forceSkipContextCheck: true,
      useManagedNewCodexThread: true,
    });
    assert.equal(completed.status, 'completed');
    assert.equal(seenBindings.reviewer1, null, 'taken-over reviewer1 must rotate to fresh session');
    assert.equal(seenBindings.reviewer2, 'codex-r2-healthy', 'healthy peer reviewer2 must keep its session');
    const oldRec = completed.spawnedSessions.find((s) => s.sessionId === 'codex-r1-orig');
    const peerRec = completed.spawnedSessions.find((s) => s.sessionId === 'codex-r2-healthy');
    assert.equal(oldRec.userTakenOver, true);
    assert.ok(!peerRec.userTakenOver, 'healthy peer must NOT be marked userTakenOver');

    // R2-19: completeReceiptOnly rejects when step no longer contains the attempt's participantId
    const triAtt = await store.writeAttemptLedger(run.id, 'ex-tri-removed', 'tri_step', 1, 'reviewer1', {
      provider: 'codex',
      sessionId: 'codex-r1-orig',
      effectiveWritePolicy: 'workspace-write',
      deliveryState: 'completed',
      workCompletedEvidence: true,
      executionStopState: 'confirmed_stopped',
      settlementState: 'pending',
    });
    await store.mutateRun(run.id, (cur) => {
      cur.status = 'paused_interrupted';
      cur.steps.push(
        normalizeStep({
          id: 'tri_step',
          name: '裁决',
          kind: 'triage',
          participants: ['reviewer2'],
          writePolicy: 'workspace-write',
        }),
      );
      cur.currentStepIndex = cur.steps.length - 1;
    });
    await assert.rejects(
      () => runner.completeReceiptOnly(run.id, { sourceAttemptId: triAtt.attemptId, autoContinue: false }),
      /不再属于当前阶段|不在当前阶段成员|不存在|不匹配/,
    );
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R1-3, R2-4, R2-5, R2-6: strict RUN_STATE_IDLE writable auto-wake, transcript boundary/file-switch/replacement, and matched_result_file_only', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r2-agy-'));
  try {
    // R1-3 & R2-4: Writable same-conversation auto-wake requires strict RUN_STATE_IDLE (NEVER CANCELLED or null!)
    const cancelledState = evaluateAgyPollState({
      lsState: 'RUN_STATE_CANCELLED',
      beforeStepIndex: 1,
      effectiveWritePolicy: 'workspace-write',
      deliveryState: 'running',
      idleMs: 12_000,
      quietMs: 12_000,
      turnState: {
        endedWithError: true,
        lastErrorText: '404 transient error',
        pendingBackgroundTaskIds: [],
        backgroundTasksEvidence: 'confirmed_empty',
        latestStepIndex: 5,
      },
    });
    assert.notEqual(cancelledState.status, 'retry', 'RUN_STATE_CANCELLED must NOT auto-wake writable turn');

    const idleWritable = evaluateAgyPollState({
      lsState: 'RUN_STATE_IDLE',
      beforeStepIndex: 1,
      effectiveWritePolicy: 'workspace-write',
      deliveryState: 'running',
      idleMs: 12_000,
      quietMs: 12_000,
      turnState: {
        endedWithError: true,
        lastErrorText: '503 service unavailable',
        pendingBackgroundTaskIds: [],
        backgroundTasksEvidence: 'confirmed_empty',
        latestStepIndex: 5,
      },
    });
    assert.equal(idleWritable.status, 'retry', 'confirmed IDLE + confirmed_empty bg tasks allows writable same-conv auto-wake');

    // R2-5: line-boundary detection does not drop malformed line right after \n, and file-switch re-anchors to byte 0
    const rp = createRuntimePaths({ stateDir: path.join(base, 'state') });
    const convId = 'conv-r2-5';
    const logsDir = path.join(rp.agyBrainDir, convId, '.system_generated', 'logs');
    await ensureDir(logsDir);
    const compactPath = path.join(logsDir, 'transcript.jsonl');
    const line1 = JSON.stringify({ step_index: 1, type: 'SYSTEM_MESSAGE', content: '[RH-ATTEMPT:n1] hello' }) + '\n';
    await fs.writeFile(compactPath, line1, 'utf8');
    const offsetAfterLine1 = Buffer.byteLength(line1, 'utf8');
    // Append a malformed line right at an exact line boundary, then a valid line
    await fs.appendFile(compactPath, '{bad_json_line}\n' + JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', response: 'done' }) + '\n', 'utf8');
    const inspected = await inspectAgyTurnState(convId, 0, {
      sinceByteOffset: offsetAfterLine1,
      expectedTranscriptIdentity: { transcriptPath: compactPath, byteOffset: offsetAfterLine1, atLineBoundary: true },
      runtimePaths: rp,
    });
    assert.equal(inspected.malformedLineCount, 1, 'malformed line starting at \\n boundary must be counted, never silently dropped');

    // File switch to transcript_full.jsonl with baseline pointing at transcript.jsonl must re-anchor cleanly from byte 0
    const fullPath = path.join(logsDir, 'transcript_full.jsonl');
    await fs.writeFile(
      fullPath,
      JSON.stringify({ step_index: 1, type: 'SYSTEM_MESSAGE', content: '[RH-ATTEMPT:n2] task' }) +
        '\n' +
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', response: 'full reply' }) +
        '\n',
      'utf8',
    );
    await fs.unlink(compactPath);
    const switched = await inspectAgyTurnState(convId, 0, {
      sinceByteOffset: 999999,
      expectedTranscriptIdentity: { transcriptPath: compactPath, byteOffset: 999999, atLineBoundary: true },
      runtimePaths: rp,
    });
    assert.equal(switched.parsedSteps.length, 2, 'switching transcript file must re-anchor from byte 0');

    // R2-6: post-interjection external result file returns matched_result_file_only with reply=null
    const m = matchAgyAttemptReply(
      [
        { step_index: 10, type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>\n[Message] sender=system content=[RH-ATTEMPT:n-r26] prompt\n</SYSTEM_MESSAGE>' },
        { step_index: 11, type: 'USER_INPUT', content: '<USER_REQUEST>\n用户插话\n</USER_REQUEST>' },
        { step_index: 12, type: 'PLANNER_RESPONSE', content: '这是回复用户插话的闲聊，不能当成本步正文' },
      ],
      {
        beforeStepIndex: 9,
        attemptNonce: 'n-r26',
        expectExternalResultFile: true,
        hasFreshResultFile: true,
        turnTerminal: true,
      },
    );
    assert.equal(m.status, 'matched_result_file_only');
    assert.equal(m.matchedViaResultFile, true);
    assert.equal(m.reply, null);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R1-7, R2-7, R2-10, R2-11: TOML root tables/inline tables/dotted inline-table override, probeCodexTurnTerminalState, and jobReleased guard', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r2-toml-'));
  const rp = createRuntimePaths({ stateDir: path.join(base, 'state'), defaultWorkspace: base });
  try {
    // R2-7: collectTomlExternalSurface handles [mcp_servers] root table, dotted keys, inline tables, and flags unparseable syntax
    const parsed = collectTomlExternalSurface([
      '[mcp_servers]',
      '"foo.bar" = { command = "node" }',
      'plain_srv.command = "python"',
      '[plugins]',
      '"plug.with.dot" = { enabled = true }',
      '"vis@openai-bundled".enabled = true',
    ].join('\n'));
    assert.ok(parsed.mcps.includes('foo.bar'));
    assert.ok(parsed.mcps.includes('plain_srv'));
    assert.ok(parsed.plugins.includes('plug.with.dot'));
    assert.ok(parsed.plugins.includes('vis@openai-bundled'));
    assert.equal(parsed.unparseableExternalSurface, false);

    const broken = collectTomlExternalSurface([
      '[mcp_servers]',
      '@@@broken syntax without equals',
    ].join('\n'));
    assert.equal(broken.unparseableExternalSurface, true, 'unparseable entry inside [mcp_servers] must fail closed');

    // R1-7: dotted keys switch that section to ONE unified TOML inline-table override verified against real codex.exe
    const cfgPath = path.join(base, 'config.toml');
    await fs.writeFile(
      cfgPath,
      [
        '[plugins."a.b"]',
        'enabled = true',
        '[plugins."vis@bundled"]',
        'enabled = true',
        '[mcp_servers.normal_mcp]',
        'command = "node"',
      ].join('\n'),
      'utf8',
    );
    const flags = await buildCodexReadonlyDisableFlags(cfgPath);
    const plugInline = flags.find((f) => f.startsWith('plugins={'));
    assert.ok(plugInline, 'dotted plugin key must trigger merged inline-table override');
    assert.ok(plugInline.includes('"a.b" = { enabled = false }'));
    assert.ok(plugInline.includes('"vis@bundled" = { enabled = false }'));
    assert.ok(flags.includes('mcp_servers.normal_mcp.enabled=false'), 'dotless mcp_servers keeps direct form');

    // R2-10: probeCodexTurnTerminalState never guesses idle when turn/thread not found
    const mockClient = {
      rpc: async (method) => {
        if (method === 'thread/turns/list') return { data: [], nextCursor: null };
        if (method === 'thread/read') return { thread: { id: 't1', turns: [] } };
        return {};
      },
    };
    const probe = await probeCodexTurnTerminalState({
      client: mockClient,
      threadId: 't1',
      turnId: 'missing-turn',
    });
    assert.equal(probe.provenTerminal, false);
    assert.equal(probe.turnStatus, 'not_located');

    // R2-11 + R1-2: canReleaseSessionLock refuses release if jobReleased === false or exec lacks completion/reap proof (with isolated runtimePaths!)
    const execJobFail = await canReleaseSessionLock({
      provider: 'codex',
      sessionId: 'codex-exec-1',
      runtimePaths: rp,
      attempt: {
        provider: 'codex',
        codexChannel: 'exec',
        sessionId: 'codex-exec-1',
        deliveryState: 'running',
        processStopped: true,
        rootStopped: true,
        jobOrCgroupContained: true,
        jobReleased: false,
        reapedClean: true,
      },
    });
    assert.equal(execJobFail.canRelease, false);

    const execContainedOnly = await canReleaseSessionLock({
      provider: 'codex',
      sessionId: 'codex-exec-2',
      runtimePaths: rp,
      attempt: {
        provider: 'codex',
        codexChannel: 'exec',
        sessionId: 'codex-exec-2',
        deliveryState: 'running',
        processStopped: true,
        rootStopped: true,
        jobOrCgroupContained: true,
        jobReleased: true,
        reapedClean: false,
        workCompletedEvidence: false,
      },
    });
    assert.equal(execContainedOnly.canRelease, false);

    const appJobFail = await canReleaseSessionLock({
      provider: 'codex',
      sessionId: 'codex-app-1',
      runtimePaths: rp,
      codexTurnTerminalProven: true,
      attempt: {
        provider: 'codex',
        codexChannel: 'app-server',
        sessionId: 'codex-app-1',
        deliveryState: 'running',
        turnTerminalProven: true,
        processStopped: true,
        jobReleased: false,
      },
    });
    assert.equal(appJobFail.canRelease, false);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R2-3, R2-16, R2-18, R2-20, R2-29, R2-34, R2-38: legacy protection persistence, underscore verdict filter, 32KB cap, lock fencing, triage goto & truthful handoff', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r2-eng-'));
  try {
    const rp = createRuntimePaths({ stateDir: path.join(base, 'state') });
    const store = new ReviewHubStore(rp);

    // R2-3: Legacy read-only protection survives delete+re-add of slot, while allowing unrelated title edit
    const run = await store.createRun({
      title: '历史只读耐久测试',
      workspacePath: base,
      participants: {
        designer: mkPart('designer', 'agy', 'd-1', 'read-only'),
        reviewer1: mkPart('reviewer1', 'agy', 'r-1', 'read-only'),
      },
      steps: [
        normalizeStep({ id: 'tri', name: '裁决', kind: 'triage', participants: ['designer'], writePolicy: 'read-only' }),
      ],
    });
    // Stamp legacy protection fields explicitly (simulating v1 migrated run)
    await store.mutateRun(run.id, (cur) => {
      cur.legacyReadonlyProtectedPids = ['designer'];
      cur.legacyReadonlyProtectedKinds = ['triage'];
    });
    // Unrelated title edit succeeds!
    const titled = await store.mutateRun(run.id, (cur) => applyRunPatch(cur, { title: '仅改标题应允许' }));
    assert.equal(titled.title, '仅改标题应允许');
    // Deleting designer & re-adding as workspace-write in two patches MUST STILL BE BLOCKED!
    await store.mutateRun(run.id, (cur) => {
      const nextP = { ...cur.participants };
      delete nextP.designer;
      return applyRunPatch(cur, { participants: nextP, steps: [normalizeStep({ id: 'rev', name: '审', kind: 'parallel_review', participants: ['reviewer1'], writePolicy: 'read-only' })] });
    });
    await assert.rejects(
      () =>
        store.mutateRun(run.id, (cur) =>
          applyRunPatch(cur, {
            participants: { ...cur.participants, designer: mkPart('designer', 'agy', 'd-1', 'workspace-write') },
          }),
        ),
      /LEGACY_PERMISSION_ELEVATION_BLOCKED|历史工单|只读保护/,
    );

    // R2-20: mutateRun with lockToken rejects when run-*.lock is missing; releaseAtomicLock with wrong token does not unlink
    const lockPath = store.getRunLockPath(run.id);
    const lk = await acquireAtomicLock(lockPath, { owner: 'test', runId: run.id });
    assert.equal(lk.ok, true);
    await releaseAtomicLock(lockPath, 'wrong-token');
    assert.ok(await readJsonSafe(lockPath, null), 'mismatched lockToken must NOT delete lock');
    await releaseAtomicLock(lockPath, lk.lockToken);
    assert.equal(await readJsonSafe(lockPath, null), null);
    await assert.rejects(
      () => store.mutateRun(run.id, (cur) => { cur.title = '无锁写'; }, { lockToken: lk.lockToken }),
      (err) => err?.code === 'RUN_LOCK_LOST' || /锁令牌已失效|已释放/.test(err?.message || ''),
    );

    // R2-16: underscore-delimited verdict filenames are scrubbed during blind review
    const proj = projectPublicProgressEvent(
      {
        slotId: 'reviewer1',
        slotLabel: '评审1',
        provider: 'agy',
        phase: 'running',
        currentActionSpec: { actionKind: 'read_file', targetFile: 'audit_P1_findings.mjs', lineRange: '#L1-10', count: 1 },
        recentActions: [
          { actionKind: 'read_file', targetFile: 'foo_issues_found_bar.ts', lineRange: '#L5-20', count: 1 },
          { actionKind: 'read_file', targetFile: 'engine.mjs', lineRange: '#L100-150', count: 1 },
        ],
      },
      { blindReviewInFlight: true },
    );
    assert.ok(!proj.currentAction.includes('P1'), 'underscore-delimited P1 filename must be scrubbed');
    assert.ok(
      !proj.recentActions.some((a) => JSON.stringify(a).includes('issues_found')),
      'underscore-delimited issues_found filename must be scrubbed',
    );
    assert.ok(
      proj.recentActions.some((a) => a.label === '查看 engine.mjs #L100-150'),
      'safe basename+range preserved',
    );

    // R2-34: LiveActivityBuffer enforces hard <= 32KB serialized snapshot even with 140 slots
    const buf = new LiveActivityBuffer({
      runtimePaths: rp,
      runId: run.id,
      executionId: 'ex-cap-test',
      stepId: 'rev',
      stepRunCount: 1,
      blindReviewInFlight: true,
    });
    for (let i = 0; i < 260; i++) {
      buf.push({
        slotId: `slot_${i}`,
        slotLabel: `超级长角色名称_${i}_ABCDEFGHIJKLMN`,
        provider: 'codex',
        phase: 'running',
        currentActionSpec: { actionKind: 'read_file', targetFile: `module_${i}.mjs`, lineRange: '#L1-200', count: 1 },
        recentActions: [
          { actionKind: 'read_file', targetFile: `file_a_${i}.mjs`, lineRange: '#L1-50', count: 1 },
          { actionKind: 'search', targetFile: `file_b_${i}.mjs`, lineRange: '#L10-80', count: 1 },
          { actionKind: 'run_cmd', count: 1 },
        ],
      });
    }
    const { serialized, snap } = buf._buildSerializedSnapshot();
    if (buf.timer) clearTimeout(buf.timer);
    buf.closed = true;
    assert.ok(Buffer.byteLength(serialized, 'utf8') <= 32 * 1024, `snapshot must be <= 32KB, got ${Buffer.byteLength(serialized, 'utf8')}`);
    assert.ok((snap.omittedSlotCount || 0) > 0, 'oldest overflow slots should be dropped with omittedSlotCount recorded');

    // R2-29: evaluateTriageStep routes explicitly via goto to delegateTargetStepId even when not immediately adjacent
    const triStep = normalizeStep({
      id: 'tri',
      name: '裁决',
      kind: 'triage',
      triageMode: 'delegate_to_execute',
      delegateTargetStepId: 'exec_far',
      participants: ['designer'],
      writePolicy: 'read-only',
    });
    const gateBetween = normalizeStep({ id: 'gate_mid', name: '闸门', kind: 'gate', participants: [] });
    const execFar = normalizeStep({ id: 'exec_far', name: '远端落地', kind: 'execute', participants: ['designer'], writePolicy: 'workspace-write' });
    const triRes = evaluateTriageStep({
      step: triStep,
      nextStep: gateBetween,
      allSteps: [triStep, gateBetween, execFar],
      rawReply: '```review-hub-json\n{"dispositions":[{"issue_id":"R1-1","action":"ACCEPT_FIX","reason":"修复"}],"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true},"needs_user_decision":false,"summary":"ok"}\n```',
    });
    assert.equal(triRes.action, 'goto');
    assert.equal(triRes.targetStepId, 'exec_far');

    // R2-38: handoff prompt reports truthful status when reviews have unresolved issues or never ran
    const handoffNoRev = buildHandoffStepPrompt({
      run: { id: run.id, title: '跳过评审结案', goal: '目标', workspacePath: base, history: [] },
      step: { id: 'h1', name: '收口', kind: 'handoff', participants: ['designer'] },
      reviewOutcomeStatus: 'not_run',
    });
    assert.ok(handoffNoRev.includes('未包含已提交的评审阶段'), 'not_run handoff must state no review ran');
    assert.ok(!handoffNoRev.includes('已通过前置评审'));

    const handoffIssues = buildHandoffStepPrompt({
      run: { id: run.id, title: '未通过结案', goal: '目标', workspacePath: base, history: [] },
      step: { id: 'h1', name: '收口', kind: 'handoff', participants: ['designer'] },
      reviewOutcomeStatus: 'issues_remaining',
    });
    assert.ok(handoffIssues.includes('切勿宣称'), 'issues_remaining handoff must forbid claiming passed');
    assert.ok(!handoffIssues.includes('已通过前置评审'));
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R1-6, R1-9, R2-24, R2-25, R2-26, R2-27, R2-28: cleanup version requirement, realpath containment, retry lock exclusion, unconfirmedCmdId reconciliation & session-lock protection', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r2-clean-'));
  try {
    const ws = path.join(base, 'ws');
    const outside = path.join(base, 'outside-secret');
    await ensureDir(ws);
    await ensureDir(outside);
    await fs.writeFile(path.join(outside, 'keep.txt'), 'secret', 'utf8');
    const rp = createRuntimePaths({ stateDir: path.join(base, 'state'), defaultWorkspace: ws });
    const store = new ReviewHubStore(rp);

    // R2-28: resolveRealPathInsideRoot & isManagedRunArtifactDir reject symlinks/junctions escaping authorizedRoot
    const linkDir = path.join(ws, '_local');
    await fs.symlink(outside, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    const escapedCheck = await resolveRealPathInsideRoot(path.join(linkDir, 'keep.txt'), ws, { allowFile: true });
    assert.equal(escapedCheck.ok, false, 'junction pointing outside workspace MUST be blocked');
    const fakeOrphanOutside = path.join(outside, 'review-hub', 'rh-20261203-abcdef');
    await ensureDir(fakeOrphanOutside);
    const managedCheck = await isManagedRunArtifactDir(
      'rh-20261203-abcdef',
      path.join(ws, '_local', 'review-hub', 'rh-20261203-abcdef'),
      path.join(ws, '_local', 'review-hub'),
      ws,
    );
    assert.equal(managedCheck, false, 'orphan inside junctioned _local escaping ws MUST be rejected');

    // R2-27: executeCleanup refuses deleting runs when runVersions/runTargets omits expectedVersion
    const r1 = await store.createRun({
      title: '版本校验测试单',
      workspacePath: ws,
      participants: {
        reviewer1: { ...mkPart('reviewer1', 'agy', 'agy-temp-1', 'read-only'), creationOrigin: 'hub_spawned' },
        reviewer2: { ...mkPart('reviewer2', 'codex', 'codex-temp-1', 'read-only'), creationOrigin: 'hub_spawned' },
      },
      steps: [normalizeStep({ id: 'rev', name: '审', kind: 'parallel_review', participants: ['reviewer1', 'reviewer2'] })],
    });
    await store.mutateRun(r1.id, (cur) => {
      cur.status = 'completed';
      cur.spawnedSessions = [
        { provider: 'agy', sessionId: 'agy-temp-1', role: 'reviewer1', creationOrigin: 'hub_spawned' },
        { provider: 'codex', sessionId: 'codex-temp-1', role: 'reviewer2', creationOrigin: 'hub_spawned', codexChannel: 'exec', ownedClientIds: ['c1'] },
      ];
    });
    const noVerRep = await executeCleanup({
      store,
      workspacePath: ws,
      runIds: [r1.id],
      orphanPaths: [],
      conversationAction: 'none',
      runtimePaths: rp,
    });
    assert.equal(noVerRep.deletedRuns, 0, 'missing expectedVersion must block cleanup deletion');
    assert.ok(await store.getRun(r1.id), 'run must survive when version omitted');

    // R1-6 & R2-24: unconfirmed AgY timeout + Codex unverified both remain in durable retryable task,
    // and retryCleanupTask settles from command-results/<unconfirmedCmdId>.json without re-dispatching!
    const freshR1 = await store.getRun(r1.id);
    const rep = await executeCleanup({
      store,
      workspacePath: ws,
      runIds: [r1.id],
      runVersions: { [r1.id]: freshR1.version },
      orphanPaths: [],
      conversationAction: 'archive',
      dispatchConversationCleanup: async ({ agyIds }) => ({
        archivedCount: 0,
        deletedCount: 0,
        failedIds: [...agyIds],
        protectedIds: [],
        unconfirmedCmdId: 'cmd-timeout-001',
        warnings: ['回执超时'],
      }),
      verifyCodexThreadFn: async () => ({ status: 'unverified', reason: 'transient network error' }),
      runtimePaths: rp,
    });
    assert.equal(rep.deletedRuns, 1);
    assert.ok(rep.createdCleanupTaskId, 'unconfirmed AgY + unverified Codex must persist retry task');
    const tasks = await listPendingCleanupTasks(rp);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].items.length, 2, 'BOTH timed-out AgY and transient unverified Codex must be retained');
    assert.equal(tasks[0].items.find((i) => i.provider === 'agy').unconfirmedCmdId, 'cmd-timeout-001');

    // R2-25: Concurrent retryCleanupTask while task lock is held returns busy without clobbering
    const taskLockPath = path.join(rp.locksDir, `cleanup-task-${rep.createdCleanupTaskId}.lock`);
    const heldLock = await acquireAtomicLock(taskLockPath, { owner: 'other_worker', taskId: rep.createdCleanupTaskId });
    assert.equal(heldLock.ok, true);
    const busyRes = await retryCleanupTask({ taskId: rep.createdCleanupTaskId, store, runtimePaths: rp });
    assert.equal(busyRes.busy, true);
    assert.equal(busyRes.status, 'in_progress');
    await releaseAtomicLock(taskLockPath, heldLock.lockToken);

    // Simulate command-results/cmd-timeout-001.json arriving asynchronously -> retry settles AgY WITHOUT re-dispatching!
    await writeJsonExclusiveAtomic(path.join(rp.commandResultsDir, 'cmd-timeout-001.json'), {
      ok: true,
      archivedCount: 1,
      deletedCount: 0,
      failedIds: [],
      protectedIds: [],
    });
    let agyRedispatched = 0;
    const retryRes = await retryCleanupTask({
      taskId: rep.createdCleanupTaskId,
      store,
      dispatchConversationCleanup: async () => {
        agyRedispatched += 1;
        return { archivedCount: 1, deletedCount: 0, failedIds: [] };
      },
      verifyCodexThreadFn: async () => ({ status: 'taken_over', reason: 'user replied' }),
      runtimePaths: rp,
    });
    assert.equal(agyRedispatched, 0, 'settled unconfirmedCmdId must NOT re-dispatch AgY cleanup');
    assert.equal(retryRes.status, 'completed');
    assert.equal(retryRes.succeeded, 1);

    // R2-26: cleanupAgyConversationsSafely skips session locked by session-agy-*.lock AND skips newly referenced session
    const sLockPath = store.getSessionLockPath('agy', 'conv-locked-1');
    const sLk = await acquireAtomicLock(sLockPath, { owner: 'runner', provider: 'agy', sessionId: 'conv-locked-1' });
    const r2 = await store.createRun({
      title: '新引用单',
      workspacePath: ws,
      participants: { owner: mkPart('owner', 'agy', 'conv-rebound-2', 'workspace-write') },
      steps: [normalizeStep({ id: 's1', name: '改', kind: 'execute', participants: ['owner'] })],
    });
    assert.ok(r2.id);
    const safeAgy = await cleanupAgyConversationsSafely({
      store,
      action: 'archive',
      agyIds: ['conv-locked-1', 'conv-rebound-2'],
      runtimePaths: rp,
    });
    assert.deepEqual(safeAgy.failedIds, ['conv-locked-1']);
    assert.deepEqual(safeAgy.protectedIds, ['conv-rebound-2']);
    await releaseAtomicLock(sLockPath, sLk.lockToken);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R2-30, R2-31, R2-32, R2-33, R2-36, R2-39: UI submit workspace reconcile, late save fencing, auto-selection clear, ensureConvId & strict createRuntimePaths isolation', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r2-ui-'));
  try {
    // R2-39: partial { stateDir } override isolates ALL sub-roots inside stateDir!
    const isoRp = createRuntimePaths({ stateDir: path.join(base, 'iso-state') });
    assert.ok(isPathInsideDir(isoRp.agyDataDir, isoRp.stateDir));
    assert.ok(isPathInsideDir(isoRp.codexHomeDir, isoRp.stateDir));
    assert.ok(isPathInsideDir(isoRp.tmpBaseDir, isoRp.stateDir));
    assert.ok(isPathInsideDir(isoRp.defaultWorkspace, isoRp.stateDir));

    // R2-33: listAgyMainConversations({ ensureConvId }) preserves host conversation even beyond limit slice
    const lsItems = Array.from({ length: 40 }, (_, i) => ({
      id: `conv-${String(i).padStart(2, '0')}`,
      title: `对话 ${i}`,
      updatedAtMs: 10_000 - i * 10,
      archived: false,
    }));
    await writeJsonAtomic(isoRp.lsCachePath, { conversations: lsItems });
    const listed = await listAgyMainConversations(10, isoRp, { ensureConvId: 'conv-39' });
    assert.ok(listed.length <= 11 && listed.length >= 10);
    assert.ok(listed.some((c) => c.id === 'conv-39'), 'current host conversation ranked #40 must still be retained');

    // R2-30: reconcileDraftWorkspaceBeforeSubmit clears stale attachments & rebinds auto-bound participant when user edited path without clicking switch
    const draft = {
      workspacePath: 'D:\\projects\\project-B',
      confirmedWorkspacePath: 'D:\\projects\\project-A',
      attachments: { workspacePath: 'D:\\projects\\project-A', checked: ['docs/a.md'], manualText: 'docs/manual-a.md' },
      autoBoundParticipantMap: {
        designer: { sessionId: 'conv-proj-A', workspacePath: 'D:\\projects\\project-A' },
      },
      participants: {
        designer: { id: 'designer', provider: 'agy', mode: 'existing', sessionId: 'conv-proj-A', creationOrigin: 'user_existing' },
        reviewer1: { id: 'reviewer1', provider: 'agy', mode: 'existing', sessionId: 'manual-keep', creationOrigin: 'user_existing' },
      },
    };
    const reconciled = reconcileDraftWorkspaceBeforeSubmit(draft, {
      pickers: {
        pickersWorkspacePath: 'D:\\projects\\project-A',
        projectMatchedAgyConversationId: 'conv-proj-A',
        agyConversations: [
          { id: 'conv-proj-A', workspacePaths: ['D:\\projects\\project-A'] },
          { id: 'conv-proj-B', workspacePaths: ['D:\\projects\\project-B'] },
        ],
      },
    });
    assert.equal(reconciled.workspaceChangedWithoutSwitch, true);
    assert.deepEqual(reconciled.extraDocPaths, [], 'stale project-A attachments must be cleared');
    assert.equal(reconciled.participants.designer.sessionId, 'conv-proj-B', 'auto-bound designer must rebind to project B');
    assert.equal(reconciled.participants.reviewer1.sessionId, 'manual-keep', 'manually chosen reviewer1 must stay untouched');

    // R2-31: late saveRunPatch response for run A rejected after user switched to run B
    const uiState = buildInitialUiState();
    const seqSaveA = bumpUserActionSeq(uiState);
    uiState.selectedRunId = 'run-A';
    // User switches to run B before save A returns
    bumpUserActionSeq(uiState);
    uiState.selectedRunId = 'run-B';
    uiState.selectionSource = 'user';
    const lateA = acceptHubState(
      uiState,
      { runs: [{ id: 'run-A', version: 2 }, { id: 'run-B', version: 1 }], selectedRunId: 'run-A', selectedRun: { id: 'run-A', version: 2, status: 'draft' } },
      { source: 'manual', requestSeq: seqSaveA, expectedRunId: 'run-A' },
    );
    assert.equal(lateA.accepted, false);
    assert.equal(uiState.selectedRunId, 'run-B');

    // R2-32: auto-selected run A cleared when host returns noBoundRunForCurrentConv=true & selectedRunId=null
    const uiState2 = buildInitialUiState();
    acceptHubState(uiState2, {
      currentHostConvId: 'host-1',
      runs: [{ id: 'run-A', version: 1 }],
      selectedRunId: 'run-A',
      selectedRun: { id: 'run-A', version: 1, status: 'draft' },
    });
    assert.equal(uiState2.selectedRunId, 'run-A');
    const switchedHost = acceptHubState(uiState2, {
      currentHostConvId: 'host-2',
      noBoundRunForCurrentConv: true,
      runs: [{ id: 'run-A', version: 1 }],
      selectedRunId: null,
    });
    assert.equal(switchedHost.accepted, true);
    assert.equal(switchedHost.reason, 'NO_BOUND_RUN');
    assert.equal(uiState2.selectedRunId, null, 'stale auto-selected run A must clear when switching to unbound conversation');

    // R2-36: structural status/version change returns structuralChanged=true so UI flushes on blur/compositionend
    const uiState3 = buildInitialUiState();
    acceptHubState(uiState3, {
      runs: [{ id: 'run-C', version: 1 }],
      selectedRunId: 'run-C',
      selectedRun: { id: 'run-C', version: 1, status: 'paused_gate' },
    });
    const bgStruct = acceptHubState(
      uiState3,
      {
        runs: [{ id: 'run-C', version: 2 }],
        selectedRunId: 'run-C',
        selectedRun: { id: 'run-C', version: 2, status: 'running' },
      },
      { source: 'background', requestSeq: uiState3.latestUserActionSeq },
    );
    assert.equal(bgStruct.accepted, true);
    assert.equal(bgStruct.liveOnlyUpdate, false);
    assert.equal(bgStruct.structuralChanged, true);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('Flexible reviewer composition: default cross_dual (AgY+Codex), pure agy_dual (distinct models), single_agy, and custom 3+ reviewers', () => {
  const pickers = {
    agyModels: [{ slug: 'gemini-4-neon-xhigh' }, { slug: 'claude-4.5-sonnet' }],
    codexModels: [{ slug: 'gpt-6.2-astra' }],
  };
  const draft = {
    participants: {
      designer: { id: 'designer', label: '设计 D', provider: 'agy', mode: 'existing', sessionId: 'host-d', defaultWritePolicy: 'workspace-write' },
      reviewer1: { id: 'reviewer1', label: '评审 1 (AgY)', provider: 'agy', mode: 'new', sessionId: null, defaultWritePolicy: 'read-only' },
      reviewer2: { id: 'reviewer2', label: '评审 2 (Codex)', provider: 'codex', mode: 'new', sessionId: null, defaultWritePolicy: 'read-only' },
    },
    steps: [
      { id: 'rev1', name: '设计评审', kind: 'parallel_review', participants: ['reviewer1', 'reviewer2'], writePolicy: 'read-only' },
      { id: 'tri', name: '裁决', kind: 'triage', participants: ['designer'], writePolicy: 'workspace-write' },
      { id: 'rev2', name: '代码评审', kind: 'parallel_review', participants: ['reviewer1', 'reviewer2'], writePolicy: 'read-only' },
    ],
  };

  assert.equal(detectDraftReviewerMode(draft), 'cross_dual');

  // Switch to pure AgY dual (distinct model families when available!)
  applyReviewerCompositionPreset(draft, 'agy_dual', { pickers });
  assert.equal(detectDraftReviewerMode(draft), 'agy_dual');
  assert.equal(draft.participants.reviewer1.provider, 'agy');
  assert.equal(draft.participants.reviewer2.provider, 'agy');
  assert.equal(draft.participants.reviewer1.model, 'gemini-4-neon-xhigh');
  assert.equal(draft.participants.reviewer2.model, 'claude-4.5-sonnet');
  assert.deepEqual(draft.steps[0].participants, ['reviewer1', 'reviewer2']);
  assert.deepEqual(draft.steps[2].participants, ['reviewer1', 'reviewer2']);

  // Switch to single AgY reviewer (small feature fast mode)
  applyReviewerCompositionPreset(draft, 'single_agy', { pickers });
  assert.equal(detectDraftReviewerMode(draft), 'single_agy');
  assert.equal(draft.participants.reviewer2, undefined);
  assert.deepEqual(draft.steps[0].participants, ['reviewer1']);
  assert.deepEqual(draft.steps[2].participants, ['reviewer1']);

  // Single-reviewer submitted activity copy must NOT say "waiting for peer"
  const singleView = getParticipantActivityView(
    {
      status: 'running',
      currentStepIndex: 0,
      steps: [{ id: 'rev1', kind: 'parallel_review', participants: ['reviewer1'] }],
      history: [],
    },
    'reviewer1',
    { liveActivity: { slots: { reviewer1: { phase: 'submitted_waiting_peer' } } } },
  );
  assert.ok(!singleView.headline.includes('另一位'), 'single-reviewer headline should not mention another peer');

  // Add custom 2nd & 3rd reviewers freely and confirm all review steps get wired automatically
  const r2 = addReviewerToDraft(draft, { provider: 'agy', pickers });
  const r3 = addReviewerToDraft(draft, { provider: 'agy', pickers });
  assert.equal(r2, 'reviewer2');
  assert.equal(r3, 'reviewer3');
  assert.equal(detectDraftReviewerMode(draft), 'custom');
  assert.deepEqual(draft.steps[0].participants, ['reviewer1', 'reviewer2', 'reviewer3']);

  // Switch back to default cross_dual cleans extra reviewer3 cleanly
  applyReviewerCompositionPreset(draft, 'cross_dual', { pickers });
  assert.equal(detectDraftReviewerMode(draft), 'cross_dual');
  assert.equal(draft.participants.reviewer3, undefined);
  assert.equal(draft.participants.reviewer2.provider, 'codex');
});
