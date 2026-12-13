import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRuntimePaths, HUB_STATE_DIR } from '../scripts/paths.mjs';
import { assessReviewRiskTier, summarizeImpactForRun } from '../scripts/coupling.mjs';
import { buildPresetWorkflow, listPresetSummaries } from '../scripts/presets.mjs';
import {
  resolvePreReviewCheckCommand,
  saveWorkspacePreReviewCheckCommand,
  runPreReviewMachineCheck,
} from '../scripts/pre-review-check.mjs';
import {
  buildParallelReviewPrompt,
  buildTriageStepPrompt,
  buildExecuteStepPrompt,
  buildReviewFormatNudgePrompt,
  buildPreCompactSyncPrompt,
} from '../scripts/prompts.mjs';
import {
  ReviewHubStore,
  ReviewHubRunner,
  validateWorkflowRun,
  normalizeParticipant,
  normalizeStep,
  normalizeReviewerOutcome,
  evaluateParallelReviewStep,
  evaluateTriageStep,
  buildPauseActionSpec,
  shouldPauseOnContextHigh,
  enforceMinReviewMaxLoops,
  buildClosingAuditSummaryMarkdown,
  buildFullAnchorKey,
  shouldUseCompactInvariantsAnchor,
} from '../scripts/engine.mjs';
import {
  detectDraftReviewerMode,
  getParticipantLatestConclusion,
  getLatestGatePreview,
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

function fenceJson(obj, prose = '核查完毕。') {
  return `${prose}\n\`\`\`review-hub-json\n${JSON.stringify(obj, null, 2)}\n\`\`\``;
}

test('assessReviewRiskTier deterministically separates low-risk local edits from high-risk hub/multi-domain/core-path changes', () => {
  const empty = assessReviewRiskTier({ changedFiles: [] });
  assert.equal(empty.tier, 'unknown');
  assert.equal(empty.recommendedPresetId, null);

  // Small local UI change -> low risk, recommends quick_single_review
  const lowUi = assessReviewRiskTier({
    changedFiles: ['web/components/panel.css', 'web/components/panel.js'],
    touchedDomains: [{ id: 'ui', title: 'UI', files: ['web/components/panel.js'] }],
    touchedHubs: [],
    moduleCoupling: [{ file: 'web/components/panel.js', untouchedIncomingCount: 1 }],
    maintenanceTriggers: [],
  });
  assert.equal(lowUi.tier, 'low');
  assert.equal(lowUi.allowSingleReviewer, true);
  assert.equal(lowUi.recommendedPresetId, 'quick_single_review');

  // Hit cross-cutting hub -> high risk, forbids silently downgrading to single reviewer
  const hubHit = assessReviewRiskTier({
    changedFiles: ['server/world_tick.py'],
    touchedDomains: [{ id: 'time', title: '时间', files: ['server/world_tick.py'] }],
    touchedHubs: [{ id: 'hub_time', title: '时间推进枢纽', hitModules: ['server/world_tick.py'] }],
    moduleCoupling: [],
  });
  assert.equal(hubHit.tier, 'high');
  assert.equal(hubHit.allowSingleReviewer, false);
  assert.match(hubHit.summary, /横切枢纽/);

  // Multi-domain change -> high risk
  const multiDom = assessReviewRiskTier({
    changedFiles: ['server/a.py', 'server/b.py'],
    touchedDomains: [
      { id: 'dom1', title: 'D1', files: ['server/a.py'] },
      { id: 'dom2', title: 'D2', files: ['server/b.py'] },
    ],
    touchedHubs: [],
  });
  assert.equal(multiDom.tier, 'high');
  assert.equal(multiDom.allowSingleReviewer, false);

  // High-risk core path (save/migration/store/lock/state/schema) -> high risk even on 1 file!
  const corePath = assessReviewRiskTier({
    changedFiles: ['server/save_migration.py'],
    touchedDomains: [],
    touchedHubs: [],
  });
  assert.equal(corePath.tier, 'high');
  assert.equal(corePath.allowSingleReviewer, false);
  assert.match(corePath.summary, /核心状态\/持久化/);

  // High untouched incoming callers (>=3) -> high risk
  const highFanIn = assessReviewRiskTier({
    changedFiles: ['server/helper.py'],
    touchedDomains: [],
    touchedHubs: [],
    moduleCoupling: [{ file: 'server/helper.py', untouchedIncomingCount: 5 }],
  });
  assert.equal(highFanIn.tier, 'high');

  // Wide file footprint (>=4 code files) -> high risk
  const wide = assessReviewRiskTier({
    changedFiles: ['src/a.js', 'src/b.js', 'src/c.js', 'src/d.js'],
  });
  assert.equal(wide.tier, 'high');

  // summarizeImpactForRun preserves riskAssessment cleanly
  const compact = summarizeImpactForRun({ changedFiles: ['web/styles.css'] });
  assert.equal(compact.riskAssessment.tier, 'low');
});

test('quick_single_review preset uses 1 AgY reviewer (zero Codex), validates cleanly, and completes cleanly', async () => {
  const summaries = listPresetSummaries();
  assert.ok(summaries.some((p) => p.id === 'quick_single_review'));

  const built = buildPresetWorkflow('quick_single_review', { currentAgyId: 'self-agy-1' });
  assert.equal(built.presetId, 'quick_single_review');
  assert.deepEqual(Object.keys(built.participants), ['implementer', 'reviewer1']);
  assert.equal(built.participants.reviewer1.provider, 'agy');
  assert.equal(detectDraftReviewerMode(built), 'single_agy');
  assert.equal(built.steps[0].maxLoops, 2);
  assert.deepEqual(validateWorkflowRun({ participants: built.participants, steps: built.steps }), []);

  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-quick-single-'));
  try {
    const rt = makeIsoPaths(base, 'iso');
    await fs.mkdir(rt.defaultWorkspace, { recursive: true });
    const store = new ReviewHubStore(rt);
    const run = await store.createRun({
      title: '局部按钮文案调整',
      workspacePath: rt.defaultWorkspace,
      presetId: 'quick_single_review',
      autoFlow: true,
    });

    const rolesSeen = [];
    const runner = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: true, used: 1000, max: 200000, pct: 1 }),
      runTurn: async ({ role }) => {
        rolesSeen.push(role);
        if (role === 'reviewer1') {
          return {
            sessionId: 's-r1',
            replyText: fenceJson({
              verdict: 'pass',
              patch_risk: 'none',
              issues: [],
              summary: '核心路径无阻塞，直接放行',
            }),
          };
        }
        return { sessionId: 's-impl', replyText: '局部调整已轻审通过并收口。' };
      },
    });
    const done = await runner.executeWorkflow(run.id);
    assert.equal(done.status, 'completed');
    assert.deepEqual(rolesSeen, ['reviewer1', 'implementer']);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('pre-review machine check: real shell execution, workspace settings persistence, 0-token bounce to A, skip button, and design-step immunity', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-precheck-'));
  try {
    const rt = makeIsoPaths(base, 'iso');
    const ws = rt.defaultWorkspace;
    await fs.mkdir(ws, { recursive: true });

    // 1. Real shell execution (pass & fail)
    const passRes = await runPreReviewMachineCheck({
      command: 'node -e "console.log(123)"',
      workspacePath: ws,
    });
    assert.equal(passRes.ok, true);
    assert.equal(passRes.exitCode, 0);

    const failRes = await runPreReviewMachineCheck({
      command: 'node -e "console.error(String.fromCharCode(66,79,79,77)); process.exit(2)"',
      workspacePath: ws,
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.exitCode, 2);
    assert.match(failRes.outputTail, /BOOM/);

    // 2. Smart auto-detect default (`check` -> `typecheck` -> `lint`) + workspace "off" opt-out + restore + manual override
    assert.deepEqual(await resolvePreReviewCheckCommand({ workspacePath: ws }, rt), {
      command: '',
      source: 'none',
    });

    await fs.writeFile(
      path.join(ws, 'package.json'),
      JSON.stringify({ name: 'demo', scripts: { lint: 'eslint .', typecheck: 'tsc --noEmit' } }),
      'utf8',
    );
    assert.deepEqual(await resolvePreReviewCheckCommand({ workspacePath: ws }, rt), {
      command: 'npm run typecheck',
      source: 'auto_detected',
    });

    await fs.writeFile(
      path.join(ws, 'package.json'),
      JSON.stringify({ name: 'demo', scripts: { check: 'node check.mjs', typecheck: 'tsc --noEmit' } }),
      'utf8',
    );
    assert.deepEqual(await resolvePreReviewCheckCommand({ workspacePath: ws }, rt), {
      command: 'npm run check',
      source: 'auto_detected',
    });

    // Workspace-level "off" explicitly disables auto-detection; clearing restores auto-detection
    await saveWorkspacePreReviewCheckCommand({ workspacePath: ws, command: 'off', runtimePaths: rt });
    assert.deepEqual(await resolvePreReviewCheckCommand({ workspacePath: ws }, rt), {
      command: '',
      source: 'disabled_on_workspace',
    });
    await saveWorkspacePreReviewCheckCommand({ workspacePath: ws, command: '', runtimePaths: rt });
    assert.deepEqual(await resolvePreReviewCheckCommand({ workspacePath: ws }, rt), {
      command: 'npm run check',
      source: 'auto_detected',
    });

    // Clean up package.json so subsequent tests verify explicit workspace/run settings cleanly
    await fs.unlink(path.join(ws, 'package.json'));

    await saveWorkspacePreReviewCheckCommand({ workspacePath: ws, command: 'npm run check', runtimePaths: rt });
    assert.deepEqual(await resolvePreReviewCheckCommand({ workspacePath: ws }, rt), {
      command: 'npm run check',
      source: 'workspace_settings',
    });
    assert.deepEqual(
      await resolvePreReviewCheckCommand({ workspacePath: ws, preReviewCheckCommand: 'pytest -q' }, rt),
      { command: 'pytest -q', source: 'run' },
    );
    assert.deepEqual(
      await resolvePreReviewCheckCommand({ workspacePath: ws, preReviewCheckCommand: 'off' }, rt),
      { command: '', source: 'disabled_on_run' },
    );

    const store = new ReviewHubStore(rt);

    // 3. E2E in delegate_to_execute layout (`d_triage_code_review`):
    // Check fails on Round 1 -> bounces STRAIGHT to Implementer A (`step_a_apply_fixes`) with 0 reviewer & 0 Designer D calls!
    const runDelegate = await store.createRun({
      title: '送审前机检拦截直退实施方 A 测试',
      workspacePath: ws,
      presetId: 'd_triage_code_review',
      autoFlow: true,
    });

    let checkCallCount = 0;
    const delegateRoles = [];
    let implPromptOnBounce = '';
    let reviewerPromptAfterPass = '';

    const runnerDelegate = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: true, used: 1000, max: 200000, pct: 1 }),
      runPreReviewCheck: async ({ command }) => {
        checkCallCount += 1;
        if (checkCallCount === 1) {
          return {
            ok: false,
            skipped: false,
            command,
            exitCode: 1,
            timedOut: false,
            aborted: false,
            durationMs: 320,
            outputTail: 'SyntaxError: missing semicolon at src/demo.mjs:12',
          };
        }
        return {
          ok: true,
          skipped: false,
          command,
          exitCode: 0,
          timedOut: false,
          aborted: false,
          durationMs: 280,
          outputTail: 'ALL_OK',
        };
      },
      runTurn: async ({ role, endpoint, promptText, resultFilePath }) => {
        delegateRoles.push(role);
        if (role === 'implementer') {
          implPromptOnBounce = promptText;
          const obj = {
            anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: '已修复语法错' },
            needs_user_decision: false,
            summary: '已修好机检报错并复验通过',
          };
          if (resultFilePath) await fs.writeFile(resultFilePath, JSON.stringify(obj), 'utf8');
          return { sessionId: 's-impl', replyText: '语法错已修好并重跑机检通过。' };
        }
        if (role === 'reviewer1' || role === 'reviewer2') {
          reviewerPromptAfterPass = promptText;
          return {
            sessionId: `s-${role}`,
            channel: endpoint.provider === 'codex' ? 'exec' : undefined,
            replyText: fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: '复核通过' }),
          };
        }
        // Closing handoff to designer
        return { sessionId: 's-designer', replyText: '全部通过，已结案。' };
      },
    });

    const doneDel = await runnerDelegate.executeWorkflow(runDelegate.id);
    assert.equal(doneDel.status, 'completed');
    assert.equal(checkCallCount, 2);
    // First turn was implementer (straight bounce from failed check — 0 reviewers & 0 designer triage called!)
    assert.equal(delegateRoles[0], 'implementer');
    assert.match(implPromptOnBounce, /SyntaxError: missing semicolon/);
    assert.match(reviewerPromptAfterPass, /送审前本地机检已通过/);
    assert.ok(doneDel.history.some((h) => h.kind === 'pre_review_check' && h.passed === false));
    assert.match(buildClosingAuditSummaryMarkdown(doneDel), /pre_review_check/);

    // 4. Standalone code review with failing check pauses cleanly with `pre_review_check_failed` and supports `skipPreReviewCheckOnce`!
    const runSolo = await store.createRun({
      title: '单步代码审机检失败暂停与跳过测试',
      workspacePath: ws,
      autoFlow: true,
      participants: {
        r1: normalizeParticipant('r1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }),
      },
      steps: [
        normalizeStep({ id: 'rev_code', name: '代码审', kind: 'parallel_review', focus: 'code', participants: ['r1'], onPass: 'complete' }, 0),
      ],
    });
    let soloReviewCalls = 0;
    const runnerSolo = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: true, used: 1000, max: 200000, pct: 1 }),
      runPreReviewCheck: async ({ command }) => ({
        ok: false,
        skipped: false,
        command,
        exitCode: 1,
        timedOut: false,
        aborted: false,
        durationMs: 120,
        outputTail: 'TEST_FAILED_LINE',
      }),
      runTurn: async () => {
        soloReviewCalls += 1;
        return { sessionId: 's-r1', replyText: fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: '通过' }) };
      },
    });
    const pausedSolo = await runnerSolo.executeWorkflow(runSolo.id);
    assert.equal(pausedSolo.status, 'paused_for_user');
    assert.equal(pausedSolo.pauseKind, 'pre_review_check_failed');
    assert.equal(soloReviewCalls, 0, 'failed pre-review check must spend 0 reviewer tokens');
    assert.ok(
      pausedSolo.pauseActionSpec.secondaryActions.some((a) => a.payloadFlags?.skipPreReviewCheckOnce === true),
      'pauseActionSpec must expose skipPreReviewCheckOnce button',
    );
    const doneAfterSkip = await runnerSolo.executeWorkflow(runSolo.id, { skipPreReviewCheckOnce: true });
    assert.equal(doneAfterSkip.status, 'completed');
    assert.equal(soloReviewCalls, 1);

    // 5. Design-only review step (`focus: 'design'`, `attachCoupling: false`) MUST NOT run code pre-review check!
    const runDesign = await store.createRun({
      title: '纯设计评审不触发代码机检测试',
      workspacePath: ws,
      autoFlow: true,
      participants: {
        r1: normalizeParticipant('r1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }),
      },
      steps: [
        normalizeStep({ id: 'rev_design', name: '设计审', kind: 'parallel_review', focus: 'design', attachCoupling: false, participants: ['r1'], onPass: 'complete' }, 0),
      ],
    });
    let designCheckCalled = false;
    const runnerDesign = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: true, used: 1000, max: 200000, pct: 1 }),
      runPreReviewCheck: async () => {
        designCheckCalled = true;
        return { ok: false, skipped: false, command: 'x', exitCode: 1, durationMs: 10, outputTail: 'fail' };
      },
      runTurn: async () => ({
        sessionId: 's-r1',
        replyText: fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: '设计通过' }),
      }),
    });
    const doneDesign = await runnerDesign.executeWorkflow(runDesign.id);
    assert.equal(doneDesign.status, 'completed');
    assert.equal(designCheckCalled, false);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('Anti-padding prompt, trigger_scenario preservation, and UI P0/P1 vs P2 noise-reduction projections', () => {
  const step = normalizeStep({ id: 'rev', name: '代码审', kind: 'parallel_review', focus: 'code', participants: ['r1'] }, 0);
  const revPrompt = buildParallelReviewPrompt({
    run: { id: 'rh-1', title: '测试', invariants: ['单机使用'] },
    step,
    iteration: 1,
    tagPrefix: 'R1',
  });
  assert.match(revPrompt, /反凑数免责原则/);
  assert.match(revPrompt, /trigger_scenario/);

  const outcome = normalizeReviewerOutcome(
    'R1',
    normalizeParticipant('r1', { label: 'R1', provider: 'agy', defaultWritePolicy: 'read-only' }),
    fenceJson({
      verdict: 'issues_found',
      patch_risk: 'none',
      issues: [
        {
          id: 'R1-1',
          severity: 'P1',
          title: '保存按钮点击无响应',
          trigger_scenario: '打开设置弹窗输入新命令后点击保存按钮',
          file_refs: ['ui.js:12'],
          evidence: '缺少事件绑定',
        },
        {
          id: 'R1-2',
          severity: 'P2',
          title: '可提取小常量',
          file_refs: ['ui.js:20'],
          evidence: '风格建议',
        },
      ],
      summary: '1 项真阻塞',
    }),
  );
  assert.equal(outcome.issues[0].trigger_scenario, '打开设置弹窗输入新命令后点击保存按钮');

  const triagePrompt = buildTriageStepPrompt({
    run: { id: 'rh-1', title: '测试', invariants: [] },
    step: normalizeStep({ id: 'tri', name: '裁决', kind: 'triage', participants: ['owner'] }, 1),
    reviewOutcomes: [outcome],
  });
  assert.match(triagePrompt, /正常触发场景：打开设置弹窗输入新命令后点击保存按钮/);

  // UI noise reduction: pass with 3 P2 notes MUST stay green "✅ 已通过" (NEVER yellow warning!)
  const runPassWithP2 = {
    history: [
      {
        kind: 'parallel_review',
        stepName: '代码审',
        iteration: 1,
        reviewers: [
          {
            participantId: 'r1',
            parseOk: true,
            verdict: 'pass',
            patchRisk: 'none',
            issues: [
              { id: 'R1-1', severity: 'P2', title: '备忘1' },
              { id: 'R1-2', severity: 'P2', title: '备忘2' },
              { id: 'R1-3', severity: 'P2', title: '备忘3' },
            ],
            summary: '无阻塞通过',
          },
          {
            participantId: 'r2',
            parseOk: true,
            verdict: 'issues_found',
            patchRisk: 'none',
            issues: [
              { id: 'R2-1', severity: 'P1', title: '真阻塞' },
              { id: 'R2-2', severity: 'P2', title: '备忘A' },
              { id: 'R2-3', severity: 'P2', title: '备忘B' },
            ],
            summary: '1 阻塞 2 备忘',
          },
        ],
      },
    ],
  };
  const c1 = getParticipantLatestConclusion(runPassWithP2, 'r1');
  assert.equal(c1.tagLabel, '✅ 已通过');
  assert.equal(c1.tagCls, 'healthy');
  assert.equal(c1.blockingCount, 0);
  assert.equal(c1.p2Count, 3);

  const c2 = getParticipantLatestConclusion(runPassWithP2, 'r2');
  assert.equal(c2.tagLabel, '⚠️ 1 项阻塞');
  assert.equal(c2.tagCls, 'warning');
  assert.equal(c2.blockingCount, 1);
  assert.equal(c2.p2Count, 2);
});

test('design_ideas: gated to design Round 1 only, optional/non-blocking, passed to D finalize/triage/gate & closing summary without duplicating on Round 2 carry-over', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-design-ideas-'));
  try {
    const rt = makeIsoPaths(base, 'iso');
    const ws = rt.defaultWorkspace;
    await fs.mkdir(ws, { recursive: true });

    // 1. Prompt gating: ONLY `focus === 'design' && iteration === 1`
    const designStep = normalizeStep(
      { id: 'step_design_review', name: '设计双审', kind: 'parallel_review', focus: 'design', participants: ['r1', 'r2'] },
      0,
    );
    const codeStep = normalizeStep(
      { id: 'step_code_review', name: '代码双审', kind: 'parallel_review', focus: 'code', participants: ['r1'] },
      0,
    );
    const proseStep = normalizeStep(
      { id: 'step_prose_review', name: '文案双审', kind: 'parallel_review', focus: 'prose', participants: ['r1'] },
      0,
    );

    const pDesignR1 = buildParallelReviewPrompt({ run: { id: 'rh-1', title: 'T', invariants: [] }, step: designStep, iteration: 1 });
    const pDesignR2 = buildParallelReviewPrompt({ run: { id: 'rh-1', title: 'T', invariants: [] }, step: designStep, iteration: 2 });
    const pCodeR1 = buildParallelReviewPrompt({ run: { id: 'rh-1', title: 'T', invariants: [] }, step: codeStep, iteration: 1 });
    const pProseR1 = buildParallelReviewPrompt({ run: { id: 'rh-1', title: 'T', invariants: [] }, step: proseStep, iteration: 1 });

    assert.match(pDesignR1, /design_ideas/);
    assert.match(pDesignR1, /0～4 条/);
    assert.match(pDesignR1, /绝不因为设计建议把 `verdict` 判成不通过/);
    assert.doesNotMatch(pDesignR2, /design_ideas/);
    assert.doesNotMatch(pCodeR1, /design_ideas/);
    assert.doesNotMatch(pProseR1, /design_ideas/);

    // 2. Backward-compatible optional parsing + normalization + zero impact on pass/blocking stats
    const ep = normalizeParticipant('r1', { label: '评审 1', provider: 'agy', defaultWritePolicy: 'read-only' });
    const legacyNoField = normalizeReviewerOutcome(
      '评审 1',
      ep,
      fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: '旧版无字段通过' }),
    );
    assert.equal(legacyNoField.parseOk, true);
    assert.deepEqual(legacyNoField.designIdeas, []);

    const withIdeas = normalizeReviewerOutcome(
      '评审 1',
      ep,
      fenceJson({
        verdict: 'pass',
        patch_risk: 'none',
        issues: [],
        design_ideas: [
          '把三张分散配置收成一张场景表，增删剧情更顺手',
          { title: '互动彩蛋', idea: '在酒馆加一句随好感度变化的动态问候，体验更有活人感' },
          '复用已有计时器状态，省掉新字段',
          '把重复确认合并成一次轻预览，交互更顺手',
          '第 5 条应自动截断不超 4 条',
        ],
        summary: '架构稳固通过，附带几条灵感思路',
      }),
      { focus: 'design' },
    );
    assert.equal(withIdeas.parseOk, true);
    assert.equal(withIdeas.verdict, 'pass');
    assert.equal(withIdeas.blockingCount, 0);
    assert.equal(withIdeas.issues.length, 0);
    assert.deepEqual(withIdeas.designIdeas, [
      '把三张分散配置收成一张场景表，增删剧情更顺手',
      '互动彩蛋：在酒馆加一句随好感度变化的动态问候，体验更有活人感',
      '复用已有计时器状态，省掉新字段',
      '把重复确认合并成一次轻预览，交互更顺手',
    ]);

    // Participant card conclusion stays green with 0 issues/blocking AND carries designIdeas for main-screen popover!
    const cardConc = getParticipantLatestConclusion(
      { history: [{ kind: 'parallel_review', focus: 'design', stepName: '设计双审', iteration: 1, reviewers: [withIdeas] }] },
      'r1',
    );
    assert.equal(cardConc.tagLabel, '✅ 已通过');
    assert.equal(cardConc.tagCls, 'healthy');
    assert.equal(cardConc.issueCount, 0);
    assert.equal(cardConc.blockingCount, 0);
    assert.equal(cardConc.designIdeas.length, 4);
    assert.match(cardConc.designIdeas[0], /把三张分散配置收成一张场景表/);

    // Human gate preview surfaces non-empty designIdeas without affecting anything else
    const gatePreview = getLatestGatePreview({
      currentStepIndex: 1,
      participants: { designer: { id: 'designer', label: '设计 D' } },
      steps: [
        { id: 'step_design_review', name: '设计双审', kind: 'parallel_review', focus: 'design', participants: ['r1'] },
        { id: 'step_gate', name: '人工闸门', kind: 'gate', participants: [] },
      ],
      history: [{ kind: 'parallel_review', focus: 'design', stepName: '设计双审', iteration: 1, reviewers: [withIdeas] }],
    });
    assert.equal(gatePreview.designIdeas.length, 4);
    assert.equal(gatePreview.designIdeas[0].label, '评审 1');

    // Execute finalize prompt includes ideas block with anti-re-review & anti-silent-direction-change rule,
    // AND uses clean design-finalization framing (NEVER contradicting with coding instructions!)
    const finalizePromptDirect = buildExecuteStepPrompt({
      run: { id: 'rh-1', title: 'T', invariants: [] },
      step: normalizeStep({ id: 'step_design_finalize', name: 'D 定稿', kind: 'execute', focus: 'design', participants: ['designer'] }, 2),
      upstreamReviewOutcomes: [withIdeas],
    });
    assert.match(finalizePromptDirect, /# 设计定稿与交接任务/);
    assert.doesNotMatch(finalizePromptDirect, /编码实施与验证任务|亲自动手编码回合/);
    assert.match(finalizePromptDirect, /💡 评审补充的设计思路（非阻塞参考）/);
    assert.match(finalizePromptDirect, /把三张分散配置收成一张场景表/);
    assert.match(finalizePromptDirect, /不会拉出新一轮复审/);
    assert.match(finalizePromptDirect, /各自有没有采纳/);

    // Pure pre-review-check triage bounce does NOT contradict itself by demanding 100% issue_id coverage
    const purePreCheckTriage = buildTriageStepPrompt({
      run: { id: 'rh-1', title: 'T', invariants: [] },
      step: normalizeStep({ id: 'step_a_triage_fix', name: '修复', kind: 'triage', participants: ['implementer'] }, 1),
      reviewOutcomes: [],
      preReviewCheckMarkdown: '## ❌ 送审前本地机检未通过\nSyntaxError',
    });
    assert.match(purePreCheckTriage, /送审前机检报错修复/);
    assert.doesNotMatch(purePreCheckTriage, /必须 100% 覆盖下方全部 `issue_id`/);
    assert.match(purePreCheckTriage, /"dispositions": \[\]/);

    // Format nudge preserves trigger_scenario and Round-1 design_ideas (absent on Round 2)
    const nudgeR1 = buildReviewFormatNudgePrompt({ run: { id: 'rh-1', title: 'T' }, step: designStep, iteration: 1 });
    const nudgeR2 = buildReviewFormatNudgePrompt({ run: { id: 'rh-1', title: 'T' }, step: designStep, iteration: 2 });
    assert.match(nudgeR1, /trigger_scenario/);
    assert.match(nudgeR1, /design_ideas/);
    assert.doesNotMatch(nudgeR2, /design_ideas/);

    // Pre-compact sync uses compact invariants anchor (no bloated code-review anti-patch rules)
    const compactSync = buildPreCompactSyncPrompt({
      run: { id: 'rh-1', title: 'T', invariants: ['单机本地使用'] },
    });
    assert.match(compactSync, /单机本地使用/);
    assert.doesNotMatch(compactSync, /控制单文件体量与模块内聚/);

    const store = new ReviewHubStore(rt);

    // 3. E2E Path A: Round 1 design review passes -> step_design_finalize receives design_ideas -> closing summary includes them
    const runPass = await store.createRun({
      title: '设计评审首轮通过透传思路测试',
      workspacePath: ws,
      autoFlow: true,
      participants: {
        designer: { id: 'designer', label: '设计 D', provider: 'agy', mode: 'new', defaultWritePolicy: 'workspace-write' },
        r1: { id: 'r1', label: '评审 1', provider: 'agy', mode: 'new', defaultWritePolicy: 'read-only' },
      },
      steps: [
        {
          id: 'step_design_review',
          name: '设计评审',
          kind: 'parallel_review',
          focus: 'design',
          participants: ['r1'],
          writePolicy: 'read-only',
          onPass: 'goto:step_design_finalize',
          maxLoops: 3,
        },
        {
          id: 'step_design_triage',
          name: 'D 修订设计',
          kind: 'triage',
          focus: 'design',
          triageMode: 'direct_fix',
          participants: ['designer'],
          writePolicy: 'workspace-write',
          loopTargetStepId: 'step_design_review',
        },
        {
          id: 'step_design_finalize',
          name: 'D 定稿交接',
          kind: 'execute',
          focus: 'design',
          participants: ['designer'],
          writePolicy: 'workspace-write',
          onPass: 'complete',
        },
      ],
    });

    let finalizePromptCaptured = '';
    const runnerPass = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: true, used: 1000, max: 200000, pct: 1 }),
      runTurn: async ({ role, promptText }) => {
        if (role === 'r1') {
          assert.match(promptText, /design_ideas/);
          return {
            sessionId: 's-r1-pass',
            replyText: fenceJson({
              verdict: 'pass',
              patch_risk: 'none',
              issues: [],
              design_ideas: ['可以顺手做一个一键预览卡片，让玩家先看效果再确认'],
              summary: '首轮直接通过',
            }),
          };
        }
        finalizePromptCaptured = promptText;
        return {
          sessionId: 's-d-pass',
          replyText: fenceJson({
            anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: '已吸收轻量化思路定稿' },
            needs_user_decision: false,
            decision_questions: [],
            summary: '定稿完成',
          }),
        };
      },
    });
    const donePass = await runnerPass.executeWorkflow(runPass.id);
    assert.equal(donePass.status, 'completed');
    assert.match(finalizePromptCaptured, /💡 评审补充的设计思路（非阻塞参考）/);
    assert.match(finalizePromptCaptured, /可以顺手做一个一键预览卡片/);

    const closingMd = buildClosingAuditSummaryMarkdown(donePass);
    assert.match(closingMd, /💡 补充设计思路（非阻塞参考）/);
    assert.match(closingMd, /可以顺手做一个一键预览卡片/);

    // 4. E2E Path B: Round 1 partial pass (R1 pass + idea, R2 P1 + idea) -> D triage sees both ideas without expectedIssueIds ->
    //    Round 2 auto-skips R1 with `designIdeas: []` (no duplication) and R2 Round 2 prompt omits `design_ideas`!
    const runLoop = await store.createRun({
      title: '设计评审修订后复审不重复克隆思路测试',
      workspacePath: ws,
      autoFlow: true,
      participants: {
        designer: { id: 'designer', label: '设计 D', provider: 'agy', mode: 'new', defaultWritePolicy: 'workspace-write' },
        r1: { id: 'r1', label: '评审 1', provider: 'agy', mode: 'new', defaultWritePolicy: 'read-only' },
        r2: { id: 'r2', label: '评审 2', provider: 'agy', mode: 'new', defaultWritePolicy: 'read-only' },
      },
      steps: [
        {
          id: 'step_design_review',
          name: '设计双审',
          kind: 'parallel_review',
          focus: 'design',
          participants: ['r1', 'r2'],
          writePolicy: 'read-only',
          onPass: 'goto:step_design_finalize',
          maxLoops: 3,
        },
        {
          id: 'step_design_triage',
          name: 'D 修订设计',
          kind: 'triage',
          focus: 'design',
          triageMode: 'direct_fix',
          participants: ['designer'],
          writePolicy: 'workspace-write',
          loopTargetStepId: 'step_design_review',
        },
        {
          id: 'step_design_finalize',
          name: 'D 定稿交接',
          kind: 'execute',
          focus: 'design',
          participants: ['designer'],
          writePolicy: 'workspace-write',
          onPass: 'complete',
        },
      ],
    });

    let triagePromptCaptured = '';
    let r2Round2PromptCaptured = '';
    let finalizeAfterLoopPrompt = '';
    let r2Calls = 0;

    const runnerLoop = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: true, used: 1000, max: 200000, pct: 1 }),
      runTurn: async ({ role, promptText }) => {
        if (role === 'r1') {
          return {
            sessionId: 's-r1-loop',
            replyText: fenceJson({
              verdict: 'pass',
              patch_risk: 'none',
              issues: [],
              design_ideas: ['首轮 R1 灵感：把奖励预览提前到入口页'],
              summary: 'R1 首轮通过',
            }),
          };
        }
        if (role === 'r2') {
          r2Calls += 1;
          if (r2Calls === 1) {
            return {
              sessionId: 's-r2-loop',
              replyText: fenceJson({
                verdict: 'issues_found',
                patch_risk: 'none',
                issues: [
                  {
                    id: 'R2-1',
                    severity: 'P0',
                    title: '缺少存档回滚边界导致旧数据损坏',
                    trigger_scenario: '中途取消保存时旧数据丢失',
                    file_refs: ['design.md:10'],
                    evidence: '未定义事务边界',
                  },
                ],
                design_ideas: ['首轮 R2 灵感：把两个相似面板合并成折叠区'],
                summary: 'R2 发现 1 项 P0 致命伤',
              }),
            };
          }
          r2Round2PromptCaptured = promptText;
          return {
            sessionId: 's-r2-loop',
            replyText: fenceJson({
              verdict: 'pass',
              patch_risk: 'none',
              issues: [],
              summary: 'R2 第 2 轮确认通过',
            }),
          };
        }
        if (promptText.includes('独立核实与裁决')) {
          triagePromptCaptured = promptText;
          // D only addresses R2-1; design_ideas MUST NOT be required in dispositions!
          return {
            sessionId: 's-d-loop',
            replyText: fenceJson({
              dispositions: [
                { issue_id: 'R2-1', action: 'ACCEPT_FIX', reason: '已补齐回滚边界', entry_point_check: '统一落盘入口' },
              ],
              anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: '已修设计稿' },
              needs_user_decision: false,
              decision_questions: [],
              summary: '已修复 P1 并顺手参考了首轮灵感',
            }),
          };
        }
        finalizeAfterLoopPrompt = promptText;
        return {
          sessionId: 's-d-loop',
          replyText: fenceJson({
            anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: '定稿完毕' },
            needs_user_decision: false,
            decision_questions: [],
            summary: '最终定稿',
          }),
        };
      },
    });

    const doneLoop = await runnerLoop.executeWorkflow(runLoop.id);
    assert.equal(doneLoop.status, 'completed');
    // Triage saw BOTH reviewers' Round 1 design_ideas!
    assert.match(triagePromptCaptured, /💡 评审补充的设计思路（非阻塞参考）/);
    assert.match(triagePromptCaptured, /首轮 R1 灵感：把奖励预览提前到入口页/);
    assert.match(triagePromptCaptured, /首轮 R2 灵感：把两个相似面板合并成折叠区/);
    assert.match(triagePromptCaptured, /不进入必填 `dispositions`/);
    assert.match(triagePromptCaptured, /各自有没有采纳/);
    // Round 2 R2 prompt did NOT ask for design_ideas
    assert.doesNotMatch(r2Round2PromptCaptured, /design_ideas/);
    // Round 2 history carried R1 with empty designIdeas (no duplicate!)
    const revHistories = doneLoop.history.filter((h) => h.kind === 'parallel_review');
    assert.equal(revHistories.length, 2);
    const r1Round2 = revHistories[1].reviewers.find((r) => r.participantId === 'r1');
    assert.equal(r1Round2.carriedPass, true);
    assert.deepEqual(r1Round2.designIdeas, []);
    // Finalize after Round 2 did NOT repeat Round 1 design ideas D already reviewed in triage
    assert.doesNotMatch(finalizeAfterLoopPrompt, /首轮 R1 灵感/);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('breakpoint audit fixes: isolated createRuntimePaths guard, pre-check zero-pollution ordering, anti_patch loop-target routing, P2 maxLoops & handoff context immunity', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-bp-audit-'));
  try {
    // 1. createRuntimePaths supports `baseDir` and fails closed if `isolated: true` lacks a sandbox root
    const rpViaBase = createRuntimePaths({ baseDir: path.join(base, 'via-base'), isolated: true });
    assert.notEqual(path.resolve(rpViaBase.stateDir), path.resolve(HUB_STATE_DIR));
    assert.ok(rpViaBase.stateDir.includes('via-base'));
    assert.throws(() => createRuntimePaths({ isolated: true }), /必须提供 stateDir/);

    // 2. Pre-review check runs BEFORE `step.runCount++` & NEVER burns LLM review `consecutiveRejectCount`
    const rt = makeIsoPaths(base, 'iso');
    const ws = rt.defaultWorkspace;
    await fs.mkdir(ws, { recursive: true });
    const store = new ReviewHubStore(rt);
    const runQuick = await store.createRun({
      title: '机检前置不污染首审轮次与打回上限测试',
      workspacePath: ws,
      presetId: 'quick_single_review', // maxLoops: 2
      preReviewCheckCommand: 'npm run check',
      autoFlow: true,
    });

    let checkCalls = 0;
    let reviewerCalls = 0;
    let firstReviewerPrompt = '';
    const runnerQuick = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: true, used: 1000, max: 200000, pct: 1 }),
      runPreReviewCheck: async () => {
        checkCalls += 1;
        if (checkCalls === 1) {
          return { ok: false, command: 'npm run check', exitCode: 1, durationMs: 80, outputTail: 'SyntaxError' };
        }
        return { ok: true, command: 'npm run check', exitCode: 0, durationMs: 60, outputTail: 'OK' };
      },
      runTurn: async ({ role, promptText }) => {
        if (role === 'reviewer1') {
          reviewerCalls += 1;
          if (reviewerCalls === 1) {
            firstReviewerPrompt = promptText;
            return {
              sessionId: 's-r1-q',
              replyText: fenceJson({
                verdict: 'issues_found',
                patch_risk: 'none',
                issues: [
                  {
                    id: 'R1-1',
                    severity: 'P1',
                    title: '真实缺陷',
                    trigger_scenario: '保存时报错',
                    file_refs: ['a.js:1'],
                    evidence: '缺校验',
                  },
                ],
                summary: '首轮真实审出 1 项 P1',
              }),
            };
          }
          return {
            sessionId: 's-r1-q',
            replyText: fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: '第 2 轮通过' }),
          };
        }
        if (promptText.includes('结案同步')) {
          return { sessionId: 's-imp-q', replyText: '已完成结案。' };
        }
        const disps = promptText.includes('R1-1')
          ? [{ issue_id: 'R1-1', action: 'ACCEPT_FIX', reason: '已修复', entry_point_check: '唯一入口' }]
          : [];
        return {
          sessionId: 's-imp-q',
          replyText: fenceJson({
            dispositions: disps,
            anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: 'ok' },
            needs_user_decision: false,
            decision_questions: [],
            summary: disps.length ? '已修 P1' : '已修机检',
          }),
        };
      },
    });
    const doneQuick = await runnerQuick.executeWorkflow(runQuick.id);
    // MUST complete smoothly (1 precheck bounce + 1 real P1 review + 1 real pass) WITHOUT falsely pausing at review_max_loops(2/2)!
    assert.equal(doneQuick.status, 'completed');
    assert.equal(reviewerCalls, 2);
    // First real reviewer turn MUST see 第 1 轮 (NOT 第 2 轮复审收敛纪律)!
    assert.match(firstReviewerPrompt, /第 1 轮/);
    assert.doesNotMatch(firstReviewerPrompt, /第 2 轮复审收敛纪律/);

    // 3. `anti_patch_self_check_failed` secondary action routes to `loopTargetStepId` (NOT skipping review to handoff!)
    const quickRunForSpec = await store.createRun({
      title: '自检告警按钮路由测试',
      workspacePath: ws,
      presetId: 'quick_single_review',
    });
    const triageEval = evaluateTriageStep({
      step: quickRunForSpec.steps[1], // step_a_triage_fix (loopTargetStepId: step_code_review, next: step_closing_handoff)
      nextStep: quickRunForSpec.steps[2],
      allSteps: quickRunForSpec.steps,
      preParsed: {
        parseOk: true,
        parsed: {
          dispositions: [],
          anti_patch_self_check: { single_entry_preserved: false, duplicate_branches_cleaned: false, notes: '暂未统一' },
          summary: '自检未过',
        },
      },
      expectedIssueIds: [],
    });
    assert.equal(triageEval.pauseKind, 'anti_patch_self_check_failed');
    assert.equal(triageEval.continueTargetStepId, 'step_code_review');
    const antiPatchSpec = buildPauseActionSpec(quickRunForSpec, {
      pauseKind: 'anti_patch_self_check_failed',
      curStepIdx: 1,
      continueTargetStepId: triageEval.continueTargetStepId,
    });
    assert.equal(antiPatchSpec.secondaryActions[0].targetStepId, 'step_code_review');

    // 4. P2-only `issues_found` hits `review_max_loops` (never escapes) + `review_max_loops` & `custom_loop_max_reached` expose pass-through button
    const p2MaxEval = evaluateParallelReviewStep({
      step: quickRunForSpec.steps[0], // maxLoops: 2
      iteration: 2,
      priorRejectCount: 1,
      reviewers: [
        {
          participantId: 'reviewer1',
          label: '评审 1',
          parseOk: true,
          verdict: 'issues_found',
          patchRisk: 'none',
          needsUserDecision: false,
          blockingCount: 0,
          issues: [{ id: 'R1-1', severity: 'P2', title: '仅备忘' }],
        },
      ],
      hasNextStep: true,
    });
    assert.equal(p2MaxEval.pauseKind, 'review_max_loops');
    const maxLoopSpec = buildPauseActionSpec(quickRunForSpec, {
      pauseKind: 'review_max_loops',
      curStepIdx: 0,
    });
    assert.equal(maxLoopSpec.primaryAction.targetStepId, 'step_a_triage_fix');
    assert.ok(
      maxLoopSpec.secondaryActions.some((a) => a.targetStepId === 'step_closing_handoff' && a.label.includes('直接进入')),
    );
    const customLoopSpec = buildPauseActionSpec(quickRunForSpec, {
      pauseKind: 'custom_loop_max_reached',
      curStepIdx: 0,
    });
    assert.equal(customLoopSpec.secondaryActions.length, 1);
    assert.equal(customLoopSpec.secondaryActions[0].targetStepId, 'step_closing_handoff');

    // 5. `shouldPauseOnContextHigh` skips lightweight terminal `handoff` step so high-context D finishes cleanly without interrupting!
    const runHandoff = await store.createRun({
      title: '结案阶段高水位不误停测试',
      workspacePath: ws,
      presetId: 'design_led_full',
      autoFlow: true,
      pauseOnContextHigh: true,
      contextWarnPct: 70,
    });
    await store.mutateRun(runHandoff.id, (cur) => {
      cur.participants.designer.sessionId = 'conv-d-high-ctx';
      cur.currentStepIndex = cur.steps.findIndex((s) => s.kind === 'handoff');
    });
    const refreshedHandoff = await store.getRun(runHandoff.id);
    assert.equal(shouldPauseOnContextHigh(refreshedHandoff, 'designer', null, { stepKind: 'triage' }), true);
    assert.equal(shouldPauseOnContextHigh(refreshedHandoff, 'designer', null, { stepKind: 'handoff' }), false);

    const runnerHandoff = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: true, used: 156000, max: 200000, pct: 78 }),
      runTurn: async () => ({ sessionId: 'conv-d-high-ctx', replyText: '全部搞定，大白话结案汇报完毕。' }),
    });
    const doneHandoff = await runnerHandoff.executeWorkflow(runHandoff.id);
    assert.equal(doneHandoff.status, 'completed');

    // 6. `impl_quick_review` preset (unwritten regular feature -> impl + 1 AgY review, maxLoops: 2)
    //    AND `enforceMinReviewMaxLoops` exempts explicit 1-reviewer custom flows while keeping 2-reviewer floor at 5!
    const implQuick = buildPresetWorkflow('impl_quick_review', { currentAgyId: 'self-agy-iq' });
    assert.equal(implQuick.presetId, 'impl_quick_review');
    assert.deepEqual(
      implQuick.steps.map((s) => s.id),
      ['step_implement', 'step_code_review', 'step_a_triage_fix', 'step_closing_handoff'],
    );
    assert.equal(implQuick.steps[1].participants.length, 1);
    assert.equal(implQuick.steps[1].maxLoops, 2);
    assert.deepEqual(validateWorkflowRun({ participants: implQuick.participants, steps: implQuick.steps }), []);

    const singleCustom = enforceMinReviewMaxLoops([
      { id: 'impl', name: '实施', kind: 'execute', participants: ['implementer'], maxLoops: 1 },
      { id: 'rev', name: '单审', kind: 'parallel_review', participants: ['r1'], maxLoops: 2 },
      { id: 'fix', name: '修复', kind: 'triage', participants: ['implementer'], loopTargetStepId: 'rev', maxLoops: 2 },
    ]);
    assert.equal(singleCustom.upgraded.length, 0);
    assert.equal(singleCustom.steps[1].maxLoops, 2);
    assert.equal(singleCustom.steps[2].maxLoops, 2);

    const dualCustom = enforceMinReviewMaxLoops([
      { id: 'rev', name: '双审', kind: 'parallel_review', participants: ['r1', 'r2'], maxLoops: 2 },
      { id: 'fix', name: '修复', kind: 'triage', participants: ['owner'], loopTargetStepId: 'rev', maxLoops: 2 },
    ]);
    assert.equal(dualCustom.steps[0].maxLoops, 5);
    assert.equal(dualCustom.upgraded.length, 1);

    // 7. Route B (`focus === 'design'`): P0-only blocking (maxLoops=2, max 1 re-check), P1/P2/needs_user_decision
    //    & richer 0~4 design_ideas pass straight to step_design_finalize without blocking or prompt contradiction!
    const designFull = buildPresetWorkflow('design_led_full', { currentAgyId: 'self-agy-df' });
    assert.equal(designFull.steps.find((s) => s.id === 'step_design_review').maxLoops, 2);
    assert.equal(designFull.steps.find((s) => s.id === 'step_design_triage').maxLoops, 2);
    assert.equal(designFull.steps.find((s) => s.id === 'step_code_review').maxLoops, 5);

    const designCustomLoops = enforceMinReviewMaxLoops([
      { id: 'dr', name: '设计双审', kind: 'parallel_review', focus: 'design', participants: ['r1', 'r2'], maxLoops: 2 },
      { id: 'dt', name: '设计修订', kind: 'triage', focus: 'design', participants: ['designer'], loopTargetStepId: 'dr', maxLoops: 2 },
      { id: 'cr', name: '代码双审', kind: 'parallel_review', focus: 'code', participants: ['r1', 'r2'], maxLoops: 2 },
    ]);
    assert.equal(designCustomLoops.steps[0].maxLoops, 2);
    assert.equal(designCustomLoops.steps[1].maxLoops, 2);
    assert.equal(designCustomLoops.steps[2].maxLoops, 5);
    assert.equal(normalizeStep({ id: 'dr2', name: '设计审', kind: 'parallel_review', focus: 'design', participants: ['r1', 'r2'] }).maxLoops, 2);

    // Design prompt has ZERO P0/P1-blocking contradiction and includes the 3 concrete brainstorming angles + 0~4 cap
    const designStepNorm = normalizeStep({ id: 'step_design_review', name: '设计双审', kind: 'parallel_review', focus: 'design', participants: ['r1', 'r2'] }, 0);
    const designReviewPromptR1 = buildParallelReviewPrompt({
      run: { id: 'rh-rb', title: '路线 B 提示词核对', invariants: [] },
      step: designStepNorm,
      iteration: 1,
    });
    assert.doesNotMatch(designReviewPromptR1, /P0\/P1 阻塞/);
    assert.match(designReviewPromptR1, /排 P0 大雷 \+ 当合伙人献策/);
    assert.match(designReviewPromptR1, /0～4 条/);
    assert.match(designReviewPromptR1, /做减法/);
    assert.match(designReviewPromptR1, /体验 \/ 玩法升维/);
    assert.match(designReviewPromptR1, /更巧的架构替代/);

    // Design triage prompt stays design-only (never tells D to edit business code or run pytest!)
    const designTriagePrompt = buildTriageStepPrompt({
      run: { id: 'rh-rb', title: '路线 B 设计修订', invariants: [] },
      step: normalizeStep({ id: 'step_design_triage', name: 'D 修订设计', kind: 'triage', focus: 'design', participants: ['designer'] }, 1),
      reviewOutcomes: [
        {
          label: 'R2',
          provider: 'codex',
          modelDisplay: 'gpt',
          verdict: 'issues_found',
          patchRisk: 'none',
          issues: [{ id: 'R2-1', severity: 'P0', title: '共享状态冲突', evidence: 'ev', suggestion: 'sug' }],
        },
      ],
    });
    assert.match(designTriagePrompt, /设计 P0 硬伤核实与修订模式/);
    assert.doesNotMatch(designTriagePrompt, /若改了代码须写明验证结果/);

    // Receipt validation: design accepts `verdict: "pass"` with P1 reminder, rejects `verdict: "pass"` with P0;
    // code STILL rejects `verdict: "pass"` with P1!
    const epRev = normalizeParticipant('r1', { label: '评审 1', provider: 'agy', defaultWritePolicy: 'read-only' });
    const designPassWithP1 = normalizeReviewerOutcome(
      '评审 1',
      epRev,
      fenceJson({
        verdict: 'pass',
        patch_risk: 'none',
        issues: [{ id: 'R1-1', severity: 'P1', title: '建议补写异常提示文案', trigger_scenario: '导入空文件时', evidence: '设计稿未写空状态', suggestion: '补一句空状态提示' }],
        summary: '架构稳固无 P0，附 1 条 P1 提醒',
      }),
      { tagPrefix: 'R1', focus: 'design' },
    );
    assert.equal(designPassWithP1.parseOk, true);
    assert.equal(designPassWithP1.blockingCount, 0);

    const codePassWithP1 = normalizeReviewerOutcome(
      '评审 1',
      epRev,
      fenceJson({
        verdict: 'pass',
        patch_risk: 'none',
        issues: [{ id: 'R1-1', severity: 'P1', title: '漏判空指针' }],
        summary: '误把 P1 判成 pass',
      }),
      { tagPrefix: 'R1', focus: 'code' },
    );
    assert.equal(codePassWithP1.parseOk, false);

    const designPassWithP0 = normalizeReviewerOutcome(
      '评审 1',
      epRev,
      fenceJson({
        verdict: 'pass',
        patch_risk: 'none',
        issues: [{ id: 'R1-1', severity: 'P0', title: '破坏旧存档结构' }],
        summary: '误把 P0 判成 pass',
      }),
      { tagPrefix: 'R1', focus: 'design' },
    );
    assert.equal(designPassWithP0.parseOk, false);

    // UI participant card projects design P1-only round as healthy non-blocking reminder (NEVER scary "阻塞")!
    const designCardConc = getParticipantLatestConclusion(
      { history: [{ kind: 'parallel_review', focus: 'design', stepName: '设计双审', iteration: 1, reviewers: [designPassWithP1] }] },
      'r1',
    );
    assert.equal(designCardConc.tagCls, 'healthy');
    assert.equal(designCardConc.tagLabel, '✅ 通过 · 1 项提醒');
    assert.equal(designCardConc.blockingCount, 0);
    assert.equal(designCardConc.advisoryP1Count, 1);

    // E2E Route B: design review with P1 (even `verdict: 'issues_found'`) + `needs_user_decision` + `design_ideas`
    // skips `step_design_triage`, NEVER re-reviews, and hands full P1 + decision questions + ideas straight to `step_design_finalize`!
    let routeBFinalizePrompt = '';
    let routeBTriageCalled = false;
    let routeBReviewCalls = 0;
    const runRouteB = await store.createRun({
      title: '路线 B 设计 P1 不阻塞直通定稿测试',
      workspacePath: ws,
      autoFlow: true,
      participants: {
        designer: { id: 'designer', label: '设计 D', provider: 'agy', defaultWritePolicy: 'workspace-write' },
        r1: { id: 'r1', label: '评审 1', provider: 'agy', defaultWritePolicy: 'read-only' },
        r2: { id: 'r2', label: '评审 2', provider: 'codex', defaultWritePolicy: 'read-only' },
      },
      steps: [
        { id: 'step_design_review', name: '设计双审', kind: 'parallel_review', focus: 'design', participants: ['r1', 'r2'], onPass: 'goto:step_design_finalize', maxLoops: 2 },
        { id: 'step_design_triage', name: 'D 修订', kind: 'triage', focus: 'design', participants: ['designer'], loopTargetStepId: 'step_design_review', maxLoops: 2 },
        { id: 'step_design_finalize', name: 'D 定稿', kind: 'execute', focus: 'design', participants: ['designer'] },
      ],
    });
    const runnerRouteB = new ReviewHubRunner({
      store,
      runTurn: async ({ role, promptText, resultFilePath }) => {
        if (role === 'r1') {
          routeBReviewCalls += 1;
          return {
            sessionId: 's-rb-r1',
            replyText: fenceJson({
              verdict: 'issues_found', // Even legacy habit `issues_found` with only P1 MUST NOT block design!
              patch_risk: 'none',
              issues: [
                {
                  id: 'R1-1',
                  severity: 'P1',
                  title: '空列表提示边界待补充',
                  trigger_scenario: '新用户首次打开列表为空时',
                  file_refs: ['design.md:22'],
                  evidence: '未说明空状态文案',
                  suggestion: '增加一行友好引导提示',
                },
              ],
              design_ideas: ['做减法：复用现有卡片组件省掉新页面'],
              summary: '无 P0 致命伤，附 1 条 P1 提醒和 1 条减法思路',
            }),
          };
        }
        if (role === 'r2') {
          routeBReviewCalls += 1;
          return {
            sessionId: 's-rb-r2',
            channel: 'exec',
            replyText: fenceJson({
              verdict: 'needs_user_decision',
              patch_risk: 'none',
              needs_user_decision: true,
              decision_questions: ['详情页偏好抽屉滑出还是独立弹窗？'],
              issues: [],
              summary: '架构无 P0 阻塞，有 1 项交互偏好需请用户拍板',
            }),
          };
        }
        if (promptText.includes('独立核实与裁决')) {
          routeBTriageCalled = true;
          throw new Error('step_design_triage must be skipped when design has zero P0/confirmed_patch');
        }
        routeBFinalizePrompt = promptText;
        const receipt = {
          anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: '已吸收 P1 并整理用户拍板选项' },
          needs_user_decision: true,
          decision_questions: ['详情页偏好抽屉滑出还是独立弹窗？'],
          summary: '已吸收空状态提醒，请确认详情页交互形态后再派发实施',
        };
        if (resultFilePath) await fs.writeFile(resultFilePath, JSON.stringify(receipt), 'utf8');
        return { sessionId: 's-rb-d', replyText: '我吸收了空状态提醒，先请您拍板详情页形态。' };
      },
    });
    const pausedRouteB = await runnerRouteB.executeWorkflow(runRouteB.id, { forceSkipContextCheck: true });
    assert.equal(routeBTriageCalled, false);
    assert.equal(routeBReviewCalls, 2, 'Design review must run ONLY 1 round (2 reviewers, 0 re-review)');
    assert.equal(pausedRouteB.status, 'paused_for_user');
    assert.equal(pausedRouteB.steps.find((s) => s.id === 'step_design_triage').status, 'skipped');
    assert.equal(pausedRouteB.steps[pausedRouteB.currentStepIndex].id, 'step_design_finalize');
    assert.match(routeBFinalizePrompt, /P1 非阻塞提醒/);
    assert.match(routeBFinalizePrompt, /空列表提示边界待补充/);
    assert.match(routeBFinalizePrompt, /新用户首次打开列表为空时/);
    assert.match(routeBFinalizePrompt, /未说明空状态文案/);
    assert.match(routeBFinalizePrompt, /评委提请用户拍板的业务 \/ 产品分歧/);
    assert.match(routeBFinalizePrompt, /详情页偏好抽屉滑出还是独立弹窗/);
    assert.match(routeBFinalizePrompt, /做减法：复用现有卡片组件省掉新页面/);

    // 8. Context slimming: (1) `step_a_apply_fixes` deduplicates `fix_directives` vs `dispositions`,
    //    and (2) session-aware invariants anchor sends FULL anchor to new/rotated/ephemeral/focus-switched/post-compact
    //    sessions while sending COMPACT anchor on consecutive same-session same-focus turns!
    const execWithDirectives = buildExecuteStepPrompt({
      run: { id: 'rh-slim', title: '瘦身测试', invariants: ['单机桌面工具', '唯一入口'] },
      step: normalizeStep({ id: 'step_a_apply_fixes', name: 'A 返修', kind: 'execute', focus: 'code', participants: ['implementer'] }, 0),
      upstreamTriage: {
        summary: '已裁决 2 项',
        fix_directives: ['1. 在 core/store.mjs 统一修复写入顺序并补单测'],
        dispositions: [
          {
            issue_id: 'R1-1',
            action: 'ACCEPT_FIX',
            reason: '超长重复核实理由_SHOULD_NOT_REPEAT_WHEN_DIRECTIVES_PRESENT',
            entry_point_check: 'core/store.mjs:writeAtomic',
          },
          {
            issue_id: 'R2-1',
            action: 'REJECT',
            reason: '极端理论假设无需改动',
            entry_point_check: '无需改动',
          },
        ],
      },
    });
    assert.match(execWithDirectives, /核准落地的修改指令/);
    assert.match(execWithDirectives, /对应核准条目索引/);
    assert.match(execWithDirectives, /core\/store\.mjs:writeAtomic/);
    assert.doesNotMatch(execWithDirectives, /SHOULD_NOT_REPEAT_WHEN_DIRECTIVES_PRESENT/);
    assert.match(execWithDirectives, /已驳回条目/);
    assert.match(execWithDirectives, /极端理论假设无需改动/);
    assert.match(execWithDirectives, /返修轮次优先运行本次改动及相邻受影响模块的定向单测与项目快检/);

    // Fallback when `fix_directives` is empty MUST still include full accepted `reason`!
    const execNoDirectives = buildExecuteStepPrompt({
      run: { id: 'rh-slim', title: '瘦身测试', invariants: ['单机桌面工具'] },
      step: normalizeStep({ id: 'step_a_apply_fixes', name: 'A 返修', kind: 'execute', focus: 'code', participants: ['implementer'] }, 0),
      upstreamTriage: {
        summary: '无独立指令列表',
        dispositions: [
          { issue_id: 'R1-1', action: 'ACCEPT_FIX', reason: '完整理由必须保留', entry_point_check: 'core/store.mjs' },
        ],
      },
    });
    assert.match(execNoDirectives, /核准采纳的条目明细/);
    assert.match(execNoDirectives, /完整理由必须保留/);

    // Pure `shouldUseCompactInvariantsAnchor` decision matrix
    const freshEp = { id: 'a', sessionId: null, lastFullAnchorKey: '' };
    const existingFirstEp = { id: 'd', sessionId: 'conv-d-1', lastFullAnchorKey: '' };
    const reusedCodeEp = { id: 'd', sessionId: 'conv-d-1', lastFullAnchorKey: buildFullAnchorKey('conv-d-1', 'code') };
    assert.equal(shouldUseCompactInvariantsAnchor(freshEp, { focus: 'code' }), false);
    assert.equal(shouldUseCompactInvariantsAnchor(existingFirstEp, { focus: 'code' }), false);
    assert.equal(shouldUseCompactInvariantsAnchor(reusedCodeEp, { focus: 'code' }), true);
    assert.equal(shouldUseCompactInvariantsAnchor(reusedCodeEp, { focus: 'design' }), false, 'focus switch MUST send FULL anchor');
    assert.equal(shouldUseCompactInvariantsAnchor(reusedCodeEp, { focus: 'code', ephemeralSession: true }), false);
    assert.equal(shouldUseCompactInvariantsAnchor(reusedCodeEp, { focus: 'code', priorSessionHandoff: '新会话交接' }), false);

    // E2E verification: Implementer A gets FULL anchor on Turn 1 (`step_implement`, brand-new session),
    // COMPACT anchor on Turn 2 (`step_a_apply_fixes`, reused same session), AND FULL anchor again if rotated mid-run!
    const implPromptsSeen = [];
    let codeRevCallsSlim = 0;
    const runSlim = await store.createRun({
      title: '同会话精简锚点与中途换新全量锚点端到端测试',
      workspacePath: ws,
      autoFlow: true,
      invariants: ['单机工具，不堆重锁', '共享状态唯一入口'],
      participants: {
        implementer: { id: 'implementer', label: '实施 A', provider: 'agy', defaultWritePolicy: 'workspace-write' },
        r1: { id: 'r1', label: '评审 1', provider: 'codex', defaultWritePolicy: 'read-only' },
      },
      steps: [
        { id: 'step_implement', name: 'A 实施', kind: 'execute', focus: 'code', participants: ['implementer'] },
        { id: 'step_code_review', name: '代码审', kind: 'parallel_review', focus: 'code', participants: ['r1'], onPass: 'complete', maxLoops: 3 },
        { id: 'step_a_triage_fix', name: 'A 返修', kind: 'triage', focus: 'code', participants: ['implementer'], loopTargetStepId: 'step_code_review', maxLoops: 3 },
      ],
    });
    const revPromptsSeen = [];
    const runnerSlim = new ReviewHubRunner({
      store,
      runTurn: async ({ role, promptText, resultFilePath }) => {
        if (role === 'implementer') {
          implPromptsSeen.push(promptText);
          const isTriage = promptText.includes('独立核实与裁决');
          const rec = isTriage
            ? {
                dispositions: [{ issue_id: 'R1-1', action: 'ACCEPT_FIX', reason: '已修', entry_point_check: '唯一入口' }],
                anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: '已修' },
                needs_user_decision: false,
                summary: '修复完成',
              }
            : {
                anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: '初版完成' },
                needs_user_decision: false,
                summary: '初版落地',
              };
          if (resultFilePath) await fs.writeFile(resultFilePath, JSON.stringify(rec), 'utf8');
          return { sessionId: 's-impl-same', replyText: '搞定' };
        }
        codeRevCallsSlim += 1;
        revPromptsSeen.push(promptText);
        if (codeRevCallsSlim === 1) {
          return {
            sessionId: 's-codex-same',
            channel: 'exec',
            replyText: fenceJson({
              verdict: 'issues_found',
              patch_risk: 'none',
              issues: [{ id: 'R1-1', severity: 'P1', title: '小问题', trigger_scenario: '常规点击', evidence: 'ev' }],
              summary: '发现 1 项',
            }),
          };
        }
        return {
          sessionId: 's-codex-same',
          channel: 'exec',
          replyText: fenceJson({ verdict: 'pass', patch_risk: 'none', issues: [], summary: '复审通过' }),
        };
      },
    });
    const doneSlim = await runnerSlim.executeWorkflow(runSlim.id, { forceSkipContextCheck: true });
    assert.equal(doneSlim.status, 'completed');
    assert.equal(implPromptsSeen.length, 2);
    assert.match(implPromptsSeen[0], /本工单架构不变量与反补丁铁律/, 'Turn 1 (new session) MUST get FULL anchor');
    assert.match(implPromptsSeen[0], /务实风险标尺与范围克制/);
    assert.match(implPromptsSeen[1], /同会话延续 · 精简热注入/, 'Turn 2 (reused same session) MUST get COMPACT anchor');
    assert.match(implPromptsSeen[1], /共享状态唯一入口/, 'Compact anchor MUST still keep numbered invariants');
    assert.doesNotMatch(implPromptsSeen[1], /控制单文件体量与模块内聚/, 'Compact anchor MUST omit repeated boilerplate');
    assert.equal(revPromptsSeen.length, 2);
    assert.match(revPromptsSeen[0], /本工单架构不变量与反补丁铁律/, 'Codex Round 1 (new thread) MUST get FULL anchor');
    assert.match(revPromptsSeen[1], /同会话延续 · 精简热注入/, 'Codex Round 2 (same thread, same focus) MUST get COMPACT anchor');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});
