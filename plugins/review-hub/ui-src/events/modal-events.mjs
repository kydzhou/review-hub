import {
  isAbsoluteWorkspacePathClient,
  normalizeWorkspacePathClient,
  resolveEffectiveWorkspaceClient,
  resetDraftForWorkspaceChange,
  reconcileDraftWorkspaceBeforeSubmit,
  applyReviewerCompositionPreset,
  addReviewerToDraft,
  allocateNextParticipantId,
  bumpUserActionSeq,
  acceptHubState,
  makeNewStepClient,
} from '../ui-logic.mjs';
import {
  state,
  render,
  fmtBytes,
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

export function bindParticipantModelSelectors(prefix, getTarget) {
  document.querySelectorAll(`[data-p-model-sel^="${prefix}"]`).forEach((sel) => {
    sel.addEventListener('change', (e) => {
      const target = getTarget(sel.getAttribute('data-p-model-sel'));
      if (!target) return;
      if (e.target.value === '__custom__') target._customModelMode = true;
      else {
        target._customModelMode = false;
        target.model = e.target.value;
        if (target.provider === 'codex') {
          const picked = (state.pickers?.codexModels || []).find((m) => m.slug === target.model);
          if (picked && Array.isArray(picked.efforts) && picked.efforts.length > 0 && !picked.efforts.includes(target.effort)) {
            target.effort = picked.highestEffort || picked.defaultEffort || picked.efforts[picked.efforts.length - 1];
            target._customEffortMode = false;
          }
        }
      }
      render();
    });
  });
  document.querySelectorAll(`[data-p-effort-sel^="${prefix}"]`).forEach((sel) => {
    sel.addEventListener('change', (e) => {
      const target = getTarget(sel.getAttribute('data-p-effort-sel'));
      if (!target) return;
      if (e.target.value === '__custom__') target._customEffortMode = true;
      else {
        target._customEffortMode = false;
        target.effort = e.target.value;
      }
      render();
    });
  });
  document.querySelectorAll(`[data-p-tier-sel^="${prefix}"]`).forEach((sel) => {
    sel.addEventListener('change', (e) => {
      const target = getTarget(sel.getAttribute('data-p-tier-sel'));
      if (!target) return;
      target.serviceTier = e.target.value || '';
      render();
    });
  });
}

export function formatCleanupReportToast(rep = {}, prefix = '清理完成') {
  const parts = [];
  if (rep.deletedRuns) parts.push(`清掉 ${rep.deletedRuns} 个工单`);
  if (rep.deletedArtifactDirs) parts.push(`${rep.deletedArtifactDirs} 个过程目录`);
  if (rep.deletedCacheItems) parts.push(`${rep.deletedCacheItems} 项缓存`);
  if (rep.archivedConversations) parts.push(`归档 ${rep.archivedConversations} 个后台对话`);
  if (rep.deletedConversations) parts.push(`删除 ${rep.deletedConversations} 个后台对话`);
  if (rep.alreadyCleanedConversations) parts.push(`确认 ${rep.alreadyCleanedConversations} 个后台对话已清理`);
  if (rep.freedBytes) parts.push(`释放 ${fmtBytes(rep.freedBytes)}`);
  const warnTxt = rep.warnings?.length ? `（提示：${rep.warnings.join('；')}）` : '';
  return `${prefix}：${parts.length ? parts.join('、') : '无变更'}${warnTxt}`;
}

export function bindCleanupModalEvents(byId, run) {
  const closeCleanup = () => {
    state.showCleanupModal = false;
    render();
  };
  byId('closeCleanupBtn')?.addEventListener('click', closeCleanup);
  byId('closeCleanupBtn2')?.addEventListener('click', closeCleanup);
  byId('rescanCleanupBtn')?.addEventListener('click', async () => {
    try {
      const preview = await callTool('app_cleanup_preview', {
        workspacePath: run?.workspacePath || state.hub?.defaultWorkspace || '',
      });
      state.cleanupPreview = preview;
      state.cleanupForm = initCleanupForm(preview);
      render();
      showToast('已重新扫描可清理项');
    } catch (err) {
      showToast(err?.message || '扫描失败', true);
    }
  });

  document.querySelectorAll('[data-retry-cleanup-task]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const taskId = btn.getAttribute('data-retry-cleanup-task');
      const reqSeq = bumpUserActionSeq(state);
      state.busy = true;
      render();
      try {
        const res = await callTool('app_cleanup_retry_task', { taskId });
        if (res?.hub) acceptHubState(state, res.hub, { source: 'manual', requestSeq: reqSeq });
        const preview = await callTool('app_cleanup_preview', {});
        state.cleanupPreview = preview;
        state.cleanupForm = initCleanupForm(preview);
        if (res?.result?.readError) {
          showToast(res.result.warnings?.[0] || '读取清理任务文件失败，已保留待核查状态', true);
        } else {
          showToast('已重试未完成的清理任务');
        }
      } catch (err) {
        showToast(err?.message || '重试失败', true);
      } finally {
        state.busy = false;
        render();
      }
    });
  });

  document.querySelectorAll('[data-dismiss-cleanup-task]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const taskId = btn.getAttribute('data-dismiss-cleanup-task');
      const reqSeq = bumpUserActionSeq(state);
      state.busy = true;
      render();
      try {
        const res = await callTool('app_cleanup_dismiss_task', { taskId });
        if (res?.hub) acceptHubState(state, res.hub, { source: 'manual', requestSeq: reqSeq });
        const preview = await callTool('app_cleanup_preview', {});
        state.cleanupPreview = preview;
        state.cleanupForm = initCleanupForm(preview);
        if (res?.result?.busy || res?.result?.dismissed === false) {
          showToast(res.result.warnings?.[0] || '该清理任务当前无法放弃，请稍后重试', true);
        } else {
          showToast('已放弃该清理任务（原对话已保留）');
        }
      } catch (err) {
        showToast(err?.message || '放弃清理任务失败', true);
      } finally {
        state.busy = false;
        render();
      }
    });
  });

  const f = state.cleanupForm;
  const prev = state.cleanupPreview;
  if (f && prev) {
    byId('cleanupSelectDefaultBtn')?.addEventListener('click', () => {
      f.selectedRunIds = (prev.runs || []).filter((r) => r.defaultSelected).map((r) => r.id);
      render();
    });
    byId('cleanupSelectCompletedBtn')?.addEventListener('click', () => {
      f.selectedRunIds = (prev.runs || []).filter((r) => !r.blocked && r.status === 'completed').map((r) => r.id);
      render();
    });
    byId('cleanupSelectNoneBtn')?.addEventListener('click', () => {
      f.selectedRunIds = [];
      render();
    });
    document.querySelectorAll('[data-cleanup-run]').forEach((chk) => {
      chk.addEventListener('change', (e) => {
        const rid = chk.getAttribute('data-cleanup-run');
        const set = new Set(f.selectedRunIds || []);
        if (e.target.checked) set.add(rid);
        else set.delete(rid);
        f.selectedRunIds = Array.from(set);
        render();
      });
    });
    document.querySelectorAll('[data-confirm-legacy-stop]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const rid = btn.getAttribute('data-confirm-legacy-stop');
        const ver = Number(btn.getAttribute('data-confirm-legacy-ver') || 1);
        if (!rid) return;
        const prevSelected = new Set(f.selectedRunIds || []);
        const reqSeq = bumpUserActionSeq(state);
        state.busy = true;
        render();
        try {
          const sc = await callTool('app_update_run', {
            runId: rid,
            expectedVersion: ver,
            explicitLegacyStopConfirm: true,
          });
          if (sc) acceptHubState(state, sc, { source: 'manual', requestSeq: reqSeq });
          const nextPreview = await callTool('app_cleanup_preview', {
            workspacePath: run?.workspacePath || state.hub?.defaultWorkspace || '',
          });
          state.cleanupPreview = nextPreview;
          const nextForm = initCleanupForm(nextPreview);
          prevSelected.add(rid);
          const allowedIds = new Set((nextPreview?.runs || []).filter((r) => !r.blocked).map((r) => r.id));
          nextForm.selectedRunIds = Array.from(
            new Set([...(nextForm.selectedRunIds || []), ...Array.from(prevSelected)]),
          ).filter((id) => allowedIds.has(id));
          state.cleanupForm = nextForm;
          showToast('已确认该旧单安全停机并解除保护，可直接点「执行清理」');
        } catch (err) {
          showToast(err?.message || '解除保护失败', true);
        } finally {
          state.busy = false;
          render();
        }
      });
    });
    document.querySelectorAll('input[name="cleanupConvAction"]').forEach((rad) => {
      rad.addEventListener('change', (e) => {
        if (e.target.checked) {
          f.conversationAction = e.target.value;
          render();
        }
      });
    });
    document.querySelectorAll('[data-cleanup-orphan]').forEach((chk) => {
      chk.addEventListener('change', (e) => {
        const p = chk.getAttribute('data-cleanup-orphan');
        const set = new Set(f.selectedOrphanPaths || []);
        if (e.target.checked) set.add(p);
        else set.delete(p);
        f.selectedOrphanPaths = Array.from(set);
        render();
      });
    });
    byId('cleanupCachesChk')?.addEventListener('change', (e) => {
      f.cleanTestCaches = e.target.checked;
      render();
    });
    document.querySelectorAll('[data-cleanup-cache]').forEach((chk) => {
      chk.addEventListener('change', (e) => {
        const p = chk.getAttribute('data-cleanup-cache');
        const set = new Set(f.selectedCachePaths || []);
        if (e.target.checked) set.add(p);
        else set.delete(p);
        f.selectedCachePaths = Array.from(set);
        render();
      });
    });
    byId('executeCleanupBtn')?.addEventListener('click', async () => {
      const reqSeq = bumpUserActionSeq(state);
      state.busy = true;
      render();
      try {
        const runVersions = {};
        for (const r of prev.runs || []) {
          if (r?.id && typeof r.version === 'number') runVersions[r.id] = r.version;
        }
        const res = await callTool('app_cleanup_execute', {
          workspacePath: run?.workspacePath || state.hub?.defaultWorkspace || '',
          runIds: f.selectedRunIds || [],
          runVersions,
          orphanPaths: f.selectedOrphanPaths || [],
          conversationAction: f.conversationAction || 'delete',
          cleanTestCaches: Boolean(f.cleanTestCaches),
          selectedCachePaths: f.cleanTestCaches ? f.selectedCachePaths || [] : [],
        });
        state.showCleanupModal = false;
        state.cleanupPreview = null;
        state.cleanupForm = null;
        if (res?.hub) acceptHubState(state, res.hub, { source: 'manual', requestSeq: reqSeq });
        showToast(formatCleanupReportToast(res?.report || {}, '清理完成'));
      } catch (err) {
        showToast(err?.message || '清理失败', true);
      } finally {
        state.busy = false;
        render();
        scheduleNextPoll();
      }
    });
  }
}

export function bindCreateModalEvents(byId) {
  const d = state.draft;
  byId('cancelCreateBtn')?.addEventListener('click', () => { state.showCreateModal = false; render(); });
  byId('cancelCreateBtn2')?.addEventListener('click', () => { state.showCreateModal = false; render(); });

  document.querySelectorAll('[data-pick-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.draft = buildDraftFromPreset(btn.getAttribute('data-pick-preset'), d);
      state.draftExpandedStepIdx = null;
      render();
    });
  });

  byId('draftTitle')?.addEventListener('input', (e) => { d.title = e.target.value; });
  byId('draftGoal')?.addEventListener('input', (e) => { d.goal = e.target.value; });
  byId('draftWorkspace')?.addEventListener('input', (e) => { d.workspacePath = e.target.value; });
  byId('draftExtraDocs')?.addEventListener('input', (e) => {
    if (!d.attachments) d.attachments = { workspacePath: normalizeWorkspacePathClient(d.workspacePath), checked: [], manualText: '' };
    d.attachments.manualText = e.target.value;
  });
  byId('draftAutoFlow')?.addEventListener('change', (e) => { d.autoFlow = e.target.checked; });
  byId('draftInvariants')?.addEventListener('input', (e) => { d.invariantsText = e.target.value; });

  const handleWorkspaceSwitch = async () => {
    const effectiveWs = resolveEffectiveWorkspaceClient({
      inputWorkspacePath: d.workspacePath,
      currentHostWorkspace: state.hub?.currentHostWorkspace || '',
      defaultWorkspace: state.hub?.defaultWorkspace || '',
    });
    state.draftGeneration += 1;
    const gen = state.draftGeneration;
    const hydrated = await hydrateFullState({
      includePickers: true,
      workspacePath: effectiveWs,
      expectedDraftGeneration: gen,
    });
    if (state.draftGeneration !== gen) return;
    const pickersWs = normalizeWorkspacePathClient(state.pickers?.pickersWorkspacePath || '');
    const pickersMatch = !effectiveWs || !pickersWs || pickersWs.toLowerCase() === effectiveWs.toLowerCase();
    if (!hydrated || !pickersMatch) {
      showToast('切换工作区扫描候选失败，已保留原确认目录与文档，请重试', true);
      render();
      return;
    }
    resetDraftForWorkspaceChange(d, effectiveWs, {
      pickers: state.pickers,
      currentHostConvId: state.hub?.currentHostConvId || null,
      currentHostWorkspace: state.hub?.currentHostWorkspace || '',
      defaultProjectId: state.hub?.defaultProjectId || '',
      defaultWorkspace: state.hub?.defaultWorkspace || '',
    });
    render();
    showToast('已切换到目标工作区并重置文档与主责对话匹配');
  };

  byId('applyWsChangeBtn')?.addEventListener('click', handleWorkspaceSwitch);
  byId('rescanDocsBtn')?.addEventListener('click', handleWorkspaceSwitch);

  document.querySelectorAll('[data-doc-pick]').forEach((chk) => {
    chk.addEventListener('change', (e) => {
      const p = chk.getAttribute('data-doc-pick');
      if (!d.attachments) d.attachments = { workspacePath: normalizeWorkspacePathClient(d.workspacePath), checked: [], manualText: '' };
      const set = new Set(d.attachments.checked || []);
      if (e.target.checked) set.add(p);
      else set.delete(p);
      d.attachments.checked = Array.from(set);
      render();
    });
  });

  document.querySelectorAll('[data-reviewer-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.getAttribute('data-reviewer-mode');
      applyReviewerCompositionPreset(d, mode, { pickers: state.pickers });
      render();
    });
  });

  byId('draftAddReviewerBtn')?.addEventListener('click', () => {
    addReviewerToDraft(d, { provider: 'agy', pickers: state.pickers });
    render();
  });

  byId('draftAddParticipantBtn')?.addEventListener('click', () => {
    const { id: pid, index: idx } = allocateNextParticipantId(d.participants, 'slot_');
    d.participants[pid] = {
      id: pid,
      label: `自定义角色 ${idx}`,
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

  document.querySelectorAll('[data-p-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pid = btn.getAttribute('data-p-del');
      delete d.participants[pid];
      for (const s of d.steps) {
        s.participants = (s.participants || []).filter((x) => x !== pid);
      }
      render();
    });
  });

  document.querySelectorAll('[data-p-field^="dp."]').forEach((el) => {
    const handler = (e) => {
      const parts = el.getAttribute('data-p-field').split('.');
      const pid = parts[1];
      const field = parts[2];
      if (d.participants[pid]) {
        applyParticipantField(d.participants[pid], field, e.target.value);
        if (['mode', 'sessionId', 'provider'].includes(field) && d.autoBoundParticipantMap) {
          delete d.autoBoundParticipantMap[pid];
        }
        if (el.tagName === 'SELECT') render();
      }
    };
    el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', handler);
  });
  bindParticipantModelSelectors('dp.', (key) => d.participants[key.split('.')[1]]);

  document.querySelectorAll('[data-ds-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-ds-toggle'));
      state.draftExpandedStepIdx = state.draftExpandedStepIdx === idx ? null : idx;
      render();
    });
  });
  document.querySelectorAll('[data-ds-up]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-ds-up'));
      if (idx <= 0) return;
      [d.steps[idx - 1], d.steps[idx]] = [d.steps[idx], d.steps[idx - 1]];
      state.draftExpandedStepIdx = idx - 1;
      render();
    });
  });
  document.querySelectorAll('[data-ds-down]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-ds-down'));
      if (idx >= d.steps.length - 1) return;
      [d.steps[idx + 1], d.steps[idx]] = [d.steps[idx], d.steps[idx + 1]];
      state.draftExpandedStepIdx = idx + 1;
      render();
    });
  });
  document.querySelectorAll('[data-ds-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-ds-del'));
      d.steps.splice(idx, 1);
      state.draftExpandedStepIdx = null;
      render();
    });
  });
  document.querySelectorAll('[data-ds-add]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const kind = btn.getAttribute('data-ds-add');
      d.steps.push(makeNewStepClient(kind, d.participants, d.steps));
      state.draftExpandedStepIdx = d.steps.length - 1;
      render();
    });
  });

  document.querySelectorAll('[data-s-field^="ds."]').forEach((el) => {
    const handler = (e) => {
      const parts = el.getAttribute('data-s-field').split('.');
      const idx = Number(parts[1]);
      const field = parts[2];
      if (d.steps[idx]) {
        applyStepField(d.steps[idx], field, e.target.value, d.participants, d.steps);
        if (el.tagName === 'SELECT') render();
      }
    };
    el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', handler);
  });
  document.querySelectorAll('[data-s-chk^="ds."]').forEach((chk) => {
    chk.addEventListener('change', (e) => {
      const parts = chk.getAttribute('data-s-chk').split('.');
      const idx = Number(parts[1]);
      const field = parts[2];
      if (d.steps[idx]) d.steps[idx][field] = e.target.checked;
    });
  });
  document.querySelectorAll('[data-s-part-chk^="ds."]').forEach((chk) => {
    chk.addEventListener('change', (e) => {
      const [prefix, pid] = chk.getAttribute('data-s-part-chk').split(':');
      const idx = Number(prefix.split('.')[1]);
      const step = d.steps[idx];
      if (!step) return;
      const set = new Set(step.participants || []);
      if (e.target.checked) set.add(pid);
      else set.delete(pid);
      step.participants = Array.from(set);
      render();
    });
  });

  byId('submitCreateBtn')?.addEventListener('click', async () => {
    if (!d.title.trim()) return showToast('请填写任务标题', true);
    const reqSeq = bumpUserActionSeq(state);
    state.busy = true;
    render();
    try {
      // Reconcile workspace path & auto-bound primary participant even if user typed a new path without clicking "切换" (R2-30)!
      const reconciled = reconcileDraftWorkspaceBeforeSubmit(d, {
        pickers: state.pickers,
        currentHostConvId: state.hub?.currentHostConvId || null,
        currentHostWorkspace: state.hub?.currentHostWorkspace || '',
        defaultProjectId: state.hub?.defaultProjectId || '',
        defaultWorkspace: state.hub?.defaultWorkspace || '',
      });
      const sc = await callTool('app_create_run', {
        title: d.title.trim(),
        goal: d.goal.trim(),
        presetId: d.presetId,
        workspacePath: reconciled.workspacePath,
        extraDocPaths: reconciled.extraDocPaths,
        autoFlow: d.autoFlow,
        invariants: d.invariantsText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
        invariantsLocked: Boolean(d.invariantsText.trim()),
        participants: stripTransientDraftFlags(reconciled.participants),
        steps: d.steps,
      });
      state.showCreateModal = false;
      state.selectionSource = 'user';
      if (sc) acceptHubState(state, sc, { source: 'manual', requestSeq: reqSeq });
      const reboundNote = reconciled.reboundAutoParticipant ? '（已按新工作区自动重配主责对话）' : '';
      showToast(`任务草案已创建${reboundNote}，核对无误后点击「▶ 启动工作流」即可`);
    } catch (err) {
      showToast(err?.message || String(err), true);
    } finally {
      state.busy = false;
      render();
      scheduleNextPoll();
    }
  });
}

export function bindMoreModalEvents(byId, run) {
  byId('closeMoreModalBtn')?.addEventListener('click', () => {
    state.showMoreModal = false;
    state.editingInvariants = false;
    state.editingSettings = false;
    render();
  });
  document.querySelectorAll('[data-toggle-hist]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-toggle-hist'));
      state.expandedHistoryIdx = state.expandedHistoryIdx === idx ? null : idx;
      render();
    });
  });

  byId('toggleSettingsBtn')?.addEventListener('click', () => {
    state.editingSettings = !state.editingSettings;
    if (state.editingSettings) {
      state.settingsDraft = {
        contextWarnPct: run.contextWarnPct || 75,
        reviewerAutoRotatePct: Number(run.reviewerAutoRotatePct || 0),
        implementerAutoRotatePct: Number(run.implementerAutoRotatePct || 0),
      };
    }
    render();
  });
  byId('setWarnPct')?.addEventListener('input', (e) => {
    if (state.settingsDraft) state.settingsDraft.contextWarnPct = Number(e.target.value) || 75;
  });
  byId('setRevRotPct')?.addEventListener('input', (e) => {
    if (state.settingsDraft) state.settingsDraft.reviewerAutoRotatePct = Number(e.target.value) || 0;
  });
  byId('setImpRotPct')?.addEventListener('input', (e) => {
    if (state.settingsDraft) state.settingsDraft.implementerAutoRotatePct = Number(e.target.value) || 0;
  });
  byId('cancelSettingsBtn')?.addEventListener('click', () => {
    state.editingSettings = false;
    state.settingsDraft = null;
    render();
  });
  byId('saveSettingsBtn')?.addEventListener('click', async () => {
    if (!state.settingsDraft) return;
    const ok = await saveRunPatch(run.id, state.settingsDraft, '容量阈值设置已保存');
    if (ok) {
      state.editingSettings = false;
      state.settingsDraft = null;
      render();
    }
  });

  byId('toggleLockInvBtn')?.addEventListener('click', () =>
    saveRunPatch(run.id, { invariantsLocked: !run.invariantsLocked }, run.invariantsLocked ? '已解锁不变量' : '已锁定不变量'),
  );
  byId('editInvBtn')?.addEventListener('click', () => {
    state.editingInvariants = !state.editingInvariants;
    state.invariantsDraft = (run.invariants || []).join('\n');
    render();
  });
  byId('invTextarea')?.addEventListener('input', (e) => {
    state.invariantsDraft = e.target.value;
  });
  byId('saveInvBtn')?.addEventListener('click', async () => {
    const list = state.invariantsDraft.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const ok = await saveRunPatch(run.id, { invariants: list }, '架构不变量已保存');
    if (ok) {
      state.editingInvariants = false;
      render();
    }
  });

  byId('saveMoreWorkspaceBtn')?.addEventListener('click', async () => {
    const nextWs = String(byId('moreWorkspaceInput')?.value || '').trim();
    if (!isAbsoluteWorkspacePathClient(nextWs)) {
      return showToast('请填写完整的绝对路径（如 D:\\projects\\my-app 或 /path/to/project）', true);
    }
    await saveRunPatch(run.id, { workspacePath: nextWs }, '工作区目录已保存');
  });

  byId('savePreCheckCmdBtn')?.addEventListener('click', async () => {
    const cmd = String(byId('morePreCheckCmdInput')?.value || '').trim();
    const reqSeq = bumpUserActionSeq(state);
    state.busy = true;
    render();
    try {
      const updated = await callTool('app_update_settings', {
        workspacePath: run.workspacePath || state.hub?.defaultWorkspace || '',
        preReviewCheckCommand: cmd,
        selectedRunId: run.id,
      });
      if (updated) acceptHubState(state, updated, { source: 'user_action', requestSeq: reqSeq, expectedRunId: run.id });
      const lowerCmd = cmd.toLowerCase();
      const toastMsg =
        lowerCmd === 'off' || lowerCmd === 'none' || lowerCmd === 'false'
          ? '已关闭本项目送审前机检'
          : cmd
            ? '已保存本项目送审前机检命令'
            : '已恢复默认自动探测（有快检脚本将自动开启）';
      showToast(toastMsg);
    } catch (err) {
      showToast(`保存机检命令失败：${err?.message || err}`, true);
    } finally {
      state.busy = false;
      render();
    }
  });

  byId('runImpactBtn')?.addEventListener('click', async () => {
    const reqSeq = bumpUserActionSeq(state);
    state.busy = true;
    render();
    try {
      const sc = await callTool('app_analyze_impact', { runId: run.id });
      if (sc) acceptHubState(state, sc, { source: 'manual', requestSeq: reqSeq, expectedRunId: run.id });
      showToast('改动影响面已更新');
    } catch (err) {
      showToast(err?.message || String(err), true);
    } finally {
      state.busy = false;
      render();
    }
  });

  byId('confirmLegacyStopMoreBtn')?.addEventListener('click', () =>
    saveRunPatch(
      run.id,
      { explicitLegacyStopConfirm: true },
      '已确认旧单安全停机并解除保护，现在可以直接删除',
    ),
  );

  byId('restartFromBeginningBtn')?.addEventListener('click', () => {
    state.showMoreModal = false;
    void dispatchAction(run.id, 'start_or_resume', { startFromStepIndex: 0 });
  });

  byId('deleteRunBtn')?.addEventListener('click', async () => {
    const reqSeq = bumpUserActionSeq(state);
    state.busy = true;
    render();
    try {
      const sc = await callTool('app_delete_run', {
        runId: run.id,
        expectedVersion: Number(run.version || 1),
      });
      state.showMoreModal = false;
      state.selectionSource = 'auto';
      if (sc) acceptHubState(state, sc, { source: 'manual', requestSeq: reqSeq });
      showToast('已删除该工单及其受管过程目录');
    } catch (err) {
      showToast(err?.message || String(err), true);
    } finally {
      state.busy = false;
      render();
      scheduleNextPoll();
    }
  });
}
