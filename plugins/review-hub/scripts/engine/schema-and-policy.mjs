import {
  normalizeWorkspacePath,
  isAbsoluteWorkspacePath,
  workspacePathsEqual,
  pickHighestCodexEffort,
  normalizeCodexServiceTier,
} from '../paths.mjs';
import {
  STEP_KINDS,
  STEP_FOCUSES,
  WRITE_POLICIES,
  TRIAGE_MODES,
  LEGACY_V1_MIGRATION_POLICIES,
  buildPresetWorkflow,
} from '../presets.mjs';

// =============================================================================
// 3. Normalization, Honest Permissions, Legacy v1 Migration & Validation
// =============================================================================

/**
 * Single authoritative action list shared by UI buttons, MCP `app_dispatch_action` schema,
 * and `orchestrator.mjs` command handler (R1-1, R2-5).
 */
export const DISPATCH_ACTIONS = Object.freeze([
  'start_or_resume',
  'stop_run',
  'pass_gate',
  'accept_frozen_review',
  'complete_receipt_only',
  'retry_pending_public_copies',
]);

/**
 * Single authoritative derivation of `creationOrigin` from server-owned `spawnedSessions` (R1-1, R2-4):
 * Caller-supplied `creationOrigin: 'hub_spawned'` is NEVER trusted for an existing `sessionId` unless
 * server `spawnedSessions` positively records that `(provider, sessionId)` as hub-created!
 */
export function resolveParticipantCreationOrigin({ provider = 'agy', sessionId = null } = {}, spawnedSessions = []) {
  if (!sessionId) return 'hub_spawned';
  const rec = (spawnedSessions || []).find(
    (s) => s?.provider === provider && s?.sessionId === sessionId && s?.creationOrigin !== 'user_existing',
  );
  return rec ? 'hub_spawned' : 'user_existing';
}

const AGY_THINKING_TIER_ORDER = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

/**
 * Resolves the highest-thinking AgY model variant within the same family when available
 * (e.g. `gemini-4-neon-high` / `gemini-4-neon-medium` / `flash` -> `gemini-4-neon-xhigh`).
 */
export function resolveHighestAgyModelVariant(modelId, agyModels = []) {
  const cleanId = String(modelId || '').trim();
  const ids = (Array.isArray(agyModels) ? agyModels : [])
    .map((m) => (typeof m === 'string' ? m : m?.id || m?.slug || ''))
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  const topDefault = ids[0] || 'gemini-4-neon-xhigh';
  if (!cleanId) return topDefault;

  const lower = cleanId.toLowerCase();
  if (lower === 'flash' || lower === 'pro' || lower.endsWith('-flash')) {
    return topDefault;
  }

  const m = cleanId.match(/^(.+)-(low|medium|high|xhigh|max|ultra)$/i);
  if (m) {
    const base = m[1];
    const curRank = AGY_THINKING_TIER_ORDER.indexOf(m[2].toLowerCase());
    let bestId = cleanId;
    let bestRank = curRank;
    for (const cand of ids) {
      const cm = cand.match(/^(.+)-(low|medium|high|xhigh|max|ultra)$/i);
      if (!cm || cm[1].toLowerCase() !== base.toLowerCase()) continue;
      const rank = AGY_THINKING_TIER_ORDER.indexOf(cm[2].toLowerCase());
      if (rank > bestRank) {
        bestRank = rank;
        bestId = cand;
      }
    }
    if (
      bestId === cleanId &&
      base.toLowerCase() === 'gemini-4-neon' &&
      curRank < AGY_THINKING_TIER_ORDER.indexOf('xhigh')
    ) {
      return 'gemini-4-neon-xhigh';
    }
    return bestId;
  }

  let bestSuffixed = '';
  let bestRank = -1;
  for (const cand of ids) {
    const cm = cand.match(/^(.+)-(low|medium|high|xhigh|max|ultra)$/i);
    if (!cm || cm[1].toLowerCase() !== lower) continue;
    const rank = AGY_THINKING_TIER_ORDER.indexOf(cm[2].toLowerCase());
    if (rank > bestRank) {
      bestRank = rank;
      bestSuffixed = cand;
    }
  }
  return bestSuffixed || cleanId;
}

/**
 * Single authoritative reviewer thinking-effort normalizer for AI-proposed drafts
 * (`review_hub_propose_workflow`, unless `allowLowerReviewerEffort === true`):
 * Ensures every `parallel_review` participant (and `reviewer*` / read-only reviewer slot)
 * defaults to the highest supported thinking intensity for its model family so conversations
 * don't arbitrarily pick low/medium/high thinking tiers for blind reviews.
 */
export function enforceHighestReviewerThinking(
  participants = {},
  steps = [],
  { agyModels = [], codexModels = [] } = {},
) {
  if (!participants || typeof participants !== 'object') {
    return { participants, upgraded: [] };
  }
  const reviewerPids = new Set();
  const producerPids = new Set();
  for (const s of Array.isArray(steps) ? steps : []) {
    if (s?.kind === 'parallel_review') {
      for (const pid of s.participants || []) {
        if (pid) reviewerPids.add(String(pid).trim());
      }
    } else if (s?.kind === 'execute' || s?.kind === 'triage' || s?.kind === 'handoff') {
      for (const pid of s.participants || []) {
        if (pid) producerPids.add(String(pid).trim());
      }
    }
  }
  for (const [pid, ep] of Object.entries(participants)) {
    if (!producerPids.has(pid) && (String(pid).startsWith('reviewer') || ep?.defaultWritePolicy === 'read-only')) {
      reviewerPids.add(pid);
    }
  }

  const codexList = (Array.isArray(codexModels) ? codexModels : [])
    .map((m) => (typeof m === 'string' ? { slug: m, efforts: [] } : m))
    .filter((m) => m?.slug);
  const codexBySlug = new Map(codexList.map((m) => [String(m.slug).trim(), m]));

  const out = {};
  const upgraded = [];
  for (const [pid, rawEp] of Object.entries(participants)) {
    if (!rawEp || typeof rawEp !== 'object') {
      out[pid] = rawEp;
      continue;
    }
    const ep = { ...rawEp };
    if (!reviewerPids.has(pid)) {
      out[pid] = ep;
      continue;
    }
    const provider = ep.provider === 'codex' ? 'codex' : 'agy';
    if (provider === 'codex') {
      const beforeModel = String(ep.model || '').trim();
      const beforeEffort = String(ep.effort || '').trim();
      const targetSlug = beforeModel || codexList[0]?.slug || 'gpt-6.3-astra';
      const meta = codexBySlug.get(targetSlug) || null;
      const targetEffort = pickHighestCodexEffort(meta?.efforts || []);
      ep.model = targetSlug;
      ep.effort = targetEffort;
      if (beforeModel !== ep.model || beforeEffort !== ep.effort) {
        upgraded.push({
          pid,
          label: ep.label || pid,
          provider: 'codex',
          from: `${beforeModel || '(默认)'}${beforeEffort ? ` (${beforeEffort})` : ''}`,
          to: `${ep.model} (${ep.effort})`,
        });
      }
    } else {
      const beforeModel = String(ep.model || '').trim();
      const nextModel = resolveHighestAgyModelVariant(beforeModel, agyModels);
      ep.model = nextModel;
      if (beforeModel !== ep.model) {
        upgraded.push({
          pid,
          label: ep.label || pid,
          provider: 'agy',
          from: beforeModel || '(默认)',
          to: ep.model,
        });
      }
    }
    out[pid] = ep;
  }
  return { participants: out, upgraded };
}

export function normalizeParticipant(
  id,
  raw = {},
  {
    currentConversationId = null,
    spawnedSessions = null,
    defaultAgyModel = '',
    defaultCodexModel = '',
    defaultCodexEffort = '',
  } = {},
) {
  const cleanId = String(id || raw.id || 'slot').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  const provider = raw.provider === 'codex' ? 'codex' : 'agy';
  let sessionId = raw.sessionId ? String(raw.sessionId).trim() : null;
  if (sessionId === 'self') {
    sessionId = provider === 'agy' && currentConversationId ? currentConversationId : null;
  }
  const mode = sessionId ? 'existing' : raw.mode === 'existing' ? 'existing' : 'new';
  const defaultModel =
    provider === 'codex'
      ? String(defaultCodexModel || '').trim() || 'gpt-6.3-astra'
      : String(defaultAgyModel || '').trim() || 'gemini-4-neon-xhigh';
  const defaultEffort = provider === 'codex' ? String(defaultCodexEffort || '').trim() || 'ultra' : '';
  const defaultWritePolicy =
    raw.defaultWritePolicy === 'workspace-write' || raw.defaultWritePolicy === 'read-only'
      ? raw.defaultWritePolicy
      : cleanId.startsWith('reviewer')
        ? 'read-only'
        : 'workspace-write';

  // Server-authoritative origin: when `spawnedSessions` is provided, derive strictly from it;
  // when normalizing external/new input with a pre-existing `sessionId`, ALWAYS treat as `user_existing` (R1-1, R2-4)!
  const creationOrigin = Array.isArray(spawnedSessions)
    ? resolveParticipantCreationOrigin({ provider, sessionId }, spawnedSessions)
    : sessionId
      ? 'user_existing'
      : 'hub_spawned';

  return {
    id: cleanId,
    label: String(raw.label || cleanId).trim(),
    provider,
    mode,
    sessionId,
    title: raw.title ? String(raw.title).trim() : '',
    model: raw.model ? String(raw.model).trim() : defaultModel,
    effort: provider === 'codex' ? (raw.effort ? String(raw.effort).trim() : defaultEffort) : '',
    serviceTier: provider === 'codex' ? normalizeCodexServiceTier(raw.serviceTier) : '',
    defaultWritePolicy,
    creationOrigin,
    userTakenOver: Boolean(raw.userTakenOver),
    ...(raw.lastPreCompactUsedTokens ? { lastPreCompactUsedTokens: Number(raw.lastPreCompactUsedTokens) } : {}),
    ...(raw.lastDirectChatAt ? { lastDirectChatAt: String(raw.lastDirectChatAt) } : {}),
    ...(raw.lastFullAnchorKey ? { lastFullAnchorKey: String(raw.lastFullAnchorKey) } : {}),
  };
}

export const DEFAULT_REVIEW_MAX_LOOPS = 5;
export const DEFAULT_DESIGN_REVIEW_MAX_LOOPS = 2;

function collectLoopTargetStepIds(rawSteps = []) {
  const ids = new Set();
  const list = Array.isArray(rawSteps) ? rawSteps : [];
  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    const lt = s.loopTargetStepId ? String(s.loopTargetStepId).trim() : '';
    if (lt) ids.add(lt);
    const dt = s.delegateTargetStepId ? String(s.delegateTargetStepId).trim() : '';
    if (dt) ids.add(dt);
  }
  return ids;
}

/**
 * Single authoritative floor for AI-proposed dual/multi-reviewer & loop-target `maxLoops`
 * (`review_hub_propose_workflow` / `review_hub_update_workflow`, unless `allowLowerReviewMaxLoops === true`):
 * Keeps code/prose dual-blind reviews at >=5 loops so they don't prematurely pause before converging, while
 * cleanly allowing:
 * - explicit single-reviewer lightweight steps (`participants.length === 1`, e.g. `quick_single_review` / `impl_quick_review`)
 * - design-phase review steps (`focus === 'design'`, Route B: P0-only blocking, max 1 re-check = `maxLoops: 2`)
 * and their companion triage steps to stay at `maxLoops: 2`.
 */
export function enforceMinReviewMaxLoops(steps = [], { minLoops = DEFAULT_REVIEW_MAX_LOOPS } = {}) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return { steps, upgraded: [] };
  }
  const floor = Math.max(1, Math.min(10, Number(minLoops) || DEFAULT_REVIEW_MAX_LOOPS));
  const cleanStepId = (rawS, idx) =>
    String(rawS?.id || `step_${idx + 1}`)
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, '_');

  const exemptLowLoopReviewStepIds = new Set();
  steps.forEach((rawS, idx) => {
    if (rawS?.kind !== 'parallel_review') return;
    const isSingleReviewer =
      Array.isArray(rawS.participants) &&
      rawS.participants.map((p) => String(p || '').trim()).filter(Boolean).length === 1;
    const isDesignReview = String(rawS.focus || '').trim().toLowerCase() === 'design';
    if (isSingleReviewer || isDesignReview) {
      exemptLowLoopReviewStepIds.add(cleanStepId(rawS, idx));
    }
  });

  const loopTargetIds = collectLoopTargetStepIds(steps);
  const upgraded = [];
  const out = steps.map((rawS, idx) => {
    if (!rawS || typeof rawS !== 'object') return rawS;
    const cleanId = cleanStepId(rawS, idx);
    if (exemptLowLoopReviewStepIds.has(cleanId)) {
      return rawS;
    }
    const rawLoopTarget = rawS.loopTargetStepId ? String(rawS.loopTargetStepId).trim() : '';
    const isExemptReviewCompanion = Boolean(
      rawS.kind !== 'parallel_review' && rawLoopTarget && exemptLowLoopReviewStepIds.has(rawLoopTarget),
    );
    if (isExemptReviewCompanion) {
      return rawS;
    }
    const isProtectedLoopStep = rawS.kind === 'parallel_review' || loopTargetIds.has(cleanId);
    const rawVal = Number(rawS.maxLoops);
    if (isProtectedLoopStep && Number.isFinite(rawVal) && rawVal > 0 && rawVal < floor) {
      upgraded.push({
        id: cleanId,
        name: String(rawS.name || cleanId),
        from: Math.floor(rawVal),
        to: floor,
      });
      return { ...rawS, maxLoops: floor };
    }
    return rawS;
  });
  return { steps: out, upgraded };
}

export function normalizeStep(raw = {}, idx = 0, { isLoopTarget = false } = {}) {
  const kind = STEP_KINDS.includes(raw.kind) ? raw.kind : 'execute';
  const focus = STEP_FOCUSES.includes(raw.focus) ? raw.focus : 'code';
  const id = String(raw.id || `step_${idx + 1}`).trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  const participants = Array.isArray(raw.participants)
    ? raw.participants.map((p) => String(p || '').trim()).filter(Boolean)
    : [];

  // Honest permission model (locked): ONLY `parallel_review` and `gate` are forced `read-only`!
  // `handoff`, `triage`, `execute` default to `workspace-write` (preserving saved legacy `read-only` verbatim).
  let writePolicy;
  if (kind === 'parallel_review' || kind === 'gate') {
    writePolicy = 'read-only';
  } else if (WRITE_POLICIES.includes(raw.writePolicy)) {
    writePolicy = raw.writePolicy;
  } else {
    writePolicy = 'workspace-write';
  }

  let triageMode = null;
  let delegateTargetStepId = null;
  if (kind === 'triage') {
    if (TRIAGE_MODES.includes(raw.triageMode)) {
      triageMode = raw.triageMode;
    } else {
      triageMode = null; // Preserved as null if absent on legacy v2 run; derived compatibly at runtime
    }
    delegateTargetStepId =
      triageMode === 'delegate_to_execute' && raw.delegateTargetStepId
        ? String(raw.delegateTargetStepId).trim()
        : raw.delegateTargetStepId && triageMode === null
          ? String(raw.delegateTargetStepId).trim()
          : null;
  }

  const defaultLoops =
    focus === 'design' && (kind === 'parallel_review' || kind === 'triage')
      ? DEFAULT_DESIGN_REVIEW_MAX_LOOPS
      : kind === 'parallel_review' || kind === 'triage' || raw.loopTargetStepId || isLoopTarget
        ? DEFAULT_REVIEW_MAX_LOOPS
        : 1;
  const maxLoops = Math.max(1, Math.min(10, Number(raw.maxLoops) || defaultLoops));
  const status = ['pending', 'running', 'passed', 'done', 'paused', 'skipped', 'error'].includes(raw.status)
    ? raw.status
    : 'pending';

  return {
    id,
    name: String(raw.name || `阶段 ${idx + 1}`).trim(),
    kind,
    participants: kind === 'gate' ? [] : participants,
    writePolicy,
    triageMode,
    delegateTargetStepId,
    focus,
    attachCoupling: Boolean(raw.attachCoupling),
    instructions: String(raw.instructions || '').trim(),
    onPass: String(raw.onPass || (kind === 'handoff' ? 'complete' : 'next')).trim(),
    loopTargetStepId: raw.loopTargetStepId ? String(raw.loopTargetStepId).trim() : null,
    maxLoops,
    status,
    runCount: Math.max(0, Number(raw.runCount) || 0),
    autoLoopCount: Math.max(0, Number(raw.autoLoopCount) || 0),
    consecutiveRejectCount: Math.max(0, Number(raw.consecutiveRejectCount) || 0),
    escalationLoopCount: Math.max(0, Number(raw.escalationLoopCount) || 0),
    preCheckBounceCount: Math.max(0, Number(raw.preCheckBounceCount) || 0),
  };
}

export function normalizeWorkflowSteps(rawSteps = []) {
  const list = Array.isArray(rawSteps) ? rawSteps : [];
  const loopTargetIds = collectLoopTargetStepIds(list);
  return list.map((rawS, idx) => {
    const cleanId = String(rawS?.id || `step_${idx + 1}`).trim().replace(/[^a-zA-Z0-9_-]/g, '_');
    return normalizeStep(rawS, idx, { isLoopTarget: loopTargetIds.has(cleanId) });
  });
}

/**
 * Resolves effective `triageMode` cleanly: uses explicit persisted `step.triageMode` first;
 * only derives a read-only in-memory compatibility value for legacy saved runs missing the field.
 */
export function resolveEffectiveTriageMode(step, nextStep = null) {
  if (!step || step.kind !== 'triage') return null;
  if (TRIAGE_MODES.includes(step.triageMode)) return step.triageMode;
  if ((!step.loopTargetStepId && nextStep?.kind === 'execute') || step.writePolicy === 'read-only') {
    return 'delegate_to_execute';
  }
  return 'direct_fix';
}

export function resolveEffectiveDelegateTargetStepId(step, nextStep = null) {
  const mode = resolveEffectiveTriageMode(step, nextStep);
  if (mode !== 'delegate_to_execute') return null;
  if (step.delegateTargetStepId) return step.delegateTargetStepId;
  if (nextStep?.kind === 'execute') return nextStep.id;
  return null;
}

/**
 * Detects whether a saved v1/legacy-v2 run still has historical `read-only` D/A slots or steps
 * eligible for explicit opt-in user upgrade (NEVER silently upgraded!).
 */
export function hasLegacyReadonlyPrimarySlots(run) {
  if (!run) return false;
  if (Array.isArray(run.legacyReadonlyProtectedPids) && run.legacyReadonlyProtectedPids.length > 0) {
    return true;
  }
  if (Array.isArray(run.legacyReadonlyProtectedKinds) && run.legacyReadonlyProtectedKinds.length > 0) {
    return true;
  }
  const parts = run.participants || {};
  for (const [pid, ep] of Object.entries(parts)) {
    if (['designer', 'owner', 'implementer'].includes(pid) && ep?.defaultWritePolicy === 'read-only') {
      return true;
    }
  }
  for (const s of run.steps || []) {
    if ((s.kind === 'triage' || s.kind === 'handoff') && s.writePolicy === 'read-only') {
      return true;
    }
  }
  return false;
}

export function collectLegacyReadonlyProtectionSets(run) {
  const pids = new Set(Array.isArray(run?.legacyReadonlyProtectedPids) ? run.legacyReadonlyProtectedPids : []);
  const kinds = new Set(Array.isArray(run?.legacyReadonlyProtectedKinds) ? run.legacyReadonlyProtectedKinds : []);
  for (const [pid, ep] of Object.entries(run?.participants || {})) {
    if (['designer', 'owner', 'implementer'].includes(pid) && ep?.defaultWritePolicy === 'read-only') {
      pids.add(pid);
    }
  }
  for (const s of run?.steps || []) {
    if ((s.kind === 'triage' || s.kind === 'handoff') && s.writePolicy === 'read-only') {
      kinds.add(s.kind);
    }
  }
  return { pids, kinds };
}

/**
 * Migrates authentic v1 runs (`slots` + `rounds`, no `steps`) using frozen `LEGACY_V1_MIGRATION_POLICIES`
 * so historical read-only D is NEVER silently elevated to workspace-write (R2-49).
 */
export function migrateLegacyRun(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.workflowVersion === 2 && raw.participants && Array.isArray(raw.steps)) {
    return {
      ...raw,
      version: Math.max(1, Number(raw.version) || 1),
      rotateReviewersNextTurn: Boolean(raw.rotateReviewersNextTurn),
      pauseOnContextHigh: raw.pauseOnContextHigh !== false,
    };
  }

  const presetId = raw.separateDesign ? 'd_triage_code_review' : 'fast_code_review';
  const preset = buildPresetWorkflow(presetId);
  const legacyMap = LEGACY_V1_MIGRATION_POLICIES[presetId];
  const participants = {};

  for (const [k, ep] of Object.entries(preset.participants || {})) {
    const legacyPolicy = legacyMap?.participantPolicies?.[k] || ep.defaultWritePolicy;
    participants[k] = normalizeParticipant(k, { ...ep, defaultWritePolicy: legacyPolicy });
  }

  if (raw.slots) {
    for (const [k, ep] of Object.entries(raw.slots)) {
      if (!ep) continue;
      const legacyPolicy = ep.defaultWritePolicy || legacyMap?.participantPolicies?.[k] || undefined;
      participants[k] = normalizeParticipant(k, {
        ...ep,
        defaultWritePolicy: legacyPolicy,
        label:
          k === 'designer'
            ? '设计对话 D'
            : k === 'implementer'
              ? '实施对话 A'
              : k === 'reviewer1'
                ? '评审 1'
                : k === 'reviewer2'
                  ? '评审 2'
                  : k,
      });
    }
  }

  const steps = preset.steps.map((s, i) => {
    const validParts = s.participants.filter((pid) => Boolean(participants[pid]));
    const override = legacyMap?.stepPolicies?.[s.id] || {};
    return normalizeStep({ ...s, ...override, participants: validParts }, i);
  });

  const statusMap = {
    completed_pass: 'completed',
    paused_after_review: 'paused_step',
    paused_after_fix: 'paused_step',
    running_review: 'paused_interrupted',
    running_triage: 'paused_interrupted',
    running_dispatch: 'paused_interrupted',
  };
  const wasLegacyRunning =
    raw.status === 'running' ||
    String(raw.status || '').startsWith('running_') ||
    raw.status === 'paused_interrupted';

  return {
    ...raw,
    workflowVersion: 2,
    version: Math.max(1, Number(raw.version) || 1),
    legacyPermissionOrigin: 'v1_migrated',
    legacyStopUnverified: wasLegacyRunning && !raw.activeExecutionId && !raw.lastExecutionId && raw.legacyStopVerified !== true,
    presetId,
    createdBy: raw.createdBy || 'ui',
    rationale: raw.rationale || '',
    rotateReviewersNextTurn: false,
    pauseOnContextHigh: raw.pauseOnContextHigh !== false,
    participants,
    steps,
    currentStepIndex: 0,
    status: statusMap[raw.status] || raw.status || 'idle',
    history: Array.isArray(raw.history) ? raw.history : [],
  };
}

/**
 * Validates participants, step references, parallel slot-ID & bound-session uniqueness (R2-58),
 * and explicit `triageMode` / `delegateTargetStepId` targets (R2-45).
 */
export function validateWorkflowRun(run) {
  const errors = [];
  const participants = run.participants || {};
  const steps = Array.isArray(run.steps) ? run.steps : [];

  if (steps.length === 0) {
    errors.push('工作流至少需要包含 1 个阶段');
    return errors;
  }

  const stepMap = new Map();
  for (const s of steps) {
    if (!s.id) errors.push(`阶段「${s.name}」缺少 id`);
    else if (stepMap.has(s.id)) errors.push(`阶段 ID 重复：${s.id}`);
    else stepMap.set(s.id, s);
  }

  const activeKey = (pid) => {
    const p = participants[pid];
    return p && p.sessionId ? `${p.provider}:${p.sessionId}` : null;
  };

  const producerSlotIds = new Set();
  const producerSessionKeys = new Set();
  for (const s of steps) {
    if (s.kind === 'execute' || s.kind === 'triage') {
      for (const pid of s.participants || []) {
        producerSlotIds.add(pid);
        const k = activeKey(pid);
        if (k) producerSessionKeys.add(k);
      }
    }
  }

  for (const s of steps) {
    if (s.kind === 'parallel_review') {
      if (!s.participants || s.participants.length === 0) {
        errors.push(`评审阶段「${s.name}」至少需要指定 1 个评审槽位`);
      }
      const seenSlotId = new Set();
      const seenSession = new Set();
      for (const pid of s.participants || []) {
        if (!participants[pid]) {
          errors.push(`阶段「${s.name}」引用了不存在的槽位：${pid}`);
          continue;
        }
        // Check slot ID uniqueness REGARDLESS of whether sessionId is bound (R2-58)
        if (seenSlotId.has(pid)) {
          errors.push(`评审阶段「${s.name}」不能把同一个槽位（${pid}）重复填写多次`);
        }
        seenSlotId.add(pid);
        if (producerSlotIds.has(pid)) {
          errors.push(`评审阶段「${s.name}」中的槽位 ${pid} 与实施/裁决阶段共用同一槽位（失去独立盲审价值）`);
        }
        const k = activeKey(pid);
        if (k) {
          if (seenSession.has(k)) {
            errors.push(`评审阶段「${s.name}」不能把同一条会话绑定给多个并行评审槽位（会导致并发冲突）`);
          }
          seenSession.add(k);
          if (producerSessionKeys.has(k)) {
            errors.push(`评审阶段「${s.name}」中的槽位 ${pid} 与实施/裁决阶段绑定了同一条会话（失去独立盲审价值）`);
          }
        }
      }
    } else if (s.kind === 'triage' || s.kind === 'execute' || s.kind === 'handoff') {
      if (!s.participants || s.participants.length !== 1) {
        errors.push(`阶段「${s.name}」必须且只能指定 1 个执行槽位`);
      } else if (!participants[s.participants[0]]) {
        errors.push(`阶段「${s.name}」引用了不存在的槽位：${s.participants[0]}`);
      }
    }

    if (s.kind === 'triage' && s.triageMode === 'delegate_to_execute') {
      if (!s.delegateTargetStepId) {
        errors.push(`委托裁决阶段「${s.name}」必须指定下游执行目标阶段（delegateTargetStepId）`);
      } else if (s.delegateTargetStepId === s.id) {
        errors.push(`委托裁决阶段「${s.name}」不能委托给自身`);
      } else {
        const target = stepMap.get(s.delegateTargetStepId);
        if (!target) {
          errors.push(`委托裁决阶段「${s.name}」指向的执行阶段不存在：${s.delegateTargetStepId}`);
        } else if (target.kind !== 'execute') {
          errors.push(`委托裁决阶段「${s.name}」的委托目标「${target.name}」必须是 execute 类型`);
        }
      }
    }

    if (s.loopTargetStepId && !stepMap.has(s.loopTargetStepId)) {
      errors.push(`阶段「${s.name}」的回环目标不存在：${s.loopTargetStepId}`);
    }
    if (s.onPass && s.onPass.startsWith('goto:')) {
      const target = s.onPass.slice(5);
      if (!stepMap.has(target)) {
        errors.push(`阶段「${s.name}」的通过跳转目标不存在：${target}`);
      }
    }
  }

  return errors;
}

/**
 * Single authoritative effective write-policy resolver (zero-exception read-only gate).
 */
export function resolveEffectiveWritePolicy(step, endpoint, run, { attemptKind = 'normal' } = {}) {
  if (attemptKind === 'receipt_repair') {
    return {
      effectivePolicy: 'read-only',
      canWriteResultFile: false,
      hostEnforcement: endpoint?.provider === 'codex' ? 'codex_readonly_surface' : 'agy_ephemeral_readonly_profile',
      reason: '只读回执补录子尝试强制只读且禁止写文件',
    };
  }
  if (step?.kind === 'parallel_review' || step?.kind === 'gate') {
    return {
      effectivePolicy: 'read-only',
      canWriteResultFile: false,
      hostEnforcement: endpoint?.provider === 'codex' ? 'codex_readonly_surface' : 'agy_readonly_profile',
      reason: '评审/闸门阶段强制只读',
    };
  }
  // Intersection of step policy & participant policy (read-only ALWAYS wins! R1-9, R2-15)
  const effectivePolicy =
    step?.writePolicy === 'read-only' || endpoint?.defaultWritePolicy === 'read-only'
      ? 'read-only'
      : 'workspace-write';
  return {
    effectivePolicy,
    canWriteResultFile: effectivePolicy === 'workspace-write',
    hostEnforcement:
      effectivePolicy === 'read-only'
        ? endpoint?.provider === 'codex'
          ? 'codex_readonly_surface'
          : 'agy_readonly_profile'
        : 'workspace_write',
    reason: effectivePolicy === 'read-only' ? '阶段或槽位受只读约束' : 'D/A 可写阶段',
  };
}

/**
 * Single authoritative run-patch applier shared by `orchestrator.mjs`, `review_hub_update_workflow`,
 * and `app_update_run` (eliminates 3 divergent copies! R1-9).
 */
export function applyRunPatch(
  cur,
  patch = {},
  { currentConversationId = null, isRunning = false, logText = '', allowExplicitLegacyStopConfirm = true } = {},
) {
  const runningNow = Boolean(isRunning || cur.status === 'running');
  if (runningNow && (patch.steps || patch.participants || typeof patch.currentStepIndex === 'number')) {
    throw new Error('运行中不可修改槽位或阶段顺序，请先急停或等待暂停');
  }
  if (typeof patch.title === 'string') cur.title = patch.title.trim() || cur.title;
  if (typeof patch.goal === 'string') cur.goal = patch.goal.trim();
  if (typeof patch.rationale === 'string') cur.rationale = patch.rationale.trim();
  if (typeof patch.workspacePath === 'string' && patch.workspacePath.trim()) {
    if (!isAbsoluteWorkspacePath(patch.workspacePath)) {
      throw new Error('工作区目录必须是明确的绝对路径（例如 D:\\projects\\my-app 或 /path/to/project），拒绝相对路径');
    }
    const nextWs = normalizeWorkspacePath(patch.workspacePath);
    if (isAbsoluteWorkspacePath(cur.workspacePath || '') && !workspacePathsEqual(cur.workspacePath, nextWs)) {
      throw new Error('该工单已绑定工作区目录，不支持中途切换到其他项目；如需处理其他项目请新建工单');
    }
    cur.workspacePath = nextWs;
  }
  if (typeof patch.autoFlow === 'boolean') cur.autoFlow = patch.autoFlow;
  if (typeof patch.rotateReviewersNextTurn === 'boolean') {
    cur.rotateReviewersNextTurn = patch.rotateReviewersNextTurn;
  }
  if (typeof patch.pauseOnContextHigh === 'boolean') {
    cur.pauseOnContextHigh = patch.pauseOnContextHigh;
  }
  if (typeof patch.contextWarnPct === 'number') {
    cur.contextWarnPct = Math.max(40, Math.min(95, Math.round(patch.contextWarnPct)));
  }
  if (typeof patch.reviewerAutoRotatePct === 'number') {
    cur.reviewerAutoRotatePct =
      patch.reviewerAutoRotatePct === 0 ? 0 : Math.max(40, Math.min(95, Math.round(patch.reviewerAutoRotatePct)));
  }
  if (typeof patch.implementerAutoRotatePct === 'number') {
    cur.implementerAutoRotatePct =
      patch.implementerAutoRotatePct === 0 ? 0 : Math.max(40, Math.min(95, Math.round(patch.implementerAutoRotatePct)));
  }
  if (Array.isArray(patch.invariants)) {
    cur.invariants = patch.invariants.map((s) => String(s || '').trim()).filter(Boolean);
  }
  if (typeof patch.invariantsLocked === 'boolean') cur.invariantsLocked = patch.invariantsLocked;
  if (Array.isArray(patch.extraDocPaths)) {
    cur.extraDocPaths = Array.from(new Set(patch.extraDocPaths.map((s) => String(s || '').trim()).filter(Boolean)));
  }
  if (typeof patch.preReviewCheckCommand === 'string') {
    cur.preReviewCheckCommand = patch.preReviewCheckCommand.trim();
  }
  if (patch.explicitLegacyPermissionUpgrade) {
    for (const [pid, ep] of Object.entries(cur.participants || {})) {
      if (['designer', 'owner', 'implementer'].includes(pid) && ep.defaultWritePolicy === 'read-only') {
        ep.defaultWritePolicy = 'workspace-write';
      }
    }
    for (const s of cur.steps || []) {
      if ((s.kind === 'triage' || s.kind === 'handoff') && s.writePolicy === 'read-only') {
        s.writePolicy = 'workspace-write';
      }
    }
    cur.logs = [
      ...(cur.logs || []).slice(-80),
      { at: new Date().toISOString(), text: '🔓 用户已显式升级此历史工单至新版口径（仅评审只读，D/A 可写）' },
    ];
  }
  if (patch.explicitLegacyStopConfirm && allowExplicitLegacyStopConfirm !== false) {
    if (isRunning || cur.status === 'running' || String(cur.status || '').startsWith('running_')) {
      throw new Error('工单当前处于运行中状态，请先急停后再确认停机');
    }
    cur.legacyStopUnverified = false;
    cur.legacyStopVerified = true;
    if (cur.pauseKind === 'legacy_stop_unverified') {
      cur.pauseKind = 'interrupted';
    }
    cur.logs = [
      ...(cur.logs || []).slice(-80),
      { at: new Date().toISOString(), text: '✅ 用户已人工确认升级前旧单已安全停机，解除保护锁' },
    ];
  }
  if (patch.participants) {
    const nextParts = {};
    for (const [pid, rawP] of Object.entries(patch.participants)) {
      if (!rawP) continue;
      // Server-authoritative origin derived strictly from `cur.spawnedSessions` (R1-1, R2-4)!
      const norm = normalizeParticipant(pid, rawP, {
        currentConversationId,
        spawnedSessions: cur.spawnedSessions || [],
      });
      nextParts[norm.id] = norm;
    }
    cur.participants = nextParts;
  }
  const prevCurStepId =
    Array.isArray(cur.steps) && cur.currentStepIndex >= 0 && cur.currentStepIndex < cur.steps.length
      ? String(cur.steps[cur.currentStepIndex]?.id || '')
      : '';
  let pausedStepDeleted = false;
  if (Array.isArray(patch.steps)) {
    const prevStepsById = new Map((cur.steps || []).map((s) => [s.id, s]));
    const loopTargetIds = collectLoopTargetStepIds(patch.steps);
    cur.steps = patch.steps.map((rawS, idx) => {
      const cleanId = String(rawS?.id || `step_${idx + 1}`).trim().replace(/[^a-zA-Z0-9_-]/g, '_');
      const norm = normalizeStep(rawS, idx, { isLoopTarget: loopTargetIds.has(cleanId) });
      const prev = prevStepsById.get(norm.id);
      if (prev) {
        // Preserve engine-owned monotonic step counters across outline / UI edits (R2-1)!
        norm.runCount = Math.max(Number(prev.runCount) || 0, Number(norm.runCount) || 0);
        if (typeof rawS?.autoLoopCount !== 'number') {
          norm.autoLoopCount = Math.max(0, Number(prev.autoLoopCount) || 0);
        }
        if (typeof rawS?.consecutiveRejectCount !== 'number') {
          norm.consecutiveRejectCount = Math.max(0, Number(prev.consecutiveRejectCount) || 0);
        }
        if (typeof rawS?.escalationLoopCount !== 'number') {
          norm.escalationLoopCount = Math.max(0, Number(prev.escalationLoopCount) || 0);
        }
      }
      return norm;
    });
  }
  if (typeof patch.currentStepIndex === 'number') {
    cur.currentStepIndex = Math.max(0, Math.min(cur.steps.length, Math.floor(patch.currentStepIndex)));
  } else if (Array.isArray(patch.steps) && prevCurStepId) {
    // Follow the current/paused step by its stable step ID when steps are reordered or inserted (R2-1)!
    const movedIdx = cur.steps.findIndex((s) => s.id === prevCurStepId);
    if (movedIdx >= 0) {
      cur.currentStepIndex = movedIdx;
    } else {
      pausedStepDeleted = true;
      cur.currentStepIndex = Math.max(0, Math.min(cur.currentStepIndex || 0, Math.max(0, cur.steps.length - 1)));
    }
  } else if (cur.currentStepIndex > cur.steps.length) {
    cur.currentStepIndex = Math.max(0, cur.steps.length - 1);
  }
  if (pausedStepDeleted) {
    cur._pausedStepDeletedByEdit = true;
  }
  if (cur.pendingDesignerEscalation) {
    const activeCurStep = cur.steps?.[cur.currentStepIndex] || null;
    const escDesignerPid = cur.pendingDesignerEscalation.designerPid || 'designer';
    if (
      pausedStepDeleted ||
      !activeCurStep ||
      activeCurStep.kind !== 'execute' ||
      activeCurStep.id !== cur.pendingDesignerEscalation.stepId ||
      !cur.participants?.[escDesignerPid]
    ) {
      cur.pendingDesignerEscalation = null;
    }
  }
  if (logText) {
    cur.logs = [...(cur.logs || []).slice(-80), { at: new Date().toISOString(), text: logText }];
  }
  return cur;
}
