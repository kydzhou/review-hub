import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRuntimePaths } from '../scripts/paths.mjs';
import {
  ReviewHubStore,
  normalizeParticipant,
  normalizeStep,
  acquireAtomicLock,
  releaseAtomicLock,
} from '../scripts/engine.mjs';
import {
  evaluateDirectChatEligibility,
  readParticipantChatHistory,
  executeDirectChatTurn,
  buildDirectChatPrompt,
} from '../scripts/direct-chat.mjs';

function makeIsoPaths(base) {
  return createRuntimePaths({
    stateDir: path.join(base, 'state'),
    agyDataDir: path.join(base, 'agy'),
    codexHomeDir: path.join(base, 'codex'),
    defaultWorkspace: path.join(base, 'ws'),
    isolated: true,
  });
}

test('evaluateDirectChatEligibility enforces blind-review isolation, running guard, Codex Option A, and readonly lock', () => {
  const baseRun = {
    id: 'rh-dc-1',
    title: 'Direct Chat Policy',
    status: 'paused_for_user',
    currentStepIndex: 0,
    participants: {
      D: normalizeParticipant('D', { label: '设计D', provider: 'agy', sessionId: 'agy-d', defaultWritePolicy: 'workspace-write' }),
      A: normalizeParticipant('A', { label: '实施A', provider: 'codex', sessionId: 'codex-a', defaultWritePolicy: 'workspace-write' }),
      R1: normalizeParticipant('R1', { label: '评审1', provider: 'agy', sessionId: 'agy-r1', defaultWritePolicy: 'read-only' }),
      U: normalizeParticipant('U', { label: '已有Codex', provider: 'codex', sessionId: 'codex-user', defaultWritePolicy: 'workspace-write' }),
      N: normalizeParticipant('N', { label: '未建会话', provider: 'agy', sessionId: null, defaultWritePolicy: 'workspace-write' }),
    },
    spawnedSessions: [
      { provider: 'codex', sessionId: 'codex-a', creationOrigin: 'hub_spawned', codexChannel: 'exec' },
      { provider: 'agy', sessionId: 'agy-r1', creationOrigin: 'hub_spawned', readonlyProfile: true, autoArchived: true },
    ],
    steps: [
      normalizeStep({ id: 'rev', name: '双审', kind: 'parallel_review', participants: ['R1'], writePolicy: 'read-only' }),
      normalizeStep({ id: 'impl', name: '实施', kind: 'execute', participants: ['A'], writePolicy: 'workspace-write' }),
    ],
  };

  // Unbound session cannot read or send
  const eNone = evaluateDirectChatEligibility(baseRun, 'N');
  assert.equal(eNone.canRead, false);
  assert.equal(eNone.canSend, false);

  // Managed Codex exec thread when paused -> can read, can send, can toggle write
  const eA = evaluateDirectChatEligibility(baseRun, 'A', { mode: 'send' });
  assert.equal(eA.canRead, true);
  assert.equal(eA.canSend, true);
  assert.equal(eA.canToggleWrite, true);
  assert.equal(eA.isReadonlyLocked, false);

  // User-existing Codex Desktop thread -> Option A allows read-only view, blocks send!
  const eU = evaluateDirectChatEligibility(baseRun, 'U', { mode: 'send' });
  assert.equal(eU.canRead, true);
  assert.equal(eU.canSend, false);
  assert.match(eU.sendReason, /方案 A/);

  // Read-only reviewer when paused -> can read & chat, strictly locked read-only
  const eR1 = evaluateDirectChatEligibility(baseRun, 'R1', { mode: 'send' });
  assert.equal(eR1.canRead, true);
  assert.equal(eR1.canSend, true);
  assert.equal(eR1.isReadonlyLocked, true);
  assert.equal(eR1.canToggleWrite, false);

  // Active parallel_review -> blind reviewer is completely blocked from BOTH read & free-text send,
  // while AgY reviewer exposes blind-safe fixed-phrase wake!
  const runningBlind = { ...baseRun, status: 'running', currentStepIndex: 0 };
  const eBlind = evaluateDirectChatEligibility(runningBlind, 'R1');
  assert.equal(eBlind.canRead, false);
  assert.equal(eBlind.canSend, false);
  assert.equal(eBlind.canBlindSafeWake, true);
  assert.match(eBlind.readReason, /并行盲审/);

  // Active non-blind Codex step -> can read A, cannot send mid-stream while running!
  const runningImpl = { ...baseRun, status: 'running', currentStepIndex: 1 };
  const eRunningA = evaluateDirectChatEligibility(runningImpl, 'A', { mode: 'send' });
  assert.equal(eRunningA.canRead, true);
  assert.equal(eRunningA.canSend, false);
  assert.equal(eRunningA.liveNudgeMode, false);
  assert.match(eRunningA.sendReason, /运行中/);

  // Inactive AgY slot D while A is running -> can read D, cannot send mid-run!
  const eInactiveD = evaluateDirectChatEligibility(runningImpl, 'D', { mode: 'send' });
  assert.equal(eInactiveD.canRead, true);
  assert.equal(eInactiveD.canSend, false);
  assert.equal(eInactiveD.liveNudgeMode, false);

  // Active non-blind AgY step -> allows live wake-up / nudge directly without stopping run!
  const runningAgyD = {
    ...baseRun,
    status: 'running',
    currentStepIndex: 1,
    steps: [
      baseRun.steps[0],
      normalizeStep({ id: 'impl_d', name: '设计定稿', kind: 'execute', participants: ['D'], writePolicy: 'workspace-write' }),
    ],
  };
  const eRunningD = evaluateDirectChatEligibility(runningAgyD, 'D', { mode: 'send' });
  assert.equal(eRunningD.canRead, true);
  assert.equal(eRunningD.canSend, true);
  assert.equal(eRunningD.liveNudgeMode, true);
  assert.equal(eRunningD.canToggleWrite, false);
});

test('readParticipantChatHistory parses AgY and Codex transcripts cleanly and strips bootstrap boilerplate', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-dc-hist-'));
  try {
    const rp = makeIsoPaths(base);
    await fs.mkdir(rp.defaultWorkspace, { recursive: true });

    // 1. AgY transcript with USER_INPUT, direct-chat launcher, hub launcher, and PLANNER_RESPONSE
    const agySid = 'agy-conv-hist-1';
    const agyLogDir = path.join(rp.agyBrainDir, agySid, '.system_generated', 'logs');
    await fs.mkdir(agyLogDir, { recursive: true });
    const directPromptFile = path.join(base, 'dc-prompt.md');
    await fs.writeFile(
      directPromptFile,
      buildDirectChatPrompt({
        run: { id: 'r1', title: 'Test' },
        label: '主责设计',
        message: '你刚才为什么自己改代码了？',
        allowWrite: false,
      }),
      'utf8',
    );
    await fs.writeFile(
      path.join(agyLogDir, 'transcript_full.jsonl'),
      [
        { step_index: 1, type: 'USER_INPUT', created_at: '2026-12-08T03:00:00Z', content: '<USER_REQUEST>\n原始任务要求\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>' },
        { step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file' }], content: '' },
        { step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-12-08T03:01:00Z', content: '我已阅读文档。' },
        { step_index: 4, type: 'SYSTEM_MESSAGE', created_at: '2026-12-08T03:02:00Z', content: `sender=system content=[RH-ATTEMPT:dc-1] 请读取 ${directPromptFile}` },
        { step_index: 5, type: 'PLANNER_RESPONSE', created_at: '2026-12-08T03:02:10Z', content: '抱歉，我已立刻停手。' },
      ]
        .map((o) => JSON.stringify(o))
        .join('\n') + '\n',
      'utf8',
    );

    // 2. Codex rollout JSONL with AGENTS bootstrap, hub prompt, direct chat prompt, and assistant reply
    const codexSid = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    const codexDir = path.join(rp.codexHomeDir, 'sessions', '2026', '12', '08');
    await fs.mkdir(codexDir, { recursive: true });
    await fs.writeFile(
      path.join(codexDir, `rollout-2026-12-08T10-00-00-${codexSid}.jsonl`),
      [
        { timestamp: '2026-12-08T03:00:00Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for repo\n<INSTRUCTIONS>ignore me</INSTRUCTIONS>' }] } },
        { timestamp: '2026-12-08T03:01:00Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# 工作流总控台 · 实施\n- 任务目标：重构渲染' }] } },
        { timestamp: '2026-12-08T03:01:14Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '本轮尚未实施。' }] } },
        {
          timestamp: '2026-12-08T03:05:00Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: buildDirectChatPrompt({ run: { id: 'r1', title: 'Test' }, label: '实施A', message: '你是实施方不是评审！立刻改代码！' }) }],
          },
        },
        { timestamp: '2026-12-08T03:05:20Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '明白，我马上定位问题并落实修改。' }] } },
      ]
        .map((o) => JSON.stringify(o))
        .join('\n') + '\n',
      'utf8',
    );

    const run = {
      id: 'r1',
      title: 'Test',
      status: 'paused_for_user',
      currentStepIndex: 0,
      participants: {
        D: normalizeParticipant('D', { label: '主责设计', provider: 'agy', sessionId: agySid, defaultWritePolicy: 'workspace-write' }),
        A: normalizeParticipant('A', { label: '实施A', provider: 'codex', sessionId: codexSid, defaultWritePolicy: 'workspace-write' }),
      },
      spawnedSessions: [{ provider: 'codex', sessionId: codexSid, creationOrigin: 'hub_spawned', codexChannel: 'exec' }],
      steps: [normalizeStep({ id: 'impl', name: '实施', kind: 'execute', participants: ['A'] })],
    };

    const agyHist = await readParticipantChatHistory({ run, pid: 'D', runtimePaths: rp });
    assert.equal(agyHist.ok, true);
    assert.equal(agyHist.messages.length, 4);
    assert.equal(agyHist.messages[0].role, 'user');
    assert.equal(agyHist.messages[0].text, '原始任务要求');
    assert.equal(agyHist.messages[2].role, 'user');
    assert.equal(agyHist.messages[2].tag, '总控台直发');
    assert.equal(agyHist.messages[2].text, '你刚才为什么自己改代码了？');
    assert.equal(agyHist.messages[3].role, 'assistant');
    assert.match(agyHist.messages[3].text, /立刻停手/);

    const codexHist = await readParticipantChatHistory({ run, pid: 'A', runtimePaths: rp });
    assert.equal(codexHist.ok, true);
    assert.equal(codexHist.messages.length, 4);
    assert.equal(codexHist.messages[0].role, 'hub');
    assert.equal(codexHist.messages[1].role, 'assistant');
    assert.equal(codexHist.messages[2].role, 'user');
    assert.equal(codexHist.messages[2].text, '你是实施方不是评审！立刻改代码！');
    assert.equal(codexHist.messages[3].role, 'assistant');
    assert.match(codexHist.messages[3].text, /马上定位/);
  } finally {
    await fs.rm(base, { recursive: true, force: true }).catch(() => {});
  }
});

test('executeDirectChatTurn enforces session lock, defaults Codex to read-only, and locks reviewers strictly read-only', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-dc-send-'));
  try {
    const rp = makeIsoPaths(base);
    await fs.mkdir(rp.defaultWorkspace, { recursive: true });
    const store = new ReviewHubStore(rp);

    const run0 = await store.createRun({
      title: 'Direct Chat Send Test',
      workspacePath: rp.defaultWorkspace,
      participants: {
        A: normalizeParticipant('A', { label: '实施A', provider: 'codex', sessionId: 'codex-exec-1', mode: 'existing', defaultWritePolicy: 'workspace-write' }),
        R1: normalizeParticipant('R1', { label: '评审1', provider: 'codex', sessionId: 'codex-rev-1', mode: 'existing', defaultWritePolicy: 'read-only' }),
      },
      steps: [
        normalizeStep({ id: 'impl', name: '实施', kind: 'execute', participants: ['A'], writePolicy: 'workspace-write' }),
        normalizeStep({ id: 'rev', name: '评审', kind: 'parallel_review', participants: ['R1'], writePolicy: 'read-only' }),
      ],
    });
    const run = await store.mutateRun(run0.id, (cur) => {
      cur.status = 'paused_for_user';
      cur.spawnedSessions = [
        { provider: 'codex', sessionId: 'codex-exec-1', role: 'A', creationOrigin: 'hub_spawned', codexChannel: 'exec' },
        { provider: 'codex', sessionId: 'codex-rev-1', role: 'R1', creationOrigin: 'hub_spawned', codexChannel: 'exec', readonlyProfile: true },
      ];
    });

    // 1. Default direct chat to writable Codex A uses read-only sandbox (safe scolding!)
    const seen = [];
    const res1 = await executeDirectChatTurn({
      store,
      runId: run.id,
      pid: 'A',
      message: '你搞错定位了，下一轮必须改代码',
      allowWrite: false,
      runtimePaths: rp,
      runTurnFn: async (opts) => {
        seen.push({ role: opts.role, writePolicy: opts.writePolicy, expectStructuredJson: opts.expectStructuredJson });
        return { provider: 'codex', sessionId: 'codex-exec-1', replyText: '收到，下轮立刻改代码。' };
      },
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.writePolicy, 'read-only');
    assert.equal(res1.replyText, '收到，下轮立刻改代码。');
    assert.equal(seen[0].writePolicy, 'read-only');
    assert.equal(seen[0].expectStructuredJson, false);

    // 2. Read-only reviewer R1 stays strictly read-only even if allowWrite: true is passed!
    const res2 = await executeDirectChatTurn({
      store,
      runId: run.id,
      pid: 'R1',
      message: '解释下你为什么提这条 P1',
      allowWrite: true,
      runtimePaths: rp,
      runTurnFn: async (opts) => {
        seen.push({ role: opts.role, writePolicy: opts.writePolicy, useReadonlyProfile: opts.useReadonlyProfile });
        return { provider: 'codex', sessionId: 'codex-rev-1', replyText: '因为边界条件会空指针。' };
      },
    });
    assert.equal(res2.writePolicy, 'read-only');
    assert.equal(seen[1].writePolicy, 'read-only');
    assert.equal(seen[1].useReadonlyProfile, true);

    // 3. Active session lock blocks direct chat cleanly (no concurrent collision!)
    const lockPath = store.getSessionLockPath('codex', 'codex-exec-1');
    const held = await acquireAtomicLock(lockPath, { owner: 'runner_session', runId: run.id, state: 'active' });
    assert.equal(held.ok, true);
    try {
      await assert.rejects(
        () =>
          executeDirectChatTurn({
            store,
            runId: run.id,
            pid: 'A',
            message: '撞锁测试',
            runtimePaths: rp,
            runTurnFn: async () => ({ replyText: 'should not run' }),
          }),
        /正被其他运行或清理任务占用/,
      );
    } finally {
      await releaseAtomicLock(lockPath, held.lockToken);
    }
  } finally {
    await fs.rm(base, { recursive: true, force: true }).catch(() => {});
  }
});
