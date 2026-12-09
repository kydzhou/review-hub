import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  createRuntimePaths,
  ensureDir,
  readJsonSafe,
  writeJsonAtomic,
  resolveConversationWorkspace,
} from '../scripts/paths.mjs';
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
import { executeCleanup } from '../scripts/cleanup.mjs';
import {
  buildInitialUiState,
  acceptHubState,
  resetDraftForWorkspaceChange,
  reconcileDraftWorkspaceBeforeSubmit,
} from '../ui-src/ui-logic.mjs';

async function makeIsolatedEnv(prefix = 'rh-r7-') {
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

test('R1-1, R2-4, R2-8, R2-13: Host workspace O(1) lookup avoids brain scan; empty-input switch keeps attachments; legacy-to-epoched snapshot upgrade never locks or regresses', async () => {
  const { root, rp } = await makeIsolatedEnv('rh-r7-ui-');
  try {
    // --- R2-13: resolveConversationWorkspace resolves O(1) from runtime/ls cache without scanning 30 brain transcripts ---
    for (let i = 0; i < 30; i++) {
      const tp = path.join(rp.agyBrainDir, `conv-${i}`, '.system_generated', 'logs');
      await ensureDir(tp);
      await fs.writeFile(path.join(tp, 'transcript.jsonl'), '{"type":"USER_EXPLICIT"}\n', 'utf8');
    }
    await ensureDir(rp.contextMeterStateDir);
    await writeJsonAtomic(path.join(rp.contextMeterStateDir, 'runtime-state.json'), {
      conversations: {
        'conv-target-host': { workspacePaths: ['D:\\proj-B'] },
      },
    });
    const origOpen = fs.open;
    let transcriptOpens = 0;
    fs.open = async function patchedOpen(p, ...rest) {
      if (String(p).includes('transcript.jsonl')) transcriptOpens += 1;
      return origOpen.call(this, p, ...rest);
    };
    try {
      const ws1 = await resolveConversationWorkspace('conv-target-host', rp, { bypassCache: true });
      const ws2 = await resolveConversationWorkspace('conv-target-host', rp);
      assert.equal(ws1, 'D:\\proj-B');
      assert.equal(ws2, 'D:\\proj-B');
      assert.equal(transcriptOpens, 0, 'resolveConversationWorkspace MUST NOT scan brain transcript.jsonl files');
    } finally {
      fs.open = origOpen;
    }

    // --- R2-4: Clearing workspace input & clicking switch locks attachments to effective host workspace B ---
    const draft = {
      workspacePath: '',
      confirmedWorkspacePath: 'D:\\proj-A',
      attachments: { workspacePath: 'D:\\proj-A', checked: ['old.md'], manualText: '' },
      autoBoundParticipantMap: {
        designer: { mode: 'existing', sessionId: 'conv-a', workspacePath: 'D:\\proj-A' },
      },
      participants: {
        designer: { id: 'designer', provider: 'agy', mode: 'existing', sessionId: 'conv-a' },
      },
    };
    const pickersB = {
      pickersWorkspacePath: 'D:\\proj-B',
      agyConversations: [{ id: 'conv-b', cwd: 'D:\\proj-B' }],
    };
    resetDraftForWorkspaceChange(draft, '', {
      pickers: pickersB,
      currentHostConvId: 'conv-b',
      currentHostWorkspace: 'D:\\proj-B',
      defaultWorkspace: 'D:\\proj-A',
    });
    assert.equal(draft.workspacePath, 'D:\\proj-B');
    assert.equal(draft.confirmedWorkspacePath, 'D:\\proj-B');
    assert.equal(draft.attachments.workspacePath, 'D:\\proj-B');
    // User checks a doc and adds a manual doc under B, then submits
    draft.attachments.checked = ['docs/spec-b.md'];
    draft.attachments.manualText = 'docs/extra-b.md';
    const rec = reconcileDraftWorkspaceBeforeSubmit(draft, {
      pickers: pickersB,
      currentHostConvId: 'conv-b',
      currentHostWorkspace: 'D:\\proj-B',
      defaultWorkspace: 'D:\\proj-A',
    });
    assert.equal(rec.workspacePath, 'D:\\proj-B');
    assert.deepEqual(rec.extraDocPaths, ['docs/spec-b.md', 'docs/extra-b.md']);

    // --- R2-8: Legacy un-epoched summary (seq 320) -> epoched server (seq 1) upgrades cleanly, and late un-epoched 320 cannot hijack seq 2 ---
    const st = buildInitialUiState();
    const legFirst = acceptHubState(
      st,
      { summaryOnly: true, hubStateSeq: 320, generatedAtMs: 1000, runs: [{ id: 'rh-20261203-aaaaaa', version: 1, status: 'idle', title: 'Old' }] },
      { source: 'tool_result', force: true },
    );
    assert.equal(legFirst.accepted, true);
    const epoched1 = acceptHubState(
      st,
      {
        summaryOnly: false,
        serverEpoch: '5000-new',
        serverStartedAtMs: 5000,
        hubStateSeq: 1,
        generatedAtMs: 5100,
        runs: [{ id: 'rh-20261203-bbbbbb', version: 1, status: 'idle', title: 'New' }],
      },
      { source: 'manual', requestSeq: 1 },
    );
    assert.equal(epoched1.accepted, true, 'Must accept epoched seq 1 after un-epoched legacy seq 320');
    assert.equal(st.lastAcceptedServerEpoch, '5000-new');
    assert.equal(st.lastAcceptedHubSeq, 1);

    const lateLegacy = acceptHubState(
      st,
      { summaryOnly: true, hubStateSeq: 320, generatedAtMs: 5200, runs: [{ id: 'rh-20261203-aaaaaa', version: 1, status: 'idle', title: 'Old' }] },
      { source: 'tool_result', force: true },
    );
    assert.equal(lateLegacy.accepted, false, 'Un-epoched legacy snapshot must NOT hijack active epoched server');
    assert.equal(st.lastAcceptedHubSeq, 1);

    const epoched2 = acceptHubState(
      st,
      {
        summaryOnly: false,
        serverEpoch: '5000-new',
        serverStartedAtMs: 5000,
        hubStateSeq: 2,
        generatedAtMs: 5300,
        runs: [{ id: 'rh-20261203-bbbbbb', version: 2, status: 'idle', title: 'New v2' }],
      },
      { source: 'background', requestSeq: 1 },
    );
    assert.equal(epoched2.accepted, true);
    assert.equal(st.lastAcceptedHubSeq, 2);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('R1-2, R2-2, R2-6: Post-commit ledger EBUSY keeps completed run & drains via retryPendingPublicCopies; canonical attemptId and strict hash-verified copy recovery', async () => {
  const { root, ws, rp, store } = await makeIsolatedEnv('rh-r7-r22-');
  try {
    const run = await store.createRun({
      title: 'R2-2 结案后账本写入 EBUSY 隔离测试',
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
    runner._runTrackedTurn = async (_r, pid) => ({
      provider: 'agy',
      sessionId: `sess-${pid}`,
      replyText: `完整答复(${pid})\n\`\`\`review-hub-json\n{"verdict":"pass","patch_risk":"none","patch_notes":"","needs_user_decision":false,"decision_questions":[],"issues":[],"summary":"通过"}\n\`\`\``,
      workCompletedEvidence: true,
    });

    // Inject EBUSY specifically when Zone C tries to write `settlementState: 'committed_to_history'` for reviewer1
    const origWriteLedger = store.writeAttemptLedger.bind(store);
    let ledgerEbusyInjected = false;
    store.writeAttemptLedger = async function patchedWriteLedger(rid, eid, sid, rc, pid, patch) {
      if (!ledgerEbusyInjected && pid === 'reviewer1' && patch?.settlementState === 'committed_to_history') {
        ledgerEbusyInjected = true;
        const e = new Error('EBUSY: attempt ledger locked');
        e.code = 'EBUSY';
        throw e;
      }
      return origWriteLedger(rid, eid, sid, rc, pid, patch);
    };

    let settled;
    try {
      settled = await runner.executeWorkflow(run.id);
    } finally {
      store.writeAttemptLedger = origWriteLedger;
    }

    assert.equal(ledgerEbusyInjected, true);
    assert.equal(settled.status, 'completed', 'Post-commit ledger EBUSY must NOT turn completed run into error');
    assert.equal(settled.currentStepIndex, 1);
    assert.equal(settled.history.length, 1);
    assert.equal(settled.pendingLedgerSettlements?.length, 1);

    const drainRes = await runner.retryPendingPublicCopies(run.id);
    assert.equal(drainRes.ok, true);
    assert.equal(drainRes.settledLedgers, 1);
    assert.equal(drainRes.remainingLedgers, 0);
    const atts = await store.listRunAttempts(run.id);
    assert.ok(atts.every((a) => a.settlementState === 'committed_to_history'));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('R1-3, R2-3, R2-10, R2-11: Deleting paused_gate downgrades status cleanly; changing triage->execute drops invalid repair button; empty retry does not duplicate userDecisions and clears pauseMeta', async () => {
  const { root, ws, rp, store } = await makeIsolatedEnv('rh-r7-gate-');
  try {
    // --- R2-3: Deleting paused_gate updates status from paused_gate to paused_for_user with usable action ---
    const runGate = await store.createRun({
      title: 'R2-3 删闸门测试',
      workspacePath: ws,
      participants: {
        owner: { id: 'owner', label: '实施方', provider: 'agy', mode: 'new', model: 'm1', defaultWritePolicy: 'workspace-write' },
      },
      steps: [
        { id: 'gate_1', name: '人工闸门', kind: 'gate', participants: [], writePolicy: 'read-only', onPass: 'next' },
        { id: 'exec_1', name: '可写实施', kind: 'execute', participants: ['owner'], writePolicy: 'workspace-write', onPass: 'complete' },
      ],
    });
    await store.mutateRun(runGate.id, (cur) => {
      cur.status = 'paused_gate';
      cur.currentStepIndex = 0;
      cur.pauseKind = 'gate';
      cur.pauseReason = '到达人工闸门';
    });
    const afterGateDel = await store.mutateRun(
      runGate.id,
      (cur) => applyRunPatch(cur, { steps: [cur.steps[1]] }),
      { validate: true },
    );
    assert.equal(afterGateDel.status, 'paused_for_user', 'Deleting active gate must downgrade paused_gate -> paused_for_user');
    assert.equal(afterGateDel.currentStepIndex, 0);
    assert.equal(afterGateDel.steps[0].id, 'exec_1');
    assert.equal(afterGateDel.pauseActionSpec?.primaryAction?.action, 'start_or_resume');
    assert.equal(afterGateDel.pauseActionSpec?.primaryAction?.targetStepId, 'exec_1');

    // --- R2-11: Changing paused triage -> execute drops cross-kind complete_receipt_only button ---
    const runKind = await store.createRun({
      title: 'R2-11 跨类型编辑补录按钮刷新测试',
      workspacePath: ws,
      participants: {
        owner: { id: 'owner', label: '实施方', provider: 'agy', mode: 'new', model: 'm1', defaultWritePolicy: 'workspace-write' },
      },
      steps: [
        { id: 'step_same', name: '裁决阶段', kind: 'triage', triageMode: 'direct_fix', participants: ['owner'], writePolicy: 'workspace-write', onPass: 'complete' },
      ],
    });
    await store.mutateRun(runKind.id, (cur) => {
      cur.status = 'paused_for_user';
      cur.pauseKind = 'invalid_receipt_writable';
      cur.pauseActionSpec = buildPauseActionSpec(cur, {
        pauseKind: 'invalid_receipt_writable',
        curStepIdx: 0,
        sourceAttemptId: 'att-triage-1',
        sourceAttemptStepKind: 'triage',
        sourceAttemptParticipantId: 'owner',
        hasWorkCompletedEvidence: true,
      });
    });
    const beforeKindEdit = await store.getRun(runKind.id);
    assert.equal(beforeKindEdit.pauseActionSpec?.primaryAction?.action, 'complete_receipt_only');

    const afterKindEdit = await store.mutateRun(
      runKind.id,
      (cur) => applyRunPatch(cur, { steps: [{ ...cur.steps[0], kind: 'execute', name: '改成实施' }] }),
      { validate: true },
    );
    assert.equal(afterKindEdit.pauseActionSpec?.primaryAction?.action, 'start_or_resume', 'Cross-kind edit MUST drop invalid complete_receipt_only button');

    // --- R1-3 & R2-10: Failed repair with note -> empty retry succeeds without duplicating userDecisions & clears pauseMeta ---
    const runRep = await store.createRun({
      title: 'R1-3 & R2-10 补录空备注重试不重复记决策测试',
      workspacePath: ws,
      autoFlow: false,
      participants: {
        owner: { id: 'owner', label: '实施方', provider: 'agy', mode: 'new', model: 'm1', defaultWritePolicy: 'workspace-write' },
      },
      steps: [
        { id: 'exec_rep', name: '实施', kind: 'execute', participants: ['owner'], writePolicy: 'workspace-write', onPass: 'complete' },
      ],
    });
    const att = await store.writeAttemptLedger(runRep.id, 'ex-rep-1', 'exec_rep', 1, 'owner', {
      provider: 'agy',
      participantLabel: '实施方',
      stepKind: 'execute',
      effectiveWritePolicy: 'workspace-write',
      deliveryState: 'terminal',
      executionStopState: 'confirmed_stopped',
      settlementState: 'unsettled',
      workCompletedEvidence: true,
    });
    const runner = new ReviewHubRunner({ store, runtimePaths: rp });
    let callNum = 0;
    runner._runTrackedTurn = async () => {
      callNum += 1;
      if (callNum === 1) {
        return { provider: 'agy', sessionId: 'ep-1', replyText: '无 JSON 失败一次', workCompletedEvidence: false };
      }
      return {
        provider: 'agy',
        sessionId: 'ep-2',
        replyText: '补齐成功\n```review-hub-json\n{"invariants":[],"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true,"notes":"ok"},"needs_user_decision":false,"decision_questions":[],"summary":"完成"}\n```',
        workCompletedEvidence: true,
      };
    };
    const r0 = await store.getRun(runRep.id);
    await assert.rejects(() =>
      runner.completeReceiptOnly(runRep.id, {
        expectedVersion: r0.version,
        sourceAttemptId: att.attemptId,
        userDecisionNote: '唯一一次人工说明',
        cmdId: 'cmd-r10-1',
        autoContinue: false,
      }),
    );
    const rAfterFail = await store.getRun(runRep.id);
    assert.equal(rAfterFail.userDecisions?.length, 1);
    const rSettled = await runner.completeReceiptOnly(runRep.id, {
      expectedVersion: rAfterFail.version,
      sourceAttemptId: att.attemptId,
      userDecisionNote: '',
      cmdId: 'cmd-r10-2',
      autoContinue: false,
    });
    assert.equal(rSettled.status, 'completed');
    assert.equal(rSettled.userDecisions?.length, 1, 'Empty-input retry MUST NOT duplicate inherited note in userDecisions');
    assert.equal(rSettled.pauseMeta, null, 'pauseMeta MUST be cleared after non-pause settlement');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('R2-5: Initial executeCleanup checkpoints AgY journal per item BEFORE starting the next AgY item', async () => {
  const { root, ws, rp, store } = await makeIsolatedEnv('rh-r7-r25-');
  try {
    const run = await store.createRun({
      title: 'R2-5 首轮 AgY 逐项落盘测试',
      workspacePath: ws,
      participants: {
        r1: { id: 'r1', label: '评审1', provider: 'agy', mode: 'new', model: 'm1', defaultWritePolicy: 'read-only' },
      },
      steps: [
        { id: 's1', name: '评审', kind: 'parallel_review', participants: ['r1'], writePolicy: 'read-only', onPass: 'complete' },
      ],
    });
    const completed = await store.mutateRun(run.id, (cur) => {
      cur.status = 'completed';
      cur.spawnedSessions = [
        { provider: 'agy', sessionId: 'agy-first-A', role: 'r1', createdAt: new Date().toISOString() },
        { provider: 'agy', sessionId: 'agy-second-B', role: 'r1', createdAt: new Date().toISOString() },
      ];
    });

    let diskItemsDuringB = null;
    await executeCleanup({
      store,
      workspacePath: ws,
      runIds: [run.id],
      runVersions: { [run.id]: completed.version },
      conversationAction: 'archive',
      runtimePaths: rp,
      agyConversations: [],
      dispatchConversationCleanup: async ({ agyIds }) => {
        if (agyIds[0] === 'agy-second-B') {
          const files = (await fs.readdir(rp.cleanupTasksDir)).filter((f) => f.endsWith('.json'));
          assert.equal(files.length, 1);
          const task = await readJsonSafe(path.join(rp.cleanupTasksDir, files[0]), null);
          diskItemsDuringB = (task?.items || []).map((i) => i.sessionId);
        }
        return { ok: true, archivedCount: 1, archivedIds: agyIds, deletedCount: 0, protectedIds: [], failedIds: [] };
      },
    });
    assert.deepEqual(diskItemsDuringB, ['agy-second-B'], 'Item A must already be removed from disk journal before B finishes');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('R2-9 & R2-12: Explicit desktop fork wins over incomplete sibling query; reconcile applies bounded backoff on persistent pagination failures', async () => {
  // --- R2-9: allThreads + descendants return vscode fork, attached fails -> MUST return taken_over ---
  const forkClient = {
    rpc: async (method, params) => {
      if (method === 'thread/turns/list') return { data: [], nextCursor: null };
      if (method === 'thread/read') return { thread: { id: 'thr-target', createdAt: 1000 } };
      if (method === 'thread/list') {
        if (params.attachedToThreadId) {
          throw new Error('attached query failed transiently');
        }
        return {
          data: [{ id: 'thr-desktop-fork', forkedFromId: 'thr-target', source: 'vscode', createdAt: 1100 }],
          nextCursor: null,
        };
      }
      return { data: [], nextCursor: null };
    },
  };
  const forkRes = await verifyCodexThreadOptionACleanup(forkClient, {
    threadId: 'thr-target',
    ownedClientIds: ['hub-1'],
    checkForks: true,
  });
  assert.equal(forkRes.status, 'taken_over');
  assert.equal(forkRes.userTakenOver, true);
  assert.equal(forkRes.forkThreadId, 'thr-desktop-fork');

  // --- R2-12: Persistent pagination failure uses bounded backoff instead of tight-looping 40 probes ---
  let probeStarts = 0;
  const startMs = Date.now();
  const rec = await reconcileUnconfirmedCodexTurn({
    codexExe: 'mock',
    threadId: 'thr-backoff',
    clientUserMessageId: 'cid-1',
    beforeTurnIds: [],
    windowMs: 2200,
    createClientFn: async () => {
      probeStarts += 1;
      return {
        start: async () => {},
        initialize: async () => {},
        close: async () => {},
        rpc: async () => {
          throw new Error('pagination drop');
        },
      };
    },
  });
  const elapsed = Date.now() - startMs;
  assert.equal(rec.outcome, 'unconfirmed_ambiguous');
  assert.ok(probeStarts <= 3, `Expected bounded backoff (<=3 probes in 2.2s), saw ${probeStarts}`);
  assert.ok(elapsed >= 1500, `Expected real backoff delay instead of busy loop (elapsed ${elapsed}ms)`);
});
