import {
  normalizeCodexServiceTier,
  formatCodexServiceTierLabel,
  formatCodexModelDisplay,
  workspacePathsEqual,
} from '../../paths.mjs';
import { parseReviewHubJson } from '../../prompts.mjs';
import { redactRawSessionUuids } from '../live-and-blind.mjs';
import { classifyReviewIssuesForFocus, resolveHistoryReviewFocus } from './roles-and-sidebar.mjs';

// =============================================================================
// Model/Host Safe Projections, Verified Handoff & Closing Audit Summary
// =============================================================================

/**
 * Projects raw run summaries for UI/MCP payloads while stripping internal `_bound*SessionIds`
 * (zero raw sessionId UUID leak in summaryOnly/model outputs!) and computing clean booleans
 * indicating whether each run is bound to the caller's current conversation.
 */
export function projectRunSummariesForHost(rawSummaries = [], currentConversationId = null) {
  const convId = String(currentConversationId || '').trim();
  return (Array.isArray(rawSummaries) ? rawSummaries : []).map((s) => {
    const boundIds = Array.isArray(s?._boundSessionIds) ? s._boundSessionIds : [];
    const primaryIds = Array.isArray(s?._boundPrimarySessionIds) ? s._boundPrimarySessionIds : [];
    const copy = { ...s };
    delete copy._boundSessionIds;
    delete copy._boundPrimarySessionIds;
    if (typeof copy.statusMessage === 'string' && copy.statusMessage) {
      copy.statusMessage = redactRawSessionUuids(copy.statusMessage);
    }
    copy.boundToCurrentConv = Boolean(convId && boundIds.includes(convId));
    copy.boundPrimaryToCurrentConv = Boolean(convId && primaryIds.includes(convId));
    return copy;
  });
}

/**
 * Resolves the default selected run ID for either a conversation-attached surface (side pane)
 * or a global full-page view:
 * 1. Explicit `selectedRunId` wins when `selectionSource === 'user'` (or no host conversation is present).
 * 2. When `currentConversationId` is provided (side pane / conversation tool):
 *    - Prefer an actively `running` run bound to this conversation (primary first, then any bound).
 *    - Otherwise, if the UI is already viewing a run bound to THIS conversation (e.g. a run that just
 *      transitioned `running -> completed` right in front of the user), stay on it instead of yanking
 *      the screen back to an older abandoned/interrupted run on the next poll!
 *    - Otherwise (fresh open / switched conversation), prefer the newest primary-bound run -> newest
 *      any-bound run (summaries are sorted newest-first by `updatedAtMs`).
 *    - If NO run is bound to `currentConversationId`, returns `resolvedRunId: null` with
 *      `noBoundRunForCurrentConv: true` so the side pane does not silently show an unrelated chat's run.
 * 3. When `currentConversationId` is absent (global full-page view), defaults to the newest run.
 */
export function resolveDefaultRunIdForConversation(
  rawSummaries = [],
  { selectedRunId = null, currentConversationId = null, selectionSource = 'user' } = {},
) {
  const list = Array.isArray(rawSummaries) ? rawSummaries : [];
  const convId = String(currentConversationId || '').trim();
  const honorExplicitSelection = selectionSource !== 'auto' || !convId;
  if (honorExplicitSelection && selectedRunId && list.some((r) => r.id === selectedRunId)) {
    return { resolvedRunId: selectedRunId, noBoundRunForCurrentConv: false };
  }
  if (convId) {
    const isBound = (r) =>
      (Array.isArray(r?._boundSessionIds) && r._boundSessionIds.includes(convId)) ||
      Boolean(r?.boundToCurrentConv);
    const isPrimary = (r) =>
      (Array.isArray(r?._boundPrimarySessionIds) && r._boundPrimarySessionIds.includes(convId)) ||
      Boolean(r?.boundPrimaryToCurrentConv);
    const bound = list.filter(isBound);
    if (bound.length > 0) {
      const runningPick =
        bound.find((r) => isPrimary(r) && r.status === 'running') ||
        bound.find((r) => r.status === 'running');
      if (runningPick) {
        return { resolvedRunId: runningPick.id, noBoundRunForCurrentConv: false };
      }
      if (selectedRunId) {
        const currentBound = bound.find((r) => r.id === selectedRunId);
        if (currentBound) {
          return { resolvedRunId: currentBound.id, noBoundRunForCurrentConv: false };
        }
      }
      const pick = bound.find((r) => isPrimary(r)) || bound[0];
      return { resolvedRunId: pick.id, noBoundRunForCurrentConv: false };
    }
    return { resolvedRunId: null, noBoundRunForCurrentConv: true };
  }
  return {
    resolvedRunId: list[0]?.id || null,
    noBoundRunForCurrentConv: false,
  };
}

/**
 * Filters active conversation pickers for `review_hub_inspect` (model context budget):
 * Always pins `currentConversationId` first (if present), then keeps only entries matching
 * `workspacePath` (or newest entries when no workspace is bound), capped cleanly to `limit`
 * so unrelated cross-project conversations never bloat the calling agent's context window.
 */
export function selectInspectConversations(
  conversations = [],
  { workspacePath = '', currentConversationId = null, limit = 6 } = {},
) {
  const list = Array.isArray(conversations) ? conversations : [];
  const cap = Math.max(0, Math.floor(Number(limit) || 0));
  if (cap === 0 || list.length === 0) return [];
  const hostId = String(currentConversationId || '').trim();
  const ws = String(workspacePath || '').trim();

  const out = [];
  const seen = new Set();
  const push = (item) => {
    if (!item?.id || seen.has(item.id) || out.length >= cap) return;
    seen.add(item.id);
    out.push(item);
  };

  if (hostId) {
    const hostItem = list.find((c) => c?.id === hostId);
    if (hostItem) push(hostItem);
  }

  if (!ws) {
    for (const item of list) {
      push(item);
      if (out.length >= cap) break;
    }
    return out;
  }

  const matchesWorkspace = (item) => {
    const paths = [
      ...(Array.isArray(item?.workspacePaths) ? item.workspacePaths : []),
      item?.cwd || '',
    ].filter(Boolean);
    return paths.some((p) => workspacePathsEqual(p, ws));
  };

  for (const item of list) {
    if (matchesWorkspace(item)) {
      push(item);
      if (out.length >= cap) break;
    }
  }
  return out;
}

export function serializeRunSummaryForInspect(run) {
  if (!run) return null;
  const steps = Array.isArray(run.steps) ? run.steps : [];
  const curIdx = Math.min(run.currentStepIndex || 0, Math.max(0, steps.length));
  const doneSteps =
    run.status === 'completed'
      ? steps.length
      : run.status === 'idle'
        ? 0
        : Math.min(curIdx + 1, steps.length);
  return {
    id: run.id,
    version: Math.max(1, Number(run.version) || 1),
    title: run.title || '',
    status: run.status || 'idle',
    progress: `${doneSteps}/${steps.length}`,
    currentStepName: steps[curIdx]?.name || (run.status === 'completed' ? '已完成' : ''),
    workspacePath: run.workspacePath || '',
  };
}

const COMPACT_PRESET_SUMMARIES = Object.freeze({
  design_led_full: '【高危重审】设计双审(仅P0/补丁最多复审1次)→D定稿交A→A落地→代码双审→D定调A改(↺)→回D结案',
  design_ready_impl: '【中档双审】跳过设计审：A按定稿落地→代码双审→D定调A改(↺)→回D结案',
  d_triage_code_review: '【高危/中档 · 已有代码】代码双审→D评估定调→A按指令改码(↺)→回D结案',
  fast_code_review: '【中档单对话】已有代码双审→本对话核实改码(↺)→结案（不分离D/A）',
  impl_quick_review: '【常规轻量 · 未写代码】直接落地→本地机检→1位AgY快审(0 Codex,上限2轮)→修真缺陷(↺)→结案',
  quick_single_review: '【常规轻量 · 已有代码】1位AgY快审(0 Codex,仅拦P0/P1真缺陷,上限2轮)→主责修复(↺)→结案',
  prose_dual_review: '【文案/设计稿双审】双只读评审→主责修订(↺)→结案（不跑代码耦合表）',
  sample_gated_batch: '【打样闸门批量】方案与样张双审→D出样张→人工确认闸门→A批量落地→双审闭环',
});

/**
 * Single authoritative on-demand payload builder for `review_hub_inspect`:
 * - Default call returns ONLY the lean core bundle needed for 95% of workflow drafts (~2.5KB)
 *   plus crystal-clear `onDemandHints` explaining exact parameters to expand omitted sections.
 * - Optional `include` (`conversations` | `models` | `runs`) and `runId` expand heavier sections strictly on demand.
 */
export function buildInspectPayload({
  currentConversationId = null,
  workspacePath = '',
  sidecarOnline = false,
  codexAvailable = false,
  preReviewCheckCommand = '',
  preReviewCheckSource = 'none',
  riskAssessment = null,
  recommendedReviewerDefaults = null,
  presets = [],
  recentDocs = [],
  runs = [],
  agyConversations = [],
  codexSessions = [],
  agyModels = [],
  codexModels = [],
  include = [],
  runId = '',
} = {}) {
  const incSet = new Set(Array.isArray(include) ? include.map((s) => String(s || '').trim().toLowerCase()) : []);
  const wantConversations = incSet.has('conversations');
  const wantModels = incSet.has('models');
  const wantAllRuns = incSet.has('runs');
  const detailRunId = String(runId || '').trim();
  const ws = String(workspacePath || '').trim();

  const compactRisk = riskAssessment
    ? {
        tier: riskAssessment.tier || 'unknown',
        allowSingleReviewer: Boolean(riskAssessment.allowSingleReviewer),
        recommendedPresetId: riskAssessment.recommendedPresetId || null,
        summary: riskAssessment.summary || '',
      }
    : null;

  const compactDocs = (Array.isArray(recentDocs) ? recentDocs : [])
    .slice(0, 8)
    .map((d) => {
      if (typeof d === 'string') return d;
      if (!d?.path) return '';
      const tag = d.source === 'dirty' ? 'dirty' : d.isProposal ? 'proposal' : 'recent';
      return `${d.path} (${tag})`;
    })
    .filter(Boolean);

  const compactPresets = (Array.isArray(presets) ? presets : []).map((p) => ({
    id: p.id,
    summary: COMPACT_PRESET_SUMMARIES[p.id] || p.description || p.name || p.id,
  }));

  const allRuns = Array.isArray(runs) ? runs : [];
  const unfinishedRuns = allRuns.filter((r) => r && r.status !== 'completed');
  const completedCount = allRuns.length - unfinishedRuns.length;
  const scopedActiveRuns = ws
    ? [
        ...unfinishedRuns.filter((r) => r.workspacePath && workspacePathsEqual(r.workspacePath, ws)),
        ...unfinishedRuns.filter((r) => !r.workspacePath || !workspacePathsEqual(r.workspacePath, ws)),
      ]
    : unfinishedRuns;

  const payload = {
    currentConversationId: currentConversationId || null,
    workspacePath: ws,
    sidecarOnline: Boolean(sidecarOnline),
    codexAvailable: Boolean(codexAvailable),
    preReviewCheckCommand: preReviewCheckCommand || '',
    preReviewCheckSource: preReviewCheckSource || 'none',
    riskAssessment: compactRisk,
    riskTierPolicy:
      '三档选型：①【高危重审】riskAssessment.tier==="high"或涉及共享状态/存读档/权限安全/核心引擎→必选双盲预设(design_led_full/d_triage_code_review)；②【中档双审】设计已定仅需代码双审→选design_ready_impl/fast_code_review；③【常规轻量】局部UI/独立小功能/文案配置/单点修复→必选单AgY快审(impl_quick_review/quick_single_review，0 Codex上限2轮)，严禁小活儿惯性开8步design_led_full；rationale开头须标明档位及理由。',
    recommendedReviewerDefaults: recommendedReviewerDefaults || {
      agy: { model: agyModels?.[0]?.id || 'gemini-4-neon-xhigh' },
      codex: {
        model: codexModels?.[0]?.slug || 'gpt-6.3-astra',
        effort: codexModels?.[0]?.highestEffort || codexModels?.[0]?.defaultEffort || 'ultra',
      },
      policy:
        '严禁凭旧记忆硬写过时版本号！请优先省略 model/effort（由总控台自动采用上方最新可用模型）或直接选用最新型号；评审槽位严禁自行填 high / medium / low，除非用户要求降档并传 allowLowerReviewerEffort=true。',
    },
    recentDocs: compactDocs,
    presets: compactPresets,
  };

  if (wantAllRuns) {
    payload.runs = allRuns.slice(0, 10).map((r) => serializeRunSummaryForInspect(r));
  } else {
    payload.activeRuns = scopedActiveRuns.slice(0, 5).map((r) => serializeRunSummaryForInspect(r));
    if (completedCount > 0) {
      payload.completedRunCount = completedCount;
    }
  }

  if (detailRunId) {
    const target = allRuns.find((r) => r?.id === detailRunId) || null;
    if (target) {
      payload.runDetail = serializeRunForModel(target);
    } else {
      payload.runDetailError = `未找到工单 ${detailRunId}`;
    }
  }

  if (wantConversations) {
    payload.agyConversations = selectInspectConversations(agyConversations, {
      workspacePath: ws,
      currentConversationId,
      limit: 6,
    }).map((c) => ({
      id: c.id,
      title: c.title,
      cwd: c.cwd || '',
      contextPct: c.context?.available ? c.context.pct : null,
      contextHealth: c.context?.health || null,
    }));
    payload.codexSessions = selectInspectConversations(codexSessions, {
      workspacePath: ws,
      limit: 5,
    }).map((c) => ({
      id: c.id,
      title: c.title,
      cwd: c.cwd || '',
      contextPct: c.context?.available ? c.context.pct : null,
      contextHealth: c.context?.health || null,
    }));
  }

  if (wantModels) {
    payload.agyModels = (Array.isArray(agyModels) ? agyModels : []).map((m) => (typeof m === 'string' ? m : m.id)).filter(Boolean);
    payload.codexModels = (Array.isArray(codexModels) ? codexModels : []).slice(0, 8).map((m) => ({
      slug: m.slug,
      highestEffort: m.highestEffort || m.defaultEffort || 'ultra',
      serviceTiers: Array.isArray(m.serviceTiers) ? m.serviceTiers.map((t) => (typeof t === 'string' ? t : t.id)).filter(Boolean) : [],
    }));
  }

  const hints = {};
  if (!wantConversations) {
    hints.conversations = '建单通常仅绑定 currentConversationId（其余选 new）；若需绑定其他已有 AgY/Codex 对话，传 include:["conversations"]';
  }
  if (!wantModels) {
    hints.models = '默认直接用 recommendedReviewerDefaults 即可；若需换模型或查 Codex serviceTiers 极速档，传 include:["models"]';
  }
  if (!wantAllRuns && !detailRunId) {
    hints.runs = '默认仅列未结案工单摘要；查含已完成的近期工单传 include:["runs"]，修改某张工单前查其完整步骤传 runId:"rh-..."';
  } else if (!detailRunId) {
    hints.runDetail = '修改某张工单前如需查看完整步骤/槽位/不变量，传 runId:"rh-..."';
  }
  if (Object.keys(hints).length > 0) {
    payload.onDemandHints = hints;
  }

  return payload;
}

export function serializeRunForModel(run) {
  if (!run) return null;
  const steps = Array.isArray(run.steps) ? run.steps : [];
  const curIdx = Math.min(run.currentStepIndex || 0, Math.max(0, steps.length));
  return {
    id: run.id,
    version: Math.max(1, Number(run.version) || 1),
    title: run.title || '',
    status: run.status || 'idle',
    currentStepIndex: curIdx,
    totalSteps: steps.length,
    currentStepName: steps[curIdx]?.name || (run.status === 'completed' ? '已完成' : ''),
    stepsOutline: steps.map((s, i) => ({
      index: i,
      id: s.id,
      name: s.name,
      kind: s.kind,
      writePolicy: s.writePolicy,
      triageMode: s.triageMode || null,
      delegateTargetStepId: s.delegateTargetStepId || null,
      participants: s.participants || [],
      status: s.status || 'pending',
      onPass: s.onPass || 'next',
      loopTargetStepId: s.loopTargetStepId || null,
    })),
    participantsOutline: Object.values(run.participants || {}).map((p) => ({
      id: p.id,
      label: p.label,
      provider: p.provider,
      model: p.model,
      effort: p.effort || '',
      serviceTier: p.provider === 'codex' ? normalizeCodexServiceTier(p.serviceTier) : '',
      defaultWritePolicy: p.defaultWritePolicy,
      bound: Boolean(p.sessionId),
    })),
    invariants: Array.isArray(run.invariants) ? run.invariants : [],
  };
}

export function formatRunOutline(run) {
  const proj = serializeRunForModel(run);
  if (!proj) return '';
  const lines = [];
  lines.push(`工单：${proj.title} (${proj.id}) | 版本：v${proj.version} | 状态：${proj.status} | 阶段数：${proj.totalSteps}`);
  if (run.rationale) lines.push(`编排说明：${run.rationale}`);
  lines.push('参与槽位：');
  for (const p of proj.participantsOutline) {
    const sess = p.bound ? '已绑定对话' : '新建干净会话';
    const tierLabel = p.provider === 'codex' ? formatCodexServiceTierLabel(p.serviceTier) : '';
    const extraMeta = [p.effort, tierLabel].filter(Boolean).join(' · ');
    lines.push(`- [${p.id}] ${p.label}：${p.provider.toUpperCase()} (${p.model}${extraMeta ? ' ' + extraMeta : ''}, ${sess})`);
  }
  lines.push('阶段流水线：');
  proj.stepsOutline.forEach((s, i) => {
    const cur = i === proj.currentStepIndex ? '👉 ' : '   ';
    const loopTag = s.loopTargetStepId ? ` ↺回到 ${s.loopTargetStepId}` : '';
    const passTag = s.kind === 'parallel_review' ? ` [通过→${s.onPass}]` : '';
    const triageTag = s.kind === 'triage' && s.triageMode ? `/${s.triageMode}` : '';
    const who = s.participants.length ? s.participants.join('+') : '人工确认';
    lines.push(`${cur}${i + 1}. [${s.kind}${triageTag}/${s.writePolicy}] ${s.name} (${s.id}) → ${who}${passTag}${loopTag}`);
  });
  return lines.join('\n');
}

/**
 * Single verified handoff material extractor (R2-4):
 * Reads EXCLUSIVELY from committed `run.history` (ZERO private chat `readParticipantLatestReply` scraping!).
 */
export function getVerifiedRunHandoffMaterial(run, { forRole = 'reviewer', pid = '', oldPct = 0, reason = '换新会话接班' } = {}) {
  const history = Array.isArray(run?.history) ? run.history : [];
  const lines = [];
  lines.push(`总控台已为当前角色开启全新干净会话接班（原因：${reason}${oldPct ? `，原水位 ${Number(oldPct).toFixed(1)}%` : ''}）。以下为本工单已核验并提交的权威历史摘要（不含任何未公开私聊）：`);

  if (forRole === 'reviewer') {
    const lastRev = [...history].reverse().find((h) => h.kind === 'parallel_review');
    const mine = pid ? (lastRev?.reviewers || []).find((r) => r.participantId === pid) : null;
    if (mine) {
      lines.push(`- **本槽位上轮结论**：\`${mine.verdict}\`（补丁风险：\`${mine.patchRisk || 'none'}\`）`);
      if (mine.summary) lines.push(`- **上轮总结**：${mine.summary}`);
      for (const iss of (mine.issues || []).slice(0, 12)) {
        const refs = Array.isArray(iss.file_refs) && iss.file_refs.length ? ` (${iss.file_refs.slice(0, 3).join(', ')})` : '';
        lines.push(`  - [${iss.id} ${iss.severity}] ${iss.title}${refs}`);
      }
    } else if (lastRev?.summary) {
      lines.push(`- **上轮评审摘要**：${lastRev.summary}`);
    }
    const lastTriage = [...history].reverse().find((h) => h.kind === 'triage');
    if (lastTriage?.summary) {
      lines.push(`- **上轮负责方裁决总结**：${lastTriage.summary}`);
    }
  } else {
    const recentWork = history
      .filter((h) => h.kind === 'execute' || h.kind === 'triage' || h.kind === 'designer_escalation')
      .slice(-2);
    for (const h of recentWork) {
      lines.push(`- **前序阶段「${h.stepName}」总结**：${h.summary || '已完成'}`);
      if (h.parsed?.anti_patch_self_check?.notes) {
        lines.push(`  - 落点与验证：${h.parsed.anti_patch_self_check.notes}`);
      }
      if (h.kind === 'designer_escalation' && Array.isArray(h.parsed?.fix_directives) && h.parsed.fix_directives.length > 0) {
        lines.push(`  - 设计统筹返修指令：${h.parsed.fix_directives.join('；')}`);
      }
    }
  }

  if (lines.length === 1) {
    lines.push('- 本工单尚无历史记录，请直接依据最新冻结文档与工作区源码独立执行。');
  }
  return lines.join('\n');
}

export function buildReviewerSessionHandoffDigest(rawReply, oldSessionId, oldPct) {
  const header = `原评审会话 \`${String(oldSessionId || '').slice(0, 8)}\` 上下文已达 ${Number(oldPct || 0).toFixed(1)}%，总控台已为你开启全新干净会话接班：`;
  if (!rawReply || !String(rawReply).trim()) return `${header}\n- 请直接按最新冻结文档与源码独立评审。`;
  const { parsed, parseOk } = parseReviewHubJson(rawReply);
  if (parseOk && parsed) {
    const lines = [header];
    if (parsed.verdict) lines.push(`- **上轮结论**：\`${parsed.verdict}\`（补丁风险：\`${parsed.patch_risk || 'none'}\`）`);
    if (parsed.summary) lines.push(`- **上轮总结**：${parsed.summary}`);
    for (const iss of (parsed.issues || []).slice(0, 10)) {
      lines.push(`  - [${iss.id || '?'} ${iss.severity || ''}] ${iss.title || ''}`);
    }
    return lines.join('\n');
  }
  return `${header}\n\n${String(rawReply).trim().slice(-1200)}`;
}

/**
 * Single authoritative resolver for the triage receipt belonging to a re-review of `reviewStepId`:
 * Returns the latest `triage` entry that occurred STRICTLY AFTER a prior `parallel_review` entry
 * of the SAME `reviewStepId` (and only when `iteration > 1`), preventing stale design-phase
 * `prior-triage-summary.json` from leaking into code-review Round 1.
 */
export function findPriorTriageForReviewStep(
  run,
  reviewStepId,
  iteration = 1,
  { beforeHistorySeq = null } = {},
) {
  if ((Number(iteration) || 1) <= 1 || !reviewStepId) return null;
  const fullHistory = Array.isArray(run?.history) ? run.history : [];
  let endExclusive = fullHistory.length;
  if (typeof beforeHistorySeq === 'number' && Number.isFinite(beforeHistorySeq)) {
    const idx = fullHistory.findIndex((h) => Number(h?.seq) === beforeHistorySeq);
    if (idx >= 0) endExclusive = idx;
  }
  let lastSameReviewIdx = -1;
  for (let i = endExclusive - 1; i >= 0; i--) {
    if (fullHistory[i]?.kind === 'parallel_review' && fullHistory[i]?.stepId === reviewStepId) {
      lastSameReviewIdx = i;
      break;
    }
  }
  if (lastSameReviewIdx < 0) return null;
  for (let i = endExclusive - 1; i > lastSameReviewIdx; i--) {
    if (fullHistory[i]?.kind === 'triage' && fullHistory[i]?.parsed) {
      return fullHistory[i];
    }
  }
  return null;
}

/**
 * Single authoritative technical handoff extractor (dual-audience split):
 * Keeps user-facing chat replies clean plain language while feeding structured technical details
 * (`anti_patch_self_check.notes`, `review_focus_hints`, `sample_outputs`, `fix_directives`)
 * from the latest committed `execute` / `triage` / `designer_escalation` JSON receipt to downstream steps.
 */
export function extractUpstreamTechnicalHandoff(run) {
  const history = Array.isArray(run?.history) ? run.history : [];
  let latestWork = null;
  let latestWorkIdx = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    const h = history[i];
    if (
      h &&
      (h.kind === 'execute' ||
        h.kind === 'triage' ||
        h.kind === 'designer_escalation' ||
        (h.kind === 'pre_review_check' && !h.passed))
    ) {
      latestWork = h;
      latestWorkIdx = i;
      break;
    }
  }
  if (!latestWork) return null;
  if (latestWork.kind === 'pre_review_check') {
    const tail = String(latestWork.outputTail || '').trim();
    return {
      stepId: latestWork.stepId || '',
      stepName: latestWork.stepName || '送审前机检',
      kind: 'pre_review_check',
      participantLabel: '本地机检闸门',
      iteration: Number(latestWork.iteration) || 1,
      summary: latestWork.summary || `送审前机检未通过（退出码 ${latestWork.exitCode ?? 1}）`,
      antiPatchNotes: '',
      reviewFocusHints: [],
      sampleOutputs: [],
      fixDirectives: [
        `先修复本地机检命令 \`${latestWork.command || ''}\` 的报错（退出码 ${latestWork.exitCode ?? 1}）并重新跑通，随后自动重入评审`,
      ],
      replyText: tail ? `失败命令：${latestWork.command || ''}\n\n\`\`\`text\n${tail}\n\`\`\`` : '',
    };
  }

  const parsed = latestWork.parsed && typeof latestWork.parsed === 'object' ? latestWork.parsed : null;
  const trimList = (arr, limit = 8) =>
    Array.isArray(arr)
      ? arr
          .map((s) => String(s || '').trim())
          .filter(Boolean)
          .slice(0, limit)
      : [];

  let antiPatchNotes = String(parsed?.anti_patch_self_check?.notes || '').trim();
  let reviewFocusHints = trimList(parsed?.review_focus_hints, 8);
  let sampleOutputs = trimList(parsed?.sample_outputs, 8);
  const fixDirectives = trimList(parsed?.fix_directives, 12);

  // If latestWork was a `designer_escalation` (`proceed_next`) right after an `execute` on the same step,
  // carry over the preceding `execute`'s technical landing notes / hints / sample outputs if not restated.
  if (latestWork.kind === 'designer_escalation') {
    for (let i = latestWorkIdx - 1; i >= 0; i--) {
      const h = history[i];
      if (h?.kind === 'execute' && h.stepId === latestWork.stepId) {
        const ep = h.parsed && typeof h.parsed === 'object' ? h.parsed : null;
        if (!antiPatchNotes) antiPatchNotes = String(ep?.anti_patch_self_check?.notes || '').trim();
        if (reviewFocusHints.length === 0) reviewFocusHints = trimList(ep?.review_focus_hints, 8);
        if (sampleOutputs.length === 0) sampleOutputs = trimList(ep?.sample_outputs, 8);
        break;
      }
    }
  }

  return {
    stepId: latestWork.stepId || '',
    stepName: latestWork.stepName || '',
    kind: latestWork.kind || '',
    participantLabel: latestWork.participantLabel || latestWork.participantId || '',
    iteration: Number(latestWork.iteration) || 1,
    summary: String(parsed?.summary || latestWork.summary || '').trim(),
    antiPatchNotes,
    reviewFocusHints,
    sampleOutputs,
    fixDirectives,
    replyText: String(latestWork.replyText || '').trim(),
  };
}

export function formatUpstreamTechnicalHandoffMarkdown(handoff) {
  if (!handoff) return '';
  const hasStructuredTech = Boolean(
    handoff.antiPatchNotes ||
      handoff.reviewFocusHints?.length > 0 ||
      handoff.sampleOutputs?.length > 0 ||
      handoff.fixDirectives?.length > 0,
  );
  if (!hasStructuredTech) {
    return handoff.replyText || handoff.summary || '';
  }

  const lines = [];
  const headerMeta = [
    handoff.stepName ? `阶段「${handoff.stepName}」` : '',
    handoff.participantLabel ? `执行方：${handoff.participantLabel}` : '',
    handoff.iteration > 1 ? `第 ${handoff.iteration} 轮` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  if (headerMeta) lines.push(`- **来源**：${headerMeta}`);
  if (handoff.summary) lines.push(`- **阶段结论摘要**：${handoff.summary}`);
  if (handoff.antiPatchNotes) {
    lines.push(`- **技术改动落点与验证详情（机器回执）**：${handoff.antiPatchNotes}`);
  }
  if (handoff.fixDirectives?.length > 0) {
    lines.push('- **上游裁决 / 返修指令**：');
    for (const d of handoff.fixDirectives) lines.push(`  - ${d}`);
  }
  if (handoff.reviewFocusHints?.length > 0) {
    lines.push('- **作者自报高风险接缝 / 重点核查提示（`review_focus_hints`）**：');
    for (const h of handoff.reviewFocusHints) lines.push(`  - ${h}`);
  }
  if (handoff.sampleOutputs?.length > 0) {
    lines.push('- **上游实跑 / 代表样张（`sample_outputs`）**：');
    handoff.sampleOutputs.forEach((s, idx) => {
      lines.push(`  ${idx + 1}. ${s}`);
    });
  }
  if (handoff.replyText) {
    const trimmedReply = handoff.replyText.slice(0, 1500);
    if (trimmedReply !== handoff.summary) {
      lines.push('');
      lines.push('### 上游自然语言说明摘录');
      lines.push(trimmedReply);
    }
  }
  return lines.join('\n');
}

/**
 * 0-token single-file closing audit summary Markdown generator (ZERO raw session UUIDs!).
 * Automatically written to `<runArtifactsDir>/closing-audit-summary.md` when a run completes.
 */
export function buildClosingAuditSummaryMarkdown(run) {
  if (!run || typeof run !== 'object') return '';
  const lines = [];
  const steps = Array.isArray(run.steps) ? run.steps : [];
  const history = Array.isArray(run.history) ? run.history : [];
  const participants = Object.values(run.participants || {});

  lines.push(`# 工单结案审计摘要：${run.title || run.id}`);
  lines.push('');
  lines.push(`- **工单 ID**：\`${run.id || ''}\``);
  lines.push(`- **状态**：\`${run.status || 'completed'}\` · **阶段数**：${steps.length} · **记录轮次**：${history.length}`);
  if (run.workspacePath) {
    lines.push(`- **工作区**：\`${String(run.workspacePath).replace(/\\/g, '/')}\``);
  }
  if (run.createdAt || run.updatedAt) {
    lines.push(`- **时间**：创建 ${run.createdAt || '—'} · 结案 ${run.updatedAt || new Date().toISOString()}`);
  }
  if (participants.length > 0) {
    lines.push('- **参与槽位**：');
    for (const p of participants) {
      const modelStr = formatCodexModelDisplay(p);
      lines.push(`  - \`${p.id}\` ${p.label || p.id}：${String(p.provider || '').toUpperCase()} · \`${modelStr}\``);
    }
  }

  if (run.goal) {
    lines.push('');
    lines.push('## 目标与需求摘要');
    lines.push('');
    lines.push(String(run.goal).trim());
  }

  if (Array.isArray(run.invariants) && run.invariants.length > 0) {
    lines.push('');
    lines.push('## 锁定架构不变量');
    lines.push('');
    run.invariants.forEach((inv, idx) => {
      lines.push(`${idx + 1}. ${inv}`);
    });
  }

  if (Array.isArray(run.userDecisions) && run.userDecisions.length > 0) {
    lines.push('');
    lines.push('## 人工拍板与补充意见');
    lines.push('');
    for (const d of run.userDecisions) {
      lines.push(`- [${d.at || ''}] **${d.stepName || d.stepId || '阶段'}**：${d.note || ''}`);
    }
  }

  if (run.lastImpact) {
    const imp = run.lastImpact;
    const untracked = Array.isArray(imp.untrackedFiles) ? imp.untrackedFiles : [];
    lines.push('');
    lines.push('## 最终代码变更与耦合概览');
    lines.push('');
    lines.push(
      `- **分支**：\`${imp.branch || 'unknown'}\` · **变更文件数**：${(imp.changedFiles || []).length}${untracked.length > 0 ? `（含新增未跟踪文件 ${untracked.length} 个）` : ''}`,
    );
    if (untracked.length > 0) {
      const preview = untracked
        .slice(0, 20)
        .map((uf) => `\`${uf.path}\`${typeof uf.lines === 'number' ? `(${uf.lines}行)` : ''}`)
        .join('、');
      lines.push(`- **新增未跟踪文件**：${preview}${untracked.length > 20 ? ` 等共 ${untracked.length} 个` : ''}`);
    }
    if (Array.isArray(imp.touchedDomains) && imp.touchedDomains.length > 0) {
      lines.push(
        `- **波及系统域**：${imp.touchedDomains.map((d) => `域 \`${d.id}\` ${d.title || ''}（${(d.files || []).length}文件）`).join('、')}`,
      );
    }
    if (Array.isArray(imp.touchedHubs) && imp.touchedHubs.length > 0) {
      lines.push(
        `- **命中横切枢纽**：${imp.touchedHubs.map((h) => `${h.title || h.id}（${(h.hitModules || []).join(', ')}）`).join('、')}`,
      );
    }
  }

  lines.push('');
  lines.push('## 全流程逐轮审计轨迹');
  if (history.length === 0) {
    lines.push('');
    lines.push('- （暂无执行历史记录）');
  } else {
    for (const h of history) {
      lines.push('');
      const iterTag = h.iteration ? ` · 第 ${h.iteration} 轮` : '';
      const whoTag = h.participantLabel ? ` · ${h.participantLabel}` : '';
      lines.push(`### #${h.seq || '?'} ${h.stepName || h.stepId || h.kind}（\`${h.kind}\`${iterTag}${whoTag}）`);
      if (h.completedAt) lines.push(`- **完成时间**：${h.completedAt}`);

      if (h.kind === 'parallel_review' && Array.isArray(h.reviewers)) {
        const revFocus = resolveHistoryReviewFocus(run, h);
        for (const r of h.reviewers) {
          const carriedTag = r.carriedPass ? `（沿用第 ${r.carriedFromIteration || 1} 轮通过）` : '';
          const cls = classifyReviewIssuesForFocus(r.issues || [], revFocus);
          const blk = Array.isArray(r.issues) && r.issues.length > 0 ? cls.blockingCount : r.blockingCount || 0;
          const advTag = cls.advisoryP1Count > 0 ? ` · 重点提醒 ${cls.advisoryP1Count}` : '';
          const p2Tag = cls.p2Count > 0 ? ` · 非阻塞备忘 ${cls.p2Count}` : '';
          lines.push(
            `- **${r.label || r.participantId}**（\`${r.modelDisplay || r.provider || ''}\`）：结论 \`${r.verdict}\`${carriedTag} · 补丁风险 \`${r.patchRisk || 'none'}\` · ${revFocus === 'design' ? 'P0阻塞项' : '阻塞项'} ${blk}${advTag}${p2Tag}`,
          );
          if (r.summary) lines.push(`  - 总结：${r.summary}`);
          if (Array.isArray(r.verificationCoverage) && r.verificationCoverage.length > 0) {
            lines.push('  - 核验覆盖范围：');
            for (const cov of r.verificationCoverage) lines.push(`    - ${cov}`);
          }
          if (Array.isArray(r.issues) && r.issues.length > 0) {
            lines.push('  - 发现问题：');
            for (const iss of r.issues) {
              const refs = Array.isArray(iss.file_refs) && iss.file_refs.length ? ` (${iss.file_refs.join(', ')})` : '';
              const trig = iss.trigger_scenario ? `｜触发：${iss.trigger_scenario}` : '';
              lines.push(`    - [${iss.id} ${iss.severity}] ${iss.title}${refs}${trig}`);
            }
          }
          if (Array.isArray(r.designIdeas) && r.designIdeas.length > 0) {
            lines.push('  - 💡 补充设计思路（非阻塞参考）：');
            for (const idea of r.designIdeas) {
              lines.push(`    - ${idea}`);
            }
          }
        }
      } else if (h.kind === 'pre_review_check') {
        lines.push(`- **命令**：\`${h.command || ''}\` · **退出码**：\`${h.exitCode ?? 0}\``);
        if (h.summary) lines.push(`- **结论**：${h.summary}`);
      } else {
        if (h.summary) lines.push(`- **阶段总结**：${h.summary}`);
        const p = h.parsed && typeof h.parsed === 'object' ? h.parsed : null;
        if (p?.anti_patch_self_check) {
          const ap = p.anti_patch_self_check;
          lines.push(
            `- **反补丁自检**：唯一入口 \`${ap.single_entry_preserved}\` · 重复分支清净 \`${ap.duplicate_branches_cleaned}\`${ap.notes ? ` · ${ap.notes}` : ''}`,
          );
        }
        if (h.kind === 'triage' && Array.isArray(p?.dispositions) && p.dispositions.length > 0) {
          lines.push('- **裁决明细**：');
          for (const d of p.dispositions) {
            lines.push(`  - \`${d.issue_id}\` **${d.action}**：${d.reason || ''}`);
          }
        }
        if (Array.isArray(p?.fix_directives) && p.fix_directives.length > 0) {
          lines.push('- **下发返修指令**：');
          for (const fd of p.fix_directives) lines.push(`  - ${fd}`);
        }
        if (Array.isArray(p?.review_focus_hints) && p.review_focus_hints.length > 0) {
          lines.push('- **作者重点核查提示**：');
          for (const hint of p.review_focus_hints) lines.push(`  - ${hint}`);
        }
        if (Array.isArray(p?.sample_outputs) && p.sample_outputs.length > 0) {
          lines.push('- **代表样张摘录**：');
          p.sample_outputs.forEach((s, i) => lines.push(`  ${i + 1}. ${s}`));
        }
      }
    }
  }

  lines.push('');
  return lines.join('\n');
}
