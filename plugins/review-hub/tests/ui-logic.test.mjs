import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STATUS_META,
  VERDICT_META,
  ACTION_META,
  getStatusMeta,
  getVerdictMeta,
  getActionMeta,
  getLivePhaseMeta,
  getParticipantLatestConclusion,
  getParticipantCardStatus,
  getParticipantActivityView,
  detectSidePaneSurface,
  resolveRunListLayout,
  resolveProjectMatchedConversationClient,
  resetDraftForWorkspaceChange,
  buildInitialUiState,
  bumpUserActionSeq,
  acceptHubState,
  makeNewStepClient,
} from '../ui-src/ui-logic.mjs';
import {
  projectRunSummariesForHost,
  resolveDefaultRunIdForConversation,
} from '../scripts/engine.mjs';

test('Single Chinese display dictionary maps all statuses, verdicts, actions, live phases, and server-projected staleRunning cleanly', () => {
  const rawStatuses = [
    'draft',
    'idle',
    'running',
    'paused_for_user',
    'paused_interrupted',
    'paused_context_high',
    'paused_gate',
    'paused_step',
    'completed',
    'error',
  ];
  for (const s of rawStatuses) {
    const meta = getStatusMeta(s);
    assert.ok(meta.label && !/[a-z_]{4,}/.test(meta.label), `status ${s} must map to plain Chinese, got ${meta.label}`);
  }
  // Server-projected staleRunning overrides running status
  const stale = getStatusMeta('running', { staleRunning: true });
  assert.match(stale.label, /后台已中断/);
  assert.equal(stale.cls, 'critical');

  for (const v of Object.keys(VERDICT_META)) {
    assert.ok(!/[a-z_]{4,}/.test(getVerdictMeta(v).label));
  }
  for (const a of Object.keys(ACTION_META)) {
    assert.ok(!/[A-Z_]{4,}/.test(getActionMeta(a).label));
  }

  // Submitted-waiting-peer live badge shows plain Chinese without leaking verdict
  const submitted = getLivePhaseMeta('submitted_waiting_peer', { isReviewStep: true });
  assert.match(submitted.label, /本轮已交卷/);
  assert.equal(submitted.cls, 'healthy');
  assert.equal(getLivePhaseMeta('running', { isReviewStep: true }).label, '⏳ 评审中');
  assert.equal(Object.keys(STATUS_META).length, 10);
});

test('acceptHubState rejects stale background polls (prevents 80%->20% regression AND deleted-run resurrection), enforces monotonic cursors & draft preservation', () => {
  const st = buildInitialUiState();

  // 1. Initial summaryOnly payload from open_review_hub triggers hydration without clobbering
  const sumRes = acceptHubState(
    st,
    {
      summaryOnly: true,
      defaultWorkspace: 'D:\\repo',
      system: { sidecarOnline: true, codexAvailable: false },
      runs: [{ id: 'rh-1', title: '任务 1', status: 'running', version: 2, totalSteps: 2, currentStepIndex: 0 }],
      selectedRunId: 'rh-1',
    },
    { source: 'tool_result', force: true },
  );
  assert.equal(sumRes.accepted, true);
  assert.equal(sumRes.needsHydrate, true);
  assert.equal(st.selectedRunId, 'rh-1');

  // 2. Full hydration lands with v2, context 80% at t=1000, liveCursor seq=5
  acceptHubState(
    st,
    {
      summaryOnly: false,
      system: { sidecarOnline: true },
      runs: [{ id: 'rh-1', title: '任务 1', status: 'running', version: 2, totalSteps: 2, currentStepIndex: 0 }],
      selectedRunId: 'rh-1',
      selectedRunVersion: 2,
      selectedRun: { id: 'rh-1', title: '任务 1', status: 'running', version: 2, steps: [] },
      selectedParticipantContexts: { designer: { available: true, pct: 80 } },
      contextsSampledAtMs: 1000,
      liveActivity: {
        unchanged: false,
        cursor: { executionId: 'ex-1', stepId: 's1', stepRunCount: 1, bufferGeneration: 1, seq: 5 },
        slots: { reviewer1: { phase: 'running' } },
        events: [{ seq: 5, summary: '评审中' }],
      },
    },
    { source: 'manual', force: true },
  );
  assert.equal(st.selectedParticipantContexts.designer.pct, 80);

  // 3. Background poll starts BEFORE user clicks "Refresh Capacity" (after /compact dropped context to 20%)
  const bgReqSeq = st.latestUserActionSeq;
  bumpUserActionSeq(st); // User clicks manual refresh!
  acceptHubState(
    st,
    {
      summaryOnly: false,
      runs: [{ id: 'rh-1', title: '任务 1', status: 'paused_context_high', version: 3, totalSteps: 2, currentStepIndex: 0 }],
      selectedRunId: 'rh-1',
      selectedRunVersion: 3,
      selectedRun: { id: 'rh-1', title: '任务 1', status: 'paused_context_high', version: 3, steps: [] },
      selectedParticipantContexts: { designer: { available: true, pct: 20 } },
      contextsSampledAtMs: 2000,
    },
    { source: 'manual', force: true },
  );
  assert.equal(st.selectedParticipantContexts.designer.pct, 20);

  // Stale in-flight background poll returns with old 80% and old run list -> MUST BE REJECTED!
  const staleRes = acceptHubState(
    st,
    {
      summaryOnly: false,
      runs: [{ id: 'rh-1', title: '任务 1', status: 'running', version: 2, totalSteps: 2, currentStepIndex: 0 }],
      selectedRunId: 'rh-1',
      selectedRunVersion: 2,
      selectedRun: { id: 'rh-1', title: '任务 1', status: 'running', version: 2, steps: [] },
      selectedParticipantContexts: { designer: { available: true, pct: 80 } },
      contextsSampledAtMs: 900,
    },
    { source: 'background', requestSeq: bgReqSeq },
  );
  assert.equal(staleRes.accepted, false);
  assert.equal(staleRes.reason, 'STALE_BACKGROUND_SEQ');
  assert.equal(st.selectedParticipantContexts.designer.pct, 20, '80% must NEVER overwrite fresh 20%');
  assert.equal(st.selectedRunFull.version, 3);

  // 4. Stale background poll also cannot resurrect a deleted run!
  const bgBeforeDeleteSeq = st.latestUserActionSeq;
  bumpUserActionSeq(st); // User deletes rh-1
  acceptHubState(st, { summaryOnly: false, runs: [], selectedRunId: null }, { source: 'manual', force: true });
  assert.equal(st.hub.runs.length, 0);
  const resurrectAttempt = acceptHubState(
    st,
    {
      summaryOnly: false,
      runs: [{ id: 'rh-1', title: '任务 1', status: 'completed', version: 3 }],
      selectedRunId: 'rh-1',
      selectedRun: { id: 'rh-1', title: '任务 1', status: 'completed', version: 3 },
    },
    { source: 'background', requestSeq: bgBeforeDeleteSeq },
  );
  assert.equal(resurrectAttempt.accepted, false);
  assert.equal(st.hub.runs.length, 0, 'deleted run must NEVER be resurrected by stale poll');

  // 5. Decision draft preservation: NEVER clears on VERSION_CONFLICT or mismatching cmdId; clears ONLY on matching acceptedCmdId!
  st.decisionDraftByRunId['rh-2'] = '我的中文拍板决定：保留原设计，仅修复边界';
  st.pendingCmdIdByRunId['rh-2'] = 'cmd-abc';
  acceptHubState(
    st,
    {
      summaryOnly: false,
      runs: [{ id: 'rh-2', title: '任务 2', status: 'paused_for_user', version: 4 }],
      selectedRunId: 'rh-2',
      selectedRun: { id: 'rh-2', title: '任务 2', status: 'paused_for_user', version: 4 },
      acceptedCmdId: 'cmd-other',
    },
    { source: 'manual', force: true },
  );
  assert.equal(st.decisionDraftByRunId['rh-2'], '我的中文拍板决定：保留原设计，仅修复边界');

  acceptHubState(
    st,
    {
      summaryOnly: false,
      runs: [{ id: 'rh-2', title: '任务 2', status: 'running', version: 5 }],
      selectedRunId: 'rh-2',
      selectedRun: { id: 'rh-2', title: '任务 2', status: 'running', version: 5 },
      acceptedCmdId: 'cmd-abc',
    },
    { source: 'manual', force: true },
  );
  assert.equal(st.decisionDraftByRunId['rh-2'], undefined, 'draft clears strictly when matching acceptedCmdId returns');
});

test('resolveProjectMatchedConversationClient & resetDraftForWorkspaceChange prevent cross-project conversation & doc leakage', () => {
  const convs = [
    { id: 'conv-other-newest', title: '另一个项目的最新对话', cwd: 'D:\\other-project' },
    { id: 'conv-ws-a', title: '项目 A 的对话', cwd: 'D:\\project-a' },
    { id: 'conv-ws-b', title: '项目 B 的对话', cwd: 'D:\\project-b' },
  ];

  // Unmatched workspace C MUST return null (mode='new'), NEVER binding machine-wide newest `conv-other-newest`!
  const forC = resolveProjectMatchedConversationClient({
    agyConversations: convs,
    workspacePath: 'D:\\project-c',
    currentHostConvId: 'conv-other-newest',
  });
  assert.equal(forC, null);

  // Matched workspace B returns conv-ws-b
  const forB = resolveProjectMatchedConversationClient({
    agyConversations: convs,
    workspacePath: 'd:/project-b/',
    currentHostConvId: 'conv-ws-a',
  });
  assert.equal(forB?.id, 'conv-ws-b');

  // Switching draft workspace A -> B clears BOTH checked docs AND manualText together and updates bound conversation!
  const draft = {
    workspacePath: 'D:\\project-a',
    attachments: {
      workspacePath: 'D:\\project-a',
      checked: ['docs/a-spec.md'],
      manualText: 'docs/a-manual.md',
    },
    participants: {
      designer: { id: 'designer', provider: 'agy', mode: 'existing', sessionId: 'conv-ws-a' },
    },
  };
  resetDraftForWorkspaceChange(draft, 'D:\\project-b', { pickers: { agyConversations: convs } });
  assert.deepEqual(draft.attachments.checked, []);
  assert.equal(draft.attachments.manualText, '');
  assert.equal(draft.participants.designer.sessionId, 'conv-ws-b');

  // Switching to workspace C with no matching conversation switches designer cleanly to mode='new'
  resetDraftForWorkspaceChange(draft, 'D:\\project-c', { pickers: { agyConversations: convs } });
  assert.equal(draft.participants.designer.mode, 'new');
  assert.equal(draft.participants.designer.sessionId, null);

  // makeNewStepClient respects honest permissions (triage defaults workspace-write & auto-links downstream execute)
  const execStep = makeNewStepClient('execute', { implementer: { id: 'implementer' } }, []);
  const triageWithExec = makeNewStepClient('triage', { designer: { id: 'designer' } }, [execStep]);
  assert.equal(triageWithExec.writePolicy, 'workspace-write');
  assert.equal(triageWithExec.triageMode, 'delegate_to_execute');
  assert.equal(triageWithExec.delegateTargetStepId, execStep.id);

  const triageSolo = makeNewStepClient('triage', { designer: { id: 'designer' } }, []);
  assert.equal(triageSolo.writePolicy, 'workspace-write');
  assert.equal(triageSolo.triageMode, 'direct_fix');
  assert.equal(triageSolo.delegateTargetStepId, null);
});

test('getParticipantLatestConclusion and getParticipantCardStatus project clean tags & live badges for zero-tab participant cards', () => {
  const run = {
    status: 'running',
    currentStepIndex: 0,
    steps: [
      { id: 'rev', name: '设计双审', kind: 'parallel_review', participants: ['reviewer1', 'reviewer2'] },
      { id: 'tri', name: 'D 裁决', kind: 'triage', participants: ['designer'] },
    ],
    participants: {
      designer: { id: 'designer', label: '设计对话 D' },
      reviewer1: { id: 'reviewer1', label: '评审 1' },
      reviewer2: { id: 'reviewer2', label: '评审 2' },
    },
    history: [
      {
        kind: 'parallel_review',
        stepName: '设计双审',
        iteration: 1,
        reviewers: [
          {
            participantId: 'reviewer1',
            parseOk: true,
            verdict: 'pass',
            patchRisk: 'none',
            issues: [],
            summary: '第一轮无阻塞。',
          },
          {
            participantId: 'reviewer2',
            parseOk: true,
            verdict: 'issues_found',
            patchRisk: 'confirmed_patch',
            issues: [
              { id: 'R2-1', severity: 'P1', title: '补丁' },
              { id: 'R2-2', severity: 'P0', title: '死锁' },
            ],
            summary: '发现 2 项高危问题。',
          },
        ],
      },
      {
        kind: 'triage',
        stepName: 'D 裁决',
        iteration: 1,
        participantId: 'designer',
        summary: '已采纳 1 项，1 项交你拍板。',
        parsed: {
          dispositions: [
            { issue_id: 'R2-1', action: 'ACCEPT_FIX' },
            { issue_id: 'R2-2', action: 'ESCALATE_USER' },
          ],
        },
      },
    ],
  };

  const cR1 = getParticipantLatestConclusion(run, 'reviewer1');
  assert.equal(cR1.hasConclusion, true);
  assert.equal(cR1.tagLabel, '✅ 已通过');
  assert.equal(cR1.tagCls, 'healthy');

  const cR2 = getParticipantLatestConclusion(run, 'reviewer2');
  assert.equal(cR2.tagLabel, '🚨 补丁风险 · 2 项');
  assert.equal(cR2.tagCls, 'critical');

  const cD = getParticipantLatestConclusion(run, 'designer');
  assert.equal(cD.tagLabel, '⚖️ 采纳 1 · 拍板 1');
  assert.equal(cD.tagCls, 'critical');

  const cNone = getParticipantLatestConclusion(run, 'unknown_slot');
  assert.equal(cNone.hasConclusion, false);
  assert.equal(cNone.tagLabel, '暂无结论');

  // Live card status pills during running parallel review
  const liveActivity = {
    slots: {
      reviewer1: { phase: 'submitted_waiting_peer', elapsedSec: 45 },
      reviewer2: { phase: 'running', startedAtMs: 1000, elapsedSec: 75 },
    },
  };
  const stR1 = getParticipantCardStatus(run, 'reviewer1', { liveActivity, nowMs: 80_000 });
  assert.match(stR1.label, /本轮已交卷/);
  assert.equal(stR1.isSubmitted, true);

  const stR2 = getParticipantCardStatus(run, 'reviewer2', { liveActivity, nowMs: 81_000 });
  assert.match(stR2.label, /⏳ 评审中 1分20秒/);

  const stD = getParticipantCardStatus(run, 'designer', { liveActivity, nowMs: 81_000 });
  assert.equal(stD.label, '待命');
});

test('Side-pane layout hides left task list while wide full-page keeps collapsible sidebar, and conversation auto-binding picks exact bound run with zero UUID leak', () => {
  // 1. Official Antigravity surface detection via hostCapabilities
  assert.equal(detectSidePaneSurface({ message: {}, serverTools: {} }), true);
  assert.equal(detectSidePaneSurface({ updateModelContext: {} }), true);
  assert.equal(detectSidePaneSurface({ serverTools: {}, openLinks: {} }), false);
  assert.equal(detectSidePaneSurface(null), null);

  // 2. Layout rules: side pane ALWAYS hides permanent sidebar; narrow view hides it; wide global shows it unless collapsed
  const spWide = resolveRunListLayout({ isSidePane: true, viewportWidth: 1400 });
  assert.equal(spWide.showSidebar, false);
  assert.equal(spWide.useDropdownSwitcher, true);
  assert.equal(spWide.canPinSidebar, false);

  const narrowGlobal = resolveRunListLayout({ isSidePane: false, viewportWidth: 900 });
  assert.equal(narrowGlobal.showSidebar, false);
  assert.equal(narrowGlobal.useDropdownSwitcher, true);

  const wideGlobal = resolveRunListLayout({ isSidePane: false, viewportWidth: 1360 });
  assert.equal(wideGlobal.showSidebar, true);
  assert.equal(wideGlobal.useDropdownSwitcher, false);
  assert.equal(wideGlobal.canPinSidebar, true);

  const wideCollapsed = resolveRunListLayout({
    isSidePane: false,
    viewportWidth: 1360,
    sidebarOverride: 'hidden',
  });
  assert.equal(wideCollapsed.showSidebar, false);
  assert.equal(wideCollapsed.useDropdownSwitcher, true);
  assert.equal(wideCollapsed.canPinSidebar, true);

  // 3. Conversation auto-binding + privacy-safe summary projection (zero raw sessionIds leaked!)
  const rawSummaries = [
    {
      id: 'rh-other-newest',
      title: '其他对话的最新任务',
      status: 'running',
      updatedAtMs: 5000,
      _boundSessionIds: ['conv-other'],
      _boundPrimarySessionIds: ['conv-other'],
    },
    {
      id: 'rh-mine-done',
      title: '本对话已完成任务',
      status: 'completed',
      updatedAtMs: 4000,
      _boundSessionIds: ['conv-me'],
      _boundPrimarySessionIds: ['conv-me'],
    },
    {
      id: 'rh-mine-reviewer',
      title: '本对话仅作为评审员的进行中任务',
      status: 'paused_step',
      updatedAtMs: 3500,
      _boundSessionIds: ['conv-me'],
      _boundPrimarySessionIds: ['conv-someone'],
    },
    {
      id: 'rh-mine-primary-active',
      title: '本对话主责的运行中任务',
      status: 'running',
      updatedAtMs: 3000,
      _boundSessionIds: ['conv-me', 'conv-rev1'],
      _boundPrimarySessionIds: ['conv-me'],
    },
  ];

  // Actively running primary-bound run wins over newer completed, reviewer-only, or other-conversation runs!
  const pickMine = resolveDefaultRunIdForConversation(rawSummaries, { currentConversationId: 'conv-me' });
  assert.equal(pickMine.resolvedRunId, 'rh-mine-primary-active');
  assert.equal(pickMine.noBoundRunForCurrentConv, false);

  // When NO run is actively running, a newer completed primary run MUST NOT be hijacked by an older abandoned paused_interrupted run!
  const summariesAfterComplete = [
    rawSummaries[0],
    rawSummaries[1], // rh-mine-done (completed, updatedAtMs: 4000)
    rawSummaries[2], // rh-mine-reviewer (paused_step, updatedAtMs: 3500)
    { ...rawSummaries[3], status: 'paused_interrupted' }, // older stopped run (updatedAtMs: 3000)
  ];
  const pickNewestPrimary = resolveDefaultRunIdForConversation(summariesAfterComplete, {
    currentConversationId: 'conv-me',
    selectionSource: 'auto',
  });
  assert.equal(pickNewestPrimary.resolvedRunId, 'rh-mine-done');
  // Auto-polling while already viewing a just-completed run bound to currentConversationId stays on it!
  const stayOnCompleted = resolveDefaultRunIdForConversation(summariesAfterComplete, {
    selectedRunId: 'rh-mine-done',
    currentConversationId: 'conv-me',
    selectionSource: 'auto',
  });
  assert.equal(stayOnCompleted.resolvedRunId, 'rh-mine-done');

  // Explicit selectedRunId always wins (user manually switching to inspect another run)
  const pickExplicit = resolveDefaultRunIdForConversation(rawSummaries, {
    selectedRunId: 'rh-other-newest',
    currentConversationId: 'conv-me',
  });
  assert.equal(pickExplicit.resolvedRunId, 'rh-other-newest');
  assert.equal(pickExplicit.noBoundRunForCurrentConv, false);

  // Brand-new conversation with zero bound runs returns null + noBoundRunForCurrentConv=true
  const pickUnbound = resolveDefaultRunIdForConversation(rawSummaries, {
    currentConversationId: 'conv-brand-new',
  });
  assert.equal(pickUnbound.resolvedRunId, null);
  assert.equal(pickUnbound.noBoundRunForCurrentConv, true);

  // Global full-page view (no conversationId) picks newest run
  const pickGlobal = resolveDefaultRunIdForConversation(rawSummaries, { currentConversationId: null });
  assert.equal(pickGlobal.resolvedRunId, 'rh-other-newest');
  assert.equal(pickGlobal.noBoundRunForCurrentConv, false);

  // Projected summaries strip internal `_bound*SessionIds` completely (zero UUID leak!)
  const projected = projectRunSummariesForHost(rawSummaries, 'conv-me');
  for (const s of projected) {
    assert.equal('_boundSessionIds' in s, false);
    assert.equal('_boundPrimarySessionIds' in s, false);
    assert.equal(JSON.stringify(s).includes('conv-me'), false);
    assert.equal(JSON.stringify(s).includes('conv-other'), false);
  }
  assert.equal(projected.find((s) => s.id === 'rh-mine-primary-active').boundToCurrentConv, true);
  assert.equal(projected.find((s) => s.id === 'rh-mine-primary-active').boundPrimaryToCurrentConv, true);
  assert.equal(projected.find((s) => s.id === 'rh-other-newest').boundToCurrentConv, false);

  // 4. acceptHubState honors noBoundRunForCurrentConv=true and does NOT force-select unrelated runs[0]
  const st = buildInitialUiState();
  const rSum = acceptHubState(
    st,
    {
      summaryOnly: true,
      runs: projected,
      selectedRunId: null,
      noBoundRunForCurrentConv: true,
    },
    { source: 'tool_result', force: true },
  );
  assert.equal(rSum.accepted, true);
  assert.equal(st.selectedRunId, null);
  assert.equal(st.noBoundRunForCurrentConv, true);

  const rFull = acceptHubState(
    st,
    {
      summaryOnly: false,
      runs: projected,
      selectedRunId: null,
      noBoundRunForCurrentConv: true,
    },
    { source: 'manual', force: true },
  );
  assert.equal(rFull.reason, 'NO_BOUND_RUN');
  assert.equal(st.selectedRunId, null);
  assert.equal(st.selectedRunFull, null);
});

test('getParticipantActivityView projects Fig-1 live actions, submitted peer notice, failed state, and idle summary cleanly', () => {
  const run = {
    status: 'running',
    currentStepIndex: 0,
    steps: [
      { id: 'rev', name: '代码双审', kind: 'parallel_review', participants: ['reviewer1', 'reviewer2'] },
      { id: 'tri', name: '裁决', kind: 'triage', participants: ['owner'] },
    ],
    participants: {
      owner: { id: 'owner', label: '本对话' },
      reviewer1: { id: 'reviewer1', label: '评审 1' },
      reviewer2: { id: 'reviewer2', label: '评审 2' },
    },
    history: [],
  };
  const liveActivity = {
    slots: {
      reviewer1: {
        phase: 'running',
        startedAtMs: 1000,
        elapsedSec: 12,
        currentAction: '查看 providers.mjs #L250-450',
        recentActions: [
          { label: '查看 engine.mjs #L1-120', done: true },
          { label: '查看 providers.mjs #L250-450', done: false },
        ],
      },
      reviewer2: {
        phase: 'submitted_waiting_peer',
        startedAtMs: 1000,
        elapsedSec: 45,
        toolCallCount: 6,
      },
    },
  };

  const v1 = getParticipantActivityView(run, 'reviewer1', { liveActivity, nowMs: 16_000 });
  assert.equal(v1.mode, 'live');
  assert.equal(v1.headline, '查看 providers.mjs #L250-450');
  assert.equal(v1.steps.length, 2);
  assert.equal(v1.elapsedLabel, '15秒');

  const v2 = getParticipantActivityView(run, 'reviewer2', { liveActivity, nowMs: 50_000 });
  assert.equal(v2.mode, 'submitted');
  assert.equal(v2.steps.length, 0);
  assert.equal(v2.toolCallCount, 6);

  const vOwner = getParticipantActivityView(run, 'owner', { liveActivity, nowMs: 50_000 });
  assert.equal(vOwner.mode, 'idle');
  assert.match(vOwner.headline, /待命中/);

  // Failed slot renders failed view
  const vFail = getParticipantActivityView(run, 'reviewer2', {
    liveActivity: { slots: { reviewer2: { phase: 'failed', summary: '执行遇到异常（PROVIDER_ERROR）' } } },
  });
  assert.equal(vFail.mode, 'failed');
  assert.match(vFail.headline, /异常/);
});
