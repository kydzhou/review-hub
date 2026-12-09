import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {
  DEFAULT_WORKSPACE,
  DEFAULT_PROJECT_ID,
  createRuntimePaths,
  resolveDefaultWorkspace,
  resolveDefaultProjectId,
  writeJsonAtomic,
} from '../scripts/paths.mjs';
import {
  ReviewHubStore,
  ReviewHubRunner,
  normalizeParticipant,
  normalizeStep,
  validateStructuredReceipt,
  markRunAsInterrupted,
} from '../scripts/engine.mjs';
import { probeCodexTurnTerminalState } from '../scripts/providers/codex-lineage.mjs';
import { runAgyTurn } from '../scripts/providers/agy-provider.mjs';
import {
  buildInvariantsAnchor,
  buildParallelReviewPrompt,
  buildTriageStepPrompt,
  buildExecuteStepPrompt,
  buildPreCompactSyncPrompt,
} from '../scripts/prompts.mjs';
import { resolveProjectMatchedConversationClient } from '../ui-src/ui-logic.mjs';

function makeIsoPaths(base, name) {
  const root = path.join(base, name);
  return createRuntimePaths({
    stateDir: path.join(root, 'state'),
    agyDataDir: path.join(root, 'agy'),
    codexHomeDir: path.join(root, 'codex'),
    defaultWorkspace: path.join(root, 'ws'),
    isolated: true,
  });
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function fenceJson(obj) {
  return `大白话简报。\n\`\`\`review-hub-json\n${JSON.stringify(obj, null, 2)}\n\`\`\``;
}

test('R1-1 & R2-4: probeCodexTurnTerminalState unifies exec SHA-256 verification for BOTH known and null turnId and rejects tampered threads', async () => {
  const replyText = fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: 'ok' });
  const expectedSha = sha256Hex(replyText);

  const makeProbe = ({ turns, items }) => ({
    rpc: async (method) => {
      if (method === 'thread/read') return { thread: { id: 'th-exec-1', source: 'exec' } };
      if (method === 'thread/turns/list') return { data: turns, nextCursor: null };
      if (method === 'thread/items/list') return { data: items.map((it) => ({ item: it })), nextCursor: null };
      throw new Error(`unexpected rpc ${method}`);
    },
    close: async () => {},
  });

  // 1. Primary path: captured `turnId: 'turn-exec-only'` WITH non-empty `clientUserMessageId` (exec never echoes clientId!)
  const probeKnown = makeProbe({
    turns: [{ id: 'turn-exec-only', status: 'completed' }],
    items: [
      { type: 'userMessage', text: 'review prompt without clientId' },
      { type: 'agentMessage', phase: 'final_answer', text: replyText },
    ],
  });
  const resKnown = await probeCodexTurnTerminalState({
    client: probeKnown,
    threadId: 'th-exec-1',
    turnId: 'turn-exec-only',
    clientUserMessageId: 'nonce-attempt-123',
    beforeTurnIds: [],
    expectedReplySha256: expectedSha,
    allowExecSingleTurnMatch: true,
  });
  assert.equal(resKnown.provenTerminal, true);
  assert.equal(resKnown.foreignUserMessage, false);
  assert.equal(resKnown.turnId, 'turn-exec-only');
  assert.equal(resKnown.replyText, replyText);

  // 2. Fallback path: `turnId: null` produces identical positive recovery
  const resNull = await probeCodexTurnTerminalState({
    client: probeKnown,
    threadId: 'th-exec-1',
    turnId: null,
    clientUserMessageId: 'nonce-attempt-123',
    beforeTurnIds: [],
    expectedReplySha256: expectedSha,
    allowExecSingleTurnMatch: true,
  });
  assert.equal(resNull.provenTerminal, true);
  assert.equal(resNull.foreignUserMessage, false);
  assert.equal(resNull.replyText, replyText);

  // 3. Negative: extra foreign userMessage inside the known exec turn MUST be rejected
  const probeForeignMsg = makeProbe({
    turns: [{ id: 'turn-exec-only', status: 'completed' }],
    items: [
      { type: 'userMessage', text: 'prompt 1' },
      { type: 'userMessage', text: 'injected human prompt 2' },
      { type: 'agentMessage', phase: 'final_answer', text: replyText },
    ],
  });
  const resForeignMsg = await probeCodexTurnTerminalState({
    client: probeForeignMsg,
    threadId: 'th-exec-1',
    turnId: 'turn-exec-only',
    clientUserMessageId: 'nonce-attempt-123',
    beforeTurnIds: [],
    expectedReplySha256: expectedSha,
    allowExecSingleTurnMatch: true,
  });
  assert.equal(resForeignMsg.foreignUserMessage, true);
  assert.equal(resForeignMsg.replyText, '');

  // 4. Known official turnId still identifies the original reply after subsequent resumes.
  const probeExtraTurn = makeProbe({
    turns: [
      { id: 'turn-exec-only', status: 'completed' },
      { id: 'turn-foreign-2', status: 'completed' },
    ],
    items: [
      { type: 'userMessage', text: 'prompt 1' },
      { type: 'agentMessage', phase: 'final_answer', text: replyText },
    ],
  });
  const resExtraTurn = await probeCodexTurnTerminalState({
    client: probeExtraTurn,
    threadId: 'th-exec-1',
    turnId: 'turn-exec-only',
    clientUserMessageId: 'nonce-attempt-123',
    beforeTurnIds: [],
    expectedReplySha256: expectedSha,
    allowExecSingleTurnMatch: true,
  });
  assert.equal(resExtraTurn.foreignUserMessage, false);
  assert.equal(resExtraTurn.replyText, replyText);

  // Without an official turnId, multiple new candidates must remain ambiguous.
  const resAmbiguous = await probeCodexTurnTerminalState({
    client: probeExtraTurn,
    threadId: 'th-exec-1',
    beforeTurnIds: [],
    expectedReplySha256: expectedSha,
    allowExecSingleTurnMatch: true,
  });
  assert.equal(resAmbiguous.foreignUserMessage, true);
  assert.equal(resAmbiguous.reason, 'exec_extra_turns');
  assert.equal(resAmbiguous.replyText, '');

  const resWrongHash = await probeCodexTurnTerminalState({
    client: probeKnown,
    threadId: 'th-exec-1',
    turnId: 'turn-exec-only',
    clientUserMessageId: 'nonce-attempt-123',
    beforeTurnIds: [],
    expectedReplySha256: sha256Hex('different-content'),
    allowExecSingleTurnMatch: true,
  });
  assert.equal(resWrongHash.replyText, '');
});

test('R2-1: Stop and final-step settlement are strictly mutually exclusive under mutateRun lock', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r10-r2-1-'));
  try {
    const rp = makeIsoPaths(base, 'r21');
    await fs.mkdir(rp.defaultWorkspace, { recursive: true });
    const store = new ReviewHubStore(rp);

    // Order A: stop_run commits paused_interrupted BEFORE _settleStepReceipt runs -> MUST stay paused_interrupted
    const runA = await store.createRun({
      title: 'R2-1 急停先提交',
      workspacePath: rp.defaultWorkspace,
      participants: {
        owner: normalizeParticipant('owner', { label: 'D', provider: 'codex', defaultWritePolicy: 'workspace-write' }),
      },
      steps: [normalizeStep({ id: 'exec1', name: '实施', kind: 'execute', participants: ['owner'] }, 0)],
    });
    const execIdA = 'ex-r21-order-a';
    await store.mutateRun(runA.id, (cur) => {
      cur.status = 'running';
      cur.activeExecutionId = execIdA;
      cur.steps[0].status = 'running';
      cur.steps[0].runCount = 1;
    });
    const attA = await store.writeAttemptLedger(runA.id, execIdA, 'exec1', 1, 'owner', {
      provider: 'codex',
      stepKind: 'execute',
      participantId: 'owner',
      deliveryState: 'terminal',
      workCompletedEvidence: true,
    });
    // Stop wins the lock first
    await store.mutateRun(runA.id, (cur) => {
      markRunAsInterrupted(cur, { source: 'manual_stop', sourceAttempt: attA });
    });
    const runner = new ReviewHubRunner({ store, runTurn: async () => ({ sessionId: 's', replyText: '' }) });
    const validExecReply = fenceJson({
      anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: 'ok' },
      needs_user_decision: false,
      summary: 'done',
    });
    const afterSettleA = await runner._settleStepReceipt(runA.id, {
      stepIdx: 0,
      expectedStepId: 'exec1',
      pid: 'owner',
      ep: runA.participants.owner,
      sourceAttempt: attA,
      preParsed: { parseOk: true, parsed: JSON.parse(validExecReply.match(/```review-hub-json\s*([\s\S]*?)```/)[1]) },
      replyText: validExecReply,
      executionId: execIdA,
      fromReceiptRepair: false,
    });
    assert.equal(afterSettleA.status, 'paused_interrupted', 'Late settlement MUST NOT overwrite paused_interrupted to completed');
    assert.equal(afterSettleA.history.length, 0, 'Late settlement after stop MUST NOT append history');

    // Order B: final step commits completed FIRST -> subsequent stop check sees !running and preserves completed
    const runB = await store.createRun({
      title: 'R2-1 结案先提交',
      workspacePath: rp.defaultWorkspace,
      participants: {
        owner: normalizeParticipant('owner', { label: 'D', provider: 'codex', defaultWritePolicy: 'workspace-write' }),
      },
      steps: [normalizeStep({ id: 'exec1', name: '实施', kind: 'execute', participants: ['owner'] }, 0)],
    });
    const execIdB = 'ex-r21-order-b';
    await store.mutateRun(runB.id, (cur) => {
      cur.status = 'running';
      cur.activeExecutionId = execIdB;
      cur.steps[0].status = 'running';
      cur.steps[0].runCount = 1;
    });
    const attB = await store.writeAttemptLedger(runB.id, execIdB, 'exec1', 1, 'owner', {
      provider: 'codex',
      stepKind: 'execute',
      participantId: 'owner',
      deliveryState: 'terminal',
      workCompletedEvidence: true,
    });
    const settledB = await runner._settleStepReceipt(runB.id, {
      stepIdx: 0,
      expectedStepId: 'exec1',
      pid: 'owner',
      ep: runB.participants.owner,
      sourceAttempt: attB,
      preParsed: { parseOk: true, parsed: JSON.parse(validExecReply.match(/```review-hub-json\s*([\s\S]*?)```/)[1]) },
      replyText: validExecReply,
      executionId: execIdB,
      fromReceiptRepair: false,
    });
    assert.equal(settledB.status, 'completed');
    assert.equal(settledB.activeExecutionId, null);
    // Replicate orchestrator stop_run lock check after completion
    let alreadyTerminal = false;
    await store.mutateRun(runB.id, (cur) => {
      const isRunningNow = cur.status === 'running' || String(cur.status || '').startsWith('running_');
      if (!isRunningNow) {
        alreadyTerminal = true;
        return;
      }
      markRunAsInterrupted(cur, { source: 'manual_stop', sourceAttempt: attB });
    });
    assert.equal(alreadyTerminal, true);
    const finalB = await store.getRun(runB.id);
    assert.equal(finalB.status, 'completed', 'Late stop_run MUST NOT revert completed run back to paused_interrupted');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R2-2, R2-3 & unified neutral defaults: zero personal paths, unverified empty workspace stays unbound, and pre-aborted AgY turn never spawns', async () => {
  const prevWsEnv = process.env.REVIEW_HUB_DEFAULT_WORKSPACE;
  const prevPidEnv = process.env.REVIEW_HUB_PROJECT_ID;
  delete process.env.REVIEW_HUB_DEFAULT_WORKSPACE;
  delete process.env.REVIEW_HUB_PROJECT_ID;
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r10-r2-23-'));
  try {
    // 1. Default constants are strictly neutral empty strings when env vars are unset
    assert.equal(DEFAULT_WORKSPACE, '');
    assert.equal(DEFAULT_PROJECT_ID, '');

    // 2. Client matcher with empty workspace & unverified host MUST return null (R2-2)
    const unbound = resolveProjectMatchedConversationClient({
      agyConversations: [{ id: 'host-proj-b', cwd: '' }],
      workspacePath: '',
      currentHostConvId: 'host-proj-b',
      currentHostWorkspace: '',
      preferHostOnly: true,
    });
    assert.equal(unbound, null, 'Empty/unverified workspace MUST NOT auto-bind host conversation');

    // 3. Server store.createRun shares resolveDefaultWorkspace (settings.json) with UI instead of hidden personal default
    const rpEmpty = createRuntimePaths({
      stateDir: path.join(base, 's1'),
      defaultWorkspace: '',
      defaultProjectId: '',
      isolated: true,
    });
    const store1 = new ReviewHubStore(rpEmpty);
    assert.equal(await resolveDefaultWorkspace(rpEmpty), '');
    assert.equal(await resolveDefaultProjectId(rpEmpty), '');
    const runEmpty = await store1.createRun(
      { title: 'R2-2 无默认工作区建单', workspacePath: '' },
      { currentConversationId: 'host-proj-b', currentConversationWorkspace: '' },
    );
    assert.equal(runEmpty.workspacePath, '', 'Empty workspace with no settings default must stay empty instead of falling back to hardcoded repo');
    assert.equal(runEmpty.participants.designer.sessionId, null, 'Unverified host must remain unbound');

    // When settings.json configures defaultWorkspace + defaultProjectId, BOTH resolveDefaultWorkspace & createRun agree!
    await writeJsonAtomic(rpEmpty.settingsPath, {
      defaultWorkspace: path.join(base, 'configured-ws'),
      defaultProjectId: 'proj-from-settings',
    });
    assert.equal(await resolveDefaultProjectId(rpEmpty), 'proj-from-settings');
    const runCfg = await store1.createRun(
      { title: '外部配置默认目录', workspacePath: '' },
      { currentConversationId: 'host-proj-b', currentConversationWorkspace: '' },
    );
    assert.equal(runCfg.workspacePath, await resolveDefaultWorkspace(rpEmpty));
    assert.equal(runCfg.participants.designer.sessionId, null);

    // 4. R2-3: pre-aborted signal MUST reject with ABORTED BEFORE calling execAgentApi / spawning child
    let spawned = 0;
    const rpAbort = createRuntimePaths({
      stateDir: path.join(base, 's2'),
      defaultWorkspace: path.join(base, 'ws2'),
      agyClient: {
        execAgentApi: async () => {
          spawned += 1;
          return { stdout: '11111111-1111-1111-1111-111111111111', stderr: '' };
        },
      },
      isolated: true,
    });
    const ctrl = new AbortController();
    ctrl.abort();
    await assert.rejects(
      () =>
        runAgyTurn({
          endpoint: { id: 'r1', label: 'R1', provider: 'agy', sessionId: null },
          promptText: 'hi',
          promptFilePath: path.join(base, 'p.md'),
          signal: ctrl.signal,
          runtimePaths: rpAbort,
        }),
      /ABORTED/,
    );
    assert.equal(spawned, 0, 'Pre-aborted signal MUST NOT spawn agentapi process');
  } finally {
    if (prevWsEnv !== undefined) process.env.REVIEW_HUB_DEFAULT_WORKSPACE = prevWsEnv;
    if (prevPidEnv !== undefined) process.env.REVIEW_HUB_PROJECT_ID = prevPidEnv;
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('Prompts & convergence upgrades: Invariant #1 runtime-env guidance, expanded REJECT, pragmatism_self_check, and Round 3+ convergence', () => {
  const run = { id: 'rh-prompt-test', title: '提示词强化测试', invariants: [] };
  const anchor = buildInvariantsAnchor(run);
  assert.match(anchor, /第 1 条须明确当前项目的真实运行环境与非目标边界/);

  const triPrompt = buildTriageStepPrompt({
    run,
    step: normalizeStep({ id: 't1', name: '裁决', kind: 'triage', participants: ['owner'] }, 0),
    reviewOutcomes: [
      {
        label: 'R2',
        provider: 'codex',
        modelDisplay: 'test',
        verdict: 'issues_found',
        patchRisk: 'confirmed_patch',
        patchNotes: 'test note',
        issues: [{ id: 'R2-1', severity: 'P2', title: '微秒级竞态', evidence: 'ev', suggestion: 'sug' }],
      },
    ],
    needExtractInvariants: true,
  });
  assert.match(triPrompt, /理论成立不等于必须现在修/);
  assert.match(triPrompt, /P2.*非阻塞建议|非阻塞提醒/);
  assert.match(triPrompt, /pragmatism_self_check/);
  assert.match(triPrompt, /多重崩溃\/断线\/毫秒并发叠加/);

  const revPrompt3 = buildParallelReviewPrompt({
    run,
    step: normalizeStep({ id: 'r1', name: '代码双审', kind: 'parallel_review', participants: ['r1', 'r2'], focus: 'code' }, 0),
    iteration: 3,
    priorTriage: { summary: '上轮驳回了微秒级边缘项', dispositions: [{ issue_id: 'R2-1', action: 'REJECT', reason: '单人无感' }] },
  });
  assert.match(revPrompt3, /第 3 轮复审收敛纪律/);
  assert.match(revPrompt3, /高轮次收敛放行提醒/);

  const execPrompt = buildExecuteStepPrompt({
    run,
    step: normalizeStep({ id: 'e1', name: '实施', kind: 'execute', participants: ['owner'] }, 0),
    needExtractInvariants: true,
  });
  assert.match(execPrompt, /运行环境与非目标边界/);

  const preCompact = buildPreCompactSyncPrompt({ run });
  assert.match(preCompact, /第 1 条须明确或保留本项目的真实运行环境与非目标边界/);

  // Validation backward compatibility: omitted pragmatism_self_check passes, invalid non-object rejects
  const baseTriage = {
    dispositions: [{ issue_id: 'R1-1', action: 'REJECT', reason: 'over-engineering' }],
    anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true },
    summary: 'ok',
  };
  assert.equal(validateStructuredReceipt('triage', baseTriage, { expectedIssueIds: ['R1-1'] }).valid, true);
  assert.equal(
    validateStructuredReceipt(
      'triage',
      { ...baseTriage, pragmatism_self_check: { evaluated_real_world_impact: true, rejected_over_engineering: true, notes: 'ok' } },
      { expectedIssueIds: ['R1-1'] },
    ).valid,
    true,
  );
  assert.equal(
    validateStructuredReceipt('triage', { ...baseTriage, pragmatism_self_check: 'bad' }, { expectedIssueIds: ['R1-1'] }).valid,
    false,
  );
});

test('Auto-nudge & auto-repair: read-only reviewer self-heals without pausing peer, and completed writable turn auto-repairs strictly read-only without overwriting sessionId', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r10-autonudge-'));
  try {
    const rp = makeIsoPaths(base, 'nudge');
    await fs.mkdir(rp.defaultWorkspace, { recursive: true });
    const docPath = path.join(rp.defaultWorkspace, 'spec.md');
    await fs.writeFile(docPath, 'SPEC-CONTENT', 'utf8');
    const store = new ReviewHubStore(rp);

    // 1. Parallel review: R1 outputs invalid JSON first, then self-heals on in-place read-only nudge #1 while R2 completes undisturbed!
    const runRev = await store.createRun({
      title: '评审自动催补测试',
      workspacePath: rp.defaultWorkspace,
      extraDocPaths: [docPath],
      participants: {
        reviewer1: normalizeParticipant('reviewer1', { label: '评审 1', provider: 'agy', defaultWritePolicy: 'read-only' }),
        reviewer2: normalizeParticipant('reviewer2', { label: '评审 2', provider: 'codex', defaultWritePolicy: 'read-only' }),
      },
      steps: [
        normalizeStep(
          { id: 'rev', name: '双审', kind: 'parallel_review', participants: ['reviewer1', 'reviewer2'], onPass: 'complete' },
          0,
        ),
      ],
    });

    let r1Calls = 0;
    let r2Calls = 0;
    let nudgeSawSameSession = false;
    let nudgeWasReadOnly = false;
    let nudgeLeakedPeer = false;

    const runnerRev = new ReviewHubRunner({
      store,
      maxAutoReceiptRepairs: 2,
      runTurn: async ({ role, endpoint, writePolicy, promptText }) => {
        if (role === 'reviewer1') {
          r1Calls += 1;
          if (r1Calls === 1) {
            return { sessionId: 'r1-sess-keep', replyText: '我审完了，完全没问题！（忘了输出 JSON 块）' };
          }
          nudgeSawSameSession = endpoint.sessionId === 'r1-sess-keep';
          nudgeWasReadOnly = writePolicy === 'read-only';
          nudgeLeakedPeer = promptText.includes('PEER2_SECRET_MARKER');
          return {
            sessionId: 'r1-sess-keep',
            replyText: fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: 'R1 催补后合规通过' }),
          };
        }
        r2Calls += 1;
        return {
          sessionId: 'r2-sess-ok',
          replyText: `PEER2_SECRET_MARKER\n${fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: 'R2 一次通过' })}`,
        };
      },
    });

    const revDone = await runnerRev.executeWorkflow(runRev.id, { forceSkipContextCheck: true });
    assert.equal(revDone.status, 'completed', 'Auto-nudge should self-heal reviewer1 without pausing the run');
    assert.equal(r1Calls, 2, 'Reviewer 1 should be nudged once');
    assert.equal(r2Calls, 1, 'Peer Reviewer 2 MUST NOT be interrupted or re-run');
    assert.equal(nudgeSawSameSession, true, 'Read-only nudge must reuse reviewer1 session');
    assert.equal(nudgeWasReadOnly, true, 'Nudge must remain strictly read-only');
    assert.equal(nudgeLeakedPeer, false, 'Nudge prompt must NEVER leak peer content');
    assert.equal(revDone.history.length, 1);

    // 2. Writable execute turn missing JSON auto-repairs via strictly read-only ephemeral session WITHOUT overwriting bound sessionId!
    const runExec = await store.createRun({
      title: '可写阶段自动只读补回执测试',
      workspacePath: rp.defaultWorkspace,
      participants: {
        owner: normalizeParticipant('owner', {
          label: '主责 D',
          provider: 'agy',
          sessionId: 'orig-owner-sess',
          defaultWritePolicy: 'workspace-write',
        }),
      },
      steps: [normalizeStep({ id: 'exec1', name: '实施', kind: 'execute', participants: ['owner'] }, 0)],
    });

    let execCalls = 0;
    let repairWasReadOnly = false;
    let repairUsedEphemeral = false;
    const runnerExec = new ReviewHubRunner({
      store,
      maxAutoReceiptRepairs: 2,
      runTurn: async ({ endpoint, writePolicy, promptText }) => {
        execCalls += 1;
        if (execCalls === 1) {
          return { sessionId: 'orig-owner-sess', replyText: '代码已改完并全部验证通过（忘了写回执 JSON）', workCompletedEvidence: true };
        }
        assert.match(promptText, /强制只读结构化回执补录/);
        repairWasReadOnly = writePolicy === 'read-only';
        repairUsedEphemeral = endpoint.sessionId === null;
        return {
          sessionId: 'ephemeral-auto-repair-1',
          replyText: fenceJson({
            anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: 'ok' },
            needs_user_decision: false,
            summary: '自动只读补回执完成',
          }),
        };
      },
    });

    const execDone = await runnerExec.executeWorkflow(runExec.id, { forceSkipContextCheck: true });
    assert.equal(execDone.status, 'completed', 'Completed writable turn should auto-repair receipt without pausing');
    assert.equal(execCalls, 2);
    assert.equal(repairWasReadOnly, true, 'Auto-repair of writable turn MUST be strictly read-only');
    assert.equal(repairUsedEphemeral, true, 'Auto-repair MUST use ephemeral session (never re-send writable prompt to D/A)');
    assert.equal(execDone.participants.owner.sessionId, 'orig-owner-sess', 'Bound D/A sessionId MUST NOT be overwritten');
    assert.equal(execDone.history.length, 1);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});
