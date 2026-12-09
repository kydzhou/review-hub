import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  createRuntimePaths,
  writeJsonAtomic,
  resolveConversationWorkspace,
  resolveDefaultWorkspace,
  resolveDefaultProjectId,
  normalizeWorkspacePath,
} from '../scripts/paths.mjs';
import {
  ReviewHubStore,
  ReviewHubRunner,
  normalizeParticipant,
  normalizeStep,
  isReadonlyReceiptRepairAttempt,
  reconcileRepairedReceiptWithOriginal,
  buildPauseActionSpec,
  applyRunPatch,
} from '../scripts/engine.mjs';
import { verifyHubSpawnedThreadBeforeReuse } from '../scripts/providers/codex-lineage.mjs';
import { resolveCodexTurnOptions } from '../scripts/providers/codex-surface.mjs';
import { scanCleanupCandidates } from '../scripts/cleanup.mjs';

function makeIsoPaths(base, name, extra = {}) {
  const root = path.join(base, name);
  return createRuntimePaths({
    stateDir: path.join(root, 'state'),
    agyDataDir: path.join(root, 'agy'),
    codexHomeDir: path.join(root, 'codex'),
    defaultWorkspace: path.join(root, 'ws'),
    isolated: true,
    ...extra,
  });
}

function fenceJson(obj) {
  return `大白话简报。\n\`\`\`review-hub-json\n${JSON.stringify(obj, null, 2)}\n\`\`\``;
}

test('R1-1 & R2-5: Codex auto-nudge reads fresh persisted spawnedSessions/ownedClientIds and rethrows real takeover', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r11-codex-nudge-'));
  try {
    const rp = makeIsoPaths(base, 'codex-nudge');
    await fs.mkdir(rp.defaultWorkspace, { recursive: true });
    const docPath = path.join(rp.defaultWorkspace, 'spec.md');
    await fs.writeFile(docPath, 'SPEC', 'utf8');
    const store = new ReviewHubStore(rp);

    // Scenario A: Brand-new Codex reviewer emits invalid JSON on turn 1, then self-heals on nudge using fresh ownedClientIds
    const runNew = await store.createRun({
      title: 'Codex 首轮新建自动催补',
      workspacePath: rp.defaultWorkspace,
      extraDocPaths: [docPath],
      participants: {
        reviewer1: normalizeParticipant('reviewer1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }),
        reviewer2: normalizeParticipant('reviewer2', { label: 'R2', provider: 'codex', defaultWritePolicy: 'read-only' }),
      },
      steps: [
        normalizeStep(
          { id: 'rev', name: '双审', kind: 'parallel_review', participants: ['reviewer1', 'reviewer2'], onPass: 'complete' },
          0,
        ),
      ],
    });

    const codexThreadTurns = new Map(); // threadId -> { turns: [], itemsByTurn: Map }
    let r2Calls = 0;
    const seenReuseChecks = [];

    const runMockCodexFlow = async ({ role, endpoint, attemptNonce, creationOrigin, ownedClientIds, onAttemptState }) => {
      if (role === 'reviewer1') {
        return {
          sessionId: 'agy-r1-ok',
          replyText: fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: 'R1 pass' }),
        };
      }
      r2Calls += 1;
      const tid = endpoint.sessionId || 'codex-thr-new-1';
      if (endpoint.sessionId) {
        assert.equal(creationOrigin, 'hub_spawned', 'Freshly persisted Codex thread MUST retain hub_spawned origin');
        const state = codexThreadTurns.get(tid);
        const mockClient = {
          rpc: async (method, params) => {
            if (method === 'thread/turns/list') return { data: state.turns, nextCursor: null };
            if (method === 'thread/items/list') {
              return { data: (state.itemsByTurn.get(params.turnId) || []).map((item) => ({ item })), nextCursor: null };
            }
            if (method === 'thread/read') return { thread: { id: tid, createdAt: 1000 } };
            if (method === 'thread/list') return { data: [], nextCursor: null };
            return {};
          },
        };
        const check = await verifyHubSpawnedThreadBeforeReuse(mockClient, {
          threadId: tid,
          ownedClientIds,
          isLegacyNoEvidence: false,
        });
        seenReuseChecks.push({ check, ownedClientIds: [...ownedClientIds] });
        if (check.status === 'taken_over') {
          const err = new Error(check.reason || 'taken over');
          err.pauseKind = 'hub_thread_taken_over';
          err.userTakenOver = true;
          err.takenOverSessionId = tid;
          throw err;
        }
      }
      await onAttemptState?.({
        deliveryState: 'dispatching_unconfirmed',
        executionStopState: 'still_running',
        codexChannel: 'exec',
        sessionId: tid,
        attemptNonce,
      });
      if (!codexThreadTurns.has(tid)) {
        codexThreadTurns.set(tid, { turns: [], itemsByTurn: new Map() });
      }
      const st = codexThreadTurns.get(tid);
      const turnId = `turn-${r2Calls}`;
      st.turns.push({ id: turnId, status: 'completed' });
      st.itemsByTurn.set(turnId, [
        { type: 'userMessage', clientId: attemptNonce, text: 'review' },
        { type: 'agentMessage', phase: 'final_answer', text: 'reply' },
      ]);
      await onAttemptState?.({
        deliveryState: 'terminal',
        turnTerminalProven: true,
        processStopped: true,
        rootStopped: true,
        jobReleased: true,
        workCompletedEvidence: true,
        sessionId: tid,
      });
      return {
        provider: 'codex',
        channel: 'exec',
        sessionId: tid,
        clientUserMessageId: attemptNonce,
        turnTerminalProven: true,
        processStopped: true,
        rootStopped: true,
        jobReleased: true,
        workCompletedEvidence: true,
        replyText:
          r2Calls === 1
            ? '初稿没带 JSON 代码块'
            : fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: 'R2 催补成功' }),
      };
    };

    const runnerNew = new ReviewHubRunner({ store, maxAutoReceiptRepairs: 2, runTurn: runMockCodexFlow });
    const doneNew = await runnerNew.executeWorkflow(runNew.id, { forceSkipContextCheck: true });
    assert.equal(doneNew.status, 'completed', 'Codex auto-nudge must pass ownedClientIds check and complete');
    assert.equal(r2Calls, 2);
    assert.equal(seenReuseChecks.length, 1);
    assert.equal(seenReuseChecks[0].check.status, 'idle_safe_reuse');
    assert.equal(seenReuseChecks[0].ownedClientIds.length, 1, 'Nudge must receive turn-1 persisted clientId');
    const spRec = doneNew.spawnedSessions.find((s) => s.sessionId === 'codex-thr-new-1');
    assert.equal(spRec?.userTakenOver, false, 'Healthy Codex thread MUST NOT be marked userTakenOver');

    // Scenario A2: Reuse EXISTING hub_spawned Codex reviewer (already has prior ownedClientId) -> turn 1 adds a 2nd nonce -> nudge sees BOTH nonces!
    const runReuse = await store.createRun({
      title: 'Codex 复审复用已有受管线程自动催补',
      workspacePath: rp.defaultWorkspace,
      extraDocPaths: [docPath],
      participants: {
        reviewer1: normalizeParticipant('reviewer1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }),
        reviewer2: normalizeParticipant('reviewer2', {
          label: 'R2',
          provider: 'codex',
          sessionId: 'codex-thr-existing-2',
          mode: 'existing',
          defaultWritePolicy: 'read-only',
        }),
      },
      steps: [
        normalizeStep(
          { id: 'rev', name: '双审', kind: 'parallel_review', participants: ['reviewer1', 'reviewer2'], onPass: 'complete' },
          0,
        ),
      ],
    });
    await store.mutateRun(runReuse.id, (cur) => {
      cur.spawnedSessions = [
        {
          provider: 'codex',
          sessionId: 'codex-thr-existing-2',
          role: 'reviewer2',
          label: 'R2',
          creationOrigin: 'hub_spawned',
          codexChannel: 'exec',
          readonlyProfile: true,
          ephemeral: false,
          ownedClientIds: ['prior-round-cid-0'],
          userTakenOver: false,
          rotatedOut: false,
          createdAt: new Date().toISOString(),
        },
      ];
    });
    codexThreadTurns.set('codex-thr-existing-2', {
      turns: [{ id: 'turn-prev-0', status: 'completed' }],
      itemsByTurn: new Map([
        [
          'turn-prev-0',
          [
            { type: 'userMessage', clientId: 'prior-round-cid-0', text: 'prev review' },
            { type: 'agentMessage', phase: 'final_answer', text: 'prev reply' },
          ],
        ],
      ]),
    });
    r2Calls = 0;
    seenReuseChecks.length = 0;
    const runnerReuse = new ReviewHubRunner({ store, maxAutoReceiptRepairs: 2, runTurn: runMockCodexFlow });
    const doneReuse = await runnerReuse.executeWorkflow(runReuse.id, { forceSkipContextCheck: true });
    assert.equal(doneReuse.status, 'completed');
    assert.equal(r2Calls, 2);
    assert.equal(seenReuseChecks.length, 2);
    assert.equal(seenReuseChecks[0].check.status, 'idle_safe_reuse');
    assert.equal(seenReuseChecks[0].ownedClientIds.length, 1);
    assert.equal(seenReuseChecks[1].check.status, 'idle_safe_reuse');
    assert.equal(seenReuseChecks[1].ownedClientIds.length, 2, 'Nudge on existing Codex thread MUST include both prior and fresh turn-1 clientIds');

    // Scenario B (Negative counterexample): Real external desktop userMessage injected before nudge -> MUST NOT be swallowed!
    const runTakeover = await store.createRun({
      title: 'Codex 催补前遭遇真实桌面接管',
      workspacePath: rp.defaultWorkspace,
      extraDocPaths: [docPath],
      participants: {
        reviewer1: normalizeParticipant('reviewer1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }),
        reviewer2: normalizeParticipant('reviewer2', { label: 'R2', provider: 'codex', defaultWritePolicy: 'read-only' }),
      },
      steps: [
        normalizeStep(
          { id: 'rev', name: '双审', kind: 'parallel_review', participants: ['reviewer1', 'reviewer2'], onPass: 'complete' },
          0,
        ),
      ],
    });
    let r2TakeoverCalls = 0;
    const runnerTakeover = new ReviewHubRunner({
      store,
      maxAutoReceiptRepairs: 2,
      runTurn: async (args) => {
        if (args.role === 'reviewer1') {
          return {
            sessionId: 'agy-r1-t2',
            replyText: fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: 'R1 pass' }),
          };
        }
        r2TakeoverCalls += 1;
        if (r2TakeoverCalls === 1) {
          await args.onAttemptState?.({
            deliveryState: 'dispatching_unconfirmed',
            executionStopState: 'still_running',
            codexChannel: 'exec',
            sessionId: 'codex-thr-taken',
            attemptNonce: args.attemptNonce,
          });
          await args.onAttemptState?.({
            deliveryState: 'terminal',
            turnTerminalProven: true,
            processStopped: true,
            rootStopped: true,
            jobReleased: true,
            workCompletedEvidence: true,
            sessionId: 'codex-thr-taken',
          });
          return {
            provider: 'codex',
            channel: 'exec',
            sessionId: 'codex-thr-taken',
            clientUserMessageId: args.attemptNonce,
            turnTerminalProven: true,
            processStopped: true,
            rootStopped: true,
            jobReleased: true,
            workCompletedEvidence: true,
            replyText: '缺 JSON 块',
          };
        }
        // Real desktop user spoke on the thread before nudge
        const check = await verifyHubSpawnedThreadBeforeReuse(
          {
            rpc: async (method) => {
              if (method === 'thread/turns/list') return { data: [{ id: 't-desktop', status: 'completed' }], nextCursor: null };
              if (method === 'thread/items/list') {
                return {
                  data: [{ item: { type: 'userMessage', clientId: 'desktop-human-interject', text: 'hey codex' } }],
                  nextCursor: null,
                };
              }
              return {};
            },
          },
          { threadId: 'codex-thr-taken', ownedClientIds: args.ownedClientIds, isLegacyNoEvidence: false },
        );
        assert.equal(check.status, 'taken_over');
        const err = new Error(check.reason || 'desktop took over');
        err.pauseKind = 'hub_thread_taken_over';
        err.userTakenOver = true;
        err.takenOverSessionId = 'codex-thr-taken';
        throw err;
      },
    });
    const pausedTakeover = await runnerTakeover.executeWorkflow(runTakeover.id, { forceSkipContextCheck: true });
    assert.equal(pausedTakeover.status, 'paused_for_user');
    assert.equal(pausedTakeover.pauseKind, 'hub_thread_taken_over', 'Real takeover during nudge MUST surface hub_thread_taken_over, never silent break');
    const takenRec = pausedTakeover.spawnedSessions.find((s) => s.sessionId === 'codex-thr-taken');
    assert.equal(takenRec?.userTakenOver, true);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R1-1 & R2-4: Ephemeral read-only AgY review nudge continues the SAME ephemeral session without overwriting bound writable slot', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r11-eph-nudge-'));
  try {
    const rp = makeIsoPaths(base, 'eph-nudge');
    await fs.mkdir(rp.defaultWorkspace, { recursive: true });
    const docPath = path.join(rp.defaultWorkspace, 'spec.md');
    await fs.writeFile(docPath, 'SPEC', 'utf8');
    const store = new ReviewHubStore(rp);

    const run = await store.createRun({
      title: '临时只读会话自动催补复用测试',
      workspacePath: rp.defaultWorkspace,
      extraDocPaths: [docPath],
      participants: {
        reviewer1: normalizeParticipant('reviewer1', {
          label: '评审 1',
          provider: 'agy',
          sessionId: 'orig-writable-agy-slot',
          mode: 'existing',
          defaultWritePolicy: 'read-only',
        }),
        reviewer2: normalizeParticipant('reviewer2', { label: '评审 2', provider: 'agy', defaultWritePolicy: 'read-only' }),
      },
      steps: [
        normalizeStep(
          { id: 'rev', name: '双审', kind: 'parallel_review', participants: ['reviewer1', 'reviewer2'], onPass: 'complete' },
          0,
        ),
      ],
    });

    const r1DispatchedSids = [];
    const runner = new ReviewHubRunner({
      store,
      maxAutoReceiptRepairs: 2,
      runTurn: async ({ role, endpoint, writePolicy }) => {
        if (role === 'reviewer2') {
          return {
            sessionId: 'r2-normal-ok',
            replyText: fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: 'R2 pass' }),
          };
        }
        assert.equal(writePolicy, 'read-only');
        r1DispatchedSids.push(endpoint.sessionId);
        if (r1DispatchedSids.length === 1) {
          return { sessionId: 'ephemeral-ro-sess-77', replyText: '评审完了但忘记输出 JSON' };
        }
        return {
          sessionId: 'ephemeral-ro-sess-77',
          replyText: fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: '临时只读会话续发催补通过' }),
        };
      },
    });

    const done = await runner.executeWorkflow(run.id, {
      forceSkipContextCheck: true,
      useEphemeralReadonlySession: true,
    });
    assert.equal(done.status, 'completed');
    assert.deepEqual(
      r1DispatchedSids,
      [null, 'ephemeral-ro-sess-77'],
      'Turn 1 must spawn fresh ephemeral session and Turn 2 nudge MUST reuse that exact ephemeral sessionId',
    );
    assert.equal(
      done.participants.reviewer1.sessionId,
      'orig-writable-agy-slot',
      'Original bound writable slot sessionId MUST remain untouched',
    );
    const ephRec = done.spawnedSessions.find((s) => s.sessionId === 'ephemeral-ro-sess-77');
    assert.equal(ephRec?.readonlyProfile, true);
    assert.equal(ephRec?.ephemeral, true);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R1-2 & R2-6: Auto-repair uses unified repair-auto-* / receipt_repair ledger, preserves original reply prose, and stop during auto-repair keeps complete_receipt_only button', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r11-repair-ledger-'));
  try {
    const rp = makeIsoPaths(base, 'repair-ledger');
    await fs.mkdir(rp.defaultWorkspace, { recursive: true });
    const store = new ReviewHubStore(rp);

    // Part A: Successful auto-repair preserves original reply prose AND records unified receipt_repair ledger
    const runOk = await store.createRun({
      title: '自动补回执保留原正文测试',
      workspacePath: rp.defaultWorkspace,
      participants: {
        owner: normalizeParticipant('owner', {
          label: '主责 D',
          provider: 'agy',
          sessionId: 'owner-sess-keep',
          defaultWritePolicy: 'workspace-write',
        }),
      },
      steps: [normalizeStep({ id: 'exec1', name: '实施', kind: 'execute', participants: ['owner'] }, 0)],
    });
    let callsA = 0;
    const runnerOk = new ReviewHubRunner({
      store,
      maxAutoReceiptRepairs: 2,
      runTurn: async () => {
        callsA += 1;
        if (callsA === 1) {
          return {
            sessionId: 'owner-sess-keep',
            replyText: 'ORIGINAL_DETAILED_WORK_PROSE_WITH_DOC_REF: docs/spec.md 已更新并验证通过。',
            workCompletedEvidence: true,
          };
        }
        return {
          sessionId: 'eph-repair-a',
          replyText: fenceJson({
            anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: 'ok' },
            needs_user_decision: false,
            summary: '简短补录回执',
          }),
        };
      },
    });
    const doneOk = await runnerOk.executeWorkflow(runOk.id, { forceSkipContextCheck: true });
    assert.equal(doneOk.status, 'completed');
    assert.match(
      doneOk.history[0].replyText,
      /ORIGINAL_DETAILED_WORK_PROSE_WITH_DOC_REF/,
      'History replyText MUST preserve original work reply prose rather than overwriting with 1-line repair reply',
    );
    const attemptsOk = await store.listRunAttempts(runOk.id);
    const repairAtt = attemptsOk.find((a) => a.stepKind === 'receipt_repair');
    assert.ok(repairAtt, 'Auto-repair MUST record stepKind=receipt_repair');
    assert.match(repairAtt.executionId, /^repair-auto-/);
    assert.equal(repairAtt.effectiveWritePolicy, 'read-only');
    assert.equal(isReadonlyReceiptRepairAttempt(repairAtt), true);
    assert.ok(repairAtt.repairedFromAttemptId, 'Auto-repair ledger must reference source attemptId');

    // Part B: Manual stop DURING auto-repair -> _selectBlockedAttemptForPause & completeReceiptOnly MUST select original writable A0!
    const runStop = await store.createRun({
      title: '自动补录期间急停保留仅补回执按钮测试',
      workspacePath: rp.defaultWorkspace,
      participants: {
        owner: normalizeParticipant('owner', {
          label: '主责 D',
          provider: 'agy',
          sessionId: 'owner-sess-stop',
          defaultWritePolicy: 'workspace-write',
        }),
      },
      steps: [normalizeStep({ id: 'exec1', name: '实施', kind: 'execute', participants: ['owner'] }, 0)],
    });
    let callsB = 0;
    const runnerStop = new ReviewHubRunner({
      store,
      maxAutoReceiptRepairs: 2,
      runTurn: async ({ signal, replyFilePath }) => {
        callsB += 1;
        if (callsB === 1) {
          const origReply = 'ORIGINAL_WORK_DONE_BEFORE_STOP';
          if (replyFilePath) {
            await fs.mkdir(path.dirname(replyFilePath), { recursive: true });
            await fs.writeFile(replyFilePath, origReply, 'utf8');
          }
          return {
            sessionId: 'owner-sess-stop',
            replyText: origReply,
            workCompletedEvidence: true,
          };
        }
        // Trigger manual emergency stop while auto-repair sub-attempt is running!
        runnerStop.stopRun(runStop.id);
        assert.equal(signal?.aborted, true);
        throw new Error('ABORTED');
      },
    });
    const stoppedRun = await runnerStop.executeWorkflow(runStop.id, { forceSkipContextCheck: true });
    assert.equal(stoppedRun.status, 'paused_interrupted');
    const attemptsStop = await store.listRunAttempts(runStop.id);
    const origAtt = attemptsStop.find((a) => !isReadonlyReceiptRepairAttempt(a));
    assert.ok(origAtt && origAtt.workCompletedEvidence === true);
    const blocked = runnerStop._selectBlockedAttemptForPause(null, attemptsStop, 'exec1');
    assert.equal(blocked?.attemptId, origAtt.attemptId, 'Selector MUST skip repair-auto-* and return original A0');
    const spec = buildPauseActionSpec(stoppedRun, {
      pauseKind: 'interrupted_writable',
      curStepIdx: 0,
      sourceAttempt: blocked,
      canRerunCurrent: false,
    });
    assert.equal(spec.primaryAction?.action, 'complete_receipt_only', 'Primary pause button MUST remain complete_receipt_only');
    assert.equal(spec.primaryAction?.payloadFlags?.sourceAttemptId, origAtt.attemptId);

    // Calling completeReceiptOnly WITHOUT explicit sourceAttemptId must ALSO pick origAtt (never repair-auto-*)
    const runnerManual = new ReviewHubRunner({
      store,
      runTurn: async () => ({
        sessionId: 'manual-repair-ok',
        replyText: fenceJson({
          anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: 'ok' },
          needs_user_decision: false,
          summary: '手动补录成功',
        }),
      }),
    });
    const repairedManual = await runnerManual.completeReceiptOnly(runStop.id, { autoContinue: false });
    assert.equal(repairedManual.status, 'completed');
    assert.equal(repairedManual.history[0].repairedFromAttemptId, origAtt.attemptId);
    assert.match(repairedManual.history[0].replyText, /ORIGINAL_WORK_DONE_BEFORE_STOP/);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R2-1: Auto-repair feeds original partial receipt into prompt and blocks silently downgrading needs_user_decision or triage decisions', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r11-r21-fidelity-'));
  try {
    const rp = makeIsoPaths(base, 'r21-fidelity');
    await fs.mkdir(rp.defaultWorkspace, { recursive: true });
    const store = new ReviewHubStore(rp);

    // 1. Unit check on shared reconcileRepairedReceiptWithOriginal for triage & execute
    const triConflict = reconcileRepairedReceiptWithOriginal(
      'triage',
      {
        dispositions: [{ issue_id: 'R1-1', action: 'ESCALATE_USER', user_options: ['方案 A', '方案 B'] }],
        needs_user_decision: true,
        decision_questions: ['请选择方案'],
      },
      {
        dispositions: [{ issue_id: 'R1-1', action: 'ACCEPT_FIX', reason: 'override' }],
        needs_user_decision: false,
        decision_questions: [],
        anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true },
        summary: 'ok',
      },
    );
    assert.equal(triConflict.ok, false);
    assert.ok(triConflict.errors.length >= 2);

    // 2. End-to-end negative: execute wrote resultFile with needs_user_decision=true (missing anti_patch_self_check),
    // chat reply only says "回执已落盘"; repair model tries returning needs_user_decision=false -> MUST NOT complete!
    const runReject = await store.createRun({
      title: '原回执待确认项防丢失-冲突阻断',
      workspacePath: rp.defaultWorkspace,
      participants: {
        owner: normalizeParticipant('owner', {
          label: 'A',
          provider: 'agy',
          sessionId: 'impl-1',
          defaultWritePolicy: 'workspace-write',
        }),
      },
      steps: [normalizeStep({ id: 'exec1', name: '实施', kind: 'execute', participants: ['owner'] }, 0)],
    });
    let calls1 = 0;
    let sawOriginalQuestionInPrompt = false;
    const runnerReject = new ReviewHubRunner({
      store,
      maxAutoReceiptRepairs: 2,
      runTurn: async ({ resultFilePath, promptText }) => {
        calls1 += 1;
        if (calls1 === 1) {
          await writeJsonAtomic(resultFilePath, {
            needs_user_decision: true,
            decision_questions: ['是否允许替换旧配置格式？'],
            summary: '主体已完成，需确认旧配置格式',
          });
          return { sessionId: 'impl-1', replyText: '回执已落盘', workCompletedEvidence: true };
        }
        if (promptText.includes('是否允许替换旧配置格式？')) sawOriginalQuestionInPrompt = true;
        // Bad repair tries to downgrade needs_user_decision -> false!
        return {
          sessionId: `eph-bad-${calls1}`,
          replyText: fenceJson({
            anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: 'ok' },
            needs_user_decision: false,
            decision_questions: [],
            summary: '误降级为无需确认',
          }),
        };
      },
    });
    const resReject = await runnerReject.executeWorkflow(runReject.id, { forceSkipContextCheck: true });
    assert.equal(sawOriginalQuestionInPrompt, true, 'Repair prompt MUST receive original partial receipt questions');
    assert.equal(resReject.status, 'paused_for_user', 'Downgrading needs_user_decision=true MUST NOT complete the run');
    assert.equal(resReject.pauseKind, 'invalid_receipt_writable');

    // 3. End-to-end positive: repair keeps needs_user_decision=true & original question -> pauses as execute_needs_user_decision!
    const runKeep = await store.createRun({
      title: '原回执待确认项防丢失-保留成功',
      workspacePath: rp.defaultWorkspace,
      participants: {
        owner: normalizeParticipant('owner', {
          label: 'A',
          provider: 'agy',
          sessionId: 'impl-2',
          defaultWritePolicy: 'workspace-write',
        }),
      },
      steps: [normalizeStep({ id: 'exec1', name: '实施', kind: 'execute', participants: ['owner'] }, 0)],
    });
    let calls2 = 0;
    const runnerKeep = new ReviewHubRunner({
      store,
      maxAutoReceiptRepairs: 2,
      runTurn: async ({ resultFilePath }) => {
        calls2 += 1;
        if (calls2 === 1) {
          await writeJsonAtomic(resultFilePath, {
            needs_user_decision: true,
            decision_questions: ['是否允许替换旧配置格式？'],
            summary: '主体已完成，需确认旧配置格式',
          });
          return { sessionId: 'impl-2', replyText: '回执已落盘', workCompletedEvidence: true };
        }
        return {
          sessionId: 'eph-good-1',
          replyText: fenceJson({
            anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: 'ok' },
            needs_user_decision: true,
            decision_questions: ['是否允许替换旧配置格式？'],
            summary: '主体已完成，需确认旧配置格式',
          }),
        };
      },
    });
    const resKeep = await runnerKeep.executeWorkflow(runKeep.id, { forceSkipContextCheck: true });
    assert.equal(resKeep.status, 'paused_for_user');
    assert.equal(resKeep.pauseKind, 'execute_needs_user_decision');
    assert.match(resKeep.pauseDetails || '', /是否允许替换旧配置格式？/);
    assert.deepEqual(resKeep.history[0]?.parsed?.decision_questions, ['是否允许替换旧配置格式？']);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R2-2: Unverified/still-running writable AgY turn MUST skip auto-repair and never settle run to completed', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r11-r22-unverified-'));
  try {
    const rp = makeIsoPaths(base, 'r22-unverified', {
      agyClient: {
        callService: async (method) => {
          if (method === 'GetConversation') {
            return { ok: true, data: { state: 'RUN_STATE_RUNNING' } };
          }
          return { ok: true, data: {} };
        },
      },
    });
    await fs.mkdir(rp.defaultWorkspace, { recursive: true });
    const store = new ReviewHubStore(rp);

    const run = await store.createRun({
      title: 'R2-2 未证实停机不得自动补录结案',
      workspacePath: rp.defaultWorkspace,
      participants: {
        owner: normalizeParticipant('owner', {
          label: '主责 D',
          provider: 'agy',
          sessionId: 'agy-still-running-1',
          defaultWritePolicy: 'workspace-write',
        }),
      },
      steps: [normalizeStep({ id: 'exec1', name: '实施', kind: 'execute', participants: ['owner'] }, 0)],
    });

    let turnCalls = 0;
    const runner = new ReviewHubRunner({
      store,
      maxAutoReceiptRepairs: 2,
      runTurn: async ({ onAttemptState }) => {
        turnCalls += 1;
        await onAttemptState?.({
          deliveryState: 'running',
          executionStopState: 'still_running',
          sessionId: 'agy-still-running-1',
        });
        await onAttemptState?.({
          deliveryState: 'terminal',
          workCompletedEvidence: true,
          sessionId: 'agy-still-running-1',
        });
        // Malformed receipt (missing anti_patch_self_check) while AgY LS still reports RUN_STATE_RUNNING!
        return {
          sessionId: 'agy-still-running-1',
          workCompletedEvidence: true,
          replyText: fenceJson({ needs_user_decision: false, summary: '缺自检字段' }),
        };
      },
    });

    const out = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
    assert.equal(turnCalls, 1, 'Auto-repair MUST NOT run when source attempt executionStopState is unverified');
    assert.equal(out.status, 'paused_for_user');
    assert.equal(out.pauseKind, 'invalid_receipt_writable');
    assert.equal(out.history.length, 0);
    const attempts = await store.listRunAttempts(run.id);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].executionStopState, 'unverified');
    assert.equal(attempts[0].settlementState, 'unsettled');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R2-3: Empty-workspace drafts are allowed, writable step dispatch pauses with workspace_required, and Codex workspace-write refuses process.cwd() fallback', async () => {
  const prevWsEnv = process.env.REVIEW_HUB_DEFAULT_WORKSPACE;
  delete process.env.REVIEW_HUB_DEFAULT_WORKSPACE;
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r11-r23-empty-ws-'));
  try {
    const rpEmpty = createRuntimePaths({
      stateDir: path.join(base, 'state'),
      defaultWorkspace: '',
      defaultProjectId: '',
      isolated: true,
    });
    const store = new ReviewHubStore(rpEmpty);

    // 1. Draft with empty workspacePath is allowed
    const run = await store.createRun({
      title: '空工作区草案',
      workspacePath: '',
      participants: {
        impl: normalizeParticipant('impl', {
          label: 'Codex 实施',
          provider: 'codex',
          defaultWritePolicy: 'workspace-write',
        }),
      },
      steps: [normalizeStep({ id: 'exec1', name: '实施', kind: 'execute', participants: ['impl'] }, 0)],
    });
    assert.equal(run.workspacePath, '');

    // 2. Direct Codex writable turn option resolution MUST refuse empty workspace (never process.cwd()!)
    await assert.rejects(
      () => resolveCodexTurnOptions(run.participants.impl, 'workspace-write', { workspacePath: '', runtimePaths: rpEmpty }),
      (err) => err?.code === 'WORKSPACE_REQUIRED' && err?.pauseKind === 'workspace_required',
    );

    // 3. Starting workflow pauses cleanly BEFORE dispatch with pauseKind=workspace_required
    let turnCalls = 0;
    let capturedWs = '';
    const runner = new ReviewHubRunner({
      store,
      runTurn: async ({ workspacePath }) => {
        turnCalls += 1;
        capturedWs = workspacePath;
        return {
          sessionId: 'codex-ws-ok',
          replyText: fenceJson({
            anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: 'ok' },
            needs_user_decision: false,
            summary: 'ok',
          }),
        };
      },
    });
    const paused = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
    assert.equal(paused.status, 'paused_for_user');
    assert.equal(paused.pauseKind, 'workspace_required');
    assert.equal(turnCalls, 0, 'Writable step with empty workspace MUST NOT dispatch');

    // 4. After user configures workspacePath, resuming dispatches cleanly with matching writableRoots!
    const realWs = path.join(base, 'real-project');
    await fs.mkdir(realWs, { recursive: true });
    await store.mutateRun(run.id, (cur) => applyRunPatch(cur, { workspacePath: realWs }));
    const opts = await resolveCodexTurnOptions(run.participants.impl, 'workspace-write', {
      workspacePath: realWs,
      runtimePaths: rpEmpty,
    });
    assert.deepEqual(opts.sandboxPolicy.writableRoots, [normalizeWorkspacePath(realWs)]);
    const completed = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
    assert.equal(completed.status, 'completed');
    assert.equal(turnCalls, 1);
    assert.equal(capturedWs, normalizeWorkspacePath(realWs));
  } finally {
    if (prevWsEnv !== undefined) process.env.REVIEW_HUB_DEFAULT_WORKSPACE = prevWsEnv;
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R1-3 & R2-7: External settings.json defaultWorkspace & defaultProjectId unify resolveConversationWorkspace, createRun host binding, and cleanup preview', async () => {
  const prevWsEnv = process.env.REVIEW_HUB_DEFAULT_WORKSPACE;
  const prevPidEnv = process.env.REVIEW_HUB_PROJECT_ID;
  delete process.env.REVIEW_HUB_DEFAULT_WORKSPACE;
  delete process.env.REVIEW_HUB_PROJECT_ID;
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r11-settings-'));
  try {
    const extWs = path.join(base, 'external-proj-ws');
    await fs.mkdir(path.join(extWs, '_local', 'review-hub', 'rh-20261203-abcdef'), { recursive: true });
    await fs.writeFile(path.join(extWs, '_local', 'review-hub', 'rh-20261203-abcdef', 'note.txt'), 'orphan', 'utf8');

    const rp = createRuntimePaths({
      stateDir: path.join(base, 'state'),
      contextMeterStateDir: path.join(base, 'cm-state'),
      defaultWorkspace: '',
      defaultProjectId: '',
      isolated: true,
    });

    await writeJsonAtomic(rp.settingsPath, {
      defaultWorkspace: extWs,
      defaultProjectId: 'proj-ext-99',
    });
    await writeJsonAtomic(rp.lsCachePath, {
      fetchedAt: Date.now(),
      conversations: {
        'conv-host-proj-only': {
          id: 'conv-host-proj-only',
          title: '宿主对话',
          projectId: 'proj-ext-99',
          workspacePaths: [],
        },
      },
    });

    assert.equal(await resolveDefaultProjectId(rp), 'proj-ext-99');
    assert.equal(await resolveDefaultWorkspace(rp), normalizeWorkspacePath(extWs));

    // R2-7: resolveConversationWorkspace MUST honor settings.json mapping and auto-bind host in createRun
    const resolvedHostWs = await resolveConversationWorkspace('conv-host-proj-only', rp, { bypassCache: true });
    assert.equal(resolvedHostWs, normalizeWorkspacePath(extWs));

    const store = new ReviewHubStore(rp);
    const created = await store.createRun(
      { title: '外置映射自动绑定测试' },
      { currentConversationId: 'conv-host-proj-only' },
    );
    assert.equal(created.workspacePath, normalizeWorkspacePath(extWs));
    assert.equal(created.participants.designer.sessionId, 'conv-host-proj-only');

    // R1-3: scanCleanupCandidates without explicit workspacePath MUST read settings.json defaultWorkspace
    const preview = await scanCleanupCandidates({
      store,
      workspacePath: '',
      runtimePaths: rp,
    });
    assert.ok(
      preview.orphanArtifacts.some((o) => o.runId === 'rh-20261203-abcdef'),
      'Cleanup preview without explicit workspacePath MUST scan settings.json defaultWorkspace',
    );
  } finally {
    if (prevWsEnv !== undefined) process.env.REVIEW_HUB_DEFAULT_WORKSPACE = prevWsEnv;
    if (prevPidEnv !== undefined) process.env.REVIEW_HUB_PROJECT_ID = prevPidEnv;
    await fs.rm(base, { recursive: true, force: true });
  }
});
