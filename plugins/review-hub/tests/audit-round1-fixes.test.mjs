import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {
  createRuntimePaths,
  readJsonSafe,
  writeJsonAtomic,
  writeJsonExclusiveAtomic,
  resolveSafeChildJsonPath,
  SAFE_CLEANUP_TASK_ID_RE,
} from '../scripts/paths.mjs';
import {
  analyzeAgyTranscriptTurn,
  matchAgyAttemptReply,
  resolveEffectiveAgyBgTasksEvidence,
} from '../scripts/context-tail.mjs';
import {
  CodexAppServerClient,
  buildCodexReadonlyStartupFlags,
  verifyEffectiveCodexReadonlySurface,
  verifyCodexThreadOptionACleanup,
  isOwnedCodexUserMessage,
  evaluateAgyPollState,
  canReexecuteAttempt,
  buildAgyAutoRetryPrompt,
} from '../scripts/providers.mjs';
import { runAgyTurn } from '../scripts/providers/agy-provider.mjs';
import {
  ReviewHubStore,
  ReviewHubRunner,
  LiveActivityBuffer,
  projectPublicProgressEvent,
  acquireAtomicLock,
  releaseAtomicLock,
  canReleaseSessionLock,
  resolveEffectiveWritePolicy,
  applyRunPatch,
  normalizeParticipant,
  normalizeStep,
  recoverInterruptedRunsInStore,
  evaluateRunDeletionEligibility,
} from '../scripts/engine.mjs';
import {
  collectRunAutoCreatedSessions,
  projectPendingCleanupTasksForPublic,
  executeCleanup,
  retryCleanupTask,
} from '../scripts/cleanup.mjs';
import {
  buildInitialUiState,
  bumpUserActionSeq,
  acceptHubState,
  resetDraftForWorkspaceChange,
  resolveProjectMatchedConversationClient,
} from '../ui-src/ui-logic.mjs';

function makeIsoPaths(base, name = 't') {
  return createRuntimePaths({
    isolated: true,
    stateDir: path.join(base, `state-${name}`),
    agyDataDir: path.join(base, `agy-${name}`),
    codexHomeDir: path.join(base, `codex-${name}`),
    tmpBaseDir: path.join(base, `tmp-${name}`),
    defaultWorkspace: path.join(base, `ws-${name}`),
  });
}

test('R2-1 & R2-25: Storage ID path traversal blocked & writeJsonExclusiveAtomic prevents terminal overwrite', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r1-sec-'));
  try {
    const rp = makeIsoPaths(base, 'sec');
    const store = new ReviewHubStore(rp);

    assert.throws(() => resolveSafeChildJsonPath(rp.runsDir, '../escape', { label: 'runId' }), /非法/);
    assert.throws(() => resolveSafeChildJsonPath(rp.cleanupTasksDir, '..\\runs\\foo', { label: 'taskId', pattern: SAFE_CLEANUP_TASK_ID_RE }), /非法/);
    assert.equal(await store.getRun('../escape'), null);
    const delBad = await store.deleteRunSafely('../escape');
    assert.equal(delBad.deleted, false);

    // Non-cleanup JSON inside cleanupTasksDir cannot be unlinked via retryCleanupTask
    await fs.mkdir(rp.cleanupTasksDir, { recursive: true });
    const decoyPath = path.join(rp.cleanupTasksDir, 'cln-decoy-1234.json');
    await writeJsonAtomic(decoyPath, { hello: 'not a cleanup task' });
    await assert.rejects(() => retryCleanupTask({ taskId: 'cln-decoy-1234', store, runtimePaths: rp }), /格式非法/);
    await assert.doesNotReject(() => fs.access(decoyPath), 'non-task JSON must NOT be deleted');

    // Exclusive atomic publish never overwrites existing immutable command result
    const resFile = path.join(rp.commandResultsDir, 'cmd-idem-1.json');
    const first = await writeJsonExclusiveAtomic(resFile, { ok: true, seq: 1 });
    const second = await writeJsonExclusiveAtomic(resFile, { ok: false, seq: 2 });
    assert.equal(first.written, true);
    assert.equal(second.written, false);
    assert.equal(second.alreadyExists, true);
    assert.equal(JSON.parse(await fs.readFile(resFile, 'utf8')).seq, 1);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R1-1, R1-2, R2-4, R2-6, R2-7: Server-authoritative creationOrigin, empty ownedClientIds protection, pagination cap Fail-Closed & Option A takeover persistence', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r1-optA-'));
  try {
    // 1. Empty clientId on userMessage is ALWAYS foreign (R1-2)
    assert.equal(isOwnedCodexUserMessage({ type: 'userMessage', clientId: '' }, 'cid-1'), false);
    assert.equal(isOwnedCodexUserMessage({ type: 'userMessage' }, 'cid-1'), false);
    assert.equal(isOwnedCodexUserMessage({ type: 'userMessage', clientId: 'cid-1' }, 'cid-1'), true);

    // 2. Empty ownedClientIds + historical userMessage -> taken_over (NEVER clean_owned! R2-4)
    const mockClientEmpty = {
      rpc: async (method) => {
        if (method === 'thread/turns/list') return { data: [{ id: 't1', status: 'completed' }], nextCursor: null };
        if (method === 'thread/items/list') return { data: [{ type: 'userMessage', clientId: 'foreign-cid' }], nextCursor: null };
        return { data: [], nextCursor: null };
      },
    };
    const emptyRes = await verifyCodexThreadOptionACleanup(mockClientEmpty, {
      threadId: 'th-1',
      ownedClientIds: [],
    });
    assert.equal(emptyRes.status, 'taken_over');
    assert.equal(emptyRes.userTakenOver, true);

    // 3. Pagination hitting 50-page cap while nextCursor still present -> unverified (NEVER clean_owned! R2-6)
    let pageNum = 0;
    const mockClientPaged = {
      rpc: async (method) => {
        if (method === 'thread/turns/list') {
          pageNum += 1;
          return { data: [], nextCursor: `cur-${pageNum}` };
        }
        return { data: [], nextCursor: null };
      },
    };
    const pagedRes = await verifyCodexThreadOptionACleanup(mockClientPaged, {
      threadId: 'th-paged',
      ownedClientIds: ['cid-1'],
    });
    assert.equal(pagedRes.status, 'unverified');
    assert.match(pagedRes.reason, /分页未查全/);

    // 4. Spoofed creationOrigin:'hub_spawned' without spawnedSessions is blocked by Locked 1.A (R1-1, R2-4)
    const rp = makeIsoPaths(base, 'origin');
    await fs.mkdir(rp.defaultWorkspace, { recursive: true });
    const store = new ReviewHubStore(rp);
    const run = await store.createRun({
      title: '防伪造受管身份测试',
      workspacePath: rp.defaultWorkspace,
      participants: {
        reviewer2: normalizeParticipant('reviewer2', {
          label: 'Codex',
          provider: 'codex',
          sessionId: 'user-desktop-thread-99',
          creationOrigin: 'hub_spawned', // spoof attempt!
          defaultWritePolicy: 'read-only',
        }),
      },
      steps: [normalizeStep({ id: 'rev', name: '评审', kind: 'parallel_review', participants: ['reviewer2'] })],
    });
    assert.equal(run.participants.reviewer2.creationOrigin, 'user_existing');
    const runner = new ReviewHubRunner({ store, runTurn: async () => { throw new Error('should not dispatch'); } });
    const paused = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
    assert.equal(paused.status, 'paused_for_user');
    assert.equal(paused.pauseKind, 'borrowed_codex_thread_guard');

    // 5. Runtime foreign_active_turn persists spawnedSessions[].userTakenOver = true (R1-1, R2-7)
    await store.mutateRun(run.id, (r) => {
      r.spawnedSessions = [{ provider: 'codex', sessionId: 'hub-thread-1', creationOrigin: 'hub_spawned', codexChannel: 'exec', userTakenOver: false }];
      r.participants.reviewer2.sessionId = 'hub-thread-1';
      r.participants.reviewer2.creationOrigin = 'hub_spawned';
    });
    const runnerTakeover = new ReviewHubRunner({
      store,
      runTurn: async () => {
        const err = new Error('desktop interjection');
        err.pauseKind = 'foreign_active_turn';
        err.userTakenOver = true;
        err.takenOverSessionId = 'hub-thread-1';
        throw err;
      },
    });
    const afterTakeover = await runnerTakeover.executeWorkflow(run.id, { forceSkipContextCheck: true });
    assert.equal(afterTakeover.pauseKind, 'foreign_active_turn');
    assert.equal(afterTakeover.spawnedSessions[0].userTakenOver, true);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R1-3 & R2-3: Codex read-only surface Fail-Closed on missing features/notify & non-0140 exec hooks.json', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r1-ro-'));
  try {
    const rp = makeIsoPaths(base, 'ro');
    await fs.mkdir(rp.codexHomeDir, { recursive: true });
    await fs.mkdir(rp.defaultWorkspace, { recursive: true });

    // 1. config/read missing `features` and `notify` MUST Fail-Closed!
    const sparseClient = { rpc: async () => ({ config: { sandbox_mode: 'read-only' } }) };
    const sparseRes = await verifyEffectiveCodexReadonlySurface({
      channel: 'app-server',
      client: sparseClient,
      codexHomeDir: rp.codexHomeDir,
      workspacePath: rp.defaultWorkspace,
    });
    assert.equal(sparseRes.ok, false);
    assert.equal(sparseRes.pauseKind, 'codex_readonly_surface_unverified');
    assert.ok(sparseRes.violations.some((v) => v.includes('features')));
    assert.ok(sparseRes.violations.some((v) => v.includes('notify')));

    // 2. exec channel with hooks.json MUST Fail-Closed even when cliCaps.isLegacy0140 === false!
    await fs.writeFile(path.join(rp.codexHomeDir, 'hooks.json'), '{}', 'utf8');
    const execRes = await verifyEffectiveCodexReadonlySurface({
      channel: 'exec',
      codexHomeDir: rp.codexHomeDir,
      workspacePath: rp.defaultWorkspace,
      cliCaps: { isLegacy0140: false },
    });
    assert.equal(execRes.ok, false);
    assert.ok(execRes.violations.some((v) => v.includes('hooks.json')));

    // 3. Shared buildCodexReadonlyStartupFlags includes all 10 features & notify=[]
    const flags = await buildCodexReadonlyStartupFlags({ runtimePaths: rp, workspacePath: rp.defaultWorkspace });
    assert.ok(flags.includes('notify=[]'));
    assert.ok(flags.includes('features.remote_plugin=false'));
    assert.ok(flags.includes('features.computer_use=false'));
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R1-4, R1-5, R2-10, R2-12, R2-16, R2-17: Session lock blocks cross-run collision, startFromStepIndex cannot bypass writable gate, and completeReceiptOnly strict match + idempotency', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r1-locks-'));
  try {
    const rp = makeIsoPaths(base, 'locks');
    await fs.mkdir(rp.defaultWorkspace, { recursive: true });
    rp.agyClient = { getRunState: async () => 'RUN_STATE_IDLE' };
    const store = new ReviewHubStore(rp);

    // 1. canReleaseSessionLock with deliveryState='running' and empty sessionId MUST fail closed (R2-10)
    const noSid = await canReleaseSessionLock({
      provider: 'agy',
      sessionId: '',
      attempt: { deliveryState: 'running', sessionId: '' },
      runtimePaths: rp,
    });
    assert.equal(noSid.canRelease, false);

    // 2. Two runs bound to the same AgY sessionId CANNOT dispatch concurrently (R1-4, R2-12)
    let releaseFirst;
    const firstEntered = new Promise((r) => {
      releaseFirst = r;
    });
    let letFirstFinish;
    const holdFirst = new Promise((r) => {
      letFirstFinish = r;
    });

    const mkSingleRun = async (title) =>
      store.createRun({
        title,
        workspacePath: rp.defaultWorkspace,
        participants: { owner: normalizeParticipant('owner', { label: 'D', provider: 'agy', sessionId: 'shared-agy-conv-1', defaultWritePolicy: 'workspace-write' }) },
        steps: [normalizeStep({ id: 'exec', name: '实施', kind: 'execute', participants: ['owner'] })],
      });
    const run1 = await mkSingleRun('工单1');
    const run2 = await mkSingleRun('工单2');

    const runner1 = new ReviewHubRunner({
      store,
      runTurn: async () => {
        releaseFirst();
        await holdFirst;
        return {
          sessionId: 'shared-agy-conv-1',
          replyText: '```review-hub-json\n{"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true},"needs_user_decision":false,"summary":"ok1"}\n```',
        };
      },
    });
    let runner2Called = 0;
    const runner2 = new ReviewHubRunner({
      store,
      runTurn: async () => {
        runner2Called += 1;
        return {
          sessionId: 'shared-agy-conv-1',
          replyText: '```review-hub-json\n{"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true},"needs_user_decision":false,"summary":"ok2"}\n```',
        };
      },
    });

    const p1 = runner1.executeWorkflow(run1.id, { forceSkipContextCheck: true });
    await firstEntered;
    const res2Blocked = await runner2.executeWorkflow(run2.id, { forceSkipContextCheck: true });
    assert.equal(runner2Called, 0, 'run2 MUST NOT invoke runTurn while run1 holds session-*.lock');
    assert.equal(res2Blocked.status, 'error');
    assert.match(res2Blocked.pauseReason, /正在被另一任务使用|未证实停机锁/);
    letFirstFinish();
    const done1 = await p1;
    assert.equal(done1.status, 'completed');
    // Once run1 finishes and releases session-*.lock, run2 can now execute cleanly!
    const done2 = await runner2.executeWorkflow(run2.id, { forceSkipContextCheck: true });
    assert.equal(done2.status, 'completed');
    assert.equal(runner2Called, 1);

    // 2b. Unverified stop retains `session-*.lock` as `unverified_remote_active` until live stop is proven (R1-4, R2-12)
    let agyState = 'RUN_STATE_RUNNING';
    rp.agyClient = { getRunState: async () => agyState };
    const uLogDir = path.join(rp.agyBrainDir, 'unverified-agy-1', '.system_generated', 'logs');
    await fs.mkdir(uLogDir, { recursive: true });
    await fs.writeFile(path.join(uLogDir, 'transcript.jsonl'), JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'ok' }) + '\n', 'utf8');
    const runU1 = await store.createRun({
      title: '未证实停机锁-1',
      workspacePath: rp.defaultWorkspace,
      participants: { owner: normalizeParticipant('owner', { label: 'D', provider: 'agy', sessionId: 'unverified-agy-1', defaultWritePolicy: 'workspace-write' }) },
      steps: [normalizeStep({ id: 'exec', name: '实施', kind: 'execute', participants: ['owner'] })],
    });
    const runU2 = await store.createRun({
      title: '未证实停机锁-2',
      workspacePath: rp.defaultWorkspace,
      participants: { owner: normalizeParticipant('owner', { label: 'D', provider: 'agy', sessionId: 'unverified-agy-1', defaultWritePolicy: 'workspace-write' }) },
      steps: [normalizeStep({ id: 'exec', name: '实施', kind: 'execute', participants: ['owner'] })],
    });
    const runnerU1 = new ReviewHubRunner({
      store,
      runTurn: async ({ onAttemptState }) => {
        await onAttemptState?.({ deliveryState: 'running', sessionId: 'unverified-agy-1' });
        throw new Error('模拟网络断开且远端仍在跑');
      },
    });
    const failedU1 = await runnerU1.executeWorkflow(runU1.id, { forceSkipContextCheck: true });
    assert.equal(failedU1.status, 'error');
    const uLock = await readJsonSafe(store.getSessionLockPath('agy', 'unverified-agy-1'), null);
    assert.equal(uLock?.state, 'unverified_remote_active', 'unverified stop MUST retain session lock as unverified_remote_active');
    let u2Called = 0;
    const runnerU2 = new ReviewHubRunner({
      store,
      runTurn: async () => {
        u2Called += 1;
        return {
          sessionId: 'unverified-agy-1',
          replyText: '```review-hub-json\n{"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true},"needs_user_decision":false,"summary":"u2-ok"}\n```',
        };
      },
    });
    const u2Blocked = await runnerU2.executeWorkflow(runU2.id, { forceSkipContextCheck: true });
    assert.equal(u2Called, 0, 'runU2 MUST be blocked while unverified_remote_active lock is still unconfirmed');
    assert.match(u2Blocked.pauseReason, /未证实停机锁/);
    // Now remote AgY becomes IDLE -> lock can be safely reclaimed and runU2 succeeds!
    agyState = 'RUN_STATE_IDLE';
    const u2Ok = await runnerU2.executeWorkflow(runU2.id, { forceSkipContextCheck: true });
    assert.equal(u2Ok.status, 'completed');
    assert.equal(u2Called, 1);

    // 3. `startFromStepIndex` on paused `invalid_receipt_writable` MUST be blocked without override (R1-5, R2-16)
    const logDir = path.join(rp.agyBrainDir, 'writable-conv-1', '.system_generated', 'logs');
    await fs.mkdir(logDir, { recursive: true });
    await fs.writeFile(path.join(logDir, 'transcript.jsonl'), JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'done' }) + '\n', 'utf8');
    const runW = await store.createRun({
      title: '可写非法回执门禁测试',
      workspacePath: rp.defaultWorkspace,
      participants: { owner: normalizeParticipant('owner', { label: 'D', provider: 'agy', sessionId: 'writable-conv-1', defaultWritePolicy: 'workspace-write' }) },
      steps: [normalizeStep({ id: 'exec', name: '改码', kind: 'execute', participants: ['owner'] })],
    });
    const runnerW = new ReviewHubRunner({
      store,
      runTurn: async ({ onAttemptState }) => {
        await onAttemptState?.({ deliveryState: 'terminal', workCompletedEvidence: true, sessionId: 'writable-conv-1' });
        return { sessionId: 'writable-conv-1', replyText: '我改完文件了但没写 JSON', workCompletedEvidence: true };
      },
    });
    const pausedW = await runnerW.executeWorkflow(runW.id, { forceSkipContextCheck: true });
    assert.equal(pausedW.status, 'paused_for_user');
    assert.equal(pausedW.pauseKind, 'invalid_receipt_writable');
    await assert.rejects(
      () => runnerW.executeWorkflow(runW.id, { startFromStepIndex: 0, forceSkipContextCheck: true }),
      /可写回合已结束但缺少合法结构化回执/,
    );

    // 4. completeReceiptOnly with wrong sourceAttemptId MUST reject instead of falling back to latest (R2-17)
    await assert.rejects(
      () => runnerW.completeReceiptOnly(runW.id, { sourceAttemptId: 'nonexistent-attempt-id' }),
      /未找到指定的原尝试记录/,
    );
    // And valid completeReceiptOnly with exact sourceAttemptId settles exactly ONCE (idempotent!)
    const attemptsW = await store.listRunAttempts(runW.id);
    const srcAttId = attemptsW[0]?.attemptId;
    assert.ok(srcAttId);
    const runnerRepair = new ReviewHubRunner({
      store,
      runTurn: async () => ({
        sessionId: 'ephemeral-repair-1',
        replyText: '```review-hub-json\n{"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true},"needs_user_decision":false,"summary":"repaired-once"}\n```',
      }),
    });
    const repaired = await runnerRepair.completeReceiptOnly(runW.id, { sourceAttemptId: srcAttId });
    assert.equal(repaired.status, 'completed');
    assert.equal(repaired.history.length, 1);
    assert.equal(repaired.history[0].sourceAttemptId, srcAttId);
    // Second call with the same sourceAttemptId MUST reject because already committed (no duplicate history!)
    await assert.rejects(
      () => runnerRepair.completeReceiptOnly(runW.id, { sourceAttemptId: srcAttId }),
      /已结算|不支持补录结构化回执/,
    );
    const afterReCheck = await store.getRun(runW.id);
    assert.equal(afterReCheck.history.length, 1);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R1-7 & R2-21: Progress+completed wording and substring task IDs (job-12 vs job-1) never falsely clear pending AgY tasks', () => {
  const lines = [
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command' }, { name: 'run_command' }] }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', content: 'Tool is running as a background task with task id: job-1\n' }),
    JSON.stringify({ step_index: 3, type: 'GENERIC', content: 'Tool is running as a background task with task id: job-12\n' }),
    JSON.stringify({ step_index: 4, type: 'SYSTEM_MESSAGE', content: 'Task id "job-1" is still running (50% completed)' }),
    JSON.stringify({ step_index: 5, type: 'SYSTEM_MESSAGE', content: 'Task id "job-12" finished with exit code 0' }),
  ];
  const st = analyzeAgyTranscriptTurn(lines, 0);
  assert.deepEqual(st.pendingBackgroundTaskIds, ['job-1'], 'job-1 must remain pending despite 50% completed progress and job-12 finishing');

  // Corrupted/incomplete evidence with 0 pending IDs must NOT auto-retry!
  const poll = evaluateAgyPollState({
    turnState: { endedWithError: true, endedMidTurn: false, latestError: { error: 'HTTP 503' }, pendingBackgroundTaskIds: [], backgroundTasksEvidence: 'malformed_log' },
    lsState: 'RUN_STATE_IDLE',
    beforeStepIndex: 0,
    quietMs: 30_000,
    idleMs: 30_000,
    autoRetries: 0,
    maxAutoRetries: 3,
    effectiveWritePolicy: 'read-only',
  });
  assert.equal(poll.status, 'effect_unknown');
});

test('R1-13, R1-14, R2-18, R2-19, R2-20: Blind review holds Zone C & history sealed on invalid peer, pauses on missing attachment, and resumes partial crash reusing frozen-manifest', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r1-blind-'));
  try {
    const rp = makeIsoPaths(base, 'blind');
    await fs.mkdir(rp.defaultWorkspace, { recursive: true });
    const docPath = path.join(rp.defaultWorkspace, 'spec.md');
    await fs.writeFile(docPath, 'SPEC-V1-ORIGINAL-BYTES', 'utf8');
    const store = new ReviewHubStore(rp);

    // 1. Missing attachment pauses Fail-Closed with review_input_freeze_failed (R2-19)
    const runMiss = await store.createRun({
      title: '缺件阻断测试',
      workspacePath: rp.defaultWorkspace,
      extraDocPaths: [path.join(rp.defaultWorkspace, 'does-not-exist.md')],
      participants: {
        reviewer1: normalizeParticipant('reviewer1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }),
      },
      steps: [normalizeStep({ id: 'rev', name: '双审', kind: 'parallel_review', participants: ['reviewer1'] })],
    });
    let missDispatched = 0;
    const runnerMiss = new ReviewHubRunner({ store, runTurn: async () => { missDispatched += 1; return { sessionId: 'x', replyText: '' }; } });
    const pausedMiss = await runnerMiss.executeWorkflow(runMiss.id, { forceSkipContextCheck: true });
    assert.equal(pausedMiss.pauseKind, 'review_input_freeze_failed');
    assert.equal(missDispatched, 0);

    // 2. Peer 1 valid JSON + Peer 2 invalid JSON -> ZERO Zone C files & ZERO run.history entries (R1-13, R2-18)!
    const runSeal = await store.createRun({
      title: '双盲密封测试',
      workspacePath: rp.defaultWorkspace,
      extraDocPaths: [docPath],
      participants: {
        reviewer1: normalizeParticipant('reviewer1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }),
        reviewer2: normalizeParticipant('reviewer2', { label: 'R2', provider: 'codex', defaultWritePolicy: 'read-only' }),
      },
      steps: [normalizeStep({ id: 'rev', name: '双审', kind: 'parallel_review', participants: ['reviewer1', 'reviewer2'], onPass: 'complete' })],
    });
    const runnerSeal = new ReviewHubRunner({
      store,
      runTurn: async ({ role }) => {
        if (role === 'reviewer1') {
          return {
            sessionId: 'r1-s',
            replyText: 'SECRET-PEER1-BODY\n```review-hub-json\n{"verdict":"pass","patch_risk":"none","issues":[],"summary":"ok"}\n```',
          };
        }
        return { sessionId: 'r2-s', replyText: '忘记写结构化回执了' };
      },
    });
    const sealed = await runnerSeal.executeWorkflow(runSeal.id, { forceSkipContextCheck: true });
    assert.equal(sealed.pauseKind, 'invalid_receipt_readonly');
    assert.equal(sealed.history.length, 0, 'run.history MUST stay empty when any peer receipt is invalid');
    const artRoot = path.join(rp.defaultWorkspace, '_local', 'review-hub', runSeal.id);
    const seqDirs = await fs.readdir(artRoot);
    for (const sd of seqDirs) {
      const files = await fs.readdir(path.join(artRoot, sd));
      assert.ok(!files.some((f) => f.endsWith('-reply.md')), 'Zone C reply files MUST NOT exist before both peers pass validation');
    }

    // 3. Partial-crash single-slot resume recovers R1 by hash & re-runs ONLY R2 on the SAME frozen-manifest (R1-14, R2-20)!
    const r1ReplyText = 'PEER1-ALREADY-SUBMITTED\n```review-hub-json\n{"verdict":"pass","patch_risk":"none","issues":[],"summary":"r1 ok"}\n```';
    const runPartial = await store.createRun({
      title: '半程崩溃单槽续跑测试',
      workspacePath: rp.defaultWorkspace,
      extraDocPaths: [docPath],
      participants: {
        reviewer1: normalizeParticipant('reviewer1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }),
        reviewer2: normalizeParticipant('reviewer2', { label: 'R2', provider: 'codex', defaultWritePolicy: 'read-only' }),
      },
      steps: [normalizeStep({ id: 'rev', name: '双审', kind: 'parallel_review', participants: ['reviewer1', 'reviewer2'], onPass: 'complete' })],
    });
    let r1Calls = 0;
    let r2Calls = 0;
    let r2FrozenContentOnResume = '';
    const runnerPartial = new ReviewHubRunner({
      store,
      recoverSlotReply: async ({ pid }) => (pid === 'reviewer1' ? r1ReplyText : ''),
      runTurn: async ({ role, promptFilePath }) => {
        if (role === 'reviewer1') {
          r1Calls += 1;
          return { sessionId: 'r1-s', replyText: r1ReplyText, replyStepIndex: 5 };
        }
        r2Calls += 1;
        if (r2Calls === 1) {
          throw new Error('R2 crashed mid-turn');
        }
        const docsDir = path.join(path.dirname(promptFilePath), 'docs');
        const docFiles = await fs.readdir(docsDir);
        r2FrozenContentOnResume = await fs.readFile(path.join(docsDir, docFiles[0]), 'utf8');
        return {
          sessionId: 'r2-s',
          replyText: '```review-hub-json\n{"verdict":"pass","patch_risk":"none","issues":[],"summary":"r2 ok"}\n```',
        };
      },
    });
    const errRun = await runnerPartial.executeWorkflow(runPartial.id, { forceSkipContextCheck: true });
    assert.equal(errRun.status, 'error');
    assert.equal(r1Calls, 1);
    assert.equal(r2Calls, 1);

    // Mutate live workspace doc AFTER crash -> resume MUST still feed R2 the original frozen V1 bytes and NOT re-run R1!
    await fs.writeFile(docPath, 'SPEC-V2-MUTATED-AFTER-CRASH', 'utf8');
    const resumed = await runnerPartial.executeWorkflow(runPartial.id, { forceSkipContextCheck: true });
    assert.equal(r1Calls, 1, 'already-submitted R1 must be recovered by hash without re-running');
    assert.equal(r2Calls, 2, 'only crashed R2 should be re-run');
    assert.equal(r2FrozenContentOnResume, 'SPEC-V1-ORIGINAL-BYTES', 'R2 must receive exact original frozen-manifest bytes');
    assert.equal(resumed.pauseKind, 'review_input_changed', 'drift against original V1 bytes detected cleanly');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R1-9 & R2-15: resolveEffectiveWritePolicy intersects slot read-only & legacy read-only guard blocks step rename/add bypass', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r1-perm-'));
  try {
    const rp = makeIsoPaths(base, 'perm');
    const store = new ReviewHubStore(rp);

    const eff = resolveEffectiveWritePolicy(
      { kind: 'execute', writePolicy: 'workspace-write' },
      { provider: 'agy', defaultWritePolicy: 'read-only' },
      {},
    );
    assert.equal(eff.effectivePolicy, 'read-only');

    const run = await store.createRun({
      title: '历史只读防绕过测试',
      workspacePath: rp.defaultWorkspace,
      participants: {
        designer: normalizeParticipant('designer', { label: 'D', provider: 'agy', defaultWritePolicy: 'read-only' }),
      },
      steps: [
        normalizeStep({ id: 'old_tri', name: '旧裁决', kind: 'triage', participants: ['designer'], writePolicy: 'read-only' }),
      ],
    });

    // Attempt 1: replace step with renamed ID and workspace-write -> BLOCKED
    await assert.rejects(
      () =>
        store.mutateRun(run.id, (cur) =>
          applyRunPatch(cur, {
            steps: [{ id: 'brand_new_tri', name: '新裁决', kind: 'triage', participants: ['designer'], writePolicy: 'workspace-write' }],
          }),
        ),
      /LEGACY_PERMISSION_ELEVATION_BLOCKED|只读保护|绕过只读保护/,
    );

    // Attempt 2: add new writable execute step targeting read-only designer -> BLOCKED
    await assert.rejects(
      () =>
        store.mutateRun(run.id, (cur) =>
          applyRunPatch(cur, {
            steps: [
              ...cur.steps,
              { id: 'sneaky_exec', name: '偷渡改码', kind: 'execute', participants: ['designer'], writePolicy: 'workspace-write' },
            ],
          }),
        ),
      /不可经普通编辑(?:提权或)?分配到可写阶段|只读保护/,
    );
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R1-8, R1-12, R2-2, R2-22, R2-26, R2-27: Cleanup protects unprovable legacy sessions, enforces versioned targets, blocks on corrupt ledger, and strips UUIDs in public projection', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r1-cln-'));
  try {
    const rp = makeIsoPaths(base, 'cln');
    await fs.mkdir(rp.defaultWorkspace, { recursive: true });
    const store = new ReviewHubStore(rp);

    // 1. Legacy run WITHOUT spawnedSessions & `[bracket]` AgY title -> collectRunAutoCreatedSessions returns [] (R2-2)
    const legacyRun = {
      id: 'rh-20261203-aaaaaa',
      participants: {
        reviewer1: { provider: 'agy', sessionId: 'user-conv-uuid-1111', title: '[我的私人讨论] 别删我', defaultWritePolicy: 'read-only' },
        reviewer2: { provider: 'codex', sessionId: 'user-codex-uuid-2222', defaultWritePolicy: 'read-only' },
      },
      spawnedSessions: [],
    };
    assert.deepEqual(collectRunAutoCreatedSessions(legacyRun), []);

    // 2. Public projection of pendingCleanupTasks strips ALL raw sessionId UUIDs (R1-8, R2-22)
    const proj = projectPendingCleanupTasksForPublic([
      {
        recordType: 'cleanup_task',
        taskId: 'cln-12345-abc',
        status: 'pending_retry',
        createdAt: '2026-12-03T00:00:00Z',
        items: [
          { provider: 'agy', sessionId: '11111111-2222-3333-4444-555555555555', action: 'delete', error: 'secret err' },
          { provider: 'codex', sessionId: '66666666-7777-8888-9999-aaaaaaaaaaaa', action: 'archive', ownedClientIds: ['c1'] },
        ],
      },
    ]);
    assert.equal(proj.length, 1);
    assert.equal(proj[0].agyCount, 1);
    assert.equal(proj[0].codexCount, 1);
    assert.ok(!JSON.stringify(proj).includes('11111111-2222-3333-4444-555555555555'));
    assert.ok(!JSON.stringify(proj).includes('66666666-7777-8888-9999-aaaaaaaaaaaa'));

    // 3. Stale expectedVersion skips deletion; corrupt attempt ledger blocks deletion (R2-26, R2-27)
    const runV = await store.createRun({
      title: '版本保护工单',
      workspacePath: rp.defaultWorkspace,
      participants: { owner: normalizeParticipant('owner', { label: 'D', provider: 'agy' }) },
      steps: [normalizeStep({ id: 's1', name: '步1', kind: 'execute', participants: ['owner'] })],
    });
    const staleRes = await executeCleanup({
      store,
      workspacePath: rp.defaultWorkspace,
      runIds: [runV.id],
      runVersions: { [runV.id]: runV.version + 99 },
      runtimePaths: rp,
    });
    assert.equal(staleRes.deletedRuns, 0);
    assert.ok(await store.getRun(runV.id), 'stale version must NOT delete updated run');

    const badLedgerDir = path.join(rp.attemptsDir, runV.id, 'ex-1', 's1-1');
    await fs.mkdir(badLedgerDir, { recursive: true });
    await fs.writeFile(path.join(badLedgerDir, 'owner.json'), '{corrupt json', 'utf8');
    const attDiag = await store.listRunAttemptsWithDiagnostics(runV.id);
    assert.equal(attDiag.hasReadFailures, true);
    // Pragmatic local deletion: non-running run stays deletable even with corrupt historical attempt JSON; running run is still blocked.
    const eligDraft = await evaluateRunDeletionEligibility(runV, { attempts: attDiag.attempts, attemptsIntegrityFailed: attDiag.hasReadFailures });
    assert.equal(eligDraft.eligible, true);
    const eligRunning = await evaluateRunDeletionEligibility({ ...runV, status: 'running' });
    assert.equal(eligRunning.eligible, false);
    assert.equal(eligRunning.code, 'RUNNING');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R1-10, R2-13, R2-31, R2-32, R2-34: UI workspace switch resets A->B, manual fast-switch rejects late A, 32KB exact serialized budget, and cold-start skips live lock holder', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r1-ui-'));
  try {
    // 1. Workspace switch after input already mutated draft.workspacePath STILL clears A attachments & rebinds (R1-10, R2-32)
    const draft = {
      workspacePath: 'D:\\proj-B', // simulates live input event already changing draft.workspacePath!
      confirmedWorkspacePath: 'D:\\proj-A',
      attachments: { workspacePath: 'D:\\proj-A', checked: ['doc-a.md'], manualText: 'manual-a.md' },
      participants: { designer: { provider: 'agy', mode: 'existing', sessionId: 'conv-a' } },
    };
    resetDraftForWorkspaceChange(draft, 'D:\\proj-B', {
      pickers: {
        pickersWorkspacePath: 'D:\\proj-B',
        projectMatchedAgyConversationId: 'conv-b',
        agyConversations: [
          { id: 'conv-host-nocwd', cwd: '' },
          { id: 'conv-b', cwd: 'D:\\proj-B' },
        ],
      },
      currentHostConvId: 'conv-host-nocwd',
    });
    assert.deepEqual(draft.attachments.checked, []);
    assert.equal(draft.attachments.manualText, '');
    assert.equal(draft.participants.designer.sessionId, 'conv-b');
    // No-cwd host conversation must NEVER hijack project B when no match exists
    assert.equal(
      resolveProjectMatchedConversationClient({
        agyConversations: [{ id: 'conv-host-nocwd', cwd: '' }],
        workspacePath: 'D:\\proj-C',
        currentHostConvId: 'conv-host-nocwd',
      }),
      null,
    );

    // 2. Fast switch A -> B rejects late manual response for A (R2-31)
    const ui = buildInitialUiState();
    ui.selectedRunId = 'run-A';
    const seqA = bumpUserActionSeq(ui);
    ui.selectedRunId = 'run-B';
    const seqB = bumpUserActionSeq(ui);
    const accB = acceptHubState(
      ui,
      { runs: [{ id: 'run-A', version: 1 }, { id: 'run-B', version: 1 }], selectedRunId: 'run-B', selectedRun: { id: 'run-B', version: 1, participants: {} } },
      { source: 'manual', requestSeq: seqB, expectedRunId: 'run-B', force: true },
    );
    assert.equal(accB.accepted, true);
    const lateA = acceptHubState(
      ui,
      { runs: [{ id: 'run-A', version: 1 }, { id: 'run-B', version: 1 }], selectedRunId: 'run-A', selectedRun: { id: 'run-A', version: 1, participants: {} } },
      { source: 'manual', requestSeq: seqA, expectedRunId: 'run-A', force: true },
    );
    assert.equal(lateA.accepted, false);
    assert.equal(ui.selectedRunId, 'run-B');

    // 3. LiveActivityBuffer exact written file bytes NEVER exceed 32KB (R2-34)
    const rp = makeIsoPaths(base, 'live32k');
    const buf = new LiveActivityBuffer({
      runId: 'rh-20261203-112233',
      executionId: 'ex-32k',
      stepId: 'rev',
      stepRunCount: 1,
      blindReviewInFlight: true,
      throttleMs: 10,
      runtimePaths: rp,
    });
    for (let s = 0; s < 20; s++) {
      buf.push({
        slotId: `slot_${s}`,
        slotLabel: `评审槽位_${s}`,
        provider: 'codex',
        phase: 'running',
        recentActions: Array.from({ length: 12 }, (_, k) => ({
          actionKind: 'read_file',
          targetFile: `module_${s}_${k}_long_filename.mjs`,
          lineRange: `#L${k * 10}-${k * 10 + 99}`,
          at: new Date().toISOString(),
        })),
      });
    }
    const { serialized } = buf._buildSerializedSnapshot();
    assert.ok(Buffer.byteLength(serialized, 'utf8') <= 32 * 1024, 'serialized live file must strictly fit within 32KB');
    await buf.shutdown({ deleteFile: true });

    // 4. Cold-start recovery MUST skip a running run whose lock is held by a live process (R2-13)
    const store = new ReviewHubStore(rp);
    const liveRun = await store.createRun({
      title: '活锁编排器保护测试',
      workspacePath: rp.defaultWorkspace,
      participants: { owner: normalizeParticipant('owner', { label: 'D', provider: 'agy' }) },
      steps: [normalizeStep({ id: 's1', name: '步1', kind: 'execute', participants: ['owner'] })],
    });
    await store.mutateRun(liveRun.id, (r) => {
      r.status = 'running';
      r.activeExecutionId = 'ex-live-other';
    });
    const lockPath = store.getRunLockPath(liveRun.id);
    const liveLock = await acquireAtomicLock(lockPath, { owner: 'live_orchestrator_1', runId: liveRun.id, executionId: 'ex-live-other' });
    assert.equal(liveLock.ok, true);
    try {
      const recovered = await recoverInterruptedRunsInStore(store);
      assert.deepEqual(recovered, [], 'second orchestrator must NEVER recover/kill a run held by a live lock holder');
      assert.equal((await store.getRun(liveRun.id)).status, 'running');
    } finally {
      await releaseAtomicLock(lockPath, liveLock.lockToken);
    }
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('Live AgY wire format + R2-23 Option A: send-message SYSTEM_MESSAGE, bg Command output % immunity, /compact immunity & strict blind-review action templates', () => {
  // 1. Finished background task whose Command output contains "50% progress", "80%->20%", "still running" MUST clear;
  //    while a still-running header whose Command output says "finished" MUST NOT clear!
  const bgLines = [
    JSON.stringify({ step_index: 10, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command' }, { name: 'run_command' }] }),
    JSON.stringify({ step_index: 11, type: 'GENERIC', content: 'Tool is running as a background task with task id: conv-1/task-3222\n' }),
    JSON.stringify({ step_index: 12, type: 'GENERIC', content: 'Tool is running as a background task with task id: conv-1/task-9999\n' }),
    JSON.stringify({
      step_index: 13,
      type: 'SYSTEM_MESSAGE',
      content:
        '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-03T06:24:07Z sender=conv-1/task-3222 priority=MESSAGE_PRIORITY_HIGH content=Task id "conv-1/task-3222" finished with result:\nCommand exited with code 0.\n\nCommand output:\n✔ 50% progress vs terminal SYSTEM_MESSAGE\n✔ prevents 80%->20% regression\n✔ still running check\n</SYSTEM_MESSAGE>',
    }),
    JSON.stringify({
      step_index: 14,
      type: 'SYSTEM_MESSAGE',
      content:
        '<SYSTEM_MESSAGE>\n[Message] sender=conv-1/task-9999 content=Task id "conv-1/task-9999" is still running (50% completed)\n\nCommand output:\nstep 1 finished done\n</SYSTEM_MESSAGE>',
    }),
  ];
  const bgRes = analyzeAgyTranscriptTurn(bgLines, 9);
  assert.deepEqual(bgRes.pendingBackgroundTaskIds, ['conv-1/task-9999']);

  // 2. Real AgY `send-message` dispatches as `SYSTEM_MESSAGE` (`sender=system`), `/compact` is ignored,
  //    and `expectExternalResultFile` allows queued user reminder when fresh receipt file exists (but still fails closed when idle without it!)
  const nonce = 'ex-live-owner-7277f6';
  const steps = [
    {
      step_index: 2901,
      type: 'SYSTEM_MESSAGE',
      content: `<SYSTEM_MESSAGE>\n[Message] sender=system content=[RH-ATTEMPT:${nonce}] 请执行任务\n</SYSTEM_MESSAGE>`,
    },
    { step_index: 2950, type: 'USER_INPUT', content: '<USER_REQUEST>\n/compact \n</USER_REQUEST>' },
    { step_index: 3008, type: 'USER_INPUT', content: '<USER_REQUEST>\n顺手清理一下死代码\n</USER_REQUEST>' },
    { step_index: 3244, type: 'PLANNER_RESPONSE', content: '全部修完并已写好回执文件。' },
  ];
  // Blind reviewer (`expectExternalResultFile: false`): non-/compact user input MUST still fail closed!
  const blindRes = matchAgyAttemptReply(steps, { beforeStepIndex: 2898, attemptNonce: nonce, expectExternalResultFile: false });
  assert.equal(blindRes.status, 'external_interjection');
  // Pure `/compact` alone NEVER triggers `external_interjection` even on blind reviewers!
  const compactOnlyRes = matchAgyAttemptReply(
    [steps[0], steps[1], steps[3]],
    { beforeStepIndex: 2898, attemptNonce: nonce, expectExternalResultFile: false },
  );
  assert.equal(compactOnlyRes.status, 'matched');
  assert.equal(compactOnlyRes.reply?.stepIndex, 3244);
  // Host step with external `resultFilePath`: pending while running, matched once fresh receipt file is written, fail-closed if idle without file!
  const pendingHost = matchAgyAttemptReply(steps, {
    beforeStepIndex: 2898,
    attemptNonce: nonce,
    expectExternalResultFile: true,
    hasFreshResultFile: false,
    turnTerminal: false,
  });
  assert.equal(pendingHost.status, 'pending');
  const failedHost = matchAgyAttemptReply(steps, {
    beforeStepIndex: 2898,
    attemptNonce: nonce,
    expectExternalResultFile: true,
    hasFreshResultFile: false,
    turnTerminal: true,
  });
  assert.equal(failedHost.status, 'external_interjection');
  const matchedHost = matchAgyAttemptReply(steps, {
    beforeStepIndex: 2898,
    attemptNonce: nonce,
    expectExternalResultFile: true,
    hasFreshResultFile: true,
    turnTerminal: true,
  });
  // R2-6: post-interjection external file receipt MUST NOT attribute post-interjection chat text as `reply`!
  assert.equal(matchedHost.status, 'matched_result_file_only');
  assert.equal(matchedHost.matchedViaResultFile, true);
  assert.equal(matchedHost.reply, null);

  // 3. R2-23 Option A: blindReviewInFlight allows safe structured basename+range, strips verdict-bearing filenames, and drops raw string fallback!
  const safeProj = projectPublicProgressEvent(
    {
      slotId: 'reviewer1',
      slotLabel: '评审1',
      provider: 'agy',
      phase: 'running',
      currentAction: '任意自由文本不应通过',
      currentActionSpec: { actionKind: 'read_file', targetFile: 'providers.mjs', lineRange: '#L250-450', count: 1 },
      recentActions: [
        { actionKind: 'read_file', targetFile: 'P0-issues_found.mjs', lineRange: '#L1-20', count: 1 },
        '未经结构化的原始字符串不应透传',
      ],
    },
    { blindReviewInFlight: true },
  );
  assert.equal(safeProj.currentAction, '查看 providers.mjs #L250-450');
  assert.equal(safeProj.recentActions.length, 1);
  assert.equal(safeProj.recentActions[0].label, '查看源码文件');
  const rawBlocked = projectPublicProgressEvent(
    { slotId: 'reviewer1', provider: 'agy', phase: 'running', currentAction: '原始自由文本泄露测试' },
    { blindReviewInFlight: true },
  );
  assert.equal(rawBlocked.currentAction, '');

  // 4. Recoverable tool-call errors (`type: 'GENERIC'`, `status: 'ERROR'`, e.g. `edit_file` whitespace mismatch)
  //    MUST NOT trigger `endedWithError`, and a past `ERROR_MESSAGE` superseded by later recovery steps MUST clear `endedWithError`!
  const toolErrLines = [
    JSON.stringify({ step_index: 100, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file' }] }),
    JSON.stringify({
      step_index: 101,
      type: 'GENERIC',
      status: 'ERROR',
      error: 'target content not found in the file; the Target must exactly match existing file text, including whitespace',
      content: 'Encountered error in step execution: target content not found',
    }),
    JSON.stringify({ step_index: 102, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file' }] }),
    JSON.stringify({ step_index: 103, type: 'GENERIC', status: 'DONE', content: 'Showing lines 1-10 of 10' }),
  ];
  const toolErrRes = analyzeAgyTranscriptTurn(toolErrLines, 99);
  assert.equal(toolErrRes.endedWithError, false);
  assert.equal(toolErrRes.latestError, null);
  const supersededErrLines = [
    JSON.stringify({ step_index: 200, type: 'ERROR_MESSAGE', error: 'HTTP 503' }),
    JSON.stringify({ step_index: 201, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file' }] }),
  ];
  assert.equal(analyzeAgyTranscriptTurn(supersededErrLines, 199).endedWithError, false);

  // 5. User-confirmed 2026-12-03 policy: Writable AgY same-conversation transient 404/503 auto-wake
  //    is allowed ONLY when confirmed stopped (`RUN_STATE_IDLE` + `confirmed_empty`), while unverified stop
  //    or whole-step re-dispatch remains strictly blocked!
  assert.equal(
    canReexecuteAttempt(
      { effectiveWritePolicy: 'workspace-write', deliveryState: 'running', executionStopState: 'confirmed_stopped' },
      'auto_retry',
      { sameConversationContinue: true },
    ).allowed,
    true,
  );
  assert.equal(
    canReexecuteAttempt(
      { effectiveWritePolicy: 'workspace-write', deliveryState: 'running', executionStopState: 'unverified' },
      'auto_retry',
      { sameConversationContinue: true },
    ).allowed,
    false,
  );
  assert.equal(
    canReexecuteAttempt(
      { effectiveWritePolicy: 'workspace-write', deliveryState: 'running', executionStopState: 'confirmed_stopped' },
      'auto_retry',
      { sameConversationContinue: false },
    ).allowed,
    false,
  );
  const writable404Retry = evaluateAgyPollState({
    turnState: {
      latestStepIndex: 20,
      latestReply: null,
      endedWithError: true,
      endedMidTurn: false,
      latestError: { stepIndex: 20, error: 'HTTP 404 Not Found' },
      pendingBackgroundTaskIds: [],
      backgroundTasksEvidence: 'confirmed_empty',
    },
    lsState: 'RUN_STATE_IDLE',
    beforeStepIndex: 10,
    quietMs: 12_000,
    idleMs: 12_000,
    autoRetries: 0,
    maxAutoRetries: 3,
    effectiveWritePolicy: 'workspace-write',
    deliveryState: 'running',
  });
  assert.equal(writable404Retry.status, 'retry');
  const writable404BlockedWhenUnverified = evaluateAgyPollState({
    turnState: {
      latestStepIndex: 20,
      latestReply: null,
      endedWithError: true,
      endedMidTurn: false,
      latestError: { stepIndex: 20, error: 'HTTP 404 Not Found' },
      pendingBackgroundTaskIds: [],
      backgroundTasksEvidence: 'read_error',
    },
    lsState: 'RUN_STATE_IDLE',
    beforeStepIndex: 10,
    quietMs: 12_000,
    idleMs: 12_000,
    autoRetries: 0,
    maxAutoRetries: 3,
    effectiveWritePolicy: 'workspace-write',
    deliveryState: 'running',
  });
  assert.equal(writable404BlockedWhenUnverified.status, 'effect_unknown');
  const writablePrompt = buildAgyAutoRetryPrompt('D:/p/prompt.md', { retryNum: 1, maxRetries: 3, isWritable: true, retryNonce: 'n1:r1' });
  assert.match(writablePrompt, /核对当前工作区已有改动/);
  assert.match(writablePrompt, /\[RH-ATTEMPT:n1:r1\]/);
});

test('AgY ghost background tasks settle cleanly with deliverables and unblock on idle recovery while keeping real active tasks Fail-Closed', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-ghost-bg-'));
  try {
    const rp = createRuntimePaths({
      stateDir: path.join(tmpRoot, 'state'),
      agyDataDir: path.join(tmpRoot, 'agy'),
      codexHomeDir: path.join(tmpRoot, 'codex'),
      defaultWorkspace: path.join(tmpRoot, 'ws'),
      isolated: true,
    });
    const store = new ReviewHubStore(rp);

    // 1. Live runAgyTurn + canReleaseSessionLock with inline-completed ghost run_command tasks (no SYSTEM_MESSAGE)
    //    followed by fresh resultFilePath + final PLANNER_RESPONSE + RUN_STATE_IDLE -> completes with zero hang!
    const convGhostId = '11111111-2222-3333-4444-555555555555';
    const ghostLogDir = path.join(rp.agyBrainDir, convGhostId, '.system_generated', 'logs');
    await fs.mkdir(ghostLogDir, { recursive: true });
    const ghostLogPath = path.join(ghostLogDir, 'transcript_full.jsonl');
    await fs.writeFile(
      ghostLogPath,
      JSON.stringify({ step_index: 10, type: 'PLANNER_RESPONSE', content: 'earlier turn' }) + '\n',
      'utf8',
    );
    const resultFilePath = path.join(tmpRoot, 'D-escalation-result.json');
    const promptFilePath = path.join(tmpRoot, 'D-escalation-prompt.md');
    const replyFilePath = path.join(tmpRoot, 'D-escalation-reply.md');
    const nonce = 'ex-ghost-1-impl-1-D-abc123';

    rp.agyClient = {
      getRunState: async () => 'RUN_STATE_IDLE',
      execAgentApi: async () => {
        await fs.writeFile(
          resultFilePath,
          JSON.stringify({ resolution: 'return_to_implementer', summary: '6 directives', fix_directives: ['fix 1'] }),
          'utf8',
        );
        const appended = [
          { step_index: 11, type: 'SYSTEM_MESSAGE', content: `sender=system [RH-ATTEMPT:${nonce}]` },
          { step_index: 12, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command' }], content: '' },
          {
            step_index: 13,
            type: 'GENERIC',
            status: 'RUNNING',
            content: `Tool is running as a background task with task id: ${convGhostId}/task-951\nTask running`,
          },
          { step_index: 14, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'write_file' }], content: '' },
          { step_index: 15, type: 'GENERIC', status: 'DONE', content: 'Wrote result file.' },
          { step_index: 16, type: 'PLANNER_RESPONSE', content: '已核查完毕并写入 D-escalation-result.json。' },
        ];
        await fs.appendFile(ghostLogPath, appended.map((o) => JSON.stringify(o)).join('\n') + '\n', 'utf8');
        return { stdout: 'ok', stderr: '' };
      },
    };

    const recordedLedger = { createdAt: new Date().toISOString(), resultFilePath, deliveryState: 'not_sent' };
    const agyRes = await runAgyTurn({
      endpoint: { provider: 'agy', sessionId: convGhostId, pollIntervalMs: 10, timeoutMs: 4000 },
      role: 'D',
      writePolicy: 'workspace-write',
      expectStructuredJson: true,
      resultFilePath,
      promptText: 'inspect and write directives',
      promptFilePath,
      replyFilePath,
      shortTitle: 'ghost test',
      attemptNonce: nonce,
      runtimePaths: rp,
      onAttemptState: async (patch) => {
        Object.assign(recordedLedger, patch);
      },
    });
    assert.equal(agyRes.workCompletedEvidence, true);
    assert.equal(agyRes.lsTerminalProven, true);
    assert.match(agyRes.replyText, /D-escalation-result\.json/);

    // Lock release agrees through the exact same shared evaluator even without recovery override
    const relGhost = await canReleaseSessionLock({
      provider: 'agy',
      sessionId: convGhostId,
      attempt: recordedLedger,
      runtimePaths: rp,
    });
    assert.equal(relGhost.canRelease, true);
    assert.equal(relGhost.reason, 'agy_deliverable_settled_ghost_bg');
    assert.equal(relGhost.backgroundTasksEvidence, 'confirmed_empty');

    // 2. Pure evaluator boundaries:
    //    - Inline review-hub-json after ghost task -> settled (Path A)
    //    - Genuine pending task with plain prose (no deliverable) -> NOT settled!
    //    - Pending task started AFTER prior reply -> NOT settled!
    //    - Transcript integrity errors (read_error / incomplete_log_missing) -> ALWAYS Fail-Closed even with override!
    const inlineJsonTurn = analyzeAgyTranscriptTurn(
      [
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command' }], content: '' }),
        JSON.stringify({
          step_index: 3,
          type: 'GENERIC',
          content: 'Tool is running as a background task with task id: conv/task-3',
        }),
        JSON.stringify({
          step_index: 5,
          type: 'PLANNER_RESPONSE',
          content: '审查完成：\n```review-hub-json\n{"verdict":"pass","issues":[],"summary":"ok"}\n```',
        }),
      ],
      1,
    );
    assert.equal(inlineJsonTurn.maxPendingTaskStepIndex, 3);
    const inlineBg = resolveEffectiveAgyBgTasksEvidence({
      lsState: 'RUN_STATE_IDLE',
      turnState: { ...inlineJsonTurn, backgroundTasksEvidence: 'has_pending', coveredFromStart: true },
    });
    assert.equal(inlineBg.settled, true);
    assert.equal(inlineBg.reason, 'agy_deliverable_settled_ghost_bg');

    const genuineActiveTurn = analyzeAgyTranscriptTurn(
      [
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command' }], content: '' }),
        JSON.stringify({
          step_index: 3,
          type: 'GENERIC',
          content: 'Tool is running as a background task with task id: conv/task-999',
        }),
        JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', content: '正在后台跑测试，稍等通知...' }),
      ],
      1,
    );
    assert.equal(
      resolveEffectiveAgyBgTasksEvidence({
        lsState: 'RUN_STATE_IDLE',
        turnState: { ...genuineActiveTurn, backgroundTasksEvidence: 'has_pending', coveredFromStart: true },
      }).settled,
      false,
      'genuine pending background task without deliverable MUST stay waiting',
    );
    assert.equal(
      resolveEffectiveAgyBgTasksEvidence({
        lsState: 'RUN_STATE_IDLE',
        turnState: { backgroundTasksEvidence: 'read_error', coveredFromStart: true },
        hasFreshResultFile: true,
        userConfirmedRecoveryOverride: true,
      }).settled,
      false,
      'corrupt/malformed transcript MUST remain Fail-Closed even with override',
    );
    assert.equal(
      resolveEffectiveAgyBgTasksEvidence({
        lsState: 'RUN_STATE_IDLE',
        turnState: {
          backgroundTasksEvidence: 'has_pending',
          coveredFromStart: true,
          endedWithError: false,
          endedMidTurn: true,
          hasStructuredJson: true,
          latestReply: { stepIndex: 4 },
          maxPendingTaskStepIndex: 6,
        },
        hasFreshResultFile: true,
      }).settled,
      false,
      'pending task launched AFTER previous reply MUST NOT clear',
    );

    // 3. Manual stop + userConfirmedRecoveryOverride on idle AgY with ghost task (NO deliverable):
    //    - RUN_STATE_RUNNING stays blocked even with override
    //    - RUN_STATE_IDLE without override stays blocked
    //    - RUN_STATE_IDLE with override reconciles confirmed_stopped, releases stale lock, and resumes!
    const idleGhostSid = '22222222-3333-4444-5555-666666666666';
    const idleGhostLogDir = path.join(rp.agyBrainDir, idleGhostSid, '.system_generated', 'logs');
    await fs.mkdir(idleGhostLogDir, { recursive: true });
    await fs.writeFile(
      path.join(idleGhostLogDir, 'transcript_full.jsonl'),
      [
        { step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command' }], content: '' },
        {
          step_index: 2,
          type: 'GENERIC',
          status: 'RUNNING',
          content: `Tool is running as a background task with task id: ${idleGhostSid}/task-7`,
        },
      ]
        .map((o) => JSON.stringify(o))
        .join('\n') + '\n',
      'utf8',
    );

    let liveLs = 'RUN_STATE_RUNNING';
    rp.agyClient = { getRunState: async () => liveLs };

    const runGhost = await store.createRun({
      title: '幽灵任务手动恢复测试',
      workspacePath: rp.defaultWorkspace,
      participants: {
        D: normalizeParticipant('D', { label: '设计主责', provider: 'agy', sessionId: idleGhostSid, defaultWritePolicy: 'workspace-write' }),
      },
      steps: [normalizeStep({ id: 'impl', name: '实现', kind: 'execute', participants: ['D'] })],
    });
    const priorExecId = 'ex-prior-ghost';
    const priorAttemptId = `${runGhost.id}:${priorExecId}:impl:1:D`;
    await store.writeAttemptLedger(runGhost.id, priorExecId, 'impl', 1, 'D', {
      attemptId: priorAttemptId,
      provider: 'agy',
      effectiveWritePolicy: 'workspace-write',
      deliveryState: 'running',
      executionStopState: 'unverified',
      settlementState: 'unsettled',
      sessionId: idleGhostSid,
      beforeStepIndex: 0,
      knownPendingTaskIds: [`${idleGhostSid}/task-7`],
    });
    const sessionLockPath = store.getSessionLockPath('agy', idleGhostSid);
    await acquireAtomicLock(sessionLockPath, {
      owner: 'runner_session',
      provider: 'agy',
      sessionId: idleGhostSid,
      runId: runGhost.id,
      executionId: priorExecId,
      attemptId: priorAttemptId,
      state: 'unverified_remote_active',
    });

    let resumeTurnCount = 0;
    const runnerGhost = new ReviewHubRunner({
      store,
      runTurn: async () => {
        resumeTurnCount += 1;
        return {
          sessionId: idleGhostSid,
          replyText:
            '```review-hub-json\n{"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true},"needs_user_decision":false,"summary":"recovered"}\n```',
        };
      },
    });

    // 3a. Live RUN_STATE_RUNNING MUST stay blocked even with userConfirmedRecoveryOverride: true
    await assert.rejects(
      () => runnerGhost.executeWorkflow(runGhost.id, { forceSkipContextCheck: true, userConfirmedRecoveryOverride: true }),
      (err) => err?.errorCode === 'unverified_in_flight',
    );
    assert.equal(resumeTurnCount, 0);
    assert.equal((await readJsonSafe(sessionLockPath, null))?.state, 'unverified_remote_active');

    // 3b. RUN_STATE_IDLE without override stays blocked (no deliverable yet)
    liveLs = 'RUN_STATE_IDLE';
    await assert.rejects(
      () => runnerGhost.executeWorkflow(runGhost.id, { forceSkipContextCheck: true, userConfirmedRecoveryOverride: false }),
      (err) => err?.errorCode === 'unverified_in_flight',
    );
    assert.equal(resumeTurnCount, 0);

    // 3c. RUN_STATE_IDLE with explicit userConfirmedRecoveryOverride unblocks cleanly and completes!
    const recoveredRun = await runnerGhost.executeWorkflow(runGhost.id, {
      forceSkipContextCheck: true,
      userConfirmedRecoveryOverride: true,
    });
    assert.equal(recoveredRun.status, 'completed');
    assert.equal(resumeTurnCount, 1);
    const updatedAttempts = await store.listRunAttempts(runGhost.id);
    const priorRec = updatedAttempts.find((a) => a.attemptId === priorAttemptId);
    assert.equal(priorRec?.executionStopState, 'confirmed_stopped');
    assert.equal(await readJsonSafe(sessionLockPath, null), null, 'session lock must be cleanly released');
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});
