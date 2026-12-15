import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRuntimePaths, listCodexSessions } from '../scripts/paths.mjs';
import { selectInspectConversations, buildInspectPayload } from '../scripts/engine.mjs';

test('listCodexSessions excludes archived sessions (any source), deleted ghost index rows, and exec threads while keeping active desktop sessions', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-codex-disc-'));
  try {
    const rp = createRuntimePaths({
      stateDir: path.join(root, 'state'),
      agyDataDir: path.join(root, 'agy'),
      codexHomeDir: path.join(root, 'codex'),
      defaultWorkspace: path.join(root, 'ws'),
      isolated: true,
    });
    const archivedDir = path.join(rp.codexHomeDir, 'archived_sessions');
    await fs.mkdir(rp.codexSessionsDir, { recursive: true });
    await fs.mkdir(archivedDir, { recursive: true });

    const wsA = path.join(root, 'ws-a');
    // 1. Active desktop session (in sessions/) -> MUST appear
    await fs.writeFile(
      path.join(rp.codexSessionsDir, 'rollout-active-desktop.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { cwd: wsA, source: 'vscode' } }) + '\n',
      'utf8',
    );
    // 2. Active exec session (in sessions/) -> MUST be hidden
    await fs.writeFile(
      path.join(rp.codexSessionsDir, 'rollout-active-exec.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { cwd: wsA, source: 'exec' } }) + '\n',
      'utf8',
    );
    // 3. Archived desktop session (in archived_sessions/) -> MUST be hidden even though source=vscode!
    await fs.writeFile(
      path.join(archivedDir, 'rollout-archived-desktop.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { cwd: wsA, source: 'vscode' } }) + '\n',
      'utf8',
    );
    // 4. Deleted ghost session (only in session_index.jsonl, no rollout file anywhere, no inline cwd/source) -> MUST be hidden!
    const indexRows = [
      { id: 'active-desktop', thread_name: '活跃桌面会话', updated_at: '2026-12-15T10:00:00Z' },
      { id: 'active-exec', thread_name: '[评审 2] 后台只读会话', updated_at: '2026-12-15T09:50:00Z' },
      { id: 'archived-desktop', thread_name: '已归档桌面会话', updated_at: '2026-12-15T09:40:00Z' },
      { id: 'deleted-ghost', thread_name: '[评审 2] 已删除旧索引', updated_at: '2026-12-15T09:30:00Z' },
    ];
    await fs.writeFile(rp.codexIndexPath, indexRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const listed = await listCodexSessions(20, rp);
    assert.deepEqual(listed.map((s) => s.id), ['active-desktop']);
    assert.equal(listed[0].source, 'vscode');
    assert.equal(listed[0].cwd, wsA);
    assert.equal('_hasInlineMeta' in listed[0], false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('selectInspectConversations pins current host conversation, filters to active workspace without cross-project bloat, and caps cleanly', () => {
  const convs = [
    { id: 'other-1', title: 'Other Project', cwd: 'D:\\work\\other-proj' },
    { id: 'host-parent', title: 'Host Root Chat', cwd: 'D:\\work' },
    { id: 'same-1', title: 'Same A', cwd: 'D:\\work\\target-proj' },
    { id: 'same-2', title: 'Same B', workspacePaths: ['d:/work/target-proj/'] },
    { id: 'other-2', title: 'Another Unrelated', cwd: '' },
    { id: 'same-3', title: 'Same C', cwd: 'D:\\work\\target-proj' },
  ];

  // With workspacePath: host first + matching workspace only (no cross-project padding!)
  const scoped = selectInspectConversations(convs, {
    workspacePath: 'D:\\work\\target-proj',
    currentConversationId: 'host-parent',
    limit: 3,
  });
  assert.deepEqual(scoped.map((c) => c.id), ['host-parent', 'same-1', 'same-2']);

  // Without workspacePath: falls back cleanly to host + newest up to limit
  const unscoped = selectInspectConversations(convs, {
    workspacePath: '',
    currentConversationId: 'host-parent',
    limit: 3,
  });
  assert.deepEqual(unscoped.map((c) => c.id), ['host-parent', 'other-1', 'same-1']);
});

test('buildInspectPayload returns lean default bundle with onDemandHints and expands conversations, models, runs & runId strictly on demand', () => {
  const ws = 'D:\\work\\target-proj';
  const sampleRuns = [
    {
      id: 'rh-active-1',
      version: 5,
      title: '运行中的主工单',
      status: 'running',
      currentStepIndex: 2,
      workspacePath: ws,
      participants: {
        designer: { id: 'designer', label: 'D', provider: 'agy', sessionId: 'secret-uuid-1111', defaultWritePolicy: 'workspace-write' },
      },
      steps: [
        { id: 's1', name: '设计双审', kind: 'parallel_review', status: 'passed', participants: ['reviewer1'] },
        { id: 's2', name: '定稿', kind: 'execute', status: 'done', participants: ['designer'] },
        { id: 's3', name: '实施代码', kind: 'execute', status: 'running', participants: ['implementer'] },
      ],
      invariants: ['单人自用'],
    },
    {
      id: 'rh-done-1',
      version: 99,
      title: '已完成历史工单',
      status: 'completed',
      currentStepIndex: 3,
      workspacePath: ws,
      participants: {},
      steps: [
        { id: 's1', name: '阶段1', kind: 'execute', status: 'done', participants: [] },
        { id: 's2', name: '阶段2', kind: 'execute', status: 'done', participants: [] },
        { id: 's3', name: '阶段3', kind: 'handoff', status: 'done', participants: [] },
      ],
    },
  ];
  const baseArgs = {
    currentConversationId: 'host-conv-1',
    workspacePath: ws,
    sidecarOnline: true,
    codexAvailable: true,
    preReviewCheckCommand: 'npm run check',
    preReviewCheckSource: 'auto_detected',
    riskAssessment: {
      tier: 'high',
      allowSingleReviewer: false,
      recommendedPresetId: 'd_triage_code_review',
      reasons: ['redundant'],
      summary: '高危改动',
      stats: { changedFileCount: 10 },
    },
    presets: [{ id: 'design_led_full', name: '全双盲', description: 'long desc' }],
    recentDocs: [{ path: 'docs/design.md', source: 'dirty', mtimeMs: 123456789 }],
    runs: sampleRuns,
    agyConversations: [
      { id: 'host-conv-1', title: 'Host', cwd: 'D:\\work', context: { available: true, pct: 40, health: 'healthy' } },
      { id: 'same-agy', title: 'Same', cwd: ws, context: { available: true, pct: 20, health: 'healthy' } },
      { id: 'other-agy', title: 'Other', cwd: 'D:\\work\\other', context: { available: true, pct: 10, health: 'healthy' } },
    ],
    codexSessions: [
      { id: 'same-codex', title: 'Codex Same', cwd: ws, context: { available: true, pct: 30, health: 'healthy' } },
      { id: 'other-codex', title: 'Codex Other', cwd: 'D:\\work\\other' },
    ],
    agyModels: [{ id: 'gemini-4-neon-xhigh', display: 'Gemini 4 Neon' }],
    codexModels: [{ slug: 'gpt-6.2-astra', highestEffort: 'ultra', efforts: ['low', 'ultra'], serviceTiers: [{ id: 'priority', name: 'Fast' }] }],
  };

  // 1. Default lean payload omits heavy sections, includes activeRuns + completedRunCount + clear onDemandHints
  const lean = buildInspectPayload(baseArgs);
  assert.equal('agyConversations' in lean, false);
  assert.equal('codexSessions' in lean, false);
  assert.equal('agyModels' in lean, false);
  assert.equal('codexModels' in lean, false);
  assert.equal('runs' in lean, false);
  assert.equal('runDetail' in lean, false);
  assert.equal(lean.activeRuns.length, 1);
  assert.equal(lean.activeRuns[0].id, 'rh-active-1');
  assert.equal(lean.activeRuns[0].progress, '3/3');
  assert.equal(lean.completedRunCount, 1);
  assert.deepEqual(lean.recentDocs, ['docs/design.md (dirty)']);
  assert.ok(lean.onDemandHints?.conversations?.includes('conversations'));
  assert.ok(lean.onDemandHints?.models?.includes('models'));
  assert.ok(lean.onDemandHints?.runs?.includes('runId'));
  assert.equal(JSON.stringify(lean).includes('secret-uuid-1111'), false);

  // 2. Explicit include + runId expands ONLY requested sections and clears satisfied hints
  const expanded = buildInspectPayload({
    ...baseArgs,
    include: ['conversations', 'models', 'runs'],
    runId: 'rh-active-1',
  });
  assert.deepEqual(expanded.agyConversations.map((c) => c.id), ['host-conv-1', 'same-agy']);
  assert.deepEqual(expanded.codexSessions.map((c) => c.id), ['same-codex']);
  assert.deepEqual(expanded.agyModels, ['gemini-4-neon-xhigh']);
  assert.deepEqual(expanded.codexModels, [{ slug: 'gpt-6.2-astra', highestEffort: 'ultra', serviceTiers: ['priority'] }]);
  assert.equal(expanded.runs.length, 2);
  assert.equal(expanded.runDetail.id, 'rh-active-1');
  assert.equal(expanded.runDetail.stepsOutline.length, 3);
  assert.equal('onDemandHints' in expanded, false);
  assert.equal(JSON.stringify(expanded).includes('secret-uuid-1111'), false);
});
