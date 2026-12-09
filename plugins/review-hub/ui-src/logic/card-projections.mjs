import { getLivePhaseMeta, fmtDurationSec } from './display-meta-and-phases.mjs';
import {
  resolvePrimaryOwnerParticipantId,
  classifyReviewIssuesForFocus,
  resolveHistoryReviewFocus,
} from '../../scripts/engine/routing/roles-and-sidebar.mjs';

export { classifyReviewIssuesForFocus, resolveHistoryReviewFocus };

// Pure participant card projections, gate preview extractor, and live activity view models.
// Zero DOM dependencies so Node tests can verify every invariant directly.

export function isLegacyStopUnverifiedRun(run) {
  if (!run || typeof run !== 'object') return false;
  return Boolean(
    run.legacyStopUnverified ||
      (run.status === 'paused_interrupted' &&
        !run.activeExecutionId &&
        !run.lastExecutionId &&
        run.legacyStopVerified !== true),
  );
}

export function getActiveStepParticipantIds(run, curStep) {
  if (!curStep) return [];
  const esc = run?.pendingDesignerEscalation;
  if (
    curStep.kind === 'execute' &&
    esc &&
    esc.stepId === curStep.id &&
    esc.designerPid &&
    run?.participants?.[esc.designerPid]
  ) {
    return [esc.designerPid];
  }
  return Array.isArray(curStep.participants) ? curStep.participants : [];
}

/**
 * Computes the compact, plain-Chinese conclusion tag + clickable summary for a participant card.
 * Reads EXCLUSIVELY from committed `run.history` (ZERO in-flight blind-review leakage!).
 */
export function getParticipantLatestConclusion(run, pid) {
  const history = Array.isArray(run?.history) ? run.history : [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const h = history[i];
    if (!h) continue;

    if (h.kind === 'parallel_review' && Array.isArray(h.reviewers)) {
      const mine = h.reviewers.find((r) => r?.participantId === pid);
      if (!mine) continue;
      const revFocus = resolveHistoryReviewFocus(run, h);
      const isDesignRev = revFocus === 'design';
      const issues = Array.isArray(mine.issues) ? mine.issues : [];
      const cls = classifyReviewIssuesForFocus(issues, revFocus);
      const blocking = cls.blockingCount;
      const advisoryP1 = cls.advisoryP1Count;
      const p2Count = cls.p2Count;
      let tagLabel = mine.carriedPass ? '✅ 沿用通过' : '✅ 已通过';
      let tagCls = 'healthy';
      if (!mine.parseOk) {
        tagLabel = '⚠️ 回执待核阅';
        tagCls = 'warning';
      } else if (mine.patchRisk === 'confirmed_patch') {
        const patchCount = blocking > 0 ? blocking : issues.length;
        tagLabel = patchCount > 0 ? `🚨 补丁风险 · ${patchCount} 项` : '🚨 补丁风险';
        tagCls = 'critical';
      } else if (mine.needsUserDecision || mine.verdict === 'needs_user_decision') {
        const askCount = blocking > 0 ? blocking : issues.length;
        tagLabel = askCount > 0 ? `🤔 需你拍板 · ${askCount} 项` : '🤔 需你拍板';
        tagCls = 'critical';
      } else if (blocking > 0) {
        tagLabel = isDesignRev ? `⚠️ ${blocking} 项 P0 阻塞` : `⚠️ ${blocking} 项阻塞`;
        tagCls = 'warning';
      } else if (isDesignRev && advisoryP1 > 0) {
        tagLabel = `✅ 通过 · ${advisoryP1} 项提醒`;
        tagCls = 'healthy';
      } else if (mine.verdict === 'issues_found') {
        tagLabel = '⚠️ 发现需修问题';
        tagCls = 'warning';
      }
      const designIdeas = Array.isArray(mine.designIdeas)
        ? mine.designIdeas.map((s) => String(s || '').trim()).filter(Boolean)
        : [];
      return {
        hasConclusion: true,
        tagLabel,
        tagCls,
        roundTitle: `${h.stepName || '并行评审'} · 第 ${h.iteration || 1} 轮`,
        at: h.completedAt || h.at || '',
        summary:
          mine.summary ||
          (mine.verdict === 'pass' || (isDesignRev && blocking === 0 && !mine.needsUserDecision)
            ? '本轮审查未发现阻塞问题。'
            : '本轮检出待处理项，点击右侧「更多」可看完整明细。'),
        issueCount: issues.length,
        blockingCount: blocking,
        advisoryP1Count: advisoryP1,
        p2Count,
        designIdeas,
      };
    }

    if (h.participantId === pid) {
      if (h.kind === 'triage') {
        const disps = Array.isArray(h.parsed?.dispositions) ? h.parsed.dispositions : [];
        let accept = 0;
        let reject = 0;
        let escalate = 0;
        for (const d of disps) {
          const act = String(d?.action || '').toUpperCase();
          if (act === 'ACCEPT_FIX' || act === 'ACCEPT_ALT') accept += 1;
          else if (act === 'REJECT') reject += 1;
          else if (act === 'ESCALATE_USER') escalate += 1;
        }
        const parts = [];
        if (accept > 0) parts.push(`采纳 ${accept}`);
        if (reject > 0) parts.push(`驳回 ${reject}`);
        if (escalate > 0) parts.push(`拍板 ${escalate}`);
        const tagLabel = parts.length > 0 ? `⚖️ ${parts.join(' · ')}` : '⚖️ 已完成裁决';
        const tagCls = escalate > 0 ? 'critical' : reject > 0 ? 'warning' : 'healthy';
        return {
          hasConclusion: true,
          tagLabel,
          tagCls,
          roundTitle: `${h.stepName || '独立裁决'} · 第 ${h.iteration || 1} 轮`,
          at: h.completedAt || h.at || '',
          summary: h.summary || '已完成本轮评审意见核实与裁决。',
          issueCount: disps.length,
          blockingCount: escalate,
        };
      }

      if (h.kind === 'execute') {
        const escalated = Boolean(h.escalatedToDesigner);
        const needUser = Boolean(h.parsed?.needs_user_decision);
        return {
          hasConclusion: true,
          tagLabel: escalated ? '📨 已转交设计核实' : needUser ? '🤔 待你确认' : '✓ 已落地完成',
          tagCls: escalated ? 'info' : needUser ? 'warning' : 'healthy',
          roundTitle: `${h.stepName || '执行落地'} · 第 ${h.iteration || 1} 轮`,
          at: h.completedAt || h.at || '',
          summary: h.summary || '已完成本阶段修改与验证。',
          issueCount: 0,
          blockingCount: 0,
        };
      }

      if (h.kind === 'designer_escalation') {
        const res = String(h.parsed?.resolution || '').trim();
        const tagLabel =
          res === 'proceed_next'
            ? '✓ 核实放行'
            : res === 'return_to_implementer'
              ? '↩ 退回实施'
              : '⏸ 需你拍板';
        const tagCls = res === 'proceed_next' ? 'healthy' : res === 'return_to_implementer' ? 'info' : 'warning';
        return {
          hasConclusion: true,
          tagLabel,
          tagCls,
          roundTitle: `${h.stepName || '执行落地'} · 设计统筹核实`,
          at: h.completedAt || h.at || '',
          summary: h.summary || '已完成对实施方上报问题的核实与定调。',
          issueCount: Array.isArray(h.parsed?.fix_directives) ? h.parsed.fix_directives.length : 0,
          blockingCount: res === 'escalate_user' ? 1 : 0,
        };
      }

      if (h.kind === 'handoff') {
        return {
          hasConclusion: true,
          tagLabel: '✓ 已结案汇报',
          tagCls: 'healthy',
          roundTitle: `${h.stepName || '收口回传'}`,
          at: h.completedAt || h.at || '',
          summary: h.summary || '已同步最终结果并汇报完成。',
          issueCount: 0,
          blockingCount: 0,
        };
      }
    }
  }

  return {
    hasConclusion: false,
    tagLabel: '暂无结论',
    tagCls: '',
    roundTitle: '',
    at: '',
    summary: '',
    issueCount: 0,
    blockingCount: 0,
  };
}

/**
 * Pure view-model extractor for an active Human Gate (`paused_gate`) card:
 * Pulls upstream summary, sample outputs (`sample_outputs`), reviewer summaries,
 * and the immediate previous actionable step (`prevStep`, skipping non-actionable `gate` steps)
 * so the user can inspect samples inline and either approve or send feedback back for revision.
 */
export function getLatestGatePreview(run) {
  if (!run || typeof run !== 'object') {
    return {
      summary: '',
      sampleOutputs: [],
      reviewFocusHints: [],
      reviewerSummaries: [],
      designIdeas: [],
      prevStep: null,
      prevStepRecipient: '',
    };
  }
  const steps = Array.isArray(run.steps) ? run.steps : [];
  const curIdx = Math.min(run.currentStepIndex || 0, Math.max(0, steps.length - 1));
  const primaryOwnerPid = resolvePrimaryOwnerParticipantId(run);

  // Prefer returning gate rejections to the primary owner (Designer D) instead of bypassing D straight to Implementer A!
  let prevStep = null;
  if (primaryOwnerPid) {
    for (let i = curIdx - 1; i >= 0; i -= 1) {
      const cand = steps[i];
      if (cand && cand.kind !== 'gate' && cand.kind !== 'parallel_review' && cand.participants?.includes(primaryOwnerPid)) {
        prevStep = cand;
        break;
      }
    }
  }
  if (!prevStep) {
    for (let i = curIdx - 1; i >= 0; i -= 1) {
      const cand = steps[i];
      if (cand && cand.kind !== 'gate' && cand.kind !== 'parallel_review') {
        prevStep = cand;
        break;
      }
    }
  }
  if (!prevStep) {
    for (let i = curIdx - 1; i >= 0; i -= 1) {
      if (steps[i] && steps[i].kind !== 'gate') {
        prevStep = steps[i];
        break;
      }
    }
  }
  const prevStepRecipient = prevStep
    ? (prevStep.participants || [])
        .map((pid) => run?.participants?.[pid]?.label || pid)
        .filter(Boolean)
        .join(' + ')
    : '';

  const history = Array.isArray(run.history) ? run.history : [];
  const trimList = (arr, limit = 6) =>
    Array.isArray(arr)
      ? arr
          .map((s) => String(s || '').trim())
          .filter(Boolean)
          .slice(0, limit)
      : [];

  let summary = '';
  let sampleOutputs = [];
  let reviewFocusHints = [];
  let reviewerSummaries = [];
  let designIdeas = [];

  for (let i = history.length - 1; i >= 0; i -= 1) {
    const h = history[i];
    if (!h) continue;
    if (!summary && h.summary) summary = String(h.summary).trim();
    if (sampleOutputs.length === 0 && Array.isArray(h.parsed?.sample_outputs)) {
      sampleOutputs = trimList(h.parsed.sample_outputs, 6);
    }
    if (reviewFocusHints.length === 0 && Array.isArray(h.parsed?.review_focus_hints)) {
      reviewFocusHints = trimList(h.parsed.review_focus_hints, 6);
    }
    if (reviewerSummaries.length === 0 && h.kind === 'parallel_review' && Array.isArray(h.reviewers)) {
      reviewerSummaries = h.reviewers
        .map((r) => ({
          label: r.label || r.participantId || '评审',
          verdict: r.verdict || '',
          summary: String(r.summary || '').trim(),
        }))
        .filter((x) => x.summary);
      for (const r of h.reviewers) {
        const list = Array.isArray(r?.designIdeas)
          ? r.designIdeas
          : Array.isArray(r?.design_ideas)
            ? r.design_ideas
            : [];
        const label = r.label || r.participantId || '评审';
        for (const rawIdea of list) {
          const text = String(rawIdea || '').trim();
          if (text) designIdeas.push({ label, idea: text });
        }
      }
    }
    if (summary && sampleOutputs.length > 0 && reviewerSummaries.length > 0) break;
  }

  return { summary, sampleOutputs, reviewFocusHints, reviewerSummaries, designIdeas, prevStep, prevStepRecipient };
}

/**
 * Computes the live status pill shown on a participant card (whether running, paused, or idle).
 */
export function getParticipantCardStatus(run, pid, { liveActivity = null, staleRunning = false, nowMs = Date.now() } = {}) {
  if (!run) return { label: '待命', cls: '', dotCls: '' };
  const curIdx = run.currentStepIndex || 0;
  const curStep = run.steps?.[curIdx] || null;
  const isInCurrentStep = getActiveStepParticipantIds(run, curStep).includes(pid);
  const isReviewStep = curStep?.kind === 'parallel_review';

  if (run.status === 'running' && !staleRunning) {
    if (!isInCurrentStep) {
      return { label: '待命', cls: '', dotCls: '' };
    }
    const info = liveActivity?.slots?.[pid] || null;
    const phase = info?.phase || 'running';
    const meta = getLivePhaseMeta(phase, { isReviewStep });
    const startedMs = info?.startedAtMs || 0;
    const elapsedSec =
      phase === 'submitted_waiting_peer' || phase === 'skipped_prior_pass' || phase === 'completed' || phase === 'failed'
        ? info?.elapsedSec || 0
        : startedMs > 0
          ? Math.max(info?.elapsedSec || 0, Math.floor((nowMs - startedMs) / 1000))
          : info?.elapsedSec || 0;
    const elapsedSuffix =
      elapsedSec > 0 && (phase === 'running' || phase === 'dispatching' || phase === 'retrying')
        ? ` ${fmtDurationSec(elapsedSec)}`
        : '';
    const dotCls =
      phase === 'submitted_waiting_peer' || phase === 'skipped_prior_pass' || phase === 'completed'
        ? 'ok'
        : phase === 'failed'
          ? 'crit'
          : phase === 'retrying'
            ? 'warn'
            : 'pulse';
    const inCurrentRound = [
      'dispatching',
      'running',
      'retrying',
      'submitted_waiting_peer',
      'skipped_prior_pass',
      'completed',
    ].includes(phase);
    return {
      label: `${meta.label}${elapsedSuffix}`,
      cls: meta.cls,
      dotCls,
      isSubmitted: phase === 'submitted_waiting_peer' || phase === 'skipped_prior_pass' || phase === 'completed',
      inCurrentRound,
    };
  }

  if (staleRunning && isInCurrentStep) {
    return { label: '⚠️ 后台中断', cls: 'critical', dotCls: 'crit', isSubmitted: false, inCurrentRound: false };
  }
  if (run.status === 'completed') {
    return { label: '已完成', cls: 'healthy', dotCls: 'ok', isSubmitted: false, inCurrentRound: false };
  }
  if (String(run.status || '').startsWith('paused') && isInCurrentStep) {
    return { label: '⏸ 暂停中', cls: 'warning', dotCls: 'warn', isSubmitted: false, inCurrentRound: false };
  }
  if (run.status === 'error' && isInCurrentStep) {
    return { label: '❌ 异常', cls: 'critical', dotCls: 'crit', isSubmitted: false, inCurrentRound: false };
  }
  return { label: '待命', cls: '', dotCls: '', isSubmitted: false, inCurrentRound: false };
}

/**
 * Pure right-column activity view model for each vertical participant row card.
 * Shows Fig-1-style live action telemetry when running (zero verdicts/conclusions during blind review!),
 * calm submitted notice when waiting on peer, or latest conclusion / standby hint when idle.
 */
export function getParticipantActivityView(
  run,
  pid,
  { liveActivity = null, staleRunning = false, nowMs = Date.now() } = {},
) {
  if (!run) {
    return { mode: 'idle', headline: '待命中', steps: [], elapsedLabel: '', summary: '', roundTitle: '', at: '' };
  }
  const curIdx = run.currentStepIndex || 0;
  const curStep = run.steps?.[curIdx] || null;
  const isInCurrentStep = getActiveStepParticipantIds(run, curStep).includes(pid);
  const isDesignerEscalationSlot = Boolean(
    curStep?.kind === 'execute' &&
      run.pendingDesignerEscalation?.stepId === curStep.id &&
      pid === (run.pendingDesignerEscalation.designerPid || 'designer'),
  );
  const isReviewStep = curStep?.kind === 'parallel_review';
  const conc = getParticipantLatestConclusion(run, pid);

  if (run.status === 'running' && !staleRunning && isInCurrentStep) {
    const info = liveActivity?.slots?.[pid] || null;
    const phase = info?.phase || 'running';
    const startedMs = info?.startedAtMs || 0;
    const elapsedSec =
      phase === 'submitted_waiting_peer' || phase === 'skipped_prior_pass' || phase === 'completed' || phase === 'failed'
        ? info?.elapsedSec || 0
        : startedMs > 0
          ? Math.max(info?.elapsedSec || 0, Math.floor((nowMs - startedMs) / 1000))
          : info?.elapsedSec || 0;
    const elapsedLabel = elapsedSec > 0 ? fmtDurationSec(elapsedSec) : '';
    const steps = Array.isArray(info?.recentActions) ? info.recentActions.slice(-5) : [];

    if (phase === 'skipped_prior_pass') {
      return {
        mode: 'submitted',
        phase,
        headline: '上轮已通过，本轮自动跳过复审',
        elapsedLabel: '',
        steps: [],
        toolCallCount: 0,
        summary: '',
        roundTitle: '',
        at: info?.at || '',
      };
    }

    if (phase === 'submitted_waiting_peer' || phase === 'completed') {
      const peerPids = Array.isArray(curStep?.participants) ? curStep.participants : [];
      const activeNonSkippedCount = isReviewStep
        ? peerPids.filter((otherPid) => liveActivity?.slots?.[otherPid]?.phase !== 'skipped_prior_pass').length
        : peerPids.length;
      const singleReviewerStep = isReviewStep && activeNonSkippedCount <= 1;
      return {
        mode: 'submitted',
        phase,
        headline:
          phase === 'submitted_waiting_peer'
            ? singleReviewerStep
              ? '本轮评审已交卷，正在整理结果'
              : '本轮已交卷，等待另一位评审完成'
            : '本阶段已完成',
        elapsedLabel,
        steps: [],
        toolCallCount: Math.max(Number(info?.toolCallCount) || 0, steps.length),
        summary: '',
        roundTitle: '',
        at: info?.at || '',
      };
    }

    if (phase === 'failed') {
      return {
        mode: 'failed',
        phase,
        headline: info?.summary || '本对话执行遇到异常',
        elapsedLabel,
        steps,
        toolCallCount: Number(info?.toolCallCount) || 0,
        summary: '',
        roundTitle: '',
        at: info?.at || '',
      };
    }

    const fallbackHeadline =
      phase === 'dispatching'
        ? isReviewStep
          ? '正在派发独立评审任务'
          : isDesignerEscalationSlot
            ? '正在转交设计统筹核实阻断'
            : '正在派发任务指令'
        : phase === 'retrying'
          ? info?.summary || '瞬时波动，正在自动重试'
          : isReviewStep
            ? '独立评审进行中'
            : isDesignerEscalationSlot
              ? '设计统筹核实实施阻断中'
              : '正在执行当前阶段';
    return {
      mode: 'live',
      phase,
      headline: info?.currentAction || fallbackHeadline,
      elapsedLabel,
      steps,
      toolCallCount: Number(info?.toolCallCount) || 0,
      summary: '',
      roundTitle: '',
      at: info?.at || '',
    };
  }

  if (staleRunning && isInCurrentStep) {
    return {
      mode: 'failed',
      phase: 'stale',
      headline: '后台编排器已中断，请点击上方「刷新核查」确认状态',
      elapsedLabel: '',
      steps: [],
      toolCallCount: 0,
      summary: '',
      roundTitle: '',
      at: '',
    };
  }

  if (conc.hasConclusion) {
    return {
      mode: 'summary',
      phase: 'done',
      headline: conc.roundTitle || '最近一轮结论',
      elapsedLabel: '',
      steps: [],
      toolCallCount: 0,
      summary: conc.summary || '',
      roundTitle: conc.roundTitle || '',
      at: conc.at || '',
    };
  }

  let idleHint = '待命中，轮到本角色时在此实时显示动作';
  if (run.status === 'error' && isInCurrentStep) {
    idleHint = '上轮执行遇到异常，点击上方「继续当前步」可重试';
  } else if (String(run.status || '').startsWith('paused') && isInCurrentStep) {
    idleHint = '已暂停，点击上方按钮可继续执行';
  } else if (run.status === 'running' && !isInCurrentStep) {
    idleHint = '本阶段待命中，轮到它时实时显示动作';
  }
  return {
    mode: 'idle',
    phase: 'idle',
    headline: idleHint,
    elapsedLabel: '',
    steps: [],
    toolCallCount: 0,
    summary: '',
    roundTitle: '',
    at: '',
  };
}
