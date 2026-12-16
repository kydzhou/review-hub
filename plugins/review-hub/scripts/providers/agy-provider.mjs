import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  DEFAULT_RUNTIME_PATHS,
  resolveRuntimePaths,
  resolveAgentApiBin,
  updateAgyConversationArchived,
  readJsonSafe,
  ensureDir,
} from '../paths.mjs';
import {
  getAgyContextCapacity,
  inspectAgyTurnState,
  getAgyTranscriptIdentity,
  matchAgyAttemptReply,
  hasFreshValidJsonFile,
  resolveEffectiveAgyBgTasksEvidence,
} from '../context-tail.mjs';
import {
  UUID_RE,
  isAgyTerminalState,
  canReexecuteAttempt,
  buildAgyLauncherPrompt,
  buildAgyAutoRetryPrompt,
  classifyRetryableError,
  sleep,
  killProcessTree,
} from './process-guard.mjs';
import {
  buildAgyBgTaskCheckinPrompt,
  buildAgyLiveNudgePrompt,
} from '../prompts.mjs';

/**
 * Queries Antigravity LS conversation run state. Returns explicit runState string or `null`.
 */
export async function queryAgyRunState(convId, runtimePaths = DEFAULT_RUNTIME_PATHS) {
  const rp = resolveRuntimePaths(runtimePaths);
  if (rp.agyClient?.getRunState) {
    return rp.agyClient.getRunState(convId);
  }
  if (rp.isolated) return null;

  const rawAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!rawAddr || !csrf) return null;
  const lsAddr = rawAddr.replace(/^localhost:/i, '127.0.0.1:');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(`http://${lsAddr}/product.v1.ConversationService/GetConversation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      body: JSON.stringify({ conversationId: convId }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const json = await res.json();
    return json?.state?.runState || json?.conversation?.state?.runState || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Pure state-machine evaluator for one AgY polling tick.
 */
export function evaluateAgyPollState({
  turnState,
  lsState,
  beforeStepIndex,
  expectStructuredJson = true,
  hasFileResult = false,
  hookStopped = false,
  latestHasToolCalls = false,
  quietMs = 0,
  idleMs = 0,
  autoRetries = 0,
  maxAutoRetries = 3,
  effectiveWritePolicy = 'read-only',
  deliveryState = 'running',
  errorConfirmMs = 8_000,
  silentCrashConfirmMs = 20_000,
  launchStallConfirmMs = 30_000,
  matchedReply = null,
  matchedViaResultFile = false,
}) {
  const pendingBgCount = turnState?.pendingBackgroundTaskIds?.length || 0;
  if (pendingBgCount > 0) {
    return { status: 'waiting', reason: 'background_tasks' };
  }

  const reply = matchedReply || turnState?.latestReply || null;
  const lsIdle = isAgyTerminalState(lsState);
  const lsStrictlyIdle = lsState === 'RUN_STATE_IDLE';
  const endedWithError = Boolean(turnState?.endedWithError);
  const endedMidTurn = Boolean(turnState?.endedMidTurn);
  const hasStructuredReady = Boolean(turnState?.hasStructuredJson) || Boolean(hasFileResult);

  if (matchedViaResultFile && hasFileResult && !endedWithError && !endedMidTurn) {
    if (lsIdle || hookStopped || (quietMs >= 10_000 && !latestHasToolCalls)) {
      return { status: 'done' };
    }
  }

  if (reply && reply.stepIndex > beforeStepIndex && !endedWithError && !endedMidTurn) {
    const readyImmediate =
      (!expectStructuredJson || hasStructuredReady) &&
      (lsIdle || hookStopped || (quietMs >= 10_000 && !latestHasToolCalls));
    const readyGraceFallback =
      expectStructuredJson &&
      !hasStructuredReady &&
      lsIdle &&
      !latestHasToolCalls &&
      quietMs >= 60_000;
    if (readyImmediate || readyGraceFallback) {
      return { status: 'done' };
    }
  }

  const explicitErrorReady =
    endedWithError &&
    ((lsIdle && quietMs >= errorConfirmMs) || (lsState === null && quietMs >= 20_000));
  const silentMidTurnCrash =
    !endedWithError &&
    endedMidTurn &&
    lsIdle &&
    idleMs >= silentCrashConfirmMs &&
    quietMs >= silentCrashConfirmMs;
  const launchStall =
    !endedWithError &&
    !endedMidTurn &&
    !reply &&
    !matchedViaResultFile &&
    (turnState?.latestStepIndex ?? beforeStepIndex) <= beforeStepIndex &&
    lsIdle &&
    idleMs >= launchStallConfirmMs &&
    quietMs >= launchStallConfirmMs;

  if (explicitErrorReady || silentMidTurnCrash || launchStall) {
    const rawErr =
      turnState?.latestError?.error ||
      (silentMidTurnCrash
        ? '对话在执行工具后意外中断（未输出最终回复，疑似上游 404/503 瞬时错误）'
        : '对话在派发后保持空闲未启动（疑似瞬时启动失败）');
    const shortErr = String(rawErr).replace(/\s+/g, ' ').trim().slice(0, 180);
    const cls = classifyRetryableError(rawErr);
    if (!cls.retryable) {
      return {
        status: 'fatal',
        errorCode: cls.code,
        error: `遇到不可自动重试的错误（${cls.fatalReason}）：${shortErr}`,
      };
    }

    // Unified single re-execution gate (R1-3, R2-4, R2-5, R1-7, R2-21):
    // Writable same-conversation wake-up STRICTLY requires `lsState === 'RUN_STATE_IDLE'` (NEVER CANCELLED/null)
    // AND `backgroundTasksEvidence === 'confirmed_empty'`. Read-only requires any positive terminal LS state + `confirmed_empty`.
    const bgConfirmedEmpty = turnState?.backgroundTasksEvidence === 'confirmed_empty';
    const lsProvenForAutoWake =
      effectiveWritePolicy === 'workspace-write' ? lsStrictlyIdle : lsIdle;
    const gate = canReexecuteAttempt(
      {
        effectiveWritePolicy,
        deliveryState,
        executionStopState: lsProvenForAutoWake && pendingBgCount === 0 && bgConfirmedEmpty ? 'confirmed_stopped' : 'unverified',
        settlementState: 'unsettled',
      },
      'auto_retry',
      { sameConversationContinue: true },
    );
    if (!gate.allowed) {
      return {
        status: 'effect_unknown',
        errorCode: gate.code,
        error: `${gate.reason}（${shortErr}）`,
      };
    }

    if (autoRetries < maxAutoRetries) {
      return {
        status: 'retry',
        reason: explicitErrorReady ? 'explicit_error' : silentMidTurnCrash ? 'silent_mid_turn' : 'launch_stall',
        errorCode: cls.code,
        errorSummary: shortErr,
      };
    }
    return {
      status: 'fatal',
      errorCode: cls.code,
      error: `意外中断，已自动唤醒重试 ${maxAutoRetries} 次仍未恢复：${shortErr}`,
    };
  }

  return { status: 'waiting' };
}

export async function resolveDirectAgentApiInvocation(bin) {
  if (process.platform === 'win32' && /\.(bat|cmd)$/i.test(bin)) {
    try {
      const batText = await fs.readFile(bin, 'utf8');
      const m = batText.match(/"([^"]+\.exe)"\s+agentapi\b/i) || batText.match(/([^\s"]+\.exe)\s+agentapi\b/i);
      if (m?.[1]) {
        const exePath = m[1];
        await fs.access(exePath);
        return { cmd: exePath, prefixArgs: ['agentapi'], viaCmd: false };
      }
    } catch {
      // Fallback
    }
    return { cmd: 'cmd.exe', prefixArgs: ['/d', '/s', '/c', bin], viaCmd: true };
  }
  return { cmd: bin, prefixArgs: [], viaCmd: false };
}

async function execAgentApi(args, signal, runtimePaths = DEFAULT_RUNTIME_PATHS) {
  if (signal?.aborted) throw new Error('ABORTED');
  const rp = resolveRuntimePaths(runtimePaths);
  if (rp.agyClient?.execAgentApi) {
    return rp.agyClient.execAgentApi(args, signal);
  }
  const bin = await resolveAgentApiBin(rp);
  const inv = await resolveDirectAgentApiInvocation(bin);
  if (signal?.aborted) throw new Error('ABORTED');
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('ABORTED'));
    const child = spawn(inv.cmd, [...inv.prefixArgs, ...args], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

    const onAbort = () => {
      killProcessTree(child).catch(() => {});
      reject(new Error('ABORTED'));
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`agentapi exited ${code}: ${(stderr || stdout).trim().slice(0, 300)}`));
    });
  });
}

export const AGY_STOP_NOTICE_TEXT =
  '[双评审总控台急停通知] 用户已点击总控台急停按钮，请立即停止当前正在执行的任务并停在现状，无需继续输出或修改任何文件。';

export async function notifyAgyConversationStop(convId, { reason = '', runtimePaths = DEFAULT_RUNTIME_PATHS } = {}) {
  if (!convId) return { ok: false, error: 'missing convId' };
  const msg = reason
    ? `[双评审总控台急停通知] ${reason}。请立即停止当前正在执行的任务并停在现状，无需继续输出或修改任何文件。`
    : AGY_STOP_NOTICE_TEXT;
  try {
    await execAgentApi(['send-message', convId, msg], undefined, runtimePaths);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

export async function sendAgyStopNotice(
  convId,
  { checkRunning = true, requireConfirmedRunning = false, reason = '用户已点击总控台急停按钮', runtimePaths = DEFAULT_RUNTIME_PATHS } = {},
) {
  if (!convId) return { ok: false, skipped: true, reason: 'missing_conv_id' };
  if (checkRunning) {
    const st = await queryAgyRunState(convId, runtimePaths);
    if (isAgyTerminalState(st)) {
      return { ok: true, skipped: true, reason: 'already_idle' };
    }
    if (requireConfirmedRunning && st !== 'RUN_STATE_RUNNING') {
      return { ok: true, skipped: true, reason: 'not_confirmed_running' };
    }
  }
  return notifyAgyConversationStop(convId, { reason, runtimePaths });
}

/**
 * Runs a single turn on Antigravity (AgY) with:
 *  - Pre-dispatch durable attempt state (`dispatching_unconfirmed` + `attemptNonce` + transcript identity)
 *  - `[RH-ATTEMPT:<nonce>]` embedded in the launcher short sentence (R2-47)
 *  - Strict `matchAgyAttemptReply` boundary + `ownedPromptNonces` for read-only auto-retries (R1-5)
 *  - Unified `canReexecuteAttempt` gating online auto-wake (zero blind retry on writable turns!)
 */
export async function runAgyTurn({
  endpoint,
  role,
  writePolicy = 'read-only',
  useReadonlyProfile = false,
  expectStructuredJson = true,
  requireSameSession = false,
  resultFilePath = '',
  promptText,
  promptFilePath,
  replyFilePath,
  shortTitle,
  attemptId = '',
  attemptNonce = '',
  autoHideInSidebar = false,
  creationOrigin = 'hub_spawned',
  runtimePaths = DEFAULT_RUNTIME_PATHS,
  onAttemptState = null,
  onRegisterLiveNudge = null,
  signal,
  onProgress,
}) {
  const rp = resolveRuntimePaths(runtimePaths);
  await ensureDir(path.dirname(promptFilePath));
  await fs.writeFile(promptFilePath, promptText, 'utf8');
  if (resultFilePath) {
    await fs.unlink(resultFilePath).catch(() => {});
  }

  const isReadonlyRole = writePolicy !== 'workspace-write';
  const effectiveNonce = attemptNonce || attemptId || `agy-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const ownedPromptNonces = [effectiveNonce];
  let convId = endpoint.sessionId || null;
  const shouldArchiveNow = Boolean(autoHideInSidebar && creationOrigin !== 'user_existing');
  let autoArchived = false;
  // Antigravity 2.41+ cancels an active turn immediately if `archived: true` is applied mid-turn,
  // and queues `send-message` in `messages/undelivered/` while `archived: true`.
  // Therefore: unarchive BEFORE `send-message`, NEVER archive while running, and archive ONLY after
  // the turn reaches a terminal/idle state.
  const unarchiveManagedSession = async (targetConvId = convId) => {
    if (!shouldArchiveNow || !targetConvId) return false;
    try {
      const result = await updateAgyConversationArchived(targetConvId, false, 6000, rp);
      if (result?.ok) {
        if (targetConvId === convId) autoArchived = false;
        return true;
      }
    } catch {
      // Best-effort unarchive before send-message so Antigravity 2.41+ delivers the turn.
    }
    return false;
  };
  const archiveManagedSession = async (targetConvId = convId, { emitState = true } = {}) => {
    if (!shouldArchiveNow || !targetConvId) return false;
    let archivedNow = false;
    try {
      const result = await updateAgyConversationArchived(targetConvId, true, 6000, rp);
      archivedNow = Boolean(result?.ok);
    } catch {
      // Sidebar housekeeping is best-effort; never fail a completed turn.
    }
    if (archivedNow && emitState && targetConvId === convId && !autoArchived) {
      autoArchived = true;
      await onAttemptState?.({ sessionId: convId, autoArchived: true });
      onProgress?.({
        stage: 'running',
        phase: 'running',
        sessionId: convId,
        autoArchived: true,
        message: `AgY ${convId.slice(0, 8)} 本轮已结束并自动归档`,
      });
    }
    return archivedNow;
  };
  let beforeStepIndex = -1;
  let beforeIdentity = null;

  if (convId) {
    const [beforeCap, iden] = await Promise.all([
      getAgyContextCapacity(convId, rp),
      getAgyTranscriptIdentity(convId, rp),
    ]);
    beforeStepIndex = beforeCap?.latestStepIndex ?? -1;
    beforeIdentity = iden;
  }

  const launcherPrompt = buildAgyLauncherPrompt(promptFilePath, {
    expectStructuredJson,
    useResultFile: Boolean(resultFilePath),
    attemptNonce: effectiveNonce,
  });

  // Persist `dispatching_unconfirmed` BEFORE sending any bytes!
  await onAttemptState?.({
    deliveryState: 'dispatching_unconfirmed',
    executionStopState: 'still_running',
    attemptNonce: effectiveNonce,
    ownedPromptNonces: [...ownedPromptNonces],
    beforeStepIndex,
    transcriptIdentity: beforeIdentity,
    sessionId: convId,
  });

  onProgress?.({
    stage: 'dispatching',
    phase: 'dispatching',
    message: convId ? `向 AgY (${convId.slice(0, 8)}) 发送指令...` : '正在新建 AgY 会话...',
  });

  const startedAt = Date.now();
  const newConversation = !convId;
  const spawnNewAgyConversation = async (spawnPrompt) => {
    const args = ['new-conversation'];
    if (endpoint.model) args.push(`--model=${endpoint.model}`);
    if (shortTitle) args.push(`--title=${shortTitle}`);
    if (useReadonlyProfile || isReadonlyRole) {
      args.push('--profile=readonly-reviewer');
    }
    args.push(spawnPrompt);

    const { stdout, stderr } = await execAgentApi(args, signal, rp);
    const combined = `${stdout}\n${stderr}`;
    const m = combined.match(UUID_RE);
    if (!m) {
      throw new Error(`无法从 agentapi new-conversation 输出中解析对话 ID：${combined.slice(0, 240)}`);
    }
    const nextId = m[0];
    const newIden = await getAgyTranscriptIdentity(nextId, rp);
    // Brand-new conversation MUST always scan from byte 0 so USER_INPUT written before `new-conversation` exits is never skipped!
    return {
      convId: nextId,
      beforeIdentity: newIden ? { ...newIden, byteOffset: 0 } : null,
    };
  };

  if (newConversation) {
    const spawned = await spawnNewAgyConversation(launcherPrompt);
    convId = spawned.convId;
    beforeIdentity = spawned.beforeIdentity;
  } else {
    await unarchiveManagedSession(convId);
    if (signal?.aborted) throw new Error('ABORTED');
    const args = ['send-message'];
    if (shortTitle) args.push(`--title=${shortTitle}`);
    args.push(convId, launcherPrompt);
    await execAgentApi(args, signal, rp);
  }

  // Register the live target and durable attempt immediately after dispatch (never archive while running!).
  await onAttemptState?.({
    deliveryState: 'running',
    executionStopState: 'still_running',
    sessionId: convId,
    ...(newConversation ? { transcriptIdentity: beforeIdentity } : {}),
  });
  onProgress?.({
    stage: 'running',
    phase: 'running',
    sessionId: convId,
    message: newConversation
      ? `已创建 AgY 会话 ${convId.slice(0, 8)}，等待回复...`
      : `已发送给 AgY ${convId.slice(0, 8)}，等待回复...`,
  });
  if (signal?.aborted) throw new Error('ABORTED');

  const maxWaitMs = Number(endpoint.timeoutMs) > 0 ? Number(endpoint.timeoutMs) : 0;
  const maxAutoRetries =
    typeof endpoint.maxAutoRetries === 'number'
      ? Math.max(0, Math.floor(endpoint.maxAutoRetries))
      : 3;
  const retryDelaysMs =
    Array.isArray(endpoint.retryDelaysMs) && endpoint.retryDelaysMs.length > 0
      ? endpoint.retryDelaysMs
      : [15_000, 30_000, 60_000];
  const pollIntervalMs = Number(endpoint.pollIntervalMs) > 0 ? Number(endpoint.pollIntervalMs) : 2500;
  const bgTaskNudgeDelayMs =
    typeof endpoint.bgTaskNudgeDelayMs === 'number'
      ? Math.max(0, Math.floor(endpoint.bgTaskNudgeDelayMs))
      : 10 * 60_000;
  const maxBgTaskNudges =
    typeof endpoint.maxBgTaskNudges === 'number'
      ? Math.max(0, Math.floor(endpoint.maxBgTaskNudges))
      : 2;

  let lastSeenActivityStep = beforeStepIndex;
  let quietSince = Date.now();
  let pendingBgQuietSince = 0;
  let bgCheckinsSent = 0;
  let liveNudgeCount = 0;
  let idleSince = 0;
  let autoRetries = 0;
  const knownPendingTaskIds = new Set();

  // Single authoritative managed follow-up dispatcher shared by BOTH 10-min auto BG-task check-in
  // AND manual live Direct Chat wake-up: registers sub-nonce BEFORE sending bytes so
  // `matchAgyAttemptReply` NEVER falsely trips `agy_external_interjection`!
  const dispatchManagedFollowup = async ({ nonceSuffix, promptText: followupPrompt, logText = '', resetBgTimer = true }) => {
    if (!convId || signal?.aborted) {
      throw new Error('目标 AgY 会话尚未就绪或已中止');
    }
    const subNonce = `${effectiveNonce}:${nonceSuffix}`;
    ownedPromptNonces.push(subNonce);
    await onAttemptState?.({
      ownedPromptNonces: [...ownedPromptNonces],
    });
    await execAgentApi(['send-message', convId, followupPrompt], signal, rp);
    if (signal?.aborted) throw new Error('ABORTED');
    quietSince = Date.now();
    idleSince = 0;
    if (resetBgTimer) {
      pendingBgQuietSince = Date.now();
    }
    if (logText) {
      onProgress?.({
        stage: 'running',
        phase: 'running',
        sessionId: convId,
        autoArchived,
        message: logText,
        logText,
      });
    }
    return { ok: true, sessionId: convId, subNonce };
  };

  const registerCurrentLiveNudge = () => {
    onRegisterLiveNudge?.({
      sessionId: convId,
      nudge: async ({ message = '', blindSafeWake = false } = {}) => {
        liveNudgeCount += 1;
        const suffix = `${blindSafeWake ? 'bw' : 'u'}${liveNudgeCount}`;
        const subNonce = `${effectiveNonce}:${suffix}`;
        const nudgePrompt = buildAgyLiveNudgePrompt({
          promptFilePath,
          userMessage: message,
          expectStructuredJson,
          useResultFile: Boolean(resultFilePath),
          isReadonly: isReadonlyRole,
          isBlindSafeWake: Boolean(blindSafeWake),
          nudgeNonce: subNonce,
        });
        const logText = blindSafeWake
          ? `🔔 已向盲审中的 AgY (${convId.slice(0, 8)}) 发送安全唤醒提醒`
          : `🔔 你已向运行中的 AgY (${convId.slice(0, 8)}) 发送唤醒/纠偏消息，原流水线继续等待回执...`;
        return dispatchManagedFollowup({
          nonceSuffix: suffix,
          promptText: nudgePrompt,
          logText,
          resetBgTimer: true,
        });
      },
    });
  };
  registerCurrentLiveNudge();

  while (!maxWaitMs || Date.now() - startedAt < maxWaitMs) {
    await sleep(pollIntervalMs, signal);

    const [lsState, cap, turnState, cmRuntime, hasFileResult] = await Promise.all([
      queryAgyRunState(convId, rp),
      getAgyContextCapacity(convId, rp),
      inspectAgyTurnState(convId, beforeStepIndex, {
        runtimePaths: rp,
        sinceByteOffset: beforeIdentity?.byteOffset ?? null,
        expectedTranscriptIdentity: beforeIdentity,
        knownPendingTaskIds: Array.from(knownPendingTaskIds),
      }),
      readJsonSafe(path.join(rp.contextMeterStateDir, 'runtime-state.json'), null),
      hasFreshValidJsonFile(resultFilePath, startedAt),
    ]);

    for (const tid of turnState.pendingBackgroundTaskIds || []) {
      knownPendingTaskIds.add(tid);
    }
    // Remove tasks that turnState positively closed
    for (const prevTid of Array.from(knownPendingTaskIds)) {
      if (!(turnState.pendingBackgroundTaskIds || []).includes(prevTid)) {
        knownPendingTaskIds.delete(prevTid);
      }
    }

    const bgCheck = resolveEffectiveAgyBgTasksEvidence({
      lsState,
      turnState,
      hasFreshResultFile: Boolean(hasFileResult),
    });

    const matchRes = matchAgyAttemptReply(turnState.parsedSteps || [], {
      beforeStepIndex,
      attemptNonce: effectiveNonce,
      ownedPromptNonces,
      expectExternalResultFile: Boolean(resultFilePath),
      hasFreshResultFile: Boolean(hasFileResult),
      turnTerminal: isAgyTerminalState(lsState) && bgCheck.settled,
    });

    if (matchRes.status === 'external_interjection') {
      await onAttemptState?.({
        deliveryState: 'running',
        settlementState: 'unsettled',
        pauseKind: 'agy_external_interjection',
        lastObservedLsState: lsState || null,
        lastBackgroundTasksEvidence: turnState.backgroundTasksEvidence,
      });
      const err = new Error('检测到该 AgY 对话中途插入了外部用户发言，已暂停防错认答复');
      err.pauseKind = 'agy_external_interjection';
      throw err;
    }

    const reply = matchRes.status === 'matched' ? matchRes.reply : null;
    const pendingBgCount = turnState.pendingBackgroundTaskIds.length;
    const hookEntry = cmRuntime?.conversations?.[convId];
    const hookStopped =
      hookEntry && hookEntry.lastEvent === 'Stop' && (hookEntry.updatedAt || 0) >= startedAt;

    if (turnState.latestStepIndex > lastSeenActivityStep) {
      lastSeenActivityStep = turnState.latestStepIndex;
      quietSince = Date.now();
      if (pendingBgQuietSince > 0) {
        pendingBgQuietSince = Date.now();
      }
    }

    const recentActions = (turnState.recentActivities || [])
      .filter((a) => a && a.key !== 'user_input')
      .slice(-6)
      .map((a) => ({
        actionKind: a.actionKind || 'tool_generic',
        targetFile: a.targetFile || '',
        lineRange: a.lineRange || '',
        count: a.count || 1,
        label: a.label,
        at: a.at || '',
        done: Boolean(a.done),
      }));
    const latestAct = recentActions[recentActions.length - 1] || null;
    const currentActionObj =
      pendingBgCount > 0 && !bgCheck.settled
        ? { actionKind: 'waiting_bg', targetFile: '', lineRange: '', count: pendingBgCount, label: `等待 ${pendingBgCount} 个后台核查任务完成` }
        : latestAct
          ? latestAct.done && !cap?.latestHasToolCalls && !reply
            ? { actionKind: 'reasoning', targetFile: '', lineRange: '', count: 1, label: '正在深度思考分析' }
            : { actionKind: latestAct.actionKind, targetFile: latestAct.targetFile, lineRange: latestAct.lineRange, count: latestAct.count, label: latestAct.label }
          : { actionKind: 'initializing', targetFile: '', lineRange: '', count: 1, label: '正在理解任务并准备核查' };
    const currentAction = currentActionObj.label;

    if (pendingBgCount > 0 && !bgCheck.settled) {
      const bgNow = Date.now();
      if (!pendingBgQuietSince) pendingBgQuietSince = bgNow;
      quietSince = bgNow;
      idleSince = 0;
      await onAttemptState?.({ knownPendingTaskIds: Array.from(knownPendingTaskIds) });
      if (
        bgTaskNudgeDelayMs > 0 &&
        bgCheckinsSent < maxBgTaskNudges &&
        bgNow - pendingBgQuietSince >= bgTaskNudgeDelayMs
      ) {
        bgCheckinsSent += 1;
        const suffix = `bg${bgCheckinsSent}`;
        const checkinNonce = `${effectiveNonce}:${suffix}`;
        const waitMins = Math.max(1, Math.round(bgTaskNudgeDelayMs / 60_000));
        const checkinPrompt = buildAgyBgTaskCheckinPrompt(promptFilePath, {
          checkinNum: bgCheckinsSent,
          maxCheckins: maxBgTaskNudges,
          pendingTaskIds: Array.from(knownPendingTaskIds),
          waitMinutes: waitMins,
          expectStructuredJson,
          useResultFile: Boolean(resultFilePath),
          isReadonly: isReadonlyRole,
          checkinNonce,
        });
        await dispatchManagedFollowup({
          nonceSuffix: suffix,
          promptText: checkinPrompt,
          logText: `⏰ 检测到后台任务已静默超过 ${waitMins} 分钟未回报，已自动提醒 AgY (${convId.slice(0, 8)}) 检查任务状态（第 ${bgCheckinsSent}/${maxBgTaskNudges} 次）`,
          resetBgTimer: true,
        });
        continue;
      }
      onProgress?.({
        stage: 'running',
        phase: 'running',
        sessionId: convId,
        autoArchived,
        context: cap,
        toolCallCount: turnState.recentActivities?.length || 0,
        currentAction,
        currentActionSpec: currentActionObj,
        recentActions,
        message: `AgY ${convId.slice(0, 8)} 等待 ${pendingBgCount} 个后台任务完成 (${Math.round((bgNow - startedAt) / 1000)}s)...`,
      });
      continue;
    }
    pendingBgQuietSince = 0;

    if (isAgyTerminalState(lsState)) {
      if (!idleSince) idleSince = Date.now();
    } else {
      idleSince = 0;
    }

    const now = Date.now();
    const idleMs = idleSince ? now - idleSince : 0;
    const ghostBgSettleMs = rp.isolated ? 0 : 4_000;
    if (pendingBgCount > 0 && bgCheck.isGhostCleared && idleMs < ghostBgSettleMs) {
      await onAttemptState?.({ knownPendingTaskIds: Array.from(knownPendingTaskIds) });
      onProgress?.({
        stage: 'running',
        phase: 'running',
        sessionId: convId,
        autoArchived,
        context: cap,
        toolCallCount: turnState.recentActivities?.length || 0,
        currentAction,
        currentActionSpec: currentActionObj,
        recentActions,
        message: `AgY ${convId.slice(0, 8)} 已检测到产出与空闲态，等待后台任务收尾确认 (${Math.round((now - startedAt) / 1000)}s)...`,
      });
      continue;
    }

    const effectiveTurnState = bgCheck.isGhostCleared
      ? {
          ...turnState,
          pendingBackgroundTaskIds: [],
          backgroundTasksEvidence: 'confirmed_empty',
        }
      : turnState;

    onProgress?.({
      stage: 'running',
      phase: 'running',
      sessionId: convId,
      autoArchived,
      context: cap,
      toolCallCount: turnState.recentActivities?.length || 0,
      activities: turnState.recentActivities || [],
      currentAction,
      currentActionSpec: currentActionObj,
      recentActions,
      message: cap?.available
        ? `AgY ${convId.slice(0, 8)} 运行中 · 上下文 ${cap.pct}% (${Math.round((Date.now() - startedAt) / 1000)}s)`
        : `AgY ${convId.slice(0, 8)} 运行中 (${Math.round((Date.now() - startedAt) / 1000)}s)`,
    });

    const evalRes = evaluateAgyPollState({
      turnState: effectiveTurnState,
      lsState,
      beforeStepIndex,
      expectStructuredJson,
      hasFileResult,
      hookStopped,
      latestHasToolCalls: Boolean(cap?.latestHasToolCalls),
      quietMs: now - quietSince,
      idleMs,
      autoRetries,
      maxAutoRetries,
      effectiveWritePolicy: writePolicy,
      deliveryState: 'running',
      ...(typeof endpoint.silentCrashConfirmMs === 'number' ? { silentCrashConfirmMs: endpoint.silentCrashConfirmMs } : {}),
      ...(typeof endpoint.launchStallConfirmMs === 'number' ? { launchStallConfirmMs: endpoint.launchStallConfirmMs } : {}),
      matchedReply: reply,
      matchedViaResultFile: matchRes.status === 'matched_result_file_only',
    });

    if (evalRes.status === 'done' && (reply || matchRes.status === 'matched_result_file_only')) {
      // Single stop-evidence authority (R1-7, R2-6, R2-10):
      // Separate file-receipt attribution from chat-reply attribution — when completed via fresh external
      // receipt file after an external user message, NEVER claim post-interjection chat text as `replyText`!
      const replyContent = reply ? reply.content : '';
      const replyStepIdx = reply ? reply.stepIndex : null;
      const agyToolCallCount = (turnState.recentActivities || []).filter(
        (a) => a && a.key !== 'user_input' && a.key !== 'final_reply' && a.key !== 'error',
      ).length;
      await onAttemptState?.({
        deliveryState: 'terminal',
        workCompletedEvidence: true,
        toolCallCount: agyToolCallCount,
        replyStepIndex: replyStepIdx,
        lastObservedLsState: lsState || null,
        lastBackgroundTasksEvidence: effectiveTurnState.backgroundTasksEvidence,
      });
      if (replyFilePath && replyContent) {
        await ensureDir(path.dirname(replyFilePath));
        await fs.writeFile(replyFilePath, replyContent, 'utf8');
      }
      const finalCap = await getAgyContextCapacity(convId, rp, { forceRefresh: true });
      await archiveManagedSession();
      return {
        provider: 'agy',
        sessionId: convId,
        autoArchived,
        replyText: replyContent,
        replyStepIndex: replyStepIdx,
        toolCallCount: agyToolCallCount,
        matchedViaResultFile: matchRes.status === 'matched_result_file_only',
        context: finalCap,
        readOnlyEnforced: isReadonlyRole,
        workCompletedEvidence: true,
        lsTerminalProven: isAgyTerminalState(lsState) && effectiveTurnState.backgroundTasksEvidence === 'confirmed_empty',
      };
    }

    if (evalRes.status === 'effect_unknown') {
      await onAttemptState?.({
        deliveryState: 'running',
        settlementState: 'effect_unknown',
        lastObservedLsState: lsState || null,
        lastBackgroundTasksEvidence: turnState.backgroundTasksEvidence,
      });
      const err = new Error(`AgY (${convId.slice(0, 8)}) ${evalRes.error}`);
      err.errorCode = evalRes.errorCode || 'effect_unknown';
      err.effectUnknown = true;
      throw err;
    }

    if (evalRes.status === 'fatal') {
      if (isAgyTerminalState(lsState) && turnState.pendingBackgroundTaskIds.length === 0) {
        await archiveManagedSession();
      }
      const err = new Error(`AgY (${convId.slice(0, 8)}) ${evalRes.error}`);
      err.errorCode = evalRes.errorCode || 'PROVIDER_FATAL_ERROR';
      throw err;
    }

    if (evalRes.status === 'retry') {
      autoRetries += 1;
      const backoffMs = retryDelaysMs[Math.min(autoRetries - 1, retryDelaysMs.length - 1)] || 15_000;
      const waitSec = Math.max(1, Math.round(backoffMs / 1000));
      const logMsg = `🔁 检测到 AgY (${convId.slice(0, 8)}) 瞬时中断，${waitSec} 秒后自动唤醒续跑（第 ${autoRetries}/${maxAutoRetries} 次）...`;
      onProgress?.({
        stage: 'retrying',
        phase: 'retrying',
        sessionId: convId,
        context: cap,
        retryCount: autoRetries,
        statusCode: evalRes.errorCode || 'PROVIDER_TRANSIENT_ERROR',
        message: logMsg,
        logText: logMsg,
      });

      await sleep(backoffMs, signal);

      const [recheckLs, recheckTurn, recheckFile] = await Promise.all([
        queryAgyRunState(convId, rp),
        inspectAgyTurnState(convId, beforeStepIndex, {
          runtimePaths: rp,
          sinceByteOffset: beforeIdentity?.byteOffset ?? null,
          expectedTranscriptIdentity: beforeIdentity,
          knownPendingTaskIds: Array.from(knownPendingTaskIds),
        }),
        hasFreshValidJsonFile(resultFilePath, startedAt),
      ]);
      const recheckMatch = matchAgyAttemptReply(recheckTurn.parsedSteps || [], {
        beforeStepIndex,
        attemptNonce: effectiveNonce,
        ownedPromptNonces,
        expectExternalResultFile: Boolean(resultFilePath),
        hasFreshResultFile: Boolean(recheckFile),
        turnTerminal: isAgyTerminalState(recheckLs) && recheckTurn.pendingBackgroundTaskIds.length === 0,
      });
      // Unified post-sleep re-verification (R1-3, R2-4):
      // 1) Immediately fail closed on external user interjection during backoff!
      if (recheckMatch.status === 'external_interjection') {
        await onAttemptState?.({
          deliveryState: 'running',
          settlementState: 'unsettled',
          pauseKind: 'agy_external_interjection',
          lastObservedLsState: recheckLs || null,
          lastBackgroundTasksEvidence: recheckTurn.backgroundTasksEvidence,
        });
        const err = new Error('退避等待期间检测到该 AgY 对话插入了外部用户发言，已取消自动续跑并暂停');
        err.pauseKind = 'agy_external_interjection';
        throw err;
      }
      // 2) If conversation resumed/finished on its own during backoff, return to main poll loop without sending retry
      if (
        recheckLs === 'RUN_STATE_RUNNING' ||
        recheckTurn.pendingBackgroundTaskIds.length > 0 ||
        (recheckMatch.status === 'matched' && !recheckTurn.endedWithError && !recheckTurn.endedMidTurn) ||
        recheckMatch.status === 'matched_result_file_only' ||
        recheckFile
      ) {
        quietSince = Date.now();
        idleSince = 0;
        continue;
      }
      // 3) Re-verify the exact same single `canReexecuteAttempt` gate right before sending `retryPrompt`!
      const recheckLsProven =
        writePolicy === 'workspace-write' ? recheckLs === 'RUN_STATE_IDLE' : isAgyTerminalState(recheckLs);
      const recheckBgEmpty = recheckTurn.backgroundTasksEvidence === 'confirmed_empty';
      const recheckGate = canReexecuteAttempt(
        {
          effectiveWritePolicy: writePolicy,
          deliveryState: 'running',
          executionStopState:
            recheckLsProven && recheckTurn.pendingBackgroundTaskIds.length === 0 && recheckBgEmpty
              ? 'confirmed_stopped'
              : 'unverified',
          settlementState: 'unsettled',
        },
        'auto_retry',
        { sameConversationContinue: true },
      );
      if (!recheckGate.allowed) {
        await onAttemptState?.({
          deliveryState: 'running',
          settlementState: 'effect_unknown',
          lastObservedLsState: recheckLs || null,
          lastBackgroundTasksEvidence: recheckTurn.backgroundTasksEvidence,
        });
        const err = new Error(
          `AgY (${convId.slice(0, 8)}) 自动续跑前复检未通过（状态=${String(recheckLs || 'unknown')}，日志=${recheckTurn.backgroundTasksEvidence}）：${recheckGate.reason}`,
        );
        err.errorCode = recheckGate.code || 'unverified_in_flight';
        err.effectUnknown = true;
        throw err;
      }

      // Register managed sub-nonce BEFORE dispatching retry so it never self-triggers external_interjection (R1-5)
      const retryNonce = `${effectiveNonce}:r${autoRetries}`;
      ownedPromptNonces.push(retryNonce);

      // Deadborn brand-new read-only session self-heal:
      // If a newly created read-only AgY conversation stalled at step 0 with ZERO `PLANNER_RESPONSE`
      // steps (0 tokens, never booted), `send-message` piles up in `messages/undelivered/` forever.
      // Abandon the deadborn shell cleanly and spawn a fresh read-only conversation instead!
      const hasAnyPlannerStep = (recheckTurn.parsedSteps || []).some((s) => s?.type === 'PLANNER_RESPONSE');
      const isEmptyOrDeadbornManagedReadonly =
        newConversation || (creationOrigin !== 'user_existing' && beforeStepIndex <= 0);
      const shouldRespawnDeadbornReadonly = Boolean(
        isEmptyOrDeadbornManagedReadonly &&
          isReadonlyRole &&
          !requireSameSession &&
          !hasAnyPlannerStep &&
          !recheckTurn.latestReply &&
          recheckTurn.pendingBackgroundTaskIds.length === 0,
      );

      if (shouldRespawnDeadbornReadonly) {
        const prevConvId = convId;
        await onAttemptState?.({
          ownedPromptNonces: [...ownedPromptNonces],
          retryCount: autoRetries,
        });
        const respawnPrompt = buildAgyLauncherPrompt(promptFilePath, {
          expectStructuredJson,
          useResultFile: Boolean(resultFilePath),
          attemptNonce: retryNonce,
        });
        const respawned = await spawnNewAgyConversation(respawnPrompt);
        convId = respawned.convId;
        beforeIdentity = respawned.beforeIdentity;
        beforeStepIndex = -1;
        lastSeenActivityStep = -1;
        autoArchived = false;
        pendingBgQuietSince = 0;
        quietSince = Date.now();
        idleSince = 0;
        await onAttemptState?.({
          deliveryState: 'running',
          executionStopState: 'still_running',
          sessionId: convId,
          replacedDeadbornSessionId: prevConvId,
          transcriptIdentity: beforeIdentity,
          ownedPromptNonces: [...ownedPromptNonces],
          retryCount: autoRetries,
        });
        registerCurrentLiveNudge();
        if (signal?.aborted) throw new Error('ABORTED');
        // Archive ONLY the confirmed-idle retired deadborn shell, never the newly running replacement!
        await archiveManagedSession(prevConvId, { emitState: false });
        if (signal?.aborted) throw new Error('ABORTED');
        const respawnMsg = `♻️ 检测到全新只读 AgY 会话 (${prevConvId.slice(0, 8)}) 0 步哑火未启动，已自动换新会话 ${convId.slice(0, 8)} 接班（第 ${autoRetries}/${maxAutoRetries} 次）`;
        onProgress?.({
          stage: 'running',
          phase: 'running',
          sessionId: convId,
          autoArchived,
          context: cap,
          retryCount: autoRetries,
          message: respawnMsg,
          logText: respawnMsg,
        });
        continue;
      }

      await onAttemptState?.({
        ownedPromptNonces: [...ownedPromptNonces],
        retryCount: autoRetries,
      });

      const retryPrompt = buildAgyAutoRetryPrompt(promptFilePath, {
        retryNum: autoRetries,
        maxRetries: maxAutoRetries,
        expectStructuredJson,
        useResultFile: Boolean(resultFilePath),
        isWritable: writePolicy === 'workspace-write',
        retryNonce,
      });
      await execAgentApi(['send-message', convId, retryPrompt], signal, rp);
      if (signal?.aborted) throw new Error('ABORTED');
      quietSince = Date.now();
      idleSince = 0;
      const wokenMsg = `✅ 已自动唤醒 AgY (${convId.slice(0, 8)}) 接着刚才进度继续（第 ${autoRetries}/${maxAutoRetries} 次）`;
      onProgress?.({
        stage: 'running',
        phase: 'running',
        sessionId: convId,
        autoArchived,
        context: cap,
        retryCount: autoRetries,
        message: wokenMsg,
        logText: wokenMsg,
      });
    }
  }

  throw new Error(`等待 AgY (${convId.slice(0, 8)}) 回复超时（超过 ${Math.round(maxWaitMs / 60000)} 分钟）`);
}

