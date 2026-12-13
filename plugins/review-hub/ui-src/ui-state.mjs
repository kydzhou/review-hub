import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps/app-with-deps';
import {
  normalizeWorkspacePathClient,
  resolveEffectiveWorkspaceClient,
  resolveProjectMatchedConversationClient,
  reconcilePresetModelsWithPickers,
  buildInitialUiState,
  bumpUserActionSeq,
  acceptHubState,
} from './ui-logic.mjs';

const uiHooks = {
  render: () => {},
  patchLiveActivityDom: () => {},
  patchParticipantContextsDom: () => {},
};

export function registerUiHooks(hooks = {}) {
  if (typeof hooks.render === 'function') uiHooks.render = hooks.render;
  if (typeof hooks.patchLiveActivityDom === 'function') uiHooks.patchLiveActivityDom = hooks.patchLiveActivityDom;
  if (typeof hooks.patchParticipantContextsDom === 'function') uiHooks.patchParticipantContextsDom = hooks.patchParticipantContextsDom;
}

export function render() {
  return uiHooks.render();
}
function patchLiveActivityDom() {
  return uiHooks.patchLiveActivityDom();
}
function patchParticipantContextsDom() {
  return uiHooks.patchParticipantContextsDom();
}


export const app = new App({ name: 'Review Hub', version: '2.1.0' }, {});
export const state = buildInitialUiState();

let pollTimer = null;
let pollInFlight = false;
let toastTimer = null;
let deferredRenderTimer = null;
let isComposing = false;
let lastInputActivityAt = 0;
let liveElapsedTicker = null;

export function isEditableElement(el) {
  if (!el) return false;
  const tag = String(el.tagName || '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(el.isContentEditable);
}

export function isUserInteractingWithInput() {
  if (isComposing) return true;
  if (Date.now() - lastInputActivityAt < 1800) return true;
  return isEditableElement(document.activeElement);
}

/**
 * Flushes deferred structural UI updates once the user finishes editing/blurs inputs (R2-36),
 * with a short delay after `focusout` so pending button clicks are never swallowed by `render()`.
 */
export function scheduleDeferredStructuralFlush(delayMs = 180) {
  if (deferredRenderTimer) clearTimeout(deferredRenderTimer);
  deferredRenderTimer = setTimeout(() => {
    deferredRenderTimer = null;
    if (!state.pendingStructuralRender && !state.pendingHydrateAfterEdit) return;
    if (state.busy) return;
    if (isComposing || isEditableElement(document.activeElement)) return;
    lastInputActivityAt = 0;
    const needHydrate = Boolean(state.pendingHydrateAfterEdit);
    state.pendingStructuralRender = false;
    state.pendingHydrateAfterEdit = false;
    render();
    if (needHydrate) {
      void hydrateFullState({ includePickers: false, background: true });
    }
  }, delayMs);
}

document.addEventListener('compositionstart', () => {
  isComposing = true;
  lastInputActivityAt = Date.now();
});
document.addEventListener('compositionend', () => {
  isComposing = false;
  lastInputActivityAt = Date.now();
  if (state.pendingStructuralRender || state.pendingHydrateAfterEdit) {
    scheduleDeferredStructuralFlush(1850);
  }
});
document.addEventListener('focusin', (e) => {
  if (isEditableElement(e.target)) lastInputActivityAt = Date.now();
});
document.addEventListener('focusout', () => {
  if (state.pendingStructuralRender || state.pendingHydrateAfterEdit) {
    scheduleDeferredStructuralFlush(180);
  }
});
document.addEventListener('input', (e) => {
  if (isEditableElement(e.target)) lastInputActivityAt = Date.now();
});
document.addEventListener('keydown', (e) => {
  if (isEditableElement(e.target)) lastInputActivityAt = Date.now();
});

export function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function clone(x) {
  return JSON.parse(JSON.stringify(x));
}

export function fmtTokens(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export function fmtBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${Math.round(n)} B`;
}

export function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function applyTheme(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute('data-theme', ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

export function showToast(text, isError = false) {
  state.toast = { text, isError };
  const existing = document.getElementById('hubToastBanner');
  if (existing && isUserInteractingWithInput()) {
    existing.className = `banner ${isError ? 'critical' : 'healthy'}`;
    existing.innerHTML = `<span>${esc(text)}</span>`;
  } else if (!isUserInteractingWithInput()) {
    render();
  }
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    state.toast = null;
    const el = document.getElementById('hubToastBanner');
    if (el) el.remove();
    else if (!isUserInteractingWithInput()) render();
  }, 4800);
}

export function getSelectedRun() {
  if (!state.selectedRunFull) return null;
  if (state.selectedRunId && state.selectedRunFull.id !== state.selectedRunId) return null;
  return state.selectedRunFull;
}

export function getSelectedSummary() {
  const runs = state.hub?.runs || [];
  if (!runs.length || !state.selectedRunId) return null;
  return runs.find((r) => r.id === state.selectedRunId) || null;
}

export function getPresets() {
  return state.pickers?.presets || [];
}

export function getSlotContext(run, pid) {
  return state.selectedParticipantContexts?.[pid] || run?.participantContexts?.[pid] || null;
}

export async function callTool(name, args) {
  const res = await app.callServerTool({ name, arguments: args });
  if (res?.isError) {
    const errTxt = res?.content?.map((c) => c.text).join('\n') || '操作失败';
    throw new Error(errTxt);
  }
  return res?.structuredContent || null;
}

export function clearPollTimer() {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

export function scheduleNextPoll() {
  clearPollTimer();
  const runs = state.hub?.runs || [];
  const hasRunning = runs.some((r) => r.status === 'running') && !state.staleRunning;
  const delayMs = hasRunning ? 1600 : 5000;
  pollTimer = setTimeout(() => {
    pollTimer = null;
    void runBackgroundPoll();
  }, delayMs);
}

export function ensureElapsedTicker() {
  const run = getSelectedRun();
  const shouldTick = Boolean(run && run.status === 'running' && !state.staleRunning);
  if (shouldTick && !liveElapsedTicker) {
    liveElapsedTicker = setInterval(() => {
      patchLiveActivityDom();
    }, 1000);
  } else if (!shouldTick && liveElapsedTicker) {
    clearInterval(liveElapsedTicker);
    liveElapsedTicker = null;
  }
}

export async function runBackgroundPoll() {
  if (pollInFlight) return;
  const isModalOrEditorOpen =
    state.busy ||
    state.openingCreateModal ||
    state.showRunSwitcher ||
    state.showCreateModal ||
    state.showCleanupModal ||
    state.showMoreModal ||
    state.editingParticipantId ||
    state.addingParticipant ||
    state.editingStepIndex !== null ||
    state.editingInvariants ||
    state.editingSettings;

  if (document.hidden || isModalOrEditorOpen) {
    scheduleNextPoll();
    return;
  }

  pollInFlight = true;
  const requestSeq = state.latestUserActionSeq;
  try {
    const args = {
      selectedRunId: state.selectedRunId,
      selectedRunVersion: state.selectedRunFull?.id === state.selectedRunId ? state.selectedRunVersion : null,
      selectionSource: state.selectionSource || 'auto',
      includePickers: false,
      liveCursor: state.liveCursor || null,
    };
    const sc = await callTool('app_get_state', args);
    if (!sc) return;
    const res = acceptHubState(state, sc, { source: 'background', requestSeq });
    if (!res.accepted) return;

    const editingNow = isUserInteractingWithInput();
    if (!res.liveOnlyUpdate && editingNow) {
      // Preserve live edit focus, but mark deferred structural render so blur/compositionend flushes fresh UI (R2-36)!
      state.pendingStructuralRender = true;
      if (res.needsHydrate) state.pendingHydrateAfterEdit = true;
      scheduleDeferredStructuralFlush(1900);
      patchLiveActivityDom();
      patchParticipantContextsDom();
    } else if (res.liveOnlyUpdate) {
      if (state.pendingStructuralRender && !editingNow) {
        state.pendingStructuralRender = false;
        render();
      } else {
        patchLiveActivityDom();
        patchParticipantContextsDom();
      }
    } else {
      state.pendingStructuralRender = false;
      render();
    }
    if (res.needsHydrate && !editingNow) {
      state.pendingHydrateAfterEdit = false;
      await hydrateFullState({ includePickers: false, background: true });
    }
  } catch {
    // quiet on background poll
  } finally {
    pollInFlight = false;
    scheduleNextPoll();
  }
}

export async function hydrateFullState({
  includePickers = false,
  workspacePath = undefined,
  forceRefreshContexts = false,
  forceRefreshQuota = false,
  background = false,
  expectedDraftGeneration = null,
} = {}) {
  const reqSeq = background ? state.latestUserActionSeq : bumpUserActionSeq(state);
  const targetRunId = state.selectedRunId;
  try {
    const args = {
      selectedRunId: targetRunId,
      selectedRunVersion: null,
      selectionSource: state.selectionSource || 'auto',
      includePickers: Boolean(includePickers),
      forceRefreshContexts: Boolean(forceRefreshContexts),
      ...(forceRefreshQuota ? { forceRefreshQuota: true } : {}),
    };
    if (workspacePath) args.workspacePath = workspacePath;
    const sc = await callTool('app_get_state', args);
    if (!sc) return false;
    const res = acceptHubState(state, sc, {
      source: background ? 'background' : 'manual',
      requestSeq: reqSeq,
      force: false,
      expectedRunId: state.selectionSource === 'user' ? targetRunId : null,
      expectedWorkspacePath: workspacePath || '',
      expectedDraftGeneration,
    });
    if (res.accepted) {
      if (background && isUserInteractingWithInput()) {
        state.pendingStructuralRender = true;
        scheduleDeferredStructuralFlush(1900);
        patchLiveActivityDom();
        patchParticipantContextsDom();
      } else {
        state.pendingStructuralRender = false;
        render();
      }
    }
    scheduleNextPoll();
    return Boolean(res.accepted || res.pickersAccepted);
  } catch (err) {
    if (!background) showToast(err?.message || '刷新失败', true);
    scheduleNextPoll();
    return false;
  }
}

export async function dispatchAction(runId, action, payload = {}, { cmdId = null, toastOk = '' } = {}) {
  const run = getSelectedRun();
  const expectedVersion = run && run.id === runId ? Number(run.version || 1) : undefined;
  const reqSeq = bumpUserActionSeq(state);
  state.busy = true;
  render();
  try {
    const sc = await callTool('app_dispatch_action', {
      runId,
      action,
      ...(cmdId ? { cmdId } : {}),
      ...(typeof expectedVersion === 'number' ? { expectedVersion } : {}),
      payload,
    });
    if (sc) {
      acceptHubState(state, sc, { source: 'manual', requestSeq: reqSeq, force: true, expectedRunId: runId });
    }
    if (sc?.commandStatus === 'queued_unconfirmed') {
      showToast('指令已入队等待后台确认，你的输入草稿已保留（请稍后刷新核对）');
      return true;
    }
    const defaultMsg =
      action === 'stop_run'
        ? '已发送急停指令，并通知后台安全停机'
        : action === 'pass_gate'
          ? '已放行人工闸门，正在继续后续阶段'
          : action === 'complete_receipt_only'
            ? '已启动只读回执补录（不重复修改文件）'
            : action === 'retry_pending_public_copies'
              ? '已完成补写公开答卷与结案账本'
              : '已启动/恢复工作流执行';
    showToast(toastOk || defaultMsg);
    return true;
  } catch (err) {
    showToast(err?.message || String(err), true);
    return false;
  } finally {
    state.busy = false;
    render();
    scheduleNextPoll();
  }
}

export async function saveRunPatch(runId, patch, toastMsg = '已保存') {
  const run = getSelectedRun();
  const expectedVersion = run && run.id === runId ? Number(run.version || 1) : undefined;
  const reqSeq = bumpUserActionSeq(state);
  state.busy = true;
  render();
  try {
    const sc = await callTool('app_update_run', {
      runId,
      ...(typeof expectedVersion === 'number' ? { expectedVersion } : {}),
      ...patch,
    });
    // Pass monotonic `requestSeq` & `expectedRunId` WITHOUT `force: true` so a late save for A never switches away from B (R2-31)!
    if (sc) acceptHubState(state, sc, { source: 'manual', requestSeq: reqSeq, expectedRunId: runId });
    if (toastMsg) showToast(toastMsg);
    return true;
  } catch (err) {
    showToast(err?.message || String(err), true);
    return false;
  } finally {
    state.busy = false;
    render();
    scheduleNextPoll();
  }
}

export function buildDraftFromPreset(presetId = 'design_led_full', prevDraft = null, { initialWorkspacePath = '', preferHost = undefined } = {}) {
  const presets = getPresets();
  const preset = presets.find((p) => p.id === presetId) || presets[0];
  // Preserve "为本对话新建任务" (`preferHostOnly`) intent across template switches, directory switches, and submit (R2-3)!
  const effectivePreferHost = typeof preferHost === 'boolean' ? preferHost : Boolean(prevDraft?.preferHostOnly);
  const ws =
    prevDraft?.workspacePath !== undefined
      ? prevDraft.workspacePath
      : resolveEffectiveWorkspaceClient({
          inputWorkspacePath: initialWorkspacePath,
          currentHostWorkspace: state.hub?.currentHostWorkspace || '',
          defaultWorkspace: state.hub?.defaultWorkspace || '',
          preferHost: effectivePreferHost,
        });
  const normWs = normalizeWorkspacePathClient(ws);
  const participants = preset
    ? clone(preset.participants)
    : {
        implementer: {
          id: 'implementer',
          label: '实施对话 A',
          provider: 'agy',
          mode: 'new',
          sessionId: null,
          model: 'gemini-4-neon-xhigh',
          effort: '',
          defaultWritePolicy: 'workspace-write',
        },
        reviewer1: {
          id: 'reviewer1',
          label: '评审 1 (AgY)',
          provider: 'agy',
          mode: 'new',
          sessionId: null,
          model: 'gemini-4-neon-xhigh',
          effort: '',
          defaultWritePolicy: 'read-only',
        },
        reviewer2: {
          id: 'reviewer2',
          label: '评审 2 (Codex)',
          provider: 'codex',
          mode: 'new',
          sessionId: null,
          model: 'gpt-6.2-astra',
          effort: 'ultra',
          defaultWritePolicy: 'read-only',
        },
      };

  reconcilePresetModelsWithPickers(participants, state.pickers);

  const matched = resolveProjectMatchedConversationClient({
    agyConversations: state.pickers?.agyConversations || [],
    workspacePath: normWs,
    currentHostConvId: state.hub?.currentHostConvId || null,
    currentHostWorkspace: state.hub?.currentHostWorkspace || '',
    preferHostOnly: effectivePreferHost,
    pickers: state.pickers,
    defaultProjectId: state.hub?.defaultProjectId || '',
    defaultWorkspace: state.hub?.defaultWorkspace || '',
  });
  const primaryKey = participants.designer
    ? 'designer'
    : participants.owner
      ? 'owner'
      : participants.implementer
        ? 'implementer'
        : null;
  const autoBoundParticipantMap = {};
  if (primaryKey && participants[primaryKey]?.provider === 'agy' && !participants[primaryKey].sessionId) {
    if (matched?.id) {
      participants[primaryKey].mode = 'existing';
      participants[primaryKey].sessionId = matched.id;
      participants[primaryKey].creationOrigin = 'user_existing';
      const originWs = normalizeWorkspacePathClient(
        matched.cwd || (Array.isArray(matched.workspacePaths) ? matched.workspacePaths[0] : '') || normWs || '',
      );
      autoBoundParticipantMap[primaryKey] = { mode: 'existing', sessionId: matched.id, workspacePath: originWs };
    } else {
      participants[primaryKey].mode = 'new';
      participants[primaryKey].sessionId = null;
      participants[primaryKey].creationOrigin = 'hub_spawned';
      autoBoundParticipantMap[primaryKey] = { mode: 'new', sessionId: null, workspacePath: normWs };
    }
  }

  return {
    presetId: preset?.id || presetId,
    title: prevDraft?.title || '',
    goal: prevDraft?.goal || '',
    workspacePath: ws,
    confirmedWorkspacePath: prevDraft?.confirmedWorkspacePath ?? normWs,
    preferHostOnly: effectivePreferHost,
    autoBoundParticipantMap,
    attachments: prevDraft?.attachments
      ? clone(prevDraft.attachments)
      : { workspacePath: normWs, checked: [], manualText: '' },
    autoFlow: prevDraft ? prevDraft.autoFlow : true,
    invariantsText: prevDraft?.invariantsText || '',
    participants,
    steps: preset ? clone(preset.steps) : [],
  };
}


export function initCleanupForm(preview) {
  return {
    selectedRunIds: (preview?.runs || []).filter((r) => r.defaultSelected).map((r) => r.id),
    selectedOrphanPaths: (preview?.orphanArtifacts || []).map((o) => o.path),
    conversationAction: 'delete',
    cleanTestCaches: false,
    selectedCachePaths: (preview?.testCaches || []).map((c) => c.path),
  };
}


export function applyParticipantField(target, field, value) {
  target[field] = value;
  if (field === 'provider') {
    target.sessionId = null;
    target._customModelMode = false;
    target._customEffortMode = false;
    if (value === 'codex') {
      const firstCodex = state.pickers?.codexModels?.[0];
      target.model = firstCodex?.slug || 'gpt-6.2-astra';
      target.effort = firstCodex?.highestEffort || firstCodex?.defaultEffort || 'ultra';
      target.serviceTier = '';
    } else {
      target.model = state.pickers?.agyModels?.[0]?.id || 'gemini-4-neon-xhigh';
      target.effort = '';
      target.serviceTier = '';
    }
  } else if (field === 'mode' && value === 'new') {
    target.sessionId = null;
    target.creationOrigin = 'hub_spawned';
  } else if (field === 'sessionId') {
    target.sessionId = value || null;
    // Rebinding to a selected existing conversation MUST reset origin to `user_existing` (R1-1, R2-4)!
    target.creationOrigin = value ? 'user_existing' : 'hub_spawned';
  }
}

export function applyStepField(step, field, value, participantsMap, allSteps) {
  if (field === 'singleParticipant') {
    step.participants = value ? [value] : [];
  } else if (field === 'kind') {
    step.kind = value;
    if (value === 'parallel_review' || value === 'gate') {
      step.writePolicy = 'read-only';
    } else if (!step.writePolicy || step.writePolicy === 'read-only') {
      step.writePolicy = 'workspace-write';
    }
    if (value === 'triage') {
      const exec = (allSteps || []).find((x) => x.kind === 'execute' && x.id !== step.id);
      step.triageMode = exec ? 'delegate_to_execute' : 'direct_fix';
      step.delegateTargetStepId = exec ? exec.id : null;
    } else {
      step.triageMode = null;
      step.delegateTargetStepId = null;
    }
    if (value === 'gate') {
      step.participants = [];
    } else if (!step.participants?.length) {
      const firstId = Object.keys(participantsMap || {})[0];
      if (firstId) step.participants = [firstId];
    }
  } else if (field === 'triageMode') {
    step.triageMode = value;
    if (value !== 'delegate_to_execute') step.delegateTargetStepId = null;
  } else if (field === 'delegateTargetStepId') {
    step.delegateTargetStepId = value || null;
  } else if (field === 'maxLoops') {
    step.maxLoops = Math.max(1, Math.min(10, Number(value) || 5));
  } else if (field === 'loopTargetStepId') {
    step.loopTargetStepId = value || null;
  } else {
    step[field] = value;
  }
}


export function stripTransientDraftFlags(participantsMap) {
  const clean = {};
  for (const [k, v] of Object.entries(participantsMap || {})) {
    const cp = { ...v };
    delete cp._customModelMode;
    delete cp._customEffortMode;
    clean[k] = cp;
  }
  return clean;
}

