import { z } from 'zod';
import {
  SAFE_CLEANUP_TASK_ID_RE,
  readJsonSafe,
  resolveSafeChildJsonPath,
  resolveDefaultWorkspace,
  resolveConversationWorkspace,
} from '../paths.mjs';
import { analyzeWorkspaceImpact, summarizeImpactForRun } from '../coupling.mjs';
import { DISPATCH_ACTIONS, applyRunPatch } from '../engine.mjs';
import { saveSoundNotifySettings, playNotificationSound } from '../sound-notify.mjs';
import { saveWorkspacePreReviewCheckCommand } from '../pre-review-check.mjs';
import {
  evaluateDirectChatEligibility,
  readParticipantChatHistory,
} from '../direct-chat.mjs';
import {
  scanCleanupCandidates,
  executeCleanup,
  retryCleanupTask,
  dismissCleanupTask,
  cleanupAgyConversationsSafely,
} from '../cleanup.mjs';

// =============================================================================
// App-Only UI Tools Registration (Zero reverse import of mcp-server.mjs)
// =============================================================================

export function registerAppOnlyTools(
  server,
  { rp, store, participantSchema, stepSchema, hubState },
) {
  const {
    getHostConvId,
    getSystemStatus,
    enqueueCommand,
    waitForCommandResult,
    buildHubState,
    rememberCustomModelsAndEfforts,
  } = hubState;

  server.registerTool(
    'app_get_state',
    {
      title: 'Refresh Review Hub state',
      description: 'Internal app-only conditional state poller with triple-identity check & independent live contexts.',
      inputSchema: z.object({
        selectedRunId: z.string().nullable().optional(),
        selectedRunVersion: z.number().nullable().optional(),
        selectionSource: z.enum(['auto', 'user']).optional(),
        includePickers: z.boolean().optional(),
        workspacePath: z.string().optional(),
        forceRefreshContexts: z.boolean().optional(),
        forceRefreshQuota: z.boolean().optional(),
        liveCursor: z
          .object({
            executionId: z.string().optional(),
            stepId: z.string().optional(),
            stepRunCount: z.number().optional(),
            bufferGeneration: z.number().optional(),
            seq: z.number().optional(),
          })
          .nullable()
          .optional(),
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args = {}, extra = {}) => {
      const state = await buildHubState({
        selectedRunId: args?.selectedRunId || null,
        selectedRunVersion: typeof args?.selectedRunVersion === 'number' ? args.selectedRunVersion : null,
        selectionSource: args?.selectionSource || 'user',
        includePickers: Boolean(args?.includePickers),
        // Forward raw `args?.workspacePath` so `buildHubState` enforces unified explicit -> host -> default priority (R1-1, R2-4)!
        workspacePath: args?.workspacePath || '',
        liveCursor: args?.liveCursor || null,
        forceRefreshContexts: Boolean(args?.forceRefreshContexts),
        forceRefreshQuota: Boolean(args?.forceRefreshQuota),
        currentConversationId: getHostConvId(extra),
      });
      return { content: [{ type: 'text', text: 'OK' }], structuredContent: state };
    },
  );

  server.registerTool(
    'app_create_run',
    {
      title: 'Create workflow run',
      description: 'Internal app-only tool to create a new composable workflow run from UI.',
      inputSchema: z.object({
        title: z.string(),
        goal: z.string().optional(),
        rationale: z.string().optional(),
        presetId: z.string().optional(),
        template: z.enum(['code', 'design', 'prose', 'custom']).optional(),
        workspacePath: z.string().optional(),
        extraDocPaths: z.array(z.string()).optional(),
        preReviewCheckCommand: z.string().optional(),
        autoFlow: z.boolean().optional(),
        rotateReviewersNextTurn: z.boolean().optional(),
        pauseOnContextHigh: z.boolean().optional(),
        contextWarnPct: z.number().optional(),
        reviewerAutoRotatePct: z.number().optional(),
        implementerAutoRotatePct: z.number().optional(),
        invariants: z.array(z.string()).optional(),
        invariantsLocked: z.boolean().optional(),
        participants: z.record(z.string(), participantSchema).optional(),
        steps: z.array(stepSchema).optional(),
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args, extra = {}) => {
      const currentConversationId = getHostConvId(extra);
      const currentConversationWorkspace = await resolveConversationWorkspace(currentConversationId, rp);
      const run = await store.createRun(
        { ...args, createdBy: 'ui' },
        { currentConversationId, currentConversationWorkspace },
      );
      await rememberCustomModelsAndEfforts(run.participants);
      const state = await buildHubState({
        selectedRunId: run.id,
        includePickers: true,
        workspacePath: run.workspacePath || (await resolveDefaultWorkspace(rp)),
        currentConversationId,
      });
      return { content: [{ type: 'text', text: `Created ${run.id}` }], structuredContent: state };
    },
  );

  server.registerTool(
    'app_update_run',
    {
      title: 'Update workflow run',
      description: 'Internal app-only versioned run editor (routes through orchestrator when online).',
      inputSchema: z.object({
        runId: z.string(),
        expectedVersion: z.number().optional(),
        title: z.string().optional(),
        goal: z.string().optional(),
        rationale: z.string().optional(),
        workspacePath: z.string().optional(),
        autoFlow: z.boolean().optional(),
        rotateReviewersNextTurn: z.boolean().optional(),
        pauseOnContextHigh: z.boolean().optional(),
        contextWarnPct: z.number().optional(),
        reviewerAutoRotatePct: z.number().optional(),
        implementerAutoRotatePct: z.number().optional(),
        invariants: z.array(z.string()).optional(),
        invariantsLocked: z.boolean().optional(),
        extraDocPaths: z.array(z.string()).optional(),
        preReviewCheckCommand: z.string().optional(),
        currentStepIndex: z.number().optional(),
        explicitLegacyPermissionUpgrade: z.boolean().optional(),
        explicitLegacyStopConfirm: z.boolean().optional(),
        participants: z.record(z.string(), participantSchema).optional(),
        steps: z.array(stepSchema).optional(),
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args, extra = {}) => {
      const currentConversationId = getHostConvId(extra);
      const system = await getSystemStatus();
      if (args.participants) await rememberCustomModelsAndEfforts(args.participants);

      if (system.sidecarOnline) {
        const cmdId = await enqueueCommand('update_run_patch', args.runId, {
          ...args,
          currentConversationId,
        });
        const res = await waitForCommandResult(cmdId, 6000);
        if (!res) throw new Error('后台编排器未在时限内确认更新，请刷新核对当前工单版本');
        if (!res.ok) throw new Error(res.error || '更新失败');
      } else {
        await store.mutateRun(
          args.runId,
          (cur) => applyRunPatch(cur, args, { currentConversationId, isRunning: false }),
          {
            expectedVersion: typeof args.expectedVersion === 'number' ? args.expectedVersion : null,
            explicitLegacyPermissionUpgrade: Boolean(args.explicitLegacyPermissionUpgrade),
            validate: Boolean(args.steps || args.participants),
          },
        );
      }

      const state = await buildHubState({
        selectedRunId: args.runId,
        includePickers: false,
        currentConversationId,
      });
      return { content: [{ type: 'text', text: 'Updated' }], structuredContent: state };
    },
  );

  server.registerTool(
    'app_delete_run',
    {
      title: 'Delete workflow run',
      description: 'Internal app-only safe single-run deletion sharing unified deletion eligibility & exclusive locks.',
      inputSchema: z.object({
        runId: z.string(),
        expectedVersion: z.number().int().min(1),
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args, extra = {}) => {
      const system = await getSystemStatus();
      if (system.sidecarOnline) {
        const cmdId = await enqueueCommand('delete_run', args.runId, { expectedVersion: args.expectedVersion });
        const res = await waitForCommandResult(cmdId, 6000);
        if (!res) throw new Error('后台编排器未在时限内确认删除结果，请刷新核对');
        if (!res.ok) throw new Error(res.reason || res.error || '删除失败');
      } else {
        const res = await store.deleteRunSafely(args.runId, {
          expectedVersion: args.expectedVersion,
          requireExpectedVersion: true,
          removeArtifacts: true,
          reason: 'delete',
        });
        if (!res.deleted) throw new Error(res.reason || '无法删除该工单');
      }
      const state = await buildHubState({
        selectedRunId: null,
        includePickers: false,
        currentConversationId: getHostConvId(extra),
      });
      return { content: [{ type: 'text', text: 'Deleted' }], structuredContent: state };
    },
  );

  async function dispatchAgyConversationCleanup({
    action,
    agyIds,
    currentConversationId = null,
    refreshCacheAfter = true,
  }) {
    if (!agyIds?.length) {
      return { ok: true, archivedCount: 0, deletedCount: 0, archivedIds: [], deletedIds: [], failedIds: [], protectedIds: [], warnings: [] };
    }
    if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
      return cleanupAgyConversationsSafely({
        store,
        action,
        agyIds,
        currentConversationId,
        runtimePaths: rp,
      });
    }

    const system = await getSystemStatus();
    if (!system.sidecarOnline) {
      return {
        ok: false,
        archivedCount: 0,
        deletedCount: 0,
        archivedIds: [],
        deletedIds: [],
        failedIds: [...agyIds],
        protectedIds: [],
        warnings: ['后台编排器未在线，工单与文件已清理，临时对话已记入可重试任务清单'],
      };
    }

    const cmdId = await enqueueCommand('cleanup_conversations', '__cleanup__', {
      action,
      agyIds,
      currentConversationId,
      refreshCacheAfter: refreshCacheAfter !== false,
    });
    const rec = await waitForCommandResult(cmdId, 5000);
    if (rec) {
      const failedIds = Array.isArray(rec.failedIds) ? rec.failedIds : [];
      return {
        ok: rec.ok !== false && failedIds.length === 0,
        ...(rec.error ? { error: String(rec.error) } : {}),
        archivedCount: Number(rec.archivedCount || 0),
        deletedCount: Number(rec.deletedCount || 0),
        archivedIds: Array.isArray(rec.archivedIds) ? rec.archivedIds : [],
        deletedIds: Array.isArray(rec.deletedIds) ? rec.deletedIds : [],
        failedIds,
        protectedIds: Array.isArray(rec.protectedIds) ? rec.protectedIds : [],
        warnings: Array.isArray(rec.warnings) ? rec.warnings : [],
      };
    }
    // Never falsely drop timed-out items (R1-6, R2-24): keep in retry queue with `unconfirmedCmdId` so retry checks result first!
    return {
      ok: false,
      archivedCount: 0,
      deletedCount: 0,
      archivedIds: [],
      deletedIds: [],
      failedIds: [...agyIds],
      protectedIds: [],
      unconfirmedCmdId: cmdId,
      warnings: ['后台清理回执超时（尚未确认结果），已保留在待重试任务清单中；稍后重试将先核对原指令结果'],
    };
  }

  server.registerTool(
    'app_cleanup_preview',
    {
      title: 'Preview cleanup candidates',
      description: 'Internal app-only cleanup scanner returning runs, managed orphans, caches, and pending retry tasks.',
      inputSchema: z.object({ workspacePath: z.string().optional() }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args = {}, extra = {}) => {
      const preview = await scanCleanupCandidates({
        store,
        workspacePath: args?.workspacePath || (await resolveDefaultWorkspace(rp)),
        currentConversationId: getHostConvId(extra),
        runtimePaths: rp,
      });
      return { content: [{ type: 'text', text: JSON.stringify(preview.totals) }], structuredContent: preview };
    },
  );

  server.registerTool(
    'app_cleanup_execute',
    {
      title: 'Execute one-click cleanup',
      description: 'Internal app-only cleanup executor operating strictly on 3 explicit preview-confirmed target lists & run versions.',
      inputSchema: z.object({
        workspacePath: z.string().optional(),
        runIds: z.array(z.string()).default([]),
        runVersions: z.record(z.string(), z.number().int().min(1)).optional(),
        runTargets: z.array(z.object({ runId: z.string(), expectedVersion: z.number().int().min(1) })).optional(),
        orphanPaths: z.array(z.string()).optional(),
        conversationAction: z.enum(['archive', 'delete', 'none']).default('delete'),
        cleanTestCaches: z.boolean().default(false),
        selectedCachePaths: z.array(z.string()).optional(),
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args = {}, extra = {}) => {
      const currentConversationId = getHostConvId(extra);
      const ws = args?.workspacePath || (await resolveDefaultWorkspace(rp));
      const report = await executeCleanup({
        store,
        workspacePath: ws,
        runIds: args.runIds || [],
        runVersions: args.runVersions || null,
        runTargets: args.runTargets || null,
        orphanPaths: Array.isArray(args.orphanPaths) ? args.orphanPaths : [],
        conversationAction: args.conversationAction || 'delete',
        cleanTestCaches: Boolean(args.cleanTestCaches),
        selectedCachePaths: Array.isArray(args.selectedCachePaths) ? args.selectedCachePaths : [],
        currentConversationId,
        dispatchConversationCleanup: dispatchAgyConversationCleanup,
        runtimePaths: rp,
      });
      const hub = await buildHubState({
        selectedRunId: null,
        includePickers: true,
        workspacePath: ws,
        currentConversationId,
      });
      return { content: [{ type: 'text', text: JSON.stringify(report) }], structuredContent: { hub, report } };
    },
  );

  server.registerTool(
    'app_cleanup_retry_task',
    {
      title: 'Retry pending cleanup task',
      description: 'Internal app-only tool to retry a failed cleanup task after re-checking Option A & live runs.',
      inputSchema: z.object({ taskId: z.string().regex(SAFE_CLEANUP_TASK_ID_RE) }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args, extra = {}) => {
      const currentConversationId = getHostConvId(extra);
      const system = await getSystemStatus();
      let result;
      if (system.sidecarOnline) {
        const cmdId = await enqueueCommand('retry_cleanup_task', '__cleanup__', {
          taskId: args.taskId,
          currentConversationId,
        });
        const rec = await waitForCommandResult(cmdId, 8000);
        if (!rec) throw new Error('后台编排器未在时限内返回重试清理结果，请稍后刷新核对');
        if (!rec.ok) throw new Error(rec.error || '重试清理失败');
        result = rec.result;
      } else {
        result = await retryCleanupTask({
          taskId: args.taskId,
          store,
          currentConversationId,
          runtimePaths: rp,
        });
      }
      const hub = await buildHubState({ selectedRunId: null, includePickers: false, currentConversationId });
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: { hub, result } };
    },
  );

  server.registerTool(
    'app_cleanup_dismiss_task',
    {
      title: 'Dismiss pending cleanup task',
      description: 'Internal app-only tool to dismiss a stuck pending cleanup task while strictly preserving remaining conversations.',
      inputSchema: z.object({ taskId: z.string().regex(SAFE_CLEANUP_TASK_ID_RE) }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args, extra = {}) => {
      const currentConversationId = getHostConvId(extra);
      const system = await getSystemStatus();
      let result;
      if (system.sidecarOnline) {
        const cmdId = await enqueueCommand('dismiss_cleanup_task', '__cleanup__', {
          taskId: args.taskId,
        });
        const rec = await waitForCommandResult(cmdId, 8000);
        if (!rec) throw new Error('后台编排器未在时限内确认放弃结果，请稍后刷新核对');
        if (!rec.ok) throw new Error(rec.error || '放弃清理任务失败');
        result = rec.result;
      } else {
        result = await dismissCleanupTask({
          taskId: args.taskId,
          store,
          runtimePaths: rp,
        });
      }
      const hub = await buildHubState({ selectedRunId: null, includePickers: false, currentConversationId });
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: { hub, result } };
    },
  );

  server.registerTool(
    'app_analyze_impact',
    {
      title: 'Analyze workspace coupling impact',
      description: 'Internal app-only tool to run 0-token git diff + AST coupling preview via versioned commit.',
      inputSchema: z.object({ runId: z.string() }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args, extra = {}) => {
      const system = await getSystemStatus();
      let markdown = '';
      if (system.sidecarOnline) {
        const cmdId = await enqueueCommand('analyze_impact_patch', args.runId, {});
        const rec = await waitForCommandResult(cmdId, 8000);
        if (!rec) throw new Error('后台编排器未在时限内返回耦合扫描结果，请刷新重试');
        if (!rec.ok) throw new Error(rec.error || '耦合扫描失败');
        markdown = rec.markdown || '';
      } else {
        const cur = await store.getRun(args.runId);
        if (!cur) throw new Error(`工单不存在: ${args.runId}`);
        const impact = await analyzeWorkspaceImpact(cur.workspacePath);
        markdown = impact.markdown;
        await store.mutateRun(args.runId, (r) => {
          r.lastImpact = summarizeImpactForRun(impact);
        });
      }
      const state = await buildHubState({
        selectedRunId: args.runId,
        includePickers: false,
        currentConversationId: getHostConvId(extra),
      });
      return { content: [{ type: 'text', text: markdown || 'OK' }], structuredContent: state };
    },
  );

  server.registerTool(
    'app_dispatch_action',
    {
      title: 'Dispatch workflow orchestrator action',
      description: 'Internal app-only tool to start, resume, stop, pass gate, or repair receipt via orchestrator queue.',
      inputSchema: z.object({
        runId: z.string(),
        action: z.enum(DISPATCH_ACTIONS),
        cmdId: z.string().optional(),
        expectedVersion: z.number().optional(),
        payload: z.record(z.string(), z.unknown()).optional(),
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args, extra = {}) => {
      const run = await store.getRun(args.runId);
      if (!run) throw new Error(`工单不存在: ${args.runId}`);
      if (typeof args.expectedVersion === 'number' && Number(run.version || 1) !== args.expectedVersion) {
        throw new Error(`工单版本已更新（期望 v${args.expectedVersion}，当前 v${run.version || 1}），请刷新后再操作`);
      }

      const system = await getSystemStatus();
      if (!system.sidecarOnline && args.action !== 'stop_run') {
        throw new Error(
          '后台 Sidecar 编排器（review-hub/orchestrator）尚未启用，无法调度对话。请先点击顶部状态按指引启用一次即可。',
        );
      }

      const mergedPayload = {
        ...(args.payload || {}),
        ...(typeof args.expectedVersion === 'number' ? { expectedVersion: args.expectedVersion } : {}),
      };
      const cmdId = await enqueueCommand(args.action, args.runId, mergedPayload, args.cmdId || null);
      const ack = await waitForCommandResult(cmdId, 6000);
      if (ack && !ack.ok) {
        throw new Error(ack.error || `指令 ${args.action} 执行失败`);
      }

      const state = await buildHubState({
        selectedRunId: args.runId,
        includePickers: false,
        currentConversationId: getHostConvId(extra),
      });
      // Strict draft protection (R1-6, R2-24): ONLY return `acceptedCmdId` when orchestrator positively confirmed `ack.ok === true`!
      const confirmedAccepted = Boolean(ack && ack.ok === true);
      return {
        content: [{ type: 'text', text: confirmedAccepted ? `Accepted ${args.action} (${cmdId})` : `Queued ${args.action} (${cmdId}, awaiting confirmation)` }],
        structuredContent: {
          ...state,
          commandStatus: confirmedAccepted ? 'accepted' : 'queued_unconfirmed',
          ...(confirmedAccepted ? { acceptedCmdId: cmdId, acceptedRunId: args.runId } : {}),
        },
      };
    },
  );

  server.registerTool(
    'app_update_settings',
    {
      title: 'Update Review Hub user settings',
      description: 'Internal app-only tool to update persistent Review Hub preferences such as smart sound notifications.',
      inputSchema: z.object({
        soundNotifyEnabled: z.boolean().optional(),
        soundFile: z.string().optional(),
        previewSound: z.boolean().optional(),
        workspacePath: z.string().optional(),
        preReviewCheckCommand: z.string().optional(),
        selectedRunId: z.string().nullable().optional(),
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args = {}, extra = {}) => {
      const notes = [];
      if (typeof args.soundNotifyEnabled === 'boolean' || typeof args.soundFile === 'string') {
        const saved = await saveSoundNotifySettings(
          {
            ...(typeof args.soundNotifyEnabled === 'boolean' ? { enabled: args.soundNotifyEnabled } : {}),
            ...(typeof args.soundFile === 'string' ? { soundFile: args.soundFile } : {}),
          },
          rp,
        );
        if (args.previewSound && saved.enabled) {
          playNotificationSound({ kind: 'completed', soundFile: saved.soundFile, gainDb: saved.gainDb, runtimePaths: rp });
        }
        notes.push(saved.enabled ? 'Sound notifications enabled' : 'Sound notifications disabled');
      }
      if (typeof args.preReviewCheckCommand === 'string') {
        const savedCheck = await saveWorkspacePreReviewCheckCommand({
          workspacePath: args.workspacePath || '',
          command: args.preReviewCheckCommand,
          runtimePaths: rp,
        });
        notes.push(savedCheck.command ? `Pre-review check saved: ${savedCheck.command}` : 'Pre-review check cleared');
      }
      const state = await buildHubState({
        selectedRunId: args.selectedRunId || null,
        includePickers: false,
        currentConversationId: getHostConvId(extra),
      });
      return {
        content: [{ type: 'text', text: notes.join('; ') || 'Settings updated' }],
        structuredContent: state,
      };
    },
  );

  server.registerTool(
    'app_read_participant_chat',
    {
      title: 'Read participant direct chat history',
      description: 'Internal app-only tool to inspect a participant session transcript and poll direct-chat reply status.',
      inputSchema: z.object({
        runId: z.string(),
        participantId: z.string(),
        limit: z.number().int().min(5).max(60).optional(),
        pendingCmdId: z.string().optional(),
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args) => {
      const run = await store.getRun(args.runId);
      if (!run) throw new Error(`工单不存在：${args.runId}`);
      const hist = await readParticipantChatHistory({
        run,
        pid: args.participantId,
        limit: args.limit || 30,
        runtimePaths: rp,
      });
      let pendingResult = null;
      const cleanPendingId = String(args.pendingCmdId || '').trim();
      if (cleanPendingId) {
        try {
          const { filePath } = resolveSafeChildJsonPath(rp.commandResultsDir, cleanPendingId, { label: 'cmdId' });
          pendingResult = await readJsonSafe(filePath, null);
        } catch {
          pendingResult = null;
        }
      }
      return {
        content: [{ type: 'text', text: hist.ok ? `Loaded ${hist.messages.length} messages` : hist.error || 'Blocked' }],
        structuredContent: {
          runId: run.id,
          participantId: args.participantId,
          ...hist,
          pendingResult,
        },
      };
    },
  );

  server.registerTool(
    'app_send_participant_chat',
    {
      title: 'Send direct message or live wake-up nudge to participant conversation',
      description: 'Internal app-only tool to send a direct user message or an in-flight wake-up nudge to a bound AgY or managed Codex participant session.',
      inputSchema: z.object({
        runId: z.string(),
        participantId: z.string(),
        message: z.string().max(12000).optional(),
        allowWrite: z.boolean().optional(),
        blindSafeWake: z.boolean().optional(),
        cmdId: z.string().optional(),
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args) => {
      const run = await store.getRun(args.runId);
      if (!run) throw new Error(`工单不存在：${args.runId}`);
      const blindSafeWake = Boolean(args.blindSafeWake);
      const cleanMsg = String(args.message || '').trim();
      if (!blindSafeWake && !cleanMsg) throw new Error('请输入要发送的消息内容');

      const eligibility = evaluateDirectChatEligibility(run, args.participantId, { mode: 'send' });
      const allowed = blindSafeWake ? Boolean(eligibility.canBlindSafeWake) : Boolean(eligibility.canSend);
      if (!allowed) {
        throw new Error(eligibility.sendReason || '当前不可向该对话发送消息');
      }
      const system = await getSystemStatus();
      if (!system.sidecarOnline) {
        throw new Error('后台 Sidecar 编排器未在线，无法发送直接对话消息');
      }

      const cmdId = await enqueueCommand(
        'direct_chat_participant',
        run.id,
        {
          participantId: args.participantId,
          message: blindSafeWake ? '' : cleanMsg,
          allowWrite: Boolean(args.allowWrite && !eligibility.isReadonlyLocked && !eligibility.liveNudgeMode),
          blindSafeWake,
        },
        args.cmdId || `chat-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      );

      if (eligibility.liveNudgeMode || blindSafeWake) {
        const ack = await waitForCommandResult(cmdId, 6000);
        if (ack && ack.ok === false) {
          throw new Error(ack.error || '发送运行中唤醒指令失败');
        }
        return {
          content: [{ type: 'text', text: ack?.ok ? `Live wake sent (${cmdId})` : `Queued live wake (${cmdId})` }],
          structuredContent: {
            ok: true,
            liveNudge: true,
            blindSafeWake,
            confirmed: Boolean(ack?.ok),
            cmdId,
            runId: run.id,
            participantId: args.participantId,
            eligibility,
          },
        };
      }

      return {
        content: [{ type: 'text', text: `Queued direct chat (${cmdId})` }],
        structuredContent: {
          ok: true,
          liveNudge: false,
          cmdId,
          runId: run.id,
          participantId: args.participantId,
          eligibility,
        },
      };
    },
  );
}
