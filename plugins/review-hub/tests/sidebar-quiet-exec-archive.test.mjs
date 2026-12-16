import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { listCodexSessions, writeJsonAtomic } from '../scripts/paths.mjs';
import {
  classifyParticipantRole,
  isSeparatedImplementerSlot,
  isProtectedVisiblePrimaryAgySession,
  isProtectedVisiblePrimaryAgySessionInRuns,
  collectProtectedVisiblePrimaryAgySessionIds,
  shouldAutoHideManagedSession,
  shouldPauseOnContextHigh,
  resolveDesignerEscalationTarget,
  ReviewHubRunner,
  recoverInterruptedRunsInStore,
  canReleaseSessionLock,
  sanitizePublicError,
} from '../scripts/engine.mjs';
import { buildPresetWorkflow } from '../scripts/presets.mjs';
import {
  CodexAppServerClient,
  clearCodexCliCapabilityCache,
  buildCodexExecArgs,
  resolveCodexTurnOptions,
  probeCodexCliCapabilities,
  preflightCodexExecTurn,
  formatSafeCodexItemActivity,
  probeCodexTurnTerminalState,
  verifyHiddenExecCodexThreadForCleanup,
  canReexecuteAttempt,
  runEndpointTurn,
} from '../scripts/providers.mjs';
import {
  collectRunAutoCreatedSessions,
  scanCleanupCandidates,
  executeCleanup,
  retryCleanupTask,
  listPendingCleanupTasks,
} from '../scripts/cleanup.mjs';
import { sha256Hex } from '../scripts/engine/locks.mjs';
import { installExecFixture } from './fixtures/exec-cli.mjs';
import { isolated, installAgyFixture, reviewReply, workReply, slot, reviewStep } from './fixtures/sidebar-quiet.mjs';
import './sidebar-quiet-persistence-recovery.cases.mjs';

test('Sidebar policy uses workflow roles, protects shared/rotated primary IDs including old D records, and skips background context pauses', () => {
  const run = { ...buildPresetWorkflow('design_led_full'), spawnedSessions: [], pauseOnContextHigh: true };
  for (const ep of Object.values(run.participants)) {
    ep.provider = 'agy';
    ep.sessionId = null;
  }
  run.participants.builder = slot('builder');
  run.steps.push({ kind: 'execute', participants: ['builder'] });
  run.participants.designer.defaultWritePolicy = 'read-only'; // v1 primary D
  const hide = (r, pid, extra = {}) => shouldAutoHideManagedSession({
    run: r, pid, creationOrigin: 'hub_spawned', ...extra,
  });
  for (const [pid, expected] of Object.entries({
    designer: 'primary_owner', implementer: 'separated_implementer', builder: 'separated_implementer',
    reviewer1: 'reviewer', reviewer2: 'reviewer',
  })) {
    assert.equal(classifyParticipantRole(run, pid), expected);
    assert.equal(shouldPauseOnContextHigh(run, pid), pid === 'designer');
    assert.equal(hide(run, pid), pid !== 'designer');
    assert.equal(isSeparatedImplementerSlot(run, pid), expected === 'separated_implementer');
    assert.equal(hide(run, pid, { creationOrigin: 'user_existing' }), false);
  }
  assert.equal(resolveDesignerEscalationTarget(run, 'builder').pid, 'designer');
  assert.equal(shouldPauseOnContextHigh(run, 'designer', null, { ephemeralSession: true }), false);
  assert.equal(hide(run, 'designer', { ephemeralSession: true }), true);
  run.pauseOnContextHigh = false;
  assert.equal(shouldPauseOnContextHigh(run, 'designer'), false);

  run.participants.designer.sessionId = 'shared-primary';
  run.participants.implementer.sessionId = 'shared-primary';
  run.spawnedSessions = [
    { provider: 'agy', sessionId: 'shared-primary', role: 'designer' },
    { provider: 'agy', sessionId: 'old-owner', role: 'owner' },
    { provider: 'agy', sessionId: 'ephemeral-d', role: 'designer', ephemeral: true },
    { provider: 'agy', sessionId: 'review-archived', role: 'reviewer1', autoArchived: true },
    { provider: 'agy', sessionId: 'foreign', role: 'reviewer2', creationOrigin: 'user_existing' },
  ];
  assert.equal(hide(run, 'implementer'), false);
  assert.equal(isProtectedVisiblePrimaryAgySession(run, 'shared-primary'), true);
  run.participants.designer.sessionId = 'new-d';
  assert.equal(hide(run, 'implementer'), false, 'old non-ephemeral D record must survive rebind');
  assert.deepEqual(collectRunAutoCreatedSessions(run).map((entry) => entry.sessionId), ['ephemeral-d', 'review-archived']);
  assert.equal(collectRunAutoCreatedSessions(run)[1].alreadyArchived, true);
  assert.equal(hide(run, 'implementer', { ephemeralSession: true }), true);

  const single = { ...buildPresetWorkflow('fast_code_review'), spawnedSessions: [], pauseOnContextHigh: true };
  for (const provider of ['agy', 'codex']) {
    single.participants.implementer.provider = provider;
    assert.equal(classifyParticipantRole(single, 'implementer'), 'primary_owner');
    assert.equal(shouldPauseOnContextHigh(single, 'implementer'), provider === 'agy');
    assert.equal(hide(single, 'implementer'), false);
  }
  single.participants.implementer = slot('implementer', 'agy', 'former-primary');
  single.spawnedSessions = [{ provider: 'agy', sessionId: 'former-primary', role: 'implementer', preserveVisiblePrimary: true }];
  single.participants.designer = slot('designer', 'agy', 'new-primary');
  assert.equal(classifyParticipantRole(single, 'implementer'), 'separated_implementer');
  assert.equal(hide(single, 'implementer'), false);
  assert.deepEqual(collectRunAutoCreatedSessions(single), []);
  const custom = { participants: { builder: slot('builder', 'codex') }, steps: [{ kind: 'execute', participants: ['builder'] }] };
  assert.equal(classifyParticipantRole(custom, 'builder'), 'primary_owner');
  custom.participants.helper = slot('helper');
  assert.equal(classifyParticipantRole(custom, 'builder'), 'primary_owner');
  assert.equal(classifyParticipantRole(custom, 'helper'), 'separated_implementer');
  custom.participants.owner = slot('owner');
  assert.equal(resolveDesignerEscalationTarget(custom, 'builder').pid, 'owner');
});

test('Engine context guard bypasses separated A/builder and ephemeral D, while normal D still syncs at 72%', async (t) => {
  const { rp, store } = await isolated(t);
  for (const [pid, provider] of [['implementer', 'agy'], ['builder', 'agy'], ['builder', 'codex']]) {
    const run = await store.createRun({
      title: 'High context separated work', workspacePath: rp.defaultWorkspace, autoFlow: true,
      implementerAutoRotatePct: 0, pauseOnContextHigh: true, contextWarnPct: 70,
      participants: { designer: slot('designer'), [pid]: slot(pid, provider, 'existing-a') },
      steps: [{ id: 'work', kind: 'execute', participants: [pid], writePolicy: 'workspace-write' }],
    });
    if (provider === 'codex') {
      await store.mutateRun(run.id, (cur) => {
        cur.spawnedSessions = [{ provider, sessionId: 'existing-a', role: pid, codexChannel: 'exec', creationOrigin: 'hub_spawned' }];
      });
    }
    let count = 0;
    const runner = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: true, pct: 88, used: 88000, limit: 100000 }),
      runTurn: async ({ endpoint, resultFilePath, autoHideInSidebar }) => {
        count += 1;
        assert.equal(endpoint.sessionId, 'existing-a');
        assert.equal(autoHideInSidebar, false, 'user-existing AgY or native exec is not auto-archived');
        if (resultFilePath) await fs.writeFile(resultFilePath, JSON.stringify({
          anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true },
          needs_user_decision: false, summary: 'completed',
        }));
        return { sessionId: endpoint.sessionId, channel: provider === 'codex' ? 'exec' : undefined, replyText: workReply };
      },
    });
    assert.equal((await runner.executeWorkflow(run.id)).status, 'completed');
    assert.equal(count, 1);
  }

  const legacyD = await store.createRun({
    title: 'High context ephemeral D', workspacePath: rp.defaultWorkspace, pauseOnContextHigh: true,
    participants: { designer: { ...slot('designer', 'agy', 'old-d'), defaultWritePolicy: 'read-only' } },
    steps: [{ id: 'work', kind: 'execute', participants: ['designer'], writePolicy: 'read-only' }],
  });
  let capacityReads = 0;
  const ephemeralRunner = new ReviewHubRunner({
    store,
    getContext: async () => { capacityReads += 1; return { available: true, pct: 88 }; },
    runTurn: async ({ endpoint, autoHideInSidebar }) => {
      assert.equal(endpoint.sessionId, null);
      assert.equal(autoHideInSidebar, true);
      return { sessionId: 'ephemeral-d-new', replyText: workReply, autoArchived: true };
    },
  });
  const tempDone = await ephemeralRunner.executeWorkflow(legacyD.id, { useEphemeralReadonlySession: true });
  assert.equal(tempDone.status, 'completed');
  assert.equal(capacityReads, 0);
  assert.equal(tempDone.participants.designer.sessionId, 'old-d');
  assert.equal(tempDone.spawnedSessions[0].ephemeral, true);

  const normalD = await store.createRun({
    title: 'Visible D compact', workspacePath: rp.defaultWorkspace, pauseOnContextHigh: true, contextWarnPct: 70,
    participants: { designer: slot('designer', 'agy', 'visible-d') },
    steps: [{ id: 'work', kind: 'execute', participants: ['designer'], writePolicy: 'workspace-write' }],
  });
  let syncs = 0;
  const dRunner = new ReviewHubRunner({
    store,
    getContext: async () => ({ available: true, pct: 72, used: 72000, limit: 100000 }),
    runTurn: async ({ promptText, resultFilePath, endpoint, autoHideInSidebar }) => {
      assert.match(promptText, /压缩前记忆精简落盘/);
      assert.equal(autoHideInSidebar, false);
      syncs += 1;
      await fs.writeFile(resultFilePath, JSON.stringify({
        invariants: ['保留主责', '单一入口', '完整账本'], updated_docs: [], summary: '压缩前记忆已落盘',
      }));
      return { sessionId: endpoint.sessionId, replyText: '已落盘' };
    },
  });
  const paused = await dRunner.executeWorkflow(normalD.id);
  assert.equal(syncs, 1);
  assert.equal(paused.status, 'paused_context_high');
  assert.match(paused.pauseReason, /压缩前精简落盘/);
});

test('AgY archives only after turn completion and unarchives before resume; failed first archive is retried on next turn, with visible/user-owned safeguards', async (t) => {
  const { rp, store } = await isolated(t);
  const fixture = await installAgyFixture(rp, { archiveFailsFirst: true });
  const run = await store.createRun({
    title: 'Archive lifecycle', workspacePath: rp.defaultWorkspace,
    participants: { reviewer1: slot('reviewer1') },
    steps: [reviewStep('r1', 'next', ['reviewer1']), reviewStep('r2', 'complete', ['reviewer1'])],
  });
  const observed = [];
  const runner = new ReviewHubRunner({
    store, getContext: async () => ({ available: false }),
    runTurn: async (args) => {
      assert.equal(args.autoHideInSidebar, true);
      if (args.endpoint.sessionId) {
        const attached = (await store.getRun(run.id)).spawnedSessions.find((entry) => entry.sessionId === fixture.sid);
        assert.equal(attached.autoArchived, false);
      }
      const result = await runEndpointTurn({ ...args, endpoint: { ...args.endpoint, pollIntervalMs: 5 } });
      observed.push(result.autoArchived);
      return result;
    },
  });
  const done = await runner.executeWorkflow(run.id);
  assert.equal(done.status, 'completed');
  assert.deepEqual(observed, [false, true]);
  assert.equal(done.spawnedSessions[0].autoArchived, true);
  assert.deepEqual(
    fixture.calls.filter((call) => call !== 'poll'),
    ['new-conversation', 'archive', 'unarchive', 'send-message', 'archive'],
  );
  assert.ok(fixture.calls.indexOf('poll') < fixture.calls.indexOf('archive'), 'must never archive before turn finishes');
  assert.ok(fixture.calls.indexOf('unarchive') < fixture.calls.indexOf('send-message'), 'must unarchive before resuming');

  // A direct provider call with a stale true flag may never archive or unarchive a user-existing session.
  const archiveCount = fixture.calls.filter((call) => call === 'archive').length;
  const unarchiveCount = fixture.calls.filter((call) => call === 'unarchive').length;
  const guarded = await runEndpointTurn({
    endpoint: { ...slot('reviewer1', 'agy', fixture.sid), pollIntervalMs: 5 },
    runtimePaths: rp, writePolicy: 'read-only', autoHideInSidebar: true, creationOrigin: 'user_existing',
    promptText: 'fixture', promptFilePath: path.join(rp.tmpBaseDir, 'user-prompt.md'), attemptNonce: 'user-fixture',
  });
  assert.equal(guarded.autoArchived, false);
  assert.equal(fixture.calls.filter((call) => call === 'archive').length, archiveCount);
  assert.equal(fixture.calls.filter((call) => call === 'unarchive').length, unarchiveCount);

  // Shared managed D/reviewer IDs must survive automatic archive, unarchive, and cleanup.
  const shared = await store.createRun({
    title: 'Shared visible D', workspacePath: rp.defaultWorkspace,
    participants: { designer: slot('designer', 'agy', fixture.sid), reviewer1: slot('reviewer1', 'agy', fixture.sid) },
    steps: [reviewStep('shared-review', 'complete', ['reviewer1'])],
  });
  await store.mutateRun(shared.id, (cur) => {
    cur.spawnedSessions = [{ provider: 'agy', sessionId: fixture.sid, role: 'designer', readonlyProfile: true }];
  });
  const protectedRunner = new ReviewHubRunner({
    store, getContext: async () => ({ available: false }),
    runTurn: (args) => {
      assert.equal(args.autoHideInSidebar, false);
      return runEndpointTurn({ ...args, endpoint: { ...args.endpoint, pollIntervalMs: 5 } });
    },
  });
  const protectedDone = await protectedRunner.executeWorkflow(shared.id);
  assert.equal(protectedDone.status, 'completed');
  assert.deepEqual(collectRunAutoCreatedSessions(protectedDone), []);
  assert.equal(fixture.calls.filter((call) => call === 'archive').length, archiveCount);
  assert.equal(fixture.calls.filter((call) => call === 'unarchive').length, unarchiveCount);

  const primary = await store.createRun({
    title: 'New visible primary', workspacePath: rp.defaultWorkspace,
    participants: { lead: slot('lead'), helper: slot('helper') },
    steps: [{ id: 'work', kind: 'execute', participants: ['lead'], writePolicy: 'workspace-write' }],
  });
  assert.equal(classifyParticipantRole(primary, 'lead'), 'primary_owner');
  assert.equal(shouldPauseOnContextHigh(primary, 'lead'), true);
  const primaryRunner = new ReviewHubRunner({
    store,
    runTurn: async ({ autoHideInSidebar, resultFilePath }) => {
      assert.equal(autoHideInSidebar, false);
      await fs.writeFile(resultFilePath, JSON.stringify({
        anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true }, summary: 'done',
      }));
      return { sessionId: 'new-visible-primary', replyText: workReply };
    },
  });
  const primaryDone = await primaryRunner.executeWorkflow(primary.id);
  assert.equal(primaryDone.status, 'completed');
  assert.equal(primaryDone.spawnedSessions[0].preserveVisiblePrimary, true);

  const freshFixture = await installAgyFixture(rp);
  const patches = [];
  const progress = [];
  const freshResult = await runEndpointTurn({
    endpoint: { ...slot('reviewer1'), pollIntervalMs: 5 },
    runtimePaths: rp, writePolicy: 'read-only', autoHideInSidebar: true, creationOrigin: 'hub_spawned',
    promptText: 'fixture new', promptFilePath: path.join(rp.tmpBaseDir, 'new-prompt.md'),
    onAttemptState: async (patch) => patches.push(patch),
    onProgress: (event) => progress.push(event),
  });
  assert.equal(freshResult.autoArchived, true);
  assert.deepEqual(freshFixture.calls.filter((call) => call !== 'poll'), ['new-conversation', 'archive']);
  assert.ok(freshFixture.calls.indexOf('poll') < freshFixture.calls.indexOf('archive'));
  assert.ok(patches.some((patch) => patch.sessionId === freshFixture.sid && patch.autoArchived === true));
  assert.ok(progress.some((event) => event.sessionId === freshFixture.sid && event.autoArchived === true));
});

test('Antigravity 2.41+ strict archive contract: mid-turn never archives, post-turn archives, and Round 2 unarchives before send-message', async (t) => {
  const { rp, store } = await isolated(t);
  const fixture = await installAgyFixture(rp, { strictArchive241: true });
  const run = await store.createRun({
    title: 'Strict AgY 2.41 archive contract', workspacePath: rp.defaultWorkspace,
    participants: { reviewer1: slot('reviewer1') },
    steps: [reviewStep('r1', 'next', ['reviewer1']), reviewStep('r2', 'complete', ['reviewer1'])],
  });
  const runner = new ReviewHubRunner({
    store, getContext: async () => ({ available: false }),
    runTurn: (args) => runEndpointTurn({
      ...args,
      endpoint: { ...args.endpoint, pollIntervalMs: 5, launchStallConfirmMs: 60, silentCrashConfirmMs: 60, maxAutoRetries: 0 },
    }),
  });
  const done = await runner.executeWorkflow(run.id);
  assert.equal(done.status, 'completed');
  assert.equal(fixture.getArchived(), true);
  assert.deepEqual(
    fixture.calls.filter((call) => call !== 'poll'),
    ['new-conversation', 'archive', 'unarchive', 'send-message', 'archive'],
  );
  // Every archive call must happen strictly after at least one poll for that turn
  const firstArchive = fixture.calls.indexOf('archive');
  const sendIdx = fixture.calls.indexOf('send-message');
  const secondArchive = fixture.calls.lastIndexOf('archive');
  assert.ok(fixture.calls.slice(0, firstArchive).includes('poll'));
  assert.ok(fixture.calls.slice(sendIdx, secondArchive).includes('poll'));
});

test('Cross-run primary protection keeps a reused AgY session out of archive, preview, cleanup journal and deletion', async (t) => {
  const { rp, store } = await isolated(t);
  const { sid, calls } = await installAgyFixture(rp, { replyText: workReply });
  const old = await store.createRun({
    title: 'Previous separated implementation', workspacePath: rp.defaultWorkspace,
    participants: { designer: slot('designer'), builder: slot('builder', 'agy', sid) },
    steps: [{ id: 'work', kind: 'execute', participants: ['builder'], writePolicy: 'read-only' }],
  });
  await store.mutateRun(old.id, (cur) => {
    cur.spawnedSessions = [
      { provider: 'agy', sessionId: sid, role: 'builder', creationOrigin: 'hub_spawned', readonlyProfile: true },
      { provider: 'agy', sessionId: 'discardable-temp', role: 'designer', ephemeral: true },
    ];
  });
  const next = await store.createRun({
    title: 'New visible primary', workspacePath: rp.defaultWorkspace,
    participants: { designer: slot('designer') },
    steps: [{ id: 'work', kind: 'execute', participants: ['designer'] }],
  });
  // Model pre-upgrade disk records so this path exercises cross-run observation by the runner.
  Object.assign(next.participants.designer, { sessionId: sid, mode: 'existing', creationOrigin: 'user_existing' });
  next.status = 'completed';
  const nextDone = await store.saveRun(next);
  assert.notEqual((await store.getRun(old.id)).spawnedSessions[0].preserveVisiblePrimary, true);
  const runner = new ReviewHubRunner({
    store, getContext: async () => ({ available: false }),
    runTurn: (args) => {
      assert.equal(args.endpoint.sessionId, sid);
      assert.equal(args.creationOrigin, 'hub_spawned');
      assert.equal(args.autoHideInSidebar, false);
      return runEndpointTurn({ ...args, endpoint: { ...args.endpoint, pollIntervalMs: 5 } });
    },
  });
  const oldDone = await runner.executeWorkflow(old.id);
  assert.equal(oldDone.status, 'completed');
  assert.equal(oldDone.spawnedSessions.find((s) => s.sessionId === sid).preserveVisiblePrimary, true);
  assert.ok(calls.includes('send-message'));
  assert.equal(calls.includes('archive'), false);
  const allRuns = [oldDone, nextDone];
  assert.equal(isProtectedVisiblePrimaryAgySessionInRuns(allRuns, sid, { currentRun: { ...oldDone }, ephemeralSession: true }), true);
  assert.equal(isProtectedVisiblePrimaryAgySessionInRuns([nextDone], sid, { currentRun: { ...nextDone }, ephemeralSession: true }), false);
  assert.deepEqual([...collectProtectedVisiblePrimaryAgySessionIds(allRuns)], [sid]);
  const temporaryOrigin = { ...oldDone, spawnedSessions: oldDone.spawnedSessions.map((entry) =>
    entry.sessionId === sid ? { ...entry, ephemeral: true, preserveVisiblePrimary: false } : entry) };
  assert.deepEqual(collectRunAutoCreatedSessions(temporaryOrigin, new Map(), { allRuns: [temporaryOrigin, nextDone] })
    .map((entry) => entry.sessionId), ['discardable-temp']);

  const staleTaskId = 'cln-fixture-primary-retry';
  await writeJsonAtomic(path.join(rp.cleanupTasksDir, staleTaskId + '.json'), {
    taskId: staleTaskId, status: 'pending_retry', items: [{ provider: 'agy', sessionId: sid, action: 'delete' }],
  });
  const retry = await retryCleanupTask({
    taskId: staleTaskId, store,
    dispatchConversationCleanup: async () => assert.fail('visible primary must not be retried'),
  });
  assert.equal(retry.remaining, 0);
  const preview = await scanCleanupCandidates({ store, agyConversations: [] });
  assert.deepEqual(preview.runs.find((run) => run.id === old.id).spawnedSessions.map((entry) => entry.sessionId), ['discardable-temp']);
  assert.deepEqual(preview.runs.find((run) => run.id === next.id).spawnedSessions, []);
  let prewrittenJournal = false;
  const deleteRun = store.deleteRunSafely.bind(store);
  t.mock.method(store, 'deleteRunSafely', async (...args) => {
    if (!prewrittenJournal) {
      const [journal] = await listPendingCleanupTasks(rp);
      assert.equal(journal.status, 'in_progress');
      assert.deepEqual(journal.items.map((item) => item.sessionId), ['discardable-temp']);
      prewrittenJournal = true;
    }
    return deleteRun(...args);
  });
  const deleted = [];
  const report = await executeCleanup({
    store, runTargets: allRuns.map((run) => ({ runId: run.id, expectedVersion: run.version })),
    conversationAction: 'delete', agyConversations: [],
    dispatchConversationCleanup: async ({ agyIds }) => {
      deleted.push(...agyIds);
      return { ok: true, deletedIds: agyIds, deletedCount: agyIds.length };
    },
  });
  assert.equal(prewrittenJournal, true);
  assert.equal(report.deletedRuns, 2);
  assert.deepEqual(deleted, ['discardable-temp']);
  assert.deepEqual(await listPendingCleanupTasks(rp), []);
});

test('AgY new implementation is registered as an active stop target while running without premature archiving', async (t) => {
  const { rp, store } = await isolated(t);
  let announceRunning;
  const runningObserved = new Promise((resolve) => { announceRunning = resolve; });
  const { sid, calls } = await installAgyFixture(rp);
  const run = await store.createRun({
    title: 'Stop while running', workspacePath: rp.defaultWorkspace,
    participants: { designer: slot('designer'), builder: slot('builder') },
    steps: [{ id: 'work', kind: 'execute', participants: ['builder'], writePolicy: 'workspace-write' }],
  });
  const notified = [];
  const progressIds = [];
  rp.agyClient.getRunState = async () => {
    calls.push('poll');
    return notified.length ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING';
  };
  const runner = new ReviewHubRunner({
    store, getContext: async () => ({ available: false }),
    runTurn: (args) => runEndpointTurn({
      ...args, endpoint: { ...args.endpoint, pollIntervalMs: 5 },
      onProgress: (event) => {
        if (event.phase === 'running' && event.sessionId) {
          progressIds.push(event.sessionId);
          announceRunning();
        }
        args.onProgress(event);
      },
    }),
    notifyAgyStop: async (id, opts) => {
      assert.equal(opts.requireConfirmedRunning, false);
      notified.push(id);
      return { ok: true };
    },
  });
  const execution = runner.executeWorkflow(run.id);
  try {
    await Promise.race([runningObserved, execution.then(() => assert.fail('running event must fire before workflow finishes'))]);
    assert.ok(progressIds.includes(sid));
    assert.equal(calls.includes('archive'), false, 'must never archive an active running AgY session');
    const targets = runner.getActiveAgyTargets(run.id);
    assert.deepEqual(targets.map((target) => target.sessionId), [sid]);
    assert.equal((await store.getRun(run.id)).participants.builder.sessionId, sid);
    const [attempt] = await store.listRunAttempts(run.id);
    assert.equal(attempt.sessionId, sid);
    assert.equal(attempt.deliveryState, 'running');
    assert.equal(runner.stopRun(run.id), true);
    const notices = await runner.sendStopNoticesForRun(run.id, { activeAgyTargets: targets });
    assert.equal(notices.sent.length, 1);
    assert.deepEqual(notified, [sid]);
    assert.equal((await execution).status, 'paused_interrupted');
    assert.equal(calls.includes('archive'), false, 'aborted turn must not be archived mid-stop');
  } finally {
    runner.stopRun(run.id);
    await execution.catch(() => {});
  }
});

test('Exec blank output falls back to the final message; stdout failures and observed aborts preserve safe retry and diagnostics', async (t) => {
  const { rp } = await isolated(t);
  const fixture = await installExecFixture(t, rp, { replies: [workReply], blankOutput: true });
  const common = {
    endpoint: slot('implementer', 'codex'), writePolicy: 'workspace-write', workspacePath: rp.defaultWorkspace,
    runtimePaths: rp, promptText: 'fixture work', promptFilePath: path.join(rp.tmpBaseDir, 'prompt.md'),
  };
  const created = await runEndpointTurn(common);
  assert.equal(created.replyText, workReply);
  const resume = { ...common, endpoint: { ...common.endpoint, sessionId: created.sessionId }, codexChannel: 'exec' };
  const stoppedAttempts = [];
  for (const failureEvent of [
    { type: 'turn.failed', error: { message: 'FIXTURE_PRIVATE_RATE_LIMIT' } },
    { type: 'error', message: 'FIXTURE_PRIVATE_AUTH_FAILURE' },
  ]) {
    const reason = failureEvent.error?.message || failureEvent.message;
    await fixture.configure({ exitCode: 1, failureEvent });
    const patches = [];
    await assert.rejects(() => runEndpointTurn({
      ...resume, onAttemptState: async (patch) => patches.push(patch),
    }), (err) => {
      assert.ok(err.message.includes(reason));
      assert.ok(sanitizePublicError(err).publicMessage.includes(reason));
      assert.equal(sanitizePublicError(err, { blindReviewInFlight: true }).publicMessage.includes(reason), false);
      return true;
    });
    const attempt = Object.assign({ effectiveWritePolicy: 'workspace-write' }, ...patches);
    assert.equal(attempt.turnTerminalStatus, 'failed');
    assert.equal(attempt.processStopped, true);
    assert.equal(attempt.deliveryState, 'running');
    stoppedAttempts.push(attempt);
  }

  await fixture.configure({ exitCode: 0, failureEvent: null });
  const controller = new AbortController();
  const abortPatches = [];
  await assert.rejects(() => runEndpointTurn({
    ...resume, signal: controller.signal,
    onAttemptState: async (patch) => {
      abortPatches.push(patch);
      if (patch.deliveryState === 'running') controller.abort();
    },
  }), /ABORTED/);
  const aborted = Object.assign({ effectiveWritePolicy: 'workspace-write' }, ...abortPatches);
  assert.equal(aborted.turnTerminalStatus, 'aborted');
  assert.equal(aborted.deliveryState, 'running');
  assert.equal(aborted.processStopped, true);
  stoppedAttempts.push(aborted);

  // Simulate macOS/Linux's env-scan proof at the same production lock/retry gates.
  const release = (attempt, status = 'weak_reaped_only') => canReleaseSessionLock({
    provider: 'codex', sessionId: created.sessionId, attempt, runtimePaths: rp,
    reapMarkedDescendantsFn: async () => ({ status }),
  });
  for (const attempt of stoppedAttempts) {
    assert.deepEqual(await release(attempt), { canRelease: true, reason: 'codex_exec_terminal_and_reaped' });
    const stopped = { ...attempt, executionStopState: 'confirmed_stopped' };
    assert.equal(canReexecuteAttempt({ ...stopped, effectiveWritePolicy: 'read-only' }, 'manual_resume').allowed, true);
    assert.equal(canReexecuteAttempt(stopped, 'manual_resume').code, 'effect_unknown');
    assert.equal(canReexecuteAttempt(stopped, 'manual_resume', { userConfirmedRecoveryOverride: true }).allowed, true);
  }
  const failed = stoppedAttempts[0];
  assert.equal((await release({ ...failed, turnTerminalStatus: undefined })).canRelease, false);
  assert.equal((await release(failed, 'unverified')).canRelease, false);
  assert.equal((await release({ ...failed, jobReleased: false })).canRelease, false);
  assert.equal((await release({ ...failed, processStopped: false, rootStopped: false })).canRelease, false);
  assert.equal((await release(failed, 'confirmed_stopped')).canRelease, true);
  const retried = await runEndpointTurn(resume);
  assert.equal(retried.sessionId, created.sessionId);
  assert.equal(retried.replyText, workReply);
});

test('Codex CLI flags, three-state capability cache, strict live preflight and same-connection resume boundary', async (t) => {
  const { rp } = await isolated(t);
  const fixture = await installExecFixture(t, rp);
  const opts = await resolveCodexTurnOptions(slot('reviewer2', 'codex'), 'read-only', {
    workspacePath: rp.defaultWorkspace, runtimePaths: rp,
  });
  const newArgs = buildCodexExecArgs({ opts, tempOutPath: 'private-out' });
  const resumedArgs = buildCodexExecArgs({ threadId: 'thread-id', opts, tempOutPath: 'private-out' });
  assert.deepEqual(newArgs, ['exec', '-m', opts.model, ...opts.startupFlags, '-C', opts.cwd,
    '--skip-git-repo-check', '--json', '-o', 'private-out', '-']);
  assert.deepEqual(resumedArgs, ['exec', 'resume', '-m', opts.model, ...opts.startupFlags,
    '--skip-git-repo-check', '--json', '-o', 'private-out', 'thread-id', '-']);
  assert.ok(opts.startupFlags.includes('approval_policy="never"'));
  assert.ok(opts.startupFlags.includes('sandbox_mode="read-only"'));
  for (const [snake, camel] of Object.entries({
    command_execution: 'commandExecution', file_change: 'fileChange', mcp_tool_call: 'mcpToolCall',
    collab_tool_call: 'collabAgentToolCall', agent_message: 'agentMessage',
  })) {
    const item = { id: 'item', command: 'type sample.mjs', text: 'private text', phase: 'final_answer' };
    assert.deepEqual(formatSafeCodexItemActivity({ ...item, type: snake }), formatSafeCodexItemActivity({ ...item, type: camel }));
  }

  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let mode = 'timeout';
  fixture.setRpcOverride((method) => {
    if (method !== 'config/read' || mode === 'supported') return undefined;
    const error = new Error(mode === 'timeout' ? 'RPC timeout' : mode === 'params' ? 'invalid parameter' : 'unknown method');
    error.rpcCode = mode === 'unsupported' ? -32601 : -32602;
    throw error;
  });
  const probe = () => probeCodexCliCapabilities(process.execPath, { runtimePaths: rp });
  assert.equal((await probe()).configReadSupport, 'unknown');
  mode = 'supported';
  now += 9999;
  assert.equal((await probe()).configReadSupport, 'unknown');
  now += 2;
  assert.equal((await probe()).configReadSupport, 'supported');
  clearCodexCliCapabilityCache();
  mode = 'params';
  assert.equal((await probe()).configReadSupport, 'unknown');
  const preflight = (cliCaps, extra = {}) => preflightCodexExecTurn({
    codexExe: process.execPath, opts, cliCaps, runtimePaths: rp, ...extra,
  });
  await assert.rejects(() => preflight({ configReadSupport: 'unknown' }), (err) => err.pauseKind === 'codex_readonly_surface_unverified');
  const blockedPatches = [];
  await assert.rejects(() => runEndpointTurn({
    endpoint: slot('reviewer2', 'codex'), workspacePath: rp.defaultWorkspace,
    writePolicy: 'read-only', needTurnBoundary: true, runtimePaths: rp,
    promptText: 'never dispatched', promptFilePath: path.join(rp.tmpBaseDir, 'blocked-prompt.md'),
    onAttemptState: async (patch) => blockedPatches.push(patch),
  }), (err) => err.pauseKind === 'codex_readonly_surface_unverified');
  assert.equal(blockedPatches.some((patch) => patch.deliveryState && patch.deliveryState !== 'not_sent'), false);
  clearCodexCliCapabilityCache();
  mode = 'unsupported';
  assert.equal((await probe()).configReadSupport, 'unsupported');
  await assert.rejects(
    () => preflight({ configReadSupport: 'unsupported' }, { resumeThreadId: 'old', needTurnBoundary: true }),
    (err) => err.pauseKind === 'codex_readonly_surface_unverified',
  );
  assert.deepEqual(await preflight({ configReadSupport: 'unsupported' }), []);
  await fs.writeFile(rp.codexConfigPath, '[mcp_servers.external]\ncommand="fixture"\n');
  await assert.rejects(() => preflight({ configReadSupport: 'unsupported' }), (err) => err.pauseKind === 'codex_readonly_surface_unverified');
  await fs.unlink(rp.codexConfigPath);

  mode = 'supported';
  fixture.setRpcOverride((method) => {
    if (method === 'thread/turns/list') return { data: [{ id: 'turn-1', status: 'completed' }], nextCursor: null };
  });
  assert.deepEqual(await preflight({ configReadSupport: 'unknown' }, { resumeThreadId: 'existing', needTurnBoundary: true }), ['turn-1']);
  const readCall = fixture.calls.filter((call) => call.method === 'config/read').at(-1);
  const turnsCall = fixture.calls.filter((call) => call.method === 'thread/turns/list').at(-1);
  assert.equal(readCall.client, turnsCall.client);
  const start = fixture.calls.find((call) => call.method === 'start' && call.client === readCall.client);
  assert.deepEqual(start.flags, opts.startupFlags);
  assert.equal(start.cwd, opts.cwd);
  fixture.setRpcOverride((method) => {
    if (method === 'thread/turns/list') return { incomplete: true };
  });
  await assert.rejects(
    () => preflight({ configReadSupport: 'supported' }, { resumeThreadId: 'existing', needTurnBoundary: true }),
    (err) => err.pauseKind === 'thread_exclusivity_unverified',
  );
  assert.equal((await fixture.invocations()).length, 0);
  clearCodexCliCapabilityCache();
  let handshakeError = 'unexpected argument --config';
  t.mock.method(CodexAppServerClient.prototype, 'initialize', async () => { throw new Error(handshakeError); });
  assert.equal((await probe()).configReadSupport, 'unknown');
  clearCodexCliCapabilityCache();
  handshakeError = "unrecognized subcommand 'app-server'";
  assert.equal((await probe()).configReadSupport, 'unsupported');
});

test('Real exec/resume path keeps session lock, nudges in place, recovers a submitted R2 and publishes its original text after R3', async (t) => {
  const { rp, store } = await isolated(t);
  const r1 = reviewReply('R1 official reply');
  const r2 = reviewReply('R2 official reply after nudge');
  const r3 = reviewReply('R3 official reply');
  const fixture = await installExecFixture(t, rp, { replies: [r1, 'malformed receipt', r2, r3] });
  const run = await store.createRun({
    title: 'Multi-round exec', workspacePath: rp.defaultWorkspace,
    participants: { reviewer1: slot('reviewer1'), reviewer2: slot('reviewer2', 'codex') },
    steps: [reviewStep('rev1', 'next'), reviewStep('rev2', 'next'), reviewStep('rev3')],
  });
  let agyCalls = 0;
  let codexCalls = 0;
  const progress = [];
  const runner = new ReviewHubRunner({
    store, getContext: async () => ({ available: false }),
    runTurn: async (args) => {
      if (args.endpoint.provider === 'agy') {
        agyCalls += 1;
        if (agyCalls === 2) throw new Error('fixture peer interrupted');
        return { sessionId: 'agy-reviewer', replyText: reviewReply('AgY pass') };
      }
      codexCalls += 1;
      const beforeSid = args.endpoint.sessionId;
      const lockPath = beforeSid ? store.getSessionLockPath('codex', beforeSid) : '';
      const lock = lockPath ? JSON.parse(await fs.readFile(lockPath, 'utf8')) : null;
      if (beforeSid) assert.equal(args.codexChannel, 'exec');
      const emitTurnId = codexCalls === 4;
      const priorTurnQueries = fixture.calls.filter((call) => call.method === 'thread/turns/list').length;
      await fixture.configure({ lockPath, emitTurnId });
      const result = await runEndpointTurn({
        ...args,
        onAttemptState: async (patch) => {
          if (lock) {
            assert.equal(JSON.parse(await fs.readFile(lockPath, 'utf8')).lockToken, lock.lockToken);
            if (patch.deliveryState === 'not_sent') assert.equal(patch.sessionId, beforeSid);
          }
          await args.onAttemptState(patch);
          if (lock) assert.equal(JSON.parse(await fs.readFile(lockPath, 'utf8')).lockToken, lock.lockToken);
        },
        onProgress: (event) => {
          progress.push(event);
          args.onProgress(event);
        },
      });
      if (emitTurnId) {
        assert.equal(result.turnId, 'turn-4');
        assert.equal(fixture.calls.filter((call) => call.method === 'thread/turns/list').length - priorTurnQueries, 1,
          'when JSON carries the official turn ID, only the pre-dispatch boundary query is needed');
      }
      return result;
    },
  });

  const originalWrite = fs.writeFile.bind(fs);
  let blockR2PublicCopy = true;
  t.mock.method(fs, 'writeFile', async (file, ...args) => {
    const name = String(file).replaceAll('\\', '/');
    if (blockR2PublicCopy && name.endsWith('/reviewer2-reply.md') && name.includes('-rev2/')) {
      throw Object.assign(new Error('fixture public copy busy'), { code: 'EBUSY' });
    }
    return originalWrite(file, ...args);
  });
  const interrupted = await runner.executeWorkflow(run.id);
  assert.equal(interrupted.history.length, 1);
  const interruptedAttempts = await store.listRunAttempts(run.id);
  const submittedR2 = interruptedAttempts.find((att) =>
    att.stepId === 'rev2' && att.participantId === 'reviewer2' && att.settlementState === 'turn_completed_pending_publish',
  );
  assert.ok(submittedR2, 'second-round Codex review already submitted before peer recovery');
  assert.equal(submittedR2.codexChannel, 'exec');
  assert.equal(submittedR2.turnId, 'turn-3');
  assert.deepEqual(submittedR2.beforeTurnIds, ['turn-1', 'turn-2']);
  assert.equal(submittedR2.receiptSha256, sha256Hex(r2));
  assert.equal(codexCalls, 3);
  const done = await runner.executeWorkflow(run.id);
  assert.equal(done.status, 'completed');
  assert.equal(codexCalls, 4, 'resume only missing peer, then next round');
  assert.equal(agyCalls, 4);
  const invocations = await fixture.invocations();
  assert.equal(invocations.length, 4);
  const sid = invocations[0].sid;
  assert.equal(done.participants.reviewer2.sessionId, sid);
  assert.equal(done.spawnedSessions.find((entry) => entry.sessionId === sid).codexChannel, 'exec');
  assert.deepEqual(invocations.map((entry) => entry.sid), [sid, sid, sid, sid]);
  for (const invocation of invocations.slice(1)) {
    assert.equal(invocation.args[0], 'resume');
    assert.equal(invocation.args.at(-2), sid);
    assert.equal(invocation.lockHeld, true);
  }
  await assert.rejects(() => fs.access(store.getSessionLockPath('codex', sid)), { code: 'ENOENT' });
  assert.ok(progress.some((event) => event.currentActionSpec?.actionKind === 'read_file' && event.currentAction.includes('sample.mjs')));
  assert.equal((await fs.readdir(rp.tmpBaseDir)).some((name) => name.startsWith('rh-codex-out-')), false);
  const pending = done.pendingPublicCopies.find((item) => item.stepId === 'rev2' && item.pid === 'reviewer2');
  assert.ok(pending);
  assert.equal(pending.turnId, 'turn-3');
  assert.deepEqual(pending.beforeTurnIds, ['turn-1', 'turn-2']);
  assert.equal(pending.receiptSha256, sha256Hex(r2));
  blockR2PublicCopy = false;
  const result = await runner.retryPendingPublicCopies(run.id);
  assert.equal(result.ok, true);
  assert.equal(result.remaining, 0);
  assert.equal(await fs.readFile(pending.targetPath, 'utf8'), r2);
  assert.equal((await fixture.readTurns(sid)).length, 4);
  assert.equal(fixture.calls.some((call) => ['thread/start', 'thread/resume', 'turn/start'].includes(call.method)), false);
});

test('Hidden exec recovery requires source and exact target; cold recovery restores channel and obsolete desktop binding rotates once', async (t) => {
  const { rp, store } = await isolated(t);
  const raw = reviewReply('Exact second-round reply');
  const check = (source, turns, items, extra = {}) => probeCodexTurnTerminalState({
    threadId: 'fixture-thread', turnId: 'r2', beforeTurnIds: ['r1'],
    expectedReplySha256: sha256Hex(raw), allowExecSingleTurnMatch: true,
    client: { rpc: async (method) => method === 'thread/read'
      ? { thread: { id: 'fixture-thread', source } }
      : method === 'thread/turns/list' ? { data: turns }
      : { data: items.map((item) => ({ item })) } },
    ...extra,
  });
  const turns = ['r1', 'r2', 'r3'].map((id) => ({ id, status: 'completed' }));
  const items = [{ type: 'userMessage' }, { type: 'agentMessage', phase: 'final_answer', text: raw }];
  assert.equal((await check('exec', turns, items)).replyText, raw);
  assert.equal((await check('exec', turns.slice(0, 2), items, { turnId: null })).replyText, raw);
  assert.equal((await check('exec', turns, items, { turnId: null })).reason, 'exec_extra_turns');
  assert.equal((await check('vscode', turns, items)).reason, 'exec_source_unverified');
  assert.equal((await check('exec', turns, [...items, { type: 'userMessage' }])).foreignUserMessage, true);
  assert.equal((await check('exec', turns, items, { expectedReplySha256: sha256Hex('tampered') })).replyText, '');

  const crashed = await store.createRun({
    title: 'Cold exec backfill', workspacePath: rp.defaultWorkspace,
    participants: { reviewer2: slot('reviewer2', 'codex') }, steps: [reviewStep('review', 'complete', ['reviewer2'])],
  });
  await store.mutateRun(crashed.id, (cur) => {
    cur.status = 'running';
    cur.activeExecutionId = 'ex-crash';
  });
  await store.writeAttemptLedger(crashed.id, 'ex-crash', 'review', 1, 'reviewer2', {
    provider: 'codex', sessionId: 'hidden-backfilled', codexChannel: 'exec', creationOrigin: 'hub_spawned',
    attemptNonce: 'nonce-before-run-json', deliveryState: 'terminal', executionStopState: 'confirmed_stopped',
    effectiveWritePolicy: 'read-only', settlementState: 'turn_completed_pending_publish',
    turnId: 'turn-crash', receiptSha256: sha256Hex(raw),
  });
  await recoverInterruptedRunsInStore(store);
  const recovered = await store.getRun(crashed.id);
  assert.equal(recovered.status, 'paused_interrupted');
  assert.equal(recovered.spawnedSessions[0].codexChannel, 'exec');
  assert.equal(recovered.participants.reviewer2.sessionId, 'hidden-backfilled');

  const legacy = await store.createRun({
    title: 'Legacy desktop protection', workspacePath: rp.defaultWorkspace,
    participants: { reviewer2: slot('reviewer2', 'codex', 'old-desktop') },
    steps: [reviewStep('review', 'complete', ['reviewer2'])],
  });
  await store.mutateRun(legacy.id, (cur) => {
    cur.spawnedSessions = [{ provider: 'codex', sessionId: 'old-desktop', role: 'reviewer2', codexChannel: 'app-server' }];
  });
  let dispatched = 0;
  const runner = new ReviewHubRunner({
    store,
    runTurn: async ({ endpoint, codexChannel }) => {
      dispatched += 1;
      assert.equal(endpoint.sessionId, null);
      assert.equal(codexChannel, '');
      return { provider: 'codex', channel: 'exec', sessionId: 'new-background', replyText: raw };
    },
  });
  const guard = await runner.executeWorkflow(legacy.id);
  assert.equal(guard.pauseKind, 'borrowed_codex_thread_guard');
  assert.equal(dispatched, 0);
  assert.equal(guard.pauseActionSpec.primaryAction.payloadFlags.useManagedNewCodexThread, true);
  const done = await runner.executeWorkflow(legacy.id, { useManagedNewCodexThread: true });
  assert.equal(done.status, 'completed');
  assert.equal(dispatched, 1);
  assert.equal(done.spawnedSessions.find((entry) => entry.sessionId === 'old-desktop').codexChannel, 'app-server');
  assert.equal(done.spawnedSessions.find((entry) => entry.sessionId === 'new-background').codexChannel, 'exec');
});

test('Official cleanup proof rejects protocol/file errors, tracks absent and active exec sessions, and preserves channel across journal retry', async (t) => {
  const { rp, store } = await isolated(t);
  const clientFor = ({ source = 'exec', active = false, turns = [], error = null } = {}) => ({
    rpc: async (method, params) => {
      if (method === 'thread/read') {
        if (error) throw error;
        return { thread: { id: params.threadId, source, status: { type: active ? 'active' : 'notLoaded' } } };
      }
      if (method === 'thread/turns/list') return { data: turns, nextCursor: null };
      throw new Error('unexpected cleanup RPC');
    },
  });
  const absent = Object.assign(new Error('RPC thread/read failed (-32603): thread not found'), {
    rpcMessage: 'thread not found', rpcCode: -32603,
  });
  const methodError = Object.assign(new Error('RPC thread/read failed (-32601): thread not found'), {
    rpcMessage: 'thread not found', rpcCode: -32601,
  });
  const wrappedFileError = Object.assign(new Error('RPC thread/read failed (-32603): file not found'), { rpcCode: -32603 });
  const expected = [
    [clientFor(), 'clean_hidden_exec'], [clientFor({ source: 'vscode' }), 'taken_over'],
    [clientFor({ error: absent }), 'already_absent'], [clientFor({ error: methodError }), 'unverified'],
    [clientFor({ error: wrappedFileError }), 'unverified'], [clientFor({ error: new Error('disconnected') }), 'unverified'],
    [clientFor({ active: true }), 'active_turn'], [clientFor({ turns: [{ status: 'inProgress' }] }), 'active_turn'],
    [null, 'unverified'],
  ];
  for (const [client, status] of expected) {
    assert.equal((await verifyHiddenExecCodexThreadForCleanup(client, { threadId: 'cleanup-fixture' })).status, status);
  }
  const rpcClient = new CodexAppServerClient({ codexExe: 'fixture' });
  const response = new Promise((resolve, reject) => {
    rpcClient.pending.set(1, { method: 'thread/read', resolve, reject, timer: setTimeout(() => {}, 1000) });
  });
  rpcClient._handleLine(JSON.stringify({ id: 1, error: { code: -32603, message: 'file not found' } }));
  await assert.rejects(response, (err) =>
    err.rpcCode === -32603 && err.rpcMessage === 'file not found' && err.message.startsWith('RPC thread/read failed'));

  const run = await store.createRun({
    title: 'cleanup fixture', workspacePath: rp.defaultWorkspace,
    participants: { designer: slot('designer') },
    steps: [{ id: 'work', kind: 'execute', participants: ['designer'], writePolicy: 'workspace-write' }],
  });
  const recorded = await store.mutateRun(run.id, (cur) => {
    cur.status = 'completed';
    cur.participants.designer.sessionId = 'new-visible-d';
    cur.spawnedSessions = [
      { provider: 'codex', sessionId: 'retry-exec', codexChannel: 'exec' },
      { provider: 'codex', sessionId: 'already-absent', codexChannel: 'exec' },
      { provider: 'codex', sessionId: 'old-desktop', codexChannel: 'app-server' },
      { provider: 'codex', sessionId: 'spoofed-source', codexChannel: 'exec' },
      { provider: 'agy', sessionId: 'old-d-before-rebind', role: 'designer' },
      { provider: 'agy', sessionId: 'ephemeral-d', role: 'designer', ephemeral: true },
    ];
  });
  const verified = [];
  const executed = [];
  const agyDeleted = [];
  const verify = async (entry) => {
    verified.push(entry.sessionId);
    assert.equal(entry.codexChannel, 'exec');
    const evidence = entry.sessionId === 'already-absent' ? { error: absent }
      : entry.sessionId === 'spoofed-source' ? { source: 'vscode' } : {};
    return verifyHiddenExecCodexThreadForCleanup(clientFor(evidence), { threadId: entry.sessionId });
  };
  const report = await executeCleanup({
    store, runTargets: [{ runId: run.id, expectedVersion: recorded.version }], conversationAction: 'delete',
    agyConversations: [],
    dispatchConversationCleanup: async ({ agyIds }) => {
      agyDeleted.push(...agyIds);
      return { ok: true, deletedCount: agyIds.length, deletedIds: agyIds };
    },
    verifyCodexThreadFn: verify,
    executeCodexCleanupFn: async ({ threadId, action }) => {
      executed.push([threadId, action]);
      return { ok: false, error: 'fixture temporarily busy' };
    },
  });
  assert.equal(report.deletedRuns, 1);
  assert.deepEqual(agyDeleted, ['ephemeral-d']);
  assert.deepEqual(verified, ['retry-exec', 'already-absent', 'spoofed-source']);
  assert.deepEqual(executed, [['retry-exec', 'delete']]);
  assert.equal(report.alreadyCleanedConversations, 1);
  assert.equal(report.codexProtectedByOptionA, 2);
  const [pending] = await listPendingCleanupTasks(rp);
  assert.equal(pending.items.length, 1);
  assert.equal(pending.items[0].codexChannel, 'exec');
  const retried = await retryCleanupTask({
    taskId: pending.taskId, store, verifyCodexThreadFn: verify,
    executeCodexCleanupFn: async ({ threadId, action }) => {
      executed.push([threadId, action]);
      return { ok: true };
    },
  });
  assert.equal(retried.status, 'completed');
  assert.equal(retried.succeeded, 1);
  assert.deepEqual(executed, [['retry-exec', 'delete'], ['retry-exec', 'delete']]);
  assert.deepEqual(await listPendingCleanupTasks(rp), []);

  // A crash after successful deletion is recovered by the same already_absent rule.
  const taskId = 'cln-fixture-absence';
  await writeJsonAtomic(path.join(rp.cleanupTasksDir, taskId + '.json'), {
    taskId, status: 'pending_retry', items: [{ provider: 'codex', sessionId: 'already-absent', codexChannel: 'exec', action: 'archive' }],
  });
  const absenceRetry = await retryCleanupTask({
    taskId, store, verifyCodexThreadFn: verify,
    executeCodexCleanupFn: async () => assert.fail('already absent must never call official cleanup again'),
  });
  assert.equal(absenceRetry.succeeded, 1);
  assert.equal(absenceRetry.remaining, 0);

  const archiveTaskId = 'cln-fixture-archive';
  await writeJsonAtomic(path.join(rp.cleanupTasksDir, archiveTaskId + '.json'), {
    taskId: archiveTaskId, status: 'pending_retry',
    items: [{ provider: 'codex', sessionId: 'archive-exec', codexChannel: 'exec', action: 'archive' }],
  });
  const archiveRetry = await retryCleanupTask({
    taskId: archiveTaskId, store, verifyCodexThreadFn: verify,
    executeCodexCleanupFn: async (args) => {
      assert.deepEqual(args, { threadId: 'archive-exec', action: 'archive' });
      return { ok: true };
    },
  });
  assert.equal(archiveRetry.succeeded, 1);
});

test('Codex dropdown enriches missing source even with cwd present and filters before truncating limit', async (t) => {
  const { rp } = await isolated(t);
  await fs.mkdir(rp.codexSessionsDir, { recursive: true });
  const archivedDir = path.join(rp.codexHomeDir, 'archived_sessions');
  await fs.mkdir(archivedDir, { recursive: true });
  const rows = [];
  for (let i = 0; i < 75; i++) {
    const id = crypto.randomUUID();
    rows.push({ id, thread_name: 'hidden ' + i, cwd: rp.defaultWorkspace,
      updated_at: new Date(Date.UTC(2026, 11, 5, 0, i)).toISOString(), ...(i % 2 ? { source: 'exec' } : {}) });
    if (i % 2 === 0) {
      await fs.writeFile(path.join(i % 4 === 0 ? archivedDir : rp.codexSessionsDir, 'rollout-' + id + '.jsonl'),
        JSON.stringify({ type: 'session_meta', payload: { cwd: rp.defaultWorkspace, source: 'exec' } }) + '\n');
    }
  }
  rows.push({ id: 'visible-1', source: 'vscode', cwd: rp.defaultWorkspace, updated_at: '2026-12-04T00:00:00Z' });
  rows.push({ id: 'visible-2', updated_at: '2026-12-03T00:00:00Z' });
  await fs.writeFile(path.join(rp.codexSessionsDir, 'rollout-visible-2.jsonl'),
    JSON.stringify({ type: 'session_meta', payload: { cwd: rp.defaultWorkspace, source: 'cli' } }) + '\n');
  await fs.writeFile(rp.codexIndexPath, rows.map(JSON.stringify).join('\n') + '\n');
  const listed = await listCodexSessions(2, rp);
  assert.deepEqual(listed.map((entry) => entry.id), ['visible-1', 'visible-2']);
  assert.equal(listed[1].source, 'cli');
  assert.ok(listed[1].cwd);
});
