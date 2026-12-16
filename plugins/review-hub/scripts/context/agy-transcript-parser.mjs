import path from 'node:path';

// Tools that can genuinely spawn background tasks in Antigravity (read_file / grep_search NEVER do!)
const BACKGROUND_CAPABLE_TOOLS = new Set([
  'run_command',
  'invoke_subagent',
  'schedule',
  'run_workflow',
]);
const NON_BACKGROUND_TOOLS = new Set([
  'read_file',
  'write_file',
  'edit_file',
  'update_focus',
  'update_steps',
  'search_web',
  'search_marketplace',
  'ask_question',
  'send_message',
  'list_resources',
  'read_resource',
  'list_plugin_accounts',
]);

// Strict line-anchored background task start pattern (never matches quoted JS fixture strings with `\\n`)
const BG_START_LINE_RE = /^Tool is running as a background task with task id:\s*([A-Za-z0-9_./:-]+)\s*$/gm;
const BG_SENDER_RE = /\bsender=([A-Za-z0-9_./:-]+)/i;
const BG_TASK_ID_RE = /\bTask id\s+"([A-Za-z0-9_./:-]+)"/i;
const BG_TERMINAL_RE = /\b(?:finished|exited|completed|failed|stopped|killed|terminated|cancell?ed|succeeded|done)\b|Command exited with code\s+-?\d+/i;
const BG_PROGRESS_ONLY_RE = /\b(?:still running|in progress|running|progress)\b|\b\d{1,3}%/i;
const FILE_READ_ENVELOPE_RE = /^(?:Created At:[^\n]*\nCompleted At:[^\n]*\n)?(?:Showing lines \d|Partial read \(lines )/i;
const TIMER_DESC_LINE_RE = /^Task Description:\s*Timer:/im;
const MANAGE_TASK_TERMINAL_STATUS_RE = /^(?:DONE|COMPLETED|FINISHED|FAILED|ERROR|EXITED|CANCELL?ED|KILLED|STOPPED|TERMINATED)$/i;
const MANAGE_TASK_HEADER_CUT_RE = /\r?\n\s*(?:Log output|Output|Stdout|Stderr|Log)\s*:/i;

function unquoteTranscriptArg(raw) {
  if (raw === null || raw === undefined) return '';
  let s = String(raw).trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    try {
      const parsed = JSON.parse(s);
      return typeof parsed === 'string' ? parsed.trim() : String(parsed).trim();
    } catch {
      return s.slice(1, -1).trim();
    }
  }
  return s;
}

function escapeRegexLiteral(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const BG_HEADER_CUT_RE = /\r?\n\s*(?:Command output|Task output|Output|Stdout|Stderr|Log|Logs)\s*:/i;

/**
 * Extracts ONLY the notification status envelope header of a `SYSTEM_MESSAGE` before any
 * `Command output:` / stdout body, so percentages (`50%`, `80%->20%`) or status words inside
 * command stdout can NEVER falsely classify a finished task as still-in-progress (nor falsely
 * clear a pending task from stdout text).
 */
export function extractSystemMessageStatusHeader(content) {
  const s = String(content || '');
  if (!s) return '';
  const m = BG_HEADER_CUT_RE.exec(s);
  const head = m ? s.slice(0, m.index) : s;
  return head.replace(/<\/SYSTEM_MESSAGE>\s*$/i, '').trim().slice(0, 800);
}

function isCompactionUserInput(content) {
  const raw = String(content || '');
  const m = raw.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  const body = (m ? m[1] : raw).trim();
  return /^\/compact(?:\s|$)/i.test(body);
}

/**
 * Exact boundary matcher for background task IDs (R1-7, R2-21):
 * Prevents substring collision like `task-10` clearing pending `task-1` or `job-12` clearing `job-1`.
 */
function matchesExactTaskId(content, tid) {
  if (!content || !tid) return false;
  const escaped = escapeRegexLiteral(tid);
  const re = new RegExp(`(?<![A-Za-z0-9_./:-])${escaped}(?![A-Za-z0-9_./:-])`);
  return re.test(content);
}

/**
 * Pure transcript analyzer:
 *  - Pairs `PLANNER_RESPONSE.tool_calls` 1-to-1 with subsequent `GENERIC` tool outputs so `read_file`
 *    contents (e.g. unit test fixtures) can NEVER trigger false-positive background tasks.
 *  - Only clears a pending task ID on `SYSTEM_MESSAGE` when BOTH the exact task ID matches AND
 *    an explicit positive terminal keyword is present (never clears on "50% progress" updates).
 *  - Counts malformed JSONL lines so session-lock release fails closed rather than skipping bad lines.
 *  - Deduplicates safe live activity keys `(stepIndex, toolOrStateKey)`.
 */
function extractSafeFileBasename(rawPath) {
  if (!rawPath) return '';
  let s = String(rawPath).trim();
  // Strip JSON string quotes produced by AgY transcript args serialization
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    try {
      s = JSON.parse(s);
    } catch {
      s = s.slice(1, -1);
    }
  }
  s = String(s || '').replace(/\\/g, '/').replace(/\/+$/, '').trim();
  if (!s) return '';
  const base = path.posix.basename(s).replace(/[^\w.\-\u4e00-\u9fa5]/g, '');
  return base.slice(0, 36);
}

function parseSafeLineNum(raw) {
  const n = Number(String(raw ?? '').replace(/["']/g, '').trim());
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/**
 * Formats a safe, structured Fig-1-style action descriptor for AgY tool calls without leaking
 * file contents, search queries, shell commands, secrets, or review conclusions.
 */
export function formatSafeAgyToolActivity(toolCalls = []) {
  const list = Array.isArray(toolCalls) ? toolCalls : [];
  const first = list[0];
  if (!first) return { key: 'tool', actionKind: 'tool_generic', targetFile: '', lineRange: '', count: 1, label: '执行核查' };
  const name = String(first?.name || 'tool').trim();
  const args = first?.args && typeof first.args === 'object' ? first.args : {};
  const count = Math.max(1, list.length);
  const extraCount = count > 1 ? ` 等 ${count} 项` : '';

  if (name === 'read_file' || name === 'view_file' || name === 'view_file_outline' || name === 'view_code_item') {
    const base = extractSafeFileBasename(args.Path || args.AbsolutePath || args.File || args.path);
    const sLine = parseSafeLineNum(args.StartLine);
    const eLine = parseSafeLineNum(args.EndLine);
    const lineRange = sLine && eLine ? `#L${sLine}-${eLine}` : sLine ? `#L${sLine}` : '';
    const range = lineRange ? ` ${lineRange}` : '';
    return {
      key: `${name}:${base || 'file'}:${sLine || 0}-${eLine || 0}`,
      actionKind: 'read_file',
      targetFile: base,
      lineRange,
      count,
      label: base ? `查看 ${base}${range}${extraCount}` : `查看文件${extraCount}`,
    };
  }
  if (name === 'edit_file' || name === 'write_file' || name === 'replace_file_content' || name === 'multi_replace_file_content') {
    const base = extractSafeFileBasename(args.Path || args.TargetFile || args.path);
    const verb = name === 'write_file' ? '写入' : '修改';
    return {
      key: `${name}:${base || 'file'}`,
      actionKind: name === 'write_file' ? 'write_file' : 'edit_file',
      targetFile: base,
      lineRange: '',
      count,
      label: base ? `${verb} ${base}${extraCount}` : `${verb}文件${extraCount}`,
    };
  }
  if (name === 'list_dir') {
    const base = extractSafeFileBasename(args.DirectoryPath || args.Path || args.path);
    return {
      key: `list_dir:${base || 'dir'}`,
      actionKind: 'list_dir',
      targetFile: base,
      lineRange: '',
      count,
      label: base ? `浏览目录 ${base}` : '浏览目录结构',
    };
  }
  if (name === 'grep_search' || name === 'find_by_name' || name === 'codebase_search') {
    return { key: name, actionKind: 'search_code', targetFile: '', lineRange: '', count, label: `检索源码引用${extraCount}` };
  }
  if (name === 'run_command') {
    return { key: 'run_command', actionKind: 'run_cmd', targetFile: '', lineRange: '', count, label: '执行命令核查' };
  }
  if (name === 'schedule') {
    return { key: 'schedule', actionKind: 'waiting_bg', targetFile: '', lineRange: '', count, label: '设置定时等待' };
  }
  if (name === 'manage_task') {
    return { key: 'manage_task', actionKind: 'tool_generic', targetFile: '', lineRange: '', count, label: '核查后台任务' };
  }
  if (name === 'invoke_subagent' || name === 'run_workflow') {
    return { key: name, actionKind: 'subagent', targetFile: '', lineRange: '', count, label: '派发子任务核查' };
  }
  if (name === 'search_web' || name === 'read_url_content') {
    return { key: name, actionKind: 'web_search', targetFile: '', lineRange: '', count, label: '查阅参考资料' };
  }
  return { key: 'tool:generic', actionKind: 'tool_generic', targetFile: '', lineRange: '', count, label: `执行核查工具${extraCount}` };
}

export function analyzeAgyTranscriptTurn(
  lines,
  afterStepIndex = -1,
  { knownPendingTaskIds = [] } = {},
) {
  const pending = new Set(Array.isArray(knownPendingTaskIds) ? knownPendingTaskIds.filter(Boolean) : []);
  const pendingStartSteps = new Map();
  const oneShotTimers = new Map();
  const clearPendingTask = (tid) => {
    pending.delete(tid);
    pendingStartSteps.delete(tid);
    oneShotTimers.delete(tid);
  };
  let latestReply = null;
  let latestStepIndex = afterStepIndex;
  let latestActionStepIndex = afterStepIndex;
  let latestError = null;
  let malformedLineCount = 0;
  let firstParsedStepIndex = null;
  let maxObservedStepIndex = -1;
  const parsedSteps = [];
  const expectedToolQueue = [];
  const activitySeen = new Set();
  const recentActivities = [];

  const markPriorActivitiesDone = () => {
    for (const act of recentActivities) {
      act.done = true;
    }
  };

  const pushActivity = (
    stepIndex,
    toolOrStateKey,
    label,
    { at = '', done = false, actionKind = 'tool_generic', targetFile = '', lineRange = '', count = 1 } = {},
  ) => {
    const key = `${stepIndex}:${toolOrStateKey}`;
    if (activitySeen.has(key)) return;
    activitySeen.add(key);
    markPriorActivitiesDone();
    recentActivities.push({
      stepIndex,
      key: toolOrStateKey,
      actionKind,
      targetFile,
      lineRange,
      count,
      label,
      at: at || '',
      done: Boolean(done),
    });
    if (recentActivities.length > 30) recentActivities.shift();
  };

  for (const rawLine of lines) {
    const line = String(rawLine || '').trim();
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      malformedLineCount += 1;
      continue;
    }
    if (!obj || typeof obj !== 'object') {
      malformedLineCount += 1;
      continue;
    }

    const rawStepIdx = Number(obj.step_index);
    const stepIdx = Number.isFinite(rawStepIdx) ? rawStepIdx : 0;
    if (firstParsedStepIndex === null || stepIdx < firstParsedStepIndex) {
      firstParsedStepIndex = stepIdx;
    }
    if (Number.isFinite(rawStepIdx) && rawStepIdx > maxObservedStepIndex) {
      maxObservedStepIndex = rawStepIdx;
    }

    // Track tool-call queue across the entire scanned window so tool-output pairing stays accurate
    if (obj.type === 'USER_INPUT') {
      expectedToolQueue.length = 0;
    } else if (obj.type === 'PLANNER_RESPONSE' && Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
      for (const tc of obj.tool_calls) {
        expectedToolQueue.push({
          name: String(tc?.name || '').trim(),
          args: tc?.args && typeof tc.args === 'object' ? tc.args : {},
        });
      }
    }

    const pairedTool = obj.type === 'GENERIC' ? (expectedToolQueue.shift() || null) : null;
    const pairedToolName = pairedTool?.name || '';
    const pairedToolArgs = pairedTool?.args || {};

    if (stepIdx <= afterStepIndex) continue;
    if (stepIdx > latestStepIndex) latestStepIndex = stepIdx;
    parsedSteps.push(obj);

    const content = typeof obj.content === 'string' ? obj.content : '';
    const errText = typeof obj.error === 'string' ? obj.error : '';

    // Distinguish turn-level fatal/transient errors (`ERROR_MESSAGE` or non-GENERIC step with `status === 'ERROR'`)
    // from normal recoverable tool-call errors (`type === 'GENERIC'`, e.g. `edit_file` mismatch where the model immediately retries)!
    const isTurnLevelError =
      obj.type === 'ERROR_MESSAGE' ||
      (obj.type !== 'GENERIC' && (obj.status === 'ERROR' || Boolean(errText)));
    if (isTurnLevelError) {
      latestActionStepIndex = Math.max(latestActionStepIndex, stepIdx);
      latestError = {
        stepIndex: stepIdx,
        error: (errText || content || 'Agent execution terminated due to error.').trim(),
        createdAt: obj.created_at || '',
      };
      pushActivity(stepIdx, 'error', '检测到执行异常', { at: obj.created_at || '', done: true });
      continue;
    }

    if (obj.type === 'USER_INPUT') {
      latestActionStepIndex = Math.max(latestActionStepIndex, stepIdx);
      pushActivity(stepIdx, 'user_input', '已收到任务输入', { at: obj.created_at || '', done: true });
    } else if (obj.type === 'GENERIC') {
      latestActionStepIndex = Math.max(latestActionStepIndex, stepIdx);
      markPriorActivitiesDone();
      if (content) {
        const isExplicitNonBg =
          (pairedToolName && NON_BACKGROUND_TOOLS.has(pairedToolName)) ||
          FILE_READ_ENVELOPE_RE.test(content);
        const canStartBg =
          !isExplicitNonBg &&
          (!pairedToolName || BACKGROUND_CAPABLE_TOOLS.has(pairedToolName));

        if (canStartBg) {
          const isOneShotSchedule = pairedToolName === 'schedule'
            ? Boolean(unquoteTranscriptArg(pairedToolArgs.DurationSeconds)) &&
              !unquoteTranscriptArg(pairedToolArgs.CronExpression) &&
              unquoteTranscriptArg(pairedToolArgs.IsDaemon).toLowerCase() !== 'true'
            : !pairedToolName && TIMER_DESC_LINE_RE.test(content);
          const timerCondition = isOneShotSchedule && pairedToolName === 'schedule'
            ? unquoteTranscriptArg(pairedToolArgs.TimerCondition) || 'never'
            : 'never';
          BG_START_LINE_RE.lastIndex = 0;
          let m;
          while ((m = BG_START_LINE_RE.exec(content)) !== null) {
            if (m[1]) {
              pending.add(m[1]);
              pendingStartSteps.set(m[1], stepIdx);
              if (isOneShotSchedule) {
                oneShotTimers.set(m[1], { condition: timerCondition });
              }
            }
          }
        }

        // Authoritative `manage_task` truth reconciliation (`list` / `status` / `kill`)
        if (!isExplicitNonBg && pairedToolName === 'manage_task') {
          const manageAction = unquoteTranscriptArg(pairedToolArgs.Action).toLowerCase();
          if (manageAction === 'list' || !manageAction) {
            if (/^No background tasks are currently running\.?$/im.test(content)) {
              pending.clear();
              pendingStartSteps.clear();
              oneShotTimers.clear();
            } else {
              const listMatch = content.match(/You have \d+ background task\(s\) currently running:\s*(\[[\s\S]*\])/i);
              if (listMatch?.[1]) {
                try {
                  const arr = JSON.parse(listMatch[1]);
                  if (Array.isArray(arr) && arr.every((x) => x && typeof x.taskId === 'string')) {
                    const liveIds = new Set(arr.map((x) => x.taskId.trim()).filter(Boolean));
                    for (const tid of Array.from(pending)) {
                      if (!liveIds.has(tid)) clearPendingTask(tid);
                    }
                  }
                } catch { /* ignore malformed JSON */ }
              }
            }
          }
          if (manageAction === 'status' || !manageAction) {
            const cut = MANAGE_TASK_HEADER_CUT_RE.exec(content);
            const manageHeader = cut ? content.slice(0, cut.index) : content;
            const taskMatch = manageHeader.match(/^Task:\s*([A-Za-z0-9_./:-]+)\s*$/im);
            const statusMatch = manageHeader.match(/^Status:\s*([A-Za-z_]+)\s*$/im);
            if (taskMatch?.[1] && statusMatch?.[1] && MANAGE_TASK_TERMINAL_STATUS_RE.test(statusMatch[1])) {
              clearPendingTask(taskMatch[1]);
            } else if (/\bnot found\b/i.test(manageHeader)) {
              const reqTid = unquoteTranscriptArg(pairedToolArgs.TaskId);
              if (reqTid && pending.has(reqTid)) clearPendingTask(reqTid);
              for (const tid of Array.from(pending)) {
                if (matchesExactTaskId(manageHeader, tid)) clearPendingTask(tid);
              }
            }
          }
        }

        // Only explicit `manage_task` (or unpaired kill confirmation) with positive kill verdict removes task
        const canKillBg = !isExplicitNonBg && (!pairedToolName || pairedToolName === 'manage_task');
        if (canKillBg && /\b(?:killed|terminated|cancell?ed)\b/i.test(content) && !BG_PROGRESS_ONLY_RE.test(content)) {
          for (const tid of Array.from(pending)) {
            if (matchesExactTaskId(content, tid)) clearPendingTask(tid);
          }
        }
      }
    } else if (obj.type === 'SYSTEM_MESSAGE') {
      latestActionStepIndex = Math.max(latestActionStepIndex, stepIdx);
      if (content) {
        const header = extractSystemMessageStatusHeader(content);
        // Ignore Review Hub launcher dispatches (`agentapi send-message` writes `sender=system ... [RH-ATTEMPT:...]`)
        const isManagedLauncher = /\bsender=system\b/i.test(header) && /\[RH-ATTEMPT:/.test(header);
        if (!isManagedLauncher) {
          const sm = header.match(BG_SENDER_RE);
          const tm = header.match(BG_TASK_ID_RE);
          const senderId = sm?.[1] || '';
          const explicitId = senderId || tm?.[1] || '';
          // One-shot `schedule` timers fire AT MOST ONCE with custom `content=<Prompt>` (no `finished` keyword),
          // and timers with `TimerCondition` are silently cancelled when a matching message arrives.
          if (explicitId && oneShotTimers.has(explicitId)) {
            clearPendingTask(explicitId);
          }
          if (senderId && oneShotTimers.size > 0) {
            for (const [timerTid, meta] of Array.from(oneShotTimers.entries())) {
              if (meta.condition === 'any' || (meta.condition && meta.condition !== 'never' && senderId === meta.condition)) {
                clearPendingTask(timerTid);
              }
            }
          }
          // Strict progress-first rejection on status header ONLY (immune to `%` / `still running` inside `Command output:`!)
          const isProgressOnly = BG_PROGRESS_ONLY_RE.test(header);
          const hasPositiveTerminal = !isProgressOnly && BG_TERMINAL_RE.test(header);
          if (hasPositiveTerminal) {
            if (explicitId) {
              if (pending.has(explicitId)) clearPendingTask(explicitId);
            } else {
              // Fallback only when no structured task ID header exists, using exact token boundary match on header
              for (const tid of Array.from(pending)) {
                if (matchesExactTaskId(header, tid)) clearPendingTask(tid);
              }
            }
          }
        }
      }
    } else if (obj.type === 'PLANNER_RESPONSE') {
      const hasToolCalls = Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0;
      if (hasToolCalls) {
        latestActionStepIndex = Math.max(latestActionStepIndex, stepIdx);
        const formatted = formatSafeAgyToolActivity(obj.tool_calls);
        pushActivity(stepIdx, formatted.key, formatted.label, {
          at: obj.created_at || '',
          done: false,
          actionKind: formatted.actionKind,
          targetFile: formatted.targetFile,
          lineRange: formatted.lineRange,
          count: formatted.count,
        });
      } else if (content.trim().length > 0) {
        latestReply = {
          stepIndex: stepIdx,
          createdAt: obj.created_at || '',
          model: obj.model || '',
          content,
        };
        pushActivity(stepIdx, 'final_reply', '整理最终答复', {
          at: obj.created_at || '',
          done: true,
          actionKind: 'writing_reply',
        });
      }
    }
  }

  const replyIdx = latestReply?.stepIndex ?? -1;
  // A turn only truly ended with an error if the turn-level error is the LAST action (no subsequent reply or recovery step)!
  const endedWithError = Boolean(
    latestError && latestError.stepIndex >= replyIdx && latestError.stepIndex >= latestActionStepIndex,
  );
  const endedMidTurn = !endedWithError && latestActionStepIndex > Math.max(afterStepIndex, replyIdx);
  const hasStructuredJson = Boolean(
    latestReply &&
      !endedWithError &&
      !endedMidTurn &&
      /```(?:review-hub-json|json)\s*[\s\S]*?```/i.test(latestReply.content),
  );

  const pendingBackgroundTaskIds = Array.from(pending);
  let maxPendingTaskStepIndex = -1;
  for (const tid of pendingBackgroundTaskIds) {
    const startStep = pendingStartSteps.get(tid);
    if (typeof startStep === 'number' && startStep > maxPendingTaskStepIndex) {
      maxPendingTaskStepIndex = startStep;
    }
  }
  const backgroundTasksEvidence =
    malformedLineCount > 0
      ? 'malformed_log'
      : pendingBackgroundTaskIds.length > 0
        ? 'pending_tasks'
        : 'confirmed_empty';

  return {
    latestReply,
    latestStepIndex,
    latestActionStepIndex,
    latestError,
    endedWithError,
    endedMidTurn,
    pendingBackgroundTaskIds,
    maxPendingTaskStepIndex,
    backgroundTasksEvidence,
    hasStructuredJson,
    malformedLineCount,
    firstParsedStepIndex,
    maxObservedStepIndex,
    parsedSteps,
    recentActivities,
  };
}

/**
 * Single authoritative AgY input-to-reply attribution parser (R1-5, R2-47).
 * Claims ONLY the assistant reply strictly bounded inside `[latestManagedDispatchStepIndex, nextExternalUserStepIndex)`.
 * Recognizes managed auto-retry prompts in `ownedPromptNonces` so read-only retries NEVER self-trigger external interjection.
 */
export function matchAgyAttemptReply(
  transcriptSteps = [],
  {
    beforeStepIndex = -1,
    attemptNonce = '',
    ownedPromptNonces = [],
    expectExternalResultFile = false,
    hasFreshResultFile = false,
    turnTerminal = false,
  } = {},
) {
  const managedNonces = Array.from(
    new Set([attemptNonce, ...(Array.isArray(ownedPromptNonces) ? ownedPromptNonces : [])].map((s) => String(s || '').trim()).filter(Boolean)),
  );
  if (managedNonces.length === 0) {
    return { status: 'missing_nonce', reply: null, dispatchStepIndex: -1, externalStepIndex: -1 };
  }

  const matchesManaged = (text) => {
    const t = String(text || '');
    return managedNonces.some((n) => t.includes(`[RH-ATTEMPT:${n}]`));
  };

  let firstManagedIdx = -1;
  let latestManagedIdx = -1;
  let externalAfterFirstIdx = -1;
  let externalAfterLatestIdx = -1;

  for (const s of transcriptSteps) {
    const idx = Number(s?.step_index) || 0;
    if (idx <= beforeStepIndex) continue;
    // Real AgY `new-conversation` writes `USER_INPUT`, while `send-message` on an existing conversation
    // writes `SYSTEM_MESSAGE` (`sender=system ... content=[RH-ATTEMPT:...]`). Recognize BOTH!
    if (s.type === 'USER_INPUT' || s.type === 'SYSTEM_MESSAGE') {
      const contentStr = String(s.content || '');
      const isTaskNotification = s.type === 'SYSTEM_MESSAGE' && /\bsender=[^\s]*\/task-/i.test(extractSystemMessageStatusHeader(contentStr));
      if (!isTaskNotification && matchesManaged(contentStr)) {
        if (firstManagedIdx < 0) firstManagedIdx = idx;
        latestManagedIdx = idx;
        externalAfterLatestIdx = -1;
      } else if (s.type === 'USER_INPUT' && !isCompactionUserInput(contentStr) && firstManagedIdx >= 0) {
        if (externalAfterFirstIdx < 0) externalAfterFirstIdx = idx;
        if (latestManagedIdx >= 0 && externalAfterLatestIdx < 0) {
          externalAfterLatestIdx = idx;
        }
      }
    }
  }

  if (latestManagedIdx < 0) {
    return { status: 'not_found', reply: null, dispatchStepIndex: -1, externalStepIndex: -1 };
  }

  let boundedReply = null;
  let latestReplyAfterManaged = null;
  for (const s of transcriptSteps) {
    const idx = Number(s?.step_index) || 0;
    if (idx <= latestManagedIdx) continue;
    if (s.type === 'PLANNER_RESPONSE') {
      const hasToolCalls = Array.isArray(s.tool_calls) && s.tool_calls.length > 0;
      const content = typeof s.content === 'string' ? s.content : '';
      if (!hasToolCalls && content.trim().length > 0) {
        const rep = {
          stepIndex: idx,
          createdAt: s.created_at || '',
          model: s.model || '',
          content,
        };
        latestReplyAfterManaged = rep;
        if (externalAfterLatestIdx < 0 || idx < externalAfterLatestIdx) {
          boundedReply = rep;
        }
      }
    }
  }

  if (boundedReply) {
    return {
      status: 'matched',
      reply: boundedReply,
      dispatchStepIndex: latestManagedIdx,
      externalStepIndex: externalAfterLatestIdx,
    };
  }

  if (externalAfterLatestIdx >= 0) {
    // Separate file-receipt attribution from chat-reply attribution (R2-6):
    // When a dedicated timestamped external receipt file (`resultFilePath`) is configured,
    // NEVER misattribute a post-interjection chat message as the original attempt's reply!
    // Return `matched_result_file_only` with `reply: null` once the fresh file is confirmed;
    // fail closed as `external_interjection` if the turn goes terminal without a fresh receipt file.
    if (expectExternalResultFile) {
      if (hasFreshResultFile) {
        return {
          status: 'matched_result_file_only',
          reply: null,
          dispatchStepIndex: latestManagedIdx,
          externalStepIndex: externalAfterLatestIdx,
          matchedViaResultFile: true,
        };
      }
      if (!turnTerminal) {
        return {
          status: 'pending',
          reply: null,
          dispatchStepIndex: latestManagedIdx,
          externalStepIndex: externalAfterLatestIdx,
        };
      }
    }
    return {
      status: 'external_interjection',
      reply: null,
      dispatchStepIndex: latestManagedIdx,
      externalStepIndex: externalAfterLatestIdx,
    };
  }

  return {
    status: 'pending',
    reply: null,
    dispatchStepIndex: latestManagedIdx,
    externalStepIndex: externalAfterLatestIdx,
  };
}
