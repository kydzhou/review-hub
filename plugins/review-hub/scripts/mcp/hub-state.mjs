import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  ensureDir,
  readJsonSafe,
  writeJsonExclusiveAtomic,
  resolveSafeChildJsonPath,
  resolveCodexExe,
  listAgyMainConversations,
  listCodexSessions,
  listCodexModels,
  listAgyModels,
  readHubSettings,
  updateHubSettings,
  normalizeWorkspacePath,
  resolveDefaultWorkspace,
  resolveDefaultProjectId,
  resolveConversationWorkspace,
  resolveProjectMatchedConversation,
} from '../paths.mjs';
import { getAgyContextCapacity, getCodexContextCapacity } from '../context-tail.mjs';
import { listRecentWorkspaceDocs } from '../coupling.mjs';
import { listPresetSummaries } from '../presets.mjs';
import {
  hasLegacyReadonlyPrimarySlots,
  projectRunSummariesForHost,
  resolveDefaultRunIdForConversation,
} from '../engine.mjs';
import { isProcessAliveWithFingerprint } from '../providers.mjs';
import { readSoundNotifySettings } from '../sound-notify.mjs';
import {
  listPendingCleanupTasks,
  projectPendingCleanupTasksForPublic,
} from '../cleanup.mjs';
import { resolvePreReviewCheckCommand } from '../pre-review-check.mjs';
import { createCodexQuotaMonitor } from '../codex-quota.mjs';

// =============================================================================
// MCP Hub State, Picker Loading, Command Queue & UI HTML Reader
// Strictly receives `{ pluginRoot, rp, store }` via dependency injection.
// =============================================================================

export function createHubStateHelpers({ pluginRoot, rp, store }) {
  let cachedHtml = { path: '', mtimeMs: 0, text: '' };
  const codexQuotaMonitor = createCodexQuotaMonitor({ runtimePaths: rp });

  async function readUiHtml() {
    const htmlPath = process.env.REVIEW_HUB_HTML || path.join(pluginRoot, 'ui', 'app.html');
    const st = await fs.stat(htmlPath);
    if (cachedHtml.path === htmlPath && cachedHtml.mtimeMs === st.mtimeMs && cachedHtml.text) {
      return cachedHtml.text;
    }
    const text = await fs.readFile(htmlPath, 'utf8');
    cachedHtml = { path: htmlPath, mtimeMs: st.mtimeMs, text };
    return text;
  }

  function getHostConvId(extra) {
    const meta = extra?._meta || {};
    const direct =
      meta['antigravity.google/conversation_id'] ||
      meta['conversation_id'] ||
      meta['conversationId'] ||
      null;
    if (direct) return String(direct).trim() || null;
    const artifactsDir = meta['antigravity.google/artifacts_dir'];
    if (typeof artifactsDir === 'string' && artifactsDir.trim()) {
      const m = artifactsDir.replace(/\\/g, '/').match(/\/brain\/([^/]+)\/?$/i);
      if (m?.[1]) return m[1];
    }
    return null;
  }

  async function getSystemStatus({ forceRefreshQuota = false } = {}) {
    const [hb, codexExe, soundCfg] = await Promise.all([
      readJsonSafe(rp.heartbeatPath, null),
      resolveCodexExe(rp),
      readSoundNotifySettings(rp),
    ]);
    const now = Date.now();
    let sidecarOnline = Boolean(hb?.updatedAtMs && now - hb.updatedAtMs < 18_000);
    if (sidecarOnline && hb?.pid) {
      const alive = await isProcessAliveWithFingerprint({ pid: hb.pid });
      if (!alive.alive) {
        // During a ~200ms supervised hot-reload swap, the worker PID just exited while
        // `orchestrator-entry.mjs` (`supervisorPid`) is alive and immediately respawning it.
        const supAlive = hb?.supervisorPid
          ? await isProcessAliveWithFingerprint({ pid: hb.supervisorPid }).catch(() => ({ alive: false }))
          : { alive: false };
        if (!supAlive.alive) sidecarOnline = false;
      }
    }
    const [resolvedProjectId, codexQuota] = await Promise.all([
      resolveDefaultProjectId(rp),
      codexExe
        ? codexQuotaMonitor.getQuota({ codexExe, forceRefresh: Boolean(forceRefreshQuota) }).catch(() => null)
        : Promise.resolve(null),
    ]);
    return {
      sidecarOnline,
      sidecarPid: sidecarOnline ? hb.pid : null,
      sidecarHasLsEnv: sidecarOnline ? Boolean(hb.hasLsEnv) : false,
      sidecarUpdatedAt: hb?.updatedAt || null,
      codexAvailable: Boolean(codexExe),
      codexExe: codexExe || '',
      codexQuota: codexQuota || null,
      soundNotifyEnabled: Boolean(soundCfg.enabled),
      soundNotifyFile: soundCfg.soundFile || '',
      sidecarEnableSnippet: JSON.stringify(
        {
          sidecars: {
            'review-hub/orchestrator': {
              enabled: true,
              projectId:
                !resolvedProjectId || resolvedProjectId === '<YOUR_PROJECT_ID>'
                  ? '<替换为当前项目的 projectId>'
                  : resolvedProjectId,
            },
          },
        },
        null,
        2,
      ),
    };
  }

  async function loadPickerOptions({
    withContexts = true,
    workspacePath = '',
    currentConversationId = null,
    currentHostWorkspace = '',
  } = {}) {
    const resolvedDefaultWs = await resolveDefaultWorkspace(rp);
    const resolvedDefaultProjectId = await resolveDefaultProjectId(rp);
    const effectiveWs = workspacePath || resolvedDefaultWs;
    const normWs = normalizeWorkspacePath(effectiveWs);
    const [agyRaw, codexRaw, codexModels, recentDocs] = await Promise.all([
      listAgyMainConversations(35, rp, { ensureConvId: currentConversationId }),
      listCodexSessions(35, rp),
      listCodexModels(rp),
      normWs ? listRecentWorkspaceDocs(normWs, 16) : Promise.resolve([]),
    ]);

    let agyConversations = agyRaw;
    let codexSessions = codexRaw;
    const discoveredAgyModels = [];

    if (withContexts) {
      agyConversations = await Promise.all(
        agyRaw.map(async (c, idx) => {
          const ctx = idx < 25 || (currentConversationId && c.id === currentConversationId)
            ? await getAgyContextCapacity(c.id, rp)
            : null;
          if (ctx?.model) discoveredAgyModels.push(ctx.model);
          return { ...c, context: ctx };
        }),
      );
      codexSessions = await Promise.all(
        codexRaw.map(async (c, idx) => {
          const ctx = idx < 25 ? await getCodexContextCapacity(c.id, rp) : null;
          return { ...c, context: ctx };
        }),
      );
    }

    const agyModels = await listAgyModels(rp, discoveredAgyModels);
    // Single server-authoritative project-matched conversation binding (R1-10, R2-4, R2-32)
    const projectMatchedAgyConversationId = resolveProjectMatchedConversation({
      workspacePath: normWs,
      conversations: agyConversations,
      currentHostConvId: currentConversationId,
      currentHostWorkspace,
      defaultProjectId: resolvedDefaultProjectId,
      defaultWorkspace: resolvedDefaultWs,
    });

    return {
      pickersWorkspacePath: normWs,
      projectMatchedAgyConversationId,
      agyConversations,
      codexSessions,
      agyModels,
      codexModels,
      recentDocs,
      presets: listPresetSummaries({
        defaultAgyModel: agyModels[0]?.id || '',
        defaultCodexModel: codexModels[0]?.slug || '',
        defaultCodexEffort: codexModels[0]?.highestEffort || codexModels[0]?.defaultEffort || '',
      }),
    };
  }

  /**
   * Idempotent & path-safe command enqueue (R2-1, R2-25):
   *  - Validates `cmdId` against path traversal
   *  - If an immutable terminal result or in-flight command already exists for `cmdId`, NEVER re-enqueues or overwrites!
   */
  async function enqueueCommand(action, runId, payload = {}, explicitCmdId = null) {
    await ensureDir(rp.commandsDir);
    const rawCmdId = explicitCmdId || `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const { cleanId: cmdId, filePath } = resolveSafeChildJsonPath(rp.commandsDir, rawCmdId, { label: 'cmdId' });
    const { filePath: resPath } = resolveSafeChildJsonPath(rp.commandResultsDir, cmdId, { label: 'cmdId' });
    const { filePath: claimedPath } = resolveSafeChildJsonPath(rp.commandsClaimedDir, cmdId, { label: 'cmdId' });

    // Already completed or currently claimed -> return idempotently without duplicate enqueue!
    const existingRes = await readJsonSafe(resPath, null);
    if (existingRes) return cmdId;
    try {
      await fs.access(claimedPath);
      return cmdId;
    } catch {
      // not currently claimed
    }

    await writeJsonExclusiveAtomic(filePath, {
      id: cmdId,
      action,
      runId,
      payload,
      createdAt: new Date().toISOString(),
    });
    return cmdId;
  }

  /**
   * Non-destructive read of immutable command terminal result (never unlinks result file! R2-1, R2-29).
   */
  async function waitForCommandResult(cmdId, timeoutMs = 6000) {
    const { filePath: resPath } = resolveSafeChildJsonPath(rp.commandResultsDir, cmdId, { label: 'cmdId' });
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const rec = await readJsonSafe(resPath, null);
      if (rec) return rec;
      await new Promise((r) => setTimeout(r, 120));
    }
    return null;
  }

  /**
   * Server-side liveness & live-activity projection (R2-35, R2-53):
   * Reads ONLY `<liveDir>/<runId>--<activeExecutionId>.json`, AND unconditionally verifies
   * `activeExecutionId` + `run-*.lock` existence/executionId match + lock-holder PID fingerprint
   * so a crashed/orphaned run NEVER stays silently looking "running" when opening the UI!
   */
  async function readLiveActivityForRun(run, system, liveCursor = null) {
    const isRunningStatus = run && (run.status === 'running' || String(run.status || '').startsWith('running_'));
    if (!isRunningStatus) {
      return { liveActivity: null, staleRunning: false, lastActivityAtMs: 0 };
    }
    const runLock = await readJsonSafe(store.getRunLockPath(run.id), null);
    const livePath = run.activeExecutionId
      ? path.join(rp.liveDir, `${run.id}--${run.activeExecutionId}.json`)
      : null;
    const snap = livePath ? await readJsonSafe(livePath, null) : null;

    if (!run.activeExecutionId || !runLock || !runLock.pid || runLock.executionId !== run.activeExecutionId) {
      return {
        liveActivity: null,
        staleRunning: true,
        lastActivityAtMs: snap?.updatedAtMs || run.updatedAtMs || 0,
      };
    }
    const alive = await isProcessAliveWithFingerprint(runLock);
    if (!alive.alive || !system.sidecarOnline) {
      return {
        liveActivity: null,
        staleRunning: true,
        lastActivityAtMs: snap?.updatedAtMs || run.updatedAtMs || 0,
      };
    }

    if (!snap || snap.executionId !== run.activeExecutionId) {
      return { liveActivity: null, staleRunning: false, lastActivityAtMs: 0 };
    }

    // 5-tuple cursor incremental optimization
    if (
      liveCursor &&
      liveCursor.executionId === snap.executionId &&
      liveCursor.stepId === snap.stepId &&
      liveCursor.stepRunCount === snap.stepRunCount &&
      liveCursor.bufferGeneration === snap.bufferGeneration &&
      typeof liveCursor.seq === 'number' &&
      liveCursor.seq === snap.seq
    ) {
      return {
        liveActivity: {
          unchanged: true,
          cursor: {
            executionId: snap.executionId,
            stepId: snap.stepId,
            stepRunCount: snap.stepRunCount,
            bufferGeneration: snap.bufferGeneration,
            seq: snap.seq,
          },
        },
        staleRunning: false,
        lastActivityAtMs: snap.updatedAtMs || 0,
      };
    }

    return {
      liveActivity: {
        unchanged: false,
        cursor: {
          executionId: snap.executionId,
          stepId: snap.stepId,
          stepRunCount: snap.stepRunCount,
          bufferGeneration: snap.bufferGeneration,
          seq: snap.seq,
        },
        blindReviewInFlight: Boolean(snap.blindReviewInFlight),
        updatedAt: snap.updatedAt,
        updatedAtMs: snap.updatedAtMs,
        slots: snap.slots || {},
        events: Array.isArray(snap.events) ? snap.events : [],
      },
      staleRunning: false,
      lastActivityAtMs: snap.updatedAtMs || 0,
    };
  }

  const SERVER_STARTED_AT_MS = Date.now();
  const SERVER_EPOCH = `${SERVER_STARTED_AT_MS}-${crypto.randomBytes(4).toString('hex')}`;
  let hubStateSeqCounter = 0;

  async function buildHubState({
    selectedRunId = null,
    selectedRunVersion = null,
    selectionSource = 'user',
    includePickers = true,
    workspacePath = '',
    liveCursor = null,
    forceRefreshContexts = false,
    forceRefreshQuota = false,
    summaryOnly = false,
    currentConversationId = null,
  } = {}) {
    // Assign monotonic snapshot sequence + server process epoch at read start (R2-7, R2-11):
    // prevents slower earlier polls from resurrecting deleted runs while letting long-lived panes recover across MCP restarts!
    const hubStateSeq = ++hubStateSeqCounter;
    const generatedAtMs = Date.now();
    const [resolvedDefaultWs, resolvedDefaultProjectId, resolvedHostWs] = await Promise.all([
      resolveDefaultWorkspace(rp),
      resolveDefaultProjectId(rp),
      currentConversationId ? resolveConversationWorkspace(currentConversationId, rp).catch(() => '') : Promise.resolve(''),
    ]);
    const currentHostWorkspace = normalizeWorkspacePath(resolvedHostWs || '');
    // Match `store.createRun` workspace priority: explicit input -> verified host workspace -> default workspace (R2-5)!
    const targetWs = normalizeWorkspacePath(workspacePath || currentHostWorkspace || resolvedDefaultWs || '');
    const [system, rawRunSummaries, rawPendingCleanupTasks, pickers] = await Promise.all([
      getSystemStatus({ forceRefreshQuota: Boolean(forceRefreshQuota) }),
      store.listRunSummaries(),
      listPendingCleanupTasks(rp),
      includePickers
        ? loadPickerOptions({
            withContexts: true,
            workspacePath: targetWs,
            currentConversationId,
            currentHostWorkspace,
          })
        : Promise.resolve(null),
    ]);

    const pendingCleanupTasks = projectPendingCleanupTasksForPublic(rawPendingCleanupTasks);
    const { resolvedRunId, noBoundRunForCurrentConv } = resolveDefaultRunIdForConversation(rawRunSummaries, {
      selectedRunId,
      currentConversationId,
      selectionSource,
    });
    const runSummaries = projectRunSummariesForHost(rawRunSummaries, currentConversationId);
    const resolvedSelectionSource =
      resolvedRunId && selectedRunId && resolvedRunId === selectedRunId && selectionSource === 'user' ? 'user' : 'auto';

    if (summaryOnly) {
      // Strict allowlist projection for model-callable `open_review_hub` (R1-8, R2-22):
      // ZERO raw `currentHostConvId` UUIDs and ZERO raw `pendingCleanupTasks[].items[].sessionId` UUIDs!
      return {
        summaryOnly: true,
        serverEpoch: SERVER_EPOCH,
        serverStartedAtMs: SERVER_STARTED_AT_MS,
        hubStateSeq,
        generatedAt: new Date(generatedAtMs).toISOString(),
        generatedAtMs,
        defaultWorkspace: resolvedDefaultWs,
        defaultProjectId: resolvedDefaultProjectId,
        hasBoundHostConversation: Boolean(currentConversationId),
        noBoundRunForCurrentConv,
        system,
        runs: runSummaries,
        selectedRunId: resolvedRunId,
        selectionSource: resolvedSelectionSource,
        selectedRunVersion: resolvedRunId
          ? runSummaries.find((r) => r.id === resolvedRunId)?.version || 1
          : null,
        selectedRun: null,
        selectedRunUnchanged: false,
        pendingCleanupTasks,
      };
    }

    let selectedRun = null;
    let selectedRunUnchanged = false;
    let resolvedVersion = null;
    let selectedParticipantContexts = {};
    let contextsSampledAtMs = Date.now();
    let liveInfo = { liveActivity: null, staleRunning: false, lastActivityAtMs: 0 };

    if (resolvedRunId) {
      const fullRun = await store.getRun(resolvedRunId);
      if (fullRun) {
        resolvedVersion = Math.max(1, Number(fullRun.version) || 1);
        // Independent lightweight live contexts ALWAYS sampled even if full run is skipped (R2-55)!
        const [contexts, live] = await Promise.all([
          store.getRunParticipantContexts(fullRun, { forceRefresh: Boolean(forceRefreshContexts) }),
          readLiveActivityForRun(fullRun, system, liveCursor),
        ]);
        selectedParticipantContexts = contexts;
        contextsSampledAtMs = Date.now();
        liveInfo = live;

        // Strict triple-identity check (R2-43): skip full body ONLY when selectedRunId + resolvedRun.id + version ALL match!
        if (
          selectedRunId &&
          fullRun.id === selectedRunId &&
          typeof selectedRunVersion === 'number' &&
          selectedRunVersion === resolvedVersion
        ) {
          selectedRunUnchanged = true;
          selectedRun = null;
        } else {
          const preCheckResolved = await resolvePreReviewCheckCommand(fullRun, rp).catch(() => ({
            command: '',
            source: 'none',
          }));
          selectedRun = {
            ...fullRun,
            hasLegacyReadonly: hasLegacyReadonlyPrimarySlots(fullRun),
            effectivePreReviewCheckCommand: preCheckResolved.command || '',
            effectivePreReviewCheckSource: preCheckResolved.source || 'none',
            participantContexts: contexts,
          };
        }
      }
    }

    return {
      summaryOnly: false,
      serverEpoch: SERVER_EPOCH,
      serverStartedAtMs: SERVER_STARTED_AT_MS,
      hubStateSeq,
      generatedAt: new Date(generatedAtMs).toISOString(),
      generatedAtMs,
      defaultWorkspace: resolvedDefaultWs,
      currentHostWorkspace,
      defaultProjectId: resolvedDefaultProjectId,
      currentHostConvId: currentConversationId || null,
      noBoundRunForCurrentConv,
      system,
      runs: runSummaries,
      selectedRunId: resolvedRunId,
      selectionSource: resolvedSelectionSource,
      selectedRunVersion: resolvedVersion,
      selectedRunUnchanged,
      selectedRun,
      selectedParticipantContexts,
      contextsSampledAtMs,
      liveActivity: liveInfo.liveActivity,
      staleRunning: liveInfo.staleRunning,
      lastActivityAtMs: liveInfo.lastActivityAtMs,
      pendingCleanupTasks,
      ...(pickers ? { pickers } : {}),
    };
  }

  async function rememberCustomModelsAndEfforts(participants = {}) {
    const customAgy = [];
    const customCodex = [];
    const customEfforts = [];
    const knownEfforts = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    for (const ep of Object.values(participants || {})) {
      if (!ep) continue;
      if (ep.provider === 'agy' && ep.model) customAgy.push(String(ep.model).trim());
      if (ep.provider === 'codex') {
        if (ep.model) customCodex.push(String(ep.model).trim());
        if (ep.effort && !knownEfforts.has(String(ep.effort).trim())) {
          customEfforts.push(String(ep.effort).trim());
        }
      }
    }
    if (!customAgy.length && !customCodex.length && !customEfforts.length) return;
    const cur = await readHubSettings(rp);
    await updateHubSettings(
      {
        customAgyModels: Array.from(new Set([...(cur.customAgyModels || []), ...customAgy])).slice(-20),
        customCodexModels: Array.from(new Set([...(cur.customCodexModels || []), ...customCodex])).slice(-20),
        customCodexEfforts: Array.from(new Set([...(cur.customCodexEfforts || []), ...customEfforts])).slice(-10),
      },
      rp,
    ).catch(() => {});
  }

  function formatReviewerThinkingUpgradeNotes(upgradedReviewers = []) {
    if (!Array.isArray(upgradedReviewers) || upgradedReviewers.length === 0) return [];
    return [
      '',
      `⚡ 已按评审默认策略将评审槽位自动拉齐到最高思考强度：${upgradedReviewers
        .map((u) => `${u.label}（${u.from} → ${u.to}）`)
        .join('、')}`,
    ];
  }

  return {
    readUiHtml,
    getHostConvId,
    getSystemStatus,
    loadPickerOptions,
    enqueueCommand,
    waitForCommandResult,
    readLiveActivityForRun,
    buildHubState,
    rememberCustomModelsAndEfforts,
    formatReviewerThinkingUpgradeNotes,
  };
}
