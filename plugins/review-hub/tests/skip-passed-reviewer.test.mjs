import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRuntimePaths, getRunArtifactsDir } from '../scripts/paths.mjs';
import { executeDirectChatTurn } from '../scripts/direct-chat.mjs';
import {
  ReviewHubStore,
  ReviewHubRunner,
  normalizeParticipant,
  normalizeStep,
  resolveParallelReviewSkipPlan,
  shouldForceFullReviewOnEntry,
  projectPublicProgressEvent,
  buildClosingAuditSummaryMarkdown,
} from '../scripts/engine.mjs';
import {
  getLivePhaseMeta,
  getParticipantCardStatus,
  getParticipantActivityView,
  getParticipantLatestConclusion,
} from '../ui-src/ui-logic.mjs';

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

function fenceJson(obj, prose = '已完成核查。') {
  return `${prose}\n\`\`\`review-hub-json\n${JSON.stringify(obj, null, 2)}\n\`\`\``;
}

test('resolveParallelReviewSkipPlan & shouldForceFullReviewOnEntry enforce single-entry skip and reset boundaries', () => {
  const stepA = normalizeStep(
    { id: 'rev_design', name: '设计双审', kind: 'parallel_review', participants: ['r1', 'r2'] },
    0,
  );
  const stepB = normalizeStep(
    { id: 'rev_code', name: '代码双审', kind: 'parallel_review', participants: ['r1', 'r2'] },
    2,
  );
  const baseRun = {
    participants: {
      r1: normalizeParticipant('r1', { label: '评审1', provider: 'agy', model: 'gemini-4-neon-xhigh', sessionId: 's-r1', defaultWritePolicy: 'read-only' }),
      r2: normalizeParticipant('r2', { label: '评审2', provider: 'codex', model: 'gpt-6.2-astra', effort: 'ultra', sessionId: 's-r2', defaultWritePolicy: 'read-only' }),
    },
    history: [
      {
        seq: 1,
        stepId: 'rev_design',
        kind: 'parallel_review',
        iteration: 1,
        reviewers: [
          {
            participantId: 'r1',
            tagPrefix: 'R1',
            label: '评审1',
            provider: 'agy',
            sessionId: 's-r1',
            modelDisplay: 'gemini-4-neon-xhigh',
            parseOk: true,
            verdict: 'pass',
            patchRisk: 'none',
            blockingCount: 0,
            needsUserDecision: false,
            issues: [{ id: 'R1-1', severity: 'P2', title: '微小建议' }],
            summary: '设计结构清晰',
          },
          {
            participantId: 'r2',
            tagPrefix: 'R2',
            label: '评审2',
            provider: 'codex',
            sessionId: 's-r2',
            modelDisplay: 'gpt-6.2-astra (ultra)',
            parseOk: true,
            verdict: 'issues_found',
            patchRisk: 'none',
            blockingCount: 1,
            needsUserDecision: false,
            issues: [{ id: 'R2-1', severity: 'P1', title: '漏掉边界' }],
            summary: '发现 1 项边界问题',
          },
        ],
      },
    ],
  };

  // 1. Same-step re-review skips r1 and keeps r2 active (dropping old P2 issues from carried r1)
  const plan = resolveParallelReviewSkipPlan(baseRun, stepA);
  assert.equal(plan.reason, 'skip_prior_pass');
  assert.deepEqual(plan.skippedPids, ['r1']);
  assert.deepEqual(plan.activeParticipantIds, ['r2']);
  assert.equal(plan.carriedReviewers.length, 1);
  assert.equal(plan.carriedReviewers[0].carriedPass, true);
  assert.equal(plan.carriedReviewers[0].carriedFromIteration, 1);
  assert.deepEqual(plan.carriedReviewers[0].issues, []);
  assert.match(plan.carriedReviewers[0].summary, /沿用第 1 轮通过.*设计结构清晰/);

  // 2. Different review step -> full review
  const diffStepPlan = resolveParallelReviewSkipPlan(baseRun, stepB);
  assert.equal(diffStepPlan.reason, 'different_review_step');
  assert.deepEqual(diffStepPlan.activeParticipantIds, ['r1', 'r2']);
  assert.deepEqual(diffStepPlan.skippedPids, []);

  // 3. forceFullReview -> full review
  const forcedPlan = resolveParallelReviewSkipPlan(baseRun, stepA, { forceFullReview: true });
  assert.equal(forcedPlan.reason, 'forced_full_review');
  assert.deepEqual(forcedPlan.activeParticipantIds, ['r1', 'r2']);

  // 4. Reviewer config/model changed or session cleared -> re-runs that reviewer
  const changedModelRun = {
    ...baseRun,
    participants: {
      ...baseRun.participants,
      r1: { ...baseRun.participants.r1, model: 'gemini-4-pro-high' },
    },
  };
  assert.deepEqual(resolveParallelReviewSkipPlan(changedModelRun, stepA).activeParticipantIds, ['r1', 'r2']);

  const clearedSessionRun = {
    ...baseRun,
    participants: {
      ...baseRun.participants,
      r1: { ...baseRun.participants.r1, sessionId: null },
    },
  };
  assert.deepEqual(resolveParallelReviewSkipPlan(clearedSessionRun, stepA).activeParticipantIds, ['r1', 'r2']);

  // 5. Suspect patchRisk is NOT treated as skippable clean pass
  const suspectRun = structuredClone(baseRun);
  suspectRun.history[0].reviewers[0].patchRisk = 'suspect';
  assert.deepEqual(resolveParallelReviewSkipPlan(suspectRun, stepA).activeParticipantIds, ['r1', 'r2']);

  // 6. All reviewers passed in prior round -> NEVER skips all (runs full review, e.g. after gate rejection!)
  const allPassedRun = structuredClone(baseRun);
  allPassedRun.history[0].reviewers[1].verdict = 'pass';
  allPassedRun.history[0].reviewers[1].blockingCount = 0;
  allPassedRun.history[0].reviewers[1].issues = [];
  const allPassPlan = resolveParallelReviewSkipPlan(allPassedRun, stepA);
  assert.equal(allPassPlan.reason, 'prior_round_all_passed');
  assert.deepEqual(allPassPlan.activeParticipantIds, ['r1', 'r2']);

  // 7. Entry force-full-review policy checks
  assert.equal(shouldForceFullReviewOnEntry({ status: 'paused_step', pauseKind: 'step' }, stepA), false);
  assert.equal(shouldForceFullReviewOnEntry({ status: 'error', pauseKind: 'error' }, stepA, { prevStepIdx: 0, targetStepIdx: 0, explicitStepTarget: true }), false);
  assert.equal(shouldForceFullReviewOnEntry({ status: 'paused_for_user', pauseKind: 'invalid_receipt_readonly' }, stepA, { prevStepIdx: 0, targetStepIdx: 0, explicitStepTarget: true }), false);
  assert.equal(shouldForceFullReviewOnEntry({ status: 'paused_for_user', pauseKind: 'review_input_changed' }, stepA), true);
  assert.equal(shouldForceFullReviewOnEntry({ status: 'paused_for_user', pauseKind: 'review_max_loops' }, stepA), true);
  assert.equal(shouldForceFullReviewOnEntry({ status: 'paused_for_user', pauseKind: 'blind_review_contaminated' }, stepA), true);
  assert.equal(shouldForceFullReviewOnEntry({ status: 'paused_step', pauseKind: 'step' }, stepA, { hasUserDecisionNote: true }), true);
  assert.equal(shouldForceFullReviewOnEntry({ status: 'paused_step', pauseKind: 'step' }, stepA, { prevStepIdx: 1, targetStepIdx: 0, explicitStepTarget: true }), true);
  assert.equal(shouldForceFullReviewOnEntry({ status: 'completed' }, stepA), true);
});

test('E2E: auto-skips already-PASS reviewer across 3 rounds without double-wrapping, keeps blind isolation, omits phantom public copy, and drops old P2 issues', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-skip-pass-e2e-'));
  try {
    const rt = makeIsoPaths(base, 'iso');
    await fs.mkdir(rt.defaultWorkspace, { recursive: true });
    await fs.writeFile(path.join(rt.defaultWorkspace, 'spec.md'), 'SPEC-V1', 'utf8');
    const store = new ReviewHubStore(rt);

    const run = await store.createRun({
      title: '单边通过自动跳过 3 轮闭环测试',
      workspacePath: rt.defaultWorkspace,
      extraDocPaths: ['spec.md'],
      autoFlow: true,
      participants: {
        r1: normalizeParticipant('r1', { label: 'AgY评审', provider: 'agy', defaultWritePolicy: 'read-only' }),
        r2: normalizeParticipant('r2', { label: 'Codex评审', provider: 'codex', defaultWritePolicy: 'read-only' }),
        owner: normalizeParticipant('owner', { label: '设计主责', provider: 'agy', defaultWritePolicy: 'workspace-write' }),
      },
      steps: [
        normalizeStep({ id: 'rev', name: '双评审', kind: 'parallel_review', participants: ['r1', 'r2'], maxLoops: 5, onPass: 'complete' }, 0),
        normalizeStep({ id: 'fix', name: '裁决修订', kind: 'triage', writePolicy: 'workspace-write', participants: ['owner'], loopTargetStepId: 'rev' }, 1),
      ],
    });

    const dispatched = [];
    const r2Prompts = [];
    let r2Calls = 0;
    let triageCalls = 0;
    const triageExpectedIssuePrompts = [];

    const runner = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: true, used: 10000, max: 200000, pct: 5 }),
      runTurn: async ({ role, endpoint, promptText, resultFilePath }) => {
        dispatched.push(role);
        if (role === 'r1') {
          return {
            sessionId: 'sess-r1',
            replyText: fenceJson({
              verdict: 'pass',
              patch_risk: 'none',
              needs_user_decision: false,
              verification_coverage: ['已通读 spec.md 全文'],
              issues: [{ id: 'R1-1', severity: 'P2', title: 'R1_SECRET_P2_NOTE', file_refs: ['spec.md:1'], evidence: '可选润色' }],
              summary: 'R1_SECRET_SUMMARY_ROUND1',
            }),
          };
        }
        if (role === 'r2') {
          r2Calls += 1;
          r2Prompts.push(promptText);
          if (r2Calls === 1) {
            return {
              sessionId: 'sess-r2',
              channel: 'exec',
              replyText: fenceJson({
                verdict: 'issues_found',
                patch_risk: 'none',
                needs_user_decision: false,
                issues: [{ id: 'R2-1', severity: 'P1', title: '首轮阻塞问题', file_refs: ['spec.md:1'], evidence: '缺少字段' }],
                summary: '发现首轮阻塞项',
              }),
            };
          }
          if (r2Calls === 2) {
            return {
              sessionId: 'sess-r2',
              channel: 'exec',
              replyText: fenceJson({
                verdict: 'issues_found',
                patch_risk: 'none',
                needs_user_decision: false,
                issues: [{ id: 'R2-2', severity: 'P1', title: '次轮新增边界', file_refs: ['spec.md:1'], evidence: '回退遗漏' }],
                summary: '次轮还有 1 项边界',
              }),
            };
          }
          return {
            sessionId: 'sess-r2',
            channel: 'exec',
            replyText: fenceJson({
              verdict: 'pass',
              patch_risk: 'none',
              needs_user_decision: false,
              issues: [],
              summary: '三轮全部闭合通过',
            }),
          };
        }
        if (role === 'owner') {
          triageCalls += 1;
          triageExpectedIssuePrompts.push(promptText);
          const disps =
            triageCalls === 1
              ? [
                  { issue_id: 'R1-1', action: 'REJECT', reason: 'P2 备忘暂不改', entry_point_check: '无需改动' },
                  { issue_id: 'R2-1', action: 'ACCEPT_FIX', reason: '已补字段', entry_point_check: 'spec.md' },
                ]
              : [{ issue_id: 'R2-2', action: 'ACCEPT_FIX', reason: '已补回退', entry_point_check: 'spec.md' }];
          const receipt = {
            invariants: ['单机桌面使用场景'],
            dispositions: disps,
            anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: `已修订第 ${triageCalls} 轮` },
            needs_user_decision: false,
            summary: `第 ${triageCalls} 轮裁决修订完成`,
          };
          if (resultFilePath) await fs.writeFile(resultFilePath, JSON.stringify(receipt), 'utf8');
          return { sessionId: 'sess-owner', replyText: `已完成第 ${triageCalls} 轮修改。` };
        }
        throw new Error(`Unexpected role: ${role}`);
      },
    });

    const finished = await runner.executeWorkflow(run.id);
    assert.equal(finished.status, 'completed');

    // r1 ONLY ran once (Round 1); Rounds 2 & 3 dispatched ONLY r2!
    assert.equal(dispatched.filter((r) => r === 'r1').length, 1);
    assert.equal(dispatched.filter((r) => r === 'r2').length, 3);
    assert.equal(triageCalls, 2);

    // Blind review & stable tagPrefix: r2 Round 2/3 prompts keep R2 tagPrefix and NEVER leak r1's summary!
    assert.match(r2Prompts[1], /第 2 轮 · R2 独立只读评审/);
    assert.match(r2Prompts[2], /第 3 轮 · R2 独立只读评审/);
    assert.doesNotMatch(r2Prompts[1], /R1_SECRET_SUMMARY_ROUND1/);
    assert.doesNotMatch(r2Prompts[2], /R1_SECRET_SUMMARY_ROUND1/);

    // Triage Round 2 MUST NOT see or be required to re-triage R1's old P2 note R1-1!
    assert.doesNotMatch(triageExpectedIssuePrompts[1], /R1_SECRET_P2_NOTE/);

    // History entries preserve full 2/2 reviewers in original order without double-wrapping summary!
    const revHistories = finished.history.filter((h) => h.kind === 'parallel_review');
    assert.equal(revHistories.length, 3);
    assert.deepEqual(
      revHistories[2].reviewers.map((r) => r.participantId),
      ['r1', 'r2'],
    );
    const carriedR1Round3 = revHistories[2].reviewers[0];
    assert.equal(carriedR1Round3.carriedPass, true);
    assert.equal(carriedR1Round3.carriedFromIteration, 1);
    assert.equal(carriedR1Round3.summary.split('沿用第 1 轮通过').length - 1, 1, 'carried summary must never double-wrap');

    // Zone C public copies on Round 2 & 3 exist ONLY for r2 (no phantom r1 copy or dangling pendingPublicCopies!)
    assert.equal((finished.pendingPublicCopies || []).length, 0);
    const artRoot = getRunArtifactsDir(rt.defaultWorkspace, run.id, rt);
    const revDirs = (await fs.readdir(artRoot)).filter((d) => d.includes('-rev')).sort();
    assert.equal(revDirs.length, 3);
    await fs.access(path.join(artRoot, revDirs[0], 'r1-reply.md'));
    await fs.access(path.join(artRoot, revDirs[0], 'r2-reply.md'));
    await assert.rejects(() => fs.access(path.join(artRoot, revDirs[1], 'r1-reply.md')));
    await fs.access(path.join(artRoot, revDirs[1], 'r2-reply.md'));

    // Closing audit summary notes carried pass transparently
    const auditMd = buildClosingAuditSummaryMarkdown(finished);
    assert.match(auditMd, /沿用第 1 轮通过/);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('E2E reset boundaries: rotateReviewersNextTurn, review_input_changed rerun, and gate-rejection loop all run ALL reviewers fresh', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-skip-reset-'));
  try {
    const rt = makeIsoPaths(base, 'iso');
    await fs.mkdir(rt.defaultWorkspace, { recursive: true });
    const specPath = path.join(rt.defaultWorkspace, 'spec.md');
    await fs.writeFile(specPath, 'SPEC-V1', 'utf8');
    const store = new ReviewHubStore(rt);

    // --- Sub-case A: rotateReviewersNextTurn forces BOTH reviewers to run fresh ---
    const runRotate = await store.createRun({
      title: '换新对话重置全审测试',
      workspacePath: rt.defaultWorkspace,
      extraDocPaths: ['spec.md'],
      autoFlow: false,
      participants: {
        r1: normalizeParticipant('r1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }),
        r2: normalizeParticipant('r2', { label: 'R2', provider: 'codex', defaultWritePolicy: 'read-only' }),
        owner: normalizeParticipant('owner', { label: 'D', provider: 'agy', defaultWritePolicy: 'workspace-write' }),
      },
      steps: [
        normalizeStep({ id: 'rev', name: '双审', kind: 'parallel_review', participants: ['r1', 'r2'], onPass: 'complete' }, 0),
        normalizeStep({ id: 'fix', name: '修', kind: 'triage', writePolicy: 'workspace-write', participants: ['owner'], loopTargetStepId: 'rev' }, 1),
      ],
    });

    const rotCalls = [];
    let rotRound = 0;
    const runnerRotate = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: true, used: 1000, max: 200000, pct: 1 }),
      runTurn: async ({ role, resultFilePath }) => {
        rotCalls.push(role);
        if (role === 'owner') {
          const obj = {
            dispositions: [{ issue_id: 'R2-1', action: 'ACCEPT_FIX', reason: '已修', entry_point_check: 'spec.md' }],
            anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: 'ok' },
            needs_user_decision: false,
            summary: '已修',
          };
          if (resultFilePath) await fs.writeFile(resultFilePath, JSON.stringify(obj), 'utf8');
          return { sessionId: 's-owner', replyText: '已修' };
        }
        if (rotRound === 0 && role === 'r2') {
          return {
            sessionId: 's-r2-1',
            channel: 'exec',
            replyText: fenceJson({
              verdict: 'issues_found',
              patch_risk: 'none',
              issues: [{ id: 'R2-1', severity: 'P1', title: '问题' }],
              summary: '有阻塞',
            }),
          };
        }
        return {
          sessionId: `s-${role}-${rotRound + 1}`,
          channel: role === 'r2' ? 'exec' : undefined,
          replyText: fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: '通过' }),
        };
      },
    });

    // Round 1 (single-step pauses before triage)
    const afterR1 = await runnerRotate.executeWorkflow(runRotate.id);
    assert.equal(afterR1.status, 'paused_step');
    // Triage runs and pauses before Round 2 review
    const afterTriage = await runnerRotate.executeWorkflow(runRotate.id);
    assert.equal(afterTriage.status, 'paused_step');
    // User flips rotateReviewersNextTurn = true before Round 2!
    await store.mutateRun(runRotate.id, (cur) => {
      cur.rotateReviewersNextTurn = true;
    });
    rotRound = 1;
    rotCalls.length = 0;
    const afterR2 = await runnerRotate.executeWorkflow(runRotate.id);
    assert.equal(afterR2.status, 'completed');
    assert.deepEqual(rotCalls.sort(), ['r1', 'r2'], 'rotateReviewersNextTurn MUST force both reviewers to run fresh');

    // --- Sub-case B: review_input_changed -> manual rerun runs BOTH reviewers fresh ---
    const runDrift = await store.createRun({
      title: '漂移重跑重置全审测试',
      workspacePath: rt.defaultWorkspace,
      extraDocPaths: ['spec.md'],
      autoFlow: true,
      participants: {
        r1: normalizeParticipant('r1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }),
        r2: normalizeParticipant('r2', { label: 'R2', provider: 'codex', defaultWritePolicy: 'read-only' }),
        owner: normalizeParticipant('owner', { label: 'D', provider: 'agy', defaultWritePolicy: 'workspace-write' }),
      },
      steps: [
        normalizeStep({ id: 'rev', name: '双审', kind: 'parallel_review', participants: ['r1', 'r2'], onPass: 'complete' }, 0),
        normalizeStep({ id: 'fix', name: '修', kind: 'triage', writePolicy: 'workspace-write', participants: ['owner'], loopTargetStepId: 'rev' }, 1),
      ],
    });

    let driftedOnce = false;
    const driftRound2Roles = [];
    const runnerDrift = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: true, used: 1000, max: 200000, pct: 1 }),
      runTurn: async ({ role }) => {
        if (!driftedOnce && role === 'r2') {
          driftedOnce = true;
          await fs.writeFile(specPath, 'SPEC-V2-DRIFTED', 'utf8');
          return {
            sessionId: 's-drift-r2',
            channel: 'exec',
            replyText: fenceJson({
              verdict: 'issues_found',
              patch_risk: 'none',
              issues: [{ id: 'R2-1', severity: 'P1', title: '阻塞' }],
              summary: '漂移前打回',
            }),
          };
        }
        if (driftedOnce) driftRound2Roles.push(role);
        return {
          sessionId: `s-drift-${role}`,
          channel: role === 'r2' ? 'exec' : undefined,
          replyText: fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: '通过' }),
        };
      },
    });

    const pausedDrift = await runnerDrift.executeWorkflow(runDrift.id);
    assert.equal(pausedDrift.status, 'paused_for_user');
    assert.equal(pausedDrift.pauseKind, 'review_input_changed');
    driftRound2Roles.length = 0;
    // User clicks "↻ 重跑本阶段" on review_input_changed -> MUST dispatch BOTH r1 and r2!
    const doneDrift = await runnerDrift.executeWorkflow(runDrift.id, {
      targetStepId: 'rev',
      startFromStepIndex: 0,
    });
    assert.equal(doneDrift.status, 'completed');
    assert.deepEqual(driftRound2Roles.sort(), ['r1', 'r2'], 'manual rerun from review_input_changed MUST run all reviewers');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('E2E partial-crash resume: preserves carried pass for skipped slot in 3-reviewer round AND never overwrites an in-flight forced full-review slot', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-skip-crash-'));
  try {
    const rt = makeIsoPaths(base, 'iso');
    await fs.mkdir(rt.defaultWorkspace, { recursive: true });
    await fs.writeFile(path.join(rt.defaultWorkspace, 'spec.md'), 'SPEC-V1', 'utf8');
    const store = new ReviewHubStore(rt);

    // --- Case 1: 3 reviewers [r1, r2, r3], Round 1 r1=pass, r2=fail, r3=fail.
    // Round 2 skips r1, dispatches r2 & r3; r2 submits, r3 crashes -> resume skips r1, recovers r2, runs ONLY r3!
    const run3 = await store.createRun({
      title: '3评审跳过与断点恢复协同测试',
      workspacePath: rt.defaultWorkspace,
      extraDocPaths: ['spec.md'],
      autoFlow: true,
      participants: {
        r1: normalizeParticipant('r1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }),
        r2: normalizeParticipant('r2', { label: 'R2', provider: 'agy', defaultWritePolicy: 'read-only' }),
        r3: normalizeParticipant('r3', { label: 'R3', provider: 'agy', defaultWritePolicy: 'read-only' }),
        owner: normalizeParticipant('owner', { label: 'D', provider: 'agy', defaultWritePolicy: 'workspace-write' }),
      },
      steps: [
        normalizeStep({ id: 'rev', name: '三评审', kind: 'parallel_review', participants: ['r1', 'r2', 'r3'], onPass: 'complete' }, 0),
        normalizeStep({ id: 'fix', name: '修', kind: 'triage', writePolicy: 'workspace-write', participants: ['owner'], loopTargetStepId: 'rev' }, 1),
      ],
    });

    const r2Round2Reply = fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: 'R2二轮通过' });
    let r3FailedInRound2 = false;
    let triageCount = 0;
    const callsByPhase = { beforeCrash: [], afterResume: [] };
    let resumedPhase = false;

    const runner3 = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: true, used: 1000, max: 200000, pct: 1 }),
      recoverSlotReply: async ({ pid }) => (pid === 'r2' ? r2Round2Reply : ''),
      runTurn: async ({ role, resultFilePath }) => {
        (resumedPhase ? callsByPhase.afterResume : callsByPhase.beforeCrash).push(role);
        if (role === 'owner') {
          triageCount += 1;
          const obj = {
            dispositions: [
              { issue_id: 'R2-1', action: 'ACCEPT_FIX', reason: '已修', entry_point_check: 'spec.md' },
              { issue_id: 'R3-1', action: 'ACCEPT_FIX', reason: '已修', entry_point_check: 'spec.md' },
            ],
            anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: 'ok' },
            needs_user_decision: false,
            summary: '已修',
          };
          if (resultFilePath) await fs.writeFile(resultFilePath, JSON.stringify(obj), 'utf8');
          return { sessionId: 's-owner', replyText: '已修', processStopped: true, workCompletedEvidence: true };
        }
        if (triageCount === 0) {
          if (role === 'r1') {
            return {
              sessionId: 's-r1',
              replyText: fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: 'R1首轮通过' }),
              processStopped: true,
              workCompletedEvidence: true,
            };
          }
          return {
            sessionId: `s-${role}`,
            replyText: fenceJson({
              verdict: 'issues_found',
              patch_risk: 'none',
              issues: [{ id: `${role.toUpperCase()}-1`, severity: 'P1', title: '首轮问题' }],
              summary: '需修',
            }),
            processStopped: true,
            workCompletedEvidence: true,
          };
        }
        // Round 2
        if (role === 'r2') {
          return { sessionId: 's-r2', replyText: r2Round2Reply, processStopped: true, workCompletedEvidence: true };
        }
        if (role === 'r3' && !r3FailedInRound2) {
          r3FailedInRound2 = true;
          throw new Error('r3 transient crash in round 2');
        }
        return {
          sessionId: 's-r3',
          replyText: fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: 'R3补跑通过' }),
          processStopped: true,
          workCompletedEvidence: true,
        };
      },
    });

    const crashed = await runner3.executeWorkflow(run3.id);
    assert.equal(crashed.status, 'error');
    // Before crash: Round 1 (r1, r2, r3) + owner + Round 2 (ONLY r2, r3 — r1 skipped!)
    assert.equal(callsByPhase.beforeCrash.filter((r) => r === 'r1').length, 1);

    resumedPhase = true;
    const recovered = await runner3.executeWorkflow(run3.id);
    assert.equal(recovered.status, 'completed');
    // After resume: ONLY r3 ran (r1 stayed skipped/carried, r2 recovered from mf-2)!
    assert.deepEqual(callsByPhase.afterResume, ['r3']);
    const finalRev = recovered.history.filter((h) => h.kind === 'parallel_review').slice(-1)[0];
    assert.deepEqual(
      finalRev.reviewers.map((r) => ({ id: r.participantId, carried: Boolean(r.carriedPass), verdict: r.verdict })),
      [
        { id: 'r1', carried: true, verdict: 'pass' },
        { id: 'r2', carried: false, verdict: 'pass' },
        { id: 'r3', carried: false, verdict: 'pass' },
      ],
    );

    // --- Case 2: Forced full re-review crashed after r2 submitted and r1 failed ->
    // resuming from error MUST run r1 (NOT substitute r1's stale Round 1 pass)! ---
    const runFullCrash = await store.createRun({
      title: '强制全审中途崩溃恢复不误跳过测试',
      workspacePath: rt.defaultWorkspace,
      extraDocPaths: ['spec.md'],
      autoFlow: true,
      participants: {
        r1: normalizeParticipant('r1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }),
        r2: normalizeParticipant('r2', { label: 'R2', provider: 'agy', defaultWritePolicy: 'read-only' }),
      },
      steps: [
        normalizeStep({ id: 'rev', name: '双审', kind: 'parallel_review', participants: ['r1', 'r2'], onPass: 'complete' }, 0),
      ],
    });
    // Seed Round 1 committed history where r1 passed & r2 failed, paused on review_no_next_step
    await store.mutateRun(runFullCrash.id, (cur) => {
      cur.status = 'paused_for_user';
      cur.pauseKind = 'review_no_next_step';
      cur.steps[0].runCount = 1;
      cur.participants.r1.sessionId = 's-fc-r1';
      cur.participants.r2.sessionId = 's-fc-r2';
      cur.spawnedSessions = [
        { provider: 'agy', sessionId: 's-fc-r1', creationOrigin: 'hub_spawned', readonlyProfile: true },
        { provider: 'agy', sessionId: 's-fc-r2', creationOrigin: 'hub_spawned', readonlyProfile: true },
      ];
      cur.history = [
        {
          seq: 1,
          stepId: 'rev',
          stepName: '双审',
          kind: 'parallel_review',
          iteration: 1,
          completedAt: new Date(Date.now() - 5000).toISOString(),
          reviewInputManifestId: 'mf-old-1',
          reviewers: [
            {
              participantId: 'r1',
              tagPrefix: 'R1',
              label: 'R1',
              provider: 'agy',
              sessionId: 's-fc-r1',
              modelDisplay: cur.participants.r1.model,
              parseOk: true,
              verdict: 'pass',
              patchRisk: 'none',
              blockingCount: 0,
              needsUserDecision: false,
              issues: [],
              summary: '旧一轮通过',
            },
            {
              participantId: 'r2',
              tagPrefix: 'R2',
              label: 'R2',
              provider: 'agy',
              sessionId: 's-fc-r2',
              modelDisplay: cur.participants.r2.model,
              parseOk: true,
              verdict: 'issues_found',
              patchRisk: 'none',
              blockingCount: 1,
              needsUserDecision: false,
              issues: [{ id: 'R2-1', severity: 'P1', title: '阻塞' }],
              summary: '旧一轮打回',
            },
          ],
        },
      ];
    });

    const fcR2Reply = fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: '新全审R2通过' });
    let fcR1CrashedOnce = false;
    const fcResumeCalls = [];
    let fcInResume = false;
    const runnerFC = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: true, used: 1000, max: 200000, pct: 1 }),
      recoverSlotReply: async ({ pid }) => (pid === 'r2' ? fcR2Reply : ''),
      runTurn: async ({ role }) => {
        if (fcInResume) fcResumeCalls.push(role);
        if (role === 'r1' && !fcR1CrashedOnce) {
          fcR1CrashedOnce = true;
          throw new Error('r1 crashed during forced full rerun');
        }
        if (role === 'r2') {
          return { sessionId: 's-fc-r2', replyText: fcR2Reply, processStopped: true, workCompletedEvidence: true };
        }
        return {
          sessionId: 's-fc-r1',
          replyText: fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: '新全审R1真跑通过' }),
          processStopped: true,
          workCompletedEvidence: true,
        };
      },
    });

    // Forced full re-run from review_no_next_step: r2 submits, r1 crashes!
    const fcErr = await runnerFC.executeWorkflow(runFullCrash.id);
    assert.equal(fcErr.status, 'error');
    fcInResume = true;
    // Resuming from error MUST dispatch r1 (in-flight in mf-2) and recover r2, NOT carry stale Round 1 r1!
    const fcDone = await runnerFC.executeWorkflow(runFullCrash.id);
    assert.equal(fcDone.status, 'completed');
    assert.deepEqual(fcResumeCalls, ['r1']);
    const fcLast = fcDone.history.slice(-1)[0];
    assert.equal(fcLast.reviewers[0].carriedPass, undefined);
    assert.equal(fcLast.reviewers[0].summary, '新全审R1真跑通过');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('UI projections & blind-safe LiveActivity support skipped_prior_pass cleanly without extra buttons', () => {
  const proj = projectPublicProgressEvent(
    { slotId: 'r1', slotLabel: 'R1', provider: 'agy', phase: 'skipped_prior_pass', message: 'SHOULD_BE_STRIPPED' },
    { blindReviewInFlight: true },
  );
  assert.equal(proj.phase, 'skipped_prior_pass');
  assert.equal(proj.summary, '上轮已通过，本轮自动跳过');
  assert.doesNotMatch(proj.summary, /SHOULD_BE_STRIPPED/);

  assert.equal(getLivePhaseMeta('skipped_prior_pass', { isReviewStep: true }).label, '⚡ 沿用上轮通过');

  const run = {
    status: 'running',
    currentStepIndex: 0,
    steps: [{ id: 'rev', name: '双审', kind: 'parallel_review', participants: ['r1', 'r2'] }],
    participants: { r1: { id: 'r1', label: 'R1' }, r2: { id: 'r2', label: 'R2' } },
    history: [
      {
        kind: 'parallel_review',
        stepId: 'rev',
        stepName: '双审',
        iteration: 2,
        reviewers: [
          {
            participantId: 'r1',
            parseOk: true,
            verdict: 'pass',
            patchRisk: 'none',
            issues: [],
            carriedPass: true,
            carriedFromIteration: 1,
            summary: '沿用第 1 轮通过（已跳过重复送审）：没问题',
          },
        ],
      },
    ],
  };

  const liveActivity = { slots: { r1: { phase: 'skipped_prior_pass' }, r2: { phase: 'running', startedAtMs: 1000 } } };
  const st1 = getParticipantCardStatus(run, 'r1', { liveActivity, nowMs: 11_000 });
  assert.equal(st1.label, '⚡ 沿用上轮通过');
  assert.equal(st1.cls, 'healthy');
  assert.equal(st1.isSubmitted, true);
  assert.equal(st1.inCurrentRound, true);

  const act1 = getParticipantActivityView(run, 'r1', { liveActivity, nowMs: 11_000 });
  assert.equal(act1.mode, 'submitted');
  assert.equal(act1.phase, 'skipped_prior_pass');
  assert.match(act1.headline, /自动跳过/);

  const conc1 = getParticipantLatestConclusion(run, 'r1');
  assert.equal(conc1.tagLabel, '✅ 沿用通过');
  assert.equal(conc1.tagCls, 'healthy');

  // When peer r1 is skipped_prior_pass and r2 finishes, r2 does NOT falsely claim "等待另一位评审完成"
  const liveR2Done = { slots: { r1: { phase: 'skipped_prior_pass' }, r2: { phase: 'submitted_waiting_peer', elapsedSec: 12 } } };
  const act2 = getParticipantActivityView(run, 'r2', { liveActivity: liveR2Done, nowMs: 12_000 });
  assert.equal(act2.mode, 'submitted');
  assert.match(act2.headline, /正在整理结果/);
});

test('Self-audit fixes: mid-loop userDecisions, direct-chat coaching on a reviewer, pre-dispatch readonly gate preserving forced full review, and reordered tagPrefix', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-skip-audit-fixes-'));
  try {
    const rt = makeIsoPaths(base, 'iso');
    await fs.mkdir(rt.defaultWorkspace, { recursive: true });
    await fs.writeFile(path.join(rt.defaultWorkspace, 'spec.md'), 'SPEC-V1', 'utf8');
    const store = new ReviewHubStore(rt);

    const revAt = new Date(Date.now() - 10_000).toISOString();
    const olderNoteAt = new Date(Date.now() - 20_000).toISOString();
    const newerNoteAt = new Date(Date.now() - 2_000).toISOString();

    const stepReordered = normalizeStep(
      { id: 'rev', name: '双审', kind: 'parallel_review', participants: ['r2', 'r1'] },
      0,
    );
    const runBase = {
      participants: {
        r1: normalizeParticipant('r1', { label: 'R1', provider: 'agy', model: 'gemini-4-neon-xhigh', sessionId: 's-r1', defaultWritePolicy: 'read-only' }),
        r2: normalizeParticipant('r2', { label: 'R2', provider: 'codex', model: 'gpt-6.2-astra', effort: 'ultra', sessionId: 's-r2', defaultWritePolicy: 'read-only' }),
      },
      userDecisions: [{ at: olderNoteAt, stepId: 'rev', note: '首轮之前的旧备注' }],
      history: [
        {
          seq: 1,
          stepId: 'rev',
          kind: 'parallel_review',
          iteration: 1,
          completedAt: revAt,
          reviewers: [
            {
              participantId: 'r1',
              tagPrefix: 'R1',
              label: 'R1',
              provider: 'agy',
              sessionId: 's-r1',
              modelDisplay: 'gemini-4-neon-xhigh',
              parseOk: true,
              verdict: 'pass',
              patchRisk: 'none',
              blockingCount: 0,
              needsUserDecision: false,
              issues: [],
              summary: '通过',
            },
            {
              participantId: 'r2',
              tagPrefix: 'R2',
              label: 'R2',
              provider: 'codex',
              sessionId: 's-r2',
              modelDisplay: 'gpt-6.2-astra (ultra)',
              parseOk: true,
              verdict: 'issues_found',
              patchRisk: 'none',
              blockingCount: 1,
              needsUserDecision: false,
              issues: [{ id: 'R2-1', severity: 'P1', title: '阻塞' }],
              summary: '有阻塞',
            },
          ],
        },
      ],
    };

    // 1. Older userDecision does NOT block skip; reordered [r2, r1] gives carried r1 tagPrefix 'R2' (no collision with r2's 'R1')
    const reorderedPlan = resolveParallelReviewSkipPlan(runBase, stepReordered);
    assert.equal(reorderedPlan.reason, 'skip_prior_pass');
    assert.deepEqual(reorderedPlan.skippedPids, ['r1']);
    assert.equal(reorderedPlan.carriedReviewers[0].tagPrefix, 'R2');

    // 2. New userDecision added AFTER Round 1 (e.g. during triage escalation) resets to full review!
    const runWithNewDecision = {
      ...runBase,
      userDecisions: [...runBase.userDecisions, { at: newerNoteAt, stepId: 'triage', note: '改用方案 B！' }],
    };
    const decPlan = resolveParallelReviewSkipPlan(runWithNewDecision, stepReordered);
    assert.equal(decPlan.reason, 'new_user_decision_after_prior_review');
    assert.deepEqual(decPlan.activeParticipantIds, ['r2', 'r1']);

    // 3. Direct chat with a passed reviewer stamps `lastDirectChatAt` -> re-runs that reviewer while leaving untouched passed peers skipped!
    const dcRun = await store.createRun({
      title: '直接对话叮嘱评委后下轮重审测试',
      workspacePath: rt.defaultWorkspace,
      extraDocPaths: ['spec.md'],
      participants: {
        r1: normalizeParticipant('r1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }),
        r2: normalizeParticipant('r2', { label: 'R2', provider: 'agy', defaultWritePolicy: 'read-only' }),
        r3: normalizeParticipant('r3', { label: 'R3', provider: 'agy', defaultWritePolicy: 'read-only' }),
      },
      steps: [
        normalizeStep({ id: 'rev', name: '三审', kind: 'parallel_review', participants: ['r1', 'r2', 'r3'], onPass: 'complete' }, 0),
      ],
    });
    await store.mutateRun(dcRun.id, (cur) => {
      cur.status = 'paused_step';
      cur.participants.r1.sessionId = 's-dc-r1';
      cur.participants.r2.sessionId = 's-dc-r2';
      cur.participants.r3.sessionId = 's-dc-r3';
      cur.spawnedSessions = [
        { provider: 'agy', sessionId: 's-dc-r1', creationOrigin: 'hub_spawned', readonlyProfile: true },
        { provider: 'agy', sessionId: 's-dc-r2', creationOrigin: 'hub_spawned', readonlyProfile: true },
        { provider: 'agy', sessionId: 's-dc-r3', creationOrigin: 'hub_spawned', readonlyProfile: true },
      ];
      cur.history = [
        {
          seq: 1,
          stepId: 'rev',
          kind: 'parallel_review',
          iteration: 1,
          completedAt: revAt,
          reviewers: [
            { participantId: 'r1', label: 'R1', provider: 'agy', sessionId: 's-dc-r1', modelDisplay: cur.participants.r1.model, parseOk: true, verdict: 'pass', patchRisk: 'none', blockingCount: 0, issues: [], summary: 'R1通过' },
            { participantId: 'r2', label: 'R2', provider: 'agy', sessionId: 's-dc-r2', modelDisplay: cur.participants.r2.model, parseOk: true, verdict: 'pass', patchRisk: 'none', blockingCount: 0, issues: [], summary: 'R2通过' },
            { participantId: 'r3', label: 'R3', provider: 'agy', sessionId: 's-dc-r3', modelDisplay: cur.participants.r3.model, parseOk: true, verdict: 'issues_found', patchRisk: 'none', blockingCount: 1, issues: [{ id: 'R3-1', severity: 'P1', title: '阻塞' }], summary: 'R3阻塞' },
          ],
        },
      ];
    });
    await executeDirectChatTurn({
      store,
      runId: dcRun.id,
      pid: 'r1',
      message: '下轮重点检查边界！',
      runtimePaths: rt,
      runTurnFn: async () => ({ sessionId: 's-dc-r1', replyText: '收到，下轮会重点复查。' }),
    });
    const dcAfter = await store.getRun(dcRun.id);
    assert.ok(dcAfter.participants.r1.lastDirectChatAt, 'direct chat must stamp lastDirectChatAt');
    const dcPlan = resolveParallelReviewSkipPlan(dcAfter, dcAfter.steps[0]);
    assert.deepEqual(dcPlan.skippedPids, ['r2'], 'only untouched r2 stays skipped');
    assert.deepEqual(dcPlan.activeParticipantIds, ['r1', 'r3'], 'direct-chatted r1 and failed r3 both run');

    // 4. Forced full re-review hitting pre-dispatch `readonly_enforcement_required` MUST preserve full-review intent on ephemeral resume!
    const gateRun = await store.createRun({
      title: '强制全审经只读门禁二次暂停仍保持全审测试',
      workspacePath: rt.defaultWorkspace,
      extraDocPaths: ['spec.md'],
      participants: {
        r1: normalizeParticipant('r1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }),
        r2: normalizeParticipant('r2', { label: 'R2', provider: 'agy', defaultWritePolicy: 'read-only' }),
      },
      steps: [
        normalizeStep({ id: 'rev', name: '双审', kind: 'parallel_review', participants: ['r1', 'r2'], onPass: 'complete' }, 0),
      ],
    });
    await store.mutateRun(gateRun.id, (cur) => {
      cur.status = 'paused_for_user';
      cur.pauseKind = 'review_input_changed';
      cur.participants.r1.sessionId = 'user-writable-agy-r1'; // NOT readonlyProfile -> triggers readonly_enforcement_required!
      cur.participants.r2.sessionId = 'ro-agy-r2';
      cur.spawnedSessions = [
        { provider: 'agy', sessionId: 'ephemeral-r1-round1', creationOrigin: 'hub_spawned', readonlyProfile: true, ephemeral: true },
        { provider: 'agy', sessionId: 'ro-agy-r2', creationOrigin: 'hub_spawned', readonlyProfile: true },
      ];
      cur.history = [
        {
          seq: 1,
          stepId: 'rev',
          kind: 'parallel_review',
          iteration: 1,
          completedAt: revAt,
          reviewers: [
            { participantId: 'r1', label: 'R1', provider: 'agy', sessionId: 'ephemeral-r1-round1', modelDisplay: cur.participants.r1.model, parseOk: true, verdict: 'pass', patchRisk: 'none', blockingCount: 0, issues: [], summary: 'R1通过' },
            { participantId: 'r2', label: 'R2', provider: 'agy', sessionId: 'ro-agy-r2', modelDisplay: cur.participants.r2.model, parseOk: true, verdict: 'issues_found', patchRisk: 'none', blockingCount: 1, issues: [{ id: 'R2-1', severity: 'P1', title: '阻塞' }], summary: 'R2阻塞' },
          ],
        },
      ];
    });
    const dispatchedAfterGate = [];
    const gateRunner = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: true, used: 1000, max: 200000, pct: 1 }),
      runTurn: async ({ role }) => {
        dispatchedAfterGate.push(role);
        return {
          sessionId: role === 'r1' ? 'ephemeral-r1-round2' : 'ro-agy-r2',
          replyText: fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: `${role}新全审通过` }),
        };
      },
    });
    // Click 1: user clicks rerun on review_input_changed -> pauses on readonly_enforcement_required for r1
    const hitRoGate = await gateRunner.executeWorkflow(gateRun.id, { targetStepId: 'rev', startFromStepIndex: 0 });
    assert.equal(hitRoGate.status, 'paused_for_user');
    assert.equal(hitRoGate.pauseKind, 'readonly_enforcement_required');
    assert.equal(hitRoGate.pendingFullReviewStepId, 'rev');
    // Click 2: user clicks ephemeral readonly -> MUST STILL run BOTH r1 and r2, and clear pendingFullReviewStepId!
    const doneAfterGate = await gateRunner.executeWorkflow(gateRun.id, {
      targetStepId: 'rev',
      startFromStepIndex: 0,
      useEphemeralReadonlySession: true,
    });
    assert.equal(doneAfterGate.status, 'completed');
    assert.deepEqual(dispatchedAfterGate.sort(), ['r1', 'r2']);
    assert.equal(doneAfterGate.pendingFullReviewStepId, '');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});
