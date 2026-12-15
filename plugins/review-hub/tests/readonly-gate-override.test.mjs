import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRuntimePaths } from '../scripts/paths.mjs';
import {
  ReviewHubStore,
  ReviewHubRunner,
  migrateLegacyRun,
  serializeRunForModel,
} from '../scripts/engine.mjs';

async function makeIsolatedEnv(prefix = 'rh-ro-override-') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const ws = path.join(root, 'ws');
  await fs.mkdir(ws, { recursive: true });
  const rp = createRuntimePaths({
    stateDir: path.join(root, 'state'),
    agyDataDir: path.join(root, 'agy'),
    codexHomeDir: path.join(root, 'codex'),
    defaultWorkspace: ws,
    isolated: true,
  });
  const store = new ReviewHubStore(rp);
  assert.equal(store.runtimePaths.isIsolated, true);
  assert.ok(store.runsDir.startsWith(root));
  return { root, ws, rp, store };
}

function fenceJson(obj, prose = '已完成核查。') {
  return `${prose}\n\`\`\`review-hub-json\n${JSON.stringify(obj, null, 2)}\n\`\`\``;
}

test('readonly_enforcement_required: exposes explicit prompt-only override, upgrades legacy paused runs, persists per-sessionId approval across steps without leaking UUIDs', async () => {
  const { root, ws, store } = await makeIsolatedEnv();
  try {
    const existingSid1 = '11111111-1111-4111-8111-111111111111';
    const existingSid2 = '22222222-2222-4222-8222-222222222222';

    const run = await store.createRun({
      title: '已有 AgY 对话只读放行闭环测试',
      workspacePath: ws,
      autoFlow: true,
      participants: {
        reviewer1: {
          id: 'reviewer1',
          label: '评审 1 (AgY)',
          provider: 'agy',
          mode: 'existing',
          sessionId: existingSid1,
          model: 'gemini-4-neon-xhigh',
          defaultWritePolicy: 'read-only',
        },
        reviewer2: {
          id: 'reviewer2',
          label: '评审 2 (AgY)',
          provider: 'agy',
          mode: 'new',
          model: 'gemini-4-neon-high',
          defaultWritePolicy: 'read-only',
        },
      },
      steps: [
        {
          id: 'step_design_review',
          name: '设计双评审',
          kind: 'parallel_review',
          participants: ['reviewer1', 'reviewer2'],
          writePolicy: 'read-only',
          focus: 'design',
          onPass: 'next',
        },
        {
          id: 'step_code_review',
          name: '代码双盲评审',
          kind: 'parallel_review',
          participants: ['reviewer1', 'reviewer2'],
          writePolicy: 'read-only',
          focus: 'code',
          onPass: 'complete',
        },
      ],
    });

    const dispatched = [];
    const runner = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: true, used: 1000, max: 200000, pct: 1 }),
      runTurn: async ({ role, endpoint, promptText, autoHideInSidebar }) => {
        dispatched.push({
          role,
          sessionId: endpoint.sessionId,
          autoHideInSidebar,
          hasReadonlyWarning: String(promptText || '').includes('严禁修改任何工作区文件或执行写操作'),
        });
        return {
          sessionId: endpoint.sessionId || `spawned-${role}`,
          replyText: fenceJson({
            verdict: 'pass',
            patch_risk: 'none',
            issues: [],
            summary: `${role} 只读审校通过`,
          }),
        };
      },
    });

    // 1. First run MUST pause Fail-Closed and expose BOTH ephemeral primary AND explicit override secondary
    const paused = await runner.executeWorkflow(run.id);
    assert.equal(paused.status, 'paused_for_user');
    assert.equal(paused.pauseKind, 'readonly_enforcement_required');
    assert.equal(paused.pauseActionSpec?.primaryAction?.payloadFlags?.useEphemeralReadonlySession, true);
    assert.equal(paused.pauseActionSpec?.secondaryActions?.length, 1);
    assert.equal(paused.pauseActionSpec?.secondaryActions?.[0]?.payloadFlags?.allowPromptOnlyReadonly, true);
    assert.equal(dispatched.length, 0);

    // 2. Legacy paused run (saved before secondaryActions existed) MUST be upgraded cleanly by migrateLegacyRun
    const legacyPaused = structuredClone(paused);
    legacyPaused.pauseActionSpec.secondaryActions = [];
    const upgraded = migrateLegacyRun(legacyPaused);
    assert.equal(upgraded.pauseActionSpec?.secondaryActions?.length, 1);
    assert.equal(upgraded.pauseActionSpec?.secondaryActions?.[0]?.payloadFlags?.allowPromptOnlyReadonly, true);

    // 3. Clicking secondary "放行" approves ONLY existingSid1 on this run and flows smoothly across BOTH review steps!
    const done = await runner.executeWorkflow(run.id, {
      expectedVersion: paused.version,
      ...paused.pauseActionSpec.secondaryActions[0].payloadFlags,
    });
    assert.equal(done.status, 'completed');
    assert.deepEqual(done.allowedPromptReadonlySessions, [existingSid1]);

    // Both steps ran reviewer1 in its original conversation with strict read-only warning & zero auto-archive!
    const r1Turns = dispatched.filter((d) => d.role === 'reviewer1');
    assert.equal(r1Turns.length, 2);
    assert.ok(r1Turns.every((d) => d.sessionId === existingSid1));
    assert.ok(r1Turns.every((d) => d.autoHideInSidebar === false));
    assert.ok(r1Turns.every((d) => d.hasReadonlyWarning === true));

    // User-existing conversation MUST NEVER be written into spawnedSessions
    assert.equal(
      (done.spawnedSessions || []).some((s) => s.sessionId === existingSid1),
      false,
    );

    // Public model projection MUST NEVER leak allowedPromptReadonlySessions UUIDs
    const projJson = JSON.stringify(serializeRunForModel(done));
    assert.equal(projJson.includes(existingSid1), false);

    // 4. Switching reviewer1 to a DIFFERENT existing writable AgY conversation MUST trigger the gate again!
    await store.mutateRun(run.id, (cur) => {
      cur.status = 'paused_for_user';
      cur.currentStepIndex = 0;
      cur.steps[0].status = 'pending';
      cur.participants.reviewer1.sessionId = existingSid2;
      cur.participants.reviewer1.mode = 'existing';
    });
    const pausedNewSid = await runner.executeWorkflow(run.id);
    assert.equal(pausedNewSid.status, 'paused_for_user');
    assert.equal(pausedNewSid.pauseKind, 'readonly_enforcement_required');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('readonly_enforcement_required: overriding a hub_spawned writable AgY session never falsely flips readonlyProfile=true and enforces read-only prompt', async () => {
  const { root, ws, rp, store } = await makeIsolatedEnv('rh-ro-hub-');
  try {
    const hubWritableSid = '33333333-3333-4333-8333-333333333333';
    const run = await store.createRun({
      title: 'hub_spawned 可写对话放行只读阶段诚实账本测试',
      workspacePath: ws,
      participants: {
        designer: {
          id: 'designer',
          label: '设计对话 D',
          provider: 'agy',
          mode: 'existing',
          sessionId: hubWritableSid,
          model: 'gemini-4-neon-xhigh',
          defaultWritePolicy: 'read-only',
        },
      },
      steps: [
        {
          id: 'ro_exec',
          name: '只读核查阶段',
          kind: 'execute',
          participants: ['designer'],
          writePolicy: 'workspace-write',
          onPass: 'complete',
        },
      ],
    });
    await store.mutateRun(run.id, (cur) => {
      cur.spawnedSessions = [
        {
          provider: 'agy',
          sessionId: hubWritableSid,
          role: 'designer',
          label: '设计对话 D',
          readonlyProfile: false,
          ephemeral: false,
          creationOrigin: 'hub_spawned',
        },
      ];
      cur.participants.designer.creationOrigin = 'hub_spawned';
    });

    let capturedPrompt = '';
    const runner = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: true, used: 1000, max: 200000, pct: 1 }),
      runTurn: async ({ endpoint, promptText }) => {
        capturedPrompt = promptText;
        return {
          sessionId: endpoint.sessionId,
          replyText: fenceJson({
            summary: '只读核查完成',
            changed_files: [],
            anti_patch_self_check: {
              single_entry_preserved: true,
              duplicate_branches_cleaned: true,
              notes: '未修改文件',
            },
            needs_user_decision: false,
            decision_questions: [],
          }),
        };
      },
    });

    const paused = await runner.executeWorkflow(run.id);
    assert.equal(paused.status, 'paused_for_user');
    assert.equal(paused.pauseKind, 'readonly_enforcement_required');

    const done = await runner.executeWorkflow(run.id, {
      expectedVersion: paused.version,
      allowPromptOnlyReadonly: true,
    });
    assert.equal(done.status, 'completed');
    assert.match(capturedPrompt, /本阶段为只读执行模式，请勿改写工作区文件/);

    const spawnedRec = (done.spawnedSessions || []).find((s) => s.sessionId === hubWritableSid);
    assert.equal(spawnedRec?.readonlyProfile, false);

    const attempts = await store.listRunAttempts(run.id);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].readonlyProfileEnforced, false);

    // Regression guard: passing `{ runtimePaths: rp }` wrapper to ReviewHubStore MUST unwrap cleanly and NEVER fall back to real host stateDir!
    const wrappedStore = new ReviewHubStore({ runtimePaths: rp });
    assert.equal(wrappedStore.runtimePaths.isIsolated, true);
    assert.equal(wrappedStore.runsDir, store.runsDir);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
