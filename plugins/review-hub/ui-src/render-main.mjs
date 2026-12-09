import {
  KIND_LABELS,
  TRIAGE_MODE_LABELS,
  STEP_STATUS_META,
  isLegacyStopUnverifiedRun,
  getStatusMeta,
  getActiveStepParticipantIds,
  getParticipantLatestConclusion,
  getLatestGatePreview,
  getParticipantCardStatus,
  getParticipantActivityView,
  formatParticipantModelLine,
  buildCompactProgressPhases,
} from './ui-logic.mjs';
import {
  state,
  render,
  esc,
  fmtTokens,
  fmtTime,
  getSelectedRun,
  getSlotContext,
} from './ui-state.mjs';
import { renderParticipantEditorForm, renderStepEditorFields } from './render-editors.mjs';

export function statusPillHtml(status, { staleRunning = false } = {}) {
  const m = getStatusMeta(status, { staleRunning });
  return `<span class="pill ${m.cls}">${esc(m.label)}</span>`;
}

export function renderContextMeterInner(ctx, endpoint) {
  if (!endpoint) return '';
  if (!endpoint.sessionId) {
    return `<span class="brand-sub">首次运行时自动新建干净对话</span>`;
  }
  if (!ctx || !ctx.available) {
    return `<span class="brand-sub">发送首轮后显示容量</span>`;
  }
  const pct = Number(ctx.pct || 0);
  const w = Math.min(100, Math.max(0, pct));
  const colorVar = ctx.health === 'critical' ? 'crit' : ctx.health === 'warning' ? 'warn' : 'ok';
  return `
    <div class="ctx-row">
      <span class="mono" style="color:var(--rh-text-3)">${fmtTokens(ctx.used)} / ${fmtTokens(ctx.limit)}</span>
      <span class="mono" style="font-weight:700;color:var(--rh-${colorVar})">${pct.toFixed(1)}%</span>
    </div>
    <div class="ctx-track">
      <div class="ctx-fill ${esc(ctx.health || 'healthy')}" style="width:${w}%"></div>
      <div class="ctx-tick warn" title="75% 预警"></div>
      <div class="ctx-tick crit" title="90% 高危"></div>
    </div>
  `;
}

/**
 * Fig-1-style right-column live activity / conclusion view rendered directly inside each vertical participant row card.
 */
export function renderParticipantActivityRightHtml(run, pid, { nowMs = Date.now() } = {}) {
  const act = getParticipantActivityView(run, pid, {
    liveActivity: state.liveActivity,
    staleRunning: state.staleRunning,
    nowMs,
  });
  const toggleKey = `${run.id}:${pid}`;
  const isCollapsed = Boolean(state.collapsedActivityKeys?.[toggleKey]);

  if (act.mode === 'live') {
    const hasSteps = act.steps.length > 0;
    return `
      <div class="act-pane live">
        <div class="act-head ${hasSteps ? 'clickable' : ''}" ${hasSteps ? `data-toggle-activity-key="${esc(toggleKey)}"` : ''}>
          <div class="act-head-main">
            <span class="dot pulse"></span>
            <span class="act-title">${esc(act.headline)}</span>
          </div>
          <div class="act-head-meta">
            ${act.elapsedLabel ? `<span class="mono brand-sub">${esc(act.elapsedLabel)}</span>` : ''}
            ${hasSteps ? `<span class="act-chevron">${isCollapsed ? '▸' : '▾'}</span>` : ''}
          </div>
        </div>
        ${
          hasSteps && !isCollapsed
            ? `<div class="act-steps">
                 ${act.steps
                   .map(
                     (st) => `
                   <div class="act-step-row ${st.done ? 'done' : 'current'}">
                     <span class="act-step-icon">${st.done ? '✓' : '●'}</span>
                     <span class="act-step-label">${esc(st.label)}</span>
                   </div>
                 `,
                   )
                   .join('')}
               </div>`
            : ''
        }
      </div>
    `;
  }

  if (act.mode === 'submitted') {
    return `
      <div class="act-pane submitted">
        <div class="act-head">
          <div class="act-head-main">
            <span class="dot ok"></span>
            <span class="act-title" style="color:var(--rh-ok);">${esc(act.headline)}</span>
          </div>
          ${act.elapsedLabel ? `<span class="mono brand-sub">${esc(act.elapsedLabel)}</span>` : ''}
        </div>
        ${
          act.phase === 'skipped_prior_pass'
            ? `<div class="brand-sub" style="padding-left:14px;">已跳过重复派发以节省额度，等待其余评审复审完成</div>`
            : act.toolCallCount > 0
              ? `<div class="brand-sub" style="padding-left:14px;">已完成 ${act.toolCallCount} 步核查（严守双盲，等另一位评审交卷后统一公布）</div>`
              : `<div class="brand-sub" style="padding-left:14px;">严守双盲，等另一位评审交卷后统一公布结果</div>`
        }
      </div>
    `;
  }

  if (act.mode === 'failed') {
    return `
      <div class="act-pane failed">
        <div class="act-head">
          <div class="act-head-main">
            <span class="dot crit"></span>
            <span class="act-title" style="color:var(--rh-crit);">${esc(act.headline)}</span>
          </div>
          ${act.elapsedLabel ? `<span class="mono brand-sub">${esc(act.elapsedLabel)}</span>` : ''}
        </div>
        ${
          act.steps.length > 0
            ? `<div class="act-steps">
                 ${act.steps
                   .slice(-3)
                   .map(
                     (st) => `
                   <div class="act-step-row done">
                     <span class="act-step-icon">·</span>
                     <span class="act-step-label">${esc(st.label)}</span>
                   </div>
                 `,
                   )
                   .join('')}
               </div>`
            : ''
        }
      </div>
    `;
  }

  if (act.mode === 'summary') {
    return `
      <div class="act-pane summary">
        <div class="act-head">
          <span class="brand-sub">${esc(act.roundTitle)}${act.at ? ` · ${fmtTime(act.at)}` : ''}</span>
          <button class="btn btn-sm" type="button" data-open-more-hist="1" style="height:20px;padding:0 6px;font-size:11px;">完整记录</button>
        </div>
        <div class="act-summary-text">${esc(act.summary)}</div>
      </div>
    `;
  }

  return `
    <div class="act-pane idle">
      <span class="brand-sub">${esc(act.headline)}</span>
    </div>
  `;
}

export function bindLiveActivityToggles() {
  document.querySelectorAll('[data-toggle-activity-key]').forEach((el) => {
    el.addEventListener('click', () => {
      const k = el.getAttribute('data-toggle-activity-key');
      if (!k) return;
      if (!state.collapsedActivityKeys) state.collapsedActivityKeys = {};
      state.collapsedActivityKeys[k] = !state.collapsedActivityKeys[k];
      patchLiveActivityDom();
    });
  });
  document.querySelectorAll('[data-open-more-hist]').forEach((el) => {
    el.addEventListener('click', () => {
      state.showMoreModal = true;
      state.expandedHistoryIdx = 0;
      render();
    });
  });
}

/**
 * Renders the compact 1-line per-slot status chip bar inside the running Hero card (R2-35),
 * sharing the exact same safe `getParticipantCardStatus` source as the vertical cards below (zero log spam!).
 */
export function renderHeroSlotStatusInnerHtml(run, { nowMs = Date.now() } = {}) {
  const curIdx = Math.min(run.currentStepIndex || 0, Math.max(0, (run.steps?.length || 1) - 1));
  const curStep = run.steps?.[curIdx];
  const pids = getActiveStepParticipantIds(run, curStep);
  if (pids.length === 0) return '';
  return pids
    .map((pid) => {
      const ep = run.participants?.[pid];
      const st = getParticipantCardStatus(run, pid, {
        liveActivity: state.liveActivity,
        staleRunning: state.staleRunning,
        nowMs,
      });
      return `<span class="pill ${st.cls}" title="${esc(ep?.label || pid)}">${st.dotCls ? `<span class="dot ${st.dotCls}"></span>` : ''}${esc(ep?.label || pid)}：${esc(st.label)}</span>`;
    })
    .join('');
}

export function patchLiveActivityDom() {
  const run = getSelectedRun();
  if (!run) return;

  // Update compact Hero slot-status bar + vertical participant cards from the same live snapshot (R2-35)
  const nowMs = Date.now();
  const heroBar = document.getElementById('heroSlotStatusBar');
  if (heroBar) {
    heroBar.innerHTML = renderHeroSlotStatusInnerHtml(run, { nowMs });
  }

  document.querySelectorAll('[data-live-badge-pid]').forEach((el) => {
    const pid = el.getAttribute('data-live-badge-pid');
    const st = getParticipantCardStatus(run, pid, {
      liveActivity: state.liveActivity,
      staleRunning: state.staleRunning,
      nowMs,
    });
    el.className = `pill ${st.cls}`;
    el.innerHTML = `${st.dotCls ? `<span class="dot ${st.dotCls}"></span>` : ''}${esc(st.label)}`;

    const card = el.closest('.slot-card');
    if (card) {
      const inCurrentRound = Boolean(st.inCurrentRound);
      card.classList.toggle('submitted-slot', Boolean(st.isSubmitted));
      card.classList.toggle('active-slot', !st.isSubmitted && inCurrentRound);
      // Single-entry Option A visibility (R1-4, R2-14): hide stale previous-round verdict pill & expanded summary while in current round (incl. retrying!)
      const concEl = card.querySelector(`[data-conclusion-slot-pid="${CSS.escape(pid)}"]`);
      if (concEl) concEl.style.display = inCurrentRound ? 'none' : '';
    }
    const popEl = document.querySelector(`#slotSummaryPop[data-summary-pop-pid="${CSS.escape(pid)}"]`);
    if (popEl) popEl.style.display = st.inCurrentRound ? 'none' : '';
  });

  document.querySelectorAll('[data-live-activity-pid]').forEach((el) => {
    const pid = el.getAttribute('data-live-activity-pid');
    el.innerHTML = renderParticipantActivityRightHtml(run, pid, { nowMs });
  });
  bindLiveActivityToggles();
}

export function patchParticipantContextsDom() {
  const run = getSelectedRun();
  if (!run) return;
  document.querySelectorAll('[data-ctx-slot]').forEach((el) => {
    const pid = el.getAttribute('data-ctx-slot');
    const ep = run.participants?.[pid];
    const ctx = getSlotContext(run, pid);
    el.innerHTML = renderContextMeterInner(ctx, ep);
  });
}


// =============================================================================
// Block 1: Focus Hero Card (Clean status, 2 quick switches, ⚙ 更多, 1 clear CTA)
// =============================================================================
export function renderFocusHero(run) {
  const curIdx = Math.min(run.currentStepIndex || 0, Math.max(0, (run.steps?.length || 1) - 1));
  const curStep = run.steps?.[curIdx] || null;
  const nextStep = run.steps?.[curIdx + 1] || null;
  const isRunning = run.status === 'running' && !state.staleRunning;
  const draftText = state.decisionDraftByRunId[run.id] ?? '';
  const heroTone = state.staleRunning
    ? 'critical'
    : run.status === 'running'
      ? 'running'
      : run.status === 'completed'
        ? 'healthy'
        : run.status === 'paused_context_high' || run.status === 'error'
          ? 'critical'
          : String(run.status || '').startsWith('paused')
            ? 'warning'
            : '';

  let bodyHtml = '';

  if (state.staleRunning) {
    bodyHtml = `
      <div class="banner critical">
        <strong>⚠️ 检测到后台服务已中断</strong>
        <div style="font-size:12px;">上次记录仍在运行，但后台进程已停止。请先刷新核查，再决定继续。</div>
        <div class="bar-group">
          <button class="btn btn-primary" id="refreshStaleBtn" ${state.busy ? 'disabled' : ''}>↻ 刷新核查</button>
          <button class="btn" id="resumeStaleBtn" ${state.busy ? 'disabled' : ''}>▶ 重新唤醒继续</button>
        </div>
      </div>
    `;
  } else if (isRunning) {
    const heroSlotsHtml = renderHeroSlotStatusInnerHtml(run);
    const activeEsc =
      curStep?.kind === 'execute' && run.pendingDesignerEscalation?.stepId === curStep.id
        ? run.pendingDesignerEscalation
        : null;
    const activeEscDesignerLabel = activeEsc
      ? run.participants?.[activeEsc.designerPid || 'designer']?.label || '设计统筹'
      : '';
    const runningHeadline = activeEsc
      ? `正在由设计统筹「${activeEscDesignerLabel}」核实第 ${curIdx + 1}/${run.steps?.length || 0} 步「${curStep?.name || ''}」上报的阻断`
      : `正在执行第 ${curIdx + 1}/${run.steps?.length || 0} 步：${curStep?.name || '处理中'}`;
    bodyHtml = `
      <div style="display:flex;flex-direction:column;gap:8px;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
          <div style="display:flex;align-items:center;gap:8px;min-width:0;">
            <span class="dot pulse"></span>
            <span style="font-size:13px;font-weight:650;">
              ${esc(runningHeadline)}
            </span>
          </div>
          <button class="btn btn-crit" id="stopRunBtn" ${state.busy ? 'disabled' : ''}>⏹ 立即急停</button>
        </div>
        ${heroSlotsHtml ? `<div class="bar-group" id="heroSlotStatusBar" style="gap:6px;flex-wrap:wrap;">${heroSlotsHtml}</div>` : ''}
      </div>
    `;
  } else if (run.status === 'draft' || run.status === 'idle') {
    const missingWs = !String(run.workspacePath || '').trim();
    const risk = run.riskAssessment || run.lastImpact?.riskAssessment || null;
    const riskBannerCls = risk?.tier === 'high' ? 'warning' : risk?.tier === 'low' ? 'healthy' : 'info';
    const riskIcon = risk?.tier === 'high' ? '🛡️' : risk?.tier === 'low' ? '⚡' : 'ℹ️';
    bodyHtml = `
      ${
        missingWs
          ? `<div class="banner warning">
               <strong>请先填写项目目录再启动</strong>
               <div class="bar-group" style="width:100%;">
                 <input class="inp mono" style="flex:1;" id="quickWsInput" placeholder="填入项目根目录路径，如 C:\\work\\my-project" value="${esc(state.workspaceFixDraft)}" />
                 <button class="btn btn-primary" id="saveQuickWsBtn" ${state.busy ? 'disabled' : ''}>保存目录</button>
               </div>
             </div>`
          : ''
      }
      ${
        risk?.summary
          ? `<div class="banner ${riskBannerCls}" style="padding:7px 10px;font-size:12px;">
               <span>${riskIcon} <strong>改动风险评估</strong>：${esc(risk.summary)}</span>
             </div>`
          : ''
      }
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
        <div class="brand-sub">
          准备从第 ${curIdx + 1} 步「${esc(curStep?.name || '')}」开始${
            run.effectivePreReviewCheckCommand &&
            (run.steps || []).some((s) => s.kind === 'parallel_review' && (s.focus === 'code' || s.attachCoupling))
              ? ` · 🔍 送审前机检：${esc(run.effectivePreReviewCheckCommand)}${
                  run.effectivePreReviewCheckSource === 'auto_detected' ? '（默认自动）' : ''
                }`
              : ''
          }
        </div>
        <button class="btn btn-ok btn-lg" id="startOrResumeBtn" ${state.busy || missingWs ? 'disabled' : ''}>▶ 启动工作流</button>
      </div>
    `;
  } else if (run.status === 'completed') {
    const lastRound = (run.history || []).slice(-1)[0];
    const pendingCopyCount = (run.pendingPublicCopies || []).length + (run.pendingLedgerSettlements || []).length;
    const summaryRelHint = run.workspacePath
      ? `_local/review-hub/${run.id}/closing-audit-summary.md`
      : '受管产物目录/closing-audit-summary.md';
    bodyHtml = `
      <div class="banner healthy" style="flex-direction:row;align-items:center;justify-content:space-between;flex-wrap:wrap;">
        <div style="display:flex;flex-direction:column;gap:3px;flex:1;min-width:200px;">
          <strong>🎉 已全部完成</strong>
          ${lastRound?.summary ? `<span style="font-size:12.5px;">${esc(lastRound.summary)}</span>` : ''}
          <span class="brand-sub mono">📄 0-token 结案审计摘要已自动落盘：${esc(summaryRelHint)}</span>
          ${pendingCopyCount > 0 ? `<span style="font-size:12px;color:var(--rh-warn);">⚠️ 有 ${pendingCopyCount} 项结案副本/账本待补写（不影响已完成结论）</span>` : ''}
        </div>
        <div class="bar-group">
          ${pendingCopyCount > 0 ? `<button class="btn btn-warn" id="retryPendingCopiesBtn" ${state.busy ? 'disabled' : ''}>↻ 补写公开副本</button>` : ''}
          <button
            class="btn btn-primary"
            id="archiveCompletedRunBtn"
            title="清理此已完成工单与过程文件，并彻底删除总控台新建的隐藏评审/实施对话（保留可见主责对话 D 与用户已有对话；如需重跑可在「更多」中操作）"
            ${state.busy ? 'disabled' : ''}
          >🧹 清理收尾</button>
        </div>
      </div>
    `;
  } else if (run.status === 'paused_gate') {
    const gatePrev = getLatestGatePreview(run);
    bodyHtml = `
      <div class="banner warning">
        <strong>🚧 人工确认闸门：${esc(curStep?.name || '等待放行')}</strong>
        <div style="font-size:12px;">${esc(run.pauseReason || curStep?.instructions || '核对无误后点击放行继续。')}</div>
        ${
          gatePrev.sampleOutputs.length > 0
            ? `<div style="padding:7px 10px;border-radius:7px;background:var(--rh-bg);border:1px solid var(--rh-border);font-size:12px;color:var(--rh-text-2);display:flex;flex-direction:column;gap:5px;">
                 <strong style="color:var(--rh-text);">🧪 上游代表样张 / 体感预览（${gatePrev.sampleOutputs.length} 条）</strong>
                 ${gatePrev.sampleOutputs
                   .map(
                     (sample, idx) =>
                       `<div style="white-space:pre-wrap;overflow-wrap:anywhere;padding:4px 6px;border-radius:5px;background:var(--rh-bg-2);">${idx + 1}. ${esc(sample)}</div>`,
                   )
                   .join('')}
               </div>`
            : gatePrev.reviewerSummaries.length > 0 || gatePrev.summary
              ? `<div style="padding:7px 10px;border-radius:7px;background:var(--rh-bg);border:1px solid var(--rh-border);font-size:12px;color:var(--rh-text-2);display:flex;flex-direction:column;gap:4px;">
                   <strong style="color:var(--rh-text);">📋 上游定调与评审摘要</strong>
                   ${
                     gatePrev.reviewerSummaries.length > 0
                       ? gatePrev.reviewerSummaries
                           .map((rs) => `<div><strong>${esc(rs.label)}：</strong>${esc(rs.summary)}</div>`)
                           .join('')
                       : `<div>${esc(gatePrev.summary)}</div>`
                   }
                 </div>`
              : ''
        }
        ${
          gatePrev.designIdeas?.length > 0
            ? `<div style="padding:7px 10px;border-radius:7px;background:var(--rh-bg);border:1px solid var(--rh-border);font-size:12px;color:var(--rh-text-2);display:flex;flex-direction:column;gap:4px;">
                 <strong style="color:var(--rh-text);">💡 评审补充的设计思路（非阻塞参考，${gatePrev.designIdeas.length} 条）</strong>
                 ${gatePrev.designIdeas
                   .map((item) => `<div style="white-space:pre-wrap;"><strong>${esc(item.label)}：</strong>${esc(item.idea)}</div>`)
                   .join('')}
               </div>`
            : ''
        }
        <textarea class="txt" style="min-height:46px;" id="decisionInput" placeholder="可选：写下给下一步「${esc(nextStep?.name || '后续阶段')}」的补充说明，或不满意时写下退回修改意见...">${esc(draftText)}</textarea>
        <div class="bar-group">
          <button class="btn btn-ok btn-lg" id="passGateBtn" ${state.busy ? 'disabled' : ''}>▶ 通过闸门，继续${nextStep ? `（${esc(nextStep.name)}）` : '下一步'}</button>
          ${
            gatePrev.prevStep
              ? `<button class="btn" id="rejectGateBackBtn" data-gate-back-step-id="${esc(gatePrev.prevStep.id)}" ${state.busy ? 'disabled' : ''}>↩ 不满意，带意见退回「${esc(gatePrev.prevStep.name)}」${gatePrev.prevStepRecipient ? `（${esc(gatePrev.prevStepRecipient)}）` : ''}重调</button>`
              : ''
          }
          ${
            (run.history || []).length > 0
              ? `<button class="btn btn-sm" id="openMoreFromGateBtn" type="button">📋 查看完整记录</button>`
              : ''
          }
        </div>
      </div>
    `;
  } else if (run.status === 'paused_context_high') {
    bodyHtml = `
      <div class="banner critical">
        <strong>⚠️ 对话上下文接近上限，建议先压缩再继续</strong>
        <div style="font-size:12px;">${esc(run.pauseReason || '切回该对话发送 /compact 压缩，再回来点继续。')}</div>
        <div class="bar-group">
          <button class="btn btn-primary" id="copyCompactCmdBtn" type="button">📋 一键复制 /compact</button>
          <button class="btn btn-ok" id="continueSkipCtxBtn" ${state.busy ? 'disabled' : ''}>${run.pauseOnContextHigh !== false ? '▶ 我已 /compact，继续' : '▶ 继续执行（自动压缩）'}</button>
          <button class="btn" id="refreshCtxCheckBtn" ${state.busy ? 'disabled' : ''}>↻ 刷新水位</button>
        </div>
      </div>
    `;
  } else {
    const spec = run.pauseActionSpec || null;
    const tone = run.status === 'error' ? 'critical' : 'warning';
    const lastHist = (run.history || []).slice(-1)[0];
    // Align with backend triage/review schema (`parsed.decision_questions` + `run.pauseDetails`, R1-11)
    const questions = Array.isArray(lastHist?.parsed?.decision_questions)
      ? lastHist.parsed.decision_questions
      : Array.isArray(lastHist?.decisionQuestions)
        ? lastHist.decisionQuestions
        : [];
    const pauseDetailLines = String(run.pauseDetails || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const primaryAct = spec?.primaryAction || null;
    const secondaryActs = Array.isArray(spec?.secondaryActions) ? spec.secondaryActions : [];
    const needsNote = spec ? Boolean(spec.needsNoteInput) : run.status === 'paused_for_user';
    const recipientHint = primaryAct?.recipientLabel || curStep?.name || '下一阶段';

    bodyHtml = `
      <div class="banner ${tone}">
        <strong>${run.status === 'error' ? '❌ 执行异常' : run.status === 'paused_interrupted' ? '⏸ 已暂停中断' : run.status === 'paused_step' ? '⏸ 单步暂停' : '⏸ 需要你拍板'}</strong>
        <div style="font-size:12.5px;">${esc(run.pauseReason || '请核对后选择下一步。')}</div>
        ${
          pauseDetailLines.length > 0
            ? `<div style="padding:6px 9px;border-radius:7px;background:var(--rh-bg);border:1px solid var(--rh-border);font-size:12px;color:var(--rh-text-2);display:flex;flex-direction:column;gap:3px;">
                 ${pauseDetailLines.map((line) => `<div>${esc(line)}</div>`).join('')}
               </div>`
            : ''
        }
        ${
          questions.length > 0 && pauseDetailLines.length === 0
            ? `<div style="padding:6px 9px;border-radius:7px;background:var(--rh-bg);border:1px solid var(--rh-border);font-size:12px;">
                 ${questions.map((q, i) => `<div>${i + 1}. ${esc(q)}</div>`).join('')}
               </div>`
            : ''
        }
        ${
          needsNote
            ? `<textarea class="txt" style="min-height:50px;" id="decisionInput" placeholder="写下你的决定（将发送给：${esc(recipientHint)}）...">${esc(draftText)}</textarea>`
            : ''
        }
        <div class="bar-group">
          ${
            primaryAct
              ? `<button class="btn btn-ok" data-spec-action="primary" ${state.busy ? 'disabled' : ''}>${esc(primaryAct.label)}</button>`
              : isLegacyStopUnverifiedRun(run)
                ? `<button class="btn btn-warn" id="legacyOverrideResumeBtn" ${state.busy ? 'disabled' : ''}>⚠️ 我已核对工作区改动，确认继续</button>
                   <button class="btn" id="confirmLegacyStopHeroBtn" ${state.busy ? 'disabled' : ''}>✓ 仅确认已停机（不重跑，方便删除）</button>`
                : `<button class="btn btn-ok" id="fallbackResumeCurBtn" ${state.busy ? 'disabled' : ''}>▶ 继续当前步（${esc(curStep?.name || '')}）</button>`
          }
          ${secondaryActs
            .map(
              (act, i) =>
                `<button class="btn" data-spec-action="sec:${i}" ${state.busy ? 'disabled' : ''}>${esc(act.label)}</button>`,
            )
            .join('')}
          ${
            !primaryAct && nextStep
              ? `<button class="btn" id="fallbackSkipNextBtn" ${state.busy ? 'disabled' : ''}>⏭ 跳过进入「${esc(nextStep.name)}」</button>`
              : ''
          }
        </div>
      </div>
    `;
  }

  return `
    <div class="hero-card ${heroTone}">
      <div class="hero-top">
        <div class="hero-title-wrap">
          <div class="hero-title-row">
            <span class="hero-title">${esc(run.title)}</span>
            ${statusPillHtml(run.status, { staleRunning: state.staleRunning })}
          </div>
        </div>

        <div class="hero-controls">
          <button
            class="btn btn-sm ${run.autoFlow ? 'btn-active' : ''}"
            id="toggleAutoFlowBtn"
            title="智能流转会自动推进无分歧阶段；单步暂停会在每一步结束后停下来等你"
            ${state.busy ? 'disabled' : ''}
          >
            ${run.autoFlow ? '智能流转' : '单步暂停'}
          </button>
          <button
            class="btn btn-sm ${run.rotateReviewersNextTurn ? 'btn-purple-active' : ''}"
            id="toggleRotateNextBtn"
            title="默认沿用原对话；点一下可让下一轮并行评审换用全新干净对话（仅生效一次）"
            ${state.busy ? 'disabled' : ''}
          >
            ${run.rotateReviewersNextTurn ? '🔄 下次换新对话（仅一次）' : '💬 下次沿用原对话'}
          </button>
          <button
            class="btn btn-sm ${run.pauseOnContextHigh !== false ? 'btn-active' : ''}"
            id="togglePauseOnCtxBtn"
            title="仅对侧栏可见的 AgY 设计/主责对话 D 生效。评审、分离实施 A 与后台 Codex 对话均自动压缩，无需暂停等候手动 /compact"
            ${state.busy ? 'disabled' : ''}
          >
            ${run.pauseOnContextHigh !== false ? '⏸ 超阈停下压缩' : '⚡ 自动压缩不停'}
          </button>
          <button
            class="btn btn-sm"
            id="openMoreModalBtn"
            title="查看历史详细记录、不变量、日志、阈值设置或删除工单"
          >
            ⚙ 更多
          </button>
        </div>
      </div>

      ${
        run.hasLegacyReadonly && !isRunning
          ? (() => {
              const hasReadonlyPrimarySlot = Object.entries(run.participants || {}).some(
                ([pid, ep]) =>
                  ['designer', 'owner', 'implementer'].includes(pid) && ep?.defaultWritePolicy === 'read-only',
              );
              const readonlyNonReviewSteps = (run.steps || []).filter(
                (s) => (s.kind === 'triage' || s.kind === 'handoff') && s.writePolicy === 'read-only',
              );
              const isOnlyReadonlyStep = !hasReadonlyPrimarySlot && readonlyNonReviewSteps.length > 0;
              const bannerText = isOnlyReadonlyStep
                ? `💡 检测到非评审阶段「${readonlyNonReviewSteps.map((s) => s.name).join('、')}」被设成了只读：派发给已有可写对话时会被只读门禁拦截。`
                : '💡 旧版工单：设计/主责对话目前保持旧版只读保护。';
              const btnText = isOnlyReadonlyStep ? '一键改为可写（保留评审只读）' : '升级到新版（D/A 改为可写）';
              return `<div class="banner info" style="padding:7px 10px;flex-direction:row;align-items:center;justify-content:space-between;flex-wrap:wrap;">
                <span style="font-size:12px;">${esc(bannerText)}</span>
                <button class="btn btn-sm btn-primary" id="upgradeLegacyPermBtn" ${state.busy ? 'disabled' : ''}>${esc(btnText)}</button>
              </div>`;
            })()
          : ''
      }

      ${bodyHtml}
    </div>
  `;
}

// =============================================================================
// Block 2: Compact 1-Line Progress Rail + Collapsible 「✎ 调整流程」
// =============================================================================
export function renderProgressRailAndFlowEditor(run) {
  const steps = run.steps || [];
  const curIdx = run.currentStepIndex || 0;
  const isRunning = run.status === 'running' && !state.staleRunning;
  const expanded = Boolean(state.flowEditorOpenByRunId[run.id]);
  const phases = buildCompactProgressPhases(run, { staleRunning: state.staleRunning });

  return `
    <div class="card" style="padding:10px 13px;">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
        <div class="rail-wrap" style="flex:1;min-width:0;">
          ${phases
            .map(
              (p, idx) =>
                `${idx > 0 ? `<span class="rail-sep">→</span>` : ''}<span class="rail-node ${esc(p.cls)}" title="${esc(p.tooltip)}"><span>${esc(p.icon)}</span><span>${esc(p.label)}</span></span>`,
            )
            .join('')}
        </div>
        <button class="btn btn-sm ${expanded ? 'btn-active' : ''}" id="toggleFlowEditorBtn" style="flex-shrink:0;">
          ${expanded ? '收起' : '✎ 调整流程'}
        </button>
      </div>

      ${
        expanded
          ? `<div style="margin-top:10px;padding-top:10px;border-top:1px dashed var(--rh-border);display:flex;flex-direction:column;gap:8px;">
               ${
                 isRunning
                   ? `<div class="brand-sub">运行中不可调整阶段顺序，请先点击「立即急停」或等待暂停。</div>`
                   : `<div class="bar-group">
                        <button class="btn btn-sm" id="quickInsertDTriageBtn" ${state.busy ? 'disabled' : ''}>＋ 插入独立裁决</button>
                        <button class="btn btn-sm" id="quickInsertGateBtn" ${state.busy ? 'disabled' : ''}>＋ 插入人工闸门</button>
                        <button class="btn btn-sm" id="appendStepBtn" ${state.busy ? 'disabled' : ''}>＋ 末尾追加阶段</button>
                      </div>`
               }
               <div class="pipeline-list">
                 ${steps
                   .map((s, idx) => {
                     const isCur = idx === curIdx && run.status !== 'completed';
                     const isEditing = state.editingStepIndex === idx;
                     const who = (s.participants || [])
                       .map((pid) => run.participants?.[pid]?.label || pid)
                       .join(' + ');
                     const stepBadge =
                       isCur && isRunning
                         ? STEP_STATUS_META.running
                         : STEP_STATUS_META[s.status] || STEP_STATUS_META.pending;
                     const triageTag =
                       s.kind === 'triage' && s.triageMode
                         ? ` · ${TRIAGE_MODE_LABELS[s.triageMode] || s.triageMode}`
                         : '';
                     return `
                       <div class="step-card ${isCur ? 'current' : ''}">
                         <div class="step-head">
                           <div class="bar-group" style="gap:6px;">
                             <span class="step-idx">${idx + 1}</span>
                             <strong>${esc(s.name)}</strong>
                             <span class="pill">${esc(KIND_LABELS[s.kind] || s.kind)}${esc(triageTag)}</span>
                             <span class="pill ${stepBadge.cls}">${esc(stepBadge.label)}</span>
                           </div>
                           <div class="bar-group">
                             ${
                               !isRunning
                                 ? `<button class="btn btn-sm" data-run-from-step="${idx}" ${state.busy ? 'disabled' : ''}>▶ 从此步起跑</button>
                                    <button class="btn btn-sm" data-edit-step="${idx}">${isEditing ? '收起' : '编辑'}</button>
                                    <button class="btn btn-sm" data-step-up="${idx}" ${idx === 0 || state.busy ? 'disabled' : ''}>↑</button>
                                    <button class="btn btn-sm" data-step-down="${idx}" ${idx === steps.length - 1 || state.busy ? 'disabled' : ''}>↓</button>
                                    <button class="btn btn-sm" data-step-del="${idx}" style="color:var(--rh-crit);" ${steps.length <= 1 || state.busy ? 'disabled' : ''}>删除</button>`
                                 : ''
                             }
                           </div>
                         </div>
                         <div class="brand-sub">负责：${esc(who || '人工确认')}${s.loopTargetStepId ? ' · 完成后回环' : ''}</div>
                         ${
                           isEditing && state.stepDraft
                             ? `${renderStepEditorFields('editS', state.stepDraft, run.participants, steps)}
                                <div class="bar-group" style="justify-content:flex-end;margin-top:4px;">
                                  <button class="btn btn-sm" id="cancelEditStepBtn">取消</button>
                                  <button class="btn btn-sm btn-primary" id="saveEditStepBtn" ${state.busy ? 'disabled' : ''}>保存本阶段</button>
                                </div>`
                             : ''
                         }
                       </div>
                     `;
                   })
                   .join('')}
               </div>
             </div>`
          : ''
      }
    </div>
  `;
}

// =============================================================================
// Block 3: Always-Visible Streamlined Participant Cards (ZERO TABS!)
// Shows ONLY: Role + Model | Live Status Pill | Clickable Conclusion Tag | Capacity Bar | Edit
// =============================================================================
export function renderParticipantCardsSection(run) {
  const parts = Object.values(run.participants || {});
  const isRunning = run.status === 'running' && !state.staleRunning;
  const expandedPid = state.expandedSummaryPidByRunId[run.id] || null;
  const nowMs = Date.now();

  let expandedSummaryHtml = '';
  if (expandedPid && run.participants?.[expandedPid]) {
    const ep = run.participants[expandedPid];
    const expandedStatus = getParticipantCardStatus(run, expandedPid, {
      liveActivity: state.liveActivity,
      staleRunning: state.staleRunning,
      nowMs,
    });
    const conc = getParticipantLatestConclusion(run, expandedPid);
    if (conc.hasConclusion && !expandedStatus.inCurrentRound) {
      expandedSummaryHtml = `
        <div class="slot-summary-pop" id="slotSummaryPop" data-summary-pop-pid="${esc(expandedPid)}">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <div class="bar-group" style="gap:6px;">
              <strong>${esc(ep.label)}</strong>
              <span class="pill ${conc.tagCls}">${esc(conc.tagLabel)}</span>
              <span class="brand-sub">${esc(conc.roundTitle)}${conc.at ? ` · ${fmtTime(conc.at)}` : ''}</span>
            </div>
            <div class="bar-group" style="gap:6px;">
              <button class="btn btn-sm" id="openMoreFromSummaryBtn">查看完整历史</button>
              <button class="btn btn-sm" id="closeSummaryPopBtn">✕</button>
            </div>
          </div>
          <div style="font-size:12.5px;line-height:1.55;">${esc(conc.summary)}</div>
          ${
            conc.designIdeas?.length > 0
              ? `<div style="margin-top:6px;padding:7px 10px;border-radius:7px;background:var(--rh-bg);border:1px solid var(--rh-border);font-size:12px;color:var(--rh-text-2);display:flex;flex-direction:column;gap:4px;">
                   <strong style="color:var(--rh-text);">💡 评审补充的设计思路（非阻塞参考，${conc.designIdeas.length} 条）</strong>
                   ${conc.designIdeas
                     .map((idea) => `<div style="white-space:pre-wrap;">• ${esc(idea)}</div>`)
                     .join('')}
                 </div>`
              : ''
          }
        </div>
      `;
    }
  }

  return `
    <div class="card stack" style="gap:10px;">
      <div class="card-head" style="margin-bottom:0;">
        <span class="card-title">参与对话（${parts.length}）</span>
        <div class="bar-group">
          <button class="btn btn-sm" id="refreshContextsOnlyBtn" ${state.busy ? 'disabled' : ''}>↻ 刷新水位</button>
          ${!isRunning ? `<button class="btn btn-sm" id="addPartBtn">+ 添加角色</button>` : ''}
        </div>
      </div>

      ${
        (state.editingParticipantId || state.addingParticipant) && state.participantDraft
          ? `<div class="card" style="background:var(--rh-bg);">
               <div class="card-head" style="margin-bottom:6px;">
                 <strong>${state.addingParticipant ? '添加新角色' : `编辑角色：${esc(state.participantDraft.label)}`}</strong>
               </div>
               ${renderParticipantEditorForm('editP', state.participantDraft, { isNew: state.addingParticipant, showDelete: false })}
               <div class="bar-group" style="justify-content:flex-end;margin-top:8px;">
                 ${
                   state.editingParticipantId && parts.length > 1
                     ? `<button class="btn btn-sm" id="deleteEditPartBtn" style="color:var(--rh-crit);margin-right:auto;">删除角色</button>`
                     : ''
                 }
                 <button class="btn btn-sm" id="cancelEditPartBtn">取消</button>
                 <button class="btn btn-sm btn-primary" id="saveEditPartBtn" ${state.busy ? 'disabled' : ''}>保存角色</button>
               </div>
             </div>`
          : ''
      }

      <div class="slots-grid">
        ${parts
          .map((ep) => {
            const ctx = getSlotContext(run, ep.id);
            const cardStatus = getParticipantCardStatus(run, ep.id, {
              liveActivity: state.liveActivity,
              staleRunning: state.staleRunning,
              nowMs,
            });
            const conc = getParticipantLatestConclusion(run, ep.id);
            const isExpanded = expandedPid === ep.id;
            const modelLine = formatParticipantModelLine(ep);
            const inCurrentRound = Boolean(cardStatus.inCurrentRound);
            const cardCls = cardStatus.isSubmitted
              ? 'submitted-slot'
              : inCurrentRound
                ? 'active-slot'
                : '';

            return `
              <div class="slot-card slot-row-card ${cardCls}">
                <div class="slot-row-grid">
                  <div class="slot-left">
                    <div class="slot-head">
                      <div style="min-width:0;flex:1;">
                        <div class="slot-name">${esc(ep.label)}</div>
                        <div class="slot-sub mono">${esc(modelLine)}</div>
                      </div>
                      <div class="bar-group" style="gap:4px;">
                        ${ep.sessionId ? `<button class="btn btn-sm" data-chat-part="${esc(ep.id)}" title="查看该对话记录并直接发消息交流/纠偏">💬 对话</button>` : ''}
                        ${!isRunning ? `<button class="btn btn-sm" data-edit-part="${esc(ep.id)}">编辑</button>` : ''}
                      </div>
                    </div>

                    <div class="slot-tags-row">
                      <span class="pill ${cardStatus.cls}" data-live-badge-pid="${esc(ep.id)}">
                        ${cardStatus.dotCls ? `<span class="dot ${cardStatus.dotCls}"></span>` : ''}${esc(cardStatus.label)}
                      </span>
                      ${
                        conc.hasConclusion
                          ? `<button
                               type="button"
                               class="pill-btn ${conc.tagCls} ${isExpanded ? 'active' : ''}"
                               data-open-summary-pid="${esc(ep.id)}"
                               data-conclusion-slot-pid="${esc(ep.id)}"
                               style="${inCurrentRound ? 'display:none;' : ''}"
                               title="${conc.designIdeas?.length > 0 ? '点击查看最近一轮大白话摘要与评审补充的设计思路' : '点击查看最近一轮大白话摘要'}"
                             >
                               ${esc(conc.tagLabel)}${conc.designIdeas?.length > 0 ? ` · 💡 ${conc.designIdeas.length} 思路` : ''}
                             </button>`
                          : `<span class="pill" data-conclusion-slot-pid="${esc(ep.id)}" style="opacity:0.65;${inCurrentRound ? 'display:none;' : ''}">暂无结论</span>`
                      }
                      ${ep.userTakenOver ? `<span class="pill healthy" title="你在桌面端接管过此对话，总控台已永久保护">🛡️ 已保护</span>` : ''}
                    </div>

                    <div class="ctx-box" data-ctx-slot="${esc(ep.id)}">
                      ${renderContextMeterInner(ctx, ep)}
                    </div>
                  </div>

                  <div class="slot-right" data-live-activity-pid="${esc(ep.id)}">
                    ${renderParticipantActivityRightHtml(run, ep.id, { nowMs })}
                  </div>
                </div>
              </div>
            `;
          })
          .join('')}
      </div>

      ${expandedSummaryHtml}
    </div>
  `;
}


export function renderRunDetailBody(run) {
  return `
    <div class="stack">
      ${renderFocusHero(run)}
      ${renderProgressRailAndFlowEditor(run)}
      ${renderParticipantCardsSection(run)}
    </div>
  `;
}


export function renderRunListItems(runs, selectedSummary) {
  if (!runs || !runs.length) {
    return `<div class="empty">还没有任务。<br/>点右上角「＋ 新建任务」，或在对话里直接让 AI 帮你搭一个草案。</div>`;
  }
  const ordered = [...runs].sort((a, b) => {
    const ab = a?.boundToCurrentConv ? 1 : 0;
    const bb = b?.boundToCurrentConv ? 1 : 0;
    if (ab !== bb) return bb - ab;
    return (b?.updatedAtMs || 0) - (a?.updatedAtMs || 0);
  });
  return ordered
    .map((r) => {
      const isSel =
        !state.showCreateModal &&
        !state.showCleanupModal &&
        selectedSummary &&
        selectedSummary.id === r.id;
      const stMeta = getStatusMeta(r.status, {
        staleRunning: isSel && state.staleRunning,
      });
      const totalSteps = r.totalSteps ?? r.steps?.length ?? 0;
      const stepPos = Math.min((r.currentStepIndex || 0) + 1, Math.max(1, totalSteps));
      return `
        <div class="run-item ${isSel ? 'selected' : ''}" data-select-run="${esc(r.id)}">
          <div class="run-item-title">${esc(r.title)}</div>
          <div class="run-item-meta">
            <span>
              第 ${stepPos}/${totalSteps} 步
              ${r.boundToCurrentConv ? `<span class="pill info" style="padding:0 5px;font-size:10px;margin-left:4px;">📍 本对话</span>` : ''}
            </span>
            <span class="pill ${stMeta.cls}" style="padding:1px 6px;font-size:10.5px;">${esc(stMeta.label)}</span>
          </div>
        </div>
      `;
    })
    .join('');
}

export function renderUnboundConversationCard(runs) {
  return `
    <div class="card stack">
      <div class="hero-top">
        <div class="hero-title-wrap">
          <div class="hero-title">当前对话还没有绑定的评审任务</div>
          <div class="brand-sub" style="margin-top:4px;">
            侧栏会自动展示绑定到当前对话的任务；你可以直接为本对话新建一个任务，或在下方点选查看其他对话的任务。
          </div>
        </div>
        <button class="btn btn-primary" id="emptyCreateForConvBtn" ${state.busy ? 'disabled' : ''}>＋ 为本对话新建任务</button>
      </div>
      ${
        runs.length > 0
          ? `<div style="border-top:1px dashed var(--rh-border);padding-top:10px;" class="stack">
               <span class="card-title">其他对话的任务 (${runs.length}) · 点选可临时查看</span>
               <div class="run-list">${renderRunListItems(runs, null)}</div>
             </div>`
          : ''
      }
    </div>
  `;
}

