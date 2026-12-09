import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { spawn } from 'node:child_process';
import {
  DEFAULT_RUNTIME_PATHS,
  resolveRuntimePaths,
  resolveCodexExe,
  buildCodexSpawnSpec,
  ensureDir,
} from '../paths.mjs';
import { getCodexContextCapacity } from '../context-tail.mjs';
import {
  execFileAsync,
  UUID_RE,
  getProcessFingerprint,
  killProcessTree,
  attachWindowsJobContainment,
} from './process-guard.mjs';
import {
  buildCodexReadonlyStartupFlags,
  resolveCodexTurnOptions,
  CodexAppServerClient,
  probeCodexCliCapabilities,
  verifyEffectiveCodexReadonlySurface,
} from './codex-surface.mjs';
import { listAllTurnsPaginated } from './codex-lineage.mjs';

export function buildCodexExecArgs({ threadId, opts, tempOutPath }) {
  const commonFlags = ['-m', opts.model, ...opts.startupFlags];
  const outputFlags = ['--skip-git-repo-check', '--json', '-o', tempOutPath];
  return threadId
    ? ['exec', 'resume', ...commonFlags, ...outputFlags, threadId, '-']
    : ['exec', ...commonFlags, '-C', opts.cwd, ...outputFlags, '-'];
}

function createReadonlyProbe(codexExe, opts, cliCaps, rp) {
  return new CodexAppServerClient({
    codexExe,
    startupFlags: opts.startupFlags,
    cwd: opts.cwd,
    env: { ...process.env, CODEX_HOME: rp.codexHomeDir },
    approvalStyle: cliCaps?.approvalStyle,
  });
}

function readonlyPreflightError(message, pauseKind = 'codex_readonly_surface_unverified') {
  const err = new Error(message);
  err.pauseKind = pauseKind;
  return err;
}

export async function preflightCodexExecTurn({
  codexExe, opts, cliCaps, resumeThreadId, needTurnBoundary, runtimePaths = DEFAULT_RUNTIME_PATHS,
}) {
  if (opts.sandboxMode !== 'read-only') return [];
  const rp = resolveRuntimePaths(runtimePaths);
  const requiresBoundary = Boolean(resumeThreadId && needTurnBoundary);
  const checkOpts = {
    workspacePath: opts.cwd,
    codexHomeDir: rp.codexHomeDir,
    systemCodexDir: rp.systemCodexDir,
    readonlyMcpAllowlist: opts.readonlyMcpAllowlist,
    cliCaps,
  };
  if (cliCaps?.configReadSupport === 'unsupported') {
    if (requiresBoundary) {
      throw readonlyPreflightError('旧版 Codex 协议无法核实盲审续跑的既有回合边界，已在派发前中止');
    }
    const check = await verifyEffectiveCodexReadonlySurface({ ...checkOpts, channel: 'exec' });
    if (!check.ok) {
      throw readonlyPreflightError('Codex 只读安全边界核验未通过：' + check.violations.join('；'));
    }
    return [];
  }

  // Even an unknown capability must pass the live config/read proof. The very same
  // connection supplies the pre-resume boundary for blind review and format nudges.
  const client = createReadonlyProbe(codexExe, opts, cliCaps, rp);
  try {
    await client.start();
    await client.initialize({ experimentalApi: true });
    const check = await verifyEffectiveCodexReadonlySurface({ ...checkOpts, channel: 'app-server', client });
    if (!check.ok) {
      throw readonlyPreflightError('Codex 只读安全边界核验未通过：' + check.violations.join('；'));
    }
    if (!requiresBoundary) return [];
    const turns = await listAllTurnsPaginated(client, resumeThreadId, { timeoutBudgetMs: 8000 });
    if (!turns.complete || turns.items.some((turn) => !turn?.id)) {
      throw readonlyPreflightError('无法完整核实 Codex 续跑前的回合边界，已在派发前中止', 'thread_exclusivity_unverified');
    }
    return turns.items.map((turn) => turn.id);
  } catch (err) {
    if (err?.pauseKind) throw err;
    throw readonlyPreflightError('Codex 在线只读预检未通过：' + (err?.message || String(err)));
  } finally {
    await client.close().catch(() => {});
  }
}

async function resolveCompletedExecTurnId({ codexExe, opts, cliCaps, threadId, beforeTurnIds, rp }) {
  if (!threadId) return null;
  const client = createReadonlyProbe(codexExe, opts, cliCaps, rp);
  try {
    await client.start();
    await client.initialize({ experimentalApi: true });
    const turns = await listAllTurnsPaginated(client, threadId, { timeoutBudgetMs: 8000 });
    if (!turns.complete) return null;
    const before = new Set(beforeTurnIds);
    const added = turns.items.filter((turn) => !before.has(turn.id));
    return added.length === 1 && added[0].status === 'completed' ? added[0].id || null : null;
  } catch {
    // Recovery can still locate the one new turn from the durable pre-dispatch boundary.
    return null;
  } finally {
    await client.close().catch(() => {});
  }
}

const CODEX_SAFE_FILENAME_RE = /([A-Za-z0-9._-]+\.(?:mjs|cjs|js|jsx|ts|tsx|py|md|json|css|html|toml|yaml|yml|sql|sh|ps1))\b/i;

/**
 * Formats a safe, structured Fig-1-style action descriptor for an official Codex item event
 * without ever exposing reply text, reasoning text, shell output, or review conclusions.
 */
export function formatSafeCodexItemActivity(item, { sandboxMode = 'read-only' } = {}) {
  if (!item || typeof item !== 'object') return null;
  const type = String(item.type || '').replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
  if (type === 'commandExecution') {
    const cmdStr = typeof item.command === 'string'
      ? item.command
      : Array.isArray(item.command)
        ? item.command.join(' ')
        : '';
    const m = cmdStr.match(CODEX_SAFE_FILENAME_RE);
    const base = m?.[1] ? m[1].slice(0, 32) : '';
    if (base) {
      return { key: `cmd:${base}`, actionKind: 'read_file', targetFile: base, label: `检查 ${base}` };
    }
    return {
      key: `cmd:${item.id || 'exec'}`,
      actionKind: sandboxMode === 'read-only' ? 'run_readonly_cmd' : 'run_cmd',
      targetFile: '',
      label: sandboxMode === 'read-only' ? '执行只读核查命令' : '执行终端命令',
    };
  }
  if (type === 'fileChange') {
    return { key: `file:${item.id || 'change'}`, actionKind: 'edit_file', targetFile: '', label: '修改工作区文件' };
  }
  if (type === 'mcpToolCall') {
    return { key: `mcp:${item.id || 'call'}`, actionKind: 'tool_generic', targetFile: '', label: '调用核查工具' };
  }
  if (type === 'collabAgentToolCall' || type === 'collabToolCall' || /subagent|spawn_agent/i.test(type)) {
    return { key: `subagent:${item.id || 'spawn'}`, actionKind: 'subagent', targetFile: '', label: '派发并行子核查' };
  }
  if (type === 'reasoning') {
    return { key: `reasoning:${item.id || 'think'}`, actionKind: 'reasoning', targetFile: '', label: '深度思考分析' };
  }
  if (type === 'agentMessage') {
    if (item.phase === 'final_answer') {
      return { key: `msg:final:${item.id || ''}`, actionKind: 'writing_reply', targetFile: '', label: '整理最终结论' };
    }
    return { key: `msg:commentary:${item.id || ''}`, actionKind: 'reasoning', targetFile: '', label: '梳理核查思路' };
  }
  return null;
}

/**
 * The sole business execution channel. App-server is used exclusively for read-only
 * preflight / recovery evidence; no interactive thread or turn is created through RPC.
 */
async function runCodexExecTurn({
  codexExe, opts, cliCaps, resumeThreadId, beforeTurnIds, needTurnBoundary,
  promptText, replyFilePath, attemptId, runtimePaths: rp, onAttemptState, signal, onProgress,
}) {
  const safeAttemptTag = crypto.createHash('sha256').update(String(attemptId)).digest('hex').slice(0, 12);
  const tempOutPath = path.join(rp.tmpBaseDir, 'rh-codex-out-' + safeAttemptTag + '-' + crypto.randomBytes(4).toString('hex') + '.txt');
  const args = buildCodexExecArgs({ threadId: resumeThreadId, opts, tempOutPath });
  const spec = buildCodexSpawnSpec(codexExe, args);
  const env = { ...process.env, CODEX_HOME: rp.codexHomeDir, REVIEW_HUB_ATTEMPT_ID: attemptId };
  let capturedThreadId = resumeThreadId || null;
  let capturedTurnId = null;
  let sawTurnCompleted = false;
  let lastAgentMsg = '';
  let lastErrorMsg = '';
  let stderrTail = '';
  let eventCount = 0;
  let toolCallCount = 0;
  const recentActions = [];
  let child = null;
  let jobHold = null;
  let jobReleased = true;
  let rootStopped = false;
  let processExitCode = null;
  let ledgerAdvanced = false;
  let terminalStatusRecorded = false;
  let setupPromise = Promise.resolve();
  let eventWrites = Promise.resolve();
  let stopPromise = null;

  const stopChild = () => {
    if (!child?.pid || rootStopped) return Promise.resolve();
    if (!stopPromise) {
      stopPromise = killProcessTree(child, { pgid: process.platform !== 'win32' ? child.pid : null })
        .then((res) => { rootStopped = rootStopped || Boolean(res?.stopped); })
        .catch(() => {});
    }
    return stopPromise;
  };
  const releaseJobHold = async () => {
    if (!jobHold?.release) return;
    const holder = jobHold;
    jobHold = null;
    const res = await holder.release().catch(() => ({ released: false }));
    jobReleased = Boolean(res?.released);
  };
  const stopEvidence = () => ({
    processStopped: Boolean(rootStopped && jobReleased),
    rootStopped,
    jobReleased,
    exitCode: processExitCode,
  });

  await onAttemptState?.({
    deliveryState: 'not_sent',
    codexChannel: 'exec',
    sessionId: capturedThreadId,
    beforeTurnIds,
  });
  if (signal?.aborted) throw new Error('ABORTED');

  try {
    await new Promise((resolve, reject) => {
      child = spawn(spec.cmd, spec.args, {
        cwd: opts.cwd,
        env,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve();
      };
      const onAbort = () => {
        void stopChild();
        done(new Error('ABORTED'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      const publishProgress = (item, completed) => {
        const activity = formatSafeCodexItemActivity(item, { sandboxMode: opts.sandboxMode });
        if (activity) {
          const key = item.id ? `${item.type}:${item.id}` : activity.key;
          const existing = recentActions.find((entry) => entry.key === key);
          const now = new Date().toISOString();
          if (existing) {
            existing.done = completed;
            existing.at = now;
          } else {
            for (const entry of recentActions) entry.done = true;
            const tail = recentActions.at(-1);
            if (tail?.baseLabel === activity.label) {
              tail.count += 1;
              Object.assign(tail, { key, label: `${tail.baseLabel} ×${tail.count}`, at: now, done: completed });
            } else {
              recentActions.push({ ...activity, key, baseLabel: activity.label, lineRange: '', count: 1, at: now, done: completed });
              if (recentActions.length > 8) recentActions.shift();
            }
            if (['read_file', 'run_readonly_cmd', 'run_cmd', 'edit_file', 'tool_generic', 'subagent'].includes(activity.actionKind)) {
              toolCallCount += 1;
            }
          }
        }
        const current = recentActions.at(-1);
        const currentActionSpec = current && !current.done
          ? { ...current }
          : { actionKind: 'reasoning', label: '正在综合分析中' };
        try {
          onProgress?.({
            stage: 'running',
            phase: 'running',
            sessionId: capturedThreadId,
            codexChannel: 'exec',
            eventCount,
            toolCallCount,
            currentAction: currentActionSpec.label,
            currentActionSpec,
            recentActions: recentActions.map((entry) => ({ ...entry })),
            message: 'Codex 后台会话运行中',
          });
        } catch {
          // A progress subscriber must not interrupt the execution stream or stop evidence.
        }
      };
      const handleExecLine = (line) => {
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          return;
        }
        if (!event || typeof event !== 'object') return;
        eventCount += 1;
        if (event.type === 'thread.started') {
          const sid = event.thread_id || event.threadId || event.session_id || '';
          if (typeof sid === 'string' && UUID_RE.test(sid)) {
            if (capturedThreadId && capturedThreadId !== sid) {
              const err = new Error('Codex exec resume 返回了不同的会话 ID，已拒绝采纳');
              err.code = 'SAME_SESSION_MISMATCH';
              done(err);
              void stopChild();
              return;
            }
            if (!capturedThreadId) {
              capturedThreadId = sid;
              // Persist the new session as soon as stdout discloses its official ID.
              eventWrites = eventWrites.then(() => onAttemptState?.({ sessionId: sid, codexChannel: 'exec' }));
              eventWrites.catch((err) => { done(err); void stopChild(); });
            }
          }
        }
        const turnId = event.turn_id || event.turnId || event.turn?.id || event.payload?.turn_id;
        if (!capturedTurnId && typeof turnId === 'string' && turnId) capturedTurnId = turnId;
        if (event.type === 'turn.completed') sawTurnCompleted = true;
        if (event.type === 'turn.failed' || event.type === 'error') {
          const message = [event.error?.message, event.message].find((value) => typeof value === 'string' && value.trim());
          if (message) lastErrorMsg = message.trim();
        }
        if (event.type === 'item.completed' && ['agent_message', 'agentMessage'].includes(event.item?.type)) {
          if (typeof event.item.text === 'string' && (event.item.phase == null || event.item.phase === 'final_answer')) {
            lastAgentMsg = event.item.text;
          }
        } else if (event.type === 'agent_message' && typeof event.message === 'string') {
          lastAgentMsg = event.message;
        }
        const isItemEvent = event.type === 'item.started' || event.type === 'item.completed';
        publishProgress(isItemEvent ? event.item : null, event.type === 'item.completed');
      };

      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      let lineBuf = '';
      child.stdout.on('data', (chunk) => {
        lineBuf += stdoutDecoder.write(chunk);
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() || '';
        for (const line of lines) handleExecLine(line);
      });
      child.stderr.on('data', (chunk) => {
        stderrTail = (stderrTail + stderrDecoder.write(chunk)).slice(-1500);
      });
      child.stdin?.on('error', (err) => done(err));
      child.on('error', (err) => done(err));
      child.on('close', (code) => {
        lineBuf += stdoutDecoder.end();
        stderrTail = (stderrTail + stderrDecoder.end()).slice(-1500);
        if (lineBuf.trim()) handleExecLine(lineBuf);
        rootStopped = true;
        processExitCode = typeof code === 'number' ? code : null;
        if (signal?.aborted) done(new Error('ABORTED'));
        else if (code === 0) done();
        else done(new Error('Codex exec 退出异常 (code ' + code + '): ' + (stderrTail.trim() || lastErrorMsg).slice(0, 260)));
      });

      setupPromise = (async () => {
        if (signal?.aborted) {
          onAbort();
          return;
        }
        if (!child.pid) return; // The spawn error handler will settle without dispatching.
        if (process.platform === 'win32' && child.pid) {
          jobHold = await attachWindowsJobContainment(child.pid);
          jobReleased = !jobHold?.contained;
          if (settled || signal?.aborted) return;
          if (!jobHold?.contained) {
            // If `codex.exe` already exited before containment attached, let `child.on('close')` report the real CLI error!
            if (rootStopped || child.exitCode !== null) {
              await new Promise((r) => setTimeout(r, 80));
              if (settled || signal?.aborted) return;
            }
            const why = [jobHold?.mode, jobHold?.detail].filter(Boolean).join(': ');
            const err = new Error(
              `Windows Job Object 强内核收容绑定失败${why ? ` (${why})` : ''}，已在发送首条业务指令前中止 exec`,
            );
            err.code = 'CONTAINMENT_FAILED';
            throw err;
          }
        }
        const fp = child.pid ? await getProcessFingerprint(child.pid) : null;
        if (settled || signal?.aborted) return;
        // The durable ledger and kernel containment must be ready before stdin receives the prompt.
        ledgerAdvanced = true;
        await onAttemptState?.({
          deliveryState: 'running',
          executionStopState: 'still_running',
          codexChannel: 'exec',
          sessionId: capturedThreadId,
          childProcessFingerprint: {
            childPid: child.pid || 0,
            pgid: process.platform !== 'win32' ? child.pid || 0 : 0,
            processStartTimeMs: fp?.processStartTimeMs || Date.now(),
            exePath: fp?.exePath || codexExe,
            attemptEnvMarker: attemptId,
            jobOrCgroupContained: Boolean(jobHold?.contained),
            containmentMode: jobHold?.mode || 'uid_env_scan',
          },
        });
        if (settled || signal?.aborted) return;
        child.stdin.end(promptText, 'utf8');
      })();
      setupPromise.catch((err) => done(err));
    });

    await setupPromise;
    await eventWrites;
    await releaseJobHold();

    let replyText = '';
    try {
      replyText = (await fs.readFile(tempOutPath, 'utf8')).trim();
    } catch {} finally {
      await fs.unlink(tempOutPath).catch(() => {});
    }
    if (!replyText && sawTurnCompleted) replyText = lastAgentMsg.trim();

    const terminalProven = sawTurnCompleted && processExitCode === 0;
    const workCompleted = Boolean(replyText && capturedThreadId);
    if (needTurnBoundary && workCompleted && !capturedTurnId) {
      capturedTurnId = await resolveCompletedExecTurnId({
        codexExe, opts, cliCaps, threadId: capturedThreadId, beforeTurnIds, rp,
      });
    }
    await onAttemptState?.({
      deliveryState: 'terminal',
      ...stopEvidence(),
      sessionId: capturedThreadId,
      toolCallCount,
      turnTerminalProven: terminalProven,
      turnTerminalStatus: workCompleted ? 'completed' : terminalProven ? 'completed_empty_reply' : 'exited_without_reply',
      workCompletedEvidence: workCompleted,
      ...(capturedTurnId ? { turnId: capturedTurnId } : {}),
    });
    terminalStatusRecorded = true;
    if (signal?.aborted) throw new Error('ABORTED');
    if (!replyText) throw new Error('Codex exec 已结束但未返回有效回复正文');
    if (!capturedThreadId) throw new Error('Codex exec 已结束但未返回官方会话 ID');
    if (replyFilePath) {
      await ensureDir(path.dirname(replyFilePath));
      await fs.writeFile(replyFilePath, replyText, 'utf8');
    }
    const finalCap = await getCodexContextCapacity(capturedThreadId, rp, { forceRefresh: true });
    if (signal?.aborted) throw new Error('ABORTED');
    return {
      provider: 'codex',
      channel: 'exec',
      sessionId: capturedThreadId,
      beforeTurnIds,
      ...(capturedTurnId ? { turnId: capturedTurnId } : {}),
      replyText,
      toolCallCount,
      context: finalCap,
      sandboxMode: opts.sandboxMode,
      workCompletedEvidence: true,
      turnTerminalProven: terminalProven,
      ...stopEvidence(),
    };
  } catch (err) {
    // Killing the process also covers a transport/ledger failure during the dispatch setup.
    // Do not retry or create a replacement thread after the dispatch boundary.
    await stopChild();
    await setupPromise.catch(() => {});
    await eventWrites.catch(() => {});
    await releaseJobHold();
    if (ledgerAdvanced) {
      const ev = stopEvidence();
      try {
        await onAttemptState?.({
          ...ev,
          ...(!terminalStatusRecorded && ev.processStopped === true ? { turnTerminalStatus: signal?.aborted ? 'aborted' : 'failed' } : {}),
        });
      } catch {}
    }
    throw signal?.aborted ? new Error('ABORTED') : err;
  } finally {
    await fs.unlink(tempOutPath).catch(() => {});
    await releaseJobHold();
  }
}

export async function runCodexTurn({
  endpoint,
  writePolicy = 'read-only',
  workspacePath,
  promptText,
  promptFilePath,
  replyFilePath,
  attemptId = '',
  creationOrigin = 'hub_spawned',
  codexChannel = '',
  requireSameSession = false,
  needTurnBoundary = false,
  runtimePaths = DEFAULT_RUNTIME_PATHS,
  onAttemptState = null,
  signal,
  onProgress,
}) {
  const resumeThreadId = endpoint.sessionId || null;
  if (resumeThreadId && (creationOrigin === 'user_existing' || codexChannel !== 'exec')) {
    const err = new Error('原 Codex 桌面对话已保留，请新建静默后台受管对话接班');
    err.pauseKind = 'borrowed_codex_thread_guard';
    throw err;
  }
  if (requireSameSession && !resumeThreadId) {
    const err = new Error('原地催补缺少已绑定的后台会话 ID');
    err.code = 'SAME_SESSION_REQUIRED';
    throw err;
  }
  if (signal?.aborted) throw new Error('ABORTED');
  const rp = resolveRuntimePaths(runtimePaths);
  const codexExe = await resolveCodexExe(rp);
  if (!codexExe) throw new Error('未找到本机 codex.exe（请确认已安装 OpenAI Codex 桌面端或 @openai/codex CLI）');

  const opts = await resolveCodexTurnOptions(endpoint, writePolicy, { workspacePath, runtimePaths: rp });
  await ensureDir(path.dirname(promptFilePath));
  await ensureDir(rp.tmpBaseDir);
  await fs.writeFile(promptFilePath, promptText, 'utf8');
  const cliCaps = opts.sandboxMode === 'read-only'
    ? await probeCodexCliCapabilities(codexExe, { runtimePaths: rp })
    : null;
  const beforeTurnIds = await preflightCodexExecTurn({
    codexExe, opts, cliCaps, resumeThreadId, needTurnBoundary, runtimePaths: rp,
  });
  if (signal?.aborted) throw new Error('ABORTED');
  return runCodexExecTurn({
    codexExe, opts, cliCaps, resumeThreadId, beforeTurnIds, needTurnBoundary,
    promptText, replyFilePath, attemptId: attemptId || 'codex-exec-' + crypto.randomUUID(),
    runtimePaths: rp, onAttemptState, signal, onProgress,
  });
}

export async function executeOfficialCodexThreadCleanup({
  threadId,
  action = 'archive', // 'archive' | 'delete'
  runtimePaths = DEFAULT_RUNTIME_PATHS,
}) {
  const rp = resolveRuntimePaths(runtimePaths);
  const codexExe = await resolveCodexExe(rp);
  if (!codexExe) return { ok: false, error: '未找到本机 Codex 可执行文件' };

  const env = { ...process.env, CODEX_HOME: rp.codexHomeDir };
  if (action === 'delete') {
    try {
      const spec = buildCodexSpawnSpec(codexExe, ['delete', '--force', threadId]);
      await execFileAsync(spec.cmd, spec.args, { env, timeout: 15_000, windowsHide: true });
      return { ok: true, action: 'delete' };
    } catch (err) {
      return { ok: false, action: 'delete', error: err?.message || String(err) };
    }
  }

  const cleanupStartupFlags = await buildCodexReadonlyStartupFlags({
    runtimePaths: rp,
    workspacePath: rp.tmpBaseDir,
  });
  const client = new CodexAppServerClient({
    codexExe,
    startupFlags: cleanupStartupFlags,
    cwd: rp.tmpBaseDir,
    env,
  });
  try {
    await client.start();
    await client.initialize({ experimentalApi: true });
    await client.rpc('thread/archive', { threadId }, 10_000);
    return { ok: true, action: 'archive' };
  } catch (err) {
    return { ok: false, action: 'archive', error: err?.message || String(err) };
  } finally {
    await client.close();
  }
}
