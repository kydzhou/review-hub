import {
  resolveEffectiveWorkspaceClient,
  allocateNextParticipantId,
  bumpUserActionSeq,
  setDecisionDraft,
  bindPendingDecisionCommand,
  acceptHubState,
  makeNewStepClient,
  formatCodexQuotaView,
} from '../ui-logic.mjs';
import {
  state,
  render,
  clone,
  showToast,
  callTool,
  scheduleNextPoll,
  hydrateFullState,
  dispatchAction,
  saveRunPatch,
  buildDraftFromPreset,
  initCleanupForm,
  applyParticipantField,
  applyStepField,
  stripTransientDraftFlags,
} from '../ui-state.mjs';
import { bindLiveActivityToggles } from '../render-main.mjs';
import { bindParticipantModelSelectors, formatCleanupReportToast } from './modal-events.mjs';
import { openParticipantDirectChat, stopDirectChatPoll } from './direct-chat-events.mjs';

export function bindTopbarAndSwitcherEvents(byId, run) {
  byId('refreshAllBtn')?.addEventListener('click', () => {
    const activeModalWs =
      state.showCreateModal && state.draft?.workspacePath ? String(state.draft.workspacePath).trim() : '';
    void hydrateFullState({
      includePickers: true,
      forceRefreshContexts: true,
      forceRefreshQuota: true,
      ...(activeModalWs ? { workspacePath: activeModalWs } : {}),
    });
  });
  byId('codexQuotaBtn')?.addEventListener('click', async () => {
    if (state.quotaRefreshing) return;
    state.quotaRefreshing = true;
    render();
    try {
      await hydrateFullState({
        includePickers: false,
        forceRefreshQuota: true,
      });
      const qView = formatCodexQuotaView(state.hub?.system?.codexQuota, {
        codexAvailable: Boolean(state.hub?.system?.codexAvailable),
      });
      if (qView?.toastText) {
        showToast(qView.toastText, !qView.available);
      }
    } finally {
      state.quotaRefreshing = false;
      render();
    }
  });
  byId('toggleSoundNotifyBtn')?.addEventListener('click', async () => {
    const nextEnabled = !Boolean(state.hub?.system?.soundNotifyEnabled);
    state.busy = true;
    render();
    try {
      const updated = await callTool('app_update_settings', {
        soundNotifyEnabled: nextEnabled,
        previewSound: nextEnabled,
        selectedRunId: state.selectedRunId || null,
      });
      if (updated) acceptHubState(state, updated, { source: 'user_action' });
      showToast(
        nextEnabled
          ? '已开启智能提示音（已归档评审静音；建议关闭 AgY 自带声音避免重响）'
          : '已关闭总控台智能提示音',
      );
    } catch (err) {
      showToast(`切换提示音失败：${err?.message || err}`, true);
    } finally {
      state.busy = false;
      render();
    }
  });
  byId('toggleRunSwitcherBtn')?.addEventListener('click', () => {
    state.showRunSwitcher = !state.showRunSwitcher;
    render();
  });
  byId('closeRunSwitcherBtn')?.addEventListener('click', () => {
    state.showRunSwitcher = false;
    render();
  });
  byId('collapseSidebarBtn')?.addEventListener('click', () => {
    state.sidebarOverride = 'hidden';
    state.showRunSwitcher = false;
    render();
  });
  byId('pinSidebarBtn')?.addEventListener('click', () => {
    state.sidebarOverride = 'shown';
    state.showRunSwitcher = false;
    render();
  });
  byId('sidecarStatusBtn')?.addEventListener('click', () => {
    state.showSidecarHelp = !state.showSidecarHelp;
    render();
  });
  byId('closeSidecarHelpBtn')?.addEventListener('click', () => {
    state.showSidecarHelp = false;
    render();
  });

  byId('openCleanupBtn')?.addEventListener('click', async () => {
    bumpUserActionSeq(state);
    state.showRunSwitcher = false;
    state.showCreateModal = false;
    state.showMoreModal = false;
    stopDirectChatPoll();
    state.directChat = null;
    state.showCleanupModal = true;
    state.cleanupPreview = null;
    state.cleanupForm = null;
    render();
    try {
      const preview = await callTool('app_cleanup_preview', {
        workspacePath: run?.workspacePath || state.hub?.defaultWorkspace || '',
      });
      state.cleanupPreview = preview;
      state.cleanupForm = initCleanupForm(preview);
      render();
    } catch (err) {
      showToast(err?.message || '扫描清理项失败', true);
      state.showCleanupModal = false;
      render();
    }
  });

  const openCreateModalFlow = async ({ preferHost = false } = {}) => {
    state.showRunSwitcher = false;
    state.showCleanupModal = false;
    state.showMoreModal = false;
    stopDirectChatPoll();
    state.directChat = null;
    state.openingCreateModal = true;
    state.draftGeneration += 1;
    const gen = state.draftGeneration;
    try {
      // Omit `workspacePath` on initial modal open so server `buildHubState` resolves `currentHostWorkspace || defaultWorkspace`
      // and returns matching `pickers.recentDocs` atomically in ONE response (R1-1, R2-5)!
      await hydrateFullState({
        includePickers: true,
        workspacePath: '',
        expectedDraftGeneration: gen,
      });
      if (state.draftGeneration !== gen) return;
      const resolvedWs = resolveEffectiveWorkspaceClient({
        currentHostWorkspace: state.hub?.currentHostWorkspace || '',
        defaultWorkspace: state.hub?.defaultWorkspace || '',
        preferHost,
      });
      state.draft = buildDraftFromPreset('design_led_full', null, {
        initialWorkspacePath: resolvedWs,
        preferHost,
      });
      state.draftExpandedStepIdx = null;
      state.showCreateModal = true;
      render();
    } finally {
      state.openingCreateModal = false;
    }
  };

  byId('openCreateBtn')?.addEventListener('click', () => void openCreateModalFlow({ preferHost: false }));
  byId('emptyCreateForConvBtn')?.addEventListener('click', () => void openCreateModalFlow({ preferHost: true }));

  document.querySelectorAll('[data-select-run]').forEach((el) => {
    el.addEventListener('click', () => {
      const rid = el.getAttribute('data-select-run');
      state.showRunSwitcher = false;
      state.showCreateModal = false;
      state.showCleanupModal = false;
      state.showMoreModal = false;
      state.noBoundRunForCurrentConv = false;
      stopDirectChatPoll();
      state.directChat = null;
      state.expandedHistoryIdx = null;
      state.editingParticipantId = null;
      state.addingParticipant = false;
      state.editingStepIndex = null;
      state.editingInvariants = false;
      state.editingSettings = false;
      state.selectedRunId = rid;
      state.selectionSource = 'user';
      if (!state.selectedRunFull || state.selectedRunFull.id !== rid) {
        state.selectedRunFull = null;
        state.selectedRunVersion = null;
      }
      render();
      void hydrateFullState({ includePickers: false });
    });
  });
}

export function bindMainScreenEvents(byId, run) {
  // === Main Minimalist Screen Bindings ===
  byId('openMoreModalBtn')?.addEventListener('click', () => {
    state.showRunSwitcher = false;
    state.showMoreModal = true;
    state.expandedHistoryIdx = null;
    render();
  });
  byId('openMoreFromSummaryBtn')?.addEventListener('click', () => {
    state.showMoreModal = true;
    state.expandedHistoryIdx = 0;
    render();
  });
  byId('closeSummaryPopBtn')?.addEventListener('click', () => {
    delete state.expandedSummaryPidByRunId[run.id];
    render();
  });

  document.querySelectorAll('[data-open-summary-pid]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pid = btn.getAttribute('data-open-summary-pid');
      if (state.expandedSummaryPidByRunId[run.id] === pid) {
        delete state.expandedSummaryPidByRunId[run.id];
      } else {
        state.expandedSummaryPidByRunId[run.id] = pid;
      }
      render();
    });
  });

  bindLiveActivityToggles();

  byId('toggleAutoFlowBtn')?.addEventListener('click', () =>
    saveRunPatch(run.id, { autoFlow: !run.autoFlow }, run.autoFlow ? '已切换为单步暂停' : '已切换为智能流转'),
  );

  byId('toggleRotateNextBtn')?.addEventListener('click', () =>
    saveRunPatch(
      run.id,
      { rotateReviewersNextTurn: !run.rotateReviewersNextTurn },
      run.rotateReviewersNextTurn ? '已恢复：下次评审沿用原对话' : '已设定：下次评审自动换用全新干净对话（仅生效一次）',
    ),
  );

  byId('togglePauseOnCtxBtn')?.addEventListener('click', () => {
    const currentlyOn = run.pauseOnContextHigh !== false;
    saveRunPatch(
      run.id,
      { pauseOnContextHigh: !currentlyOn },
      currentlyOn ? '已关闭：AgY 主责对话超阈值也不再暂停，改为自动压缩' : '已开启：仅 AgY 主责对话超阈值时暂停提醒手动 /compact',
    );
  });

  byId('upgradeLegacyPermBtn')?.addEventListener('click', () =>
    saveRunPatch(run.id, { explicitLegacyPermissionUpgrade: true }, '已升级为新版口径（设计/实施角色已改为可写）'),
  );
  byId('confirmLegacyStopHeroBtn')?.addEventListener('click', () =>
    saveRunPatch(
      run.id,
      { explicitLegacyStopConfirm: true },
      '已确认旧单安全停机并解除保护，现在可在清理或「更多」中删除',
    ),
  );

  byId('quickWsInput')?.addEventListener('input', (e) => {
    state.workspaceFixDraft = e.target.value;
  });
  byId('saveQuickWsBtn')?.addEventListener('click', async () => {
    const ws = String(state.workspaceFixDraft || '').trim();
    if (!ws) return showToast('请先输入工作区目录路径', true);
    const ok = await saveRunPatch(run.id, { workspacePath: ws }, '工作区目录已保存');
    if (ok) state.workspaceFixDraft = '';
  });

  byId('refreshStaleBtn')?.addEventListener('click', () =>
    void hydrateFullState({ includePickers: false, forceRefreshContexts: true }),
  );
  byId('resumeStaleBtn')?.addEventListener('click', () =>
    dispatchAction(run.id, 'start_or_resume', {}),
  );

  byId('stopRunBtn')?.addEventListener('click', () =>
    dispatchAction(run.id, 'stop_run', { expectedExecutionId: run.activeExecutionId || '' }),
  );

  byId('startOrResumeBtn')?.addEventListener('click', () =>
    dispatchAction(run.id, 'start_or_resume', {}),
  );

  byId('archiveCompletedRunBtn')?.addEventListener('click', async () => {
    const reqSeq = bumpUserActionSeq(state);
    state.busy = true;
    render();
    try {
      const res = await callTool('app_cleanup_execute', {
        workspacePath: run.workspacePath || state.hub?.defaultWorkspace || '',
        runIds: [run.id],
        runTargets: [{ runId: run.id, expectedVersion: Number(run.version || 1) }],
        orphanPaths: [],
        conversationAction: 'delete',
        cleanTestCaches: false,
        selectedCachePaths: [],
      });
      state.selectionSource = 'auto';
      if (res?.hub) acceptHubState(state, res.hub, { source: 'manual', requestSeq: reqSeq });
      showToast(formatCleanupReportToast(res?.report || {}, '已清理收尾'));
    } catch (err) {
      showToast(err?.message || '清理收尾失败', true);
    } finally {
      state.busy = false;
      render();
      scheduleNextPoll();
    }
  });

  byId('decisionInput')?.addEventListener('input', (e) => {
    setDecisionDraft(state, run.id, e.target.value);
  });

  byId('passGateBtn')?.addEventListener('click', async () => {
    const curStep = run.steps?.[run.currentStepIndex || 0];
    const cmdId = `gate-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    bindPendingDecisionCommand(state, run.id, cmdId);
    const note = state.decisionDraftByRunId[run.id] || '';
    await dispatchAction(
      run.id,
      'pass_gate',
      { gateStepId: curStep?.id || '', userDecisionNote: note },
      { cmdId },
    );
  });

  byId('rejectGateBackBtn')?.addEventListener('click', async () => {
    const btn = byId('rejectGateBackBtn');
    const backStepId = btn?.getAttribute('data-gate-back-step-id') || '';
    if (!backStepId) return;
    const cmdId = `gate-back-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    bindPendingDecisionCommand(state, run.id, cmdId);
    const note = state.decisionDraftByRunId[run.id] || '';
    await dispatchAction(
      run.id,
      'start_or_resume',
      { targetStepId: backStepId, userDecisionNote: note },
      { cmdId },
    );
  });

  byId('openMoreFromGateBtn')?.addEventListener('click', () => {
    state.showRunSwitcher = false;
    state.showMoreModal = true;
    state.expandedHistoryIdx = 0;
    render();
  });

  document.querySelectorAll('[data-spec-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const spec = run.pauseActionSpec;
      if (!spec) return;
      const key = btn.getAttribute('data-spec-action');
      const act =
        key === 'primary'
          ? spec.primaryAction
          : key.startsWith('sec:')
            ? spec.secondaryActions?.[Number(key.slice(4))]
            : null;
      if (!act) return;
      const cmdId = `act-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      bindPendingDecisionCommand(state, run.id, cmdId);
      const payload = {
        ...(act.payloadFlags || {}),
        ...(typeof act.targetStepIndex === 'number' ? { startFromStepIndex: act.targetStepIndex } : {}),
        ...(act.targetStepId ? { targetStepId: act.targetStepId } : {}),
      };
      if (spec.needsNoteInput) {
        payload.userDecisionNote = state.decisionDraftByRunId[run.id] || '';
      }
      await dispatchAction(run.id, act.action || 'start_or_resume', payload, { cmdId });
    });
  });

  byId('legacyOverrideResumeBtn')?.addEventListener('click', () => {
    const idx = run.currentStepIndex || 0;
    dispatchAction(run.id, 'start_or_resume', {
      userConfirmedRecoveryOverride: true,
      startFromStepIndex: idx,
      ...(run.steps?.[idx]?.id ? { targetStepId: run.steps[idx].id } : {}),
    });
  });
  byId('retryPendingCopiesBtn')?.addEventListener('click', () =>
    dispatchAction(run.id, 'retry_pending_public_copies', {}, { toastOk: '已重试补写公开评审副本' }),
  );
  byId('fallbackResumeCurBtn')?.addEventListener('click', () => {
    const idx = run.currentStepIndex || 0;
    dispatchAction(run.id, 'start_or_resume', {
      userConfirmedRecoveryOverride: true,
      startFromStepIndex: idx,
      ...(run.steps?.[idx]?.id ? { targetStepId: run.steps[idx].id } : {}),
    });
  });
  byId('fallbackSkipNextBtn')?.addEventListener('click', () => {
    const nextIdx = Math.min((run.currentStepIndex || 0) + 1, Math.max(0, (run.steps?.length || 1) - 1));
    dispatchAction(run.id, 'start_or_resume', {
      userConfirmedRecoveryOverride: true,
      startFromStepIndex: nextIdx,
      ...(run.steps?.[nextIdx]?.id ? { targetStepId: run.steps[nextIdx].id } : {}),
    });
  });

  byId('copyCompactCmdBtn')?.addEventListener('click', async () => {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText('/compact');
      else throw new Error('fallback');
    } catch {
      const ta = document.createElement('textarea');
      ta.value = '/compact';
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch {}
      ta.remove();
    }
    showToast('已复制 /compact，切回原对话粘贴发送即可，压缩完回来点继续');
  });

  byId('continueSkipCtxBtn')?.addEventListener('click', () =>
    dispatchAction(run.id, 'start_or_resume', { forceSkipContextCheck: true }),
  );
  byId('refreshCtxCheckBtn')?.addEventListener('click', () =>
    void hydrateFullState({ includePickers: false, forceRefreshContexts: true }),
  );
  byId('refreshContextsOnlyBtn')?.addEventListener('click', () =>
    void hydrateFullState({ includePickers: false, forceRefreshContexts: true }),
  );

  // Flow editor toggle & inline editing
  byId('toggleFlowEditorBtn')?.addEventListener('click', () => {
    state.flowEditorOpenByRunId[run.id] = !state.flowEditorOpenByRunId[run.id];
    render();
  });

  byId('quickInsertDTriageBtn')?.addEventListener('click', async () => {
    const nextSteps = clone(run.steps || []);
    const insertAt = Math.min(run.currentStepIndex || 0, nextSteps.length);
    const downstreamExec = nextSteps.slice(insertAt).find((s) => s.kind === 'execute');
    const step = makeNewStepClient('triage', run.participants, nextSteps);
    step.name = downstreamExec ? '临时插入：独立评估与定调' : '临时插入：独立核实与修改';
    step.writePolicy = 'workspace-write';
    step.triageMode = downstreamExec ? 'delegate_to_execute' : 'direct_fix';
    step.delegateTargetStepId = downstreamExec ? downstreamExec.id : null;
    nextSteps.splice(insertAt, 0, step);
    await saveRunPatch(run.id, { steps: nextSteps, currentStepIndex: insertAt }, '已插入独立裁决阶段');
  });

  byId('quickInsertGateBtn')?.addEventListener('click', async () => {
    const nextSteps = clone(run.steps || []);
    const insertAt = Math.min((run.currentStepIndex || 0) + 1, nextSteps.length);
    nextSteps.splice(insertAt, 0, makeNewStepClient('gate', run.participants, nextSteps));
    await saveRunPatch(run.id, { steps: nextSteps }, '已插入人工确认闸门');
  });

  byId('appendStepBtn')?.addEventListener('click', async () => {
    const nextSteps = clone(run.steps || []);
    nextSteps.push(makeNewStepClient('execute', run.participants, nextSteps));
    const ok = await saveRunPatch(run.id, { steps: nextSteps }, '已追加新阶段，可展开编辑');
    if (ok) {
      state.editingStepIndex = nextSteps.length - 1;
      state.stepDraft = clone(nextSteps[nextSteps.length - 1]);
      render();
    }
  });

  document.querySelectorAll('[data-run-from-step]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-run-from-step'));
      const targetStep = run.steps?.[idx];
      const clearEsc = Boolean(
        targetStep &&
          targetStep.kind === 'execute' &&
          run.pendingDesignerEscalation?.stepId === targetStep.id,
      );
      dispatchAction(run.id, 'start_or_resume', {
        userConfirmedRecoveryOverride: true,
        ...(clearEsc ? { clearDesignerEscalation: true } : {}),
        startFromStepIndex: idx,
        ...(targetStep?.id ? { targetStepId: targetStep.id } : {}),
      });
    });
  });

  document.querySelectorAll('[data-edit-step]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-edit-step'));
      if (state.editingStepIndex === idx) {
        state.editingStepIndex = null;
        state.stepDraft = null;
      } else {
        state.editingStepIndex = idx;
        state.stepDraft = clone(run.steps[idx]);
      }
      render();
    });
  });

  document.querySelectorAll('[data-step-up]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-step-up'));
      if (idx <= 0) return;
      const nextSteps = clone(run.steps);
      [nextSteps[idx - 1], nextSteps[idx]] = [nextSteps[idx], nextSteps[idx - 1]];
      saveRunPatch(run.id, { steps: nextSteps }, '已上移阶段');
    });
  });

  document.querySelectorAll('[data-step-down]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-step-down'));
      if (idx >= run.steps.length - 1) return;
      const nextSteps = clone(run.steps);
      [nextSteps[idx + 1], nextSteps[idx]] = [nextSteps[idx], nextSteps[idx + 1]];
      saveRunPatch(run.id, { steps: nextSteps }, '已下移阶段');
    });
  });

  document.querySelectorAll('[data-step-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-step-del'));
      const nextSteps = clone(run.steps);
      nextSteps.splice(idx, 1);
      saveRunPatch(run.id, { steps: nextSteps }, '已删除阶段');
    });
  });

  if (state.editingStepIndex !== null && state.stepDraft) {
    document.querySelectorAll('[data-s-field^="editS."]').forEach((el) => {
      const handler = (e) => {
        const field = el.getAttribute('data-s-field').slice('editS.'.length);
        applyStepField(state.stepDraft, field, e.target.value, run.participants, run.steps);
        if (el.tagName === 'SELECT') render();
      };
      el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', handler);
    });
    document.querySelectorAll('[data-s-chk^="editS."]').forEach((chk) => {
      chk.addEventListener('change', (e) => {
        const field = chk.getAttribute('data-s-chk').slice('editS.'.length);
        state.stepDraft[field] = e.target.checked;
      });
    });
    document.querySelectorAll('[data-s-part-chk^="editS:"]').forEach((chk) => {
      chk.addEventListener('change', (e) => {
        const pid = chk.getAttribute('data-s-part-chk').slice('editS:'.length);
        const set = new Set(state.stepDraft.participants || []);
        if (e.target.checked) set.add(pid);
        else set.delete(pid);
        state.stepDraft.participants = Array.from(set);
        render();
      });
    });
    byId('cancelEditStepBtn')?.addEventListener('click', () => {
      state.editingStepIndex = null;
      state.stepDraft = null;
      render();
    });
    byId('saveEditStepBtn')?.addEventListener('click', async () => {
      const nextSteps = clone(run.steps);
      nextSteps[state.editingStepIndex] = state.stepDraft;
      const ok = await saveRunPatch(run.id, { steps: nextSteps }, '阶段配置已保存');
      if (ok) {
        state.editingStepIndex = null;
        state.stepDraft = null;
        render();
      }
    });
  }

  // === Participant Card Inline Editor ===
  byId('addPartBtn')?.addEventListener('click', async () => {
    if (!state.pickers) await hydrateFullState({ includePickers: true, workspacePath: run.workspacePath });
    const { id: pid, index: num } = allocateNextParticipantId(run.participants, 'slot_');
    state.editingParticipantId = null;
    state.addingParticipant = true;
    state.participantDraft = {
      id: pid,
      label: `新角色 ${num}`,
      provider: 'codex',
      mode: 'new',
      sessionId: null,
      model: state.pickers?.codexModels?.[0]?.slug || 'gpt-6.2-astra',
      effort: state.pickers?.codexModels?.[0]?.highestEffort || 'ultra',
      serviceTier: '',
      defaultWritePolicy: 'read-only',
    };
    render();
  });

  document.querySelectorAll('[data-chat-part]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pid = btn.getAttribute('data-chat-part');
      if (pid) void openParticipantDirectChat(run, pid);
    });
  });

  document.querySelectorAll('[data-edit-part]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!state.pickers) await hydrateFullState({ includePickers: true, workspacePath: run.workspacePath });
      const pid = btn.getAttribute('data-edit-part');
      const existing = run.participants?.[pid];
      if (!existing) return;
      state.addingParticipant = false;
      state.editingParticipantId = pid;
      state.participantDraft = clone(existing);
      render();
    });
  });

  if ((state.editingParticipantId || state.addingParticipant) && state.participantDraft) {
    document.querySelectorAll('[data-p-field^="editP."]').forEach((el) => {
      const handler = (e) => {
        const field = el.getAttribute('data-p-field').slice('editP.'.length);
        applyParticipantField(state.participantDraft, field, e.target.value);
        if (el.tagName === 'SELECT') render();
      };
      el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', handler);
    });
    bindParticipantModelSelectors('editP', () => state.participantDraft);
    byId('cancelEditPartBtn')?.addEventListener('click', () => {
      state.editingParticipantId = null;
      state.addingParticipant = false;
      state.participantDraft = null;
      render();
    });
    byId('saveEditPartBtn')?.addEventListener('click', async () => {
      const p = state.participantDraft;
      const pid = String(p.id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
      if (!pid) return showToast('请填写槽位 ID', true);
      if (state.addingParticipant && Object.prototype.hasOwnProperty.call(run.participants || {}, pid)) {
        return showToast(`槽位 ID「${pid}」已被现有角色占用，请更换 ID 以免覆盖`, true);
      }
      const nextParts = clone(run.participants || {});
      nextParts[pid] = { ...p, id: pid };
      const ok = await saveRunPatch(run.id, { participants: stripTransientDraftFlags(nextParts) }, '角色配置已保存');
      if (ok) {
        state.editingParticipantId = null;
        state.addingParticipant = false;
        state.participantDraft = null;
        render();
      }
    });
    byId('deleteEditPartBtn')?.addEventListener('click', async () => {
      const pid = state.editingParticipantId;
      const nextParts = clone(run.participants || {});
      delete nextParts[pid];
      const nextSteps = clone(run.steps || []).map((s) => ({
        ...s,
        participants: (s.participants || []).filter((x) => x !== pid),
      }));
      const ok = await saveRunPatch(run.id, { participants: nextParts, steps: nextSteps }, '已删除角色');
      if (ok) {
        state.editingParticipantId = null;
        state.participantDraft = null;
        render();
      }
    });
  }
}
