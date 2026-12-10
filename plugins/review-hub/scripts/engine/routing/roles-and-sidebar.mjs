// =============================================================================
// Role Classification, Visible Primary AgY Protection & Effective Participants
// =============================================================================

function participatesInWorkStep(run, pid) {
  return (run?.steps || []).some(
    (s) => ['triage', 'execute', 'handoff'].includes(s.kind) && s.participants?.includes(pid),
  );
}

function isReviewerParticipant(run, pid, endpoint) {
  const inReviewSteps = (run?.steps || []).some((s) => s.kind === 'parallel_review' && s.participants?.includes(pid));
  const inWorkSteps = participatesInWorkStep(run, pid);
  return !inWorkSteps && (inReviewSteps || String(pid).startsWith('reviewer') || endpoint?.defaultWritePolicy === 'read-only');
}

function isDelegateTriageStep(step, nextStep = null) {
  if (!step || step.kind !== 'triage') return false;
  if (step.triageMode === 'delegate_to_execute') return true;
  if (step.triageMode === 'direct_fix') return false;
  return Boolean((!step.loopTargetStepId && nextStep?.kind === 'execute') || step.writePolicy === 'read-only');
}

/**
 * Single authoritative primary-owner (Designer / Coordinator) resolver shared by engine & UI:
 * - Honors canonical `designer` / `owner` IDs first.
 * - Supports custom multi-slot IDs (e.g. `D` / `A`, `lead` / `coder`) by inspecting workflow
 *   structure (`delegate_to_execute` triage owner -> `triage`/`handoff` owner -> unique
 *   `user_existing` AgY work slot -> `implementer` fallback).
 */
export function resolvePrimaryOwnerParticipantId(run) {
  const parts = run?.participants || {};
  if (parts.designer) return 'designer';
  if (parts.owner) return 'owner';

  const workSlots = Object.entries(parts).filter(
    ([otherPid, otherEp]) => !isReviewerParticipant(run, otherPid, otherEp),
  );
  if (workSlots.length === 0) return null;

  const activeWorkSlots = workSlots.filter(([otherPid]) => participatesInWorkStep(run, otherPid));
  const candidates = activeWorkSlots.length > 0 ? activeWorkSlots : workSlots;
  if (candidates.length === 1) return candidates[0][0];

  const steps = Array.isArray(run?.steps) ? run.steps : [];
  const candidateIds = new Set(candidates.map(([pid]) => pid));
  const delegateTargetPids = new Set();
  const delegatingTriagePids = new Set();
  const triageOrHandoffPids = new Set();

  for (let i = 0; i < steps.length; i += 1) {
    const s = steps[i];
    if (!s) continue;
    if (s.kind === 'triage') {
      const nextStep = steps[i + 1] || null;
      const isDelegate = isDelegateTriageStep(s, nextStep);
      for (const pid of s.participants || []) {
        if (!candidateIds.has(pid)) continue;
        triageOrHandoffPids.add(pid);
        if (isDelegate) delegatingTriagePids.add(pid);
      }
      if (isDelegate) {
        const targetId = s.delegateTargetStepId || (nextStep?.kind === 'execute' ? nextStep.id : null);
        const targetStep = targetId ? steps.find((x) => x?.id === targetId) : null;
        for (const tpid of targetStep?.participants || []) delegateTargetPids.add(tpid);
      }
    } else if (s.kind === 'handoff') {
      for (const pid of s.participants || []) {
        if (candidateIds.has(pid)) triageOrHandoffPids.add(pid);
      }
    }
  }

  const pickPreferred = (pool) => {
    if (pool.length === 0) return null;
    if (pool.length === 1) return pool[0];
    const userExisting = pool.filter((pid) => parts[pid]?.creationOrigin === 'user_existing');
    if (userExisting.length === 1) return userExisting[0];
    const agyExisting = userExisting.filter((pid) => parts[pid]?.provider === 'agy');
    if (agyExisting.length === 1) return agyExisting[0];
    return pool[0];
  };

  const tier1 = candidates
    .map(([pid]) => pid)
    .filter((pid) => delegatingTriagePids.has(pid) && !delegateTargetPids.has(pid));
  if (tier1.length > 0) return pickPreferred(tier1);

  const tier2 = candidates
    .map(([pid]) => pid)
    .filter((pid) => triageOrHandoffPids.has(pid) && !delegateTargetPids.has(pid));
  if (tier2.length > 0) return pickPreferred(tier2);

  const userExistingAgy = candidates
    .map(([pid]) => pid)
    .filter((pid) => parts[pid]?.creationOrigin === 'user_existing' && parts[pid]?.provider === 'agy');
  if (userExistingAgy.length === 1) return userExistingAgy[0];

  if (candidateIds.has('implementer')) return 'implementer';
  return null;
}

export function classifyParticipantRole(run, pid, ep = null) {
  if (pid === 'designer' || pid === 'owner') return 'primary_owner';
  const endpoint = ep || run?.participants?.[pid];
  if (isReviewerParticipant(run, pid, endpoint)) return 'reviewer';
  const primaryPid = resolvePrimaryOwnerParticipantId(run);
  if (primaryPid) {
    return pid === primaryPid ? 'primary_owner' : 'separated_implementer';
  }
  return 'separated_implementer';
}

export function isProtectedVisiblePrimaryAgySession(run, sessionId, { ephemeralSession = false } = {}) {
  if (!sessionId || ephemeralSession) return false;
  if ((run?.spawnedSessions || []).some(
    (entry) => entry?.provider === 'agy' && entry.sessionId === sessionId &&
      (entry.preserveVisiblePrimary === true ||
        (!entry.ephemeral && !entry.autoArchived && (entry.role === 'designer' || entry.role === 'owner'))),
  )) return true;
  return Object.entries(run?.participants || {}).some(
    ([pid, ep]) => ep?.provider === 'agy' && ep.sessionId === sessionId &&
      classifyParticipantRole(run, pid, ep) === 'primary_owner',
  );
}

export function isProtectedVisiblePrimaryAgySessionInRuns(runs, sessionId, { currentRun = null, ephemeralSession = false } = {}) {
  return (runs || []).some((run) => {
    const isCurrentRun = run === currentRun || Boolean(currentRun?.id && run?.id === currentRun.id);
    return isProtectedVisiblePrimaryAgySession(run, sessionId, {
      ephemeralSession: isCurrentRun && ephemeralSession,
    });
  });
}

export function collectProtectedVisiblePrimaryAgySessionIds(runs) {
  const protectedIds = new Set();
  for (const run of runs || []) {
    for (const entry of [...Object.values(run?.participants || {}), ...(run?.spawnedSessions || [])]) {
      if (entry?.provider === 'agy' && entry.sessionId && isProtectedVisiblePrimaryAgySession(run, entry.sessionId)) {
        protectedIds.add(entry.sessionId);
      }
    }
  }
  return protectedIds;
}

export function isSeparatedImplementerSlot(run, pid, ep = null) {
  return classifyParticipantRole(run, pid, ep) === 'separated_implementer';
}

export function shouldPauseOnContextHigh(run, pid, ep = null, { ephemeralSession = false, stepKind = '' } = {}) {
  if (stepKind === 'handoff') return false;
  const endpoint = ep || run?.participants?.[pid];
  if (!run || endpoint?.provider !== 'agy' || run.pauseOnContextHigh === false || ephemeralSession) return false;
  return classifyParticipantRole(run, pid, endpoint) === 'primary_owner';
}

export function shouldAutoHideManagedSession({
  run, pid, ep = null, stepKind = '', ephemeralSession = false, creationOrigin = '', runs = [run],
}) {
  const endpoint = ep || run?.participants?.[pid];
  if (endpoint?.provider !== 'agy' || creationOrigin === 'user_existing') return false;
  if (isProtectedVisiblePrimaryAgySessionInRuns(runs, endpoint.sessionId, { currentRun: run, ephemeralSession })) return false;
  if (ephemeralSession || stepKind === 'parallel_review') return true;
  return classifyParticipantRole(run, pid, endpoint) !== 'primary_owner';
}

/**
 * Single authoritative predicate for Design/Implementer separation:
 * Returns the dedicated primary owner when the executing slot is a separated implementer.
 * Shared by prompt construction (`buildExecuteStepPrompt`), receipt evaluation (`evaluateExecuteStep`),
 * and runner settlement (`_settleStepReceipt`) so separated A NEVER pauses directly to ask the user!
 */
export function resolveDesignerEscalationTarget(run, stepPid) {
  if (!run?.participants?.[stepPid] || !isSeparatedImplementerSlot(run, stepPid)) return null;
  const pid = resolvePrimaryOwnerParticipantId(run);
  if (!pid || pid === stepPid) return null;
  const endpoint = run.participants[pid];
  return endpoint ? { pid, endpoint } : null;
}

export function getEffectiveStepParticipantIds(run, step) {
  if (!step) return [];
  const esc = run?.pendingDesignerEscalation;
  if (
    step.kind === 'execute' &&
    esc &&
    esc.stepId === step.id &&
    esc.designerPid &&
    run?.participants?.[esc.designerPid]
  ) {
    return [esc.designerPid];
  }
  return Array.isArray(step.participants) ? step.participants : [];
}

// =============================================================================
// Single Authoritative Focus-Aware Review Severity Classifier (Engine + UI)
// =============================================================================

/**
 * Single authoritative blocking severity list by review `focus`:
 * - `design`: ONLY `P0` fatal flaws (plus `confirmed_patch`) block and trigger a re-review loop (max 1 re-check);
 *   `P1` reminders and `P2` notes flow straight to Designer D without blocking!
 * - `code` / `prose` / default: both `P0` and `P1` block.
 */
export function getBlockingSeveritiesForFocus(focus = 'code') {
  return String(focus || '').trim().toLowerCase() === 'design' ? ['P0'] : ['P0', 'P1'];
}

export function isIssueBlockingForFocus(issue, focus = 'code') {
  const sev = String(issue?.severity || '').trim().toUpperCase();
  return getBlockingSeveritiesForFocus(focus).includes(sev);
}

/**
 * Classifies reviewer issues into blocking vs non-blocking reminders/notes by `focus`.
 * Pure & browser-safe so backend evaluators, closing audit summaries, participant cards,
 * and history modals all share ONE exact definition with zero drift.
 */
export function classifyReviewIssuesForFocus(issues = [], focus = 'code') {
  const isDesign = String(focus || '').trim().toLowerCase() === 'design';
  const blockingIssues = [];
  const advisoryP1Issues = [];
  const p2Issues = [];
  for (const iss of Array.isArray(issues) ? issues : []) {
    const sev = String(iss?.severity || '').trim().toUpperCase();
    if (sev === 'P0') {
      blockingIssues.push(iss);
    } else if (sev === 'P1') {
      if (isDesign) advisoryP1Issues.push(iss);
      else blockingIssues.push(iss);
    } else {
      p2Issues.push(iss);
    }
  }
  return {
    blockingIssues,
    advisoryP1Issues,
    p2Issues,
    blockingCount: blockingIssues.length,
    advisoryP1Count: advisoryP1Issues.length,
    p2Count: p2Issues.length,
  };
}

export function resolveHistoryReviewFocus(run, historyEntry) {
  if (historyEntry?.focus) return String(historyEntry.focus).trim().toLowerCase();
  if (historyEntry?.stepId && Array.isArray(run?.steps)) {
    const matched = run.steps.find((s) => s?.id === historyEntry.stepId);
    if (matched?.focus) return String(matched.focus).trim().toLowerCase();
  }
  return 'code';
}

// =============================================================================
// Single Authoritative Session-Aware Invariants Anchor Policy
// =============================================================================

export function buildFullAnchorKey(sessionId, focus = 'code') {
  const sid = String(sessionId || '').trim();
  if (!sid) return '';
  const effFocus = String(focus || 'code').trim().toLowerCase() || 'code';
  return `${sid}:${effFocus}`;
}

/**
 * Single authoritative predicate deciding whether a prompt can use the compact
 * reused-session invariants anchor (keeping numbered `run.invariants` + 1-line recency
 * reminder while skipping ~500 chars of repeated anti-patch/pragmatism boilerplate):
 * - Brand-new sessions (`!ep.sessionId`), mid-run rotated sessions (`priorSessionHandoff`),
 *   ephemeral read-only sessions (`ephemeralSession`), first turn of an existing conversation
 *   in this run, focus transitions (`design` <-> `code`), and first turn after `/compact`
 *   (`lastFullAnchorKey` cleared) ALL receive the FULL anchor (`false`).
 * - ONLY consecutive turns on the EXACT same `sessionId` + `focus` without `/compact`
 *   use the compact anchor (`true`).
 */
export function shouldUseCompactInvariantsAnchor(
  ep,
  { focus = 'code', ephemeralSession = false, priorSessionHandoff = '' } = {},
) {
  if (ephemeralSession) return false;
  if (String(priorSessionHandoff || '').trim()) return false;
  const sid = String(ep?.sessionId || '').trim();
  if (!sid) return false;
  const expectedKey = buildFullAnchorKey(sid, focus);
  return Boolean(expectedKey && ep?.lastFullAnchorKey === expectedKey);
}
