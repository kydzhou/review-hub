// Pure UI display metadata dictionaries, Codex tier formatting, compact phase projection, and layout helpers.
// Zero DOM dependencies so Node tests can verify every invariant directly.

export const STATUS_META = {
  draft: { label: '✨ 待启动', cls: 'purple' },
  idle: { label: '待命', cls: '' },
  running: { label: '▶ 运行中', cls: 'info' },
  paused_for_user: { label: '⏸ 待你拍板', cls: 'warning' },
  paused_interrupted: { label: '⏸ 已中断', cls: 'warning' },
  paused_context_high: { label: '⚠️ 需压缩对话', cls: 'critical' },
  paused_gate: { label: '🚧 等待放行', cls: 'warning' },
  paused_step: { label: '⏸ 单步暂停', cls: 'info' },
  completed: { label: '✅ 已完成', cls: 'healthy' },
  error: { label: '❌ 执行异常', cls: 'critical' },
};

export const STEP_STATUS_META = {
  passed: { label: '✅ 通过', cls: 'healthy' },
  done: { label: '✓ 完成', cls: 'healthy' },
  paused: { label: '⏸ 暂停', cls: 'warning' },
  skipped: { label: '⏭ 跳过', cls: '' },
  error: { label: '❌ 异常', cls: 'critical' },
  running: { label: '▶ 运行中', cls: 'info' },
  pending: { label: '待执行', cls: '' },
};

export const KIND_LABELS = {
  parallel_review: '并行评审',
  triage: '独立裁决',
  execute: '执行落地',
  handoff: '收口回传',
  gate: '人工闸门',
};

export const FOCUS_LABELS = {
  design: '设计方案',
  code: '代码实现',
  prose: '文案/文档',
  general: '通用',
};

export const TRIAGE_MODE_LABELS = {
  direct_fix: '亲自核实并修改',
  delegate_to_execute: '定调后转交下游落地',
};

export const VERDICT_META = {
  pass: { label: '✅ 已通过', cls: 'healthy' },
  issues_found: { label: '⚠️ 发现需修问题', cls: 'warning' },
  needs_user_decision: { label: '🤔 需你拍板', cls: 'critical' },
};

export const ACTION_META = {
  ACCEPT_FIX: { label: '采纳并修改', cls: 'healthy' },
  ACCEPT_ALT: { label: '改用更好方案', cls: 'info' },
  REJECT: { label: '说明理由并驳回', cls: 'warning' },
  ESCALATE_USER: { label: '交给你拍板', cls: 'critical' },
};

export const PATCH_RISK_META = {
  none: { label: '未发现补丁味', cls: 'healthy' },
  suspect: { label: '疑似补丁，需核实', cls: 'warning' },
  confirmed_patch: { label: '🚨 补丁风险', cls: 'critical' },
};

export const LIVE_PHASE_META = {
  dispatching: { label: '🚀 派发中', cls: 'info' },
  running: { label: '⏳ 进行中', cls: 'info' },
  retrying: { label: '🔄 重试中', cls: 'warning' },
  submitted_waiting_peer: { label: '✅ 本轮已交卷（等另一位）', cls: 'healthy' },
  skipped_prior_pass: { label: '⚡ 沿用上轮通过', cls: 'healthy' },
  failed: { label: '❌ 遇到异常', cls: 'critical' },
  completed: { label: '✅ 本轮已完成', cls: 'healthy' },
};

export function getStatusMeta(status, { staleRunning = false } = {}) {
  if (staleRunning && status === 'running') {
    return { label: '⚠️ 后台已中断 · 待核查', cls: 'critical' };
  }
  return STATUS_META[status] || { label: '状态未知', cls: '' };
}

export function getVerdictMeta(verdict) {
  return VERDICT_META[verdict] || { label: '待核阅', cls: 'warning' };
}

export function getActionMeta(action) {
  const key = String(action || '').toUpperCase();
  return ACTION_META[key] || { label: '待处理', cls: '' };
}

export function getPatchRiskMeta(risk) {
  return PATCH_RISK_META[risk] || PATCH_RISK_META.none;
}

export function getLivePhaseMeta(phase, { isReviewStep = false } = {}) {
  if (phase === 'running' && isReviewStep) {
    return { label: '⏳ 评审中', cls: 'info' };
  }
  return LIVE_PHASE_META[phase] || { label: '待命', cls: '' };
}

export function normalizeCodexServiceTierClient(raw) {
  const clean = String(raw ?? '').replace(/[\r\n"'\\]/g, '').trim();
  if (!clean) return '';
  const lower = clean.toLowerCase();
  if (lower === 'default' || lower === 'standard' || lower === 'normal') return '';
  if (lower === 'fast' || lower === 'priority') return 'priority';
  if (lower === 'ultrafast' || lower === 'ultra_fast' || lower === 'ultra-fast') return 'ultrafast';
  return clean;
}

export function formatCodexServiceTierLabelClient(tier) {
  const norm = normalizeCodexServiceTierClient(tier);
  if (!norm) return '';
  if (norm === 'priority') return 'Fast';
  if (norm === 'ultrafast') return 'Ultrafast';
  return norm;
}

export function formatParticipantModelLine(ep = {}) {
  const model = String(ep?.model || '').trim();
  if (ep?.provider !== 'codex') return model;
  const effort = String(ep?.effort || 'ultra').trim();
  const tierLabel = formatCodexServiceTierLabelClient(ep?.serviceTier);
  const meta = [effort, tierLabel].filter(Boolean).join(' · ');
  return meta ? `${model} (${meta})` : model;
}

/**
 * Projects an arbitrary multi-step workflow into a clean, single-line sequence of macro phases
 * (e.g. 设计评审 → 设计 → 实施 → 实施评审 → 完成, keeping 人工确认 when a gate step exists)
 * with accurate per-phase round counts and zero hardcoded preset IDs.
 */
export function buildCompactProgressPhases(run, { staleRunning = false } = {}) {
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  if (steps.length === 0) return [];

  const curIdx = Math.max(0, Math.min(Number(run?.currentStepIndex) || 0, steps.length));
  const isCompletedRun = run?.status === 'completed';
  const isRunningNow = run?.status === 'running' && !staleRunning;
  const isPausedRun = Boolean(staleRunning || String(run?.status || '').startsWith('paused'));
  const isErrorRun = run?.status === 'error';

  const firstReviewIdxByFocus = new Map();
  for (let i = 0; i < steps.length; i += 1) {
    const s = steps[i];
    if (s?.kind === 'parallel_review') {
      const f = s.focus || 'general';
      if (!firstReviewIdxByFocus.has(f)) firstReviewIdxByFocus.set(f, i);
    }
  }
  const hasPreReviewCodeExecute = steps.some((s, idx) => {
    if (s?.focus !== 'code' || s?.kind !== 'execute') return false;
    const revIdx = firstReviewIdxByFocus.get('code');
    return revIdx === undefined || idx < revIdx;
  });

  const classifyStep = (step, idx) => {
    const kind = step?.kind || 'execute';
    const focus = step?.focus || 'general';
    if (kind === 'handoff') {
      return { key: 'complete', baseLabel: '完成', phaseKind: 'complete', isReview: false, focus };
    }
    if (kind === 'gate') {
      return { key: `gate:${idx}`, baseLabel: '人工确认', phaseKind: 'gate', isReview: false, focus };
    }
    if (kind === 'parallel_review') {
      const baseLabel =
        focus === 'design'
          ? '设计评审'
          : focus === 'code'
            ? '实施评审'
            : focus === 'prose'
              ? '文档评审'
              : '评审';
      return { key: `${focus}:review`, baseLabel, phaseKind: 'review', isReview: true, focus };
    }
    const baseLabel =
      focus === 'design'
        ? '设计'
        : focus === 'code'
          ? hasPreReviewCodeExecute
            ? '实施'
            : '返修'
          : focus === 'prose'
            ? '修订'
            : '执行';
    return { key: `${focus}:work`, baseLabel, phaseKind: 'work', isReview: false, focus };
  };

  const phases = [];
  const byKey = new Map();
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    const info = classifyStep(step, i);
    let phase = byKey.get(info.key);
    if (!phase) {
      phase = {
        key: info.key,
        baseLabel: info.baseLabel,
        phaseKind: info.phaseKind,
        isReview: info.isReview,
        focus: info.focus,
        stepEntries: [],
      };
      byKey.set(info.key, phase);
      phases.push(phase);
    }
    phase.stepEntries.push({ step, idx: i });
  }

  if (!byKey.has('complete')) {
    phases.push({
      key: 'complete',
      baseLabel: '完成',
      phaseKind: 'complete',
      isReview: false,
      focus: 'general',
      stepEntries: [],
    });
  } else {
    // Keep 完成 always at the rightmost end of the progress rail
    const idx = phases.findIndex((p) => p.key === 'complete');
    if (idx >= 0 && idx !== phases.length - 1) {
      const [comp] = phases.splice(idx, 1);
      phases.push(comp);
    }
  }

  const computePhaseRound = (phase) => {
    if (phase.stepEntries.length === 0) return 0;
    if (phase.isReview || phase.phaseKind === 'gate' || phase.phaseKind === 'complete') {
      return Math.max(0, ...phase.stepEntries.map((e) => Number(e.step?.runCount) || 0));
    }
    const revIdx = firstReviewIdxByFocus.get(phase.focus);
    if (revIdx === undefined) {
      return Math.max(0, ...phase.stepEntries.map((e) => Number(e.step?.runCount) || 0));
    }
    const initialRcs = phase.stepEntries
      .filter((e) => e.idx < revIdx)
      .map((e) => Number(e.step?.runCount) || 0);
    const postReviewRcs = phase.stepEntries
      .filter((e) => e.idx > revIdx)
      .map((e) => Number(e.step?.runCount) || 0);
    const initialMax = initialRcs.length ? Math.max(0, ...initialRcs) : 0;
    const postMax = postReviewRcs.length ? Math.max(0, ...postReviewRcs) : 0;
    return initialMax + postMax;
  };

  return phases.map((phase, phaseIdx) => {
    const num = phaseIdx + 1;
    const round = computePhaseRound(phase);
    const activeEntry = !isCompletedRun ? phase.stepEntries.find((e) => e.idx === curIdx) || null : null;
    const isActive = Boolean(activeEntry);
    const allSkipped =
      phase.stepEntries.length > 0 && phase.stepEntries.every((e) => e.step?.status === 'skipped');
    const anyDoneOrPassed = phase.stepEntries.some(
      (e) => e.step?.status === 'done' || e.step?.status === 'passed',
    );
    const stepNames = phase.stepEntries.map((e) => e.step?.name || e.step?.id).filter(Boolean);
    const tooltip = activeEntry
      ? `当前步骤：${activeEntry.step?.name || activeEntry.step?.id}${stepNames.length > 1 ? `｜本阶段包含：${stepNames.join(' / ')}` : ''}`
      : stepNames.length > 0
        ? `包含步骤：${stepNames.join(' / ')}`
        : '工作流全部完成';

    if (isCompletedRun) {
      if (phase.phaseKind === 'complete') {
        return { key: phase.key, icon: '✓', label: '完成', cls: 'done', round, tooltip };
      }
      if (allSkipped || (round === 0 && !anyDoneOrPassed)) {
        return { key: phase.key, icon: '⏭', label: phase.baseLabel, cls: 'skipped', round: 0, tooltip };
      }
      const label = round > 1 ? `${phase.baseLabel}（${round}轮）` : phase.baseLabel;
      return { key: phase.key, icon: '✓', label, cls: 'done', round, tooltip };
    }

    if (isActive) {
      const curStep = activeEntry.step;
      const curRc = Number(curStep?.runCount) || 0;
      const hasStartedCurStep = isRunningNow || curRc > 0;
      let cls = 'current';
      let icon = String(num);
      if (isErrorRun || curStep?.status === 'error') {
        cls = 'error';
        icon = '!';
      } else if (isRunningNow) {
        cls = 'current';
        icon = '▶';
      } else if (phase.phaseKind === 'gate' && (isPausedRun || curStep?.status === 'paused')) {
        cls = 'paused';
        icon = '🚧';
      } else if (isPausedRun || curStep?.status === 'paused') {
        cls = 'paused';
        icon = '⏸';
      }

      let label = phase.baseLabel;
      if (phase.phaseKind === 'complete') {
        label = hasStartedCurStep ? '收尾中' : '完成';
      } else if (phase.phaseKind === 'gate') {
        label = '人工确认';
      } else if (hasStartedCurStep) {
        label = `${phase.baseLabel}中（第${Math.max(1, round)}轮）`;
      }
      return { key: phase.key, icon, label, cls, round, tooltip };
    }

    if (phase.phaseKind === 'complete') {
      return { key: phase.key, icon: String(num), label: '完成', cls: 'pending', round: 0, tooltip };
    }

    if (allSkipped) {
      return { key: phase.key, icon: '⏭', label: phase.baseLabel, cls: 'skipped', round: 0, tooltip };
    }

    if (round === 0 && !anyDoneOrPassed) {
      return { key: phase.key, icon: String(num), label: phase.baseLabel, cls: 'pending', round: 0, tooltip };
    }

    if (phase.isReview) {
      const reviewPassed =
        phase.stepEntries.some((e) => e.step?.status === 'passed') &&
        phase.stepEntries.every((e) => e.step?.status === 'passed' || e.step?.status === 'skipped');
      if (reviewPassed) {
        const label = round > 1 ? `${phase.baseLabel}（${round}轮）` : phase.baseLabel;
        return { key: phase.key, icon: '✓', label, cls: 'done', round, tooltip };
      }
      return {
        key: phase.key,
        icon: '↺',
        label: round > 0 ? `${phase.baseLabel}（${round}轮）` : phase.baseLabel,
        cls: 'looping',
        round,
        tooltip,
      };
    }

    const priorEntries = phase.stepEntries.filter((e) => e.idx < curIdx);
    const settledBehindCurrent =
      priorEntries.length > 0 &&
      priorEntries.some((e) => e.step?.status === 'done' || e.step?.status === 'passed') &&
      priorEntries.every((e) => ['done', 'passed', 'skipped'].includes(e.step?.status));
    if (settledBehindCurrent) {
      const label = round > 1 ? `${phase.baseLabel}（${round}轮）` : phase.baseLabel;
      return { key: phase.key, icon: '✓', label, cls: 'done', round, tooltip };
    }

    return {
      key: phase.key,
      icon: '↺',
      label: round > 0 ? `${phase.baseLabel}（${round}轮）` : phase.baseLabel,
      cls: 'looping',
      round,
      tooltip,
    };
  });
}

export function fmtDurationSec(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m >= 60) {
    const h = Math.floor(m / 60);
    return `${h}小时${m % 60}分`;
  }
  if (m > 0) return `${m}分${rem}秒`;
  return `${rem}秒`;
}

/**
 * Antigravity MCP Apps official surface detection:
 * A side pane (aux_pane) or inline view belongs to a conversation and advertises `message`
 * or `updateModelContext` in host capabilities; a global full-page view has neither.
 */
export function detectSidePaneSurface(hostCapabilities) {
  if (!hostCapabilities || typeof hostCapabilities !== 'object') return null;
  return Boolean(hostCapabilities.message || hostCapabilities.updateModelContext);
}

/**
 * Decides whether the permanent left task-list column should be rendered.
 * - In side pane (aux_pane) OR whenever viewport width < 1120px: ALWAYS hide the permanent left column
 *   so 100% of horizontal width serves the active task, exposing a 1-click topbar switcher instead.
 * - In wide full-page view (!isSidePane && viewportWidth >= 1120): show by default unless user collapsed it.
 */
export function resolveRunListLayout({
  isSidePane = null,
  viewportWidth = 1280,
  sidebarOverride = null,
} = {}) {
  const narrow = Number(viewportWidth || 0) < 1120;
  const compactSurface = isSidePane === true || narrow;
  if (compactSurface) {
    return {
      showSidebar: false,
      useDropdownSwitcher: true,
      canPinSidebar: false,
    };
  }
  const showSidebar = sidebarOverride !== 'hidden';
  return {
    showSidebar,
    useDropdownSwitcher: !showSidebar,
    canPinSidebar: true,
  };
}

function formatQuotaWindowLabel(mins) {
  const m = Number(mins) || 0;
  if (m <= 0) return '当前周期';
  if (m === 300) return '5小时周期';
  if (m === 1440) return '24小时周期';
  if (m === 10080) return '7天周期';
  if (m >= 1440 && m % 1440 === 0) return `${m / 1440}天周期`;
  if (m >= 60 && m % 60 === 0) return `${m / 60}小时周期`;
  return `${m}分钟周期`;
}

function formatQuotaResetCountdown(resetsAtMs, nowMs) {
  const ts = Number(resetsAtMs) || 0;
  if (ts <= 0) return { short: '', detail: '', clockText: '' };
  const diffMs = ts - nowMs;
  let clockText = '';
  try {
    const dt = new Date(ts);
    if (!Number.isNaN(dt.getTime())) {
      const mm = String(dt.getMonth() + 1).padStart(2, '0');
      const dd = String(dt.getDate()).padStart(2, '0');
      const hh = String(dt.getHours()).padStart(2, '0');
      const mi = String(dt.getMinutes()).padStart(2, '0');
      clockText = `${mm}/${dd} ${hh}:${mi}`;
    }
  } catch {
    clockText = '';
  }
  if (diffMs <= 0) {
    return { short: '即将重置', detail: '即将重置', clockText };
  }
  const d = Math.floor(diffMs / 86_400_000);
  const h = Math.floor((diffMs % 86_400_000) / 3_600_000);
  const min = Math.floor((diffMs % 3_600_000) / 60_000);
  if (d > 0) {
    return {
      short: h > 0 ? `${d}天${h}时` : `${d}天`,
      detail: `${d}天${h}小时${min}分`,
      clockText,
    };
  }
  if (h > 0) {
    return {
      short: min > 0 ? `${h}时${min}分` : `${h}时`,
      detail: `${h}小时${min}分`,
      clockText,
    };
  }
  const safeMin = Math.max(1, min);
  return {
    short: `${safeMin}分`,
    detail: `${safeMin}分钟`,
    clockText,
  };
}

function fmtQuotaPct(val) {
  const n = Number(val) || 0;
  return Number.isInteger(n) ? `${n}%` : `${n.toFixed(1)}%`;
}

/**
 * Pure browser-safe projection for the topbar Codex quota pill, hover tooltip,
 * and sidecar detail summary line.
 */
export function formatCodexQuotaView(
  quota,
  { codexAvailable = false, nowMs = Date.now(), refreshing = false } = {},
) {
  if (!quota || !quota.available) {
    if (!codexAvailable) return { visible: false };
    const isSyncing = Boolean(refreshing || quota?.refreshing);
    const errText = String(quota?.error || '').trim();
    return {
      visible: true,
      available: false,
      health: errText ? 'warning' : 'healthy',
      dotCls: isSyncing ? 'pulse' : errText ? 'warn' : '',
      pillText: isSyncing ? 'Codex 额度刷新中...' : 'Codex 额度',
      tooltip: errText
        ? `暂未拿到最新 Codex 额度（${errText}）\n点击重试刷新`
        : '点击查询当前 Codex 实时剩余额度与重置倒计时（无需打开桌面程序）',
      detailLine: errText ? `Codex 额度：暂不可用（${errText}）` : 'Codex 额度：点击顶栏胶囊即可拉取实时额度',
      toastText: errText ? `获取 Codex 额度失败：${errText}` : '暂未获取到 Codex 额度数据，请确认本机 Codex 已登录',
    };
  }

  const windows = [quota.primary, quota.secondary].filter(Boolean);
  if (windows.length === 0) return { visible: false };

  // Display the lowest-remaining (highest-utilization) window on the compact pill so a nearly-empty short window is never hidden!
  const headlineWin =
    windows.length > 1 && (windows[1].usedPercent ?? 0) > (windows[0].usedPercent ?? 0) ? windows[1] : windows[0];
  const headCd = formatQuotaResetCountdown(headlineWin.resetsAtMs, nowMs);
  const isSyncing = Boolean(refreshing || quota.refreshing);
  const dotCls = isSyncing
    ? 'pulse'
    : quota.health === 'critical'
      ? 'crit'
      : quota.health === 'warning'
        ? 'warn'
        : 'ok';

  const pillRemPct = fmtQuotaPct(headlineWin.remainingPercent);
  const pillUsedPct = fmtQuotaPct(headlineWin.usedPercent);
  const pillText = isSyncing
    ? `Codex 剩 ${pillRemPct} 刷新中...`
    : `Codex 剩 ${pillRemPct}${headCd.short ? ` · ${headCd.short}重置` : ''}`;

  const planTag = quota.planType ? quota.planType.toUpperCase() : 'Codex';
  const sourceTag =
    quota.source === 'app-server'
      ? quota.stale
        ? '缓存快照'
        : '实时同步'
      : '最近会话快照';

  const winLines = windows.map((w) => {
    const label = formatQuotaWindowLabel(w.windowDurationMins);
    const cd = formatQuotaResetCountdown(w.resetsAtMs, nowMs);
    const resetPart = cd.clockText
      ? ` ｜ 重置：${cd.clockText}${cd.detail && cd.detail !== '即将重置' ? `（还剩 ${cd.detail}）` : '（即将重置）'}`
      : cd.detail
        ? ` ｜ ${cd.detail}`
        : '';
    return `${label}：剩余 ${fmtQuotaPct(w.remainingPercent)}（已用 ${fmtQuotaPct(w.usedPercent)}）${resetPart}`;
  });

  const extraLines = [];
  if (quota.credits?.balance) {
    extraLines.push(`额外积分余额：${quota.credits.balance}`);
  } else if (quota.credits?.unlimited) {
    extraLines.push('额外积分：无限额度');
  }
  if (quota.spendControlReached || quota.ordinaryUsageAllowed === false) {
    extraLines.push('⚠️ 当前已触达额度上限，等待重置或使用额外积分');
  }
  if (quota.error) {
    extraLines.push(`上次刷新提示：${quota.error}`);
  }

  const tooltip = [
    `Codex 额度（${planTag} · ${sourceTag}，无需打开桌面端）`,
    ...winLines,
    ...extraLines,
    '点击立即刷新最新额度',
  ].join('\n');

  const detailLine = [
    `Codex 额度（${planTag} · ${sourceTag}）：${winLines.join('；')}`,
    quota.credits?.balance ? `额外积分 ${quota.credits.balance}` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const headLabel = formatQuotaWindowLabel(headlineWin.windowDurationMins);
  const toastText = `已刷新 Codex 额度：${headLabel}剩余 ${pillRemPct}（已用 ${pillUsedPct}）${
    headCd.detail ? (headCd.detail === '即将重置' ? '，即将重置' : `，${headCd.detail}后重置`) : ''
  }`;

  return {
    visible: true,
    available: true,
    health: quota.health || 'healthy',
    dotCls,
    pillText,
    tooltip,
    detailLine,
    toastText,
  };
}
