import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  normalizeParticipant,
  normalizeStep,
  migrateLegacyRun,
  validateWorkflowRun,
  normalizeReviewerOutcome,
  shouldResetReviewRejectCountOnResume,
  evaluateBackEdgeLoopLimit,
  evaluateParallelReviewStep,
  evaluateTriageStep,
  evaluateExecuteStep,
  buildReviewerSessionHandoffDigest,
  isSeparatedImplementerSlot,
  markRunAsInterrupted,
  recoverInterruptedRunsInStore,
  ReviewHubStore,
  ReviewHubRunner,
} from '../scripts/engine.mjs';
import { analyzeAgyTranscriptTurn } from '../scripts/context-tail.mjs';
import {
  parseReviewHubJson,
  buildParallelReviewPrompt,
  buildTriageStepPrompt,
  buildExecuteStepPrompt,
} from '../scripts/prompts.mjs';
import { buildPresetWorkflow, listPresetSummaries } from '../scripts/presets.mjs';
import {
  listRecentWorkspaceDocs,
  extractExistingDocPathsFromText,
  formatImpactForPrompt,
} from '../scripts/coupling.mjs';
import {
  buildAgyLauncherPrompt,
  resolveDirectAgentApiInvocation,
  buildCodexReadonlyDisableFlags,
  classifyRetryableError,
  buildAgyAutoRetryPrompt,
  evaluateAgyPollState,
  AGY_STOP_NOTICE_TEXT,
} from '../scripts/providers.mjs';
import { isPathInsideDir, createRuntimePaths } from '../scripts/paths.mjs';
import {
  scanCleanupCandidates,
  executeCleanup,
} from '../scripts/cleanup.mjs';

function mkPart(id, provider, sessionId = null, defaultWritePolicy = 'workspace-write') {
  return normalizeParticipant(id, {
    label: id,
    provider,
    sessionId,
    defaultWritePolicy,
  });
}

test('normalizeStep hard-enforces read-only ONLY on parallel_review/gate while allowing writable handoff/triage, and validateWorkflowRun blocks conflicts', () => {
  const forcedRo = normalizeStep({
    id: 'r',
    name: '试图给评审写权限',
    kind: 'parallel_review',
    participants: ['r1'],
    writePolicy: 'workspace-write',
  });
  assert.equal(forcedRo.writePolicy, 'read-only');

  const forcedGate = normalizeStep({
    id: 'g',
    name: '闸门',
    kind: 'gate',
    participants: [],
    writePolicy: 'workspace-write',
  });
  assert.equal(forcedGate.writePolicy, 'read-only');

  // Honest permission model: handoff defaults to workspace-write and allows explicit choice
  const writableHandoff = normalizeStep({
    id: 'h',
    name: '回传',
    kind: 'handoff',
    participants: ['d'],
    writePolicy: 'workspace-write',
  });
  assert.equal(writableHandoff.writePolicy, 'workspace-write');

  // Duplicate parallel sessionId blocked
  const dupErrs = validateWorkflowRun({
    participants: {
      a: mkPart('a', 'agy', 'sess-a'),
      r1: mkPart('r1', 'codex', 'sess-c1', 'read-only'),
      r2: mkPart('r2', 'codex', 'sess-c1', 'read-only'),
    },
    steps: [
      normalizeStep({ id: 's1', name: '审', kind: 'parallel_review', participants: ['r1', 'r2'] }),
      normalizeStep({ id: 's2', name: '修', kind: 'triage', participants: ['a'] }),
    ],
  });
  assert.ok(dupErrs.some((e) => e.includes('并发冲突')));

  // Self-review blocked
  const selfErrs = validateWorkflowRun({
    participants: {
      a: mkPart('a', 'agy', 'sess-a'),
      r1: mkPart('r1', 'agy', 'sess-a', 'read-only'),
    },
    steps: [
      normalizeStep({ id: 's1', name: '审', kind: 'parallel_review', participants: ['r1'] }),
      normalizeStep({ id: 's2', name: '修', kind: 'execute', participants: ['a'] }),
    ],
  });
  assert.ok(selfErrs.some((e) => e.includes('独立盲审')));

  // Broken goto target blocked
  const gotoErrs = validateWorkflowRun({
    participants: { r1: mkPart('r1', 'codex', null, 'read-only') },
    steps: [
      normalizeStep({ id: 's1', name: '审', kind: 'parallel_review', participants: ['r1'], onPass: 'goto:missing' }),
    ],
  });
  assert.ok(gotoErrs.some((e) => e.includes('跳转目标不存在')));
});

test('migrateLegacyRun converts v1 runs cleanly to v2 participants + steps', () => {
  const legacy = {
    id: 'rh-old',
    title: '旧工单',
    separateDesign: true,
    status: 'completed_pass',
    slots: {
      designer: { provider: 'agy', sessionId: 'old-d', model: 'gemini-4-neon-xhigh' },
      implementer: { provider: 'agy', sessionId: 'old-a', model: 'gemini-4-neon-xhigh' },
      reviewer1: { provider: 'agy', sessionId: 'old-r1', model: 'gemini-4-neon-xhigh' },
      reviewer2: { provider: 'codex', sessionId: 'old-r2', model: 'gpt-6.2-astra', effort: 'ultra' },
    },
  };
  const v2 = migrateLegacyRun(legacy);
  assert.equal(v2.workflowVersion, 2);
  assert.equal(v2.status, 'completed');
  assert.equal(v2.participants.designer.sessionId, 'old-d');
  assert.equal(v2.participants.reviewer2.sessionId, 'old-r2');
  assert.ok(v2.steps.length >= 3);
  assert.equal(validateWorkflowRun(v2).length, 0);
});

test('evaluateParallelReviewStep routes confirmed_patch and prior-REJECT re-reviews straight to fix within consecutive rejection ceiling (default 5), pauses only on ceiling/no-next, and supports onPass goto', () => {
  const step = normalizeStep({
    id: 'code_rev',
    name: '代码双审',
    kind: 'parallel_review',
    participants: ['r1', 'r2'],
    onPass: 'goto:handoff',
  });
  assert.equal(step.maxLoops, 5, 'default maxLoops for parallel_review must be 5');
  assert.equal(step.consecutiveRejectCount, 0, 'initial consecutiveRejectCount must be 0');

  const patchRev = normalizeReviewerOutcome(
    'R1',
    mkPart('r1', 'agy', 'r1', 'read-only'),
    '```review-hub-json\n{"verdict":"issues_found","patch_risk":"confirmed_patch","patch_notes":"在 engine.py 塞特判","issues":[{"id":"R1-1","severity":"P1","title":"特判"}],"summary":"补丁"}\n```',
  );
  const passRev = normalizeReviewerOutcome(
    'R2',
    mkPart('r2', 'codex', 'r2', 'read-only'),
    '```review-hub-json\n{"verdict":"pass","patch_risk":"none","issues":[],"summary":"ok"}\n```',
  );

  // Consecutive rejections 1..4 NEVER pause early — route straight back with high-priority anti-patch alert!
  for (const priorRejects of [0, 1, 2, 3]) {
    const round = priorRejects + 1;
    const patchRes = evaluateParallelReviewStep({
      step,
      iteration: round,
      priorRejectCount: priorRejects,
      reviewers: [patchRev, passRev],
      hasNextStep: true,
    });
    assert.equal(patchRes.action, 'next', `rejection ${round} confirmed_patch must route straight to fix`);
    assert.equal(patchRes.hasConfirmedPatch, true);
    assert.equal(patchRes.isReviewRejection, true);
    assert.equal(patchRes.consecutiveRejectCount, round);
  }

  // Triage prompt surfaces high-priority confirmed_patch warning block to Design D / Owner A
  const triagePromptWithPatch = buildTriageStepPrompt({
    run: { id: 'rh-p', title: '测试', invariants: [] },
    step: normalizeStep({ id: 'tri', name: 'D 定调', kind: 'triage', participants: ['designer'], writePolicy: 'read-only' }),
    reviewOutcomes: [patchRev, passRev],
    isReadOnlyTriage: true,
  });
  assert.ok(triagePromptWithPatch.includes('评审标记了补丁风险'));
  assert.ok(triagePromptWithPatch.includes('confirmed_patch'));
  assert.ok(triagePromptWithPatch.includes('在 engine.py 塞特判'));

  // At 5th consecutive rejection (priorRejectCount === 4 -> nextRejectCount === 5), pause safely to check with user
  const patchCeiling = evaluateParallelReviewStep({
    step,
    iteration: 5,
    priorRejectCount: 4,
    reviewers: [patchRev, passRev],
    hasNextStep: true,
  });
  assert.equal(patchCeiling.action, 'pause_for_user');
  assert.equal(patchCeiling.pauseKind, 'review_max_loops');
  assert.equal(patchCeiling.consecutiveRejectCount, 5);
  assert.match(patchCeiling.pauseReason, /已连续打回 5\/5 次/);

  // After user confirms & resets consecutiveRejectCount back to 0 (even if cumulative iteration is 6!), routes straight to fix again!
  const patchAfterReset = evaluateParallelReviewStep({
    step,
    iteration: 6,
    priorRejectCount: 0,
    reviewers: [patchRev, passRev],
    hasNextStep: true,
  });
  assert.equal(patchAfterReset.action, 'next');
  assert.equal(patchAfterReset.hasConfirmedPatch, true);
  assert.equal(patchAfterReset.consecutiveRejectCount, 1);

  // confirmed_patch with NO downstream step pauses cleanly
  const patchNoNext = evaluateParallelReviewStep({
    step,
    iteration: 1,
    priorRejectCount: 0,
    reviewers: [patchRev],
    hasNextStep: false,
  });
  assert.equal(patchNoNext.action, 'pause_for_user');

  // all pass jumps via onPass goto and clears consecutiveRejectCount to 0
  const passEval = evaluateParallelReviewStep({ step, iteration: 1, priorRejectCount: 3, reviewers: [passRev] });
  assert.equal(passEval.action, 'goto');
  assert.equal(passEval.targetStepId, 'handoff');
  assert.equal(passEval.consecutiveRejectCount, 0);

  // Round 2..4 with priorTriage containing REJECT + blocking issue MUST NOT pause as premature deadlock!
  const blockingRev = normalizeReviewerOutcome(
    'R2',
    mkPart('r2', 'codex', 'r2', 'read-only'),
    '```review-hub-json\n{"verdict":"issues_found","patch_risk":"none","issues":[{"id":"R2-1","severity":"P1","title":"仍阻塞"}],"summary":"阻塞"}\n```',
  );
  for (const priorRejects of [1, 2, 3]) {
    const continueRes = evaluateParallelReviewStep({
      step,
      iteration: priorRejects + 1,
      priorRejectCount: priorRejects,
      reviewers: [blockingRev],
      priorTriage: { dispositions: [{ issue_id: 'R2-1', action: 'REJECT', reason: '按原设计' }] },
    });
    assert.equal(continueRes.action, 'next', `prior REJECT at rejection #${priorRejects + 1} must NOT prematurely pause as deadlock`);
    assert.equal(continueRes.consecutiveRejectCount, priorRejects + 1);
  }
  // Only hitting maxLoops (5th consecutive rejection) pauses via unified review_max_loops ceiling!
  const fifthReject = evaluateParallelReviewStep({
    step,
    iteration: 5,
    priorRejectCount: 4,
    reviewers: [blockingRev],
    priorTriage: { dispositions: [{ issue_id: 'R2-1', action: 'REJECT', reason: '按原设计' }] },
  });
  assert.equal(fifthReject.action, 'pause_for_user');
  assert.equal(fifthReject.pauseKind, 'review_max_loops');
  assert.match(fifthReject.pauseReason, /已连续打回 5\/5 次/);

  // Single-entry reset predicate & back-edge helper checks
  assert.equal(shouldResetReviewRejectCountOnResume({ status: 'paused_context_high', pauseKind: 'context_high' }), false);
  assert.equal(shouldResetReviewRejectCountOnResume({ status: 'paused_step', pauseKind: 'step' }), false);
  assert.equal(shouldResetReviewRejectCountOnResume({ status: 'paused_interrupted', pauseKind: '' }), false);
  assert.equal(shouldResetReviewRejectCountOnResume({ status: 'error', pauseKind: '' }), false);
  assert.equal(shouldResetReviewRejectCountOnResume({ status: 'paused_for_user', pauseKind: 'invalid_receipt_readonly' }), false);
  assert.equal(shouldResetReviewRejectCountOnResume({ status: 'paused_for_user', pauseKind: 'review_input_changed' }), false);
  assert.equal(shouldResetReviewRejectCountOnResume({ status: 'paused_for_user', pauseKind: 'review_max_loops' }), true);
  assert.equal(shouldResetReviewRejectCountOnResume({ status: 'paused_gate', pauseKind: 'gate' }), true);
  assert.equal(shouldResetReviewRejectCountOnResume({ status: 'paused_context_high', pauseKind: 'context_high' }, { hasUserDecisionNote: true }), true);

  assert.equal(evaluateBackEdgeLoopLimit({ kind: 'parallel_review', name: '双审', maxLoops: 3, autoLoopCount: 5, consecutiveRejectCount: 2 }).exceeded, false);
  assert.equal(evaluateBackEdgeLoopLimit({ kind: 'parallel_review', name: '双审', maxLoops: 3, autoLoopCount: 1, consecutiveRejectCount: 3 }).exceeded, true);
  assert.equal(evaluateBackEdgeLoopLimit({ kind: 'execute', name: '实施', maxLoops: 3, autoLoopCount: 3, consecutiveRejectCount: 0 }).exceeded, true);
});

test('evaluateTriageStep pauses only on ESCALATE/needs_user_decision (or unlooped all-REJECT), while routine REJECT auto-flows cleanly', () => {
  const roStep = normalizeStep({
    id: 'd_triage',
    name: 'D 只读裁决',
    kind: 'triage',
    participants: ['designer'],
    writePolicy: 'read-only',
  });
  const nextExec = normalizeStep({
    id: 'a_fix',
    name: 'A 改码',
    kind: 'execute',
    participants: ['implementer'],
    writePolicy: 'workspace-write',
    loopTargetStepId: 'code_rev',
  });
  const unloopedExec = normalizeStep({
    id: 'a_fix_noloop',
    name: 'A 改码（无复审回环）',
    kind: 'execute',
    participants: ['implementer'],
    writePolicy: 'workspace-write',
  });

  // 1. Explicit ESCALATE_USER pauses for user
  const escRes = evaluateTriageStep({
    step: roStep,
    nextStep: nextExec,
    rawReply:
      '```review-hub-json\n{"dispositions":[{"issue_id":"R1-1","action":"ESCALATE_USER","reason":"业务方案二选一"}],"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true},"needs_user_decision":true,"decision_questions":["A还是B"],"summary":"请定夺"}\n```',
  });
  assert.equal(escRes.action, 'pause_for_user');
  assert.equal(escRes.pauseKind, 'escalation_needs_revision');
  assert.equal(escRes.continueTargetStepId, roStep.id);

  // 2. Routine all-REJECT with re-review loop configured -> does NOT pause! Auto-skips empty A edit straight to 'code_rev'
  const allRejectRes = evaluateTriageStep({
    step: roStep,
    nextStep: nextExec,
    rawReply:
      '```review-hub-json\n{"dispositions":[{"issue_id":"R2-1","action":"REJECT","reason":"原设计刻意留白"}],"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true},"needs_user_decision":false,"summary":"全部驳回"}\n```',
  });
  assert.equal(allRejectRes.action, 'goto');
  assert.equal(allRejectRes.targetStepId, 'code_rev');
  assert.equal(allRejectRes.skippedStepId, nextExec.id);
  assert.equal(allRejectRes.skippedNextExecute, true);

  // 3. Routine mixed ACCEPT_FIX + REJECT -> does NOT pause! Routes directly to delegateTargetStepId ('a_fix')
  const mixedRes = evaluateTriageStep({
    step: roStep,
    nextStep: nextExec,
    rawReply:
      '```review-hub-json\n{"dispositions":[{"issue_id":"R1-1","action":"ACCEPT_FIX","reason":"文档小修"},{"issue_id":"R2-1","action":"REJECT","reason":"评审流程误会"}],"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true},"needs_user_decision":false,"summary":"采纳 1 项，驳回 1 项"}\n```',
  });
  assert.equal(mixedRes.action, 'goto');
  assert.equal(mixedRes.targetStepId, nextExec.id);

  // 4. All-REJECT with NO re-review loop -> still pauses safely with `rejection_confirm`
  const unloopedAllReject = evaluateTriageStep({
    step: roStep,
    nextStep: unloopedExec,
    rawReply:
      '```review-hub-json\n{"dispositions":[{"issue_id":"R2-1","action":"REJECT","reason":"不成立"}],"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true},"needs_user_decision":false,"summary":"全部驳回"}\n```',
  });
  assert.equal(unloopedAllReject.action, 'pause_for_user');
  assert.equal(unloopedAllReject.pauseKind, 'rejection_confirm');
  assert.ok(unloopedAllReject.decisionQuestions.some((q) => q.includes('拟驳回 R2-1')));

  // 5. Pure ACCEPT_FIX flows explicitly to `delegateTargetStepId` (R2-29)!
  const allAcceptRes = evaluateTriageStep({
    step: roStep,
    nextStep: nextExec,
    delegateTargetStep: nextExec,
    rawReply:
      '```review-hub-json\n{"dispositions":[{"issue_id":"R1-1","action":"ACCEPT_FIX","reason":"按单入口根治"}],"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true},"needs_user_decision":false,"summary":"全部采纳修复"}\n```',
  });
  assert.equal(allAcceptRes.action, 'goto');
  assert.equal(allAcceptRes.targetStepId, nextExec.id);
});

test('End-to-end d_triage_code_review: Code Review -> D Triage (delegate_to_execute) -> A Apply Directives -> Rereview Pass -> Handoff to D', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-v2-e2e-'));
  const store = new ReviewHubStore(path.join(tmpDir, 'runs'));

  const trace = [];
  let codeRevCalls = 0;

  const runner = new ReviewHubRunner({
    store,
    runTurn: async ({ endpoint, role, writePolicy, promptText }) => {
      trace.push({ role, writePolicy, promptText });

      if (role === 'reviewer1' || role === 'reviewer2') {
        codeRevCalls++;
        if (codeRevCalls <= 2 && role === 'reviewer2') {
          return {
            sessionId: endpoint.sessionId || `${role}-s1`,
            channel: endpoint.provider === 'codex' ? 'exec' : undefined,
            replyText:
              '```review-hub-json\n{"verdict":"issues_found","patch_risk":"none","issues":[{"id":"R2-1","severity":"P1","title":"漏同步冷开恢复"},{"id":"R2-2","severity":"P1","title":"建议把字段改名"}],"summary":"2 项阻塞"}\n```',
          };
        }
        return {
          sessionId: endpoint.sessionId || `${role}-s1`,
          channel: endpoint.provider === 'codex' ? 'exec' : undefined,
          replyText: '```review-hub-json\n{"verdict":"pass","patch_risk":"none","issues":[],"summary":"全部通过"}\n```',
        };
      }

      if (role === 'designer' && promptText.includes('独立核实与裁决')) {
        // Honest permission model: D is workspace-write with explicit triageMode=delegate_to_execute
        assert.equal(writePolicy, 'workspace-write', 'D code triage uses honest workspace-write policy');
        return {
          sessionId: endpoint.sessionId || 'd-s1',
          replyText:
            '```review-hub-json\n{"invariants":["唯一入口：src/core/rules.py"],"dispositions":[{"issue_id":"R2-1","action":"ACCEPT_FIX","reason":"确需补冷开恢复","entry_point_check":"rules.py"},{"issue_id":"R2-2","action":"REJECT","reason":"旧存档字段名受兼容边界约束不可乱改"}],"fix_directives":["仅在 src/core/rules.py 补冷开恢复并加隔离存档测试，禁止改字段名"],"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true},"needs_user_decision":false,"summary":"采纳 R2-1，驳回 R2-2"}\n```',
        };
      }

      if (role === 'implementer') {
        assert.equal(writePolicy, 'workspace-write', 'A execute step must have workspace-write');
        assert.ok(promptText.includes('仅在 src/core/rules.py 补冷开恢复'));
        assert.ok(promptText.includes('已驳回条目'));
        assert.ok(promptText.includes('R2-2'));
        return {
          sessionId: endpoint.sessionId || 'a-s1',
          channel: 'exec',
          replyText:
            '```review-hub-json\n{"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true},"needs_user_decision":false,"summary":"已严格按 D 指令修复 R2-1 并验证通过"}\n```',
        };
      }

      // Closing handoff back to D (honest workspace-write)
      assert.equal(writePolicy, 'workspace-write');
      return {
        sessionId: endpoint.sessionId || 'd-s1',
        replyText: '已同步落地摘要。',
      };
    },
  });

  const preset = buildPresetWorkflow('d_triage_code_review');
  preset.participants.designer.sessionId = 'self';

  const run = await store.createRun(
    {
      title: 'D 定调 -> A 改码端到端测试',
      workspacePath: tmpDir,
      createdBy: 'agent',
      rationale: '涉及核心边界，让 D 评估定调，A 负责改码验证',
      participants: preset.participants,
      steps: preset.steps,
    },
    { currentConversationId: 'conv-design-self-123' },
  );

  assert.equal(run.status, 'draft');
  assert.equal(run.participants.designer.sessionId, 'conv-design-self-123');

  // Routine REJECT with `needs_user_decision: false` flows automatically to A without interrupting the user!
  const finished = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
  assert.equal(finished.status, 'completed');
  assert.deepEqual(finished.invariants, ['唯一入口：src/core/rules.py']);
  assert.equal(finished.history.length, 5);
  assert.equal(finished.history[1].kind, 'triage');
  assert.equal(finished.history[1].participantId, 'designer');
  assert.equal(finished.history[2].kind, 'execute');
  assert.equal(finished.history[2].participantId, 'implementer');
  assert.equal(finished.history[4].kind, 'handoff');

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test('Human Gate pauses cleanly and supports mid-run dynamic step insertion before resuming via dedicated passGate', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-v2-gate-'));
  const store = new ReviewHubStore(path.join(tmpDir, 'runs'));

  const ranSteps = [];
  const runner = new ReviewHubRunner({
    store,
    runTurn: async ({ role }) => {
      ranSteps.push(role);
      return {
        sessionId: `${role}-sess`,
        replyText:
          '```review-hub-json\n{"dispositions":[],"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true},"needs_user_decision":false,"summary":"ok"}\n```',
      };
    },
  });

  const run = await store.createRun({
    title: '闸门与动态插步测试',
    workspacePath: tmpDir,
    participants: {
      designer: mkPart('designer', 'agy', null, 'workspace-write'),
      implementer: mkPart('implementer', 'agy', null, 'workspace-write'),
    },
    steps: [
      normalizeStep({ id: 'gate1', name: '确认闸门', kind: 'gate', participants: [] }),
      normalizeStep({ id: 'exec1', name: '实施', kind: 'execute', participants: ['implementer'] }),
    ],
  });

  // 1. Starts and pauses at gate1
  const paused = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
  assert.equal(paused.status, 'paused_gate');
  assert.equal(paused.currentStepIndex, 0);
  assert.equal(ranSteps.length, 0);

  // 2. Dynamically insert a D triage step right after gate1 via store.mutateRun!
  await store.mutateRun(run.id, (cur) => {
    cur.steps.splice(
      1,
      0,
      normalizeStep({
        id: 'dyn_d',
        name: '临时插步 D 定调',
        kind: 'triage',
        triageMode: 'delegate_to_execute',
        delegateTargetStepId: 'exec1',
        participants: ['designer'],
        writePolicy: 'workspace-write',
      }),
    );
  });

  // 3. Dedicated passGate -> advances past gate1 -> runs dyn_d -> runs exec1 -> completes!
  await runner.passGate(run.id, { gateStepId: 'gate1' });
  const done = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
  assert.equal(done.status, 'completed');
  assert.deepEqual(ranSteps, ['designer', 'implementer']);

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test('Prompts place architectural invariants in recency tail across review, triage, and execute', () => {
  const run = {
    id: 'rh-p',
    title: '不变量测试',
    invariants: ['唯一入口在 src/core/rules.py', '禁止旧字段双语义'],
  };
  const revPrompt = buildParallelReviewPrompt({
    run,
    step: normalizeStep({ id: 's1', name: '代码双审', kind: 'parallel_review', participants: ['r1'], attachCoupling: true }),
    sourceReplyText: 'a'.repeat(2000),
    impactMarkdown: 'b'.repeat(1000),
  });
  assert.ok(revPrompt.indexOf('唯一入口在 src/core/rules.py') > revPrompt.length * 0.55);

  const triPrompt = buildTriageStepPrompt({
    run,
    step: normalizeStep({
      id: 's2',
      name: 'D 裁决',
      kind: 'triage',
      triageMode: 'delegate_to_execute',
      participants: ['designer'],
      writePolicy: 'workspace-write',
    }),
    triageMode: 'delegate_to_execute',
    reviewOutcomes: [],
  });
  assert.ok(triPrompt.includes('独立评估定调模式'));
  assert.ok(triPrompt.includes('fix_directives'));
  assert.ok(triPrompt.includes('唯一入口在 src/core/rules.py'));

  const execPrompt = buildExecuteStepPrompt({
    run,
    step: normalizeStep({ id: 's3', name: 'A 实施', kind: 'execute', participants: ['implementer'] }),
    docPaths: ['docs/proposals/spec.md'],
  });
  assert.ok(execPrompt.includes('docs/proposals/spec.md'));
  assert.ok(execPrompt.includes('唯一入口在 src/core/rules.py'));
});

test('extractExistingDocPathsFromText and listRecentWorkspaceDocs auto-discover real workspace docs while skipping boilerplate', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-docs-'));
  await fs.mkdir(path.join(tmpDir, 'docs', 'proposals'), { recursive: true });
  await fs.mkdir(path.join(tmpDir, 'docs', 'archive'), { recursive: true });
  await fs.writeFile(path.join(tmpDir, 'AGENTS.md'), '# rules\n', 'utf8');
  await fs.writeFile(path.join(tmpDir, 'docs', 'todo.md'), '# todo\n', 'utf8');
  await fs.writeFile(path.join(tmpDir, 'docs', 'proposals', 'feature-design.md'), '# zh\n', 'utf8');
  await fs.writeFile(path.join(tmpDir, 'docs', 'combat-spec.md'), '# combat\n', 'utf8');
  await fs.writeFile(path.join(tmpDir, 'docs', 'archive', 'old.md'), '# old\n', 'utf8');

  const recent = await listRecentWorkspaceDocs(tmpDir, 10);
  const paths = recent.map((d) => d.path);
  assert.ok(paths.includes('docs/proposals/feature-design.md'));
  assert.ok(paths.includes('docs/combat-spec.md'));
  assert.ok(!paths.includes('docs/archive/old.md'));
  assert.ok(!paths.includes('docs/todo.md'));

  const fileUrlPath = tmpDir.replace(/\\/g, '/');
  const reply = `见 docs/proposals/feature-design.md 和 [combat](file:///${fileUrlPath}/docs/combat-spec.md#L1) 与 AGENTS.md`;
  const extracted = await extractExistingDocPathsFromText(reply, tmpDir);
  assert.ok(extracted.includes('docs/proposals/feature-design.md'));
  assert.ok(extracted.includes('docs/combat-spec.md'));
  assert.ok(!extracted.includes('AGENTS.md'));

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test('parseReviewHubJson and evaluateExecuteStep handle edge cases cleanly', () => {
  assert.equal(parseReviewHubJson('```review-hub-json\n{"verdict":"pass"}\n```').parseOk, true);
  assert.equal(parseReviewHubJson('无块').parseOk, false);

  const execRes = evaluateExecuteStep({
    step: normalizeStep({ id: 'e', name: '执行', kind: 'execute', participants: ['a'] }),
    rawReply: '```review-hub-json\n{"needs_user_decision":true,"decision_questions":["需确认"]}\n```',
  });
  assert.equal(execRes.action, 'pause_for_user');
});

test('analyzeAgyTranscriptTurn detects pending background tasks and prevents premature capture of interim waiting text', () => {
  const linesWhileWaiting = [
    JSON.stringify({ step_index: 230, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command' }], content: '' }),
    JSON.stringify({
      step_index: 231,
      type: 'GENERIC',
      content: 'Tool is running as a background task with task id: conv-1/task-231\nTask Description: pytest',
    }),
    JSON.stringify({
      step_index: 232,
      type: 'PLANNER_RESPONSE',
      tool_calls: [],
      content: '正在等待离线隔离复测脚本执行完成以汇总核验结果。',
    }),
  ];

  const waiting = analyzeAgyTranscriptTurn(linesWhileWaiting, 229);
  assert.deepEqual(waiting.pendingBackgroundTaskIds, ['conv-1/task-231']);
  assert.equal(waiting.hasStructuredJson, false);

  // "still running" notification must NOT clear pending background task
  const linesStillRunning = [
    ...linesWhileWaiting,
    JSON.stringify({
      step_index: 233,
      type: 'SYSTEM_MESSAGE',
      content: '[Message] sender=conv-1/task-231 content=Task id "conv-1/task-231" is still running after 30s',
    }),
  ];
  assert.deepEqual(analyzeAgyTranscriptTurn(linesStillRunning, 229).pendingBackgroundTaskIds, ['conv-1/task-231']);

  // Once completion SYSTEM_MESSAGE and final JSON reply arrive, pending clears and hasStructuredJson is true
  const linesDone = [
    ...linesStillRunning,
    JSON.stringify({
      step_index: 234,
      type: 'SYSTEM_MESSAGE',
      content: '[Message] sender=conv-1/task-231 content=Task id "conv-1/task-231" finished with exit code 0',
    }),
    JSON.stringify({
      step_index: 235,
      type: 'PLANNER_RESPONSE',
      tool_calls: [],
      content: '终审报告正文\n```json\n{"verdict":"pass","patch_risk":"none","issues":[],"summary":"通过"}\n```',
    }),
  ];
  const done = analyzeAgyTranscriptTurn(linesDone, 229);
  assert.deepEqual(done.pendingBackgroundTaskIds, []);
  assert.equal(done.hasStructuredJson, true);
  assert.equal(done.latestReply.stepIndex, 235);
});

test('High-context reused reviewer (>=65% when explicitly configured) rotates to fresh 0% session with verified handoff material', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-rotate-'));
  const store = new ReviewHubStore(path.join(tmpDir, 'runs'));

  let receivedEndpointSessionId = 'UNSET';
  let receivedPrompt = '';
  const runner = new ReviewHubRunner({
    store,
    getContext: async (ep) => {
      if (ep.id === 'reviewer2') {
        return { available: true, pct: 78.4, used: 202000, limit: 258400, health: 'warning' };
      }
      return { available: true, pct: 22.0, used: 112000, limit: 512000, health: 'healthy' };
    },
    runTurn: async ({ endpoint, role, promptText }) => {
      if (role === 'reviewer2') {
        receivedEndpointSessionId = endpoint.sessionId;
        receivedPrompt = promptText;
      }
      return {
        sessionId: endpoint.sessionId || `${role}-fresh-session`,
        channel: endpoint.provider === 'codex' ? 'exec' : undefined,
        replyText: '```review-hub-json\n{"verdict":"pass","patch_risk":"none","issues":[],"summary":"ok"}\n```',
      };
    },
  });

  const run = await store.createRun({
    title: '老评审高水位自动换新测试',
    workspacePath: tmpDir,
    reviewerAutoRotatePct: 65,
    participants: {
      reviewer1: normalizeParticipant('reviewer1', {
        label: 'reviewer1',
        provider: 'agy',
        sessionId: 'old-agy-22pct',
        defaultWritePolicy: 'read-only',
        creationOrigin: 'hub_spawned',
      }),
      reviewer2: normalizeParticipant('reviewer2', {
        label: 'reviewer2',
        provider: 'codex',
        sessionId: 'old-codex-81pct',
        defaultWritePolicy: 'read-only',
        creationOrigin: 'hub_spawned',
      }),
    },
    steps: [
      normalizeStep({
        id: 'rev',
        name: '双审',
        kind: 'parallel_review',
        participants: ['reviewer1', 'reviewer2'],
        onPass: 'complete',
      }),
    ],
  });
  // Seed committed run.history & spawnedSessions (handoff reads ONLY verified committed history, never private chat!)
  await store.mutateRun(run.id, (cur) => {
    cur.spawnedSessions = [
      { provider: 'agy', sessionId: 'old-agy-22pct', role: 'reviewer1', readonlyProfile: true, creationOrigin: 'hub_spawned' },
      { provider: 'codex', sessionId: 'old-codex-81pct', role: 'reviewer2', readonlyProfile: true, creationOrigin: 'hub_spawned', codexChannel: 'exec' },
    ];
    cur.history.push({
      kind: 'parallel_review',
      stepId: 'rev',
      stepName: '双审',
      iteration: 1,
      reviewers: [
        {
          participantId: 'reviewer2',
          label: '评审 2',
          verdict: 'issues_found',
          patchRisk: 'none',
          summary: '上次遗留 1 项',
          issues: [{ id: 'R2-1', severity: 'P1', title: '已提交历史遗留项' }],
        },
      ],
    });
  });

  const finished = await runner.executeWorkflow(run.id);
  assert.equal(finished.status, 'completed');
  assert.equal(finished.participants.reviewer1.sessionId, 'old-agy-22pct');
  assert.equal(receivedEndpointSessionId, null);
  assert.equal(finished.participants.reviewer2.sessionId, 'reviewer2-fresh-session');
  assert.ok(receivedPrompt.includes('上任评审会话精简交接摘要'));
  assert.ok(receivedPrompt.includes('已提交历史遗留项'));

  const digest = buildReviewerSessionHandoffDigest('', 'abc12345', 70);
  assert.ok(digest.includes('abc12345'));

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test('buildAgyLauncherPrompt is strictly single-line with no shell metacharacters and resolveDirectAgentApiInvocation bypasses cmd.exe', async () => {
  const promptPath = 'c:\\work\\demo-repo\\_local\\review-hub\\rh-1\\seq-01\\reviewer1-prompt.md';
  const launcher = buildAgyLauncherPrompt(promptPath);
  assert.ok(!launcher.includes('\n') && !launcher.includes('\r'), 'launcher must be single-line');
  assert.ok(!/[`|&<>^%]/.test(launcher), 'launcher must not contain Windows cmd metacharacters or backticks');
  assert.ok(launcher.includes('c:/work/demo-repo/_local/review-hub/rh-1/seq-01/reviewer1-prompt.md'));
  assert.ok(launcher.includes('review-hub-json'));

  const handoffLauncher = buildAgyLauncherPrompt(promptPath, { expectStructuredJson: false });
  assert.ok(!handoffLauncher.includes('\n'));
  assert.ok(!handoffLauncher.includes('review-hub-json'));

  // Verify Windows .bat wrapper resolves directly to the underlying native .exe without cmd.exe
  if (process.platform === 'win32') {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-bat-'));
    const fakeExe = path.join(tmpDir, 'language_server.exe');
    const fakeBat = path.join(tmpDir, 'agentapi.bat');
    await fs.writeFile(fakeExe, '', 'utf8');
    await fs.writeFile(fakeBat, `@echo off\r\n"${fakeExe}" agentapi %*\r\n`, 'utf8');
    const inv = await resolveDirectAgentApiInvocation(fakeBat);
    assert.equal(inv.viaCmd, false);
    assert.equal(inv.cmd, fakeExe);
    assert.deepEqual(inv.prefixArgs, ['agentapi']);
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('formatImpactForPrompt compacts large diffs to summary + file path and prompts enforce pytest -q --tb=short', () => {
  const smallImpact = {
    branch: 'main',
    changedFiles: ['server/a.py', 'server/b.py'],
    markdown: '## 静态变更与 AST 耦合影响表\n- small diff',
  };
  assert.equal(formatImpactForPrompt(smallImpact, 'd:/x/coupling-impact.md'), smallImpact.markdown);

  const largeFiles = Array.from({ length: 30 }, (_, i) => `server/mod_${i}.py`);
  const largeImpact = {
    branch: 'feat/big',
    changedFiles: largeFiles,
    touchedDomains: [{ id: '08', title: '核心域', adjacentDomains: ['01', '12'], files: largeFiles }],
    touchedHubs: [{ id: 'h1', title: '共享枢纽', ownerDomain: '08', hitModules: ['server/mod_0.py'] }],
    maintenanceTriggers: [{ id: 'TECH-05', label: '冻结规则门禁' }],
    moduleCoupling: [
      { file: 'server/mod_0.py', domainId: '08', incoming: [{}, {}, {}], touchedIncomingCount: 1, untouchedIncomingCount: 2 },
    ],
    recommendedTests: ['tests/test_a.py'],
    markdown: 'x'.repeat(6000),
  };
  const compact = formatImpactForPrompt(largeImpact, 'd:\\repo\\_local\\coupling-impact.md');
  assert.ok(compact.length < 1500, 'large impact must be compacted well below full 6000 chars');
  assert.ok(compact.includes('d:/repo/_local/coupling-impact.md'));
  assert.ok(compact.includes('共享枢纽'));
  assert.ok(compact.includes('未改动上游 2'));

  // Verify pytest -q --tb=short guidance appears in review, triage, and execute prompts
  const run = { id: 'rh-q', title: '测试', invariants: [] };
  const rp = buildParallelReviewPrompt({ run, step: normalizeStep({ id: 'r', name: '审', kind: 'parallel_review', participants: ['r1'], focus: 'code' }) });
  const tp = buildTriageStepPrompt({ run, step: normalizeStep({ id: 't', name: '核', kind: 'triage', participants: ['a'], writePolicy: 'workspace-write', focus: 'code' }), isReadOnlyTriage: false });
  const ep = buildExecuteStepPrompt({ run, step: normalizeStep({ id: 'e', name: '改', kind: 'execute', participants: ['a'], focus: 'code' }) });
  assert.ok(rp.includes('-q --tb=short'));
  assert.ok(tp.includes('-q --tb=short'));
  assert.ok(ep.includes('-q --tb=short'));
});

test('External resultFilePath keeps Design/Implementer chat replies 100% JSON-free and plain-language', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-clean-chat-'));
  const rp = createRuntimePaths({
    isolated: true,
    stateDir: tmpDir,
    agyDataDir: path.join(tmpDir, 'agy'),
    codexHomeDir: path.join(tmpDir, 'codex'),
    tmpBaseDir: path.join(tmpDir, 'tmp'),
    defaultWorkspace: tmpDir,
  });
  const store = new ReviewHubStore(rp);

  let capturedPrompt = '';
  let capturedResultPath = '';
  const runner = new ReviewHubRunner({
    store,
    getContext: async () => ({ available: false }),
    runTurn: async ({ resultFilePath, promptText }) => {
      capturedPrompt = promptText;
      capturedResultPath = resultFilePath;
      await fs.writeFile(
        resultFilePath,
        JSON.stringify({
          dispositions: [{ issue_id: 'R1-1', action: 'ACCEPT_FIX', reason: '已按统一入口修复' }],
          anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true },
          needs_user_decision: false,
          summary: '已修好并全量测过',
        }),
        'utf8',
      );
      return {
        sessionId: 'impl-clean-1',
        replyText: '已经把问题全部修好并验证通过了，体验上不会再出现重复提示。',
      };
    },
  });

  const run = await store.createRun({
    title: '无 JSON 污染聊框测试',
    workspacePath: tmpDir,
    participants: { implementer: mkPart('implementer', 'agy', 'impl-clean-1', 'workspace-write') },
    steps: [
      normalizeStep({
        id: 'tri',
        name: '核实修复',
        kind: 'triage',
        participants: ['implementer'],
        writePolicy: 'workspace-write',
      }),
    ],
  });

  const done = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
  assert.equal(done.status, 'completed');
  assert.ok(capturedResultPath.endsWith('implementer-triage-result.json'));
  assert.ok(capturedPrompt.includes('不要粘贴 JSON 代码块'));
  assert.ok(capturedPrompt.includes('大白话'));
  assert.equal(done.history[0].parsed.summary, '已修好并全量测过');

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test('All 8 presets validate cleanly and design_led_full auto-dispatches unless design changed, ending with plain closing report', async () => {
  const presets = listPresetSummaries();
  assert.deepEqual(
    presets.map((p) => p.id),
    [
      'design_led_full',
      'design_ready_impl',
      'd_triage_code_review',
      'fast_code_review',
      'impl_quick_review',
      'quick_single_review',
      'prose_dual_review',
      'sample_gated_batch',
    ],
  );
  for (const p of presets) {
    const built = buildPresetWorkflow(p.id, { currentAgyId: 'self-conv-1' });
    const errs = validateWorkflowRun({ participants: built.participants, steps: built.steps });
    assert.deepEqual(errs, [], `preset ${p.id} must validate cleanly`);
  }

  const tmpDirA = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-dlf-a-'));
  const storeA = new ReviewHubStore(path.join(tmpDirA, 'runs'));

  const visitedA = [];
  let finalizePromptA = '';
  let handoffPromptA = '';
  const runnerA = new ReviewHubRunner({
    store: storeA,
    runTurn: async ({ endpoint, role, promptText, resultFilePath }) => {
      visitedA.push(role);
      if (role === 'reviewer1' || role === 'reviewer2') {
        return {
          sessionId: `${role}-a`,
          channel: endpoint.provider === 'codex' ? 'exec' : undefined,
          replyText:
            '```review-hub-json\n' +
            JSON.stringify({
              verdict: 'pass',
              patch_risk: 'none',
              issues: [],
              summary: `${role} 审查通过无阻塞`,
            }) +
            '\n```',
        };
      }
      if (role === 'designer' && promptText.includes('确认过审定稿')) {
        finalizePromptA = promptText;
        await fs.writeFile(
          resultFilePath,
          JSON.stringify({
            invariants: ['唯一入口：core.handle()'],
            anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: '无设计变更' },
            needs_user_decision: false,
            summary: '设计已过审定稿，无变更，直接交接给实施方',
          }),
          'utf8',
        );
        return { sessionId: 'd-conv-a', replyText: '设计方案已经顺利通过双审，没有改动原定体验，已整理交接给实施对话。' };
      }
      if (role === 'implementer') {
        await fs.writeFile(
          resultFilePath,
          JSON.stringify({
            anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: '单入口落地并测试通过' },
            needs_user_decision: false,
            summary: '已按设计定稿完成功能实现并通过回归检查',
          }),
          'utf8',
        );
        return { sessionId: 'a-conv-a', channel: 'exec', replyText: '功能已经全部实现并验证通过。' };
      }
      if (role === 'designer' && promptText.includes('结案同步')) {
        handoffPromptA = promptText;
        return { sessionId: 'd-conv-a', replyText: '这次的新功能已经全部做好并通过双审，您可以直接体验了。' };
      }
      throw new Error(`Unexpected role/prompt in Case A: ${role}`);
    },
  });

  const runA = await storeA.createRun({
    title: '设计实施完整闭环 · 无变更自动派发',
    workspacePath: tmpDirA,
    presetId: 'design_led_full',
  });
  const doneA = await runnerA.executeWorkflow(runA.id, { forceSkipContextCheck: true });
  assert.equal(doneA.status, 'completed');
  assert.ok(finalizePromptA.includes('首轮即直接通过'));
  assert.ok(finalizePromptA.includes('reviewer1 审查通过无阻塞'));
  assert.equal(doneA.steps.find((s) => s.id === 'step_design_triage').status, 'skipped');
  assert.equal(doneA.steps.find((s) => s.id === 'step_d_code_triage').status, 'skipped');
  assert.equal(doneA.steps.find((s) => s.id === 'step_a_apply_fixes').status, 'skipped');
  assert.ok(handoffPromptA.includes('已按设计定稿完成功能实现并通过回归检查'));
  assert.ok(handoffPromptA.includes('终审通过结论'));
  assert.ok(handoffPromptA.includes('大白话'));
  assert.equal(visitedA.filter((r) => r === 'implementer').length, 1);

  const tmpDirB = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-dlf-b-'));
  const storeB = new ReviewHubStore(path.join(tmpDirB, 'runs'));

  const designRoundByRole = { reviewer1: 0, reviewer2: 0 };
  let finalizePromptB = '';
  let implementerCalledB = false;
  const runnerB = new ReviewHubRunner({
    store: storeB,
    runTurn: async ({ endpoint, role, promptText, resultFilePath }) => {
      if (role === 'reviewer1' || role === 'reviewer2') {
        designRoundByRole[role] = (designRoundByRole[role] || 0) + 1;
        if (designRoundByRole[role] === 1) {
          return {
            sessionId: `${role}-b`,
            channel: endpoint.provider === 'codex' ? 'exec' : undefined,
            replyText:
              '```review-hub-json\n' +
              JSON.stringify({
                verdict: 'issues_found',
                patch_risk: 'none',
                issues: [{ id: `${role}-1`, severity: 'P0', title: '核心状态模型与旧存档迁移冲突' }],
                summary: '发现 1 项 P0 架构硬伤待修订',
              }) +
              '\n```',
          };
        }
        return {
          sessionId: `${role}-b`,
          channel: endpoint.provider === 'codex' ? 'exec' : undefined,
          replyText:
            '```review-hub-json\n' +
            JSON.stringify({ verdict: 'pass', patch_risk: 'none', issues: [], summary: '复审通过' }) +
            '\n```',
        };
      }
      if (role === 'designer' && promptText.includes('独立核实与裁决')) {
        await fs.writeFile(
          resultFilePath,
          JSON.stringify({
            dispositions: [
              { issue_id: 'reviewer1-1', action: 'ACCEPT_FIX', reason: '调整了交互步骤' },
              { issue_id: 'reviewer2-1', action: 'ACCEPT_FIX', reason: '同步补充边界' },
            ],
            anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true },
            needs_user_decision: false,
            summary: '已修订设计方案并送复审',
          }),
          'utf8',
        );
        return { sessionId: 'd-conv-b', replyText: '已根据评审意见修订设计方案，准备复审。' };
      }
      if (role === 'designer' && promptText.includes('确认过审定稿')) {
        finalizePromptB = promptText;
        await fs.writeFile(
          resultFilePath,
          JSON.stringify({
            anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true },
            needs_user_decision: true,
            decision_questions: ['评审后交互流程从一步确认改成了两步确认，请确认是否接受后再让实施开写？'],
            summary: '设计已过审，但体验流程有实质调整，暂停待用户确认',
          }),
          'utf8',
        );
        return { sessionId: 'd-conv-b', replyText: '设计通过复审了，但过程中把操作顺序改了一下，先请您确认再派发写代码。' };
      }
      if (role === 'implementer') {
        implementerCalledB = true;
        return { sessionId: 'a-conv-b', replyText: 'should not run before user confirms' };
      }
      throw new Error(`Unexpected role/prompt in Case B: ${role}`);
    },
  });

  const runB = await storeB.createRun({
    title: '设计实施完整闭环 · 有设计变更暂停问用户',
    workspacePath: tmpDirB,
    presetId: 'design_led_full',
  });
  const pausedB = await runnerB.executeWorkflow(runB.id, { forceSkipContextCheck: true });
  assert.equal(pausedB.status, 'paused_for_user');
  assert.equal(pausedB.steps[pausedB.currentStepIndex].id, 'step_design_finalize');
  assert.equal(pausedB.steps.find((s) => s.id === 'step_design_triage').status, 'done');
  assert.ok(finalizePromptB.includes('经历过修订'));
  assert.equal(implementerCalledB, false, 'implementer must NOT run until user confirms design change');

  await fs.rm(tmpDirA, { recursive: true, force: true });
  await fs.rm(tmpDirB, { recursive: true, force: true });
});

test('buildCodexReadonlyDisableFlags preserves code_mode_host, disables ALL plugins/MCPs/notify/hooks/remote_plugin via -c (never --disable), and prompts forbid desktop control', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-codex-'));
  const cfgPath = path.join(tmpDir, 'config.toml');
  await fs.writeFile(
    cfgPath,
    [
      '[plugins."visualize@openai-bundled"]',
      'enabled = true',
      '[plugins."computer-use@openai-bundled"]',
      'enabled = true',
      '[plugins."unified-computer-use@openai-bundled"]',
      'enabled = true',
      '[plugins."browser@openai-bundled"]',
      'enabled = true',
      '[plugins."chrome@openai-bundled"]',
      'enabled = true',
      '[plugins."chrome@openai-bundled".mcp_servers.nested]',
      'enabled = true',
      '[mcp_servers.node_repl]',
      'command = "node_repl.exe"',
      '[mcp_servers.node_repl.env]',
      'CODEX_HOME = "C:\\\\Users\\\\test\\\\.codex"',
      '[mcp_servers.windows_computer_use]',
      'command = "python.exe"',
    ].join('\n'),
    'utf8',
  );

  const flags = await buildCodexReadonlyDisableFlags(cfgPath);
  const joined = flags.join(' ');
  assert.ok(!joined.includes('code_mode_host'), 'must NEVER disable features.code_mode_host');
  assert.ok(!flags.includes('--disable'), 'must NEVER emit --disable');
  assert.ok(flags.includes('notify=[]'));
  assert.ok(flags.includes('features.hooks=false'));
  assert.ok(flags.includes('features.plugins=false'));
  assert.ok(flags.includes('features.remote_plugin=false'));
  assert.ok(flags.includes('plugins.visualize@openai-bundled.enabled=false'));
  assert.ok(flags.includes('plugins.computer-use@openai-bundled.enabled=false'));
  assert.ok(flags.includes('plugins.chrome@openai-bundled.enabled=false'));
  assert.ok(!flags.some((f) => f.includes('plugins."')), 'must NOT wrap dotless plugin keys in literal quotes');
  assert.ok(flags.includes('mcp_servers.node_repl.enabled=false'));
  assert.ok(flags.includes('mcp_servers.windows_computer_use.enabled=false'));
  assert.ok(!flags.some((f) => f.includes('node_repl.env')), 'must NEVER treat TOML sub-table [mcp_servers.node_repl.env] as an MCP server');

  // Missing config.toml (clean machine) gracefully emits core -c safety flags with zero errors
  const missingFlags = await buildCodexReadonlyDisableFlags(path.join(tmpDir, 'nonexistent.toml'));
  assert.ok(missingFlags.includes('features.computer_use=false'));
  assert.ok(missingFlags.includes('notify=[]'));

  // Prompts forbid desktop control & screenshot tools
  const run = { id: 'rh-sec', title: '安全边界测试', invariants: [] };
  const rp = buildParallelReviewPrompt({
    run,
    step: normalizeStep({ id: 'r', name: '审', kind: 'parallel_review', participants: ['r1'], focus: 'code' }),
  });
  const tp = buildTriageStepPrompt({
    run,
    step: normalizeStep({ id: 't', name: '核', kind: 'triage', triageMode: 'delegate_to_execute', participants: ['d'], writePolicy: 'workspace-write', focus: 'code' }),
    triageMode: 'delegate_to_execute',
  });
  assert.ok(rp.includes('严禁调用任何桌面控制'));
  assert.ok(tp.includes('严禁调用桌面控制/截屏工具'));

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test('One-click cleanup cleans finished runs, explicit managed orphan artifacts, and whitelisted test caches while protecting running runs, user conversations, and real tests', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-cleanup-'));
  const wsDir = path.join(tmpRoot, 'ws');
  const rp = createRuntimePaths({ stateDir: path.join(tmpRoot, 'state'), tmpBaseDir: path.join(tmpRoot, 'empty-tmp') });
  const store = new ReviewHubStore(rp);

  const doneRun = await store.createRun({
    title: '已完成的测试工单',
    workspacePath: wsDir,
    participants: {
      designer: mkPart('designer', 'agy', 'd-user-orig', 'workspace-write'),
      reviewer1: mkPart('reviewer1', 'agy', 'r1-temp-agy', 'read-only'),
      reviewer2: mkPart('reviewer2', 'codex', 'r2-temp-codex', 'read-only'),
    },
    steps: [normalizeStep({ id: 's1', name: '审', kind: 'parallel_review', participants: ['reviewer1'] })],
  });
  await store.mutateRun(doneRun.id, (cur) => {
    cur.status = 'completed';
    cur.spawnedSessions = [
      { provider: 'agy', sessionId: 'r1-temp-agy', role: 'reviewer1', label: '评审 1', title: '[代码双审#1]' },
      { provider: 'agy', sessionId: 'r1-shared-running', role: 'reviewer1', label: '共享评审', rotatedOut: true },
      { provider: 'codex', sessionId: 'r2-temp-codex', role: 'reviewer2', label: '评审 2', codexChannel: 'exec', ownedClientIds: ['review-hub'] },
    ];
  });

  const runningRun = await store.createRun({
    title: '正在运行的工单',
    workspacePath: wsDir,
    participants: {
      designer: mkPart('designer', 'agy', 'd-user-orig', 'workspace-write'),
      reviewer1: mkPart('reviewer1', 'agy', 'r1-shared-running', 'read-only'),
    },
    steps: [normalizeStep({ id: 's1', name: '审', kind: 'parallel_review', participants: ['reviewer1'] })],
  });
  await store.mutateRun(runningRun.id, (cur) => {
    cur.status = 'running';
  });

  const orphanId = 'rh-20260101-abcdef';
  const orphanDir = path.join(wsDir, '_local', 'review-hub', orphanId);
  const doneArtDir = path.join(wsDir, '_local', 'review-hub', doneRun.id);
  const designsDir = path.join(wsDir, '_local', 'review-hub', 'designs');
  await fs.mkdir(doneArtDir, { recursive: true });
  await fs.mkdir(orphanDir, { recursive: true });
  await fs.mkdir(designsDir, { recursive: true });
  await fs.mkdir(path.join(wsDir, '.pytest_cache'), { recursive: true });
  await fs.mkdir(path.join(wsDir, 'tests'), { recursive: true });

  await fs.writeFile(path.join(doneArtDir, 'r1.md'), 'review artifact', 'utf8');
  await fs.writeFile(path.join(orphanDir, 'old.md'), 'orphan artifact', 'utf8');
  await fs.writeFile(path.join(designsDir, 'spec.md'), 'MUST KEEP DESIGN DOC', 'utf8');
  await fs.writeFile(path.join(wsDir, '.pytest_cache', 'README.md'), 'cache', 'utf8');
  await fs.writeFile(path.join(wsDir, 'tests', 'test_keep.py'), 'def test_ok(): assert True\n', 'utf8');

  const preview = await scanCleanupCandidates({
    store,
    workspacePath: wsDir,
    currentConversationId: 'current-conv-protected',
    agyConversations: [
      { id: 'd-user-orig', title: '我的主设计对话', archived: false },
      { id: 'r1-temp-agy', title: '[代码双审#1] 测试', archived: false },
    ],
    runtimePaths: rp,
  });

  const doneItem = preview.runs.find((r) => r.id === doneRun.id);
  const runItem = preview.runs.find((r) => r.id === runningRun.id);
  assert.equal(doneItem.defaultSelected, true);
  assert.equal(doneItem.blocked, false);
  assert.equal(runItem.blocked, true);
  assert.equal(runItem.defaultSelected, false);
  assert.equal(preview.orphanArtifacts.length, 1);
  assert.equal(preview.orphanArtifacts[0].runId, orphanId);
  assert.equal(preview.testCaches.length, 1);
  assert.equal(preview.testCaches[0].rel, '.pytest_cache');

  let dispatchedArchiveArgs = null;
  const codexCleaned = [];
  const report = await executeCleanup({
    store,
    workspacePath: wsDir,
    runIds: [doneRun.id, runningRun.id],
    runVersions: { [doneRun.id]: doneItem.version, [runningRun.id]: runItem.version },
    orphanPaths: [orphanDir],
    conversationAction: 'archive',
    cleanTestCaches: true,
    selectedCachePaths: [path.join(wsDir, '.pytest_cache')],
    currentConversationId: 'current-conv-protected',
    agyConversations: [
      { id: 'd-user-orig', title: '我的主设计对话', archived: false },
      { id: 'r1-temp-agy', title: '[代码双审#1] 测试', archived: false },
    ],
    dispatchConversationCleanup: async (args) => {
      dispatchedArchiveArgs = args;
      return { archivedCount: args.agyIds.length, deletedCount: 0, failedIds: [], warnings: [] };
    },
    verifyCodexThreadFn: async () => ({ status: 'clean_hidden_exec' }),
    executeCodexCleanupFn: async ({ threadId, action }) => {
      codexCleaned.push({ tid: threadId, action });
      return { ok: true };
    },
    runtimePaths: rp,
  });

  assert.equal(report.deletedRuns, 1);
  assert.equal(await store.getRun(doneRun.id), null);
  assert.ok(await store.getRun(runningRun.id), 'running run must NEVER be deleted');
  assert.ok(report.warnings.some((w) => w.includes('运行中')));
  assert.equal(report.deletedCacheItems, 1);
  assert.equal(report.archivedConversations, 2); // 1 AgY + 1 Codex
  assert.deepEqual(dispatchedArchiveArgs, {
    action: 'archive',
    agyIds: ['r1-temp-agy'],
    currentConversationId: 'current-conv-protected',
  });
  assert.deepEqual(codexCleaned, [{ tid: 'r2-temp-codex', action: 'archive' }]);
  assert.equal(report.skippedProtectedConversations, 1, 'r1-shared-running used by running run must be protected');

  await assert.rejects(() => fs.stat(doneArtDir));
  await assert.rejects(() => fs.stat(orphanDir));
  await assert.rejects(() => fs.stat(path.join(wsDir, '.pytest_cache')));
  assert.ok((await fs.stat(path.join(designsDir, 'spec.md'))).isFile(), 'designs/ must NEVER be touched');
  assert.ok((await fs.stat(path.join(wsDir, 'tests', 'test_keep.py'))).isFile(), 'real tests/ files must NEVER be touched');

  await fs.rm(tmpRoot, { recursive: true, force: true });
});

test('Auto-wake retry detects explicit ERROR_MESSAGE & silent mid-tool-chain drops, ignores checkpoints/bg-tasks, and fails fast on fatal errors', () => {
  // 1. Explicit ERROR_MESSAGE (e.g. HTTP 503/404)
  const errLines = [
    JSON.stringify({ step_index: 65, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file' }] }),
    JSON.stringify({ step_index: 66, type: 'GENERIC', content: 'Showing lines 1-50' }),
    JSON.stringify({
      step_index: 70,
      type: 'ERROR_MESSAGE',
      status: 'DONE',
      error: 'API error (attempt 1): HTTP 404 NOT_FOUND: Requested entity was not found.',
    }),
  ];
  const errState = analyzeAgyTranscriptTurn(errLines, 60);
  assert.equal(errState.endedWithError, true);
  assert.equal(errState.endedMidTurn, false);
  const retryErr = evaluateAgyPollState({
    turnState: errState,
    lsState: 'RUN_STATE_IDLE',
    beforeStepIndex: 60,
    quietMs: 10_000,
    idleMs: 10_000,
    autoRetries: 0,
    maxAutoRetries: 3,
  });
  assert.equal(retryErr.status, 'retry');
  assert.equal(retryErr.reason, 'explicit_error');

  // 2. Silent mid-tool-chain drop (no ERROR_MESSAGE flushed, ends at GENERIC + RUN_STATE_IDLE)
  const silentLines = [
    JSON.stringify({ step_index: 65, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file' }] }),
    JSON.stringify({ step_index: 69, type: 'GENERIC', content: 'Showing lines 230-310' }),
  ];
  const silentState = analyzeAgyTranscriptTurn(silentLines, 60);
  assert.equal(silentState.endedWithError, false);
  assert.equal(silentState.endedMidTurn, true);
  // Before 20s idle confirm window -> must wait (no premature trigger)
  assert.equal(
    evaluateAgyPollState({
      turnState: silentState,
      lsState: 'RUN_STATE_IDLE',
      beforeStepIndex: 60,
      quietMs: 5_000,
      idleMs: 5_000,
      autoRetries: 0,
      maxAutoRetries: 3,
    }).status,
    'waiting',
  );
  // After 20s idle confirm window -> triggers auto-wake retry
  const retrySilent = evaluateAgyPollState({
    turnState: silentState,
    lsState: 'RUN_STATE_IDLE',
    beforeStepIndex: 60,
    quietMs: 22_000,
    idleMs: 22_000,
    autoRetries: 1,
    maxAutoRetries: 3,
  });
  assert.equal(retrySilent.status, 'retry');
  assert.equal(retrySilent.reason, 'silent_mid_turn');

  // Exhausted retries -> fatal
  const exhausted = evaluateAgyPollState({
    turnState: silentState,
    lsState: 'RUN_STATE_IDLE',
    beforeStepIndex: 60,
    quietMs: 25_000,
    idleMs: 25_000,
    autoRetries: 3,
    maxAutoRetries: 3,
  });
  assert.equal(exhausted.status, 'fatal');

  // 3. Trailing CHECKPOINT after normal PLANNER_RESPONSE MUST complete cleanly (never false-trigger retry!)
  const okLines = [
    JSON.stringify({ step_index: 70, type: 'GENERIC', content: 'ok' }),
    JSON.stringify({
      step_index: 71,
      type: 'PLANNER_RESPONSE',
      content: '审查通过。\n```review-hub-json\n{"verdict":"pass","issues":[]}\n```',
    }),
    JSON.stringify({ step_index: 72, type: 'CHECKPOINT', source: 'SYSTEM', status: 'DONE' }),
  ];
  const okState = analyzeAgyTranscriptTurn(okLines, 60);
  assert.equal(okState.endedWithError, false);
  assert.equal(okState.endedMidTurn, false);
  assert.equal(okState.hasStructuredJson, true);
  assert.equal(
    evaluateAgyPollState({
      turnState: okState,
      lsState: 'RUN_STATE_IDLE',
      beforeStepIndex: 60,
      quietMs: 30_000,
      idleMs: 30_000,
      autoRetries: 0,
      maxAutoRetries: 3,
    }).status,
    'done',
  );

  // 4. Active background task MUST always wait (never trigger retry)
  const bgLines = [
    JSON.stringify({ step_index: 80, type: 'GENERIC', content: 'Tool is running as a background task with task id: t-99' }),
  ];
  const bgState = analyzeAgyTranscriptTurn(bgLines, 60);
  assert.equal(
    evaluateAgyPollState({
      turnState: bgState,
      lsState: 'RUN_STATE_IDLE',
      beforeStepIndex: 60,
      quietMs: 60_000,
      idleMs: 60_000,
      autoRetries: 0,
      maxAutoRetries: 3,
    }).status,
    'waiting',
  );

  // 5. Fatal quota/auth error fails fast without wasting retries
  assert.equal(classifyRetryableError('HTTP 404 NOT_FOUND').retryable, true);
  assert.equal(classifyRetryableError('UNAVAILABLE (code 503): Deadline expired').retryable, true);
  assert.equal(classifyRetryableError('Quota exceeded for this account').retryable, false);
  assert.equal(classifyRetryableError('HTTP 401 Unauthorized').retryable, false);
  const fatalLines = [
    JSON.stringify({ step_index: 90, type: 'ERROR_MESSAGE', error: 'Quota exceeded for model' }),
  ];
  const fatalEval = evaluateAgyPollState({
    turnState: analyzeAgyTranscriptTurn(fatalLines, 60),
    lsState: 'RUN_STATE_IDLE',
    beforeStepIndex: 60,
    quietMs: 12_000,
    idleMs: 12_000,
    autoRetries: 0,
    maxAutoRetries: 3,
  });
  assert.equal(fatalEval.status, 'fatal');

  // 6. Auto-retry prompts are strictly single-line & embed [RH-ATTEMPT:<nonce>]
  const roRetry = buildAgyAutoRetryPrompt('d:\\repo\\_local\\r1-prompt.md', {
    attempt: 1,
    maxAttempts: 3,
    isReadonlyRole: true,
    expectStructuredJson: true,
    useResultFile: false,
    attemptNonce: 'nonce-r1-1',
  });
  assert.ok(!roRetry.includes('\n') && !roRetry.includes('`'));
  assert.ok(roRetry.includes('[RH-ATTEMPT:nonce-r1-1]'));
  assert.ok(roRetry.includes('不要重头重复已读内容'));

  const rwRetry = buildAgyAutoRetryPrompt('d:\\repo\\_local\\impl-prompt.md', {
    attempt: 1,
    maxAttempts: 2,
    isReadonlyRole: false,
    expectStructuredJson: true,
    useResultFile: true,
    attemptNonce: 'nonce-a1-1',
  });
  assert.ok(!rwRetry.includes('\n') && !rwRetry.includes('`'));
  assert.ok(rwRetry.includes('[RH-ATTEMPT:nonce-a1-1]'));
  assert.ok(rwRetry.includes('不要重头重复已读内容'));
});

test('Auto-loop runs 5 consecutive confirmed_patch rounds without interrupting, pauses at 5, and resets counter cleanly on user resume', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-loop-reset-'));
  const store = new ReviewHubStore(path.join(tmpDir, 'runs'));

  const revRoundByRole = { reviewer1: 0, reviewer2: 0 };
  const runner = new ReviewHubRunner({
    store,
    runTurn: async ({ endpoint, role, resultFilePath }) => {
      if (role === 'reviewer1' || role === 'reviewer2') {
        revRoundByRole[role] = (revRoundByRole[role] || 0) + 1;
        const r = revRoundByRole[role];
        // Rounds 1..6 emit confirmed_patch, Round 7 passes!
        if (r <= 6) {
          return {
            sessionId: `${role}-loop`,
            channel: endpoint.provider === 'codex' ? 'exec' : undefined,
            replyText:
              '```review-hub-json\n' +
              JSON.stringify({
                verdict: 'issues_found',
                patch_risk: 'confirmed_patch',
                patch_notes: `第 ${r} 轮仍发现局部特判`,
                issues: [{ id: `${role}-${r}`, severity: 'P1', title: `需统一入口 #${r}` }],
                summary: `第 ${r} 轮未闭合`,
              }) +
              '\n```',
          };
        }
        return {
          sessionId: `${role}-loop`,
          channel: endpoint.provider === 'codex' ? 'exec' : undefined,
          replyText:
            '```review-hub-json\n{"verdict":"pass","patch_risk":"none","issues":[],"summary":"彻底收口通过"}\n```',
        };
      }
      if (role === 'implementer') {
        const r = Math.max(revRoundByRole.reviewer1, revRoundByRole.reviewer2);
        if (resultFilePath) {
          await fs.writeFile(
            resultFilePath,
            JSON.stringify({
              dispositions: [
                { issue_id: `reviewer1-${r}`, action: 'ACCEPT_FIX', reason: '按统一入口重构' },
                { issue_id: `reviewer2-${r}`, action: 'ACCEPT_FIX', reason: '同步按统一入口重构' },
              ],
              anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true },
              needs_user_decision: false,
              summary: `第 ${r} 轮修复完成`,
            }),
            'utf8',
          );
        }
        return { sessionId: 'impl-loop', channel: endpoint.provider === 'codex' ? 'exec' : undefined, replyText: `已按统一入口修复第 ${r} 轮问题。` };
      }
      throw new Error(`Unexpected role: ${role}`);
    },
  });

  const run = await store.createRun({
    title: '5 轮自动循环与重置计数测试',
    workspacePath: tmpDir,
    presetId: 'fast_code_review',
  });
  assert.equal(run.steps[0].maxLoops, 5);

  // First execution: runs rejections 1..5 automatically without pausing for confirmed_patch, pauses ONLY at 5th consecutive rejection!
  const pausedAt5 = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
  assert.equal(pausedAt5.status, 'paused_for_user');
  assert.equal(pausedAt5.pauseKind, 'review_max_loops');
  assert.equal(pausedAt5.steps[0].runCount, 5);
  assert.equal(pausedAt5.steps[0].autoLoopCount, 5);
  assert.equal(pausedAt5.steps[0].consecutiveRejectCount, 5);
  assert.match(pausedAt5.pauseReason, /已连续打回 5\/5 次/);

  // User confirms & resumes into step 1 (fix) -> resets autoLoopCount & consecutiveRejectCount to 0!
  const done = await runner.executeWorkflow(run.id, {
    forceSkipContextCheck: true,
    startFromStepIndex: 1,
    userDecisionNote: '继续修',
  });
  assert.equal(done.status, 'completed');
  assert.equal(done.steps[0].runCount, 7, 'cumulative runCount reaches 7');
  assert.equal(done.steps[0].autoLoopCount, 2, 'autoLoopCount reset on user resume and only counted rounds 6 and 7');
  assert.equal(done.steps[0].consecutiveRejectCount, 0, 'passing round 7 clears consecutiveRejectCount to 0');
  assert.ok(done.logs.some((l) => l.text.includes('自动循环计数已重置')));

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test('Consecutive rejection ceiling ignores crashes/invalid receipts, flows through prior REJECT without deadlock, and preserves count across technical pauses', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-consec-reject-'));
  try {
    const store = new ReviewHubStore({
      stateDir: tmpDir,
      runsDir: path.join(tmpDir, 'runs'),
      locksDir: path.join(tmpDir, 'locks'),
      attemptsDir: path.join(tmpDir, 'attempts'),
      commandsDir: path.join(tmpDir, 'commands'),
      commandResultsDir: path.join(tmpDir, 'command-results'),
      liveDir: path.join(tmpDir, 'live'),
    });

    let r2FailedOnce = false;
    const revRoundByRole = { reviewer1: 0, reviewer2: 0 };
    let fixCount = 0;
    const mkRevReply = (role, r) =>
      '```review-hub-json\n' +
      JSON.stringify({
        verdict: 'issues_found',
        patch_risk: 'none',
        issues: [{ id: `${role}-${r}`, severity: 'P1', title: `第 ${r} 次评审阻塞` }],
        summary: `第 ${r} 次评审发现阻塞`,
      }) +
      '\n```';
    const runner = new ReviewHubRunner({
      store,
      recoverSlotReply: async ({ pid }) => (pid === 'reviewer1' ? mkRevReply('reviewer1', 1) : ''),
      runTurn: async ({ role, endpoint, resultFilePath }) => {
        if (role === 'reviewer1' || role === 'reviewer2') {
          // Dispatch 1: reviewer2 crashes before unblinding -> MUST NOT count as a rejection!
          if (role === 'reviewer2' && !r2FailedOnce) {
            r2FailedOnce = true;
            throw new Error('transient network drop');
          }
          revRoundByRole[role] = (revRoundByRole[role] || 0) + 1;
          const r = revRoundByRole[role];
          return {
            sessionId: `${role}-s`,
            channel: endpoint.provider === 'codex' ? 'exec' : undefined,
            replyText: mkRevReply(role, r),
          };
        }
        if (role === 'implementer') {
          fixCount += 1;
          const r = Math.max(revRoundByRole.reviewer1, revRoundByRole.reviewer2);
          // Intentionally emit REJECT on round 1 & 2 -> Round 2 & 3 MUST NOT falsely pause as deadlock!
          if (resultFilePath) {
            await fs.writeFile(
              resultFilePath,
              JSON.stringify({
                dispositions: [
                  { issue_id: `reviewer1-${r}`, action: 'REJECT', reason: '按单机场景驳回' },
                  { issue_id: `reviewer2-${r}`, action: 'ACCEPT_FIX', reason: '已修复' },
                ],
                anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true },
                needs_user_decision: false,
                summary: `第 ${fixCount} 轮裁决修复`,
              }),
              'utf8',
            );
          }
          return {
            sessionId: 'impl-s',
            channel: endpoint.provider === 'codex' ? 'exec' : undefined,
            replyText: '已完成裁决与修复。',
          };
        }
        throw new Error(`Unexpected role: ${role}`);
      },
    });

    const run = await store.createRun({
      title: '真实连续打回计数与无僵持误停测试',
      workspacePath: tmpDir,
      presetId: 'fast_code_review',
    });
    // Set maxLoops = 3 on review step
    await store.mutateRun(run.id, (cur) => {
      cur.steps[0].maxLoops = 3;
      cur.steps[1].maxLoops = 3;
    });

    // Attempt 1 crashes on reviewer2 -> error, consecutiveRejectCount stays 0!
    const afterCrash = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
    assert.equal(afterCrash.status, 'error');
    assert.equal(afterCrash.steps[0].consecutiveRejectCount, 0, 'failed attempt before unblinding must NOT increment consecutiveRejectCount');

    // Resume from error -> runs 3 true rejections (even though triage emitted REJECT on round 1 & 2!), pauses at 3/3!
    const pausedAt3 = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
    assert.equal(pausedAt3.status, 'paused_for_user');
    assert.equal(pausedAt3.pauseKind, 'review_max_loops');
    assert.equal(pausedAt3.steps[0].consecutiveRejectCount, 3);
    assert.equal(fixCount, 2, 'must have flowed through 2 triage rounds (with REJECT) before pausing on 3rd rejection');
    assert.match(pausedAt3.pauseReason, /已连续打回 3\/3 次/);

    // Verify technical pause (`paused_context_high`) preserves consecutiveRejectCount when resumed without a decision note
    await store.mutateRun(run.id, (cur) => {
      cur.status = 'paused_context_high';
      cur.pauseKind = 'context_high';
      cur.steps[0].consecutiveRejectCount = 2;
      cur.steps[0].maxLoops = 3;
      cur.currentStepIndex = 0;
    });
    const afterTechPause = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
    assert.equal(afterTechPause.status, 'paused_for_user');
    assert.equal(afterTechPause.pauseKind, 'review_max_loops');
    assert.equal(afterTechPause.steps[0].consecutiveRejectCount, 3, 'paused_context_high must preserve streak (2 -> +1 = 3)');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Design D runs Pre-Compact Sync (70%-84%) & preserves original session, skips sync at >=85%, while separated Implementer A auto-rotates ONLY when opt-in threshold is set', async () => {
  const sepPreset = buildPresetWorkflow('design_led_full');
  assert.equal(sepPreset.defaultContextWarnPct, 70);
  assert.equal(sepPreset.defaultReviewerAutoRotatePct, 0, 'default reviewerAutoRotatePct is 0 (native auto-compact)');
  assert.equal(sepPreset.defaultImplementerAutoRotatePct, 0, 'default implementerAutoRotatePct is 0 (native auto-compact)');
  assert.equal(sepPreset.steps.find((s) => s.id === 'step_d_code_triage').attachCoupling, false);
  assert.equal(isSeparatedImplementerSlot(sepPreset, 'designer', sepPreset.participants.designer), false);
  assert.equal(isSeparatedImplementerSlot(sepPreset, 'implementer', sepPreset.participants.implementer), true);

  const fastPreset = buildPresetWorkflow('fast_code_review');
  assert.equal(fastPreset.defaultContextWarnPct, 65);
  assert.equal(isSeparatedImplementerSlot(fastPreset, 'implementer', fastPreset.participants.implementer), false);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-precompact-'));
  const store = new ReviewHubStore(path.join(tmpDir, 'runs'));

  let preCompactPrompt = '';
  let syncCalls = 0;
  let implHandoffPrompt = '';
  let implTurnEndpointWasFresh = false;
  let dPct = 72.5;
  let dUsed = 725_000;
  let aPct = 63.0;

  const runner = new ReviewHubRunner({
    store,
    getContext: async (ep) => {
      if (ep.id === 'designer') return { available: true, pct: dPct, used: dUsed, limit: 1_000_000 };
      if (ep.id === 'implementer') return { available: true, pct: aPct, used: 189_000, limit: 300_000 };
      return { available: false };
    },
    runTurn: async ({ endpoint, role, promptText, resultFilePath }) => {
      if (role === 'designer' && promptText.includes('压缩前记忆精简落盘')) {
        syncCalls += 1;
        preCompactPrompt = promptText;
        await fs.writeFile(
          resultFilePath,
          JSON.stringify({
            invariants: ['唯一入口：core.commit()', '状态拆分：累计态与当拍态分离', '读档恢复与重放一致'],
            updated_docs: ['docs/design.md'],
            summary: '已合并 3 条核心架构不变量并更新设计文档，现在可以放心 /compact。',
          }),
          'utf8',
        );
        return { sessionId: endpoint.sessionId, replyText: '已将最新取舍落盘并精简为 3 条核心约束，现在可以放心压缩。' };
      }
      if (role === 'implementer') {
        implTurnEndpointWasFresh = !endpoint.sessionId;
        implHandoffPrompt = promptText;
        if (resultFilePath) {
          await fs.writeFile(
            resultFilePath,
            JSON.stringify({
              anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true },
              needs_user_decision: false,
              summary: '新实施会话已接班完成改码',
            }),
            'utf8',
          );
        }
        return { sessionId: 'codex-fresh-0pct', channel: 'exec', replyText: '已接班完成修改。' };
      }
      throw new Error(`Unexpected turn: ${role}`);
    },
  });

  const run = await store.createRun({
    title: '压缩前落盘与实施 60% 显式自动换新测试',
    workspacePath: tmpDir,
    contextWarnPct: 70,
    implementerAutoRotatePct: 60, // explicitly opted in for this test
    invariants: ['旧条文1', '旧条文2', '重复旧条文3', '冗余旧条文4', '过时旧条文5'],
    participants: {
      designer: mkPart('designer', 'agy', 'd-orig-keep', 'workspace-write'),
      implementer: normalizeParticipant('implementer', {
        label: 'implementer',
        provider: 'codex',
        sessionId: 'codex-old-63pct',
        defaultWritePolicy: 'workspace-write',
        creationOrigin: 'hub_spawned',
      }),
    },
    steps: [
      normalizeStep({ id: 's_d', name: 'D 裁决', kind: 'triage', participants: ['designer'], writePolicy: 'workspace-write' }),
      normalizeStep({ id: 's_a', name: 'A 改码', kind: 'execute', participants: ['implementer'], writePolicy: 'workspace-write' }),
    ],
  });
  await store.mutateRun(run.id, (r) => {
    r.spawnedSessions = [{ provider: 'codex', sessionId: 'codex-old-63pct', role: 'implementer', creationOrigin: 'hub_spawned', codexChannel: 'exec' }];
  });

  const pausedD = await runner.executeWorkflow(run.id);
  assert.equal(pausedD.status, 'paused_context_high');
  assert.equal(syncCalls, 1);
  assert.ok(preCompactPrompt.includes('精简合并'));
  assert.ok(preCompactPrompt.includes('严格控制在 3～6 条'));
  assert.equal(pausedD.participants.designer.sessionId, 'd-orig-keep', 'Design D original session must NEVER be replaced');
  assert.equal(pausedD.invariants.length, 3, 'invariants replaced with merged concise 3-item list');
  assert.equal(pausedD.invariantsLocked, true);
  assert.match(pausedD.pauseReason, /压缩前精简落盘/);

  dPct = 87.0;
  dUsed = 870_000;
  const pausedHigh = await runner.executeWorkflow(run.id);
  assert.equal(pausedHigh.status, 'paused_context_high');
  assert.equal(syncCalls, 1, 'must NOT run Pre-Compact Sync when already >=85%');
  assert.match(pausedHigh.pauseReason, /≥85% 高危/);

  const doneA = await runner.executeWorkflow(run.id, { startFromStepIndex: 1 });
  assert.equal(doneA.status, 'completed');
  assert.equal(implTurnEndpointWasFresh, true, 'high-context Codex Implementer A rotates when opt-in threshold is met');
  assert.ok(implHandoffPrompt.includes('上任实施会话精简交接摘要'));
  assert.equal(doneA.participants.implementer.sessionId, 'codex-fresh-0pct');

  await fs.rm(tmpDir, { recursive: true, force: true });
});

test('interrupted runs (restart & manual stop) isolate store dir, separate paused_interrupted, and send AgY stop notice', async () => {
  assert.ok(!/[\r\n`"|&;$<>%^!]/.test(AGY_STOP_NOTICE_TEXT), 'AGY_STOP_NOTICE_TEXT must be single-line and shell-safe');

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-interrupted-'));
  const isolatedRunsDir = path.join(tmpDir, 'runs');
  const store = new ReviewHubStore(isolatedRunsDir);
  assert.equal(store.runsDir, path.resolve(isolatedRunsDir));

  try {
    // 1. Run A was actively running parallel_review when AgY restarted (even had stale pauseResumeStepId)
    const runA = await store.createRun({
      title: '重启中断评审测试',
      workspacePath: tmpDir,
      participants: {
        designer: mkPart('designer', 'agy', 'd-keep', 'workspace-write'),
        reviewer1: normalizeParticipant('reviewer1', {
          label: 'reviewer1',
          provider: 'codex',
          sessionId: 'r1-keep',
          defaultWritePolicy: 'read-only',
          creationOrigin: 'hub_spawned',
        }),
      },
      steps: [
        normalizeStep({
          id: 'step_rev',
          name: '双评审',
          kind: 'parallel_review',
          participants: ['reviewer1'],
          writePolicy: 'read-only',
          onPass: 'next',
        }),
        normalizeStep({
          id: 'step_tri',
          name: 'D 裁决',
          kind: 'triage',
          participants: ['designer'],
          writePolicy: 'workspace-write',
        }),
      ],
    });
    runA.status = 'running';
    runA.activeExecutionId = 'ex-restart-test-1';
    runA.currentStepIndex = 0;
    runA.steps[0].status = 'running';
    runA.steps[0].autoLoopCount = 3;
    runA.pauseResumeStepId = 'step_tri';
    runA.spawnedSessions = [{ provider: 'codex', sessionId: 'r1-keep', role: 'reviewer1', creationOrigin: 'hub_spawned', codexChannel: 'exec' }];
    await store.saveRun(runA);

    // Verify strict directory isolation inside tmpDir without probing real host paths (R2-39)!
    await assert.doesNotReject(() => fs.access(path.join(isolatedRunsDir, `${runA.id}.json`)));
    assert.equal(store.runtimePaths.runsDir, isolatedRunsDir);
    assert.ok(isPathInsideDir(store.runtimePaths.runsDir, tmpDir));
    assert.ok(isPathInsideDir(store.runtimePaths.agyDataDir, tmpDir));
    assert.ok(isPathInsideDir(store.runtimePaths.codexHomeDir, tmpDir));

    // 2. Run B was already legitimately paused_for_user awaiting user decision -> MUST stay untouched!
    const runB = await store.createRun({
      title: '正常等裁决不被误改测试',
      workspacePath: tmpDir,
      participants: {
        designer: mkPart('designer', 'agy', 'd-b', 'workspace-write'),
        implementer: mkPart('implementer', 'codex', 'a-b', 'workspace-write'),
      },
      steps: [
        normalizeStep({ id: 'step_tri', name: 'D 裁决', kind: 'triage', participants: ['designer'], writePolicy: 'read-only' }),
        normalizeStep({ id: 'step_fix', name: 'A 改码', kind: 'execute', participants: ['implementer'], writePolicy: 'workspace-write' }),
      ],
    });
    runB.status = 'paused_for_user';
    runB.currentStepIndex = 0;
    runB.pauseResumeStepId = 'step_fix';
    runB.pauseReason = 'D 拟驳回 1 条评审意见，请确认是否放行';
    await store.saveRun(runB);

    // Simulate Sidecar restart recovery on isolated store
    const recoveredIds = await recoverInterruptedRunsInStore(store);
    assert.deepEqual(recoveredIds, [runA.id]);

    const afterA = await store.getRun(runA.id);
    assert.equal(afterA.status, 'paused_interrupted');
    assert.equal(afterA.steps[0].status, 'paused');
    assert.equal(afterA.pauseResumeStepId, '', 'interrupted run must clear stale pauseResumeStepId');
    assert.match(afterA.pauseReason, /重启/);
    assert.equal(afterA.participants.reviewer1.sessionId, 'r1-keep', 'bound session preserved');

    const afterB = await store.getRun(runB.id);
    assert.equal(afterB.status, 'paused_for_user', 'already paused_for_user run must stay untouched');
    assert.equal(afterB.pauseResumeStepId, 'step_fix');

    // 3. Manual emergency stop (ABORTED) transitions to paused_interrupted & notifies active AgY conversation
    const runC = await store.createRun({
      title: '手动急停中断测试',
      workspacePath: tmpDir,
      participants: {
        designer: mkPart('designer', 'agy', 'd-c-active-1234', 'workspace-write'),
      },
      steps: [
        normalizeStep({ id: 'step_tri', name: 'D 裁决', kind: 'triage', participants: ['designer'], writePolicy: 'workspace-write' }),
      ],
    });
    const stopNoticeCalls = [];
    let turnStartedResolve;
    const turnStarted = new Promise((r) => { turnStartedResolve = r; });
    const runnerAbort = new ReviewHubRunner({
      store,
      notifyAgyStop: async (convId, opts) => {
        stopNoticeCalls.push({ convId, opts });
        return { ok: true, skipped: false, convId };
      },
      runTurn: async ({ signal }) => {
        turnStartedResolve?.();
        await new Promise((_, reject) => {
          const onAbort = () => reject(new Error('ABORTED'));
          if (signal.aborted) return onAbort();
          signal.addEventListener('abort', onAbort, { once: true });
        });
      },
    });
    const pRun = runnerAbort.executeWorkflow(runC.id, { forceSkipContextCheck: true });
    await turnStarted;
    const activeTargets = runnerAbort.getActiveAgyTargets(runC.id);
    assert.equal(activeTargets.length, 1);
    assert.equal(activeTargets[0].sessionId, 'd-c-active-1234');
    runnerAbort.stopRun(runC.id);
    const stoppedC = await pRun;
    assert.equal(stoppedC.status, 'paused_interrupted');
    assert.equal(stoppedC.steps[0].status, 'paused');
    assert.equal(stoppedC.pauseResumeStepId, '');
    assert.match(stoppedC.pauseReason, /手动急停/);

    const stopRes = await runnerAbort.sendStopNoticesForRun(runC.id, {
      activeAgyTargets: activeTargets,
      run: stoppedC,
    });
    assert.equal(stopRes.sent.length, 1);
    assert.equal(stopNoticeCalls.length, 1);
    assert.equal(stopNoticeCalls[0].convId, 'd-c-active-1234');
    assert.equal(stopNoticeCalls[0].opts.requireConfirmedRunning, false);

    const afterNotifyC = await store.getRun(runC.id);
    assert.ok(afterNotifyC.logs.some((l) => l.text.includes('已向运行中的 AgY 对话发送急停消息')));
    assert.ok(afterNotifyC.pauseDetails.includes('已向运行中的 AgY 对话'));

    // 3b. Codex-only step stopped -> NEVER notifies any AgY conversation
    const runCodex = await store.createRun({
      title: '纯 Codex 急停不发 AgY 消息测试',
      workspacePath: tmpDir,
      participants: {
        implementer: mkPart('implementer', 'codex', 'codex-only-1', 'workspace-write'),
      },
      steps: [
        normalizeStep({ id: 'step_impl', name: '实施', kind: 'execute', participants: ['implementer'], writePolicy: 'workspace-write' }),
      ],
    });
    const codexStopRes = await runnerAbort.sendStopNoticesForRun(runCodex.id, {
      activeAgyTargets: [],
      run: runCodex,
    });
    assert.equal(codexStopRes.sent.length, 0);
    assert.equal(stopNoticeCalls.length, 1, 'Codex-only step must not invoke notifyAgyStop');

    // 4. Resuming from paused_interrupted re-runs the interrupted step and resets autoLoopCount
    let rerunCalls = 0;
    const runnerResume = new ReviewHubRunner({
      store,
      runTurn: async ({ endpoint }) => {
        rerunCalls += 1;
        if (endpoint.id === 'reviewer1') {
          return {
            sessionId: endpoint.sessionId,
            replyText: '```review-hub-json\n{"verdict":"pass","patch_risk":"none","summary":"重跑后评审通过","issues":[]}\n```',
          };
        }
        return {
          sessionId: endpoint.sessionId,
          replyText:
            '```review-hub-json\n{"summary":"裁决完成","dispositions":[],"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true},"needs_user_decision":false}\n```',
        };
      },
    });
    const completedA = await runnerResume.executeWorkflow(runA.id, {
      forceSkipContextCheck: true,
      startFromStepIndex: 0,
    });
    assert.equal(completedA.status, 'completed');
    assert.equal(rerunCalls, 2);
    assert.equal(completedA.steps[0].autoLoopCount, 1, 'autoLoopCount reset from 3 to 0 on resume, then counted 1 rerun');
    assert.ok(completedA.logs.some((l) => l.text.includes('自动循环计数已重置')));

    // Final isolation check: every run file resides strictly inside isolatedRunsDir (R2-39)
    for (const rid of [runA.id, runB.id, runC.id, runCodex.id]) {
      await assert.doesNotReject(() => fs.access(path.join(isolatedRunsDir, `${rid}.json`)));
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
