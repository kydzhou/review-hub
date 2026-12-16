import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  DEFAULT_RUNTIME_PATHS,
  resolveRuntimePaths,
  readJsonSafe,
  listCodexModels,
  listAgyModels,
  normalizeWorkspacePath,
  resolveDefaultWorkspace,
  resolveConversationWorkspace,
} from './paths.mjs';
import { analyzeWorkspaceImpact, listRecentWorkspaceDocs } from './coupling.mjs';
import { resolvePreReviewCheckCommand } from './pre-review-check.mjs';
import { buildPresetWorkflow, listPresetSummaries } from './presets.mjs';
import {
  ReviewHubStore,
  applyRunPatch,
  hasLegacyReadonlyPrimarySlots,
  enforceHighestReviewerThinking,
  enforceMinReviewMaxLoops,
  buildInspectPayload,
  serializeRunForModel,
  formatRunOutline,
} from './engine.mjs';
import { isProcessAliveWithFingerprint } from './providers.mjs';
import { createHubStateHelpers } from './mcp/hub-state.mjs';
import { registerAppOnlyTools } from './mcp/app-tools.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const APP_URI = 'ui://review-hub/app.html';
const APP_MIME = 'text/html;profile=mcp-app';

const rp = resolveRuntimePaths(DEFAULT_RUNTIME_PATHS);
const store = new ReviewHubStore(rp);

const hubState = createHubStateHelpers({ pluginRoot: PLUGIN_ROOT, rp, store });
const {
  readUiHtml,
  getHostConvId,
  getSystemStatus,
  loadPickerOptions,
  buildHubState,
  formatReviewerThinkingUpgradeNotes,
} = hubState;

// Shared schema guidance constants — single authoritative wording reused by both propose & update tools!
const INVARIANTS_PARAM_DESC =
  '每步热注入的 3～5 条短句硬红线（压缩后仍持续生效，用于防跑偏与务实定级）。' +
  '写法要求：① 第 1 条必须写明当前项目的真实运行环境与非目标边界（如「单人本地桌面工具/单机游戏，非高并发多租户/恶意对抗服务，严禁为极端冷门竞态堆砌重型锁或复杂状态机」）；' +
  '② 其余 2～4 条只写跨阶段必须守住的架构、单一入口、数据兼容或不可触碰资产红线，每条精炼为 1 句短话（建议 ≤ 60 字，严禁写成段落小作文）；' +
  '③ 严禁把验收/测试命令清单（如 npm/pytest/跑测）、文档同步任务清单或零散功能/排期细目塞进不变量（这些应放在 goal、设计文档或阶段 instructions 中）。';

const PARTICIPANTS_PARAM_DESC =
  '参与槽位映射（省略则沿用模板最新默认）。请以 review_hub_inspect 返回的当前最新可用模型为准（严禁凭旧记忆硬写过时版本号），并行评审槽位默认必须使用最高思考强度（AgY xhigh / Codex ultra 或 max；严禁自行选用 high/medium/low），或直接省略 model/effort 由总控台自动采用最新旗舰最高档；Codex 槽位可按需传 serviceTier（"fast" / "ultrafast"）控制单个对话速度。';

const ALLOW_LOWER_REVIEWER_EFFORT_DESC =
  '默认 false：总控台自动把并行评审槽位拉齐至最高思考强度（AgY xhigh / Codex ultra 或 max）；仅当用户明确要求使用轻量或非最高思考强度评审时才传 true。';

const ALLOW_LOWER_REVIEW_MAX_LOOPS_DESC =
  '默认 false：总控台自动将并行评审与回环目标阶段的 maxLoops 拉齐到至少 5，避免收敛前被 2/3 次过早打断；仅当用户明确要求调低打回上限时才传 true。';

function formatReviewMaxLoopsUpgradeNotes(upgraded = []) {
  if (!Array.isArray(upgraded) || upgraded.length === 0) return [];
  return [
    '',
    `🔁 已按默认收敛策略自动拉齐评审/回环上限：${upgraded.map((u) => `${u.name}（${u.from} → ${u.to}）`).join('、')}（如需更低上限可在总控台界面手动调整或传 allowLowerReviewMaxLoops=true）。`,
  ];
}

// Shared participant & step Zod schemas — explicitly declaring `triageMode`, `delegateTargetStepId`, & Codex `serviceTier` (R2-45)!
const participantSchema = z.object({
  id: z.string().optional(),
  label: z.string().optional(),
  provider: z.enum(['agy', 'codex']),
  mode: z.enum(['existing', 'new']).optional(),
  sessionId: z
    .string()
    .nullable()
    .optional()
    .describe('已有会话 UUID；传 "self" 自动绑定当前发起对话；留空或 null 表示首次运行时新建干净会话'),
  title: z.string().optional(),
  model: z
    .string()
    .optional()
    .describe(
      '模型 ID。严禁凭旧记忆硬写过时版本号！请优先省略（由总控台自动采用当前本机最新可用模型），或直接选用 review_hub_inspect.recommendedReviewerDefaults / latestAvailable 中的最新可用模型；评审槽位（parallel_review 参与者）严禁选 *-high / *-medium / pro / flash 等非最高思考强度模型',
    ),
  effort: z
    .string()
    .optional()
    .describe(
      '仅 Codex 槽位有效。评审槽位严禁填 high / medium / low，默认必须填该模型的 highestEffort（如 ultra 或 max），或直接省略由总控台自动拉齐到最高档；非评审实施槽位可按需选用',
    ),
  serviceTier: z
    .string()
    .optional()
    .describe(
      '仅 Codex 槽位有效，按单个对话控制速度模式（绝不修改全局 config.toml）：不填或 "default" 沿用标准速度；"fast"（等价 "priority"）为 2x 快速档；"ultrafast" 为极速档（需所选模型支持，可传 review_hub_inspect({ include: ["models"] }) 核对 codexModels[].serviceTiers，额度消耗更高）',
    ),
  defaultWritePolicy: z
    .enum(['read-only', 'workspace-write'])
    .optional()
    .describe('主责/设计/实施槽位一律填 "workspace-write"（或省略走默认可写）；仅只读评审槽位填 "read-only"'),
});

const stepSchema = z.object({
  id: z.string().optional(),
  name: z.string(),
  kind: z.enum(['parallel_review', 'triage', 'execute', 'handoff', 'gate']),
  participants: z.array(z.string()).default([]),
  writePolicy: z
    .enum(['read-only', 'workspace-write'])
    .optional()
    .describe(
      '仅 parallel_review 和 gate 填 "read-only"；triage / execute / handoff 一律填 "workspace-write"（或省略走默认可写），切勿把派给已有主责对话的 handoff 填成 "read-only"',
    ),
  triageMode: z
    .enum(['direct_fix', 'delegate_to_execute'])
    .nullable()
    .optional()
    .describe('仅裁决阶段有效："direct_fix"（亲自修稿/改码）或 "delegate_to_execute"（评估定调并委托下游 execute 步）'),
  delegateTargetStepId: z
    .string()
    .nullable()
    .optional()
    .describe('当 triageMode="delegate_to_execute" 时指向下游 execute 阶段 ID'),
  focus: z.enum(['design', 'code', 'prose', 'general']).optional(),
  attachCoupling: z.boolean().optional(),
  instructions: z.string().optional(),
  onPass: z.string().optional().describe('仅评审阶段有效："next"、"complete" 或 "goto:<stepId>"'),
  loopTargetStepId: z.string().nullable().optional().describe('完成后回环跳回的阶段 ID'),
  maxLoops: z
    .number()
    .optional()
    .describe('评审阶段为最大连续打回次数、其他回环阶段为最大连续自动循环轮次（1~10，默认 5；评审阶段请省略或填 ≥5，切勿擅自缩成 2 或 3 导致过早打断）'),
  status: z.enum(['pending', 'running', 'passed', 'done', 'paused', 'skipped', 'error']).optional(),
  runCount: z.number().optional(),
});

const server = new McpServer(
  { name: 'review-hub', version: '2.1.0' },
  { capabilities: { tools: { listChanged: true }, resources: { listChanged: true } } },
);

server.registerResource(
  'Review Hub UI',
  APP_URI,
  {
    description: 'Cross-platform Antigravity & Codex composable workflow & dual-review control center.',
    mimeType: APP_MIME,
    _meta: { ui: { prefersBorder: false } },
  },
  async () => {
    const html = await readUiHtml();
    return {
      contents: [{ uri: APP_URI, mimeType: APP_MIME, text: html, _meta: { ui: { prefersBorder: false } } }],
    };
  },
);

// === Model-Callable Tool 1: Open UI (summaryOnly=true, zero private history leak!) ===
server.registerTool(
  'open_review_hub',
  {
    title: '双评审总控台',
    description:
      '打开 AgY 与 Codex 自由工作流双评审总控台，查看或启动待确认草案、实时查看运行动态与上下文容量、编辑阶段流水线与处理待拍板分歧。',
    inputSchema: z.object({
      runId: z.string().optional().describe('可选：直接聚焦打开指定工单 ID'),
    }),
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'global', title: '双评审总控台' },
          { type: 'aux_pane', title: '双评审总控台' },
        ],
      },
    },
  },
  async (args = {}, extra = {}) => {
    const currentConversationId = getHostConvId(extra);
    const state = await buildHubState({
      selectedRunId: args?.runId || null,
      selectionSource: args?.runId ? 'user' : 'auto',
      includePickers: false,
      summaryOnly: true,
      currentConversationId,
    });
    const summaryLines = [
      `双评审总控台：共 ${state.runs.length} 个工单 | 后台编排器：${state.system.sidecarOnline ? '就绪' : '未启用'} | Codex：${state.system.codexAvailable ? '就绪' : '未安装'}`,
    ];
    for (const r of state.runs.slice(0, 6)) {
      summaryLines.push(
        `- [${r.status}] ${r.title} (${r.id} v${r.version}) · 进度 ${Math.min(r.currentStepIndex + 1, r.totalSteps)}/${r.totalSteps}`,
      );
    }
    return {
      content: [{ type: 'text', text: summaryLines.join('\n') }],
      structuredContent: state,
    };
  },
);

// === Model-Callable Tool 2: Inspect environment (zero history / liveActivity leak!) ===
server.registerTool(
  'review_hub_inspect',
  {
    title: '探测总控台会话与工作流环境（按需精简输出）',
    description:
      '只读探测（按需精简输出）：默认仅返回建单核心包（当前对话 ID、工作区、送审前机检、风险评估与三档策略、recommendedReviewerDefaults、精简预设与近期文档、未结案工单摘要），单次调用即可直接建单；仅在确实需要时通过 include / runId 按需展开：include=["conversations"] 查可绑定的历史 AgY/Codex 对话与上下文占比、include=["models"] 查全量模型及 Codex serviceTiers 速度档、include=["runs"] 查含已完成的近期工单摘要，或传 runId 展开单张工单的完整步骤与槽位明细（修改既有工单前使用）。',
    inputSchema: z.object({
      workspacePath: z.string().optional().describe('可选：目标工作区绝对路径'),
      include: z
        .array(z.enum(['conversations', 'models', 'runs']))
        .optional()
        .describe(
          '可选按需展开模块：conversations（可绑定历史 AgY/Codex 对话与上下文占比）、models（全量模型列表与 Codex serviceTiers 速度档）、runs（含已完成的近期工单摘要）；常规建单无需传',
        ),
      runId: z
        .string()
        .optional()
        .describe('可选：指定单张工单 ID（如 rh-...），仅展开该工单的完整步骤、槽位与不变量明细供修改'),
    }),
  },
  async (args = {}, extra = {}) => {
    const currentConversationId = getHostConvId(extra);
    const includeList = Array.isArray(args?.include) ? args.include : [];
    const wantConversations = includeList.includes('conversations');
    const detailRunId = String(args?.runId || '').trim();
    // Single workspace priority shared with `buildHubState` and `store.createRun`: explicit -> verified host -> default (R1-1, R2-5)!
    const [hostWs, defaultWs] = await Promise.all([
      currentConversationId ? resolveConversationWorkspace(currentConversationId, rp).catch(() => '') : Promise.resolve(''),
      resolveDefaultWorkspace(rp),
    ]);
    const ws = normalizeWorkspacePath(args?.workspacePath || hostWs || defaultWs || '');

    // Fast path: skip scanning 50+ AgY/Codex history transcripts when caller doesn't need `conversations`!
    const [system, pickersOrLite, runs, impact, preCheckInfo] = await Promise.all([
      getSystemStatus(),
      wantConversations
        ? loadPickerOptions({
            withContexts: true,
            workspacePath: ws,
            currentConversationId,
            currentHostWorkspace: hostWs,
          })
        : Promise.all([
            listAgyModels(rp),
            listCodexModels(rp),
            ws ? listRecentWorkspaceDocs(ws, 8) : Promise.resolve([]),
          ]).then(([agyModels, codexModels, recentDocs]) => ({
            agyConversations: [],
            codexSessions: [],
            agyModels,
            codexModels,
            recentDocs,
            presets: listPresetSummaries({
              defaultAgyModel: agyModels[0]?.id || '',
              defaultCodexModel: codexModels[0]?.slug || '',
              defaultCodexEffort: codexModels[0]?.highestEffort || codexModels[0]?.defaultEffort || '',
            }),
          })),
      store.listRuns(),
      ws ? analyzeWorkspaceImpact(ws).catch(() => null) : Promise.resolve(null),
      resolvePreReviewCheckCommand({ workspacePath: ws }, rp).catch(() => ({ command: '', source: 'none' })),
    ]);

    const agyModels = pickersOrLite.agyModels || [];
    const codexModels = pickersOrLite.codexModels || [];
    const payload = buildInspectPayload({
      currentConversationId,
      workspacePath: ws,
      sidecarOnline: system.sidecarOnline,
      codexAvailable: system.codexAvailable,
      preReviewCheckCommand: preCheckInfo?.command || '',
      preReviewCheckSource: preCheckInfo?.source || 'none',
      riskAssessment: impact?.riskAssessment || null,
      recommendedReviewerDefaults: {
        agy: { model: agyModels[0]?.id || 'gemini-4-neon-xhigh' },
        codex: {
          model: codexModels[0]?.slug || 'gpt-6.3-astra',
          effort: codexModels[0]?.highestEffort || codexModels[0]?.defaultEffort || 'ultra',
        },
        latestAvailable: {
          agy: agyModels.slice(0, 4).map((m) => m.id).filter(Boolean),
          codex: codexModels
            .slice(0, 4)
            .map((m) => `${m.slug}(${m.highestEffort || m.defaultEffort || 'ultra'})`),
        },
        policy:
          '不要凭旧记忆写死过时模型版本号！请优先省略 model/effort（由总控台自动采用上方本机最新可用模型），或直接从 recommendedReviewerDefaults / latestAvailable 中选用最新型号；评审槽位严禁自行填 high / medium / low，除非用户明确要求降档并传 allowLowerReviewerEffort=true。',
      },
      presets:
        pickersOrLite.presets ||
        listPresetSummaries({
          defaultAgyModel: agyModels[0]?.id || '',
          defaultCodexModel: codexModels[0]?.slug || '',
          defaultCodexEffort: codexModels[0]?.highestEffort || codexModels[0]?.defaultEffort || '',
        }),
      recentDocs: pickersOrLite.recentDocs || [],
      runs,
      agyConversations: pickersOrLite.agyConversations || [],
      codexSessions: pickersOrLite.codexSessions || [],
      agyModels,
      codexModels,
      include: includeList,
      runId: detailRunId,
    });

    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    };
  },
);

// === Model-Callable Tool 3: Propose Draft Workflow (NEVER auto-executes!) ===
server.registerTool(
  'review_hub_propose_workflow',
  {
    title: '创建待启动工作流草案',
    description:
      '创建待启动工作流草案（draft），绝不自动执行。内置预设仅评审与人工闸门只读，D/A 全部可写并以显式 triageMode / delegateTargetStepId 区分职责；请严格按三档对号入座选型（高危/核心状态/跨多域必须双盲重审；设计已定选 design_ready_impl/fast_code_review；局部 UI、独立小功能、单点修复等常规改动必须主动选单 AgY 快审 impl_quick_review 或 quick_single_review，严禁小活儿惯性开 8 步 design_led_full），并在 rationale 开头写明「【高危重审】/【中档双审】/【常规轻量】」理由；并行评审槽位默认选用所选模型最高思考强度（单评委轻量流与设计评审 focus="design" 均允许 maxLoops=2，设计阶段仅 P0/补丁架构阻塞最多复审 1 次）；Codex 槽位可按需传 serviceTier（"fast"/"ultrafast"）控制单对话速度；invariants 须写 3～5 条一句话架构/边界硬红线（第 1 条声明真实运行环境与非目标边界）；涉及文案文风、UI 体感或大批量内容扩写优先选用 sample_gated_batch。',
    inputSchema: z.object({
      title: z.string().describe('工单标题'),
      goal: z.string().optional().describe('任务目标与范围说明'),
      rationale: z.string().optional().describe('向用户简述编排理由（开头须标明【高危重审】/【中档双审】/【常规轻量】及定级依据）'),
      presetId: z
        .enum([
          'design_led_full',
          'design_ready_impl',
          'd_triage_code_review',
          'fast_code_review',
          'impl_quick_review',
          'quick_single_review',
          'prose_dual_review',
          'sample_gated_batch',
        ])
        .optional(),
      workspacePath: z.string().optional(),
      extraDocPaths: z.array(z.string()).optional(),
      preReviewCheckCommand: z
        .string()
        .optional()
        .describe('可选：覆盖本工单送审前本地机检命令（如 "npm run check" 或 "pytest -q"）；留空则自动继承项目默认设置'),
      invariants: z.array(z.string()).optional().describe(INVARIANTS_PARAM_DESC),
      invariantsLocked: z.boolean().optional(),
      autoFlow: z.boolean().optional(),
      pauseOnContextHigh: z.boolean().optional().describe('默认 true，仅侧栏可见的 AgY 设计/主责 D 超阈值时暂停提醒手动 /compact。评审、分离实施 A 和后台 Codex 始终自动压缩，不触发此暂停'),
      contextWarnPct: z.number().optional(),
      reviewerAutoRotatePct: z.number().optional().describe('默认 0（不自动换新），可按需设 40~95'),
      implementerAutoRotatePct: z.number().optional().describe('默认 0（不自动换新），可按需设 40~95'),
      allowLowerReviewerEffort: z.boolean().optional().describe(ALLOW_LOWER_REVIEWER_EFFORT_DESC),
      allowLowerReviewMaxLoops: z.boolean().optional().describe(ALLOW_LOWER_REVIEW_MAX_LOOPS_DESC),
      participants: z.record(z.string(), participantSchema).optional().describe(PARTICIPANTS_PARAM_DESC),
      steps: z.array(stepSchema).optional(),
    }),
  },
  async (args, extra = {}) => {
    const currentConversationId = getHostConvId(extra);
    const currentConversationWorkspace = await resolveConversationWorkspace(currentConversationId, rp);
    let effectiveParticipants = args.participants;
    let effectiveStepsInput = args.steps;
    let upgradedReviewers = [];
    let upgradedMaxLoops = [];
    const isQuickSinglePreset = args.presetId === 'quick_single_review' || args.presetId === 'impl_quick_review';
    if (
      Array.isArray(args.steps) &&
      args.steps.length > 0 &&
      args.allowLowerReviewMaxLoops !== true &&
      !isQuickSinglePreset
    ) {
      const loopEnforced = enforceMinReviewMaxLoops(args.steps);
      effectiveStepsInput = loopEnforced.steps;
      upgradedMaxLoops = loopEnforced.upgraded;
    }
    const [agyModels, codexModels] = await Promise.all([
      listAgyModels(rp).catch(() => []),
      listCodexModels(rp).catch(() => []),
    ]);
    const defaultAgyModel = agyModels[0]?.id || '';
    const defaultCodexModel = codexModels[0]?.slug || '';
    const defaultCodexEffort = codexModels[0]?.highestEffort || codexModels[0]?.defaultEffort || '';
    if (args.participants && args.allowLowerReviewerEffort !== true) {
      const effectiveSteps =
        Array.isArray(effectiveStepsInput) && effectiveStepsInput.length > 0
          ? effectiveStepsInput
          : buildPresetWorkflow(args.presetId || 'design_led_full', {
              defaultAgyModel,
              defaultCodexModel,
              defaultCodexEffort,
            }).steps;
      const enforced = enforceHighestReviewerThinking(args.participants, effectiveSteps, {
        agyModels,
        codexModels,
      });
      effectiveParticipants = enforced.participants;
      upgradedReviewers = enforced.upgraded;
    }
    const {
      allowLowerReviewerEffort: _ignoreFlag,
      allowLowerReviewMaxLoops: _ignoreLoopsFlag,
      ...createArgs
    } = args;
    const effectiveWsForRisk = normalizeWorkspacePath(args.workspacePath || currentConversationWorkspace || '');
    const draftImpact = effectiveWsForRisk
      ? await analyzeWorkspaceImpact(effectiveWsForRisk).catch(() => null)
      : null;
    const run = await store.createRun(
      {
        ...createArgs,
        ...(draftImpact?.riskAssessment ? { riskAssessment: draftImpact.riskAssessment } : {}),
        ...(effectiveParticipants ? { participants: effectiveParticipants } : {}),
        ...(Array.isArray(effectiveStepsInput) ? { steps: effectiveStepsInput } : {}),
        createdBy: 'agent',
        invariantsLocked: args.invariantsLocked ?? Boolean(args.invariants?.length),
      },
      {
        currentConversationId,
        currentConversationWorkspace,
        defaultAgyModel,
        defaultCodexModel,
        defaultCodexEffort,
      },
    );
    const modelProj = serializeRunForModel(run);
    const olderCodexSlots = defaultCodexModel
      ? Object.values(run.participants || {})
          .filter((ep) => ep?.provider === 'codex' && ep.model && ep.model !== defaultCodexModel)
          .map((ep) => `${ep.label || ep.id}（${ep.model}）`)
      : [];
    const newerCodexModelTip =
      olderCodexSlots.length > 0
        ? [
            '',
            `💡 模型提醒：当前本机 Codex 最新推荐模型为 ${defaultCodexModel}，本草案中的 ${olderCodexSlots.join('、')} 选用的是其他/旧版型号（已尊重显式指定，未强制改写）；如需改用最新模型，可用 review_hub_update_workflow 或在总控台下拉框切换。`,
          ]
        : [];
    const upgradedNotes = [
      ...formatReviewerThinkingUpgradeNotes(upgradedReviewers),
      ...formatReviewMaxLoopsUpgradeNotes(upgradedMaxLoops),
      ...newerCodexModelTip,
    ];
    const readonlyPrimaryWarn = hasLegacyReadonlyPrimarySlots(run)
      ? [
          '',
          '⚠️ 注意：当前草案中有主责槽位或 triage/handoff 阶段被设成了只读（read-only）。若派发给已有可写 AgY 对话，运行到该阶段时会被零例外只读门禁拦停；如非刻意要求只读保护，请用 review_hub_update_workflow 将其改为 workspace-write（或省略 writePolicy 走默认可写）。',
        ]
      : [];
    return {
      content: [
        {
          type: 'text',
          text: [
            '已创建待启动工作流草案（未自动运行，等待用户在「双评审总控台」核对并点击「▶ 启动工作流」）：',
            '',
            formatRunOutline(run),
            ...upgradedNotes,
            ...readonlyPrimaryWarn,
          ].join('\n'),
        },
      ],
      structuredContent: { runId: run.id, version: run.version, status: run.status, run: modelProj },
    };
  },
);

// === Model-Callable Tool 4: Update Draft/Paused Workflow (enforces REQUIRED expectedVersion + legacy perm guard!) ===
server.registerTool(
  'review_hub_update_workflow',
  {
    title: '动态调整草案或暂停中工作流',
    description:
      '修改处于 draft / idle / paused_* 状态的工作流工单（严禁修改运行中工单，且不会静默提权历史只读槽位）。必须传 expectedVersion 防止并发覆盖（修改前如需查看完整步骤/槽位明细与最新 version，可先调 review_hub_inspect({ runId })）。传入 participants 时，并行评审槽位默认同样会自动拉齐到所选模型系列的最高思考强度（AgY xhigh / Codex ultra 或 max，严禁自行选 high，除非用户明确要求降档并传 allowLowerReviewerEffort=true）；Codex 槽位可按需传 serviceTier（"fast"/"ultrafast"）。',
    inputSchema: z.object({
      runId: z.string(),
      expectedVersion: z.number().int().min(1).describe('必填乐观并发版本号（从 review_hub_inspect / 上次返回读取）'),
      title: z.string().optional(),
      goal: z.string().optional(),
      rationale: z.string().optional(),
      extraDocPaths: z.array(z.string()).optional(),
      invariants: z.array(z.string()).optional().describe(INVARIANTS_PARAM_DESC),
      invariantsLocked: z.boolean().optional(),
      autoFlow: z.boolean().optional(),
      rotateReviewersNextTurn: z.boolean().optional(),
      pauseOnContextHigh: z.boolean().optional(),
      currentStepIndex: z.number().optional(),
      allowLowerReviewerEffort: z.boolean().optional().describe(ALLOW_LOWER_REVIEWER_EFFORT_DESC),
      allowLowerReviewMaxLoops: z.boolean().optional().describe(ALLOW_LOWER_REVIEW_MAX_LOOPS_DESC),
      participants: z.record(z.string(), participantSchema).optional().describe(PARTICIPANTS_PARAM_DESC),
      steps: z.array(stepSchema).optional(),
    }),
  },
  async (args, extra = {}) => {
    const currentConversationId = getHostConvId(extra);
    // Guard against structural edits while a live `run-<runId>.lock` (e.g. receipt repair) is active (R2-7)!
    const activeRunLock = await readJsonSafe(store.getRunLockPath(args.runId), null);
    if (activeRunLock?.pid) {
      const alive = await isProcessAliveWithFingerprint(activeRunLock).catch(() => ({ alive: true }));
      if (alive.alive) {
        throw new Error('工单当前正被后台执行或回执补录占用，请等待完成后再调整工作流');
      }
    }
    const shouldEnforceReviewers = Boolean(args.participants && args.allowLowerReviewerEffort !== true);
    const [agyModels, codexModels] = shouldEnforceReviewers
      ? await Promise.all([
          listAgyModels(rp).catch(() => []),
          listCodexModels(rp).catch(() => []),
        ])
      : [[], []];
    let upgradedReviewers = [];
    let upgradedMaxLoops = [];
    const updated = await store.mutateRun(
      args.runId,
      (cur) => {
        if (cur.status === 'running') {
          throw new Error('工单正在运行中，请先急停或等待暂停后再调整工作流');
        }
        const {
          allowLowerReviewerEffort: _ignoreFlag,
          allowLowerReviewMaxLoops: _ignoreLoopsFlag,
          ...patchArgs
        } = args;
        let upgradedLoopsThisMutation = [];
        if (Array.isArray(patchArgs.steps) && patchArgs.steps.length > 0 && args.allowLowerReviewMaxLoops !== true) {
          const loopEnforced = enforceMinReviewMaxLoops(patchArgs.steps);
          patchArgs.steps = loopEnforced.steps;
          upgradedLoopsThisMutation = loopEnforced.upgraded;
        }
        let upgradedThisMutation = [];
        if (shouldEnforceReviewers) {
          const effectiveSteps =
            Array.isArray(patchArgs.steps) && patchArgs.steps.length > 0 ? patchArgs.steps : cur.steps || [];
          const enforced = enforceHighestReviewerThinking(patchArgs.participants, effectiveSteps, {
            agyModels,
            codexModels,
          });
          patchArgs.participants = enforced.participants;
          upgradedThisMutation = enforced.upgraded;
        }
        upgradedReviewers = upgradedThisMutation;
        upgradedMaxLoops = upgradedLoopsThisMutation;
        return applyRunPatch(cur, patchArgs, {
          currentConversationId,
          isRunning: false,
          allowExplicitLegacyStopConfirm: false,
          logText: '🛠️ 对话已动态更新工作流编排（等待你点击继续执行）',
        });
      },
      {
        expectedVersion: args.expectedVersion,
        explicitLegacyPermissionUpgrade: false, // Model tool NEVER silently elevates legacy read-only D!
        validate: true,
      },
    );

    const modelProj = serializeRunForModel(updated);
    const upgradedNotes = [
      ...formatReviewerThinkingUpgradeNotes(upgradedReviewers),
      ...formatReviewMaxLoopsUpgradeNotes(upgradedMaxLoops),
    ];
    return {
      content: [
        {
          type: 'text',
          text: ['已更新工单编排（未自动运行）：', '', formatRunOutline(updated), ...upgradedNotes].join('\n'),
        },
      ],
      structuredContent: { runId: updated.id, version: updated.version, status: updated.status, run: modelProj },
    };
  },
);

// === App-Only UI Tools ===
registerAppOnlyTools(server, { rp, store, participantSchema, stepSchema, hubState });

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stdin.on('end', () => {
    const t = setTimeout(() => process.exit(0), 50);
    t.unref();
  });
}

main().catch((err) => {
  process.stderr.write(`[review-hub-mcp] fatal: ${err?.stack || err}\n`);
  process.exit(1);
});
