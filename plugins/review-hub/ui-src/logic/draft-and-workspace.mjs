// Pure workspace normalization, project conversation matching, draft workspace reconciliation,
// reviewer composition presets, and client step builders.
// Zero DOM dependencies so Node tests can verify every invariant directly.

export function isAbsoluteWorkspacePathClient(ws) {
  if (!ws || typeof ws !== 'string') return false;
  const s = ws.trim().replace(/^\\\\\?\\/, '');
  if (!s) return false;
  return /^[a-zA-Z]:[\\/]/.test(s) || /^\\\\[^\\]+\\[^\\]+/.test(s) || s.startsWith('/');
}

export function normalizeWorkspacePathClient(ws) {
  if (!ws || typeof ws !== 'string') return '';
  let s = ws.trim();
  if (!s) return '';
  if (s.startsWith('\\\\?\\')) s = s.slice(4);
  s = s.replace(/\//g, '\\').replace(/\\+$/, '');
  if (/^[a-z]:/.test(s)) s = s[0].toUpperCase() + s.slice(1);
  return s;
}

export function workspacePathsEqualClient(a, b) {
  const na = normalizeWorkspacePathClient(a);
  const nb = normalizeWorkspacePathClient(b);
  if (!na || !nb) return false;
  return na.toLowerCase() === nb.toLowerCase();
}

export function resolveProjectMatchedConversationClient({
  agyConversations = [],
  workspacePath = '',
  currentHostConvId = null,
  currentHostWorkspace = '',
  preferHostOnly = false,
  pickers = null,
  defaultProjectId = '',
  defaultWorkspace = '',
} = {}) {
  const list = Array.isArray(agyConversations) ? agyConversations : [];
  const normWs = normalizeWorkspacePathClient(workspacePath);
  const normHostWs = normalizeWorkspacePathClient(currentHostWorkspace);
  const makeHostFallback = () => ({
    id: currentHostConvId,
    shortId: String(currentHostConvId).slice(0, 8),
    title: `当前对话 (${String(currentHostConvId).slice(0, 8)})`,
    cwd: normHostWs || normWs,
    workspacePaths: [normHostWs || normWs].filter(Boolean),
  });

  // Align strictly with server `resolveProjectMatchedConversation`: when target workspace is empty/unverified,
  // NEVER auto-bind an unverified host conversation to a workspace-write primary slot (R2-2)!
  if (!normWs) {
    return null;
  }

  const matchesWs = (c) => {
    if (!c) return false;
    const paths = [
      ...(Array.isArray(c.workspacePaths) ? c.workspacePaths : []),
      c.cwd,
    ].filter(Boolean);
    if (paths.some((w) => workspacePathsEqualClient(w, normWs))) return true;
    if (
      defaultProjectId &&
      defaultWorkspace &&
      workspacePathsEqualClient(normWs, defaultWorkspace) &&
      c.projectId &&
      c.projectId === defaultProjectId
    ) {
      return true;
    }
    return false;
  };

  // Preserve verified host conversation identity FIRST even if `ls-cache.json` lags behind `runtime-state.json` (R2-4)!
  if (currentHostConvId) {
    const hostInList = list.find((c) => c.id === currentHostConvId);
    if (hostInList && matchesWs(hostInList)) return hostInList;
    if (normHostWs && workspacePathsEqualClient(normHostWs, normWs)) {
      return hostInList || makeHostFallback();
    }
    if (preferHostOnly) {
      // "为本对话新建任务": NEVER silently bind to another unrelated chat in the same project!
      return null;
    }
  }

  // Prefer server-authoritative project match when pickers were sampled for this exact workspace (R1-10, R2-32)
  if (
    pickers &&
    pickers.projectMatchedAgyConversationId !== undefined &&
    workspacePathsEqualClient(pickers.pickersWorkspacePath || '', normWs)
  ) {
    if (!pickers.projectMatchedAgyConversationId) return null;
    const hit = list.find((c) => c.id === pickers.projectMatchedAgyConversationId);
    if (hit) return hit;
    if (currentHostConvId && pickers.projectMatchedAgyConversationId === currentHostConvId) {
      return makeHostFallback();
    }
  }

  const matched = list.filter(matchesWs);
  if (currentHostConvId) {
    const hostMatched = matched.find((c) => c.id === currentHostConvId);
    if (hostMatched) return hostMatched;
  }
  return matched[0] || null;
}

/**
 * Shared workspace priority resolver matching server `store.createRun` (`input || hostWs || defaultWorkspace`) (R2-5).
 * When `preferHost` is true (e.g. "为本对话新建任务"), prioritizes verified `currentHostWorkspace`.
 */
export function resolveEffectiveWorkspaceClient({
  inputWorkspacePath = '',
  currentHostWorkspace = '',
  defaultWorkspace = '',
  preferHost = false,
} = {}) {
  const rawInput = String(inputWorkspacePath || '').trim();
  const rawHost = String(currentHostWorkspace || '').trim();
  const rawDefault = String(defaultWorkspace || '').trim();
  if (preferHost) {
    return normalizeWorkspacePathClient(rawHost || rawInput || rawDefault || '');
  }
  return normalizeWorkspacePathClient(rawInput || rawHost || rawDefault || '');
}

/**
 * Single authoritative auto-bound participant reconciler shared by BOTH workspace switch (`resetDraftForWorkspaceChange`)
 * AND submit-time consistency guard (`reconcileDraftWorkspaceBeforeSubmit`) (R2-5, R2-12):
 * Preserves any user-edited slot (including explicitly selected "新建干净对话") and ONLY updates slots still tracked in `autoBoundParticipantMap`.
 */
function reconcileAutoBoundParticipantsInPlace(
  participants,
  autoBoundMap,
  {
    targetWs = '',
    confirmedWs = '',
    workspaceChanged = false,
    pickers = null,
    currentHostConvId = null,
    currentHostWorkspace = '',
    preferHostOnly = false,
    defaultProjectId = '',
    defaultWorkspace = '',
    allowLegacyPrimaryFallback = false,
  } = {},
) {
  let reboundAutoParticipant = false;
  let cachedMatchLoaded = false;
  let cachedMatch = null;
  const resolveTargetMatch = () => {
    if (!cachedMatchLoaded) {
      cachedMatchLoaded = true;
      cachedMatch = targetWs
        ? resolveProjectMatchedConversationClient({
            agyConversations: pickers?.agyConversations || [],
            workspacePath: targetWs,
            currentHostConvId,
            currentHostWorkspace,
            preferHostOnly,
            pickers,
            defaultProjectId,
            defaultWorkspace,
          })
        : null;
    }
    return cachedMatch;
  };

  const applyRebound = (pid, ep) => {
    const matched = resolveTargetMatch();
    if (matched?.id) {
      ep.mode = 'existing';
      ep.sessionId = matched.id;
      ep.creationOrigin = 'user_existing';
      const originWs = normalizeWorkspacePathClient(
        matched.cwd || (Array.isArray(matched.workspacePaths) ? matched.workspacePaths[0] : '') || targetWs || '',
      );
      autoBoundMap[pid] = { mode: 'existing', sessionId: matched.id, workspacePath: originWs };
    } else {
      ep.mode = 'new';
      ep.sessionId = null;
      ep.creationOrigin = 'hub_spawned';
      autoBoundMap[pid] = { mode: 'new', sessionId: null, workspacePath: targetWs };
    }
    reboundAutoParticipant = true;
  };

  if (allowLegacyPrimaryFallback) {
    for (const pid of ['designer', 'owner', 'implementer']) {
      const ep = participants?.[pid];
      if (!ep || ep.provider !== 'agy') continue;
      applyRebound(pid, ep);
      break;
    }
    return reboundAutoParticipant;
  }

  for (const [pid, meta] of Object.entries(autoBoundMap || {})) {
    const ep = participants?.[pid];
    if (!ep || ep.provider !== 'agy' || !meta || typeof meta !== 'object') continue;
    const expectedMode = meta.mode || (meta.sessionId ? 'existing' : 'new');
    const expectedSid = meta.sessionId || null;
    // User manually changed this slot (e.g. explicitly switched to `new` or another session) -> preserve user's choice!
    if ((ep.mode || 'new') !== expectedMode || (ep.sessionId || null) !== expectedSid) continue;
    const originWs = normalizeWorkspacePathClient(meta.workspacePath || confirmedWs || '');
    const originMatchesTarget = Boolean(
      (!targetWs && !originWs) || (targetWs && originWs && targetWs.toLowerCase() === originWs.toLowerCase()),
    );
    if (workspaceChanged || !originMatchesTarget) {
      applyRebound(pid, ep);
    }
  }
  return reboundAutoParticipant;
}

export function resetDraftForWorkspaceChange(
  draft,
  nextWorkspacePath,
  {
    pickers = null,
    currentHostConvId = null,
    currentHostWorkspace = '',
    defaultProjectId = '',
    defaultWorkspace = '',
  } = {},
) {
  if (!draft) return draft;
  // Resolve effective target workspace FIRST using exact server priority (`input || hostWs || defaultWorkspace`) so
  // clearing the input and confirming switch binds attachments, confirmedWorkspacePath, and submitWs to the SAME directory (R2-4)!
  const effectiveTargetWs = resolveEffectiveWorkspaceClient({
    inputWorkspacePath: nextWorkspacePath,
    currentHostWorkspace,
    defaultWorkspace,
  });
  // Compare against LAST CONFIRMED workspace (NEVER against live-mutated `draft.workspacePath` input! R1-10, R2-32)
  const prevWs = normalizeWorkspacePathClient(
    draft.confirmedWorkspacePath ?? draft.attachments?.workspacePath ?? '',
  );
  const changed = effectiveTargetWs.toLowerCase() !== prevWs.toLowerCase();
  draft.workspacePath = effectiveTargetWs;
  draft.confirmedWorkspacePath = effectiveTargetWs;
  const hadExplicitAutoMap = Boolean(draft.autoBoundParticipantMap && typeof draft.autoBoundParticipantMap === 'object');
  if (!hadExplicitAutoMap) {
    draft.autoBoundParticipantMap = {};
  }
  if (changed) {
    draft.attachments = {
      workspacePath: effectiveTargetWs,
      checked: [],
      manualText: '',
    };
    // Shared reconciler preserves user-selected "新建干净对话" / custom bindings (R2-12)!
    reconcileAutoBoundParticipantsInPlace(draft.participants, draft.autoBoundParticipantMap, {
      targetWs: effectiveTargetWs,
      confirmedWs: prevWs,
      workspaceChanged: true,
      pickers,
      currentHostConvId,
      currentHostWorkspace,
      preferHostOnly: Boolean(draft.preferHostOnly),
      defaultProjectId,
      defaultWorkspace,
      allowLegacyPrimaryFallback: !hadExplicitAutoMap,
    });
  } else if (draft.attachments) {
    draft.attachments.workspacePath = effectiveTargetWs;
  }
  return draft;
}

/**
 * Pure submit-time workspace consistency guard for the Create Modal (R2-5, R2-12, R2-30):
 * Shares exact workspace priority (`input || hostWs || defaultWorkspace`) with server `store.createRun`
 * and shares `reconcileAutoBoundParticipantsInPlace` with `resetDraftForWorkspaceChange`!
 */
export function reconcileDraftWorkspaceBeforeSubmit(
  draft,
  {
    pickers = null,
    currentHostConvId = null,
    currentHostWorkspace = '',
    defaultProjectId = '',
    defaultWorkspace = '',
  } = {},
) {
  const submitWs = resolveEffectiveWorkspaceClient({
    inputWorkspacePath: draft?.workspacePath,
    currentHostWorkspace,
    defaultWorkspace,
  });
  const confirmedWs = normalizeWorkspacePathClient(
    draft?.confirmedWorkspacePath ?? draft?.attachments?.workspacePath ?? '',
  );
  // Treat BOTH B->empty AND empty->A (and B->A) as workspace changes so auto-bound primary slots are ALWAYS verified against `submitWs` (R2-1, R2-6)!
  const workspaceChangedWithoutSwitch = Boolean(
    (confirmedWs && (!submitWs || submitWs.toLowerCase() !== confirmedWs.toLowerCase())) ||
      (!confirmedWs && submitWs),
  );
  const attWs = normalizeWorkspacePathClient(draft?.attachments?.workspacePath || '');
  const attachmentsMatchWs = Boolean(
    (!attWs || (submitWs && submitWs.toLowerCase() === attWs.toLowerCase())) &&
      (!workspaceChangedWithoutSwitch),
  );
  const manualDocs = attachmentsMatchWs
    ? String(draft?.attachments?.manualText || '')
        .split(/[\r\n,，]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const extraDocPaths = attachmentsMatchWs
    ? Array.from(new Set([...(draft?.attachments?.checked || []), ...manualDocs]))
    : [];

  const nextParticipants = JSON.parse(JSON.stringify(draft?.participants || {}));
  const nextAutoMap =
    draft?.autoBoundParticipantMap && typeof draft.autoBoundParticipantMap === 'object'
      ? JSON.parse(JSON.stringify(draft.autoBoundParticipantMap))
      : {};
  const reboundAutoParticipant = reconcileAutoBoundParticipantsInPlace(nextParticipants, nextAutoMap, {
    targetWs: submitWs,
    confirmedWs,
    workspaceChanged: workspaceChangedWithoutSwitch,
    pickers,
    currentHostConvId,
    currentHostWorkspace,
    preferHostOnly: Boolean(draft?.preferHostOnly),
    defaultProjectId,
    defaultWorkspace,
    allowLegacyPrimaryFallback: false,
  });

  return {
    workspacePath: submitWs,
    extraDocPaths,
    participants: nextParticipants,
    workspaceChangedWithoutSwitch,
    reboundAutoParticipant,
  };
}

export function allocateNextParticipantId(participants, prefix = 'slot_') {
  const existing = new Set(Object.keys(participants || {}));
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const numRe = new RegExp(`^${escaped}(\\d+)$`);
  let maxNum = existing.size;
  for (const id of existing) {
    const m = id.match(numRe);
    if (m) maxNum = Math.max(maxNum, Number(m[1]) || 0);
  }
  let n = maxNum + 1;
  while (existing.has(`${prefix}${n}`)) n += 1;
  return { id: `${prefix}${n}`, index: n };
}

function getDraftReviewStepParticipantIds(draft) {
  const reviewSteps = (draft?.steps || []).filter((s) => s?.kind === 'parallel_review');
  if (reviewSteps.length === 0) return [];
  const ids = [];
  const seen = new Set();
  for (const s of reviewSteps) {
    for (const pid of s.participants || []) {
      if (pid && draft?.participants?.[pid] && !seen.has(pid)) {
        seen.add(pid);
        ids.push(pid);
      }
    }
  }
  return ids;
}

function pickDistinctAgyModels(pickers = null) {
  const raw = Array.isArray(pickers?.agyModels) ? pickers.agyModels : [];
  const slugs = raw
    .map((m) => (typeof m === 'string' ? m : m?.slug || m?.id || ''))
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  const first = slugs[0] || 'gemini-4-neon-xhigh';
  // Prefer a cross-family second model (e.g. Claude alongside Gemini) when available
  const altFamily = slugs.find((s) => s !== first && (/claude/i.test(s) !== /claude/i.test(first)));
  const second = altFamily || slugs.find((s) => s !== first) || first;
  return [first, second];
}

/**
 * Gently adapts hardcoded preset model defaults to the host's discovered model catalog:
 * keeps the preset default untouched when present (or when discovery is empty), and falls back
 * to the host's first discovered model for that provider when unavailable on another account.
 */
export function reconcilePresetModelsWithPickers(participants, pickers = null) {
  if (!participants || typeof participants !== 'object' || !pickers) return participants;
  const agyIds = (Array.isArray(pickers.agyModels) ? pickers.agyModels : [])
    .map((m) => (typeof m === 'string' ? m : m?.id || m?.slug || ''))
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  const codexEntries = (Array.isArray(pickers.codexModels) ? pickers.codexModels : [])
    .map((m) =>
      typeof m === 'string'
        ? { slug: m.trim(), efforts: [], defaultEffort: '' }
        : {
            slug: String(m?.slug || m?.id || '').trim(),
            efforts: Array.isArray(m?.efforts)
              ? m.efforts.map((e) => String(typeof e === 'string' ? e : e?.effort || '').trim()).filter(Boolean)
              : [],
            defaultEffort: String(m?.defaultEffort || '').trim(),
          },
    )
    .filter((m) => m.slug);
  const codexBySlug = new Map(codexEntries.map((m) => [m.slug, m]));

  for (const ep of Object.values(participants)) {
    if (!ep || typeof ep !== 'object') continue;
    if (ep.provider === 'agy' && agyIds.length > 0 && !agyIds.includes(ep.model)) {
      ep.model = agyIds[0];
    } else if (ep.provider === 'codex' && codexEntries.length > 0) {
      let chosen = codexBySlug.get(ep.model);
      if (!chosen) {
        chosen = codexEntries[0];
        ep.model = chosen.slug;
      }
      if (chosen.efforts.length > 0 && ep.effort && !chosen.efforts.includes(ep.effort)) {
        ep.effort =
          (chosen.defaultEffort && chosen.efforts.includes(chosen.defaultEffort) ? chosen.defaultEffort : '') ||
          chosen.efforts[chosen.efforts.length - 1];
      }
    }
  }
  return participants;
}

export function detectDraftReviewerMode(draft) {
  const revIds = getDraftReviewStepParticipantIds(draft);
  if (revIds.length === 0) return 'none';
  const eps = revIds.map((pid) => draft.participants[pid]).filter(Boolean);
  if (eps.length === 1 && eps[0].provider === 'agy') return 'single_agy';
  if (eps.length === 2) {
    const provs = eps.map((e) => e.provider);
    if (provs.every((p) => p === 'agy')) return 'agy_dual';
    if (provs.includes('agy') && provs.includes('codex')) return 'cross_dual';
  }
  return 'custom';
}

/**
 * One-click reviewer composition switcher for the Create Modal:
 * Supports default cross-provider dual (`cross_dual`: AgY + Codex),
 * pure AgY dual (`agy_dual`: two independent AgY conversations / distinct models),
 * and fast single AgY review (`single_agy`: 1 AgY reviewer for small features).
 */
export function applyReviewerCompositionPreset(draft, mode, { pickers = null } = {}) {
  if (!draft || !draft.participants || !Array.isArray(draft.steps)) return draft;
  const reviewSteps = draft.steps.filter((s) => s?.kind === 'parallel_review');
  if (reviewSteps.length === 0) return draft;

  const [agyModel1, agyModel2] = pickDistinctAgyModels(pickers);
  const firstCodex = Array.isArray(pickers?.codexModels) ? pickers.codexModels[0] : null;
  const codexModel = (typeof firstCodex === 'string' ? firstCodex : firstCodex?.slug) || 'gpt-6.3-astra';
  const codexEffort =
    (typeof firstCodex === 'object' ? firstCodex?.highestEffort || firstCodex?.defaultEffort : '') || 'ultra';

  // Identify existing pure reviewer slots referenced ONLY by parallel_review steps so we can cleanly swap composition
  const nonReviewPids = new Set();
  for (const s of draft.steps) {
    if (s?.kind === 'parallel_review') continue;
    for (const pid of s.participants || []) nonReviewPids.add(pid);
  }
  const existingRevIds = getDraftReviewStepParticipantIds(draft);
  for (const pid of existingRevIds) {
    if (!nonReviewPids.has(pid) && pid !== 'reviewer1' && pid !== 'reviewer2') {
      delete draft.participants[pid];
    }
  }

  let targetPids = [];
  if (mode === 'single_agy') {
    if (!nonReviewPids.has('reviewer2')) delete draft.participants.reviewer2;
    draft.participants.reviewer1 = {
      ...(draft.participants.reviewer1 || {}),
      id: 'reviewer1',
      label: '评审 1 (AgY)',
      provider: 'agy',
      mode: 'new',
      sessionId: null,
      model: draft.participants.reviewer1?.provider === 'agy' && draft.participants.reviewer1?.model
        ? draft.participants.reviewer1.model
        : agyModel1,
      effort: '',
      defaultWritePolicy: 'read-only',
      creationOrigin: 'hub_spawned',
    };
    targetPids = ['reviewer1'];
  } else if (mode === 'agy_dual') {
    draft.participants.reviewer1 = {
      ...(draft.participants.reviewer1 || {}),
      id: 'reviewer1',
      label: '评审 1 (AgY)',
      provider: 'agy',
      mode: 'new',
      sessionId: null,
      model: agyModel1,
      effort: '',
      defaultWritePolicy: 'read-only',
      creationOrigin: 'hub_spawned',
    };
    draft.participants.reviewer2 = {
      ...(draft.participants.reviewer2 || {}),
      id: 'reviewer2',
      label: '评审 2 (AgY)',
      provider: 'agy',
      mode: 'new',
      sessionId: null,
      model: agyModel2,
      effort: '',
      defaultWritePolicy: 'read-only',
      creationOrigin: 'hub_spawned',
    };
    targetPids = ['reviewer1', 'reviewer2'];
  } else {
    // Default: cross_dual (AgY + Codex)
    draft.participants.reviewer1 = {
      ...(draft.participants.reviewer1 || {}),
      id: 'reviewer1',
      label: '评审 1 (AgY)',
      provider: 'agy',
      mode: 'new',
      sessionId: null,
      model: agyModel1,
      effort: '',
      defaultWritePolicy: 'read-only',
      creationOrigin: 'hub_spawned',
    };
    draft.participants.reviewer2 = {
      ...(draft.participants.reviewer2 || {}),
      id: 'reviewer2',
      label: '评审 2 (Codex)',
      provider: 'codex',
      mode: 'new',
      sessionId: null,
      model: codexModel,
      effort: codexEffort,
      serviceTier: '',
      defaultWritePolicy: 'read-only',
      creationOrigin: 'hub_spawned',
    };
    targetPids = ['reviewer1', 'reviewer2'];
  }

  for (const s of reviewSteps) {
    s.participants = [...targetPids];
  }
  return draft;
}

/**
 * Appends a new read-only reviewer slot (default AgY) to the draft AND wires it into every `parallel_review` step.
 */
export function addReviewerToDraft(draft, { provider = 'agy', pickers = null } = {}) {
  if (!draft || !draft.participants || !Array.isArray(draft.steps)) return null;
  let num = 1;
  while (draft.participants[`reviewer${num}`]) num += 1;
  const pid = `reviewer${num}`;
  const [agyModel1, agyModel2] = pickDistinctAgyModels(pickers);
  const firstCodex = Array.isArray(pickers?.codexModels) ? pickers.codexModels[0] : null;
  const codexModel = (typeof firstCodex === 'string' ? firstCodex : firstCodex?.slug) || 'gpt-6.3-astra';
  const codexEffort =
    (typeof firstCodex === 'object' ? firstCodex?.highestEffort || firstCodex?.defaultEffort : '') || 'ultra';
  const isCodex = provider === 'codex';
  draft.participants[pid] = {
    id: pid,
    label: `评审 ${num} (${isCodex ? 'Codex' : 'AgY'})`,
    provider: isCodex ? 'codex' : 'agy',
    mode: 'new',
    sessionId: null,
    model: isCodex ? codexModel : num % 2 === 0 ? agyModel2 : agyModel1,
    effort: isCodex ? codexEffort : '',
    serviceTier: '',
    defaultWritePolicy: 'read-only',
    creationOrigin: 'hub_spawned',
  };
  for (const s of draft.steps) {
    if (s?.kind === 'parallel_review') {
      const set = new Set(s.participants || []);
      set.add(pid);
      s.participants = Array.from(set);
    }
  }
  return pid;
}

export function makeNewStepClient(kind, participantsMap, existingSteps = []) {
  const pids = Object.keys(participantsMap || {});
  const reviewers = pids.filter((id) => id.startsWith('reviewer') || participantsMap[id]?.defaultWritePolicy === 'read-only');
  const designer = pids.includes('designer') ? 'designer' : pids.includes('owner') ? 'owner' : pids[0] || '';
  const implementer = pids.includes('implementer') ? 'implementer' : pids[0] || '';
  const num = (existingSteps?.length || 0) + 1;
  const id = `step_${kind}_${Date.now().toString(36).slice(-4)}`;

  if (kind === 'parallel_review') {
    return {
      id,
      name: `并行评审 ${num}`,
      kind: 'parallel_review',
      participants: reviewers.length ? reviewers.slice(0, 2) : pids.slice(0, 1),
      writePolicy: 'read-only',
      triageMode: null,
      delegateTargetStepId: null,
      focus: 'code',
      attachCoupling: true,
      instructions: '',
      onPass: 'next',
      loopTargetStepId: null,
      maxLoops: 5,
      status: 'pending',
      runCount: 0,
    };
  }
  if (kind === 'triage') {
    const downstreamExec = (existingSteps || []).find((s) => s.kind === 'execute');
    const triageMode = downstreamExec ? 'delegate_to_execute' : 'direct_fix';
    return {
      id,
      name: downstreamExec ? '独立评估与定调' : '独立核实与修改',
      kind: 'triage',
      participants: designer ? [designer] : [],
      writePolicy: 'workspace-write',
      triageMode,
      delegateTargetStepId: downstreamExec ? downstreamExec.id : null,
      focus: 'code',
      attachCoupling: false,
      instructions: '',
      onPass: 'next',
      loopTargetStepId: null,
      maxLoops: 5,
      status: 'pending',
      runCount: 0,
    };
  }
  if (kind === 'execute') {
    return {
      id,
      name: '实施落地与验证',
      kind: 'execute',
      participants: implementer ? [implementer] : [],
      writePolicy: 'workspace-write',
      triageMode: null,
      delegateTargetStepId: null,
      focus: 'code',
      attachCoupling: false,
      instructions: '',
      onPass: 'next',
      loopTargetStepId: null,
      maxLoops: 5,
      status: 'pending',
      runCount: 0,
    };
  }
  if (kind === 'handoff') {
    return {
      id,
      name: '收口摘要回传',
      kind: 'handoff',
      participants: designer ? [designer] : [],
      writePolicy: 'workspace-write',
      triageMode: null,
      delegateTargetStepId: null,
      focus: 'general',
      attachCoupling: false,
      instructions: '同步精简落地摘要与锁定架构不变量。',
      onPass: 'complete',
      loopTargetStepId: null,
      maxLoops: 1,
      status: 'pending',
      runCount: 0,
    };
  }
  return {
    id,
    name: '人工确认闸门',
    kind: 'gate',
    participants: [],
    writePolicy: 'read-only',
    triageMode: null,
    delegateTargetStepId: null,
    focus: 'general',
    attachCoupling: false,
    instructions: '暂停等待人工确认无误后再继续后续阶段。',
    onPass: 'next',
    loopTargetStepId: null,
    maxLoops: 1,
    status: 'pending',
    runCount: 0,
  };
}
