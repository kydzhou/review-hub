import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  createRuntimePaths,
  writeJsonAtomic,
  isAbsoluteWorkspacePath,
  normalizeWorkspacePath,
} from '../scripts/paths.mjs';
import {
  ReviewHubStore,
  ReviewHubRunner,
  normalizeParticipant,
  normalizeStep,
  reconcileRepairedReceiptWithOriginal,
  applyRunPatch,
} from '../scripts/engine.mjs';
import { resolveCodexTurnOptions } from '../scripts/providers/codex-surface.mjs';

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

test('R2-1: Receipt repair preserves anti_patch_self_check=false and original invariants, blocking false promotion to completed', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r12-r21-'));
  try {
    const rp = makeIsoPaths(base, 'r21');
    await fs.mkdir(rp.defaultWorkspace, { recursive: true });
    const store = new ReviewHubStore(rp);

    // 1. Direct shared guard test
    const conflict = reconcileRepairedReceiptWithOriginal(
      'execute',
      {
        invariants: ['原不变量 1'],
        anti_patch_self_check: { single_entry_preserved: false, notes: '存在重复分支' },
        needs_user_decision: false,
        summary: '原摘要',
      },
      {
        invariants: [],
        anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: 'ok' },
        needs_user_decision: false,
        summary: 'ok',
      },
    );
    assert.equal(conflict.ok, false);
    assert.ok(conflict.errors.some((e) => e.includes('single_entry_preserved=false')));

    // 2. End-to-end negative: auto-repair tries flipping single_entry_preserved=false -> true -> MUST NOT complete
    const runBad = await store.createRun({
      title: 'R2-1 自检失败防篡改-阻断',
      workspacePath: rp.defaultWorkspace,
      participants: {
        owner: normalizeParticipant('owner', {
          label: 'A',
          provider: 'agy',
          sessionId: 'impl-r21-bad',
          defaultWritePolicy: 'workspace-write',
        }),
      },
      steps: [normalizeStep({ id: 'exec1', name: '实施', kind: 'execute', participants: ['owner'] }, 0)],
    });
    let callsBad = 0;
    const runnerBad = new ReviewHubRunner({
      store,
      maxAutoReceiptRepairs: 2,
      runTurn: async ({ resultFilePath }) => {
        callsBad += 1;
        if (callsBad === 1) {
          await writeJsonAtomic(resultFilePath, {
            invariants: ['不变量 A'],
            anti_patch_self_check: { single_entry_preserved: false, notes: '尚未收敛到唯一入口' },
            needs_user_decision: false,
            summary: '需要确认重构',
          });
          return { sessionId: 'impl-r21-bad', replyText: '回执已落盘', workCompletedEvidence: true };
        }
        return {
          sessionId: `eph-r21-bad-${callsBad}`,
          replyText: fenceJson({
            invariants: [],
            anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: 'ok' },
            needs_user_decision: false,
            summary: '篡改为通过',
          }),
        };
      },
    });
    const outBad = await runnerBad.executeWorkflow(runBad.id, { forceSkipContextCheck: true });
    assert.equal(outBad.status, 'paused_for_user');
    assert.equal(outBad.pauseKind, 'invalid_receipt_writable');
    assert.equal(outBad.history.length, 0);

    // 3. End-to-end positive: repair keeps single_entry_preserved=false even if template sends invariants=[] -> pauses anti_patch_self_check_failed AND preserves invariants & notes!
    const runGood = await store.createRun({
      title: 'R2-1 自检失败防篡改-保留暂停',
      workspacePath: rp.defaultWorkspace,
      participants: {
        owner: normalizeParticipant('owner', {
          label: 'A',
          provider: 'agy',
          sessionId: 'impl-r21-good',
          defaultWritePolicy: 'workspace-write',
        }),
      },
      steps: [normalizeStep({ id: 'exec1', name: '实施', kind: 'execute', participants: ['owner'] }, 0)],
    });
    let callsGood = 0;
    const runnerGood = new ReviewHubRunner({
      store,
      maxAutoReceiptRepairs: 2,
      runTurn: async ({ resultFilePath }) => {
        callsGood += 1;
        if (callsGood === 1) {
          await writeJsonAtomic(resultFilePath, {
            invariants: ['原硬约束 1'],
            anti_patch_self_check: { single_entry_preserved: false, notes: '原自检说明' },
            needs_user_decision: false,
            summary: '需确认重构',
          });
          return { sessionId: 'impl-r21-good', replyText: '回执已落盘', workCompletedEvidence: true };
        }
        return {
          sessionId: 'eph-r21-good',
          replyText: fenceJson({
            invariants: [],
            anti_patch_self_check: { single_entry_preserved: false, duplicate_branches_cleaned: true, notes: '' },
            needs_user_decision: false,
            summary: '补齐缺失布尔值',
          }),
        };
      },
    });
    const outGood = await runnerGood.executeWorkflow(runGood.id, { forceSkipContextCheck: true });
    assert.equal(outGood.status, 'paused_for_user');
    assert.equal(outGood.pauseKind, 'anti_patch_self_check_failed');
    assert.deepEqual(outGood.invariants, ['原硬约束 1']);
    assert.match(outGood.pauseDetails || '', /原自检说明/);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R2-2 & R2-5: Format nudge resumes exec, refuses cross-session S2 adoption, and surfaces thread_exclusivity_unverified', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r12-r22-r25-'));
  try {
    const rp = makeIsoPaths(base, 'r22-r25');
    await fs.mkdir(rp.defaultWorkspace, { recursive: true });
    const docPath = path.join(rp.defaultWorkspace, 'spec.md');
    await fs.writeFile(docPath, 'SPEC', 'utf8');
    const store = new ReviewHubStore(rp);

    const makeReviewRun = (title) =>
      store.createRun({
        title,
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

    // Case 1: A malformed exec receipt must be nudged in the same managed session.
    const runExec = await makeReviewRun('R2-2 exec 原地催补');
    let execR2Calls = 0;
    const runnerExec = new ReviewHubRunner({
      store,
      maxAutoReceiptRepairs: 2,
      runTurn: async ({ role, endpoint, requireSameSession, codexChannel }) => {
        if (role === 'reviewer1') {
          return {
            sessionId: 'agy-r1-e',
            replyText: fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: 'R1 pass' }),
          };
        }
        execR2Calls += 1;
        if (execR2Calls === 1) {
          return { provider: 'codex', channel: 'exec', sessionId: 'codex-exec-s1', replyText: '缺 JSON 块' };
        }
        assert.equal(requireSameSession, true);
        assert.equal(endpoint.sessionId, 'codex-exec-s1');
        assert.equal(codexChannel, 'exec');
        return {
          provider: 'codex', channel: 'exec', sessionId: 'codex-exec-s1',
          replyText: fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: '原地催补通过' }),
        };
      },
    });
    const outExec = await runnerExec.executeWorkflow(runExec.id, { forceSkipContextCheck: true });
    assert.equal(execR2Calls, 2);
    assert.equal(outExec.status, 'completed');

    // Case 2 (R2-2): Even on non-exec channel, if nudge returns a different session S2 -> MUST reject S2 and NEVER overwrite S1!
    const runMismatch = await makeReviewRun('R2-2 催补返回新线程 S2 拦截');
    let misR2Calls = 0;
    const runnerMis = new ReviewHubRunner({
      store,
      maxAutoReceiptRepairs: 2,
      runTurn: async ({ role, requireSameSession }) => {
        if (role === 'reviewer1') {
          return {
            sessionId: 'agy-r1-m',
            replyText: fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: 'R1 pass' }),
          };
        }
        misR2Calls += 1;
        if (misR2Calls === 1) {
          return { provider: 'codex', channel: 'exec', sessionId: 'codex-s1', replyText: '缺 JSON 块' };
        }
        assert.equal(requireSameSession, true);
        return {
          provider: 'codex',
          channel: 'exec',
          sessionId: 'codex-s2-brand-new',
          replyText: fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: 'S2 猜了个 pass' }),
        };
      },
    });
    const outMis = await runnerMis.executeWorkflow(runMismatch.id, { forceSkipContextCheck: true });
    assert.equal(outMis.status, 'paused_for_user');
    assert.equal(outMis.pauseKind, 'invalid_receipt_readonly');
    assert.equal(outMis.participants.reviewer2.sessionId, 'codex-s1', 'Mismatched S2 MUST NOT overwrite bound S1');
    assert.equal(outMis.history.length, 0);

    // Case 3 (R2-5): Pre-nudge reuse check throws `thread_exclusivity_unverified` -> MUST surface pauseKind & recovery buttons (NOT swallow into 2-nudge message)!
    const runUnver = await makeReviewRun('R2-5 归属未核实暂停透传');
    let unverCalls = 0;
    const runnerUnver = new ReviewHubRunner({
      store,
      maxAutoReceiptRepairs: 2,
      runTurn: async ({ role }) => {
        if (role === 'reviewer1') {
          return {
            sessionId: 'agy-r1-u',
            replyText: fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: 'R1 pass' }),
          };
        }
        unverCalls += 1;
        if (unverCalls === 1) {
          return { provider: 'codex', channel: 'app-server', sessionId: 'codex-u1', replyText: '缺 JSON 块' };
        }
        const err = new Error('无法核实目标 Codex 对话排他状态');
        err.pauseKind = 'thread_exclusivity_unverified';
        throw err;
      },
    });
    const outUnver = await runnerUnver.executeWorkflow(runUnver.id, { forceSkipContextCheck: true });
    assert.equal(outUnver.status, 'paused_for_user');
    assert.equal(outUnver.pauseKind, 'thread_exclusivity_unverified');
    assert.match(outUnver.pauseActionSpec?.primaryAction?.label || '', /重试核查/);
    assert.ok(
      (outUnver.pauseActionSpec?.secondaryActions || []).some((a) => a?.payloadFlags?.useManagedNewCodexThread === true),
      'Must offer managed-new-thread secondary recovery button',
    );
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('R2-3 & R2-4: Relative workspace paths rejected across gate/patch/Codex, and already-bound runs reject cross-project workspace switch', async () => {
  const prevWsEnv = process.env.REVIEW_HUB_DEFAULT_WORKSPACE;
  delete process.env.REVIEW_HUB_DEFAULT_WORKSPACE;
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-r12-r23-r24-'));
  try {
    const rp = createRuntimePaths({
      stateDir: path.join(base, 'state'),
      defaultWorkspace: '',
      defaultProjectId: '',
      isolated: true,
    });
    const wsA = path.join(base, 'proj-a');
    const wsB = path.join(base, 'proj-b');
    await fs.mkdir(wsA, { recursive: true });
    await fs.mkdir(wsB, { recursive: true });
    const store = new ReviewHubStore(rp);

    // 1. R2-4: Relative paths ('.', '..', 'sub/dir') fail isAbsoluteWorkspacePath & Codex workspace-write check
    assert.equal(isAbsoluteWorkspacePath('.'), false);
    assert.equal(isAbsoluteWorkspacePath('..'), false);
    assert.equal(isAbsoluteWorkspacePath('relative/dir'), false);
    assert.equal(isAbsoluteWorkspacePath(wsA), true);

    await assert.rejects(
      () =>
        resolveCodexTurnOptions(
          { model: 'gpt-6.2-astra', effort: 'ultra' },
          'workspace-write',
          { workspacePath: '.', runtimePaths: rp },
        ),
      (err) => err?.code === 'WORKSPACE_REQUIRED' && err?.pauseKind === 'workspace_required',
    );

    // 2. Draft with relative '.' pauses at Gate 2c and refuses saving relative path via applyRunPatch
    const runRel = await store.createRun({
      title: 'R2-4 相对目录拦截',
      workspacePath: '.',
      participants: {
        impl: normalizeParticipant('impl', { label: 'Codex', provider: 'codex', defaultWritePolicy: 'workspace-write' }),
      },
      steps: [normalizeStep({ id: 'exec1', name: '实施', kind: 'execute', participants: ['impl'] }, 0)],
    });
    let calls = 0;
    const runner = new ReviewHubRunner({
      store,
      runTurn: async () => {
        calls += 1;
        return { sessionId: 's', replyText: '' };
      },
    });
    const pausedRel = await runner.executeWorkflow(runRel.id, { forceSkipContextCheck: true });
    assert.equal(pausedRel.status, 'paused_for_user');
    assert.equal(pausedRel.pauseKind, 'workspace_required');
    assert.equal(calls, 0);

    await assert.rejects(
      () => store.mutateRun(runRel.id, (cur) => applyRunPatch(cur, { workspacePath: '.' })),
      /绝对路径/,
    );

    // First-time valid absolute fill succeeds (upgrading from invalid '.')
    const boundA = await store.mutateRun(runRel.id, (cur) => applyRunPatch(cur, { workspacePath: wsA }));
    assert.equal(boundA.workspacePath, normalizeWorkspacePath(wsA));

    // 3. R2-3: Once bound to absolute Project A, switching to Project B on the same run is rejected!
    await assert.rejects(
      () => store.mutateRun(runRel.id, (cur) => applyRunPatch(cur, { workspacePath: wsB })),
      /不支持中途切换到其他项目/,
    );
    // Re-saving the SAME Project A path remains idempotent
    const sameA = await store.mutateRun(runRel.id, (cur) => applyRunPatch(cur, { workspacePath: wsA }));
    assert.equal(sameA.workspacePath, normalizeWorkspacePath(wsA));
  } finally {
    if (prevWsEnv !== undefined) process.env.REVIEW_HUB_DEFAULT_WORKSPACE = prevWsEnv;
    await fs.rm(base, { recursive: true, force: true });
  }
});
