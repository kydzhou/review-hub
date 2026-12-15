export function parseReviewHubJson(rawText) {
  const text = String(rawText || '');
  const patterns = [
    /```review-hub-json\s*([\s\S]*?)```/gi,
    /```json\s*([\s\S]*?)```/gi,
  ];
  for (const re of patterns) {
    const matches = Array.from(text.matchAll(re));
    for (let i = matches.length - 1; i >= 0; i--) {
      const candidate = matches[i][1]?.trim();
      if (!candidate) continue;
      try {
        const obj = JSON.parse(candidate);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          return { parsed: obj, parseOk: true };
        }
      } catch {
        // try earlier block
      }
    }
  }
  return { parsed: null, parseOk: false };
}

export function buildInvariantsAnchor(run, { compact = false, reusedSession = false, focus = 'code' } = {}) {
  const invs = Array.isArray(run.invariants)
    ? run.invariants.filter((s) => String(s || '').trim())
    : [];
  const isDesign = String(focus || '').trim().toLowerCase() === 'design';
  const lines = [];
  lines.push('---');
  lines.push(
    reusedSession
      ? '## 🔒 本工单架构不变量（同会话延续 · 精简热注入）'
      : compact
        ? '## 🔒 当前工单架构不变量（供精简合并对照）'
        : '## 🔒 本工单架构不变量与反补丁铁律（每步热注入 · 最高优先级）',
  );
  if (invs.length > 0) {
    invs.forEach((item, idx) => {
      lines.push(`${idx + 1}. ${item}`);
    });
  } else {
    lines.push(
      '（当前尚未锁定自定义不变量；请遵循项目 `AGENTS.md` 共享规则单一入口与禁止补丁式修复原则，并在回复 JSON 的 `invariants` 字段提炼 3～5 条一句话短红线（每条建议 ≤ 60 字，严禁写成段落小作文）——其中**第 1 条须明确当前项目的真实运行环境与非目标边界**，如单人本地工具/单机应用还是高并发多租户服务；勿将验收测试命令、文档同步清单或零散功能细目塞进不变量。）',
    );
  }
  if (reusedSession) {
    lines.push(
      '- （同会话延续：继续严守上文已注入的「反补丁单一入口、模块内聚与务实风险标尺」铁律，不重复赘述。）',
    );
    return lines.join('\n');
  }
  if (compact) {
    return lines.join('\n');
  }
  lines.push('');
  lines.push('**强制反补丁与务实定级检查（无论经过多少轮评审或上下文压缩，评审方与裁决方均须严守）：**');
  lines.push('- 同一共享规则/状态只保留唯一判定与写入入口，禁止在调用方（如核心调度层、界面层等）叠加特判 `if` 补丁；');
  lines.push('- 一字段绝不承载两重语义，禁止在旧字段上清值、倒减、塞白名单或用快照差反推上游做过什么；');
  lines.push('- 改共享规则必须同步核对全仓读写者、下游投影（回执/日志/记忆/UI/异常与重启恢复）并删净重复分支。');
  lines.push(
    '- **控制单文件体量与模块内聚**：新增独立能力、子流程或专题测试不得往已超千行的旧文件继续硬塞，应按职责单建约 300–800 行模块并由原入口统一衔接（不拆零碎小文件、不拆裂单一规则入口）；修小缺陷就地精准修改，不借机大拆老文件，超大文件瘦身单立「纯结构拆分、不改行为」任务。',
  );
  lines.push(
    `- **务实风险标尺与范围克制**：按当前项目文档与第 1 条架构不变量声明的真实运行环境定级（未声明为高并发、多租户或对抗安全场景时，默认按常规真实使用场景评定）；${
      isDesign ? 'P0 阻塞（及 P1 重点提醒）' : 'P0/P1 阻塞'
    }仅限本批范围或本次直接改动引发、且正常使用真实可感的丢数据、功能失效或核心逻辑错误；需极端冷门条件叠加、毫秒并发/多重崩溃碰撞、手工篡改底层状态或假想恶意对抗才能触发的理论假设，以及非本批引入的历史旁支瑕疵，严禁标 ${
      isDesign ? 'P0/P1' : 'P0/P1 阻塞'
    }，也不得要求为此跨模块扩修、堆叠复杂状态机或重型锁。`,
  );
  return lines.join('\n');
}

/**
 * Shared single-entry user decisions block injected across ALL stages (`parallel_review`,
 * `triage`, `execute`, `handoff`) so user decisions are NEVER dropped (R2-18).
 */
export function buildUserDecisionsBlock(run, currentNote = '') {
  const lines = [];
  const past = Array.isArray(run?.userDecisions) ? run.userDecisions.slice(-8) : [];
  const cleanNote = String(currentNote || '').trim();
  if (!cleanNote && past.length === 0) return '';

  lines.push('## 👤 用户已确认裁决与最新指示（最高权威，所有阶段必须遵守）');
  if (cleanNote) {
    lines.push(`- **【本步最新用户裁决/补充指示】**：${cleanNote}`);
  }
  for (const d of past) {
    const note = String(d?.note || '').trim();
    if (!note || note === cleanNote) continue;
    lines.push(`- [${d.stepName || d.stepId || '历史阶段'}] ${note}`);
  }
  return lines.join('\n');
}

/**
 * Internal helper shared exclusively by sibling prompt builders under `scripts/prompts/`.
 * Intentionally NOT re-exported by `scripts/prompts.mjs`.
 */
export function appendDocPathsBlock(lines, docPaths = [], frozenDocs = [], { strictFrozenOnly = false } = {}) {
  if (Array.isArray(frozenDocs) && frozenDocs.length > 0) {
    lines.push('- **📎 本轮关联文档冻结副本（仅针对下方列出的这几份文档，用于确保双审读到同一文档版本）**：');
    for (const fd of frozenDocs) {
      const snap = String(fd.snapshotPath || '').replace(/\\/g, '/');
      const orig = String(fd.originalPath || '').replace(/\\/g, '/');
      lines.push(`  - 文档副本：\`${snap}\`（对应工作区：\`${orig}\`，SHA-256 前 12 位：\`${String(fd.sha256 || '').slice(0, 12)}\`）`);
    }
    lines.push(
      '  - **自由查阅说明**：仅阅读上面这几份已列出的文档时优先读对应副本路径；**工作区内的全部源码、新增/修改文件、测试、其他文档及 `git diff` 均不在冻结清单内，请直接只读读取工作区文件核验，完全不受区域限制（不要索要额外冻结代码补丁包）**。',
    );
    return;
  }

  // Strict parallel-review hygiene (R2-19): NEVER fall back to un-frozen live workspace paths in review prompts!
  if (strictFrozenOnly) {
    return;
  }

  const clean = [];
  const seen = new Set();
  for (const p of docPaths || []) {
    const s = String(p || '').trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      clean.push(s);
    }
  }
  if (clean.length === 1) {
    lines.push(`- **关联核心文档（请优先完整阅读）**：\`${clean[0]}\``);
  } else if (clean.length > 1) {
    lines.push('- **关联核心文档（请优先完整阅读）**：');
    for (const d of clean) lines.push(`  - \`${d}\``);
  }
}

/**
 * Embeds `[RH-ATTEMPT:<nonce>]` directly inside the AgY launcher short sentence (R2-47)
 * so both reply attribution and crash-before-convId recovery have a durable exact marker.
 */
export function buildAgyLauncherPrompt(
  promptFilePath,
  { expectStructuredJson = true, useResultFile = false, attemptNonce = '' } = {},
) {
  const safePath = String(promptFilePath || '').replace(/\\/g, '/');
  const tag = attemptNonce ? `[RH-ATTEMPT:${attemptNonce}] ` : '';
  if (useResultFile) {
    return `${tag}[双评审总控台任务] 请先用 read_file 完整阅读任务包文件：${safePath}，按其中要求执行并将机器回执写入指定 JSON 文件，聊天框仅用不含代码的大白话向用户汇报（不要在聊天回复里贴 JSON 块）。`;
  }
  if (expectStructuredJson) {
    return `${tag}[双评审总控台任务] 请先用 read_file 完整阅读任务包文件：${safePath}，严格按其中要求与底部架构不变量执行（正文最多 1～2 句总评，明细仅写在末尾结构化块中），并在最终回复末尾附上 review-hub-json 结构化块。`;
  }
  return `${tag}[双评审总控台任务] 请先用 read_file 完整阅读任务包文件：${safePath}，并按其中要求直接回复。`;
}

/**
 * Managed same-conversation auto-wake prompt embedding `[RH-ATTEMPT:<retryNonce>]` (R1-5).
 * Only sent after positive `RUN_STATE_IDLE` + `confirmed_empty` background-task proof;
 * for writable turns, explicitly instructs checking existing workspace edits before continuing remaining work.
 */
export function buildAgyAutoRetryPrompt(
  promptFilePath,
  {
    retryNum,
    attempt,
    maxRetries,
    maxAttempts,
    expectStructuredJson = true,
    useResultFile = false,
    isWritable = false,
    retryNonce = '',
    attemptNonce = '',
  } = {},
) {
  const num = retryNum ?? attempt ?? 1;
  const max = maxRetries ?? maxAttempts ?? 3;
  const nonce = retryNonce || attemptNonce || '';
  const safePath = String(promptFilePath || '').replace(/\\/g, '/');
  const tag = nonce ? `[RH-ATTEMPT:${nonce}] ` : '';
  const tail = useResultFile
    ? '将机器回执写入指定 JSON 文件，聊天框仅用不含代码的大白话汇报（不要贴 JSON 块）。'
    : expectStructuredJson
      ? '在最终回复末尾附上 review-hub-json 结构化块（不要重复写两遍明细）。'
      : '给出最终回复。';
  if (isWritable) {
    return `${tag}[双评审总控台自动续跑 ${num}/${max}] 检测到上一轮因瞬时错误意外中断。请先核对当前工作区已有改动与上文进度，严禁重复执行已完成的修改，直接接着剩余未完成部分继续完成任务包（${safePath}），并按要求${tail}`;
  }
  return `${tag}[双评审总控台自动续跑 ${num}/${max}] 检测到上一轮因瞬时错误意外中断（只读任务，安全续跑）。请不要重头重复已读内容，直接接着刚才进度完成任务包（${safePath}），并按要求${tail}`;
}

export const DIRECT_CHAT_USER_MARKER = '<!-- RH-DIRECT-CHAT-USER-MSG -->';

export const DEFAULT_LIVE_WAKE_MESSAGE =
  '检测到后台任务可能已卡住或长时间未自动唤醒。请先用 manage_task(action="list" / "status") 检查当前后台任务状态：若仍在正常推进请继续等待；若已完成但漏发通知，或明显卡死无输出，请读取结果或 kill 清理后，直接接着当前进度完成本阶段并按原要求交回执（严禁重复改码）。';

/**
 * Automatic check-in prompt sent when an AgY turn has pending background tasks with zero
 * new transcript steps for >= 10 minutes (bounded max 2 nudges/turn, managed sub-nonce).
 */
export function buildAgyBgTaskCheckinPrompt(
  promptFilePath,
  {
    checkinNum = 1,
    maxCheckins = 2,
    pendingTaskIds = [],
    waitMinutes = 10,
    expectStructuredJson = true,
    useResultFile = false,
    isReadonly = false,
    checkinNonce = '',
  } = {},
) {
  const safePath = String(promptFilePath || '').replace(/\\/g, '/');
  const tag = checkinNonce ? `[RH-ATTEMPT:${checkinNonce}] ` : '';
  const taskHint =
    Array.isArray(pendingTaskIds) && pendingTaskIds.length > 0
      ? `（待收尾任务：${pendingTaskIds.slice(0, 4).join(', ')}）`
      : '';
  const tail = useResultFile
    ? '将最终机器回执写入指定 JSON 文件，聊天框仅用大白话简要汇报。'
    : expectStructuredJson
      ? '在最终回复末尾附上 review-hub-json 结构化块。'
      : '给出最终回复。';
  const guard = isReadonly
    ? '【严格只读：严禁修改工作区文件或重复已读步骤】'
    : '【严禁重复执行已完成的改码或重复启动相同任务】';
  return `${tag}[双评审总控台后台任务巡检 ${checkinNum}/${maxCheckins}] 你发起的后台任务已超过 ${waitMinutes} 分钟未见新进展${taskHint}。${guard} 请先调用 manage_task(action="list" / "status") 核查后台任务真实状态：若仍在正常编译/测试请继续等待；若已结束但漏发完成通知，或明显卡死无输出，请读取结果或 kill 清理后直接接着当前进度完成任务包（${safePath}），并按要求${tail}`;
}

/**
 * Managed in-flight user wake-up / nudge prompt for an active AgY turn.
 * Embeds `[RH-ATTEMPT:<nudgeNonce>]` so `matchAgyAttemptReply` never falsely trips `agy_external_interjection`,
 * and supports `isBlindSafeWake: true` (fixed neutral prompt with zero user free-text during active blind review).
 */
export function buildAgyLiveNudgePrompt({
  promptFilePath = '',
  userMessage = '',
  expectStructuredJson = true,
  useResultFile = false,
  isReadonly = false,
  isBlindSafeWake = false,
  nudgeNonce = '',
} = {}) {
  const safePath = String(promptFilePath || '').replace(/\\/g, '/');
  const tag = nudgeNonce ? `[RH-ATTEMPT:${nudgeNonce}] ` : '';
  const tail = useResultFile
    ? '将最终机器回执写入指定 JSON 文件，聊天框仅用大白话汇报。'
    : expectStructuredJson
      ? '在最终回复末尾附上 review-hub-json 结构化块。'
      : '给出最终回复。';

  if (isBlindSafeWake) {
    return `${tag}[双评审总控台盲审安全唤醒] 用户提醒你检查当前可能卡住或未唤醒的只读后台任务。请严格保持只读且严禁修改工作区文件：先用 manage_task(action="list" / "status") 核查后台任务，若卡死则 kill 清理后直接接着原评审任务包（${safePath}）完成独立评审并按要求${tail}`;
  }

  const cleanMsg = String(userMessage || '').trim() || DEFAULT_LIVE_WAKE_MESSAGE;
  const guard = isReadonly
    ? '（当前回合严格只读，严禁修改任何工作区文件；处理完后仍须按原任务包要求完成本阶段并'
    : '（严禁重复执行已完成改码；请先响应用户指示并检查可能卡住的后台任务，处理完后仍须接着原任务包完成本阶段并';
  return `${tag}[总控台运行中唤醒] ${guard}${tail}）\n${DIRECT_CHAT_USER_MARKER}\n${cleanMsg}`;
}

/**
 * Single-entry normalizer for optional non-blocking `design_ideas` (0~4 concise plain-text ideas).
 * Accepts plain strings or lightweight `{ title, idea/suggestion/detail/description/rationale }` objects
 * so minor model formatting variations never break receipt parsing, while staying completely separate from `issues`.
 */
export function normalizeDesignIdeasList(raw, { maxItems = 4 } = {}) {
  if (!Array.isArray(raw)) return [];
  const cap = Math.max(1, Number(maxItems) || 4);
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    let text = '';
    if (typeof item === 'string') {
      text = item.trim();
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const title = String(item.title || item.name || '').trim();
      const body = String(
        item.idea || item.suggestion || item.description || item.detail || item.rationale || item.reason || '',
      ).trim();
      if (title && body && title !== body) text = `${title}：${body}`;
      else text = title || body;
    }
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= cap) break;
  }
  return out;
}

/**
 * Single-entry formatter for passing non-blocking reviewer `design_ideas` downstream
 * to Designer D (`triage` / `finalize` / `handoff`) without entering `issues` or triggering extra review loops.
 */
export function appendReviewerDesignIdeasBlock(lines, reviewOutcomes = [], { mode = 'triage' } = {}) {
  if (!Array.isArray(reviewOutcomes) || reviewOutcomes.length === 0) return false;
  const collected = [];
  for (const rev of reviewOutcomes) {
    const ideas = normalizeDesignIdeasList(rev?.designIdeas ?? rev?.design_ideas, { maxItems: 4 });
    if (ideas.length === 0) continue;
    const label = rev?.label || rev?.participantId || '评审';
    for (const idea of ideas) {
      collected.push({ label, idea });
    }
  }
  if (collected.length === 0) return false;

  lines.push('');
  lines.push('## 💡 评审补充的设计思路（非阻塞参考）');
  for (const item of collected) {
    lines.push(`- **【${item.label}】** ${item.idea}`);
  }
  if (mode === 'handoff') {
    lines.push(
      '- **汇报提示**：以上为评委首轮补充的非阻塞设计思路；若其中有值得用户留意的好点子，可在大白话结案汇报末尾顺带提一句供后续参考。',
    );
  } else {
    lines.push(
      mode === 'finalize'
        ? '- **处理原则**：以上思路仅供定稿参考，**不计入阻塞问题，无需写 `REJECT` 辩论，也不会拉出新一轮复审**；属于更轻技术结构或可复用优化且不改变产品方向的可直接吸收进定稿；涉及**产品体验、玩法或范围取舍**的好点子请设 `needs_user_decision: true` 用大白话请用户拍板（勿背着用户悄悄换方向）；觉得没必要直接略过即可。'
        : '- **处理原则**：以上思路仅供启发参考，**不进入必填 `dispositions`，无需写 `REJECT` 辩论，也不会拉出新一轮复审**；不改变原定产品方向的可直接吸收进修订稿，涉及产品方向/体验/范围取舍的亮点可标 `needs_user_decision: true` 请用户拍板，觉得没必要直接略过即可。',
    );
    lines.push(
      '- **给用户的顺手交代**：在给用户的聊天框大白话回复末尾，顺手用 1～2 句话交代上面这几条评审设计思路**各自有没有采纳、为什么**（略过的也一句话带过即可，不写长篇辩论），让用户一眼知道你的取舍。',
    );
  }
  return true;
}
