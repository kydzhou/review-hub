import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  createRuntimePaths,
  normalizeCodexServiceTier,
  formatCodexServiceTierLabel,
  formatCodexModelDisplay,
  listCodexModels,
} from '../scripts/paths.mjs';
import {
  normalizeParticipant,
  normalizeStep,
  enforceHighestReviewerThinking,
  applyRunPatch,
  normalizeReviewerOutcome,
  serializeRunForModel,
  formatRunOutline,
  buildClosingAuditSummaryMarkdown,
  evaluateRunDeletionEligibility,
  acquireAtomicLock,
  acquireSessionLockWithReclaim,
  ReviewHubStore,
  ReviewHubRunner,
} from '../scripts/engine.mjs';
import { resolveCodexTurnOptions } from '../scripts/providers/codex-surface.mjs';
import { buildCodexExecArgs } from '../scripts/providers/codex-runner.mjs';
import {
  normalizeCodexServiceTierClient,
  formatCodexServiceTierLabelClient,
  formatParticipantModelLine,
  applyReviewerCompositionPreset,
  addReviewerToDraft,
  buildCompactProgressPhases,
} from '../ui-src/ui-logic.mjs';
import { spawn } from 'node:child_process';
import { buildPresetWorkflow } from '../scripts/presets.mjs';
import { executeCleanup, scanCleanupCandidates } from '../scripts/cleanup.mjs';
import { attachWindowsJobContainment } from '../scripts/providers/process-guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

async function makeTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

test('normalizeCodexServiceTier and formatting helpers handle aliases, defaults, and TOML safety', () => {
  assert.equal(normalizeCodexServiceTier(''), '');
  assert.equal(normalizeCodexServiceTier(null), '');
  assert.equal(normalizeCodexServiceTier('default'), '');
  assert.equal(normalizeCodexServiceTier('STANDARD'), '');
  assert.equal(normalizeCodexServiceTier('fast'), 'priority');
  assert.equal(normalizeCodexServiceTier('Priority'), 'priority');
  assert.equal(normalizeCodexServiceTier('ultrafast'), 'ultrafast');
  assert.equal(normalizeCodexServiceTier('ultra-fast'), 'ultrafast');
  assert.equal(normalizeCodexServiceTier('ultra_fast'), 'ultrafast');
  // Strip TOML-breaking quotes/newlines/backslashes on custom strings
  assert.equal(normalizeCodexServiceTier('custom"tier\nfoo\\bar'), 'customtierfoobar');

  assert.equal(formatCodexServiceTierLabel(''), '');
  assert.equal(formatCodexServiceTierLabel('fast'), 'Fast');
  assert.equal(formatCodexServiceTierLabel('priority'), 'Fast');
  assert.equal(formatCodexServiceTierLabel('ultrafast'), 'Ultrafast');

  assert.equal(
    formatCodexModelDisplay({ provider: 'codex', model: 'gpt-6.2-sol', effort: 'max', serviceTier: '' }),
    'gpt-6.2-sol (max)',
  );
  assert.equal(
    formatCodexModelDisplay({ provider: 'codex', model: 'gpt-6.2-sol', effort: 'max', serviceTier: 'fast' }),
    'gpt-6.2-sol (max · Fast)',
  );
  assert.equal(
    formatCodexModelDisplay({ provider: 'codex', model: 'gpt-6.2-astra', effort: 'ultra', serviceTier: 'ultrafast' }),
    'gpt-6.2-astra (ultra · Ultrafast)',
  );
  assert.equal(
    formatCodexModelDisplay({ provider: 'agy', model: 'gemini-4-neon-xhigh', serviceTier: 'fast' }),
    'gemini-4-neon-xhigh',
  );

  // Client-side pure mirror matches server formatting
  assert.equal(normalizeCodexServiceTierClient('fast'), 'priority');
  assert.equal(formatCodexServiceTierLabelClient('priority'), 'Fast');
  assert.equal(formatCodexServiceTierLabelClient('ultrafast'), 'Ultrafast');
  assert.equal(
    formatParticipantModelLine({ provider: 'codex', model: 'gpt-6.2-sol', effort: 'max', serviceTier: 'priority' }),
    'gpt-6.2-sol (max · Fast)',
  );
  assert.equal(
    formatParticipantModelLine({ provider: 'codex', model: 'gpt-6.2-sol', effort: 'max', serviceTier: '' }),
    'gpt-6.2-sol (max)',
  );
});

test('listCodexModels extracts per-model serviceTiers from isolated models_cache.json', async () => {
  const tmp = await makeTempDir('rh-codex-tiers-');
  try {
    const codexHome = path.join(tmp, 'codex-home');
    await fs.mkdir(codexHome, { recursive: true });
    await fs.writeFile(
      path.join(codexHome, 'models_cache.json'),
      JSON.stringify({
        models: [
          {
            slug: 'gpt-6.2-astra',
            display_name: 'GPT-6.2-Astra',
            supported_reasoning_levels: [{ effort: 'high' }, { effort: 'ultra' }],
            service_tiers: [
              { id: 'priority', name: 'Fast', description: '2x speed' },
              { id: 'ultrafast', name: 'Ultrafast', description: 'Ultra speed' },
            ],
          },
          {
            slug: 'gpt-6.1-terra',
            display_name: 'GPT-6.1 Terra',
            supported_reasoning_levels: [{ effort: 'high' }, { effort: 'max' }],
            service_tiers: [{ id: 'priority', name: 'Fast', description: '2x speed' }],
          },
          {
            slug: 'gpt-legacy-plain',
            display_name: 'Legacy Plain',
            supported_reasoning_levels: [{ effort: 'high' }],
            service_tiers: [],
          },
        ],
      }),
      'utf8',
    );
    const rp = createRuntimePaths({ isolated: true, stateDir: path.join(tmp, 'state'), codexHomeDir: codexHome });
    const models = await listCodexModels(rp);
    const astra = models.find((m) => m.slug === 'gpt-6.2-astra');
    const terra = models.find((m) => m.slug === 'gpt-6.1-terra');
    const legacy = models.find((m) => m.slug === 'gpt-legacy-plain');

    assert.deepEqual(astra.serviceTiers.map((t) => t.id), ['priority', 'ultrafast']);
    assert.deepEqual(terra.serviceTiers.map((t) => t.id), ['priority']);
    assert.deepEqual(legacy.serviceTiers, []);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('resolveCodexTurnOptions & buildCodexExecArgs pass -c service_tier only when non-default', async () => {
  const tmp = await makeTempDir('rh-codex-opts-');
  try {
    const ws = path.join(tmp, 'workspace');
    const codexHome = path.join(tmp, 'codex-home');
    await fs.mkdir(ws, { recursive: true });
    await fs.mkdir(codexHome, { recursive: true });
    const rp = createRuntimePaths({ isolated: true, stateDir: path.join(tmp, 'state'), codexHomeDir: codexHome });

    const defOpts = await resolveCodexTurnOptions(
      { provider: 'codex', model: 'gpt-6.2-astra', effort: 'ultra', serviceTier: '' },
      'read-only',
      { workspacePath: ws, runtimePaths: rp },
    );
    assert.equal(defOpts.serviceTier, '');
    assert.ok(!defOpts.startupFlags.some((f) => String(f).includes('service_tier')));

    const fastOpts = await resolveCodexTurnOptions(
      { provider: 'codex', model: 'gpt-6.2-sol', effort: 'max', serviceTier: 'fast' },
      'workspace-write',
      { workspacePath: ws, runtimePaths: rp },
    );
    assert.equal(fastOpts.serviceTier, 'priority');
    assert.ok(fastOpts.startupFlags.includes('service_tier="priority"'));
    const execArgs = buildCodexExecArgs({ threadId: null, opts: fastOpts, tempOutPath: path.join(tmp, 'out.txt') });
    assert.ok(execArgs.includes('service_tier="priority"'));

    const ultraOpts = await resolveCodexTurnOptions(
      { provider: 'codex', model: 'gpt-6.2-astra', effort: 'ultra', serviceTier: 'ultrafast' },
      'read-only',
      { workspacePath: ws, runtimePaths: rp },
    );
    assert.equal(ultraOpts.serviceTier, 'ultrafast');
    assert.ok(ultraOpts.startupFlags.includes('service_tier="ultrafast"'));
    const resumeArgs = buildCodexExecArgs({
      threadId: 'thread-123',
      opts: ultraOpts,
      tempOutPath: path.join(tmp, 'out2.txt'),
    });
    assert.equal(resumeArgs[0], 'exec');
    assert.equal(resumeArgs[1], 'resume');
    assert.ok(resumeArgs.includes('service_tier="ultrafast"'));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('normalizeParticipant, applyRunPatch, projections, and reviewer upgrade preserve Codex serviceTier', () => {
  const codexFast = normalizeParticipant('reviewer2', {
    label: '评审 2 (Codex)',
    provider: 'codex',
    model: 'gpt-6.2-astra',
    effort: 'high',
    serviceTier: 'fast',
    defaultWritePolicy: 'read-only',
  });
  assert.equal(codexFast.serviceTier, 'priority');

  const agySlot = normalizeParticipant('reviewer1', {
    label: '评审 1 (AgY)',
    provider: 'agy',
    model: 'gemini-4-neon-high',
    serviceTier: 'ultrafast',
    defaultWritePolicy: 'read-only',
  });
  assert.equal(agySlot.serviceTier, '');

  const implCodex = normalizeParticipant('implementer', {
    label: '实施对话 A',
    provider: 'codex',
    model: 'gpt-6.2-sol',
    effort: 'high',
    serviceTier: 'ultrafast',
    defaultWritePolicy: 'workspace-write',
  });

  const steps = [
    { id: 'step_impl', name: '实施', kind: 'execute', participants: ['implementer'] },
    { id: 'step_rev', name: '双审', kind: 'parallel_review', participants: ['reviewer1', 'reviewer2'] },
  ];

  const enforced = enforceHighestReviewerThinking(
    { implementer: implCodex, reviewer1: agySlot, reviewer2: codexFast },
    steps,
    {
      agyModels: [{ id: 'gemini-4-neon-xhigh' }, { id: 'gemini-4-neon-high' }],
      codexModels: [
        { slug: 'gpt-6.2-astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], highestEffort: 'ultra' },
        { slug: 'gpt-6.2-sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], highestEffort: 'ultra' },
      ],
    },
  );

  // Reviewers upgraded to highest thinking, serviceTier preserved, implementer untouched!
  assert.equal(enforced.participants.reviewer1.model, 'gemini-4-neon-xhigh');
  assert.equal(enforced.participants.reviewer2.effort, 'ultra');
  assert.equal(enforced.participants.reviewer2.serviceTier, 'priority');
  assert.equal(enforced.participants.implementer.effort, 'high');
  assert.equal(enforced.participants.implementer.serviceTier, 'ultrafast');
  assert.equal(enforced.upgraded.length, 2);

  // Patch & projections preserve and display serviceTier cleanly
  const run = {
    id: 'rh-test-tier',
    version: 1,
    title: '速度模式投影测试',
    status: 'draft',
    currentStepIndex: 0,
    participants: enforced.participants,
    steps,
    history: [],
    invariants: ['单人本地桌面工具，非高并发多租户服务'],
  };
  applyRunPatch(run, {
    participants: {
      ...run.participants,
      reviewer2: { ...run.participants.reviewer2, serviceTier: 'ultrafast' },
    },
  });
  assert.equal(run.participants.reviewer2.serviceTier, 'ultrafast');

  const modelProj = serializeRunForModel(run);
  const r2Proj = modelProj.participantsOutline.find((p) => p.id === 'reviewer2');
  assert.equal(r2Proj.serviceTier, 'ultrafast');

  const outline = formatRunOutline(run);
  assert.ok(outline.includes('gpt-6.2-astra ultra · Ultrafast'));

  const outcome = normalizeReviewerOutcome('评审 2 (Codex)', run.participants.reviewer2, '```review-hub-json\n{"verdict":"pass","patch_risk":"none","summary":"ok","issues":[]}\n```');
  assert.equal(outcome.modelDisplay, 'gpt-6.2-astra (ultra · Ultrafast)');

  const auditMd = buildClosingAuditSummaryMarkdown(run);
  assert.ok(auditMd.includes('gpt-6.2-astra (ultra · Ultrafast)'));
});

test('UI reviewer preset helpers honor discovered highestEffort and initialize empty serviceTier', () => {
  const draft = {
    participants: { designer: { id: 'designer', provider: 'agy' } },
    steps: [{ id: 's1', kind: 'parallel_review', participants: [] }],
  };
  const pickers = {
    agyModels: [{ id: 'gemini-4-neon-xhigh' }, { id: 'claude-opus-5.5' }],
    codexModels: [{ slug: 'gpt-6-luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], highestEffort: 'max' }],
  };
  applyReviewerCompositionPreset(draft, 'cross_dual', { pickers });
  assert.equal(draft.participants.reviewer2.model, 'gpt-6-luna');
  assert.equal(draft.participants.reviewer2.effort, 'max');
  assert.equal(draft.participants.reviewer2.serviceTier, '');

  const addedPid = addReviewerToDraft(draft, { provider: 'codex', pickers });
  assert.equal(draft.participants[addedPid].effort, 'max');
  assert.equal(draft.participants[addedPid].serviceTier, '');
});

test('MCP tools share invariants guidance and enforce highest reviewer thinking on BOTH propose & update', async () => {
  const mcpSrc = await fs.readFile(path.join(PLUGIN_ROOT, 'scripts', 'mcp-server.mjs'), 'utf8');
  const modalsSrc = await fs.readFile(path.join(PLUGIN_ROOT, 'ui-src', 'render-modals.mjs'), 'utf8');

  // Single authoritative schema guidance constants reused across both propose & update tools
  assert.ok(mcpSrc.includes('const INVARIANTS_PARAM_DESC ='));
  assert.ok(mcpSrc.includes('第 1 条必须写明当前项目的真实运行环境与非目标边界'));
  assert.ok(mcpSrc.includes('严禁把验收/测试命令清单'));
  const invUsageMatches = mcpSrc.match(/invariants:\s*z\.array\(z\.string\(\)\)\.optional\(\)\.describe\(INVARIANTS_PARAM_DESC\)/g) || [];
  assert.equal(invUsageMatches.length, 2, 'Both propose and update tools must attach INVARIANTS_PARAM_DESC');

  const partUsageMatches = mcpSrc.match(/participants:\s*z\.record\(z\.string\(\),\s*participantSchema\)\.optional\(\)\.describe\(PARTICIPANTS_PARAM_DESC\)/g) || [];
  assert.equal(partUsageMatches.length, 2, 'Both propose and update tools must attach PARTICIPANTS_PARAM_DESC');

  const lowerFlagMatches = mcpSrc.match(/allowLowerReviewerEffort:\s*z\.boolean\(\)\.optional\(\)\.describe\(ALLOW_LOWER_REVIEWER_EFFORT_DESC\)/g) || [];
  assert.equal(lowerFlagMatches.length, 2, 'Both propose and update tools must declare allowLowerReviewerEffort');

  const enforceMatches = mcpSrc.match(/enforceHighestReviewerThinking\(/g) || [];
  assert.equal(enforceMatches.length, 2, 'Both propose and update handlers must call enforceHighestReviewerThinking');

  assert.ok(mcpSrc.includes('serviceTier: z'));
  assert.ok(mcpSrc.includes('recommendedReviewerDefaults'));
  assert.ok(mcpSrc.includes('严禁自行填 high / medium / low'));

  // UI modals carry matching plain-Chinese invariants placeholder guidance
  const modalPlaceholderMatches = modalsSrc.match(/第 1 条写清真实运行环境与非目标边界/g) || [];
  assert.equal(modalPlaceholderMatches.length, 2, 'Both Create and More modal invariants textareas must show guidance');
});

test('buildCompactProgressPhases collapses design_led_full to 5 clean phases with accurate round numbers across loops', () => {
  const mkFull = () => ({
    status: 'draft',
    currentStepIndex: 0,
    steps: buildPresetWorkflow('design_led_full').steps,
  });

  // 1. Draft state: 5 clean pills without "中（第0轮）"
  const draftPhases = buildCompactProgressPhases(mkFull());
  assert.deepEqual(
    draftPhases.map((p) => p.label),
    ['设计评审', '设计', '实施', '实施评审', '完成'],
  );

  // 2. Design review R1 running
  const r1 = mkFull();
  r1.status = 'running';
  r1.currentStepIndex = 0;
  r1.steps[0].status = 'running';
  r1.steps[0].runCount = 1;
  const r1Phases = buildCompactProgressPhases(r1);
  assert.equal(r1Phases[0].label, '设计评审中（第1轮）');
  assert.equal(r1Phases[0].icon, '▶');

  // 3. Paused mid-step on Implement R1 (exact user screenshot scenario)
  const pausedImpl = mkFull();
  pausedImpl.status = 'paused_for_user';
  pausedImpl.currentStepIndex = 3;
  pausedImpl.steps[0].status = 'passed';
  pausedImpl.steps[0].runCount = 2;
  pausedImpl.steps[1].status = 'done';
  pausedImpl.steps[1].runCount = 1;
  pausedImpl.steps[2].status = 'done';
  pausedImpl.steps[2].runCount = 1;
  pausedImpl.steps[3].status = 'paused';
  pausedImpl.steps[3].runCount = 1;
  const pausedPhases = buildCompactProgressPhases(pausedImpl);
  assert.deepEqual(
    pausedPhases.map((p) => `${p.icon} ${p.label}`),
    ['✓ 设计评审（2轮）', '✓ 设计', '⏸ 实施中（第1轮）', '4 实施评审', '5 完成'],
  );
  assert.ok(pausedPhases[2].tooltip.includes('实施对话 A 落地代码'));

  // 4. Code review R1 bounced back to D triage / A fixes -> loops back onto 实施中（第2轮）, 实施评审 shows ↺ (not green ✓)
  const fixR2 = mkFull();
  fixR2.status = 'running';
  fixR2.currentStepIndex = 5; // step_d_code_triage
  fixR2.steps[0].status = 'passed';
  fixR2.steps[0].runCount = 1;
  fixR2.steps[1].status = 'skipped';
  fixR2.steps[2].status = 'done';
  fixR2.steps[2].runCount = 1;
  fixR2.steps[3].status = 'done';
  fixR2.steps[3].runCount = 1;
  fixR2.steps[4].status = 'done'; // review ran & found issues (not passed)
  fixR2.steps[4].runCount = 1;
  fixR2.steps[5].status = 'running';
  fixR2.steps[5].runCount = 1;
  const fixR2Phases = buildCompactProgressPhases(fixR2);
  assert.deepEqual(
    fixR2Phases.map((p) => `${p.icon} ${p.label}`),
    ['✓ 设计评审', '✓ 设计', '▶ 实施中（第2轮）', '↺ 实施评审（1轮）', '5 完成'],
  );
  assert.equal(fixR2Phases[3].cls, 'looping');

  // 5. Completed run
  const doneRun = mkFull();
  doneRun.status = 'completed';
  doneRun.currentStepIndex = doneRun.steps.length;
  doneRun.steps[0].status = 'passed';
  doneRun.steps[0].runCount = 2;
  doneRun.steps[1].status = 'done';
  doneRun.steps[1].runCount = 1;
  doneRun.steps[2].status = 'done';
  doneRun.steps[2].runCount = 1;
  doneRun.steps[3].status = 'done';
  doneRun.steps[3].runCount = 1;
  doneRun.steps[4].status = 'passed';
  doneRun.steps[4].runCount = 2;
  doneRun.steps[5].status = 'done';
  doneRun.steps[5].runCount = 1;
  doneRun.steps[6].status = 'done';
  doneRun.steps[6].runCount = 1;
  doneRun.steps[7].status = 'done';
  doneRun.steps[7].runCount = 1;
  const donePhases = buildCompactProgressPhases(doneRun);
  assert.deepEqual(
    donePhases.map((p) => `${p.icon} ${p.label}`),
    ['✓ 设计评审（2轮）', '✓ 设计', '✓ 实施（2轮）', '✓ 实施评审（2轮）', '✓ 完成'],
  );
});

test('buildCompactProgressPhases adapts cleanly to shorter presets, prose reviews, and human gates', () => {
  const readyPhases = buildCompactProgressPhases({
    status: 'draft',
    currentStepIndex: 0,
    steps: buildPresetWorkflow('design_ready_impl').steps,
  });
  assert.deepEqual(
    readyPhases.map((p) => p.label),
    ['实施', '实施评审', '完成'],
  );

  const fastPhases = buildCompactProgressPhases({
    status: 'draft',
    currentStepIndex: 0,
    steps: buildPresetWorkflow('fast_code_review').steps,
  });
  assert.deepEqual(
    fastPhases.map((p) => p.label),
    ['实施评审', '返修', '完成'],
  );

  const prosePhases = buildCompactProgressPhases({
    status: 'draft',
    currentStepIndex: 0,
    steps: buildPresetWorkflow('prose_dual_review').steps,
  });
  assert.deepEqual(
    prosePhases.map((p) => p.label),
    ['文档评审', '修订', '完成'],
  );

  const gateRun = {
    status: 'paused_gate',
    currentStepIndex: 2,
    steps: buildPresetWorkflow('sample_gated_batch').steps,
  };
  gateRun.steps[0].status = 'passed';
  gateRun.steps[0].runCount = 1;
  gateRun.steps[1].status = 'skipped';
  gateRun.steps[2].status = 'paused';
  const gatePhases = buildCompactProgressPhases(gateRun);
  assert.deepEqual(
    gatePhases.map((p) => `${p.icon} ${p.label}`),
    ['✓ 文档评审', '⏭ 修订', '🚧 人工确认', '4 实施', '5 实施评审', '6 完成'],
  );
});

test('AgY stop finalizer settles transient Stop-hook RUN_STATE_RUNNING lag, reclaim syncs attempt ledger, and completed runs are deletable safely', async () => {
  const tmp = await makeTempDir('rh-agy-stop-settle-');
  try {
    const convId = '11111111-2222-4333-8444-555555555555';
    let lsPollCount = 0;
    let lsStateSeq = ['RUN_STATE_RUNNING', 'RUN_STATE_IDLE'];
    const rp = createRuntimePaths({
      isolated: true,
      stateDir: path.join(tmp, 'state'),
      agyDataDir: path.join(tmp, 'agy'),
      defaultWorkspace: tmp,
      agyClient: {
        getRunState: async () => {
          const idx = Math.min(lsPollCount, lsStateSeq.length - 1);
          lsPollCount += 1;
          return lsStateSeq[idx];
        },
      },
    });
    const transcriptDir = path.join(rp.agyBrainDir, convId, '.system_generated', 'logs');
    await fs.mkdir(transcriptDir, { recursive: true });
    await fs.writeFile(
      path.join(transcriptDir, 'transcript.jsonl'),
      `${JSON.stringify({ stepIndex: 1, type: 'PLANNER_RESPONSE', text: 'done' })}\n`,
      'utf8',
    );

    const store = new ReviewHubStore(rp);
    const run = await store.createRun({
      title: 'Stop Hook 延迟停机核验测试',
      workspacePath: tmp,
      participants: {
        owner: normalizeParticipant('owner', {
          label: '主责 D',
          provider: 'agy',
          sessionId: convId,
          defaultWritePolicy: 'workspace-write',
        }),
      },
      steps: [normalizeStep({ id: 'exec1', name: '实施', kind: 'execute', participants: ['owner'] }, 0)],
    });

    // 1. Transient RUN_STATE_RUNNING -> RUN_STATE_IDLE settles to confirmed_stopped cleanly
    const runner = new ReviewHubRunner({
      store,
      runTurn: async ({ onAttemptState }) => {
        await onAttemptState?.({ deliveryState: 'running', executionStopState: 'still_running', sessionId: convId });
        await onAttemptState?.({
          deliveryState: 'terminal',
          workCompletedEvidence: true,
          lastObservedLsState: 'RUN_STATE_RUNNING',
          lastBackgroundTasksEvidence: 'confirmed_empty',
          sessionId: convId,
        });
        return {
          sessionId: convId,
          workCompletedEvidence: true,
          replyText: '```review-hub-json\n{"needs_user_decision":false,"summary":"完成","anti_patch_self_check":{"single_entry_preserved":true,"duplicate_branches_cleaned":true,"notes":"ok"}}\n```',
        };
      },
    });
    const finished = await runner.executeWorkflow(run.id, { forceSkipContextCheck: true });
    assert.equal(finished.status, 'completed');
    const [att1] = await store.listRunAttempts(run.id);
    assert.equal(att1.executionStopState, 'confirmed_stopped');
    assert.ok(lsPollCount >= 2, 'should re-poll LS briefly when workCompletedEvidence=true and LS is transiently RUNNING');

    // 2. acquireSessionLockWithReclaim syncs `confirmed_stopped` back into prior unverified attempt ledger
    await store.writeAttemptLedger(run.id, att1.executionId, att1.stepId, att1.stepRunCount, att1.participantId, {
      executionStopState: 'unverified',
    });
    const sLockPath = store.getSessionLockPath('agy', convId);
    await acquireAtomicLock(sLockPath, {
      owner: 'runner_session',
      provider: 'agy',
      sessionId: convId,
      runId: run.id,
      attemptId: att1.attemptId,
      state: 'unverified_remote_active',
    });
    lsStateSeq = ['RUN_STATE_IDLE'];
    lsPollCount = 0;
    const reclaimed = await acquireSessionLockWithReclaim({
      lockPath: sLockPath,
      meta: { owner: 'runner_session', provider: 'agy', sessionId: convId, runId: 'other-run', state: 'active' },
      store,
      provider: 'agy',
      sessionId: convId,
      runtimePaths: rp,
    });
    assert.equal(reclaimed.ok, true);
    const [syncedAtt] = await store.listRunAttempts(run.id);
    assert.equal(syncedAtt.executionStopState, 'confirmed_stopped');

    // 3. Simplified pragmatic deletion eligibility: non-running tickets (completed/paused/draft) are
    //    always deletable even with historical unverified attempt ledgers; ONLY actively running runs
    //    or runs holding a live process lock are blocked!
    const historicalUnverified = {
      ...syncedAtt,
      deliveryState: 'terminal',
      workCompletedEvidence: true,
      settlementState: 'committed_to_history',
      executionStopState: 'unverified',
      lastBackgroundTasksEvidence: 'confirmed_empty',
    };
    const eligCompleted = await evaluateRunDeletionEligibility(finished, {
      attempts: [historicalUnverified],
      runtimePaths: rp,
    });
    assert.equal(eligCompleted.eligible, true);

    const eligPaused = await evaluateRunDeletionEligibility(
      { ...finished, status: 'paused_for_user' },
      { attempts: [historicalUnverified], runtimePaths: rp },
    );
    assert.equal(eligPaused.eligible, true);

    const eligRunning = await evaluateRunDeletionEligibility({ ...finished, status: 'running' });
    assert.equal(eligRunning.eligible, false);
    assert.equal(eligRunning.code, 'RUNNING');

    const eligInProcess = await evaluateRunDeletionEligibility(finished, { isActiveInProcess: true });
    assert.equal(eligInProcess.eligible, false);
    assert.equal(eligInProcess.code, 'ACTIVE_IN_PROCESS');

    const eligLiveLock = await evaluateRunDeletionEligibility(finished, {
      runLock: { pid: process.pid, owner: 'orchestrator' },
    });
    assert.equal(eligLiveLock.eligible, false);
    assert.equal(eligLiveLock.code, 'LOCK_ACTIVE');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Cleanup defaults to deleting managed background conversations across executor, MCP tool, and UI entries while protecting visible primary sessions', async () => {
  const tmp = await makeTempDir('rh-default-delete-');
  try {
    const ws = path.join(tmp, 'ws');
    await fs.mkdir(ws, { recursive: true });
    const rp = createRuntimePaths({ stateDir: path.join(tmp, 'state'), defaultWorkspace: ws });
    const store = new ReviewHubStore(rp);

    const run = await store.createRun({
      title: '默认彻底删除受管后台对话测试',
      workspacePath: ws,
      participants: {
        designer: normalizeParticipant('designer', {
          label: '主责设计 D',
          provider: 'agy',
          mode: 'existing',
          sessionId: 'agy-primary-visible-d',
          creationOrigin: 'user_existing',
          defaultWritePolicy: 'workspace-write',
        }),
        reviewer1: normalizeParticipant('reviewer1', {
          label: '评审 1',
          provider: 'agy',
          mode: 'new',
          sessionId: 'agy-rev-hidden-1',
          creationOrigin: 'hub_spawned',
          defaultWritePolicy: 'read-only',
        }),
        reviewer2: normalizeParticipant('reviewer2', {
          label: '评审 2',
          provider: 'codex',
          mode: 'new',
          sessionId: 'codex-exec-rev-2',
          creationOrigin: 'hub_spawned',
          defaultWritePolicy: 'read-only',
        }),
      },
      steps: [
        normalizeStep({ id: 's1', name: '评审', kind: 'parallel_review', participants: ['reviewer1', 'reviewer2'], writePolicy: 'read-only' }),
      ],
    });
    const completed = await store.mutateRun(run.id, (cur) => {
      cur.status = 'completed';
      cur.spawnedSessions = [
        { provider: 'agy', sessionId: 'agy-rev-hidden-1', role: 'reviewer1', creationOrigin: 'hub_spawned', autoArchived: true },
        { provider: 'codex', sessionId: 'codex-exec-rev-2', role: 'reviewer2', creationOrigin: 'hub_spawned', codexChannel: 'exec' },
      ];
    });

    const agyCalls = [];
    const codexCalls = [];
    const report = await executeCleanup({
      store,
      workspacePath: ws,
      runTargets: [{ runId: completed.id, expectedVersion: completed.version }],
      agyConversations: [],
      runtimePaths: rp,
      dispatchConversationCleanup: async ({ action, agyIds }) => {
        agyCalls.push({ action, agyIds });
        return { ok: true, deletedCount: agyIds.length, archivedCount: 0, deletedIds: agyIds, archivedIds: [], failedIds: [], protectedIds: [], warnings: [] };
      },
      verifyCodexThreadFn: async () => ({ status: 'clean_hidden_exec' }),
      executeCodexCleanupFn: async ({ threadId, action }) => {
        codexCalls.push({ threadId, action });
        return { ok: true, action };
      },
    });

    assert.equal(report.deletedRuns, 1);
    assert.deepEqual(agyCalls, [{ action: 'delete', agyIds: ['agy-rev-hidden-1'] }]);
    assert.deepEqual(codexCalls, [{ threadId: 'codex-exec-rev-2', action: 'delete' }]);
    assert.equal(report.deletedConversations, 2);

    const [appToolsSrc, uiStateSrc, mainEventsSrc, modalEventsSrc] = await Promise.all([
      fs.readFile(path.join(PLUGIN_ROOT, 'scripts', 'mcp', 'app-tools.mjs'), 'utf8'),
      fs.readFile(path.join(PLUGIN_ROOT, 'ui-src', 'ui-state.mjs'), 'utf8'),
      fs.readFile(path.join(PLUGIN_ROOT, 'ui-src', 'events', 'main-events.mjs'), 'utf8'),
      fs.readFile(path.join(PLUGIN_ROOT, 'ui-src', 'events', 'modal-events.mjs'), 'utf8'),
    ]);
    assert.match(appToolsSrc, /conversationAction:.*\.default\('delete'\)/);
    assert.match(uiStateSrc, /conversationAction:\s*'delete'/);
    assert.match(mainEventsSrc, /conversationAction:\s*'delete'/);
    assert.match(modalEventsSrc, /conversationAction:\s*f\.conversationAction\s*\|\|\s*'delete'/);

    // Verify cleanup preview: unstarted draft/idle runs are NOT defaultSelected, and user_existing Design D produces 0 warnings!
    const draftRun = await store.createRun({
      title: '尚未启动的新草案',
      workspacePath: ws,
      participants: {
        designer: normalizeParticipant('designer', {
          label: '主责设计 D',
          provider: 'agy',
          mode: 'existing',
          sessionId: 'agy-primary-visible-d',
          creationOrigin: 'user_existing',
          defaultWritePolicy: 'workspace-write',
        }),
      },
      steps: [normalizeStep({ id: 's1', name: '设计', kind: 'execute', participants: ['designer'] })],
    });
    const errRun = await store.createRun({
      title: '已报错历史单',
      workspacePath: ws,
      participants: {
        designer: normalizeParticipant('designer', {
          label: '主责设计 D',
          provider: 'agy',
          mode: 'existing',
          sessionId: 'agy-primary-visible-d',
          creationOrigin: 'user_existing',
          defaultWritePolicy: 'workspace-write',
        }),
      },
      steps: [normalizeStep({ id: 's1', name: '设计', kind: 'execute', participants: ['designer'] })],
    });
    await store.mutateRun(errRun.id, (cur) => { cur.status = 'error'; });
    const preview = await scanCleanupCandidates({ store, workspacePath: ws, agyConversations: [], runtimePaths: rp });
    const draftItem = preview.runs.find((r) => r.id === draftRun.id);
    const errItem = preview.runs.find((r) => r.id === errRun.id);
    assert.equal(draftItem.blocked, false);
    assert.equal(draftItem.defaultSelected, false, 'unstarted draft ticket must NOT be auto-selected for cleanup');
    assert.equal(draftItem.unprovableLegacySessionCount, 0, 'user_existing Design D must NOT trigger unprovable legacy warning');
    assert.equal(errItem.defaultSelected, true, 'error ticket should be defaultSelected');
    assert.deepEqual(preview.warnings, [], 'normal user_existing Design D runs must produce zero scary yellow warnings');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('attachWindowsJobContainment binds without csc.exe and genuinely kills child process on job release (Windows)', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only Job Object containment test');
    return;
  }
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], {
    windowsHide: true,
    stdio: 'ignore',
  });
  try {
    let exited = false;
    const exitPromise = new Promise((resolve) => {
      child.once('exit', () => {
        exited = true;
        resolve();
      });
    });
    const hold = await attachWindowsJobContainment(child.pid);
    assert.equal(hold.contained, true, `expected containment success, got ${hold.mode} ${hold.detail || ''}`);
    assert.equal(hold.mode, 'windows_job_object');
    assert.equal(exited, false, 'child must stay alive while Job Object handle is held');

    const rel = await hold.release();
    assert.equal(rel?.released, true);
    await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 1500))]);
    assert.equal(exited, true, 'JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE must terminate child when job handle closes');
  } finally {
    try { child.kill(); } catch {}
  }
});

test('listCodexModels respects live models_cache priority without stale version pinning, presets/store hydrate dynamically, and MCP reminds AI to pick latest models', async () => {
  const tmp = await makeTempDir('rh-latest-codex-');
  try {
    const codexHome = path.join(tmp, 'codex-home');
    const stateDir = path.join(tmp, 'state');
    const ws = path.join(tmp, 'ws');
    await Promise.all([
      fs.mkdir(codexHome, { recursive: true }),
      fs.mkdir(ws, { recursive: true }),
    ]);
    await fs.writeFile(
      path.join(codexHome, 'models_cache.json'),
      JSON.stringify({
        models: [
          {
            slug: 'gpt-6.2-astra',
            display_name: 'GPT-6.2-Astra',
            priority: 2,
            supported_reasoning_levels: [{ effort: 'high' }, { effort: 'ultra' }],
          },
          {
            slug: 'gpt-6.4-astra',
            display_name: 'GPT-6.4-Astra',
            priority: 1,
            supported_reasoning_levels: [{ effort: 'high' }, { effort: 'max' }, { effort: 'ultra' }, { effort: 'persistent' }],
          },
        ],
      }),
      'utf8',
    );
    const rp = createRuntimePaths({ stateDir, codexHomeDir: codexHome, defaultWorkspace: ws, isolated: true });
    const models = await listCodexModels(rp);
    assert.equal(models[0].slug, 'gpt-6.4-astra', 'must honor Codex priority=1 instead of hard-pinning gpt-6.2-astra');
    assert.equal(models[0].highestEffort, 'ultra', 'must select ultra (not persistent) as highest standard review effort');
    assert.equal(models[1].slug, 'gpt-6.2-astra');

    // Dynamic preset & store hydration uses live discovered top model when omitted, while preserving explicit choices
    const built = buildPresetWorkflow('design_led_full', {
      defaultCodexModel: models[0].slug,
      defaultCodexEffort: models[0].highestEffort,
    });
    assert.equal(built.participants.reviewer2.model, 'gpt-6.4-astra');

    const store = new ReviewHubStore(rp);
    const autoRun = await store.createRun(
      { title: 'Auto latest', workspacePath: ws, presetId: 'design_led_full' },
      { defaultCodexModel: models[0].slug, defaultCodexEffort: models[0].highestEffort },
    );
    assert.equal(autoRun.participants.reviewer2.model, 'gpt-6.4-astra');

    const explicitRun = await store.createRun(
      {
        title: 'Explicit older model preserved',
        workspacePath: ws,
        presetId: 'fast_code_review',
        participants: {
          implementer: { provider: 'agy', mode: 'new' },
          reviewer1: { provider: 'agy', mode: 'new' },
          reviewer2: { provider: 'codex', mode: 'new', model: 'gpt-6.2-astra', effort: 'ultra' },
        },
      },
      { defaultCodexModel: models[0].slug, defaultCodexEffort: models[0].highestEffort },
    );
    assert.equal(explicitRun.participants.reviewer2.model, 'gpt-6.2-astra', 'explicitly specified model must not be silently overwritten');

    // MCP schema & inspect prompts must contain zero stale gpt-6.2-astra examples and clearly remind AI to pick latest
    const mcpSrc = await fs.readFile(path.join(PLUGIN_ROOT, 'scripts', 'mcp-server.mjs'), 'utf8');
    assert.equal(mcpSrc.includes('gpt-6.2-astra'), false, 'mcp-server.mjs must not hardcode stale gpt-6.2-astra examples');
    assert.ok(mcpSrc.includes('latestAvailable'), 'review_hub_inspect must expose live latestAvailable models');
    assert.ok(mcpSrc.includes('模型提醒'), 'propose_workflow must emit a gentle non-blocking tip when a newer Codex model exists');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
