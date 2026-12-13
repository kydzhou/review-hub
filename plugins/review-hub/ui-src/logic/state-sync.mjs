import { normalizeWorkspacePathClient } from './draft-and-workspace.mjs';

// Pure UI state initialization, per-run decision draft isolation, monotonic snapshot acceptance,
// and live-cursor regression protection.
// Zero DOM dependencies so Node tests can verify every invariant directly.

export function buildInitialUiState() {
  return {
    hub: null,
    selectedRunFull: null,
    selectedRunId: null,
    selectedRunVersion: null,
    selectionSource: 'auto', // 'auto' | 'user' (R2-32)
    selectedParticipantContexts: {},
    contextsSampledAtMsByRunId: {},
    liveActivity: null,
    liveCursor: null,
    staleRunning: false,
    lastActivityAtMs: 0,
    pendingCleanupTasks: [],
    pendingStructuralRender: false, // Deferred full render while user is actively editing inputs (R2-36)
    pendingHydrateAfterEdit: false,
    pickers: null,
    pickersWorkspacePath: '',
    latestUserActionSeq: 0,
    lastAcceptedServerEpoch: '',
    lastAcceptedServerStartedAtMs: 0,
    retiredServerEpochs: [],
    lastAcceptedHubSeq: 0,
    lastAcceptedHubAtMs: 0,
    draftGeneration: 0,
    openingCreateModal: false,

    // Per-run isolated UI state (zero tabs!)
    flowEditorOpenByRunId: {},
    expandedSummaryPidByRunId: {},
    decisionDraftByRunId: {},
    decisionDraftSeqByRunId: {},
    pendingCmdIdByRunId: {},
    pendingCmdMetaByRunId: {},

    // Modals & inline editors
    isSidePane: null, // auto-detected from hostCapabilities on connect()
    sidebarOverride: null, // null | 'shown' | 'hidden' (only applies in wide full-page view)
    showRunSwitcher: false,
    noBoundRunForCurrentConv: false,
    showCreateModal: false,
    showCleanupModal: false,
    showMoreModal: false,
    directChat: null,
    collapsedActivityKeys: {},
    expandedHistoryIdx: null,
    cleanupPreview: null,
    cleanupForm: null,
    showSidecarHelp: false,
    editingParticipantId: null,
    addingParticipant: false,
    participantDraft: null,
    editingStepIndex: null,
    stepDraft: null,
    editingInvariants: false,
    invariantsDraft: '',
    editingSettings: false,
    settingsDraft: null,
    workspaceFixDraft: '',
    busy: false,
    quotaRefreshing: false,
    toast: null,
    draft: null,
    draftExpandedStepIdx: null,
  };
}

export function bumpUserActionSeq(state) {
  state.latestUserActionSeq = (Number(state.latestUserActionSeq) || 0) + 1;
  return state.latestUserActionSeq;
}

/**
 * Single authoritative decision-draft writer & command binder (R2-9):
 * Tracks per-run draft sequence & submitted text so a late ack for an older command
 * NEVER wipes newer text the user typed while waiting for confirmation!
 */
export function setDecisionDraft(state, runId, text) {
  if (!state || !runId) return 0;
  if (!state.decisionDraftByRunId) state.decisionDraftByRunId = {};
  if (!state.decisionDraftSeqByRunId) state.decisionDraftSeqByRunId = {};
  state.decisionDraftByRunId[runId] = String(text ?? '');
  const nextSeq = (Number(state.decisionDraftSeqByRunId[runId]) || 0) + 1;
  state.decisionDraftSeqByRunId[runId] = nextSeq;
  return nextSeq;
}

export function bindPendingDecisionCommand(state, runId, cmdId) {
  if (!state || !runId || !cmdId) return;
  if (!state.pendingCmdIdByRunId) state.pendingCmdIdByRunId = {};
  if (!state.pendingCmdMetaByRunId) state.pendingCmdMetaByRunId = {};
  const draftSeq = Number(state.decisionDraftSeqByRunId?.[runId] || 0);
  const submittedText = String(state.decisionDraftByRunId?.[runId] ?? '');
  state.pendingCmdIdByRunId[runId] = cmdId;
  state.pendingCmdMetaByRunId[runId] = { cmdId, draftSeq, submittedText };
}

export function compareLiveCursors(a, b) {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  if (a.executionId !== b.executionId) return 0;
  if (a.stepId !== b.stepId) return 0;
  if ((a.stepRunCount || 0) !== (b.stepRunCount || 0)) {
    return (a.stepRunCount || 0) - (b.stepRunCount || 0);
  }
  if ((a.bufferGeneration || 0) !== (b.bufferGeneration || 0)) {
    return (a.bufferGeneration || 0) - (b.bufferGeneration || 0);
  }
  return (a.seq || 0) - (b.seq || 0);
}

export function acceptHubState(
  state,
  payload,
  {
    source = 'manual',
    requestSeq = 0,
    force = false,
    expectedRunId = null,
    expectedWorkspacePath = '',
    expectedDraftGeneration = null,
  } = {},
) {
  if (!payload || typeof payload !== 'object') {
    return { accepted: false, reason: 'EMPTY_PAYLOAD', needsHydrate: false, liveOnlyUpdate: false };
  }

  // Strict monotonic request sequence guard for BOTH background AND manual detail responses (R2-31)!
  if (source === 'background' && requestSeq < state.latestUserActionSeq) {
    return { accepted: false, reason: 'STALE_BACKGROUND_SEQ', needsHydrate: false, liveOnlyUpdate: false };
  }
  if (source === 'manual' && requestSeq > 0 && requestSeq < state.latestUserActionSeq) {
    return { accepted: false, reason: 'STALE_MANUAL_SEQ', needsHydrate: false, liveOnlyUpdate: false };
  }
  if (expectedRunId && state.selectedRunId && expectedRunId !== state.selectedRunId) {
    return { accepted: false, reason: 'STALE_TARGET_RUN', needsHydrate: false, liveOnlyUpdate: false };
  }

  const tryAcceptPickers = () => {
    if (!payload.pickers) return false;
    const pickerWs = normalizeWorkspacePathClient(payload.pickers.pickersWorkspacePath || '');
    const expectWs = normalizeWorkspacePathClient(expectedWorkspacePath || '');
    const wsOk = !expectWs || !pickerWs || pickerWs.toLowerCase() === expectWs.toLowerCase();
    const genOk = expectedDraftGeneration === null || expectedDraftGeneration === state.draftGeneration;
    if (wsOk && genOk) {
      state.pickers = payload.pickers;
      state.pickersWorkspacePath = pickerWs;
      return true;
    }
    return false;
  };

  // Monotonic server snapshot ordering with server-process epoch support (R2-7, R2-10, R2-11):
  // - Rejects older snapshots within the same server epoch (prevents late polls from resurrecting deleted runs);
  // - Smoothly transitions when MCP server restarts into a newer `serverEpoch`, while rejecting late packets from retired epochs;
  // - Allows matching `payload.pickers` from a slower modal fetch to land even if a faster pickerless poll arrived first!
  const incomingEpoch = String(payload.serverEpoch || '').trim();
  const incomingServerStartedAtMs =
    typeof payload.serverStartedAtMs === 'number' && payload.serverStartedAtMs > 0 ? payload.serverStartedAtMs : 0;
  const incomingHubSeq = typeof payload.hubStateSeq === 'number' && payload.hubStateSeq > 0 ? payload.hubStateSeq : 0;
  const incomingHubAtMs =
    typeof payload.generatedAtMs === 'number' && payload.generatedAtMs > 0
      ? payload.generatedAtMs
      : payload.generatedAt
        ? Date.parse(payload.generatedAt) || 0
        : 0;
  const prevEpoch = String(state.lastAcceptedServerEpoch || '').trim();
  const prevServerStartedAtMs = Number(state.lastAcceptedServerStartedAtMs || 0);
  const prevHubSeq = Number(state.lastAcceptedHubSeq || 0);
  const prevHubAtMs = Number(state.lastAcceptedHubAtMs || 0);
  const retiredEpochs = Array.isArray(state.retiredServerEpochs) ? state.retiredServerEpochs : [];

  const isEpochSwitch = Boolean(incomingEpoch && prevEpoch && incomingEpoch !== prevEpoch);
  // Explicit legacy-to-epoched upgrade & un-epoched stale guard (R2-8):
  // - Upgrading from an un-epoched old summary (`prevEpoch === ''`) to an epoched server ALWAYS resets seq cleanly;
  // - Once an epoched server is active (`prevEpoch !== ''`), late un-epoched legacy snapshots CANNOT hijack or advance seq!
  const isLegacyToEpochedUpgrade = Boolean(!prevEpoch && incomingEpoch);
  const isStaleLegacyAfterEpoch = Boolean(prevEpoch && !incomingEpoch);
  let snapshotStale = false;
  if (isStaleLegacyAfterEpoch) {
    snapshotStale = true;
  } else if (isLegacyToEpochedUpgrade) {
    snapshotStale = false;
  } else if (isEpochSwitch) {
    if (retiredEpochs.includes(incomingEpoch)) {
      snapshotStale = true;
    } else if (incomingServerStartedAtMs > 0 && prevServerStartedAtMs > 0 && incomingServerStartedAtMs < prevServerStartedAtMs) {
      snapshotStale = true;
    } else if (
      (!incomingServerStartedAtMs || !prevServerStartedAtMs) &&
      incomingHubAtMs > 0 &&
      prevHubAtMs > 0 &&
      incomingHubAtMs < prevHubAtMs
    ) {
      snapshotStale = true;
    }
  } else {
    if (incomingHubSeq > 0 && prevHubSeq > 0 && incomingHubSeq < prevHubSeq) {
      snapshotStale = true;
    }
    if (incomingHubSeq === 0 && incomingHubAtMs > 0 && prevHubAtMs > 0 && incomingHubAtMs < prevHubAtMs) {
      snapshotStale = true;
    }
  }

  if (snapshotStale) {
    const pickersAccepted =
      !isEpochSwitch && !isStaleLegacyAfterEpoch && source === 'manual' && payload.pickers ? tryAcceptPickers() : false;
    return {
      accepted: false,
      pickersAccepted,
      reason: 'STALE_HUB_SNAPSHOT',
      needsHydrate: false,
      liveOnlyUpdate: false,
    };
  }

  if (isEpochSwitch) {
    state.retiredServerEpochs = [...retiredEpochs.slice(-31), prevEpoch];
    state.lastAcceptedServerEpoch = incomingEpoch;
    state.lastAcceptedServerStartedAtMs = incomingServerStartedAtMs;
    state.lastAcceptedHubSeq = incomingHubSeq;
    state.lastAcceptedHubAtMs = Math.max(prevHubAtMs, incomingHubAtMs);
  } else if (isLegacyToEpochedUpgrade) {
    state.lastAcceptedServerEpoch = incomingEpoch;
    state.lastAcceptedServerStartedAtMs = incomingServerStartedAtMs;
    state.lastAcceptedHubSeq = incomingHubSeq;
    state.lastAcceptedHubAtMs = Math.max(prevHubAtMs, incomingHubAtMs);
  } else {
    if (incomingHubSeq > prevHubSeq) state.lastAcceptedHubSeq = incomingHubSeq;
    if (incomingHubAtMs > prevHubAtMs) state.lastAcceptedHubAtMs = incomingHubAtMs;
  }

  const prevRun = state.selectedRunFull;
  const prevRunId = state.selectedRunId;
  const prevRunVersion = state.selectedRunVersion;
  const prevRunStatus = prevRun?.status || null;
  const prevNoBound = Boolean(state.noBoundRunForCurrentConv);
  const prevRunsSig = (state.hub?.runs || [])
    .map((r) => `${r.id}:${r.version || 1}:${r.status || ''}:${r.title || ''}:${r.currentStepIndex ?? ''}`)
    .join('|');
  const buildSysSig = (sys) => {
    const q = sys?.codexQuota;
    const qSig = q
      ? `${Boolean(q.available)}:${q.source || ''}:${Boolean(q.stale)}:${Boolean(q.refreshing)}:${q.primary?.usedPercent ?? ''}:${q.primary?.resetsAtMs ?? ''}:${q.secondary?.usedPercent ?? ''}:${q.secondary?.resetsAtMs ?? ''}:${q.credits?.balance || ''}:${q.health || ''}`
      : '';
    return `${Boolean(sys?.sidecarOnline)}:${Boolean(sys?.codexAvailable)}:${Boolean(sys?.sidecarHasLsEnv)}:${qSig}`;
  };
  const prevSysSig = buildSysSig(state.hub?.system);
  const prevCleanupSig = (state.pendingCleanupTasks || [])
    .map((t) => `${t.taskId}:${t.status}:${t.totalCount ?? ''}:${Boolean(t.readError)}`)
    .join('|');
  const prevHostConvId = state.hub?.currentHostConvId || null;
  const incomingHostConvId = payload.currentHostConvId ?? null;
  const hostSwitched = Boolean(prevHostConvId && incomingHostConvId && prevHostConvId !== incomingHostConvId);
  if (hostSwitched) {
    // Host switched to a different conversation -> reset selection override & clear old conversation's auto-selected ID (R2-18, R2-32)
    state.selectionSource = 'auto';
  }

  if (payload.summaryOnly === true) {
    state.hub = {
      ...(state.hub || {}),
      defaultWorkspace: payload.defaultWorkspace ?? state.hub?.defaultWorkspace ?? '',
      defaultProjectId: payload.defaultProjectId ?? state.hub?.defaultProjectId ?? '',
      currentHostConvId: payload.currentHostConvId ?? state.hub?.currentHostConvId ?? null,
      system: payload.system || state.hub?.system || {},
      runs: Array.isArray(payload.runs) ? payload.runs : state.hub?.runs || [],
      generatedAt: payload.generatedAt || new Date().toISOString(),
    };
    state.noBoundRunForCurrentConv = Boolean(payload.noBoundRunForCurrentConv);
    state.pendingCleanupTasks = Array.isArray(payload.pendingCleanupTasks) ? payload.pendingCleanupTasks : [];
    const runs = state.hub.runs || [];
    // Honor explicit `open_review_hub({ runId })` focus override even if another run was previously selected (R1-10, R2-13),
    // AND clear stale auto-selected run when host conversation has no bound run (R2-32)!
    const explicitRunHit = payload.selectedRunId && runs.some((r) => r.id === payload.selectedRunId);
    const shouldClearStaleAutoSelection =
      Boolean(payload.noBoundRunForCurrentConv) && !explicitRunHit && state.selectionSource !== 'user';
    if (explicitRunHit && payload.selectionSource === 'user') {
      // Propagate explicit `open_review_hub({ runId })` selection source into the follow-up hydrate call (R2-13)!
      state.selectionSource = 'user';
    } else if (!explicitRunHit && payload.selectionSource === 'auto' && hostSwitched) {
      state.selectionSource = 'auto';
    }
    if (explicitRunHit || shouldClearStaleAutoSelection || !state.selectedRunId || !runs.some((r) => r.id === state.selectedRunId)) {
      state.selectedRunId = explicitRunHit
        ? payload.selectedRunId
        : payload.noBoundRunForCurrentConv
          ? null
          : runs[0]?.id || null;
      if (state.selectedRunFull && state.selectedRunFull.id !== state.selectedRunId) {
        state.selectedRunFull = null;
        state.selectedRunVersion = null;
        state.selectedParticipantContexts = {};
        state.liveActivity = null;
        state.liveCursor = null;
      }
    }
    return {
      accepted: true,
      reason: 'SUMMARY_ONLY',
      needsHydrate: true,
      liveOnlyUpdate: false,
      structuralChanged: true,
    };
  }

  const rawRuns = Array.isArray(payload.runs) ? payload.runs : [];
  // Monotonic per-run summary version guard (R2-12): a late lower-version poll MUST NEVER regress a run list item!
  const prevRunsById = new Map((state.hub?.runs || []).map((r) => [r.id, r]));
  const runs = rawRuns.map((inc) => {
    const prevSummary = prevRunsById.get(inc.id);
    const prevVer = Math.max(
      Number(prevSummary?.version || 0),
      prevRun && prevRun.id === inc.id ? Number(prevRun.version || 0) : 0,
    );
    const incVer = Number(inc?.version || 0);
    if (prevSummary && prevVer > incVer) {
      return prevSummary;
    }
    return inc;
  });
  state.hub = {
    defaultWorkspace: payload.defaultWorkspace ?? state.hub?.defaultWorkspace ?? '',
    currentHostWorkspace: payload.currentHostWorkspace ?? state.hub?.currentHostWorkspace ?? '',
    defaultProjectId: payload.defaultProjectId ?? state.hub?.defaultProjectId ?? '',
    currentHostConvId: payload.currentHostConvId ?? state.hub?.currentHostConvId ?? null,
    system: payload.system || state.hub?.system || {},
    runs,
    generatedAt: payload.generatedAt || new Date().toISOString(),
  };
  state.noBoundRunForCurrentConv = Boolean(payload.noBoundRunForCurrentConv);
  state.pendingCleanupTasks = Array.isArray(payload.pendingCleanupTasks) ? payload.pendingCleanupTasks : [];

  tryAcceptPickers();

  const explicitPayloadRunId =
    payload.selectedRunId && runs.some((r) => r.id === payload.selectedRunId) ? payload.selectedRunId : null;
  const preserveUserSelection =
    !hostSwitched && (!payload.noBoundRunForCurrentConv || state.selectionSource === 'user');
  const fallbackRunId = payload.noBoundRunForCurrentConv ? null : runs[0]?.id || null;
  const nextRunId =
    explicitPayloadRunId ||
    (preserveUserSelection && state.selectedRunId && runs.some((r) => r.id === state.selectedRunId) && state.selectedRunId) ||
    fallbackRunId;

  if (!nextRunId) {
    state.selectedRunId = null;
    state.selectedRunFull = null;
    state.selectedRunVersion = null;
    state.selectedParticipantContexts = {};
    state.liveActivity = null;
    state.liveCursor = null;
    state.staleRunning = false;
    state.lastActivityAtMs = 0;
    return {
      accepted: true,
      reason: payload.noBoundRunForCurrentConv ? 'NO_BOUND_RUN' : 'NO_RUNS',
      needsHydrate: false,
      liveOnlyUpdate: false,
      structuralChanged: true,
    };
  }

  const switchingRun = nextRunId !== prevRunId;
  state.selectedRunId = nextRunId;

  const nextRunsSig = runs
    .map((r) => `${r.id}:${r.version || 1}:${r.status || ''}:${r.title || ''}:${r.currentStepIndex ?? ''}`)
    .join('|');
  const nextSysSig = buildSysSig(state.hub?.system);
  const nextCleanupSig = (state.pendingCleanupTasks || [])
    .map((t) => `${t.taskId}:${t.status}:${t.totalCount ?? ''}:${Boolean(t.readError)}`)
    .join('|');

  if (switchingRun) {
    state.liveActivity = null;
    state.liveCursor = null;
    state.staleRunning = false;
    state.lastActivityAtMs = 0;
  }

  // Trigger structural UI refresh whenever sidebar run list, sidecar/system status, or pending cleanup tasks change (R2-12)!
  let runStructChanged = Boolean(
    switchingRun ||
      prevRunsSig !== nextRunsSig ||
      prevSysSig !== nextSysSig ||
      prevCleanupSig !== nextCleanupSig ||
      prevNoBound !== Boolean(state.noBoundRunForCurrentConv),
  );
  let selectedRunVersionRegressed = false;
  if (payload.selectedRunUnchanged && prevRun && prevRun.id === nextRunId) {
    const incomingVer = Math.max(1, Number(payload.selectedRunVersion || prevRun.version || 1));
    const currentVer = Math.max(1, Number(prevRun.version) || 1);
    if (incomingVer >= currentVer) {
      state.selectedRunVersion = incomingVer;
    } else {
      selectedRunVersionRegressed = true;
    }
  } else if (payload.selectedRun && payload.selectedRun.id === nextRunId) {
    const incomingVer = Math.max(1, Number(payload.selectedRun.version) || 1);
    const currentVer = prevRun && prevRun.id === nextRunId ? Math.max(1, Number(prevRun.version) || 1) : 0;
    // NEVER allow even `force: true` manual refresh responses to regress same-run version (R2-20)!
    if (switchingRun || incomingVer >= currentVer) {
      state.selectedRunFull = payload.selectedRun;
      state.selectedRunVersion = incomingVer;
      if (incomingVer !== prevRunVersion || payload.selectedRun.status !== prevRunStatus) {
        runStructChanged = true;
      }
    } else {
      selectedRunVersionRegressed = true;
    }
  } else if (switchingRun) {
    state.selectedRunFull = null;
    state.selectedRunVersion = null;
    runStructChanged = true;
  } else if (
    !switchingRun &&
    typeof payload.selectedRunVersion === 'number' &&
    prevRun &&
    prevRun.id === nextRunId &&
    payload.selectedRunVersion < Math.max(1, Number(prevRun.version) || 1)
  ) {
    selectedRunVersionRegressed = true;
  }

  const incomingSampleAt = Number(payload.contextsSampledAtMs) || 0;
  const prevSampleAt = Number(state.contextsSampledAtMsByRunId[nextRunId]) || 0;
  if (
    payload.selectedParticipantContexts &&
    typeof payload.selectedParticipantContexts === 'object' &&
    (switchingRun || incomingSampleAt >= prevSampleAt)
  ) {
    // Per-slot session-binding verification (R1-10): never let a context sample for an old session overwrite a newly bound slot!
    const activeParts = state.selectedRunFull && state.selectedRunFull.id === nextRunId ? state.selectedRunFull.participants || {} : null;
    const mergedContexts = switchingRun ? {} : { ...(state.selectedParticipantContexts || {}) };
    for (const [pid, ctx] of Object.entries(payload.selectedParticipantContexts)) {
      const boundSid = activeParts?.[pid]?.sessionId || '';
      const sampleSid = ctx?.sessionId || '';
      if (activeParts && boundSid && sampleSid && boundSid !== sampleSid) {
        continue;
      }
      mergedContexts[pid] = ctx;
    }
    state.selectedParticipantContexts = mergedContexts;
    if (incomingSampleAt > 0) state.contextsSampledAtMsByRunId[nextRunId] = incomingSampleAt;
    if (state.selectedRunFull && state.selectedRunFull.id === nextRunId) {
      state.selectedRunFull.participantContexts = mergedContexts;
    }
  }

  if (!selectedRunVersionRegressed) {
    const prevStale = state.staleRunning;
    state.staleRunning = Boolean(payload.staleRunning);
    state.lastActivityAtMs = Number(payload.lastActivityAtMs) || 0;
    if (prevStale !== state.staleRunning) runStructChanged = true;
  }

  // Single authoritative active-step cursor validator for BOTH empty and non-empty liveActivity packets (R2-12, R2-22)!
  const curRun = state.selectedRunFull && state.selectedRunFull.id === nextRunId ? state.selectedRunFull : null;
  const curStep = curRun?.steps?.[curRun.currentStepIndex || 0] || null;
  const cursorMatchesActiveStep = (cursor) =>
    Boolean(
      curRun &&
        curRun.status === 'running' &&
        !state.staleRunning &&
        cursor &&
        (!curRun.activeExecutionId || cursor.executionId === curRun.activeExecutionId) &&
        (!curStep ||
          (cursor.stepId === curStep.id &&
            (!curStep.runCount || Number(cursor.stepRunCount || 0) === Number(curStep.runCount || 0)))),
    );

  if (selectedRunVersionRegressed) {
    // Reject late lower-version liveActivity packets unconditionally (R2-12)!
  } else if (!payload.liveActivity) {
    // Clear stale previous-step liveActivity whenever the run is not running OR current running step/execution moved on (R2-22)!
    const prevCur = state.liveCursor || state.liveActivity?.cursor || null;
    if (!cursorMatchesActiveStep(prevCur)) {
      state.liveActivity = null;
      state.liveCursor = null;
    }
  } else if (payload.liveActivity.unchanged === true) {
    const incCur = payload.liveActivity.cursor || null;
    if (incCur && cursorMatchesActiveStep(incCur)) {
      state.liveCursor = incCur;
    } else if (!cursorMatchesActiveStep(state.liveCursor || state.liveActivity?.cursor || null)) {
      state.liveActivity = null;
      state.liveCursor = null;
    }
  } else {
    const incCur = payload.liveActivity.cursor || null;
    const prevCur = state.liveCursor;
    const incValidForActive = !curRun || cursorMatchesActiveStep(incCur);
    if (incValidForActive) {
      const sameStream =
        prevCur &&
        incCur &&
        prevCur.executionId === incCur.executionId &&
        prevCur.stepId === incCur.stepId;
      if (switchingRun || !sameStream || compareLiveCursors(incCur, prevCur) >= 0) {
        state.liveActivity = payload.liveActivity;
        state.liveCursor = incCur;
      }
    } else if (!cursorMatchesActiveStep(prevCur || state.liveActivity?.cursor || null)) {
      state.liveActivity = null;
      state.liveCursor = null;
    }
  }

  const ackRunId = payload.acceptedRunId || nextRunId;
  if (payload.acceptedCmdId && state.pendingCmdIdByRunId[ackRunId] === payload.acceptedCmdId) {
    const meta = state.pendingCmdMetaByRunId?.[ackRunId] || null;
    const curSeq = Number(state.decisionDraftSeqByRunId?.[ackRunId] || 0);
    const curText = String(state.decisionDraftByRunId?.[ackRunId] ?? '');
    const draftEditedSinceSubmit = Boolean(
      meta &&
        meta.cmdId === payload.acceptedCmdId &&
        (curSeq !== meta.draftSeq || curText !== meta.submittedText),
    );
    if (!draftEditedSinceSubmit) {
      delete state.decisionDraftByRunId[ackRunId];
    }
    delete state.pendingCmdIdByRunId[ackRunId];
    if (state.pendingCmdMetaByRunId) delete state.pendingCmdMetaByRunId[ackRunId];
  }

  const liveOnlyUpdate = source === 'background' && !runStructChanged && !switchingRun;
  return {
    accepted: true,
    reason: 'OK',
    needsHydrate: Boolean(nextRunId && (!state.selectedRunFull || state.selectedRunFull.id !== nextRunId)),
    liveOnlyUpdate,
    structuralChanged: Boolean(runStructChanged || switchingRun),
  };
}
