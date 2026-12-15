import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  DEFAULT_RUNTIME_PATHS,
  resolveRuntimePaths,
  ensureDir,
  getRunArtifactsDir,
  isAbsoluteWorkspacePath,
} from './paths.mjs';
import { findCodexSessionFile } from './context-tail.mjs';
import { runEndpointTurn } from './providers.mjs';
import {
  resolveParticipantCreationOrigin,
  acquireSessionLockWithReclaim,
  releaseAtomicLock,
  shouldAutoHideManagedSession,
  getEffectiveStepParticipantIds,
} from './engine.mjs';
import { DIRECT_CHAT_USER_MARKER } from './prompts.mjs';

const DIRECT_CHAT_HEADER = '# 总控台 · 用户直接对话消息';
const MAX_TAIL_BYTES = 2 * 1024 * 1024;
const MAX_MSG_CHARS = 8000;

function isSlotReadonlyOnly(run, pid, ep, spawned) {
  if (!ep) return true;
  if (ep.defaultWritePolicy === 'read-only') return true;
  if (spawned?.readonlyProfile === true) return true;
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  const assignedSteps = steps.filter((s) => Array.isArray(s?.participants) && s.participants.includes(pid));
  if (assignedSteps.length > 0 && assignedSteps.every((s) => s.kind === 'parallel_review' || s.kind === 'gate')) {
    return true;
  }
  return false;
}

/**
 * Single authoritative direct-chat eligibility & safety gate shared by MCP tools,
 * orchestrator dispatch, and UI controls:
 *  - Blocks reading & sending to active blind-review participants during an in-flight `parallel_review`
 *  - Blocks sending while the run is actively running (prevents concurrent mid-turn collision)
 *  - Enforces Codex Option A permanent protection for user-existing / Desktop-taken-over threads
 *  - Locks read-only reviewers strictly to `read-only` even if caller passes `allowWrite: true`
 */
export function evaluateDirectChatEligibility(run, pid, { mode = 'read' } = {}) {
  const cleanPid = String(pid || '').trim();
  const ep = run?.participants?.[cleanPid] || null;
  if (!run || !ep) {
    return {
      ok: false,
      canRead: false,
      canSend: false,
      canToggleWrite: false,
      isReadonlyLocked: true,
      provider: '',
      sessionId: '',
      label: cleanPid || '未知角色',
      readReason: '未找到对应的参与角色',
      sendReason: '未找到对应的参与角色',
    };
  }

  const provider = ep.provider || 'agy';
  const sessionId = String(ep.sessionId || '').trim();
  const label = ep.label || cleanPid;
  const spawned = (run.spawnedSessions || []).find(
    (s) => s?.provider === provider && s?.sessionId === sessionId,
  ) || null;
  const isReadonlyLocked = isSlotReadonlyOnly(run, cleanPid, ep, spawned);

  if (!sessionId) {
    const msg = '该角色尚未启动过对话，请先运行一轮建立会话后再直接交流';
    return {
      ok: false,
      canRead: false,
      canSend: false,
      canToggleWrite: false,
      isReadonlyLocked,
      provider,
      sessionId: '',
      label,
      readReason: msg,
      sendReason: msg,
    };
  }

  const isRunning = run.status === 'running' || String(run.status || '').startsWith('running_');
  const curStep = run.steps?.[run.currentStepIndex || 0] || null;
  const activePids = isRunning && curStep ? getEffectiveStepParticipantIds(run, curStep) : [];
  const isActiveStepParticipant = Boolean(isRunning && activePids.includes(cleanPid));
  const inActiveBlindReview = Boolean(
    isRunning &&
      curStep?.kind === 'parallel_review' &&
      Array.isArray(curStep.participants) &&
      curStep.participants.includes(cleanPid),
  );
  if (inActiveBlindReview) {
    const msg = '并行盲审进行中，为防串话泄密暂不可查看或自由插话评审对话，请等本轮双审交卷后再试';
    return {
      ok: false,
      canRead: false,
      canSend: false,
      canToggleWrite: false,
      canBlindSafeWake: provider === 'agy',
      liveNudgeMode: false,
      isReadonlyLocked: true,
      provider,
      sessionId,
      label,
      readReason: msg,
      sendReason: msg,
    };
  }

  let canSend = true;
  let sendReason = '';
  let liveNudgeMode = false;
  if (isRunning) {
    if (provider === 'agy' && isActiveStepParticipant) {
      canSend = true;
      liveNudgeMode = true;
      sendReason = '';
    } else if (provider === 'codex' && isActiveStepParticipant) {
      canSend = false;
      sendReason =
        '当前 Codex 后台回合正在运行中，暂不支持中途插话；请先点击「立即急停」或等待本轮结束（现在仍可只读查看记录）';
    } else {
      canSend = false;
      sendReason =
        '当前工单正在运行其他角色，请等待本阶段结束或点击「立即急停」后再给该角色发消息（现在仍可只读查看记录）';
    }
  } else if (provider === 'codex') {
    const origin = resolveParticipantCreationOrigin(ep, run.spawnedSessions);
    const takenOver = Boolean(ep.userTakenOver || spawned?.userTakenOver);
    const isManagedExec = origin === 'hub_spawned' && spawned?.codexChannel === 'exec';
    if (takenOver || !isManagedExec) {
      canSend = false;
      sendReason =
        '该 Codex 对话属于你已有的或桌面端已接管的会话（按方案 A 永久保护），请直接在 Codex 桌面端与其交流（此处仍可查看记录）';
    }
  }

  const canToggleWrite = Boolean(canSend && !isReadonlyLocked && !liveNudgeMode);
  const ok = mode === 'send' ? canSend : true;

  return {
    ok,
    canRead: true,
    canSend,
    canToggleWrite,
    canBlindSafeWake: false,
    liveNudgeMode,
    isReadonlyLocked,
    provider,
    sessionId,
    label,
    model: ep.model || '',
    effort: ep.effort || '',
    readReason: '',
    sendReason,
  };
}

async function readTailLines(filePath, maxBytes = MAX_TAIL_BYTES) {
  const st = await fs.stat(filePath);
  if (!st.isFile() || st.size === 0) return [];
  const readLen = Math.min(st.size, maxBytes);
  const offset = st.size - readLen;
  const fh = await fs.open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(readLen);
    const { bytesRead } = await fh.read(buf, 0, readLen, offset);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const parts = text.split(/\r?\n/);
    if (offset > 0 && parts.length > 0) parts.shift();
    return parts.filter((l) => l.trim().length > 0);
  } finally {
    await fh.close();
  }
}

function clipText(raw, maxChars = MAX_MSG_CHARS) {
  const s = String(raw || '').trim();
  if (s.length <= maxChars) return { text: s, truncated: false };
  return { text: `${s.slice(0, maxChars)}\n...(已截断，共 ${s.length} 字)`, truncated: true };
}

function extractDirectChatUserTextFromPrompt(promptContent) {
  const s = String(promptContent || '');
  const markerIdx = s.indexOf(DIRECT_CHAT_USER_MARKER);
  if (markerIdx >= 0) {
    return s.slice(markerIdx + DIRECT_CHAT_USER_MARKER.length).trim();
  }
  return '';
}

function summarizeHubPrompt(promptContent) {
  const lines = String(promptContent || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const heading = lines.find((l) => l.startsWith('#'))?.replace(/^#+\s*/, '') || '总控台任务派发';
  const snippet = lines
    .filter((l) => !l.startsWith('#') && !l.startsWith('```'))
    .slice(0, 3)
    .join('\n')
    .slice(0, 260);
  return snippet ? `${heading}\n${snippet}${snippet.length >= 260 ? '...' : ''}` : heading;
}

async function parseAgyLauncherMessage(content, at) {
  const rawContent = String(content || '');
  const strippedTail = rawContent.replace(/<\/SYSTEM_MESSAGE>\s*$/i, '').trim();
  // Recognize inline in-flight wake-up messages BEFORE scanning `.md` paths so they render as user bubbles!
  const inlineUserText = extractDirectChatUserTextFromPrompt(strippedTail);
  if (inlineUserText) {
    return { role: 'user', tag: '运行中唤醒', at, ...clipText(inlineUserText) };
  }
  if (strippedTail.includes('[双评审总控台后台任务巡检')) {
    const cleanedCheckin = strippedTail
      .replace(/^[\s\S]*?content=/i, '')
      .replace(/\[RH-ATTEMPT:[^\]]+\]/g, '')
      .trim();
    return { role: 'hub', tag: '后台任务自动巡检', at, ...clipText(cleanedCheckin, 500) };
  }
  if (strippedTail.includes('[双评审总控台盲审安全唤醒]')) {
    return { role: 'hub', tag: '盲审安全唤醒', at, text: '已向盲审中的 AgY 发送安全唤醒提醒', truncated: false };
  }

  // Launcher prompt references a local prompt markdown file path
  const fileMatch = rawContent.match(/([A-Za-z]:[\\/][^\s"'`<>]+\.md|\/[^\s"'`<>]+\.md)/);
  if (fileMatch?.[1]) {
    try {
      const promptRaw = await fs.readFile(fileMatch[1], 'utf8');
      if (promptRaw.includes(DIRECT_CHAT_HEADER)) {
        const userText = extractDirectChatUserTextFromPrompt(promptRaw);
        if (userText) {
          const clipped = clipText(userText);
          return { role: 'user', tag: '总控台直发', at, ...clipped };
        }
      }
      const summary = summarizeHubPrompt(promptRaw);
      return { role: 'hub', tag: '总控台派发', at, text: summary, truncated: false };
    } catch {
      // Prompt file may have been cleaned up; fall through to concise launcher text
    }
  }
  const cleaned = String(content || '')
    .replace(/^[\s\S]*?content=/i, '')
    .replace(/\[RH-ATTEMPT:[^\]]+\]/g, '')
    .replace(/<\/SYSTEM_MESSAGE>\s*$/i, '')
    .trim();
  const clipped = clipText(cleaned || '总控台派发任务', 500);
  return { role: 'hub', tag: '总控台派发', at, ...clipped };
}

async function readAgyChatMessages(convId, limit, rp) {
  const fullPath = path.join(rp.agyBrainDir, convId, '.system_generated', 'logs', 'transcript_full.jsonl');
  const compactPath = path.join(rp.agyBrainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
  let targetPath = fullPath;
  try {
    await fs.access(fullPath);
  } catch {
    targetPath = compactPath;
  }
  let lines;
  try {
    lines = await readTailLines(targetPath);
  } catch {
    return [];
  }

  const out = [];
  for (const line of lines) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;
    const at = obj.created_at || '';
    const content = typeof obj.content === 'string' ? obj.content : '';

    if (obj.type === 'USER_INPUT') {
      const reqMatch = content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
      const inner = (reqMatch ? reqMatch[1] : content).trim();
      if (!inner) continue;
      if (inner.includes('[RH-ATTEMPT:')) {
        out.push(await parseAgyLauncherMessage(inner, at));
      } else {
        out.push({ role: 'user', tag: '用户', at, ...clipText(inner) });
      }
    } else if (obj.type === 'SYSTEM_MESSAGE') {
      if (content.includes('[RH-ATTEMPT:') && !/\bsender=[^\s]*\/task-/i.test(content.slice(0, 260))) {
        out.push(await parseAgyLauncherMessage(content, at));
      }
    } else if (obj.type === 'PLANNER_RESPONSE') {
      const hasToolCalls = Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0;
      if (!hasToolCalls && content.trim().length > 0) {
        out.push({ role: 'assistant', tag: '', at, ...clipText(content) });
      }
    }
  }
  return out.slice(-limit);
}

function extractCodexMessageText(payload) {
  if (!payload) return '';
  if (typeof payload.message === 'string') return payload.message;
  if (Array.isArray(payload.content)) {
    return payload.content
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  return '';
}

function isCodexBootstrapPreamble(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  return (
    t.startsWith('# AGENTS.md instructions') ||
    t.startsWith('<environment_context>') ||
    t.startsWith('<permissions instructions>') ||
    t.startsWith('<command_sessions>') ||
    t.startsWith('<collaboration_mode>') ||
    t.startsWith('<turn_aborted>')
  );
}

async function readCodexChatMessages(sessionId, limit, rp) {
  const sessionFile = await findCodexSessionFile(sessionId, rp);
  if (!sessionFile) return [];
  let lines;
  try {
    lines = await readTailLines(sessionFile);
  } catch {
    return [];
  }

  const out = [];
  for (const line of lines) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || obj.type !== 'response_item' || obj.payload?.type !== 'message') continue;
    const role = obj.payload.role;
    if (role !== 'user' && role !== 'assistant') continue;
    const text = extractCodexMessageText(obj.payload);
    if (!text) continue;
    if (role === 'user' && isCodexBootstrapPreamble(text)) continue;
    const at = obj.timestamp || '';

    if (role === 'user') {
      if (text.includes(DIRECT_CHAT_HEADER)) {
        const extracted = extractDirectChatUserTextFromPrompt(text);
        out.push({ role: 'user', tag: '总控台直发', at, ...clipText(extracted || text) });
      } else if (
        text.startsWith('# 工作流总控台') ||
        text.startsWith('# 编码实施与验证任务') ||
        text.startsWith('# 设计定稿与交接任务')
      ) {
        out.push({ role: 'hub', tag: '总控台派发', at, text: summarizeHubPrompt(text), truncated: false });
      } else {
        out.push({ role: 'user', tag: '用户', at, ...clipText(text) });
      }
    } else {
      out.push({ role: 'assistant', tag: '', at, ...clipText(text) });
    }
  }
  return out.slice(-limit);
}

/**
 * Reads the recent human-readable chat history of a participant's bound AgY or Codex session.
 */
export async function readParticipantChatHistory({
  run,
  pid,
  limit = 30,
  runtimePaths = DEFAULT_RUNTIME_PATHS,
}) {
  const rp = resolveRuntimePaths(runtimePaths);
  const eligibility = evaluateDirectChatEligibility(run, pid, { mode: 'read' });
  if (!eligibility.canRead) {
    return {
      ok: false,
      error: eligibility.readReason || '当前不可查看该对话记录',
      eligibility,
      messages: [],
    };
  }
  const safeLimit = Math.max(5, Math.min(60, Number(limit) || 30));
  const messages =
    eligibility.provider === 'codex'
      ? await readCodexChatMessages(eligibility.sessionId, safeLimit, rp)
      : await readAgyChatMessages(eligibility.sessionId, safeLimit, rp);

  return {
    ok: true,
    eligibility,
    messages,
  };
}

export function buildDirectChatPrompt({ run, label, message, allowWrite = false, isReadonlyLocked = false }) {
  const lines = [
    DIRECT_CHAT_HEADER,
    '',
    `- **工单**：${run?.title || ''} (\`${run?.id || ''}\`)`,
    `- **你的角色**：${label || ''}`,
    '- **对话说明**：这是用户在双评审总控台向你发起的**直接交流 / 定位核对消息**（不是流水线自动结算回合）。请直接用简洁、不含多余格式的大白话回复用户，**不需要输出 JSON 回执代码块**。',
  ];
  if (isReadonlyLocked || !allowWrite) {
    lines.push('- **本轮权限边界**：本轮仅作沟通与定位核对，**严禁修改任何工作区文件或写入代码**，请先直接答复用户。');
  } else {
    lines.push('- **本轮权限边界**：用户已允许你在本轮按需检查或操作工作区，但完成后请简明汇报你做了什么。');
  }
  lines.push('', DIRECT_CHAT_USER_MARKER, String(message || '').trim());
  return lines.join('\n');
}

/**
 * Sends a direct user message to a specific participant's bound session through the exact same
 * session lock (`acquireSessionLockWithReclaim`) and official provider channel (`runEndpointTurn`).
 */
export async function executeDirectChatTurn({
  store,
  runId,
  pid,
  message,
  allowWrite = false,
  runtimePaths = DEFAULT_RUNTIME_PATHS,
  runTurnFn = runEndpointTurn,
  signal = undefined,
}) {
  const rp = resolveRuntimePaths(runtimePaths);
  const cleanMsg = String(message || '').trim();
  if (!cleanMsg) {
    throw new Error('请输入要发送的消息内容');
  }
  if (cleanMsg.length > 12_000) {
    throw new Error('单条直接对话消息过长（上限 12000 字），请精简后发送');
  }

  const run = await store.getRun(runId);
  if (!run) throw new Error(`工单不存在：${runId}`);

  const elig = evaluateDirectChatEligibility(run, pid, { mode: 'send' });
  if (!elig.canSend) {
    throw new Error(elig.sendReason || '当前不可向该对话发送消息');
  }
  if (elig.liveNudgeMode) {
    throw new Error('该对话当前处于运行中阶段，请通过总控台运行中唤醒通道发送消息（若回合刚结束请刷新重试）');
  }

  const ep = run.participants[pid];
  const spawned = (run.spawnedSessions || []).find(
    (s) => s?.provider === ep.provider && s?.sessionId === ep.sessionId,
  ) || null;
  const creationOrigin = resolveParticipantCreationOrigin(ep, run.spawnedSessions);
  const wantsWrite = Boolean(allowWrite && !elig.isReadonlyLocked);
  if (wantsWrite && !isAbsoluteWorkspacePath(run.workspacePath || '')) {
    throw new Error('当前工单缺少明确的绝对工作区路径，无法开启可写模式；请取消勾选可写或先填好工作区目录');
  }

  // Enforce strict sandbox policy: read-only slots are NEVER writable; Codex writable slots default to read-only unless opted in!
  const effectiveWritePolicy = elig.isReadonlyLocked
    ? 'read-only'
    : ep.provider === 'codex'
      ? wantsWrite
        ? 'workspace-write'
        : 'read-only'
      : ep.defaultWritePolicy || 'workspace-write';

  const lockPath = store.getSessionLockPath(ep.provider, ep.sessionId);
  const lockRes = await acquireSessionLockWithReclaim({
    lockPath,
    meta: {
      owner: 'direct_chat',
      provider: ep.provider,
      sessionId: ep.sessionId,
      runId: run.id,
      state: 'active',
    },
    store,
    provider: ep.provider,
    sessionId: ep.sessionId,
    runtimePaths: rp,
  });
  if (!lockRes.ok) {
    throw new Error(
      `目标对话（${ep.label || pid}）当前正被其他运行或清理任务占用，请稍后再发消息`,
    );
  }

  try {
    const chatDir = path.join(getRunArtifactsDir(run.workspacePath, run.id, rp), 'direct-chat');
    await ensureDir(chatDir);
    const tag = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const safePid = String(pid).replace(/[^a-zA-Z0-9_-]/g, '_');
    const promptFilePath = path.join(chatDir, `${safePid}-${tag}-prompt.md`);
    const replyFilePath = path.join(chatDir, `${safePid}-${tag}-reply.md`);
    const promptText = buildDirectChatPrompt({
      run,
      label: ep.label || pid,
      message: cleanMsg,
      allowWrite: wantsWrite,
      isReadonlyLocked: elig.isReadonlyLocked,
    });
    const autoHideInSidebar =
      ep.provider === 'agy' &&
      Boolean(
        spawned?.autoArchived ||
          shouldAutoHideManagedSession({
            run,
            pid,
            ep,
            stepKind: '',
            ephemeralSession: false,
            creationOrigin,
          }),
      );

    const res = await runTurnFn({
      endpoint: {
        ...ep,
        timeoutMs: 180_000,
      },
      role: pid,
      writePolicy: effectiveWritePolicy,
      useReadonlyProfile: elig.isReadonlyLocked,
      expectStructuredJson: false,
      resultFilePath: '',
      workspacePath: run.workspacePath || '',
      promptText,
      promptFilePath,
      replyFilePath,
      shortTitle: `[直接对话] ${(ep.label || pid).slice(0, 16)}`,
      attemptId: `direct-chat:${run.id}:${pid}:${tag}`,
      attemptNonce: `dc-${tag}`,
      autoHideInSidebar,
      creationOrigin,
      ownedClientIds: spawned?.ownedClientIds || [],
      codexChannel: spawned?.codexChannel || '',
      needTurnBoundary: false,
      runtimePaths: rp,
      signal,
    });

    if (typeof store?.mutateRun === 'function') {
      const chattedAt = new Date().toISOString();
      await store
        .mutateRun(run.id, (cur) => {
          if (cur.participants?.[pid]) {
            cur.participants[pid].lastDirectChatAt = chattedAt;
          }
        })
        .catch(() => {});
    }

    return {
      ok: true,
      provider: ep.provider,
      sessionId: res?.sessionId || ep.sessionId,
      replyText: String(res?.replyText || '').trim(),
      writePolicy: effectiveWritePolicy,
    };
  } finally {
    await releaseAtomicLock(lockPath, lockRes.lockToken).catch(() => {});
  }
}
