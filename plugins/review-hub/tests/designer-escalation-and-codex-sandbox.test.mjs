import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRuntimePaths } from '../scripts/paths.mjs';
import {
  MAX_DESIGNER_ESCALATION_LOOPS,
  ReviewHubStore,
  ReviewHubRunner,
  normalizeParticipant,
  normalizeStep,
  applyRunPatch,
  buildPauseActionSpec,
  reconcileRepairedReceiptWithOriginal,
} from '../scripts/engine.mjs';
import { scanCleanupCandidates } from '../scripts/cleanup.mjs';
import {
  readUserGlobalCodexSandboxMode,
  resolveCodexTurnOptions,
} from '../scripts/providers.mjs';
import {
  isLegacyStopUnverifiedRun,
  getActiveStepParticipantIds,
  getParticipantCardStatus,
  getParticipantActivityView,
  getParticipantLatestConclusion,
  reconcilePresetModelsWithPickers,
} from '../ui-src/ui-logic.mjs';
import {
  buildParallelReviewPrompt,
  buildExecuteStepPrompt,
  buildDesignerEscalationPrompt,
} from '../scripts/prompts.mjs';
import { reconcilePausedRunActionSpec } from '../scripts/engine/routing/run-transitions.mjs';
import { listRecentWorkspaceDocs } from '../scripts/coupling.mjs';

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

// =============================================================================
// 1. Codex Writable Sandbox Root Fix (Global config.toml vs Read-Only Fail-Closed)
// =============================================================================

test('readUserGlobalCodexSandboxMode parses only top-level sandbox_mode and ignores sections/repo-local config', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-codex-sandbox-'));
  try {
    const rtEmpty = makeIsoPaths(base, 'empty');
    assert.equal(await readUserGlobalCodexSandboxMode(rtEmpty.codexHomeDir), '');

    const rtGlobal = makeIsoPaths(base, 'global-dfa');
    await fs.mkdir(rtGlobal.codexHomeDir, { recursive: true });
    await fs.mkdir(rtGlobal.defaultWorkspace, { recursive: true });
    await fs.writeFile(
      path.join(rtGlobal.codexHomeDir, 'config.toml'),
      [
        '# top comment',
        'model = "gpt-6.2-astra"',
        'sandbox_mode = "danger-full-access" # user choice',
        '',
        '[profiles.safe]',
        'sandbox_mode = "read-only"',
      ].join('\n'),
      'utf8',
    );
    assert.equal(await readUserGlobalCodexSandboxMode(rtGlobal.codexHomeDir), 'danger-full-access');

    // Section-only sandbox_mode MUST be ignored (top-level only)
    const rtSectionOnly = makeIsoPaths(base, 'section-only');
    await fs.mkdir(rtSectionOnly.codexHomeDir, { recursive: true });
    await fs.writeFile(
      path.join(rtSectionOnly.codexHomeDir, 'config.toml'),
      ['[profiles.dev]', 'sandbox_mode = "danger-full-access"'].join('\n'),
      'utf8',
    );
    assert.equal(await readUserGlobalCodexSandboxMode(rtSectionOnly.codexHomeDir), '');

    // Repo-local .codex/config.toml MUST NEVER escalate sandboxMode!
    const rtRepoOnly = makeIsoPaths(base, 'repo-local-only');
    await fs.mkdir(path.join(rtRepoOnly.defaultWorkspace, '.codex'), { recursive: true });
    await fs.writeFile(
      path.join(rtRepoOnly.defaultWorkspace, '.codex', 'config.toml'),
      'sandbox_mode = "danger-full-access"\n',
      'utf8',
    );
    const repoOpts = await resolveCodexTurnOptions(
      { model: 'gpt-6.2-astra', effort: 'ultra' },
      'workspace-write',
      {
        workspacePath: rtRepoOnly.defaultWorkspace,
        runtimePaths: rtRepoOnly,
      },
    );
    assert.equal(repoOpts.sandboxMode, 'workspace-write');
    assert.equal(repoOpts.sandboxPolicy.type, 'workspaceWrite');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('resolveCodexTurnOptions honors user global danger-full-access ONLY on writable turns while keeping read-only strictly locked', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-codex-sandbox-opts-'));
  try {
    const rt = makeIsoPaths(base, 'dfa');
    await fs.mkdir(rt.codexHomeDir, { recursive: true });
    await fs.mkdir(rt.defaultWorkspace, { recursive: true });
    await fs.writeFile(
      path.join(rt.codexHomeDir, 'config.toml'),
      'sandbox_mode = "danger-full-access"\n',
      'utf8',
    );

    // Writable turn inherits user's global danger-full-access & omits Windows unelevated restriction
    const writeOpts = await resolveCodexTurnOptions(
      { model: 'gpt-6.2-astra', effort: 'ultra' },
      'workspace-write',
      {
        workspacePath: rt.defaultWorkspace,
        runtimePaths: rt,
      },
    );
    assert.equal(writeOpts.sandboxMode, 'danger-full-access');
    assert.deepEqual(writeOpts.sandboxPolicy, { type: 'dangerFullAccess' });
    assert.equal(writeOpts.startupFlags.includes('sandbox_mode="danger-full-access"'), true);
    assert.equal(writeOpts.startupFlags.includes('windows.sandbox="unelevated"'), false);

    // Writable turn STILL rejects missing/relative workspacePath!
    await assert.rejects(
      () =>
        resolveCodexTurnOptions(
          { model: 'gpt-6.2-astra', effort: 'ultra' },
          'workspace-write',
          {
            workspacePath: 'relative/dir',
            runtimePaths: rt,
          },
        ),
      /绝对工作区目录/,
    );

    // Read-only turn MUST stay 100% locked down even when global config is danger-full-access!
    const roOpts = await resolveCodexTurnOptions(
      { model: 'gpt-6.2-astra', effort: 'ultra' },
      'read-only',
      {
        workspacePath: rt.defaultWorkspace,
        runtimePaths: rt,
      },
    );
    assert.equal(roOpts.sandboxMode, 'read-only');
    assert.deepEqual(roOpts.sandboxPolicy, { type: 'readOnly', networkAccess: false });
    assert.equal(roOpts.startupFlags.includes('sandbox_mode="read-only"'), true);
    assert.equal(roOpts.startupFlags.includes('features.plugins=false'), true);
    if (process.platform === 'win32') {
      assert.equal(roOpts.startupFlags.includes('windows.sandbox="unelevated"'), true);
    }
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

// =============================================================================
// 2. Option 1: Separated Implementer A -> Designer D Mediation State Machine
// =============================================================================

async function createSeparatedRun(store, wsDir, { steps }) {
  return store.createRun({
    title: '分离工单测试',
    workspacePath: wsDir,
    autoFlow: true,
    participants: {
      designer: normalizeParticipant('designer', {
        label: '设计对话 D',
        provider: 'agy',
        mode: 'new',
        defaultWritePolicy: 'workspace-write',
      }),
      implementer: normalizeParticipant('implementer', {
        label: '实施对话 A',
        provider: 'codex',
        mode: 'new',
        defaultWritePolicy: 'workspace-write',
      }),
      reviewer1: normalizeParticipant('reviewer1', {
        label: '代码评审 1',
        provider: 'agy',
        mode: 'new',
        defaultWritePolicy: 'read-only',
      }),
    },
    steps: steps.map((s, idx) => normalizeStep(s, idx)),
  });
}

test('Separated A reporting needs_user_decision auto-routes to D; D proceed_next advances cleanly (and honors loopTargetStepId)', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-esc-proceed-'));
  try {
    const rt = makeIsoPaths(base, 'proceed');
    await fs.mkdir(rt.defaultWorkspace, { recursive: true });
    const store = new ReviewHubStore(rt);

    const run = await createSeparatedRun(store, rt.defaultWorkspace, {
      steps: [
        {
          id: 'step_code_review',
          name: '代码双审',
          kind: 'parallel_review',
          participants: ['reviewer1'],
          writePolicy: 'read-only',
          onPass: 'goto:step_closing',
        },
        {
          id: 'step_a_apply_fixes',
          name: 'A 按裁决定向改码',
          kind: 'execute',
          participants: ['implementer'],
          writePolicy: 'workspace-write',
          loopTargetStepId: 'step_code_review',
        },
        {
          id: 'step_closing',
          name: '收口汇报',
          kind: 'handoff',
          participants: ['designer'],
          writePolicy: 'workspace-write',
          onPass: 'complete',
        },
      ],
    });
    // Start directly on step_a_apply_fixes (index 1)
    await store.mutateRun(run.id, (cur) => {
      cur.currentStepIndex = 1;
    });

    const calls = [];
    const runner = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: false }),
      runTurn: async ({ endpoint, promptText, writePolicy }) => {
        calls.push({ pid: endpoint.id, writePolicy, promptText });
        if (endpoint.id === 'implementer') {
          assert.match(promptText, /绝不直接向用户提问/);
          assert.match(promptText, /设计对话 D/);
          return {
            sessionId: 'codex-a-1',
            channel: 'exec',
            replyText: fenceJson({
              invariants: [],
              anti_patch_self_check: {
                single_entry_preserved: true,
                duplicate_branches_cleaned: true,
                notes: '主改动已完成，但本地沙箱阻断了 esbuild 校验',
              },
              needs_user_decision: true,
              decision_questions: ['本地沙箱阻断了 dist/index.html 校验，请核实是否放行'],
              summary: '代码改动完成，但一项本地测试受环境权限阻断',
            }),
          };
        }
        if (endpoint.id === 'designer' && promptText.includes('设计统筹核实与处置')) {
          assert.match(promptText, /本地沙箱阻断了 dist\/index\.html 校验/);
          return {
            sessionId: 'agy-d-1',
            replyText: fenceJson({
              resolution: 'proceed_next',
              fix_directives: [],
              decision_questions: [],
              invariants: [],
              summary: '我已在本机环境补跑构建与单测全部通过，直接放行进入代码复审',
            }),
          };
        }
        if (endpoint.id === 'reviewer1') {
          return {
            sessionId: 'agy-r1-1',
            replyText: fenceJson({
              verdict: 'pass',
              patch_risk: 'none',
              patch_notes: '',
              needs_user_decision: false,
              decision_questions: [],
              issues: [],
              summary: '代码复审通过',
            }),
          };
        }
        // step_closing handoff
        return { sessionId: 'agy-d-1', replyText: '全部收口完成。' };
      },
    });

    const finalRun = await runner.executeWorkflow(run.id);
    assert.equal(finalRun.status, 'completed');
    assert.equal(finalRun.pendingDesignerEscalation, null);
    // Exact order: A -> D(escalation) -> reviewer1(loopTargetStepId=step_code_review!) -> D(handoff)
    assert.deepEqual(
      calls.map((c) => c.pid),
      ['implementer', 'designer', 'reviewer1', 'designer'],
    );
    const aHist = finalRun.history.find((h) => h.kind === 'execute' && h.participantId === 'implementer');
    assert.equal(aHist.escalatedToDesigner, true);
    const dEscHist = finalRun.history.find((h) => h.kind === 'designer_escalation');
    assert.equal(dEscHist.participantId, 'designer');
    assert.equal(dEscHist.parsed.resolution, 'proceed_next');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('Separated A anti-patch self-check failure routes to D; D return_to_implementer re-runs A with fix_directives without interrupting user', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-esc-return-'));
  try {
    const rt = makeIsoPaths(base, 'return');
    await fs.mkdir(rt.defaultWorkspace, { recursive: true });
    const store = new ReviewHubStore(rt);

    const run = await createSeparatedRun(store, rt.defaultWorkspace, {
      steps: [
        {
          id: 'step_implement',
          name: '实施代码落地',
          kind: 'execute',
          participants: ['implementer'],
          writePolicy: 'workspace-write',
        },
        {
          id: 'step_closing',
          name: '收口汇报',
          kind: 'handoff',
          participants: ['designer'],
          writePolicy: 'workspace-write',
          onPass: 'complete',
        },
      ],
    });

    let implCount = 0;
    const promptsByTurn = [];
    const runner = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: false }),
      runTurn: async ({ endpoint, promptText }) => {
        promptsByTurn.push({ pid: endpoint.id, promptText });
        if (endpoint.id === 'implementer') {
          implCount += 1;
          if (implCount === 1) {
            return {
              sessionId: 'codex-a-1',
              channel: 'exec',
              replyText: fenceJson({
                invariants: [],
                anti_patch_self_check: {
                  single_entry_preserved: false,
                  duplicate_branches_cleaned: false,
                  notes: '旧路由存在双分支未确认合并口径',
                },
                needs_user_decision: false,
                decision_questions: [],
                summary: '发现双分支合并口径不明确',
              }),
            };
          }
          // Second run MUST receive D's fix_directives!
          assert.match(promptText, /核实后下发的返修指令/);
          assert.match(promptText, /统一收敛到 router\.mjs 唯一入口/);
          return {
            sessionId: 'codex-a-1',
            channel: 'exec',
            replyText: fenceJson({
              invariants: [],
              anti_patch_self_check: {
                single_entry_preserved: true,
                duplicate_branches_cleaned: true,
                notes: '已按设计指令统一收敛到 router.mjs 唯一入口并全部通过测试',
              },
              needs_user_decision: false,
              decision_questions: [],
              summary: '已按设计统筹返修指令落地完成',
            }),
          };
        }
        if (endpoint.id === 'designer' && promptText.includes('设计统筹核实与处置')) {
          return {
            sessionId: 'agy-d-1',
            replyText: fenceJson({
              resolution: 'return_to_implementer',
              fix_directives: ['统一收敛到 router.mjs 唯一入口，删除旧兜底分支'],
              decision_questions: [],
              invariants: [],
              summary: '已明确单一入口架构，退回实施方按指令收敛',
            }),
          };
        }
        return { sessionId: 'agy-d-1', replyText: '收口完成。' };
      },
    });

    const finalRun = await runner.executeWorkflow(run.id);
    assert.equal(finalRun.status, 'completed');
    assert.equal(implCount, 2);
    assert.deepEqual(
      promptsByTurn.map((p) => p.pid),
      ['implementer', 'designer', 'implementer', 'designer'],
    );
    assert.equal(finalRun.steps[0].runCount, 2);
    assert.equal(finalRun.steps[0].escalationLoopCount, 0);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('D escalate_user pauses for user ONLY via D, and user reply routes back to D before directing A', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-esc-user-'));
  try {
    const rt = makeIsoPaths(base, 'escalate-user');
    await fs.mkdir(rt.defaultWorkspace, { recursive: true });
    const store = new ReviewHubStore(rt);

    const run = await createSeparatedRun(store, rt.defaultWorkspace, {
      steps: [
        {
          id: 'step_implement',
          name: '实施代码落地',
          kind: 'execute',
          participants: ['implementer'],
          writePolicy: 'workspace-write',
        },
        {
          id: 'step_closing',
          name: '收口汇报',
          kind: 'handoff',
          participants: ['designer'],
          writePolicy: 'workspace-write',
          onPass: 'complete',
        },
      ],
    });

    let dEscCount = 0;
    let aCount = 0;
    const callOrder = [];
    const runner = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: false }),
      runTurn: async ({ endpoint, promptText }) => {
        callOrder.push(endpoint.id);
        if (endpoint.id === 'implementer') {
          aCount += 1;
          if (aCount === 1) {
            return {
              sessionId: 'codex-a-1',
              channel: 'exec',
              replyText: fenceJson({
                invariants: [],
                anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: '' },
                needs_user_decision: true,
                decision_questions: ['旧存档格式是否需要保留迁移兼容？'],
                summary: '需要确认旧存档兼容策略',
              }),
            };
          }
          assert.match(promptText, /保留旧存档只读迁移/);
          return {
            sessionId: 'codex-a-1',
            channel: 'exec',
            replyText: fenceJson({
              invariants: [],
              anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: 'ok' },
              needs_user_decision: false,
              decision_questions: [],
              summary: '已实现兼容逻辑并验证通过',
            }),
          };
        }
        if (endpoint.id === 'designer' && promptText.includes('设计统筹核实与处置')) {
          dEscCount += 1;
          if (dEscCount === 1) {
            return {
              sessionId: 'agy-d-1',
              replyText: fenceJson({
                resolution: 'escalate_user',
                fix_directives: [],
                decision_questions: ['方案一：保留旧存档自动迁移；方案二：直接清空旧存档。请问你选哪种？'],
                invariants: [],
                summary: '涉及用户旧存档体验取舍，需要你拍板',
              }),
            };
          }
          // Second D mediation MUST receive user's plain-Chinese decision!
          assert.match(promptText, /选方案一，保留旧存档/);
          return {
            sessionId: 'agy-d-1',
            replyText: fenceJson({
              resolution: 'return_to_implementer',
              fix_directives: ['保留旧存档只读迁移逻辑并补一条回归单测'],
              decision_questions: [],
              invariants: [],
              summary: '已按用户拍板下发给实施方落地',
            }),
          };
        }
        return { sessionId: 'agy-d-1', replyText: '收口完毕。' };
      },
    });

    const paused = await runner.executeWorkflow(run.id);
    assert.equal(paused.status, 'paused_for_user');
    assert.equal(paused.pauseKind, 'designer_escalation_needs_user');
    assert.match(paused.pauseDetails, /保留旧存档自动迁移/);
    assert.equal(paused.pendingDesignerEscalation?.awaitingUserDecision, true);
    assert.equal(paused.pauseActionSpec?.primaryAction?.recipientLabel, '设计对话 D');
    assert.equal(paused.pauseActionSpec?.primaryAction?.targetStepId, 'step_implement');
    assert.equal(paused.pauseActionSpec?.secondaryActions?.[0]?.targetStepId, 'step_closing');

    // User replies to D and clicks primary button
    const finished = await runner.executeWorkflow(run.id, {
      expectedVersion: paused.version,
      targetStepId: paused.pauseActionSpec.primaryAction.targetStepId,
      userDecisionNote: '选方案一，保留旧存档',
    });
    assert.equal(finished.status, 'completed');
    assert.equal(finished.pendingDesignerEscalation, null);
    assert.deepEqual(callOrder, ['implementer', 'designer', 'designer', 'implementer', 'designer']);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('Consecutive A<->D escalation loop hits MAX_DESIGNER_ESCALATION_LOOPS cap and pauses cleanly', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-esc-loopcap-'));
  try {
    const rt = makeIsoPaths(base, 'loopcap');
    await fs.mkdir(rt.defaultWorkspace, { recursive: true });
    const store = new ReviewHubStore(rt);

    const run = await createSeparatedRun(store, rt.defaultWorkspace, {
      steps: [
        {
          id: 'step_implement',
          name: '实施代码落地',
          kind: 'execute',
          participants: ['implementer'],
          writePolicy: 'workspace-write',
        },
        {
          id: 'step_closing',
          name: '收口汇报',
          kind: 'handoff',
          participants: ['designer'],
          writePolicy: 'workspace-write',
          onPass: 'complete',
        },
      ],
    });

    let implTurns = 0;
    let designerTurns = 0;
    const runner = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: false }),
      runTurn: async ({ endpoint }) => {
        if (endpoint.id === 'implementer') {
          implTurns += 1;
          return {
            sessionId: 'codex-a-1',
            channel: 'exec',
            replyText: fenceJson({
              invariants: [],
              anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: '' },
              needs_user_decision: true,
              decision_questions: [`第 ${implTurns} 次遇到未解冲突`],
              summary: `第 ${implTurns} 次上报阻断`,
            }),
          };
        }
        designerTurns += 1;
        return {
          sessionId: 'agy-d-1',
          replyText: fenceJson({
            resolution: 'return_to_implementer',
            fix_directives: [`第 ${designerTurns} 轮返修指令`],
            decision_questions: [],
            invariants: [],
            summary: `第 ${designerTurns} 轮核实退回实施`,
          }),
        };
      },
    });

    const paused = await runner.executeWorkflow(run.id);
    assert.equal(paused.status, 'paused_for_user');
    assert.equal(paused.pauseKind, 'designer_escalation_needs_user');
    assert.equal(MAX_DESIGNER_ESCALATION_LOOPS, 5);
    assert.equal(implTurns, MAX_DESIGNER_ESCALATION_LOOPS);
    assert.equal(designerTurns, MAX_DESIGNER_ESCALATION_LOOPS);
    // Keep pendingDesignerEscalation active so user's decision ALWAYS routes back to Designer D (not directly to A)!
    assert.equal(paused.pendingDesignerEscalation?.awaitingUserDecision, true);
    assert.equal(paused.pendingDesignerEscalation?.loopCapReached, true);
    assert.equal(paused.pauseActionSpec?.primaryAction?.recipientLabel, '设计对话 D');
    assert.equal(paused.pauseActionSpec?.primaryAction?.targetStepId, 'step_implement');
    assert.equal(paused.pauseActionSpec?.secondaryActions?.[0]?.targetStepId, 'step_closing');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('Non-separated execute (designer executing step_design_finalize or owner-only run) still pauses directly with execute_needs_user_decision', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-esc-nonsep-'));
  try {
    const rt = makeIsoPaths(base, 'nonsep');
    await fs.mkdir(rt.defaultWorkspace, { recursive: true });
    const store = new ReviewHubStore(rt);

    const run = await createSeparatedRun(store, rt.defaultWorkspace, {
      steps: [
        {
          id: 'step_design_finalize',
          name: 'D 整理终版并交接',
          kind: 'execute',
          participants: ['designer'],
          writePolicy: 'workspace-write',
        },
        {
          id: 'step_implement',
          name: 'A 实施',
          kind: 'execute',
          participants: ['implementer'],
          writePolicy: 'workspace-write',
        },
      ],
    });

    const runner = new ReviewHubRunner({
      store,
      getContext: async () => ({ available: false }),
      runTurn: async () => ({
        sessionId: 'agy-d-1',
        replyText: fenceJson({
          invariants: [],
          anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: '' },
          needs_user_decision: true,
          decision_questions: ['设计方案改了交互入口，请你确认是否同意再交给实施'],
          summary: '设计存在体验变更待用户确认',
        }),
      }),
    });

    const paused = await runner.executeWorkflow(run.id);
    assert.equal(paused.status, 'paused_for_user');
    assert.equal(paused.pauseKind, 'execute_needs_user_decision');
    assert.equal(paused.pendingDesignerEscalation || null, null);
    assert.equal(paused.pauseActionSpec?.primaryAction?.targetStepId, 'step_implement');

    // Also verify buildPauseActionSpec honors loopTargetStepId on execute_needs_user_decision
    const loopedSpec = buildPauseActionSpec(
      {
        participants: run.participants,
        steps: [
          { id: 'step_review', name: '复审', kind: 'parallel_review', participants: ['reviewer1'] },
          {
            id: 'step_fix',
            name: '自修',
            kind: 'execute',
            participants: ['designer'],
            loopTargetStepId: 'step_review',
          },
          { id: 'step_done', name: '收口', kind: 'handoff', participants: ['designer'] },
        ],
      },
      { pauseKind: 'execute_needs_user_decision', curStepIdx: 1 },
    );
    assert.equal(loopedSpec.primaryAction?.targetStepId, 'step_review');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('completeReceiptOnly supports both A escalation auto-continuation to D and D escalation fidelity guard', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-esc-repair-'));
  try {
    const rt = makeIsoPaths(base, 'repair');
    await fs.mkdir(rt.defaultWorkspace, { recursive: true });
    const store = new ReviewHubStore(rt);

    // 1. Direct unit check on designer_escalation fidelity guard
    const mismatch = reconcileRepairedReceiptWithOriginal(
      'designer_escalation',
      { resolution: 'escalate_user', decision_questions: ['必须用户选 A 或 B'] },
      { resolution: 'proceed_next', fix_directives: [], decision_questions: [], invariants: [], summary: '强行放行' },
    );
    assert.equal(mismatch.ok, false);
    assert.match(mismatch.errors.join('；'), /resolution/);

    // 2. End-to-end: A emits invalid partial JSON with needs_user_decision: true -> pauses invalid_receipt_writable ->
    //    completeReceiptOnly repairs A -> auto-continues into D -> D proceeds to completion!
    const run = await createSeparatedRun(store, rt.defaultWorkspace, {
      steps: [
        {
          id: 'step_implement',
          name: '实施代码落地',
          kind: 'execute',
          participants: ['implementer'],
          writePolicy: 'workspace-write',
        },
        {
          id: 'step_closing',
          name: '收口汇报',
          kind: 'handoff',
          participants: ['designer'],
          writePolicy: 'workspace-write',
          onPass: 'complete',
        },
      ],
    });

    const runner = new ReviewHubRunner({
      store,
      maxAutoReceiptRepairs: 0, // Force manual completeReceiptOnly path
      getContext: async () => ({ available: false }),
      runTurn: async ({ endpoint, promptText, writePolicy }) => {
        if (endpoint.id === 'implementer' && writePolicy === 'workspace-write') {
          // Missing required `summary` -> fails validateStructuredReceipt
          return {
            sessionId: 'codex-a-1',
            channel: 'exec',
            replyText: fenceJson({
              invariants: [],
              anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: 'ok' },
              needs_user_decision: true,
              decision_questions: ['构建命令受阻，请设计核实'],
              summary: '',
            }),
          };
        }
        if (endpoint.id === 'implementer' && writePolicy === 'read-only') {
          // Tier-2 read-only receipt repair preserves needs_user_decision: true
          return {
            sessionId: 'codex-a-repair',
            channel: 'exec',
            replyText: fenceJson({
              invariants: [],
              anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: 'ok' },
              needs_user_decision: true,
              decision_questions: ['构建命令受阻，请设计核实'],
              summary: '已补齐回执：构建命令受阻需设计核实',
            }),
          };
        }
        if (endpoint.id === 'designer' && promptText.includes('设计统筹核实与处置')) {
          return {
            sessionId: 'agy-d-1',
            replyText: fenceJson({
              resolution: 'proceed_next',
              fix_directives: [],
              decision_questions: [],
              invariants: [],
              summary: '设计已核实通过，直接放行',
            }),
          };
        }
        return { sessionId: 'agy-d-1', replyText: '收口完成。' };
      },
    });

    const pausedInvalid = await runner.executeWorkflow(run.id);
    assert.equal(pausedInvalid.status, 'paused_for_user');
    assert.equal(pausedInvalid.pauseKind, 'invalid_receipt_writable');
    assert.equal(pausedInvalid.pauseActionSpec?.primaryAction?.action, 'complete_receipt_only');

    const repairedAndContinued = await runner.completeReceiptOnly(run.id, {
      expectedVersion: pausedInvalid.version,
      sourceAttemptId: pausedInvalid.pauseActionSpec.primaryAction.payloadFlags.sourceAttemptId,
      autoContinue: true,
    });
    assert.equal(repairedAndContinued.status, 'completed');
    assert.equal(
      repairedAndContinued.history.some((h) => h.kind === 'designer_escalation' && h.parsed?.resolution === 'proceed_next'),
      true,
    );

    // 3. End-to-end: D's designer_escalation turn emits invalid JSON -> pauses invalid_receipt_writable ->
    //    completeReceiptOnly repairs D's designer_escalation attempt cleanly and advances!
    const run2 = await createSeparatedRun(store, rt.defaultWorkspace, {
      steps: [
        {
          id: 'step_implement',
          name: '实施代码落地',
          kind: 'execute',
          participants: ['implementer'],
          writePolicy: 'workspace-write',
        },
        {
          id: 'step_closing',
          name: '收口汇报',
          kind: 'handoff',
          participants: ['designer'],
          writePolicy: 'workspace-write',
          onPass: 'complete',
        },
      ],
    });
    const runner2 = new ReviewHubRunner({
      store,
      maxAutoReceiptRepairs: 0,
      getContext: async () => ({ available: false }),
      runTurn: async ({ endpoint, promptText, writePolicy }) => {
        if (endpoint.id === 'implementer') {
          return {
            sessionId: 'codex-a-2',
            channel: 'exec',
            replyText: fenceJson({
              invariants: [],
              anti_patch_self_check: { single_entry_preserved: true, duplicate_branches_cleaned: true, notes: 'ok' },
              needs_user_decision: true,
              decision_questions: ['测试受阻请设计核实'],
              summary: '上报设计核实',
            }),
          };
        }
        if (endpoint.id === 'designer' && writePolicy === 'workspace-write' && promptText.includes('设计统筹核实与处置')) {
          // Invalid designer_escalation receipt: missing summary
          return {
            sessionId: 'agy-d-2',
            replyText: fenceJson({
              resolution: 'proceed_next',
              fix_directives: [],
              decision_questions: [],
              invariants: [],
              summary: '',
            }),
          };
        }
        if (endpoint.id === 'designer' && writePolicy === 'read-only') {
          assert.match(promptText, /设计统筹核实/);
          return {
            sessionId: 'agy-d-repair',
            replyText: fenceJson({
              resolution: 'proceed_next',
              fix_directives: [],
              decision_questions: [],
              invariants: [],
              summary: '已补齐设计核实回执：放行进入下一步',
            }),
          };
        }
        return { sessionId: 'agy-d-2', replyText: '收口完成。' };
      },
    });
    const pausedD = await runner2.executeWorkflow(run2.id);
    assert.equal(pausedD.status, 'paused_for_user');
    assert.equal(pausedD.pauseKind, 'invalid_receipt_writable');
    assert.equal(pausedD.pendingDesignerEscalation?.stepId, 'step_implement');
    assert.equal(pausedD.pauseActionSpec?.primaryAction?.action, 'complete_receipt_only');
    assert.equal(pausedD.pauseActionSpec?.sourceAttemptStepKind, 'designer_escalation');
    const doneD = await runner2.completeReceiptOnly(run2.id, {
      expectedVersion: pausedD.version,
      sourceAttemptId: pausedD.pauseActionSpec.primaryAction.payloadFlags.sourceAttemptId,
      autoContinue: true,
    });
    assert.equal(doneD.status, 'completed');
    assert.equal(doneD.pendingDesignerEscalation, null);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('UI projection helpers accurately highlight Designer D during active escalation and format conclusions', () => {
  const run = {
    id: 'rh-ui-test',
    status: 'running',
    currentStepIndex: 0,
    participants: {
      designer: { id: 'designer', label: '设计对话 D', provider: 'agy' },
      implementer: { id: 'implementer', label: '实施对话 A', provider: 'codex' },
    },
    steps: [
      { id: 'step_implement', name: 'A 实施', kind: 'execute', participants: ['implementer'] },
    ],
    pendingDesignerEscalation: {
      stepId: 'step_implement',
      designerPid: 'designer',
      implementerPid: 'implementer',
    },
    history: [
      {
        kind: 'execute',
        stepId: 'step_implement',
        stepName: 'A 实施',
        participantId: 'implementer',
        iteration: 1,
        escalatedToDesigner: true,
        parsed: { needs_user_decision: true },
        summary: '已上报阻断给设计核实',
      },
      {
        kind: 'designer_escalation',
        stepId: 'step_implement',
        stepName: 'A 实施',
        participantId: 'designer',
        iteration: 1,
        parsed: { resolution: 'return_to_implementer', fix_directives: ['改唯一入口'] },
        summary: '已退回实施方修改',
      },
    ],
  };

  assert.deepEqual(getActiveStepParticipantIds(run, run.steps[0]), ['designer']);
  const dCard = getParticipantCardStatus(run, 'designer');
  const aCard = getParticipantCardStatus(run, 'implementer');
  assert.equal(dCard.inCurrentRound, true);
  assert.equal(aCard.label, '待命');

  const dAct = getParticipantActivityView(run, 'designer');
  assert.equal(dAct.mode, 'live');
  assert.match(dAct.headline, /设计统筹核实/);

  const aConc = getParticipantLatestConclusion(run, 'implementer');
  assert.equal(aConc.tagLabel, '📨 已转交设计核实');
  assert.equal(aConc.tagCls, 'info');

  const dConc = getParticipantLatestConclusion(run, 'designer');
  assert.equal(dConc.tagLabel, '↩ 退回实施');
  assert.equal(dConc.tagCls, 'info');
});

test('buildParallelReviewPrompt clarifies that frozen doc copies never restrict reading workspace source, tests, or git diff', () => {
  const prompt = buildParallelReviewPrompt({
    run: { id: 'rh-scope', title: '代码双审可读范围测试', invariants: [] },
    step: normalizeStep({ id: 'step_code_review', name: '代码双审', kind: 'parallel_review', participants: ['r2'], focus: 'code' }),
    frozenDocs: [
      { originalPath: 'docs/design.md', snapshotPath: '/tmp/frozen/01-design.md', sha256: 'abcdef1234567890' },
    ],
  });
  assert.doesNotMatch(prompt, /切勿绕开副本读取可能已被修改的工作区活动原件/);
  assert.doesNotMatch(prompt, /本方区 A/);
  assert.match(prompt, /完全不受区域限制/);
  assert.match(prompt, /直接只读查阅工作区全部改动\/新增源码、测试文件/);
  assert.match(prompt, /严禁读取另一位评审的记录/);
  assert.match(prompt, /若仅有非阻塞 `P2` 建议且无 P0\/P1 阻塞项、无补丁风险，请直接将 `verdict` 设为 `"pass"`/);
});

test('Polish invariants: workspace-wide recent doc scan, preset model picker adaptation, Context Meter version/user_markdown, and clean mcp_config', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-polish-'));
  try {
    // 1. listRecentWorkspaceDocs discovers research/outputs/root .md while skipping build/archive/boilerplate
    await fs.mkdir(path.join(base, 'research', 'sub'), { recursive: true });
    await fs.mkdir(path.join(base, 'outputs'), { recursive: true });
    await fs.mkdir(path.join(base, 'dist'), { recursive: true });
    await fs.writeFile(path.join(base, 'README.md'), '# readme\n', 'utf8');
    await fs.writeFile(path.join(base, 'plan.md'), '# root plan\n', 'utf8');
    await fs.writeFile(path.join(base, 'research', 'sub', 'findings.md'), '# findings\n', 'utf8');
    await fs.writeFile(path.join(base, 'outputs', 'report.md'), '# report\n', 'utf8');
    await fs.writeFile(path.join(base, 'dist', 'bundle.md'), '# ignored\n', 'utf8');

    const docs = (await listRecentWorkspaceDocs(base, 20)).map((d) => d.path);
    assert.ok(docs.includes('plan.md'));
    assert.ok(docs.includes('research/sub/findings.md'));
    assert.ok(docs.includes('outputs/report.md'));
    assert.ok(!docs.includes('README.md'));
    assert.ok(!docs.includes('dist/bundle.md'));

    // 2. reconcilePresetModelsWithPickers preserves defaults when present and adapts on external accounts
    const ownParticipants = {
      designer: { provider: 'agy', model: 'gemini-4-neon-xhigh', effort: '' },
      reviewer2: { provider: 'codex', model: 'gpt-6.2-astra', effort: 'ultra' },
    };
    reconcilePresetModelsWithPickers(ownParticipants, {
      agyModels: [{ id: 'claude-4.5-sonnet' }, { id: 'gemini-4-neon-xhigh' }],
      codexModels: [{ slug: 'gpt-6.2-astra', efforts: ['high', 'ultra'] }],
    });
    assert.equal(ownParticipants.designer.model, 'gemini-4-neon-xhigh');
    assert.equal(ownParticipants.reviewer2.model, 'gpt-6.2-astra');
    assert.equal(ownParticipants.reviewer2.effort, 'ultra');

    const foreignParticipants = {
      designer: { provider: 'agy', model: 'gemini-4-neon-xhigh', effort: '' },
      reviewer2: { provider: 'codex', model: 'gpt-6.2-astra', effort: 'ultra' },
    };
    reconcilePresetModelsWithPickers(foreignParticipants, {
      agyModels: [{ id: 'gemini-3-pro' }, { id: 'claude-sonnet' }],
      codexModels: [{ slug: 'gpt-5-codex', efforts: ['medium', 'high'], defaultEffort: 'high' }],
    });
    assert.equal(foreignParticipants.designer.model, 'gemini-3-pro');
    assert.equal(foreignParticipants.reviewer2.model, 'gpt-5-codex');
    assert.equal(foreignParticipants.reviewer2.effort, 'high');

    // 3. Review Hub mcp_config.json has no unused --data-dir arg
    const reviewHubRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const rhMcpCfg = JSON.parse(await fs.readFile(path.join(reviewHubRoot, 'mcp_config.json'), 'utf8'));
    assert.equal(rhMcpCfg.mcpServers.hub.args.includes('--data-dir'), false);

    // 4. Context Meter (when sibling plugin directory is present) has unified version & 0-token user_markdown
    const cmRoot = path.resolve(reviewHubRoot, '..', 'context-meter');
    const hasCm = await fs
      .access(path.join(cmRoot, 'plugin.json'))
      .then(() => true)
      .catch(() => false);
    if (hasCm) {
      const cmPlugin = JSON.parse(await fs.readFile(path.join(cmRoot, 'plugin.json'), 'utf8'));
      const cmPkg = JSON.parse(await fs.readFile(path.join(cmRoot, 'package.json'), 'utf8'));
      const cmMcpSrc = await fs.readFile(path.join(cmRoot, 'scripts', 'mcp-server.mjs'), 'utf8');
      const cmHookSrc = await fs.readFile(path.join(cmRoot, 'scripts', 'hook-tracker.mjs'), 'utf8');
      assert.equal(cmPlugin.version, cmPkg.version);
      assert.ok(cmMcpSrc.includes(`version: '${cmPlugin.version}'`));
      assert.match(cmHookSrc, /systemMessage:\s*''/);
      assert.match(cmHookSrc, /user_markdown:\s*alertMarkdown/);
    }
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('Legacy pre-upgrade interrupted run is directly deletable in cleanup while running runs still block explicitLegacyStopConfirm', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-legacy-stop-'));
  try {
    const rt = makeIsoPaths(base, 'legacy-stop');
    await fs.mkdir(rt.defaultWorkspace, { recursive: true });
    const store = new ReviewHubStore(rt);
    const run = await store.createRun({
      title: '旧版中断工单测试',
      workspacePath: rt.defaultWorkspace,
      participants: {
        owner: normalizeParticipant('owner', { label: '主责', provider: 'agy', mode: 'new' }),
      },
      steps: [normalizeStep({ id: 's1', name: '执行', kind: 'execute', participants: ['owner'] }, 0)],
    });
    // Simulate authentic pre-upgrade interrupted run (no activeExecutionId / lastExecutionId, 0 attempts)
    const legacyRun = await store.mutateRun(run.id, (cur) => {
      cur.status = 'paused_interrupted';
      cur.activeExecutionId = null;
      cur.lastExecutionId = null;
      cur.legacyStopVerified = false;
    });
    assert.equal(isLegacyStopUnverifiedRun(legacyRun), true);

    // 1. Pragmatic local cleanup: non-running interrupted run is NOT deadlocked in cleanup preview!
    const beforeScan = await scanCleanupCandidates({
      store,
      workspacePath: rt.defaultWorkspace,
      agyConversations: [],
      runtimePaths: rt,
    });
    const beforeItem = beforeScan.runs.find((r) => r.id === run.id);
    assert.equal(beforeItem.blocked, false);
    assert.equal(beforeItem.blockedCode, '');
    assert.equal(beforeItem.defaultSelected, false, 'paused_interrupted is deletable manually, not auto-checked');

    // 2. Model tool (`allowExplicitLegacyStopConfirm: false`) still cannot mutate legacyStopVerified flag
    const stillFlagged = await store.mutateRun(run.id, (cur) =>
      applyRunPatch(cur, { explicitLegacyStopConfirm: true }, { allowExplicitLegacyStopConfirm: false }),
    );
    assert.equal(isLegacyStopUnverifiedRun(stillFlagged), true);

    // 3. Running run MUST reject `explicitLegacyStopConfirm: true`!
    assert.throws(
      () => applyRunPatch({ ...stillFlagged, status: 'running' }, { explicitLegacyStopConfirm: true }),
      /运行中/,
    );

    // 4. Direct safe deletion succeeds cleanly without extra unlock hoops!
    const delRes = await store.deleteRunSafely(run.id, {
      expectedVersion: stillFlagged.version,
      requireExpectedVersion: true,
      removeArtifacts: true,
    });
    assert.equal(delRes.deleted, true);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('Zero-tool implementer empty bounce auto-rotates once, pauses cleanly without mis-escalating to Designer, and pause-card escape clears escalation & skipped attempts', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-noop-escape-'));
  try {
    const rp = makeIsoPaths(base, 'case');
    await fs.mkdir(rp.defaultWorkspace, { recursive: true });
    const store = new ReviewHubStore(rp);

    // 1. Reused implementer session returns toolCallCount: 0 empty refusal -> auto-rotates ONCE to fresh session & completes!
    const runAutoRotate0 = await store.createRun({
      title: '实施空回自动换新自愈测试',
      workspacePath: rp.defaultWorkspace,
      participants: {
        D: normalizeParticipant('D', { label: '主责设计', provider: 'agy', sessionId: 'conv-d-1', defaultWritePolicy: 'workspace-write' }),
        A: normalizeParticipant('A', { label: '实施方A', provider: 'codex', sessionId: 'old-poisoned-sid', mode: 'existing', defaultWritePolicy: 'workspace-write' }),
      },
      steps: [
        normalizeStep({ id: 'impl', name: '实施', kind: 'execute', participants: ['A'], writePolicy: 'workspace-write' }),
      ],
    });
    const runAutoRotate = await store.mutateRun(runAutoRotate0.id, (cur) => {
      cur.spawnedSessions = [
        { provider: 'codex', sessionId: 'old-poisoned-sid', role: 'A', creationOrigin: 'hub_spawned', codexChannel: 'exec' },
      ];
      cur.participants.A.creationOrigin = 'hub_spawned';
    });

    const seenCalls = [];
    const runnerAuto = new ReviewHubRunner({
      store,
      runTurn: async ({ role, endpoint }) => {
        seenCalls.push({ role, sessionId: endpoint.sessionId, mode: endpoint.mode });
        if (seenCalls.length === 1) {
          return {
            provider: 'codex',
            channel: 'exec',
            sessionId: 'old-poisoned-sid',
            replyText: '本轮返修尚未实施，当前不能放行。',
            toolCallCount: 0,
            workCompletedEvidence: true,
            processStopped: true,
            rootStopped: true,
            jobReleased: true,
            turnTerminalProven: true,
            exitCode: 0,
          };
        }
        return {
          provider: 'codex',
          channel: 'exec',
          sessionId: 'fresh-clean-sid',
          replyText:
            '已完成全部修改。\n```review-hub-json\n{"invariants":[],"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true,"notes":"done"},"needs_user_decision":false,"decision_questions":[],"summary":"fresh ok"}\n```',
          toolCallCount: 5,
          workCompletedEvidence: true,
          processStopped: true,
          rootStopped: true,
          jobReleased: true,
          turnTerminalProven: true,
          exitCode: 0,
        };
      },
    });
    const resAuto = await runnerAuto.executeWorkflow(runAutoRotate.id, { forceSkipContextCheck: true });
    assert.equal(resAuto.status, 'completed', `got status=${resAuto.status} pauseKind=${resAuto.pauseKind} reason=${resAuto.pauseReason} calls=${JSON.stringify(seenCalls)}`);
    assert.equal(seenCalls.length, 2, 'must auto-retry ONCE on fresh session without escalating to D');
    assert.equal(seenCalls[0].role, 'A');
    assert.equal(seenCalls[0].sessionId, 'old-poisoned-sid');
    assert.equal(seenCalls[1].role, 'A');
    assert.equal(seenCalls[1].sessionId, null, 'second attempt must use brand-new clean session');

    // 1b. Brand-new session bounces with toolCallCount: 0 -> auto-sends 3-line coding kick on SAME session & completes!
    const runKickOk = await store.createRun({
      title: '新会话0工具秒拒极简唤醒自愈测试',
      workspacePath: rp.defaultWorkspace,
      participants: {
        D: normalizeParticipant('D', { label: '主责设计', provider: 'agy', sessionId: 'conv-d-kick', defaultWritePolicy: 'workspace-write' }),
        A: normalizeParticipant('A', { label: '实施方A', provider: 'codex', sessionId: null, mode: 'new', model: 'gpt-6.2-sol', defaultWritePolicy: 'workspace-write' }),
      },
      steps: [
        normalizeStep({ id: 'impl', name: '实施', kind: 'execute', participants: ['A'], writePolicy: 'workspace-write' }),
      ],
    });
    const kickSeen = [];
    const runnerKickOk = new ReviewHubRunner({
      store,
      runTurn: async ({ role, endpoint, promptText }) => {
        kickSeen.push({ role, sid: endpoint.sessionId, mode: endpoint.mode, promptText });
        if (kickSeen.length === 1) {
          return {
            provider: 'codex',
            channel: 'exec',
            sessionId: 'sol-new-sid-1',
            replyText: '本轮无法确认实施完成，因此当前工单不能送审。',
            toolCallCount: 0,
            workCompletedEvidence: true,
            processStopped: true,
            rootStopped: true,
            jobReleased: true,
            turnTerminalProven: true,
            exitCode: 0,
          };
        }
        return {
          provider: 'codex',
          channel: 'exec',
          sessionId: 'sol-new-sid-1',
          replyText:
            '已完成全部修改。\n```review-hub-json\n{"invariants":[],"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true,"notes":"kick ok"},"needs_user_decision":false,"decision_questions":[],"summary":"kick ok"}\n```',
          toolCallCount: 12,
          workCompletedEvidence: true,
          processStopped: true,
          rootStopped: true,
          jobReleased: true,
          turnTerminalProven: true,
          exitCode: 0,
        };
      },
    });
    const kickRes = await runnerKickOk.executeWorkflow(runKickOk.id, { forceSkipContextCheck: true });
    assert.equal(kickRes.status, 'completed');
    assert.equal(kickSeen.length, 2);
    assert.equal(kickSeen[0].sid, null);
    assert.equal(kickSeen[1].sid, 'sol-new-sid-1', 'coding kick MUST resume the exact newly created session');
    assert.match(kickSeen[1].promptText, /没有要求你提前签字、放行或伪造回执/);
    assert.equal(kickSeen[1].promptText.includes('```json'), false, 'coding kick MUST omit JSON templates');

    const actionFirstPrompt = buildExecuteStepPrompt({
      run: runKickOk,
      step: runKickOk.steps[0],
      participantLabel: '实施方A',
      designerLabel: '主责设计',
    });
    assert.match(actionFirstPrompt, /立即开始动手执行/);
    assert.match(actionFirstPrompt, /现在请直接开始第 1 步：立即调用工具读取上方关联文档与目标源码/);

    // 2. If even after the 3-line coding kick it STILL bounces with toolCallCount: 0, pause as implementer_noop_turn (NEVER escalate to D!)
    const runPauseNoop = await store.createRun({
      title: '新会话依然空回直接暂停测试',
      workspacePath: rp.defaultWorkspace,
      participants: {
        D: normalizeParticipant('D', { label: '主责设计', provider: 'agy', sessionId: 'conv-d-2', defaultWritePolicy: 'workspace-write' }),
        A: normalizeParticipant('A', { label: '实施方A', provider: 'codex', sessionId: null, mode: 'new', defaultWritePolicy: 'workspace-write' }),
      },
      steps: [
        normalizeStep({ id: 'impl', name: '实施', kind: 'execute', participants: ['A'], writePolicy: 'workspace-write' }),
        normalizeStep({ id: 'rev', name: '评审', kind: 'handoff', participants: ['D'], writePolicy: 'workspace-write' }),
      ],
    });
    const noopCalls = [];
    const runnerNoop = new ReviewHubRunner({
      store,
      runTurn: async ({ role }) => {
        noopCalls.push(role);
        return {
          provider: 'codex',
          channel: 'exec',
          sessionId: 'new-noop-sid',
          replyText: '尚未实施，不能放行。',
          toolCallCount: 0,
          workCompletedEvidence: true,
          processStopped: true,
          rootStopped: true,
          jobReleased: true,
          turnTerminalProven: true,
          exitCode: 0,
        };
      },
    });
    const pausedNoop = await runnerNoop.executeWorkflow(runPauseNoop.id, { forceSkipContextCheck: true });
    assert.equal(pausedNoop.status, 'paused_for_user');
    assert.equal(pausedNoop.pauseKind, 'implementer_noop_turn');
    assert.equal(pausedNoop.pendingDesignerEscalation || null, null, 'must NOT bounce empty refusal back to Designer D');
    assert.deepEqual(noopCalls, ['A', 'A'], 'must try 1 coding kick on A and NEVER invoke read-only receipt repair or Designer D');
    assert.equal(pausedNoop.pauseActionSpec?.primaryAction?.payloadFlags?.resetSlotSessionPid, 'A');
    assert.equal(pausedNoop.pauseActionSpec?.primaryAction?.payloadFlags?.userConfirmedRecoveryOverride, true);

    // 3. Skipping past a confirmed_stopped paused writable step retires its abandoned attempt so looping back later succeeds!
    const runnerSkip = new ReviewHubRunner({
      store,
      runTurn: async ({ role }) => ({
        provider: role === 'D' ? 'agy' : 'codex',
        sessionId: role === 'D' ? 'conv-d-2' : 'after-skip-sid',
        replyText:
          'ok\n```review-hub-json\n{"invariants":[],"anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true},"needs_user_decision":false,"summary":"ok"}\n```',
        toolCallCount: 2,
        workCompletedEvidence: true,
      }),
    });
    const skippedRes = await runnerSkip.executeWorkflow(runPauseNoop.id, {
      forceSkipContextCheck: true,
      startFromStepIndex: 1,
      targetStepId: 'rev',
      userConfirmedRecoveryOverride: true,
    });
    assert.equal(skippedRes.status, 'completed');
    const implAttemptsAfterSkip = (await store.listRunAttempts(runPauseNoop.id)).filter((a) => a.stepId === 'impl');
    assert.ok(
      implAttemptsAfterSkip.every((a) => a.settlementState === 'discarded_corrupt_round' || a.settlementState === 'committed_to_history'),
      'confirmed_stopped abandoned attempts on skipped step must be retired cleanly',
    );

    // 4. agy_external_interjection during designer_escalation upgrades on load with clearDesignerEscalation escape hatch,
    //    and buildDesignerEscalationPrompt explicitly forbids editing business source code directly.
    const escPrompt = buildDesignerEscalationPrompt({
      run: runPauseNoop,
      step: runPauseNoop.steps[0],
      designerLabel: '主责设计',
      escalation: { implementerLabel: '实施方A', summary: 'blocked' },
    });
    assert.match(escPrompt, /严禁直接编辑或修改任何业务源码/);

    const pausedEscRun = {
      ...runPauseNoop,
      status: 'paused_for_user',
      currentStepIndex: 0,
      pauseKind: 'agy_external_interjection',
      pendingDesignerEscalation: { stepId: 'impl', designerPid: 'D', implementerPid: 'A' },
      pauseActionSpec: {
        pauseKind: 'agy_external_interjection',
        primaryAction: {
          action: 'start_or_resume',
          label: 'old',
          targetStepId: 'impl',
          targetStepIndex: 0,
          payloadFlags: { userConfirmedRecoveryOverride: true },
        },
        secondaryActions: [],
      },
    };
    const reconciledEsc = reconcilePausedRunActionSpec(pausedEscRun);
    const escEscapeBtn = (reconciledEsc.pauseActionSpec?.secondaryActions || []).find(
      (a) => a?.payloadFlags?.clearDesignerEscalation === true,
    );
    assert.ok(escEscapeBtn, 'reconcilePausedRunActionSpec must inject clearDesignerEscalation button on active escalation interjection');
    assert.equal(escEscapeBtn.payloadFlags.userConfirmedRecoveryOverride, true);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});
