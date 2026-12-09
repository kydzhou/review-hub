import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRuntimePaths, getRunArtifactsDir, pickHighestCodexEffort } from '../scripts/paths.mjs';
import {
  analyzeWorkspaceImpact,
  formatImpactMarkdown,
  formatImpactForPrompt,
} from '../scripts/coupling.mjs';
import {
  buildPresetWorkflow,
  listPresetSummaries,
} from '../scripts/presets.mjs';
import {
  buildParallelReviewPrompt,
  buildTriageStepPrompt,
  buildExecuteStepPrompt,
} from '../scripts/prompts.mjs';
import {
  ReviewHubStore,
  ReviewHubRunner,
  validateWorkflowRun,
  validateStructuredReceipt,
  normalizeReviewerOutcome,
  reconcileRepairedReceiptWithOriginal,
  findPriorTriageForReviewStep,
  extractUpstreamTechnicalHandoff,
  formatUpstreamTechnicalHandoffMarkdown,
  buildClosingAuditSummaryMarkdown,
  resolveHighestAgyModelVariant,
  enforceHighestReviewerThinking,
  enforceMinReviewMaxLoops,
  normalizeWorkflowSteps,
  resolvePrimaryOwnerParticipantId,
  classifyParticipantRole,
  resolveDesignerEscalationTarget,
  evaluateBackEdgeLoopLimit,
  evaluateTriageStep,
} from '../scripts/engine.mjs';
import { getLatestGatePreview } from '../ui-src/ui-logic.mjs';

const execFileAsync = promisify(execFile);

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

function fenceJson(obj, prose = '大白话简报：已完成本阶段工作。') {
  return `${prose}\n\`\`\`review-hub-json\n${JSON.stringify(obj, null, 2)}\n\`\`\``;
}

async function git(cwd, args) {
  await execFileAsync('git', args, { cwd, windowsHide: true });
}

test('analyzeWorkspaceImpact and formatters list untracked files and nested untracked dirs while ignoring _local and node_modules', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-untracked-impact-'));
  try {
    await git(base, ['init']);
    await git(base, ['config', 'user.email', 'test@example.com']);
    await git(base, ['config', 'user.name', 'Test User']);

    await fs.writeFile(path.join(base, 'tracked.py'), 'def hello():\n    return 1\n', 'utf8');
    await git(base, ['add', 'tracked.py']);
    await git(base, ['commit', '-m', 'init']);

    // Modify tracked file + add top-level untracked + nested untracked dir + ignored dirs
    await fs.writeFile(path.join(base, 'tracked.py'), 'def hello():\n    return 2\n', 'utf8');
    await fs.writeFile(path.join(base, 'new_module.py'), 'line1\nline2\nline3\n', 'utf8');
    await fs.mkdir(path.join(base, 'tests', 'new_suite'), { recursive: true });
    await fs.writeFile(
      path.join(base, 'tests', 'new_suite', 'test_new.py'),
      'a\nb\nc\nd\ne\n',
      'utf8',
    );
    await fs.mkdir(path.join(base, '_local', 'review-hub'), { recursive: true });
    await fs.writeFile(path.join(base, '_local', 'review-hub', 'ephemeral.md'), 'ignore me\n', 'utf8');
    await fs.mkdir(path.join(base, 'node_modules', 'pkg'), { recursive: true });
    await fs.writeFile(path.join(base, 'node_modules', 'pkg', 'index.js'), 'ignore me\n', 'utf8');

    const impact = await analyzeWorkspaceImpact(base);
    const untrackedPaths = impact.untrackedFiles.map((u) => u.path);
    assert.deepEqual(untrackedPaths, ['new_module.py', 'tests/new_suite/test_new.py']);
    assert.equal(impact.untrackedFiles[0].lines, 3);
    assert.ok(impact.untrackedFiles[0].bytes > 0);
    assert.equal(impact.untrackedFiles[1].lines, 5);
    assert.ok(impact.changedFiles.includes('tracked.py'));
    assert.ok(impact.changedFiles.includes('new_module.py'));
    assert.ok(impact.changedFiles.includes('tests/new_suite/test_new.py'));
    assert.ok(!impact.changedFiles.some((f) => f.startsWith('_local/') || f.startsWith('node_modules/')));

    const md = formatImpactMarkdown(impact);
    assert.match(md, /新增未跟踪文件（Untracked · 共 2 个/);
    assert.match(md, /`new_module\.py`（3 行 ·/);
    assert.match(md, /`tests\/new_suite\/test_new\.py`（5 行 ·/);

    const largeSummary = formatImpactForPrompt(impact, path.join(base, 'coupling-impact.md'), {
      maxInlineFiles: 1,
    });
    assert.match(largeSummary, /新增未跟踪文件.*2 个/);
    assert.match(largeSummary, /`new_module\.py`\(3行\)/);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('dual-audience handoff passes structured technical receipt to downstream review and prevents stale design prior-triage-summary on code review Round 1', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-dual-handoff-'));
  try {
    const rt = makeIsoPaths(base, 'iso');
    await fs.mkdir(rt.defaultWorkspace, { recursive: true });
    const store = new ReviewHubStore(rt);

    const run = await store.createRun({
      title: '双受众交接与防串轮核验',
      goal: '验证技术回执透传且首轮代码评审不写旧设计裁决副本',
      workspacePath: rt.defaultWorkspace,
      presetId: 'design_led_full',
      autoFlow: true,
      invariants: ['单机桌面使用场景', '唯一入口约束'],
      invariantsLocked: true,
    });

    const seenPrompts = [];
    let designReviewCalls = 0;
    let codeReviewCalls = 0;

    const runner = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: true, used: 10000, max: 200000, pct: 5 }),
      runTurn: async (opts) => {
        seenPrompts.push({
          role: opts.role,
          promptFilePath: opts.promptFilePath,
          promptText: opts.promptText,
          resultFilePath: opts.resultFilePath,
        });
        const heading = opts.promptText.split('\n')[0] || '';
        const isDesignReview = heading.includes('设计双评审');
        const isDesignTriage = heading.includes('D 独立核实并修订设计');
        const isDesignFinalize = heading.includes('D 确认过审定稿并交接给 A');
        const isImplement = heading.includes('实施对话 A 落地代码');
        const isCodeReview = heading.includes('代码双评审');
        const isCodeTriage = heading.includes('D 独立评估代码评审');
        const isApplyFixes = heading.includes('A 按 D 裁决指令改码验证');
        const isHandoff = heading.includes('结案汇报');

        if (isDesignReview) {
          designReviewCalls += 1;
          // Round 1 (2 reviewers): R1 raises 1 design issue; Round 2 (calls 3,4): both pass
          if (designReviewCalls <= 2 && opts.role === 'reviewer1') {
            return {
              sessionId: `sess-${opts.role}`,
              channel: opts.endpoint.provider === 'codex' ? 'exec' : undefined,
              replyText: fenceJson({
                verdict: 'issues_found',
                patch_risk: 'none',
                needs_user_decision: false,
                verification_coverage: ['已通读设计方案核心章节'],
                issues: [
                  {
                    id: 'R1-1',
                    severity: 'P1',
                    title: '设计稿缺少回退语义说明',
                    file_refs: ['docs/spec.md:10'],
                    evidence: '第 10 行未说明失败回退',
                    is_patch_smell: false,
                    suggestion: '补充失败回退约定',
                  },
                ],
                summary: '需补回退语义说明',
              }),
            };
          }
          return {
            sessionId: `sess-${opts.role}`,
            channel: opts.endpoint.provider === 'codex' ? 'exec' : undefined,
            replyText: fenceJson({
              verdict: 'pass',
              patch_risk: 'none',
              needs_user_decision: false,
              verification_coverage: ['设计方案全量复核通过'],
              issues: [],
              summary: '设计通过',
            }),
          };
        }

        if (isDesignTriage) {
          const obj = {
            dispositions: [
              {
                issue_id: 'R1-1',
                action: 'ACCEPT_FIX',
                reason: '已补齐回退约定',
                entry_point_check: 'docs/spec.md',
              },
            ],
            anti_patch_self_check: {
              single_entry_preserved: true,
              duplicate_branches_cleaned: true,
              notes: 'DESIGN_TRIAGE_MARKER_ONLY',
            },
            needs_user_decision: false,
            summary: '设计裁决完成并修稿',
          };
          if (opts.resultFilePath) await fs.writeFile(opts.resultFilePath, JSON.stringify(obj), 'utf8');
          return { sessionId: 'sess-designer', replyText: '大白话：已补齐设计说明。' };
        }

        if (isDesignFinalize) {
          const obj = {
            anti_patch_self_check: {
              single_entry_preserved: true,
              duplicate_branches_cleaned: true,
              notes: '定稿交接：server/core.py 单一入口',
            },
            needs_user_decision: false,
            summary: '定稿交接完成',
          };
          if (opts.resultFilePath) await fs.writeFile(opts.resultFilePath, JSON.stringify(obj), 'utf8');
          return { sessionId: 'sess-designer', replyText: '大白话：设计已定稿，交给实施开工。' };
        }

        if (isImplement) {
          const obj = {
            anti_patch_self_check: {
              single_entry_preserved: true,
              duplicate_branches_cleaned: true,
              notes: '落地 server/new_pool.py（单一渲染入口）与 tests/test_new_pool.py，pytest -q 42/42 全绿',
            },
            review_focus_hints: [
              '请重点核查 server/new_pool.py 空池兜底是否与调用侧重复',
              '确认兼容转发层无额外状态缓存',
            ],
            sample_outputs: ['样张1：掌柜抬眼打量了你一下，没多问。'],
            needs_user_decision: false,
            summary: '已按定稿完成实现与验证',
          };
          if (opts.resultFilePath) await fs.writeFile(opts.resultFilePath, JSON.stringify(obj), 'utf8');
          // Pure plain-Chinese chat reply with ZERO technical paths or test commands!
          return {
            sessionId: 'sess-impl',
            channel: opts.endpoint.provider === 'codex' ? 'exec' : undefined,
            replyText: '已经按设计方案把新功能做好并且自测全部通过了，没有发现异常。',
          };
        }

        if (isCodeReview) {
          codeReviewCalls += 1;
          if (codeReviewCalls <= 2 && opts.role === 'reviewer1') {
            return {
              sessionId: `sess-${opts.role}`,
              channel: opts.endpoint.provider === 'codex' ? 'exec' : undefined,
              replyText: fenceJson({
                verdict: 'issues_found',
                patch_risk: 'none',
                needs_user_decision: false,
                verification_coverage: ['通读 server/new_pool.py 与 tests/test_new_pool.py'],
                issues: [
                  {
                    id: 'R1-1',
                    severity: 'P1',
                    title: '空池分支缺少边界单测',
                    file_refs: ['server/new_pool.py:18'],
                    evidence: '空池回退未覆盖',
                    is_patch_smell: false,
                    suggestion: '补充空池回退单测',
                  },
                ],
                summary: '需补空池边界单测',
              }),
            };
          }
          return {
            sessionId: `sess-${opts.role}`,
            channel: opts.endpoint.provider === 'codex' ? 'exec' : undefined,
            replyText: fenceJson({
              verdict: 'pass',
              patch_risk: 'none',
              needs_user_decision: false,
              verification_coverage: ['复核 server/new_pool.py 及新增空池单测全绿'],
              issues: [],
              summary: '代码双审通过',
            }),
          };
        }

        if (isCodeTriage) {
          const obj = {
            dispositions: [
              {
                issue_id: 'R1-1',
                action: 'ACCEPT_FIX',
                reason: '补充空池边界单测低成本高收益',
                entry_point_check: 'tests/test_new_pool.py',
              },
            ],
            fix_directives: ['在 tests/test_new_pool.py 补 1 条空池回退用例并重跑 pytest -q'],
            anti_patch_self_check: {
              single_entry_preserved: true,
              duplicate_branches_cleaned: true,
              notes: 'CODE_TRIAGE_MARKER_R2',
            },
            needs_user_decision: false,
            summary: '已下发补测指令给 A',
          };
          if (opts.resultFilePath) await fs.writeFile(opts.resultFilePath, JSON.stringify(obj), 'utf8');
          return { sessionId: 'sess-designer', replyText: '大白话：让实施补一条边界测试。' };
        }

        if (isApplyFixes) {
          const obj = {
            anti_patch_self_check: {
              single_entry_preserved: true,
              duplicate_branches_cleaned: true,
              notes: '已在 tests/test_new_pool.py 补齐空池用例，pytest -q 43/43 全绿',
            },
            needs_user_decision: false,
            summary: '补测完成并通过',
          };
          if (opts.resultFilePath) await fs.writeFile(opts.resultFilePath, JSON.stringify(obj), 'utf8');
          return { sessionId: 'sess-impl', channel: opts.endpoint.provider === 'codex' ? 'exec' : undefined, replyText: '边界测试已补齐并跑通。' };
        }

        if (isHandoff) {
          return { sessionId: 'sess-designer', replyText: '大白话结案汇报：全部双审通过，可以开始体验。' };
        }

        throw new Error(`Unexpected prompt: ${opts.promptText.slice(0, 120)}`);
      },
    });

    const finalRun = await runner.executeWorkflow(run.id);
    assert.equal(finalRun.status, 'completed');

    // Check Round 1 code review prompt received structured technical handoff from `execute` JSON!
    // Round 1 dispatches both reviewers in parallel (fresh stage reset after design review), while Round 2
    // auto-skips already-passed reviewer2 and dispatches only reviewer1 -> 3 total code review prompts!
    const codeReviewPrompts = seenPrompts.filter((p) => (p.promptText.split('\n')[0] || '').includes('代码双评审'));
    assert.equal(codeReviewPrompts.length, 3);
    assert.deepEqual(
      codeReviewPrompts.slice(0, 2).map((p) => p.role).sort(),
      ['reviewer1', 'reviewer2'],
    );
    assert.equal(codeReviewPrompts[2].role, 'reviewer1');
    const r1Prompt = codeReviewPrompts[0].promptText;
    assert.match(r1Prompt, /落地 server\/new_pool\.py（单一渲染入口）与 tests\/test_new_pool\.py/);
    assert.match(r1Prompt, /review_focus_hints/);
    assert.match(r1Prompt, /空池兜底是否与调用侧重复/);
    assert.match(r1Prompt, /sample_outputs/);
    assert.match(r1Prompt, /掌柜抬眼打量了你一下/);
    // Round 1 code review MUST NOT include stale design-phase triage marker!
    assert.doesNotMatch(r1Prompt, /DESIGN_TRIAGE_MARKER_ONLY/);

    // Verify on-disk artifacts: Round 1 code review directory MUST NOT have prior-triage-summary.json,
    // while Round 2 code review directory MUST have prior-triage-summary.json from code triage!
    const runArtifactsRoot = getRunArtifactsDir(rt.defaultWorkspace, run.id, rt);
    const dirs = (await fs.readdir(runArtifactsRoot)).filter((d) => d.includes('step_code_review')).sort();
    assert.equal(dirs.length, 2);
    const r1PriorPath = path.join(runArtifactsRoot, dirs[0], 'prior-triage-summary.json');
    const r2PriorPath = path.join(runArtifactsRoot, dirs[1], 'prior-triage-summary.json');
    await assert.rejects(() => fs.access(r1PriorPath));
    const r2PriorJson = JSON.parse(await fs.readFile(r2PriorPath, 'utf8'));
    assert.equal(r2PriorJson.anti_patch_self_check.notes, 'CODE_TRIAGE_MARKER_R2');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('sample_gated_batch preset pauses at human sample gate, supports return-to-D revision with feedback, and writes 0-token closing-audit-summary.md on completion', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-sample-gate-'));
  try {
    const rt = makeIsoPaths(base, 'iso');
    await fs.mkdir(rt.defaultWorkspace, { recursive: true });
    const store = new ReviewHubStore(rt);

    // Preset registration & validation check
    const summaries = listPresetSummaries();
    assert.ok(summaries.some((p) => p.id === 'sample_gated_batch'));
    const built = buildPresetWorkflow('sample_gated_batch');
    assert.equal(built.presetId, 'sample_gated_batch');
    assert.ok(built.steps.some((s) => s.id === 'step_sample_gate' && s.kind === 'gate'));

    const run = await store.createRun({
      title: '文案打样定调与批量扩写',
      goal: '先打样过审并经人工拍板定调，再由 A 批量落地并双审收口',
      workspacePath: rt.defaultWorkspace,
      presetId: 'sample_gated_batch',
      autoFlow: true,
      invariants: ['单机游戏本地文案体系', '统一文案池唯一入口'],
      invariantsLocked: true,
    });
    assert.deepEqual(validateWorkflowRun(run), []);

    let designRevRound = 0;
    let triageCalls = 0;
    const receivedTriageNotes = [];

    const runner = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: true, used: 12000, max: 200000, pct: 6 }),
      runTurn: async (opts) => {
        const heading = opts.promptText.split('\n')[0] || '';
        if (heading.includes('方案与样张双评审')) {
          designRevRound += 1;
          // Round 1 (calls 1,2): R1 flags style issue so D produces initial sample_outputs; later rounds pass
          if (designRevRound <= 2 && opts.role === 'reviewer1') {
            return {
              sessionId: `sess-${opts.role}`,
              channel: opts.endpoint.provider === 'codex' ? 'exec' : undefined,
              replyText: fenceJson({
                verdict: 'issues_found',
                patch_risk: 'none',
                needs_user_decision: false,
                verification_coverage: ['通读全部 6 条初版样张', '对照写作规范核查 AI 套话'],
                issues: [
                  {
                    id: 'R1-1',
                    severity: 'P1',
                    title: '多条样张存在系统性书面译制腔',
                    file_refs: ['docs/prose-sample.md:1-40'],
                    evidence: '例句「一股难以言喻的寒意涌上心头」偏 AI 套话',
                    is_patch_smell: false,
                    suggestion: '改用克制的动作白描',
                  },
                ],
                summary: '样张有书面套话，建议收口',
              }),
            };
          }
          return {
            sessionId: `sess-${opts.role}`,
            channel: opts.endpoint.provider === 'codex' ? 'exec' : undefined,
            replyText: fenceJson({
              verdict: 'pass',
              patch_risk: 'none',
              needs_user_decision: false,
              verification_coverage: ['全量通扫 6 条修订样张，无译制腔与术语漂移'],
              issues: [],
              summary: '样张文风与规范一致，放行进入人工定调',
            }),
          };
        }

        if (heading.includes('D 独立核实并修订方案与样张')) {
          triageCalls += 1;
          receivedTriageNotes.push(opts.promptText);
          const isSecondTriage = triageCalls >= 2;
          const obj = {
            dispositions: isSecondTriage
              ? []
              : [
                  {
                    issue_id: 'R1-1',
                    action: 'ACCEPT_FIX',
                    reason: '已去掉书面套话并改写为动作白描',
                    entry_point_check: 'docs/prose-sample.md',
                  },
                ],
            anti_patch_self_check: {
              single_entry_preserved: true,
              duplicate_branches_cleaned: true,
              notes: isSecondTriage ? '按用户闸门意见二次收紧口语节奏' : '完成初版样张改写',
            },
            review_focus_hints: ['核对江湖口语克制度与标点节奏'],
            sample_outputs: isSecondTriage
              ? ['修订样张C：老掌柜没抬头，只把茶碗往桌边推了半寸。']
              : ['样张A：店小二擦了擦手，低声道这茶凉了。', '样张B：门外风紧，灯芯晃了两下。'],
            needs_user_decision: false,
            summary: isSecondTriage ? '已按你的口吻意见重调样张' : '已修订样张，待双审复核后交你确认',
          };
          if (opts.resultFilePath) await fs.writeFile(opts.resultFilePath, JSON.stringify(obj), 'utf8');
          return { sessionId: 'sess-designer', replyText: '大白话：样张已调好，请你过目。' };
        }

        if (heading.includes('实施对话 A 按定调批量落地')) {
          const obj = {
            anti_patch_self_check: {
              single_entry_preserved: true,
              duplicate_branches_cleaned: true,
              notes: '已批量落地 24 条离线文案并通过全表渲染测试 24/24',
            },
            review_focus_hints: ['确认 24 条文案无占位符遗漏'],
            sample_outputs: ['成品抽样1：柜台后的算盘珠子响了一声，又归于沉寂。'],
            needs_user_decision: false,
            summary: '已按定调完成 24 条文案批量落地',
          };
          if (opts.resultFilePath) await fs.writeFile(opts.resultFilePath, JSON.stringify(obj), 'utf8');
          return { sessionId: 'sess-impl', channel: opts.endpoint.provider === 'codex' ? 'exec' : undefined, replyText: '批量文案已全部写完并跑通验证。' };
        }

        if (heading.includes('代码与成品双评审')) {
          return {
            sessionId: `sess-${opts.role}`,
            channel: opts.endpoint.provider === 'codex' ? 'exec' : undefined,
            replyText: fenceJson({
              verdict: 'pass',
              patch_risk: 'none',
              needs_user_decision: false,
              verification_coverage: ['全表通扫 24 条新增文案，0 占位符错漏', '复跑离线渲染单测 24/24 通过'],
              issues: [],
              summary: '代码与 24 条成品文案双审全绿放行',
            }),
          };
        }

        if (heading.includes('回 D 大白话结案汇报')) {
          return { sessionId: 'sess-designer', replyText: '大白话结案：全部 24 条文案已按你定调的口吻落地并通过双审。' };
        }

        throw new Error(`Unexpected prompt: ${opts.promptText.slice(0, 120)}`);
      },
    });

    // 1. Run until human sample gate pauses
    const pausedAtGate = await runner.executeWorkflow(run.id);
    assert.equal(pausedAtGate.status, 'paused_gate');
    assert.equal(pausedAtGate.steps[pausedAtGate.currentStepIndex].id, 'step_sample_gate');

    // 2. Verify pure UI gate preview surfaces initial sample_outputs + prevStep = step_design_triage
    const prev1 = getLatestGatePreview(pausedAtGate);
    assert.deepEqual(prev1.sampleOutputs, [
      '样张A：店小二擦了擦手，低声道这茶凉了。',
      '样张B：门外风紧，灯芯晃了两下。',
    ]);
    assert.equal(prev1.prevStep?.id, 'step_design_triage');

    // 3. Reject at gate with user feedback -> routes back to `step_design_triage` -> re-reviews -> pauses at gate again!
    const pausedAfterRevise = await runner.executeWorkflow(run.id, {
      expectedVersion: pausedAtGate.version,
      targetStepId: prev1.prevStep.id,
      userDecisionNote: '口吻再克制一点，少用形容词',
    });
    assert.equal(pausedAfterRevise.status, 'paused_gate');
    assert.equal(pausedAfterRevise.steps[pausedAfterRevise.currentStepIndex].id, 'step_sample_gate');
    assert.match(receivedTriageNotes[1], /口吻再克制一点，少用形容词/);

    const prev2 = getLatestGatePreview(pausedAfterRevise);
    assert.deepEqual(prev2.sampleOutputs, ['修订样张C：老掌柜没抬头，只把茶碗往桌边推了半寸。']);

    // 4. Approve at gate -> batch implement -> dual review pass -> closing handoff -> completed!
    const completed = await runner.passGate(run.id, {
      expectedVersion: pausedAfterRevise.version,
      gateStepId: 'step_sample_gate',
      userDecisionNote: '定调满意，按这个手感批量展开',
    });
    assert.equal(completed.status, 'completed');

    // 5. Verify 0-token closing-audit-summary.md exists on disk with full audit trace & ZERO raw session UUIDs!
    const summaryPath = path.join(
      getRunArtifactsDir(rt.defaultWorkspace, run.id, rt),
      'closing-audit-summary.md',
    );
    const summaryMd = await fs.readFile(summaryPath, 'utf8');
    assert.match(summaryMd, /# 工单结案审计摘要：文案打样定调与批量扩写/);
    assert.match(summaryMd, /统一文案池唯一入口/);
    assert.match(summaryMd, /口吻再克制一点，少用形容词/);
    assert.match(summaryMd, /定调满意，按这个手感批量展开/);
    assert.match(summaryMd, /全表通扫 24 条新增文案，0 占位符错漏/);
    assert.match(summaryMd, /ACCEPT_FIX/);
    assert.match(summaryMd, /修订样张C：老掌柜没抬头/);
    assert.match(summaryMd, /成品抽样1：柜台后的算盘珠子响了一声/);
    assert.doesNotMatch(summaryMd, /sess-reviewer1|sess-designer|sess-impl/);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('verification_coverage is optional and backward-compatible, prose prompt allows systemic grouping, and repair preserves optional hints/samples', () => {
  const ep = { id: 'reviewer1', provider: 'agy', model: 'gemini-4-neon-xhigh', sessionId: null };

  // With verification_coverage
  const withCov = normalizeReviewerOutcome(
    '评审 1',
    ep,
    fenceJson({
      verdict: 'pass',
      patch_risk: 'none',
      needs_user_decision: false,
      verification_coverage: ['已通读 server/a.py 全文', '只读复跑 pytest -q 12/12 通过'],
      issues: [],
      summary: '通过',
    }),
    { tagPrefix: 'R1' },
  );
  assert.equal(withCov.parseOk, true);
  assert.deepEqual(withCov.verificationCoverage, [
    '已通读 server/a.py 全文',
    '只读复跑 pytest -q 12/12 通过',
  ]);

  // Legacy receipt WITHOUT verification_coverage still passes cleanly
  const legacyParsed = {
    verdict: 'pass',
    patch_risk: 'none',
    needs_user_decision: false,
    issues: [],
    summary: '旧格式回执通过',
  };
  assert.equal(validateStructuredReceipt('parallel_review', legacyParsed).valid, true);
  const withoutCov = normalizeReviewerOutcome('评审 1', ep, fenceJson(legacyParsed), { tagPrefix: 'R1' });
  assert.equal(withoutCov.parseOk, true);
  assert.deepEqual(withoutCov.verificationCoverage, []);

  // Prose review prompt includes systemic style-grouping guidance + verification_coverage
  const runStub = { id: 'r1', title: '文案审校', invariants: ['单机'] };
  const prosePrompt = buildParallelReviewPrompt({
    run: runStub,
    step: { id: 's1', name: '文案双审', kind: 'parallel_review', focus: 'prose', attachCoupling: false },
  });
  assert.match(prosePrompt, /允许系统性文风\/体感问题归类汇总/);
  assert.match(prosePrompt, /verification_coverage/);

  // Execute & triage prompts expose optional review_focus_hints & sample_outputs
  const execPrompt = buildExecuteStepPrompt({
    run: runStub,
    step: { id: 's2', name: '实施', kind: 'execute', writePolicy: 'workspace-write', focus: 'code' },
  });
  assert.match(execPrompt, /review_focus_hints/);
  assert.match(execPrompt, /sample_outputs/);

  const triagePrompt = buildTriageStepPrompt({
    run: runStub,
    step: { id: 's3', name: '裁决', kind: 'triage', writePolicy: 'workspace-write', focus: 'prose' },
    reviewOutcomes: [],
  });
  assert.match(triagePrompt, /review_focus_hints/);
  assert.match(triagePrompt, /sample_outputs/);

  // Receipt repair reconciliation additively preserves review_focus_hints & sample_outputs
  const reconciled = reconcileRepairedReceiptWithOriginal(
    'execute',
    {
      anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: '原备注' },
      review_focus_hints: ['边界A'],
      sample_outputs: ['样张1'],
    },
    {
      anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: '' },
      review_focus_hints: ['边界B'],
      sample_outputs: ['样张1', '样张2'],
      summary: '补录总结',
    },
  );
  assert.equal(reconciled.ok, true);
  assert.deepEqual(reconciled.receipt.review_focus_hints, ['边界A', '边界B']);
  assert.deepEqual(reconciled.receipt.sample_outputs, ['样张1', '样张2']);
  assert.equal(reconciled.receipt.anti_patch_self_check.notes, '原备注');

  // Helper unit checks for findPriorTriageForReviewStep & extractUpstreamTechnicalHandoff & buildClosingAuditSummaryMarkdown
  assert.equal(
    findPriorTriageForReviewStep(
      { history: [{ seq: 1, kind: 'triage', stepId: 'step_design_triage', parsed: { dispositions: [] } }] },
      'step_code_review',
      1,
    ),
    null,
  );
  const handoff = extractUpstreamTechnicalHandoff({
    history: [
      {
        kind: 'execute',
        stepId: 'step_impl',
        stepName: '实施',
        participantLabel: '实施 A',
        iteration: 1,
        replyText: '纯大白话总结',
        parsed: {
          summary: '实现完成',
          anti_patch_self_check: { notes: '改动 src/x.mjs + 10/10 绿' },
          review_focus_hints: ['查空值'],
          sample_outputs: ['样张X'],
        },
      },
      {
        kind: 'designer_escalation',
        stepId: 'step_impl',
        stepName: '实施',
        participantLabel: '设计 D',
        iteration: 1,
        replyText: '已核实放行',
        parsed: { resolution: 'proceed_next', summary: 'D 核实放行' },
      },
    ],
  });
  const handoffMd = formatUpstreamTechnicalHandoffMarkdown(handoff);
  assert.match(handoffMd, /D 核实放行/);
  assert.match(handoffMd, /改动 src\/x\.mjs \+ 10\/10 绿/);
  assert.match(handoffMd, /查空值/);
  assert.match(handoffMd, /样张X/);

  const closingMd = buildClosingAuditSummaryMarkdown({
    id: 'run-demo',
    title: '单测工单',
    status: 'completed',
    steps: [{ id: 's1' }],
    participants: {},
    history: [],
  });
  assert.match(closingMd, /# 工单结案审计摘要：单测工单/);
});

test('enforceHighestReviewerThinking promotes AgY and Codex reviewer slots to highest thinking intensity while leaving primary producer slots untouched', () => {
  assert.equal(pickHighestCodexEffort(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']), 'ultra');
  assert.equal(pickHighestCodexEffort(['low', 'medium', 'high', 'xhigh', 'max']), 'max');
  assert.equal(pickHighestCodexEffort(['low', 'medium']), 'medium');

  const agyModels = [
    { id: 'gemini-4-neon-xhigh' },
    { id: 'gemini-4-neon-high' },
    { id: 'gemini-4-neon-medium' },
    { id: 'gemini-4-carbon-high' },
    { id: 'flash' },
  ];
  const codexModels = [
    { slug: 'gpt-6.2-astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    { slug: 'gpt-6.2-sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    { slug: 'gpt-6-luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  ];

  assert.equal(resolveHighestAgyModelVariant('gemini-4-neon-high', agyModels), 'gemini-4-neon-xhigh');
  assert.equal(resolveHighestAgyModelVariant('gemini-4-neon-medium', agyModels), 'gemini-4-neon-xhigh');
  assert.equal(resolveHighestAgyModelVariant('flash', agyModels), 'gemini-4-neon-xhigh');
  assert.equal(resolveHighestAgyModelVariant('gemini-4-carbon-high', agyModels), 'gemini-4-carbon-high');

  const res = enforceHighestReviewerThinking(
    {
      designer: { id: 'designer', label: '主责', provider: 'agy', model: 'gemini-4-neon-high', defaultWritePolicy: 'workspace-write' },
      reviewer1: { id: 'reviewer1', label: '评审 1', provider: 'agy', model: 'gemini-4-neon-high', defaultWritePolicy: 'read-only' },
      reviewer2: { id: 'reviewer2', label: '评审 2', provider: 'codex', model: 'gpt-6.2-sol', effort: 'low', defaultWritePolicy: 'read-only' },
      auditor3: { id: 'auditor3', label: '自定义评审 3', provider: 'codex', model: 'gpt-6-luna', effort: 'medium', defaultWritePolicy: 'read-only' },
    },
    [
      { id: 's1', kind: 'parallel_review', participants: ['reviewer1', 'reviewer2', 'auditor3'] },
      { id: 's2', kind: 'triage', participants: ['designer'] },
    ],
    { agyModels, codexModels },
  );

  // Producer slot untouched!
  assert.equal(res.participants.designer.model, 'gemini-4-neon-high');
  // All reviewers promoted to highest supported thinking intensity!
  assert.equal(res.participants.reviewer1.model, 'gemini-4-neon-xhigh');
  assert.equal(res.participants.reviewer2.model, 'gpt-6.2-sol');
  assert.equal(res.participants.reviewer2.effort, 'ultra');
  assert.equal(res.participants.auditor3.model, 'gpt-6-luna');
  assert.equal(res.participants.auditor3.effort, 'max');
  assert.equal(res.upgraded.length, 3);
});

test('Custom slot IDs (D/A/R1/R2) classify D as primary_owner, auto-escalate A failures to D, and route gate rejections back to D', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-custom-da-routing-'));
  try {
    const rt = makeIsoPaths(base, 'iso');
    await fs.mkdir(rt.defaultWorkspace, { recursive: true });
    const store = new ReviewHubStore(rt);

    const run = await store.createRun({
      title: '自定义槽位 D/A 闭环与闸门退回验证',
      workspacePath: rt.defaultWorkspace,
      autoFlow: true,
      participants: {
        D: { id: 'D', label: '主责设计与视觉裁决', provider: 'agy', mode: 'existing', sessionId: 'user-d-conv', defaultWritePolicy: 'workspace-write' },
        A: { id: 'A', label: '渲染管线重构实现', provider: 'codex', mode: 'new', sessionId: null, defaultWritePolicy: 'workspace-write' },
        R1: { id: 'R1', label: 'AgY 视觉评审', provider: 'agy', mode: 'new', sessionId: null, defaultWritePolicy: 'read-only' },
        R2: { id: 'R2', label: 'Codex 着色器评审', provider: 'codex', mode: 'new', sessionId: null, defaultWritePolicy: 'read-only' },
      },
      steps: [
        { id: 'impl_and_capture', name: '重构实现与抓图', kind: 'execute', participants: ['A'], writePolicy: 'workspace-write' },
        { id: 'code_visual_review', name: '代码与视觉双评审', kind: 'parallel_review', participants: ['R1', 'R2'], onPass: 'goto:user_visual_gate', maxLoops: 5 },
        { id: 'visual_triage', name: '视觉与代码裁决', kind: 'triage', participants: ['D'], triageMode: 'delegate_to_execute', delegateTargetStepId: 'impl_and_capture' },
        { id: 'user_visual_gate', name: '用户视觉验收闸门', kind: 'gate', participants: [] },
      ],
    });

    // 1. Custom D/A role classification & delegate-target default maxLoops
    assert.equal(resolvePrimaryOwnerParticipantId(run), 'D');
    assert.equal(classifyParticipantRole(run, 'D'), 'primary_owner');
    assert.equal(classifyParticipantRole(run, 'A'), 'separated_implementer');
    assert.equal(classifyParticipantRole(run, 'R1'), 'reviewer');
    assert.equal(resolveDesignerEscalationTarget(run, 'A')?.pid, 'D');
    assert.equal(run.steps[0].maxLoops, 5, 'delegateTargetStepId target must default to maxLoops=5');

    // 2. Human gate after code_review -> d_code_triage -> a_apply_fixes -> gate routes rejection back to D, NOT A!
    const gateAfterImplRun = {
      ...run,
      steps: [
        { id: 'step_code_review', name: '代码双评审', kind: 'parallel_review', participants: ['R1', 'R2'] },
        { id: 'step_d_triage', name: 'D 独立评估并下指令', kind: 'triage', participants: ['D'], triageMode: 'delegate_to_execute', delegateTargetStepId: 'step_a_fix' },
        { id: 'step_a_fix', name: 'A 按指令改码', kind: 'execute', participants: ['A'], loopTargetStepId: 'step_code_review' },
        { id: 'step_gate', name: '人工视觉确认闸门', kind: 'gate', participants: [] },
      ],
      currentStepIndex: 3,
      status: 'paused_gate',
    };
    const gatePrev = getLatestGatePreview(gateAfterImplRun);
    assert.equal(gatePrev.prevStep?.id, 'step_d_triage');
    assert.equal(gatePrev.prevStepRecipient, '主责设计与视觉裁决');

    // 3. When A fails self-check (e.g. Codex empty no-op turn), runner silently auto-escalates to D (never pauses for user!),
    //    and when visual_triage delegates back to earlier impl_and_capture even with legacy maxLoops=1, it does NOT fire a spurious 1/1 pause!
    await store.mutateRun(run.id, (cur) => {
      cur.steps[0].maxLoops = 1; // Simulate legacy run already saved on disk with maxLoops=1
    });
    let aRuns = 0;
    let dEscRuns = 0;
    let reviewRuns = 0;
    const callSeq = [];
    const runner = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: false }),
      runTurn: async ({ endpoint, promptText }) => {
        callSeq.push(endpoint.id);
        if (endpoint.id === 'A') {
          aRuns += 1;
          if (aRuns === 1) {
            return {
              sessionId: 'codex-a-custom',
              channel: 'exec',
              replyText: fenceJson({
                invariants: [],
                anti_patch_self_check: { single_entry_preserved: false, duplicate_branches_cleaned: false, notes: '尚未实施源码重构' },
                needs_user_decision: false,
                decision_questions: [],
                summary: '尚未实施',
              }),
            };
          }
          return {
            sessionId: 'codex-a-custom',
            channel: 'exec',
            replyText: fenceJson({
              invariants: [],
              anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: `第 ${aRuns} 次落地完成` },
              needs_user_decision: false,
              decision_questions: [],
              summary: '已完成重构与抓图',
            }),
          };
        }
        if (endpoint.id === 'D' && promptText.includes('设计统筹核实与处置')) {
          dEscRuns += 1;
          return {
            sessionId: 'user-d-conv',
            replyText: fenceJson({
              resolution: 'return_to_implementer',
              fix_directives: ['立即按设计稿落地源码修改并跑测试'],
              decision_questions: [],
              invariants: [],
              summary: '上一轮未实际改码，已打回实施方立即开工',
            }),
          };
        }
        if (endpoint.id === 'R1' || endpoint.id === 'R2') {
          reviewRuns += 1;
          // Round 1 (calls 1..2): R2 raises 1 issue so visual_triage delegates back to impl_and_capture; Round 2 (calls 3..4): both pass!
          if (reviewRuns <= 2 && endpoint.id === 'R2') {
            return {
              sessionId: `sess-${endpoint.id}`,
              channel: 'exec',
              replyText: fenceJson({
                verdict: 'issues_found',
                patch_risk: 'none',
                needs_user_decision: false,
                issues: [{ id: 'R2-1', severity: 'P1', title: '阴影偏暗', file_refs: ['a.js:1'], evidence: '偏暗', is_patch_smell: false, suggestion: '提亮' }],
                summary: '需修 1 项',
              }),
            };
          }
          return {
            sessionId: `sess-${endpoint.id}`,
            channel: endpoint.provider === 'codex' ? 'exec' : undefined,
            replyText: fenceJson({
              verdict: 'pass',
              patch_risk: 'none',
              needs_user_decision: false,
              issues: [],
              summary: '通过',
            }),
          };
        }
        if (endpoint.id === 'D') {
          return {
            sessionId: 'user-d-conv',
            replyText: fenceJson({
              invariants: [],
              dispositions: [{ issue_id: 'R2-1', action: 'ACCEPT_FIX', reason: '成立', entry_point_check: 'a.js' }],
              fix_directives: ['提亮阴影参数'],
              anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: 'ok' },
              needs_user_decision: false,
              decision_questions: [],
              summary: '已下发返修指令给实施方',
            }),
          };
        }
        throw new Error(`Unexpected slot: ${endpoint.id}`);
      },
    });

    const settled = await runner.executeWorkflow(run.id);
    assert.equal(settled.status, 'paused_gate', 'should reach visual gate smoothly without spurious anti-patch or 1/1 back-edge pauses');
    assert.equal(dEscRuns, 1);
    assert.equal(aRuns, 3);
    assert.deepEqual(callSeq.slice(0, 3), ['A', 'D', 'A']);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('enforceMinReviewMaxLoops raises AI-proposed review/loop-target ceilings below 5, and delegate triage honors fix_directives with empty dispositions', () => {
  const { steps, upgraded } = enforceMinReviewMaxLoops([
    { id: 'design_spec', name: '写设计稿', kind: 'execute', maxLoops: 1 },
    { id: 'design_review', name: '设计双评审', kind: 'parallel_review', maxLoops: 3 },
    { id: 'impl', name: '实现', kind: 'execute', maxLoops: 1 },
    { id: 'code_review', name: '代码双评审', kind: 'parallel_review', maxLoops: 2 },
    { id: 'triage', name: '裁决', kind: 'triage', triageMode: 'delegate_to_execute', delegateTargetStepId: 'impl', maxLoops: 5 },
  ]);
  assert.equal(steps[0].maxLoops, 1, 'non-loop execute stays 1');
  assert.equal(steps[1].maxLoops, 5);
  assert.equal(steps[2].maxLoops, 5, 'back-edge delegate target raised to 5');
  assert.equal(steps[3].maxLoops, 5);
  assert.equal(upgraded.length, 3);

  // Back-edge limit skips double-pausing when triage delegates back to execute inside a parallel_review cycle,
  // while still enforcing caps on pure non-review custom loops.
  const reviewCycleSteps = normalizeWorkflowSteps([
    { id: 'impl', name: '实现', kind: 'execute', maxLoops: 1 },
    { id: 'rev', name: '双评审', kind: 'parallel_review', maxLoops: 5 },
    { id: 'tri', name: '裁决', kind: 'triage', triageMode: 'delegate_to_execute', delegateTargetStepId: 'impl' },
  ]);
  assert.equal(
    evaluateBackEdgeLoopLimit(
      { ...reviewCycleSteps[0], maxLoops: 1, autoLoopCount: 2 },
      { sourceStep: reviewCycleSteps[2], allSteps: reviewCycleSteps },
    ).exceeded,
    false,
  );
  const pureCustomSteps = [
    { id: 's1', name: '草拟', kind: 'execute', maxLoops: 2, autoLoopCount: 2 },
    { id: 's2', name: '润色', kind: 'execute', maxLoops: 2, loopTargetStepId: 's1' },
  ];
  assert.equal(
    evaluateBackEdgeLoopLimit(pureCustomSteps[0], { sourceStep: pureCustomSteps[1], allSteps: pureCustomSteps }).exceeded,
    true,
  );

  // Gate-rejected delegate triage with empty `dispositions` + non-empty `fix_directives` still routes via `goto` to delegateTargetStepId!
  const tr = evaluateTriageStep({
    step: reviewCycleSteps[2],
    nextStep: { id: 'gate', name: '闸门', kind: 'gate' },
    allSteps: reviewCycleSteps,
    rawReply: fenceJson({
      invariants: [],
      dispositions: [],
      fix_directives: ['按用户闸门意见重调侧光'],
      anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: 'ok' },
      needs_user_decision: false,
      decision_questions: [],
      summary: '已整理返修指令交实施方',
    }),
  });
  assert.equal(tr.action, 'goto');
  assert.equal(tr.targetStepId, 'impl');
});
