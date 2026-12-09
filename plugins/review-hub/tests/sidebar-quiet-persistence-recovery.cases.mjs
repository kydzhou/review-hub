import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ReviewHubRunner, acquireAtomicLock, canReleaseSessionLock } from '../scripts/engine.mjs';
import { cleanupAgyConversationsSafely, executeCleanup, listPendingCleanupTasks, scanCleanupCandidates } from '../scripts/cleanup.mjs';
import { reapMarkedDescendants, runEndpointTurn } from '../scripts/providers.mjs';
import { installExecFixture } from './fixtures/exec-cli.mjs';
import { isolated, installAgyFixture, slot, workReply } from './fixtures/sidebar-quiet.mjs';

async function createOrigin(store, rp, sid) {
  return store.createRun({
    title: 'Former separated AgY implementation', workspacePath: rp.defaultWorkspace,
    participants: { designer: slot('designer'), builder: slot('builder', 'agy', sid) },
    steps: [{ id: 'work', kind: 'execute', participants: ['builder'], writePolicy: 'read-only' }],
    spawnedSessions: [{
      provider: 'agy', sessionId: sid, role: 'builder', creationOrigin: 'hub_spawned',
      readonlyProfile: true, autoArchived: true,
    }],
  });
}

async function createPrimary(store, rp, sid = null) {
  return store.createRun({
    title: 'New visible AgY primary', workspacePath: rp.defaultWorkspace,
    participants: { designer: slot('designer', 'agy', sid) },
    steps: [{ id: 'work', kind: 'execute', participants: ['designer'] }],
  });
}

function bindPrimary(run, sid) {
  Object.assign(run.participants.designer, { sessionId: sid, mode: 'existing', creationOrigin: 'user_existing' });
}

async function createLegacyPrimary(store, rp, sid) {
  const primary = await createPrimary(store, rp);
  bindPrimary(primary, sid);
  primary.status = 'completed';
  // saveRun is the fixture-only persistence path: emulate a binding saved before propagation existed.
  return store.saveRun(primary);
}

const target = (run) => ({ runId: run.id, expectedVersion: run.version });
const isPreserved = (run, sid) => run.spawnedSessions.find((s) => s.sessionId === sid)?.preserveVisiblePrimary === true;

for (const legacy of [false, true]) {
  test(`Visible primary survives phased cleanup and old-run resume (${legacy ? 'legacy disk binding' : 'createRun binding'})`, async (t) => {
    const { rp, store } = await isolated(t);
    const { sid, calls } = await installAgyFixture(rp, { replyText: workReply });
    const origin = await createOrigin(store, rp, sid);
    assert.equal(isPreserved(origin, sid), false);
    const primary = legacy
      ? await createLegacyPrimary(store, rp, sid)
      : await createPrimary(store, rp, sid);
    const primaryDone = legacy ? primary : await store.mutateRun(primary.id, (cur) => { cur.status = 'completed'; });
    const beforeCleanup = await store.getRun(origin.id);
    assert.equal(isPreserved(beforeCleanup, sid), !legacy);
    assert.equal(beforeCleanup.version, origin.version + (legacy ? 0 : 1));

    const primaryCleanup = await executeCleanup({
      store, runTargets: [target(primaryDone)], conversationAction: 'none', agyConversations: [],
      dispatchConversationCleanup: async () => assert.fail('保留全部对话 must never dispatch conversation deletion'),
    });
    assert.equal(primaryCleanup.deletedRuns, 1);
    assert.equal(await store.getRun(primary.id), null);
    const persistedOrigin = await store.getRun(origin.id);
    assert.equal(isPreserved(persistedOrigin, sid), true);
    assert.equal(persistedOrigin.version, origin.version + 1, 'the monotonic protection is written exactly once');

    const runner = new ReviewHubRunner({
      store, getContext: async () => ({ available: false }),
      runTurn: (args) => {
        assert.equal(args.endpoint.sessionId, sid);
        assert.equal(args.creationOrigin, 'hub_spawned');
        assert.equal(args.autoHideInSidebar, false);
        return runEndpointTurn({ ...args, endpoint: { ...args.endpoint, pollIntervalMs: 5 } });
      },
    });
    const oldDone = await runner.executeWorkflow(origin.id);
    assert.equal(oldDone.status, 'completed');
    assert.equal(isPreserved(oldDone, sid), true);
    assert.ok(calls.includes('send-message'));
    assert.equal(calls.includes('archive'), false);
    const preview = await scanCleanupCandidates({ store, agyConversations: [] });
    assert.deepEqual(preview.runs.find((r) => r.id === origin.id).spawnedSessions, []);
    const oldCleanup = await executeCleanup({
      store, runTargets: [target(oldDone)], conversationAction: 'delete', agyConversations: [],
      dispatchConversationCleanup: async () => assert.fail('previously promoted primary must survive deletion'),
    });
    assert.equal(oldCleanup.deletedRuns, 1);
    assert.equal(await store.getRun(origin.id), null);
  });
}

test('Binding an existing primary in mutateRun propagates after unlocking and unrelated updates do not scan the store', async (t) => {
  const { rp, store } = await isolated(t);
  const { sid } = await installAgyFixture(rp);
  const origin = await createOrigin(store, rp, sid);
  const primary = await createPrimary(store, rp);
  const originalList = store.listRunsWithDiagnostics.bind(store);
  const listSpy = t.mock.method(store, 'listRunsWithDiagnostics', async () => {
    await assert.rejects(() => fs.access(store.getMutateLockPath(primary.id)), { code: 'ENOENT' });
    return originalList();
  });
  await store.mutateRun(primary.id, (cur) => { cur.logs.push({ text: 'ordinary log' }); });
  assert.equal(listSpy.mock.callCount(), 0);
  await store.mutateRun(primary.id, (cur) => { bindPrimary(cur, sid); });
  assert.equal(listSpy.mock.callCount(), 1, 'one propagation scan, no recursion on the origin write');
  const protectedOrigin = await store.getRun(origin.id);
  assert.equal(isPreserved(protectedOrigin, sid), true);
  assert.equal(protectedOrigin.version, origin.version + 1);
  await store.mutateRun(primary.id, (cur) => { cur.logs.push({ text: 'another log' }); });
  assert.equal(listSpy.mock.callCount(), 1);
  await store.mutateRun(primary.id, (cur) => { bindPrimary(cur, 'another-visible-primary'); });
  assert.equal(isPreserved(await store.getRun(origin.id), sid), true, 'rebinding the primary must never remove the original flag');
});

test('Same-run primary promotion and rebinding permanently protect its spawned AgY session', async (t) => {
  const { rp, store } = await isolated(t);
  const { sid, calls } = await installAgyFixture(rp, { replyText: workReply });
  const replacementSid = 'same-run-original-primary';
  const origin = await store.createRun({
    title: 'Same-run primary promotion', workspacePath: rp.defaultWorkspace,
    participants: { designer: slot('designer', 'agy', replacementSid), builder: slot('builder', 'agy', sid) },
    steps: [{ id: 'work', kind: 'execute', participants: ['builder'], writePolicy: 'read-only' }],
    spawnedSessions: [sid, replacementSid].map((sessionId) => ({
      provider: 'agy', sessionId, role: 'builder', creationOrigin: 'hub_spawned',
      readonlyProfile: true, autoArchived: true,
    })),
  });
  assert.equal(isPreserved(await store.getRun(origin.id), replacementSid), true, 'createRun must persist protection to its own bound primary');
  assert.equal(isPreserved(origin, sid), false);

  await store.mutateRun(origin.id, (cur) => { bindPrimary(cur, sid); });
  assert.equal(isPreserved(await store.getRun(origin.id), sid), true, 'promotion must persist the local protection with the binding');
  await store.mutateRun(origin.id, (cur) => { bindPrimary(cur, replacementSid); });
  const rebound = await store.getRun(origin.id);
  assert.equal(rebound.participants.designer.sessionId, replacementSid);
  assert.equal(isPreserved(rebound, sid), true);

  const runner = new ReviewHubRunner({
    store, getContext: async () => ({ available: false }),
    runTurn: (args) => {
      assert.equal(args.endpoint.sessionId, sid);
      assert.equal(args.creationOrigin, 'hub_spawned');
      assert.equal(args.autoHideInSidebar, false);
      return runEndpointTurn({ ...args, endpoint: { ...args.endpoint, pollIntervalMs: 5 } });
    },
  });
  const done = await runner.executeWorkflow(origin.id);
  assert.equal(done.status, 'completed');
  assert.equal(isPreserved(done, sid), true);
  assert.ok(calls.includes('send-message'));
  assert.equal(calls.includes('archive'), false);
  const preview = await scanCleanupCandidates({ store, agyConversations: [] });
  const item = preview.runs.find((r) => r.id === origin.id);
  assert.deepEqual(item.spawnedSessions, []);
  const report = await executeCleanup({
    store, runTargets: [target(item)], conversationAction: 'delete', agyConversations: [],
    dispatchConversationCleanup: async () => assert.fail('the previously promoted same-run primary must survive deletion'),
  });
  assert.equal(report.deletedRuns, 1);
  assert.equal(report.deletedConversations, 0);
  assert.equal(await store.getRun(origin.id), null);
});

test('Rebinding a pre-upgrade cross-run primary persists the departed session to its source run', async (t) => {
  const { rp, store } = await isolated(t);
  const { sid } = await installAgyFixture(rp);
  const origin = await createOrigin(store, rp, sid);
  const originDone = await store.mutateRun(origin.id, (cur) => { cur.status = 'completed'; });
  const legacyPrimary = await createLegacyPrimary(store, rp, sid);
  assert.equal(isPreserved(await store.getRun(origin.id), sid), false);

  const replacementSid = 'cross-run-replacement-primary';
  const rebound = await store.mutateRun(legacyPrimary.id, (cur) => { bindPrimary(cur, replacementSid); });
  assert.equal(rebound.participants.designer.sessionId, replacementSid);
  const protectedOrigin = await store.getRun(origin.id);
  assert.equal(isPreserved(protectedOrigin, sid), true);
  assert.equal(protectedOrigin.version, originDone.version + 1);

  const preview = await scanCleanupCandidates({ store, agyConversations: [] });
  const item = preview.runs.find((r) => r.id === origin.id);
  assert.deepEqual(item.spawnedSessions, []);
  const report = await executeCleanup({
    store, runTargets: [target(item)], conversationAction: 'delete', agyConversations: [],
    dispatchConversationCleanup: async () => assert.fail('the departed legacy primary must survive source-run cleanup'),
  });
  assert.equal(report.deletedRuns, 1);
  assert.equal(report.deletedConversations, 0);
  assert.deepEqual(report.warnings, []);
  assert.equal(await store.getRun(origin.id), null);
  assert.equal((await store.getRun(legacyPrimary.id)).participants.designer.sessionId, replacementSid);
});

test('Same-batch legacy cleanup skips primary propagation to runs scheduled for deletion without version conflicts', async (t) => {
  const { rp, store } = await isolated(t);
  const { sid } = await installAgyFixture(rp);
  const origin = await createOrigin(store, rp, sid);
  const originDone = await store.mutateRun(origin.id, (cur) => { cur.status = 'completed'; });
  const primaryDone = await createLegacyPrimary(store, rp, sid);
  assert.equal(isPreserved(await store.getRun(origin.id), sid), false);
  assert.equal((await store.listRunsWithDiagnostics()).runs[0].id, primaryDone.id, 'delete the newer primary before its origin');
  const report = await executeCleanup({
    store, runTargets: [target(primaryDone), target(originDone)], conversationAction: 'delete', agyConversations: [],
    dispatchConversationCleanup: async () => assert.fail('same-batch legacy primary must survive conversation cleanup'),
  });
  assert.equal(report.deletedRuns, 2);
  assert.equal(await store.getRun(origin.id), null);
  assert.equal(await store.getRun(primaryDone.id), null);
});

for (const propagationFails of [false, true]) {
  test(`Partial same-batch legacy cleanup ${propagationFails ? 'warns on persistence failure and finishes its journal' : 'persists protection to the version-conflicted origin'}`, async (t) => {
    const { rp, store } = await isolated(t);
    const { sid } = await installAgyFixture(rp);
    const origin = await createOrigin(store, rp, sid);
    await store.mutateRun(origin.id, (cur) => { cur.status = 'completed'; });
    const primary = await createLegacyPrimary(store, rp, sid);
    const disposableSid = 'partial-cleanup-disposable';
    if (propagationFails) {
      // An eligible session makes the destructive batch create a real in-progress journal.
      await store.mutateRun(primary.id, (cur) => {
        cur.spawnedSessions.push({ provider: 'agy', sessionId: disposableSid, role: 'reviewer1', creationOrigin: 'hub_spawned' });
      });
    }
    assert.equal(isPreserved(await store.getRun(origin.id), sid), false);

    const preview = await scanCleanupCandidates({ store, agyConversations: [] });
    const selected = preview.runs.filter((r) => r.defaultSelected);
    assert.equal(selected.length, 2);
    const originPreview = selected.find((r) => r.id === origin.id);
    assert.deepEqual(originPreview.spawnedSessions, []);
    const editedOrigin = await store.mutateRun(origin.id, (cur) => { cur.title = 'Edited after cleanup preview'; });
    assert.equal(editedOrigin.version, originPreview.version + 1);

    let journalAtFailure = null;
    const writeFailure = 'fixture origin protection write EBUSY';
    if (propagationFails) {
      const mutateRun = store.mutateRun.bind(store);
      t.mock.method(store, 'mutateRun', async (runId, mutator, options) => {
        if (runId === origin.id && options?.propagatePrimaryProtection === false) {
          [journalAtFailure] = await listPendingCleanupTasks(rp);
          throw Object.assign(new Error(writeFailure), { code: 'EBUSY' });
        }
        return mutateRun(runId, mutator, options);
      });
    }

    const deletedConversations = [];
    const dispatch = async ({ agyIds }) => {
      deletedConversations.push(...agyIds);
      return { ok: true, deletedIds: agyIds, deletedCount: agyIds.length };
    };
    const report = await executeCleanup({
      store, runTargets: selected.map(target), conversationAction: propagationFails ? 'delete' : 'none',
      agyConversations: [], dispatchConversationCleanup: dispatch,
    });
    assert.deepEqual(report.deletedRunIds, [primary.id]);
    assert.ok(report.warnings.some((warning) => warning.includes('工单版本已更新') && warning.includes(`期望 v${originPreview.version}`)));
    assert.equal(await store.getRun(primary.id), null);
    const survivingOrigin = await store.getRun(origin.id);
    assert.ok(survivingOrigin, 'the edited origin must survive its stale preview version');

    if (propagationFails) {
      assert.equal(survivingOrigin.version, editedOrigin.version);
      assert.equal(isPreserved(survivingOrigin, sid), false, 'the injected persistence failure must really occur');
      assert.ok(report.warnings.some((warning) => warning.includes('补固化失败') && warning.includes(writeFailure)));
      assert.equal(journalAtFailure?.status, 'in_progress');
      assert.deepEqual(journalAtFailure.items.map((item) => item.sessionId), [disposableSid]);
      assert.deepEqual(deletedConversations, [disposableSid]);
      assert.equal(report.deletedConversations, 1);
      assert.equal(report.createdCleanupTaskId, null);
      assert.deepEqual(await listPendingCleanupTasks(rp), []);
      assert.deepEqual(await fs.readdir(rp.cleanupTasksDir), []);
      await assert.rejects(() => fs.access(path.join(rp.locksDir, `cleanup-task-${journalAtFailure.taskId}.lock`)), { code: 'ENOENT' });
    } else {
      assert.equal(survivingOrigin.version, editedOrigin.version + 1);
      assert.equal(isPreserved(survivingOrigin, sid), true);
      const nextPreview = await scanCleanupCandidates({ store, agyConversations: [] });
      const nextOrigin = nextPreview.runs.find((r) => r.id === origin.id);
      assert.deepEqual(nextOrigin.spawnedSessions, []);
      const nextCleanup = await executeCleanup({
        store, runTargets: [target(nextOrigin)], conversationAction: 'delete', agyConversations: [],
        dispatchConversationCleanup: dispatch,
      });
      assert.equal(nextCleanup.deletedRuns, 1);
      assert.equal(await store.getRun(origin.id), null);
      assert.deepEqual(deletedConversations, []);
    }
  });
}

for (const exited of [true, false]) {
  test(`macOS ps enumerator ${exited ? 'exited: runner resumes the same exec session' : 'still alive: runner keeps the session locked'}`, async (t) => {
    const { rp, store } = await isolated(t);
    const fixture = await installExecFixture(t, rp, { replies: [workReply] });
    const created = await runEndpointTurn({
      endpoint: slot('implementer', 'codex'), writePolicy: 'workspace-write', workspacePath: rp.defaultWorkspace,
      runtimePaths: rp, promptText: 'seed fixture conversation', promptFilePath: path.join(rp.tmpBaseDir, 'seed-prompt.md'),
    });
    const sid = created.sessionId;
    const run = await store.createRun({
      title: 'macOS exec recovery', workspacePath: rp.defaultWorkspace,
      participants: { implementer: slot('implementer', 'codex', sid) },
      steps: [{ id: 'work', kind: 'execute', participants: ['implementer'], writePolicy: 'workspace-write' }],
      spawnedSessions: [{ provider: 'codex', sessionId: sid, role: 'implementer', creationOrigin: 'hub_spawned', codexChannel: 'exec' }],
    });
    const sessionLockPath = store.getSessionLockPath('codex', sid);
    await fixture.configure({ exitCode: 1, failureEvent: { type: 'turn.failed', error: { message: 'fixture limit' } }, lockPath: sessionLockPath });

    const psPid = process.pid + 100000;
    const observations = [];
    let liveness = exited ? 'ESRCH' : 'alive';
    const reapOnMac = async (attemptId) => {
      const commands = [];
      const probes = [];
      const result = await reapMarkedDescendants(attemptId, {
        platform: 'darwin',
        // Simulate the macOS weak containment scan after the fixture CLI root actually exited.
        childProcessFingerprint: { containmentMode: 'uid_env_scan', jobOrCgroupContained: false },
        execFileFn: async (exe, args) => {
          commands.push([exe, ...args]);
          if (args[0] === '-u') return { stdout: ` ${process.pid}\n ${psPid}\n` };
          if (args[0] === 'eww' && args[2] === String(psPid)) throw new Error('fixture ps environment read failed');
          throw new Error('unexpected ps command');
        },
        isPidAliveFn: (pid) => {
          probes.push(pid);
          if (liveness !== 'alive') throw Object.assign(new Error(liveness), { code: liveness });
        },
      });
      observations.push({ result, commands, probes });
      return result;
    };
    const runner = new ReviewHubRunner({
      store, getContext: async () => ({ available: false }), runTurn: runEndpointTurn,
      reapMarkedDescendantsFn: reapOnMac,
    });
    const failedRun = await runner.executeWorkflow(run.id);
    assert.equal(failedRun.status, 'error');
    const [failed] = await store.listRunAttempts(run.id);
    assert.equal(failed.sessionId, sid);
    assert.equal(failed.deliveryState, 'running');
    assert.equal(failed.turnTerminalStatus, 'failed');
    assert.equal(failed.processStopped, true);
    assert.equal(failed.rootStopped, true);
    assert.equal(failed.executionStopState, exited ? 'confirmed_stopped' : 'unverified');
    assert.ok(observations.length > 0);
    for (const { result, commands, probes } of observations) {
      assert.deepEqual(commands, [
        ['ps', '-u', typeof process.getuid === 'function' ? String(process.getuid()) : '', '-o', 'pid='],
        ['ps', 'eww', '-p', String(psPid)],
      ]);
      assert.deepEqual(probes, [psPid]);
      assert.equal(result.status, exited ? 'weak_reaped_only' : 'unverified');
      assert.equal(result.unreadableCount, exited ? 0 : 1);
    }

    await fixture.configure({ exitCode: 0, failureEvent: null });
    if (exited) {
      await assert.rejects(() => fs.access(sessionLockPath), { code: 'ENOENT' });
      const resumed = await runner.executeWorkflow(run.id, { userConfirmedRecoveryOverride: true });
      assert.equal(resumed.status, 'completed');
      assert.equal(resumed.participants.implementer.sessionId, sid);
      const invocations = await fixture.invocations();
      assert.deepEqual(invocations.map((i) => i.sid), [sid, sid, sid]);
      assert.deepEqual(invocations.slice(1).map((i) => [i.args[0], i.args.at(-2), i.lockHeld]), [
        ['resume', sid, true], ['resume', sid, true],
      ]);
      await assert.rejects(() => fs.access(sessionLockPath), { code: 'ENOENT' });
    } else {
      const lock = JSON.parse(await fs.readFile(sessionLockPath, 'utf8'));
      assert.equal(lock.state, 'unverified_remote_active');
      await assert.rejects(() => runner.executeWorkflow(run.id, { userConfirmedRecoveryOverride: true }), {
        errorCode: 'unverified_in_flight',
      });
      assert.equal((await fixture.invocations()).length, 2);
      assert.equal((await store.listRunAttempts(run.id))[0].executionStopState, 'unverified');
      assert.equal(JSON.parse(await fs.readFile(sessionLockPath, 'utf8')).lockToken, lock.lockToken);
      liveness = 'EPERM';
      const denied = await canReleaseSessionLock({
        provider: 'codex', sessionId: sid, attempt: failed, runtimePaths: rp,
        reapMarkedDescendantsFn: reapOnMac,
      });
      assert.equal(denied.canRelease, false);
      assert.equal(observations.at(-1).result.unreadableCount, 1);
    }
  });
}

test('A completed exec keeps its official attempt terminal evidence when writing the reply fails with EBUSY', async (t) => {
  const { root, rp, store } = await isolated(t);
  await installExecFixture(t, rp, { replies: [workReply], emitTurnId: true });
  const run = await store.createRun({
    title: 'Completed exec with busy reply file', workspacePath: rp.defaultWorkspace,
    participants: { implementer: slot('implementer', 'codex') },
    steps: [{ id: 'work', kind: 'execute', participants: ['implementer'], writePolicy: 'workspace-write' }],
  });
  const replyFilePath = path.join(root, 'busy-reply.md');
  const originalWrite = fs.writeFile.bind(fs);
  const busy = Object.assign(new Error('fixture reply file busy'), { code: 'EBUSY' });
  let attemptedReplyWrite = false;
  t.mock.method(fs, 'writeFile', async (file, ...args) => {
    if (file === replyFilePath) {
      const [attempt] = await store.listRunAttempts(run.id);
      assert.equal(attempt.deliveryState, 'terminal');
      assert.equal(attempt.turnTerminalStatus, 'completed');
      assert.equal(attempt.workCompletedEvidence, true);
      attemptedReplyWrite = true;
      throw busy;
    }
    return originalWrite(file, ...args);
  });
  await assert.rejects(() => runEndpointTurn({
    endpoint: run.participants.implementer, writePolicy: 'workspace-write', workspacePath: rp.defaultWorkspace,
    runtimePaths: rp, promptText: 'complete and write reply', promptFilePath: path.join(rp.tmpBaseDir, 'prompt.md'), replyFilePath,
    attemptId: `${run.id}:fixture-execution:work:1:implementer`,
    onAttemptState: (patch) => store.writeAttemptLedger(run.id, 'fixture-execution', 'work', 1, 'implementer', patch),
  }), (err) => err === busy);
  assert.equal(attemptedReplyWrite, true);
  const [attempt] = await store.listRunAttempts(run.id);
  assert.equal(attempt.deliveryState, 'terminal');
  assert.equal(attempt.turnTerminalStatus, 'completed');
  assert.equal(attempt.workCompletedEvidence, true);
  assert.equal(attempt.turnTerminalProven, true);
  assert.equal(attempt.processStopped, true);
  assert.equal(attempt.exitCode, 0);
});

test('cleanupAgyConversationsSafely reclaims orphaned unverified_remote_active lock when AgY is idle+empty and stays fail-closed while running', async (t) => {
  const { rp, store } = await isolated(t);
  const { sid, calls } = await installAgyFixture(rp);
  const lockPath = store.getSessionLockPath('agy', sid);
  await acquireAtomicLock(lockPath, {
    owner: 'runner_session',
    provider: 'agy',
    sessionId: sid,
    runId: 'rh-deleted-origin',
    attemptId: 'rh-deleted-origin:ex-1:step_design_review:1:reviewer1',
    state: 'unverified_remote_active',
  });

  // 1) Missing transcript (background tasks unreadable) -> MUST stay Fail-Closed even if LS is IDLE!
  rp.agyClient.getRunState = async () => 'RUN_STATE_IDLE';
  const unreadable = await cleanupAgyConversationsSafely({
    store, action: 'archive', agyIds: [sid], runtimePaths: rp,
  });
  assert.equal(unreadable.archivedCount, 0);
  assert.deepEqual(unreadable.failedIds, [sid]);
  assert.ok(unreadable.warnings.some((w) => w.includes('未证实停机锁')));
  await fs.access(lockPath);

  // Seed completed AgY transcript (0 pending background tasks)
  const logPath = path.join(rp.agyBrainDir, sid, '.system_generated', 'logs', 'transcript.jsonl');
  await fs.writeFile(logPath, [
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'review prompt' }),
    JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: 'done' }),
  ].join('\n') + '\n', 'utf8');

  // 2) Still running on LS -> MUST stay Fail-Closed and preserve the lock!
  rp.agyClient.getRunState = async () => 'RUN_STATE_RUNNING';
  const blocked = await cleanupAgyConversationsSafely({
    store, action: 'archive', agyIds: [sid], runtimePaths: rp,
  });
  assert.equal(blocked.archivedCount, 0);
  assert.deepEqual(blocked.failedIds, [sid]);
  assert.ok(blocked.warnings.some((w) => w.includes('未证实停机锁')));
  assert.equal(calls.includes('archive'), false);
  await fs.access(lockPath);

  // 3) Confirmed RUN_STATE_IDLE + empty background tasks -> reclaims stale lock, archives, and cleans lock file!
  rp.agyClient.getRunState = async () => 'RUN_STATE_IDLE';
  const cleaned = await cleanupAgyConversationsSafely({
    store, action: 'archive', agyIds: [sid], runtimePaths: rp,
  });
  assert.equal(cleaned.archivedCount, 1);
  assert.deepEqual(cleaned.archivedIds, [sid]);
  assert.deepEqual(cleaned.failedIds, []);
  assert.ok(calls.includes('archive'));
  await assert.rejects(() => fs.access(lockPath), { code: 'ENOENT' });
});
