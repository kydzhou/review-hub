import {
  buildInvariantsAnchor,
  buildUserDecisionsBlock,
  appendDocPathsBlock,
  appendReviewerDesignIdeasBlock,
} from './shared-anchors.mjs';

export function buildExecuteStepPrompt({
  run,
  step,
  participantLabel = '实施对话 A',
  designerLabel = '',
  upstreamSummary = '',
  upstreamTriage = null,
  upstreamDesignerEscalation = null,
  upstreamReviewOutcomes = null,
  priorSessionHandoff = '',
  hadPriorDesignRevision = false,
  docPaths = [],
  userDecisionNote = '',
  needExtractInvariants = false,
  canWriteResultFile = true,
  resultFilePath = '',
  compactInvariants = false,
}) {
  const isReadOnly = step.writePolicy !== 'workspace-write' || !canWriteResultFile;
  const isDesignFinalize = !isReadOnly && step.focus === 'design';
  const hasSeparatedDesigner = Boolean(String(designerLabel || '').trim());
  const lines = [];
  if (isReadOnly) {
    lines.push(`# 工作流总控台 · ${step.name}`);
  } else if (isDesignFinalize) {
    lines.push(`# 设计定稿与交接任务 · ${step.name}`);
    lines.push('');
    lines.push(
      '> **本回合目标（设计定稿与交接，非编码实施）**：① 核对上游设计评审结果（含非阻塞 P1/P2 提醒、用户拍板分歧与设计思路）及关联设计文档；② 吸收合理意见微调定稿、锁定架构不变量并整理给实施方的精简交接清单（无需改业务源码或跑代码测试）；③ 完成后写入结果 JSON 文件。',
    );
  } else {
    lines.push(`# 编码实施与验证任务 · ${step.name}`);
    lines.push('');
    lines.push(
      '> **立即开始动手执行（按顺序 3 步）**：① 现在立刻调用工具读取下方文档与相关源码；② 在工作区实际修改代码并跑通测试/校验命令；③ **全部改动与验证真实完成后**，最后一步才把实测结果写入结果 JSON 文件。本回合是**亲自动手编码回合**（绝非要求提前签字或审核放行），请直接从第 1 步调用工具开始。',
    );
  }
  lines.push('');
  lines.push(`- **工单**：${run.title} (\`${run.id}\`)`);
  lines.push(`- **当前执行角色**：${participantLabel}`);
  if (run.goal) lines.push(`- **任务目标**：${run.goal}`);
  appendDocPathsBlock(lines, docPaths);
  if (step.instructions) {
    lines.push(`- **本阶段专项指令**：${step.instructions}`);
  }
  if (isReadOnly) {
    lines.push('- **权限声明**：本阶段为只读执行模式，请勿改写工作区文件。');
  } else if (!isDesignFinalize) {
    lines.push(
      '- **权限声明**：你已具备完整的工作区文件读写与本地命令执行权限，请直接开始读取文档、编辑代码并运行验证命令。',
    );
  }
  if (hasSeparatedDesigner) {
    lines.push(
      `- **协作沟通边界**：本工单由设计统筹「${designerLabel}」统一对接用户。你**绝不直接向用户提问或停下来要求用户拍板**；如遇设计冲突、规格歧义、环境/权限限制导致关键验证受阻、或无法保持单一入口，请在回执 JSON 设 \`needs_user_decision: true\` 并在 \`decision_questions\` 写清事实与选项，总控台会自动转交「${designerLabel}」核实处置。`,
    );
  }

  const decisionsBlock = buildUserDecisionsBlock(run, userDecisionNote);
  if (decisionsBlock) {
    lines.push('');
    lines.push(decisionsBlock);
  }

  if (priorSessionHandoff) {
    lines.push('');
    lines.push('## ♻️ 上任实施会话精简交接摘要');
    lines.push(priorSessionHandoff);
  }

  if (upstreamDesignerEscalation && upstreamDesignerEscalation.resolution === 'return_to_implementer') {
    const directives = Array.isArray(upstreamDesignerEscalation.fix_directives)
      ? upstreamDesignerEscalation.fix_directives.filter(Boolean)
      : [];
    lines.push('');
    lines.push(`## 🧭 设计统筹「${designerLabel || '设计对话 D'}」核实后下发的返修指令（请严格按此执行）`);
    if (upstreamDesignerEscalation.summary) {
      lines.push(`- **设计核实结论**：${upstreamDesignerEscalation.summary}`);
    }
    if (directives.length > 0) {
      lines.push('');
      lines.push('### ✅ 必须落地的定向修改指令');
      directives.forEach((d, i) => lines.push(`${i + 1}. ${d}`));
    }
  } else if (upstreamTriage) {
    const disps = Array.isArray(upstreamTriage.dispositions) ? upstreamTriage.dispositions : [];
    const accepted = disps.filter((d) => ['ACCEPT_FIX', 'ACCEPT_ALT'].includes(String(d?.action || '').toUpperCase()));
    const rejected = disps.filter((d) => String(d?.action || '').toUpperCase() === 'REJECT');
    const directives = Array.isArray(upstreamTriage.fix_directives)
      ? upstreamTriage.fix_directives.filter(Boolean)
      : [];

    lines.push('');
    lines.push('## 🧭 上游裁决方定调指令（请严格按此执行）');
    if (upstreamTriage.summary) lines.push(`- **裁决总述**：${upstreamTriage.summary}`);

    if (directives.length > 0) {
      lines.push('');
      lines.push('### ✅ 核准落地的修改指令');
      directives.forEach((d, i) => lines.push(`${i + 1}. ${d}`));
      if (accepted.length > 0) {
        const directivesJoined = directives.join('\n');
        lines.push('');
        lines.push('### 📎 对应核准条目索引（完整改法见上方指令，不重复展开）');
        for (const item of accepted) {
          const epCheck = String(item.entry_point_check || '').trim();
          const showEpCheck = epCheck && !directivesJoined.includes(epCheck);
          lines.push(`- **[${item.issue_id}] ${item.action}**${showEpCheck ? `（唯一入口：${epCheck}）` : ''}`);
        }
      }
    } else if (accepted.length > 0) {
      lines.push('');
      lines.push('### ✅ 核准采纳的条目明细');
      for (const item of accepted) {
        lines.push(`- **[${item.issue_id}] ${item.action}**：${item.reason || ''}`);
        if (item.entry_point_check) lines.push(`  - 唯一入口要求：${item.entry_point_check}`);
      }
    }

    if (rejected.length > 0) {
      lines.push('');
      lines.push('### 🚫 已驳回条目（严禁按这些意见改动代码！）');
      for (const item of rejected) {
        lines.push(`- **[${item.issue_id}] REJECT**：${item.reason || ''}`);
      }
    }
  } else if (Array.isArray(upstreamReviewOutcomes) && upstreamReviewOutcomes.length > 0) {
    const reviewerQuestions = [];
    let designAdvisoryP1Count = 0;
    for (const rev of upstreamReviewOutcomes) {
      if (rev.needsUserDecision || (Array.isArray(rev.decisionQuestions) && rev.decisionQuestions.length > 0)) {
        const qs = Array.isArray(rev.decisionQuestions) ? rev.decisionQuestions.filter(Boolean) : [];
        if (qs.length > 0) {
          for (const q of qs) reviewerQuestions.push({ label: rev.label, text: q });
        } else {
          reviewerQuestions.push({ label: rev.label, text: rev.summary || '评委标记了待用户确认的业务/产品分歧' });
        }
      }
      if (isDesignFinalize && Array.isArray(rev.issues)) {
        designAdvisoryP1Count += rev.issues.filter((i) => String(i?.severity || '').toUpperCase() === 'P1').length;
      }
    }

    lines.push('');
    lines.push(
      isDesignFinalize && (designAdvisoryP1Count > 0 || reviewerQuestions.length > 0)
        ? '## ✅ 上游设计评审结论（无 P0 阻塞 · 附非阻塞风险提醒与新思路）'
        : '## ✅ 上游评审已通过（附评审总结与可选建议）',
    );
    for (const rev of upstreamReviewOutcomes) {
      lines.push(`- **${rev.label}**：\`${rev.verdict}\` — ${rev.summary || '通过'}`);
      if (rev.patchNotes) {
        lines.push(`  - 架构/补丁备忘：${rev.patchNotes}`);
      }
      if (rev.issues?.length > 0) {
        const displayIssues = isDesignFinalize ? rev.issues : rev.issues.slice(0, 6);
        for (const iss of displayIssues) {
          const sev = String(iss.severity || '').toUpperCase();
          const refs = Array.isArray(iss.file_refs) && iss.file_refs.length ? ` — ${iss.file_refs.map((r) => `\`${r}\``).join(', ')}` : '';
          const sevTag = isDesignFinalize && sev === 'P1' ? 'P1 非阻塞提醒' : iss.severity;
          lines.push(`  - [${iss.id} ${sevTag}] ${iss.title}${refs}`);
          if (isDesignFinalize && sev === 'P1') {
            if (iss.trigger_scenario) lines.push(`    - 正常触发场景：${iss.trigger_scenario}`);
            if (iss.evidence) lines.push(`    - 依据：${iss.evidence}`);
            if (iss.suggestion) lines.push(`    - 建议：${iss.suggestion}`);
          } else if (iss.suggestion) {
            lines.push(`    - 建议：${iss.suggestion}`);
          }
        }
      }
    }
    if (isDesignFinalize && designAdvisoryP1Count > 0) {
      lines.push(
        '- **非阻塞 P1 提醒处理原则**：以上 P1 提醒未阻塞评审、也不会拉出新一轮复审。请独立判断：成立的直接吸收修订进设计定稿，不认同的直接略过（无需写 `REJECT` 辩论回执），并在给用户的聊天框大白话回复里顺手交代各条提醒的采纳与否及原因。',
      );
    }
    if (isDesignFinalize && reviewerQuestions.length > 0) {
      lines.push('');
      lines.push('## 🤔 评委提请用户拍板的业务 / 产品分歧（严禁悄悄替用户做主）');
      for (const q of reviewerQuestions) {
        lines.push(`- **【${q.label}】** ${q.text}`);
      }
      lines.push(
        '- **处理要求**：若上述分歧尚未被上方「用户已确认裁决」明确覆盖，请结合上下文整理成不含代码的大白话选项，**务必在回执中设 `needs_user_decision: true` 并填写 `decision_questions` 暂停请用户拍板**，不要擅自替用户选定口径直接派发实施方。',
      );
    }
    appendReviewerDesignIdeasBlock(lines, upstreamReviewOutcomes, { mode: 'finalize' });
  } else if (upstreamSummary) {
    lines.push('');
    lines.push('## 上游阶段交接摘要');
    lines.push(upstreamSummary.slice(0, 12_000));
  }

  lines.push('');
  lines.push('## 执行要求');
  if (isDesignFinalize) {
    lines.push(
      '1. 遵循 `AGENTS.md` 与下方架构不变量，吸收上方合理的设计提醒与思路完成最终设计定稿、锁定不变量，并整理给实施方的精简交接清单。',
    );
    lines.push(
      hadPriorDesignRevision
        ? '2. **变更与拍板确认**：本单在设计评审期间**经历过修订**。若相比用户原定需求发生了实质设计/体验/范围变更，或上方仍有未解决的评委业务拍板分歧，请在 JSON 设 `needs_user_decision: true` 并用大白话列清变更与选项暂停请用户确认；若未改变既定体验口径，设 `needs_user_decision: false` 自动派发实施对话。'
        : '2. **变更与拍板确认**：本单设计评审**首轮即直接通过**（未触发 P0 复审）。若吸收上方提醒/思路后发生了实质设计/体验变更，或上方存在待用户拍板的业务分歧，请在 JSON 设 `needs_user_decision: true` 并用大白话列清选项暂停请用户确认；否则设 `needs_user_decision: false`，总控台将自动派发实施对话开写代码。',
    );
  } else {
    const isFixRound = Boolean(upstreamTriage || upstreamDesignerEscalation);
    lines.push(
      isFixRound
        ? '1. 遵循 `AGENTS.md` 与下方锁定的架构不变量，在唯一拥有者模块落地并补齐直接与相邻回归测试；**分层跑测提速**：返修轮次优先运行本次改动及相邻受影响模块的定向单测与项目快检（跑测试优先用 `pytest -q --tb=short` 或 `node --test`，避免 `-vv` 刷爆上下文），仅当涉及共享核心底层或指令明确要求时再跑耗时全量套件。'
        : '1. 遵循 `AGENTS.md` 与下方锁定的架构不变量，在唯一拥有者模块落地并补齐直接与相邻回归测试；代码改动后运行项目约定的快检及受影响模块/核心回归测试（大型仓库无需对无关模块反复跑耗时全量套件，跑测试优先用 `pytest -q --tb=short` 或 `node --test`，避免 `-vv` 刷爆上下文）。',
    );
    lines.push(
      hasSeparatedDesigner
        ? `2. 若执行中发现与原设计/裁决指令存在真实技术冲突、架构歧义或环境限制导致验证受阻，**不要擅自打补丁硬凑，也不要直接要求用户拍板**，请在回执 JSON 标 \`needs_user_decision: true\` 并在 \`decision_questions\` 写清事实与待核实项，由总控台自动转交「${designerLabel}」核实定调。`
        : '2. 若执行中发现与原设计/裁决指令存在真实技术冲突，**不要擅自打补丁硬凑**，在回执 JSON 标 `needs_user_decision: true` 并列出清晰选项。',
    );
  }
  lines.push(
    '3. **技术明细写回执、聊天框说大白话**：精确改动/交接落点、验证命令与结果写在 `anti_patch_self_check.notes`（总控台会自动转交下游评审），最担心的高风险接缝填可选 `review_focus_hints`，涉及文案/UI/AI 成品时可在可选 `sample_outputs` 放 3～6 条真实样张。',
  );

  lines.push('');
  lines.push(buildInvariantsAnchor(run, { focus: step?.focus || 'code', reusedSession: Boolean(compactInvariants) }));

  lines.push('');
  const useFileReceipt = Boolean(canWriteResultFile && resultFilePath);
  if (useFileReceipt) {
    const safeResultPath = String(resultFilePath).replace(/\\/g, '/');
    lines.push(
      isDesignFinalize
        ? '## 第 3 步（收尾）：设计定稿与交接清单核对完成后，写入结果文件'
        : '## 第 3 步（收尾）：全部代码改动与验证真实完成后，再记录结果文件',
    );
    lines.push(
      `1. **收尾再写结果文件**：等你**实际完成上述工作后**，将实测结果按下方纯 JSON 格式（无 Markdown 围栏，布尔值按真实情况填 true/false）写入：\`${safeResultPath}\`（AgY 使用 \`write_file\` 且设 \`Overwrite: true\`；Codex 直接用本地文件/命令写入并覆盖）。`,
    );
    lines.push(
      hasSeparatedDesigner
        ? `2. **聊天框回复保持精简**：回复正文**不要粘贴 JSON 代码块**；简明汇报本次实际改了什么、验证结果，或需转交「${designerLabel}」核实的阻断项。`
        : '2. **聊天框回复严格保持清爽（大白话优先）**：给用户的聊天回复以及 JSON 的 `summary`、`decision_questions` **不要粘贴 JSON 代码块，也不要堆代码或函数名**；直接用大白话向用户汇报本次结论与需要确认的选项。',
    );
    lines.push('```json');
  } else {
    lines.push('## 第 3 步（收尾）：全部工作真实完成后，在回复末尾附上结果 JSON');
    lines.push('```review-hub-json');
  }
  lines.push(
    JSON.stringify(
      {
        invariants: needExtractInvariants
          ? [
              '运行环境与非目标边界：明确本项目真实运行环境（单人本地工具/单机应用还是高并发多租户服务），不追求超出该环境的极端叠加防御',
              '唯一入口：...',
              '状态模型与同步下游：...',
            ]
          : [],
        anti_patch_self_check: {
          single_entry_preserved: true,
          duplicate_branches_cleaned: true,
          notes: '按实测如实填写精确改动落点、验证命令与实测结果（总控台会自动把本字段技术细节转交下游双审，保持用户聊天框清爽）',
        },
        review_focus_hints: ['选填：最担心或希望代码/成品双审重点核查的 2～4 个高风险接缝/边界，无则留空 []'],
        sample_outputs: [
          '选填：纯代码重构留空 []；涉及文案/UI/AI 输出时放 3～6 条真实渲染或实跑样张，供人工闸门与双审直接评估体感',
        ],
        needs_user_decision: false,
        decision_questions: [],
        summary: '按实测如实填写本阶段落地与验证总结',
      },
      null,
      2,
    ),
  );
  lines.push('```');
  if (!isReadOnly) {
    lines.push('');
    lines.push(
      isDesignFinalize
        ? '现在请先核对关联设计文档与上游评审结果，确认定稿交接清单后写入结果文件。'
        : '现在请直接开始第 1 步：立即调用工具读取上方关联文档与目标源码，动手完成编码修改与验证。',
    );
  }
  return lines.join('\n');
}

/**
 * Ultra-short, zero-JSON follow-up prompt used ONLY when a writable implementer exits with
 * `toolCallCount === 0` and no valid receipt (e.g. fast model mistaking the receipt template
 * for a premature sign-off request). Snaps the model straight into tool-using coding mode.
 */
export function buildExecuteZeroToolKickPrompt({ stepName = '', resultFilePath = '' } = {}) {
  const safePath = resultFilePath ? String(resultFilePath).replace(/\\/g, '/') : '';
  return [
    `你误解了上一条消息的意思：没有要求你提前签字、放行或伪造回执！`,
    `你就是负责现在亲自动手完成「${stepName || '本阶段'}」代码修改与测试验证的实施工程师，且已经具备完整的工作区读写和命令执行权限。`,
    safePath
      ? `请现在立刻调用工具读取刚才列出的文档和相关源码，动手改代码并跑通测试；全部真实改完、测通之后，最后再把实测结果写入 ${safePath}。现在立刻开始第一步。`
      : '请现在立刻调用工具读取刚才列出的文档和相关源码，动手改代码并跑通测试；全部真实改完、测通之后再在末尾附上实测结果 JSON。现在立刻开始第一步。',
  ].join('\n');
}

export function buildDesignerEscalationPrompt({
  run,
  step,
  designerLabel = '设计对话 D',
  escalation = null,
  docPaths = [],
  impactMarkdown = '',
  priorSessionHandoff = '',
  userDecisionNote = '',
  canWriteResultFile = true,
  resultFilePath = '',
  compactInvariants = false,
}) {
  const implLabel = escalation?.implementerLabel || '实施对话 A';
  const escKind =
    escalation?.kind === 'anti_patch_self_check_failed'
      ? '实施方自检未能保持单一入口（single_entry_preserved=false）'
      : '实施方上报阻断、冲突或待核实项';
  const questions = Array.isArray(escalation?.decisionQuestions)
    ? escalation.decisionQuestions.filter(Boolean)
    : [];
  const hasUserReply = Boolean(String(userDecisionNote || '').trim());

  const lines = [];
  lines.push(`# 工作流总控台 · 设计统筹核实与处置（${step.name}）`);
  lines.push('');
  lines.push(`- **工单**：${run.title} (\`${run.id}\`)`);
  lines.push(`- **当前核实角色**：${designerLabel}（总控台唯一面向用户的统筹口）`);
  lines.push(`- **上报来源**：${implLabel}（阶段「${step.name}」，第 ${escalation?.loopCount || 1} 轮核实）`);
  lines.push(`- **上报类型**：${escKind}`);
  if (run.goal) lines.push(`- **任务目标**：${run.goal}`);
  appendDocPathsBlock(lines, docPaths);

  const decisionsBlock = buildUserDecisionsBlock(run, userDecisionNote);
  if (decisionsBlock) {
    lines.push('');
    lines.push(decisionsBlock);
  }

  if (priorSessionHandoff) {
    lines.push('');
    lines.push('## ♻️ 上任设计会话精简交接摘要');
    lines.push(priorSessionHandoff);
  }

  lines.push('');
  lines.push(`## 📨 ${implLabel} 上报的核实内容`);
  if (escalation?.summary) {
    lines.push(`- **实施方总述**：${escalation.summary}`);
  }
  if (escalation?.notes) {
    lines.push(`- **实施落点与环境备注**：${escalation.notes}`);
  }
  if (questions.length > 0) {
    lines.push('- **上报的具体问题 / 阻断项**：');
    questions.forEach((q, i) => lines.push(`  ${i + 1}. ${q}`));
  }

  if (impactMarkdown) {
    lines.push('');
    lines.push(impactMarkdown);
  }

  lines.push('');
  lines.push('## 你的核实与三选一裁决职责');
  lines.push(
    '1. **先自行核查，非必要绝不打扰用户**：本工单实行设计与实施分离，用户只与你交流。请直接读取工作区相关代码、改动和测试结果独立核实真实情况。',
  );
  lines.push(
    '2. **若实施方仅受限于环境/沙箱权限而未能跑通某项构建或测试**：请直接由你在本机环境补跑对应验证命令。若全部通过且代码符合原设计，直接选择 `proceed_next` 自动放行进入下一阶段（如代码双审）；若测出真实缺陷，选择 `return_to_implementer` 并给出清晰返修指令。',
  );
  lines.push(
    '3. **严格职责红线（严禁越权改码）**：本工单实行严格设计与实施分离。你在核实阶段**仅允许只读核查源码、执行只读验证/抓图命令并写入本轮核实回执 JSON**，**严禁直接编辑或修改任何业务源码**（即使实施方上一轮遗漏改动或未落地，也必须通过 `return_to_implementer` 的 `fix_directives` 明确唯一入口与验收标准交由实施方落地）；只有涉及**产品体验取舍、需求口径变更或高风险架构决策**必须由用户亲自拍板时，才选择 `escalate_user`。',
  );
  if (hasUserReply) {
    lines.push(
      '4. **响应用户最新拍板**：上方已附上用户就你上一轮请示给出的最新拍板意见。请直接按用户决定给出 `return_to_implementer`（写清给实施方的 `fix_directives`）或 `proceed_next`（放行进入下一阶段），除非仍有未决核心取舍，否则勿再次 `escalate_user`。',
    );
  }
  lines.push(
    `${hasUserReply ? '5' : '4'}. **面向用户的汇报口径**：若选择 \`escalate_user\`，你的聊天正文与 \`decision_questions\`、\`summary\` 必须使用**不含代码和函数名的大白话**，说清为什么需要取舍及各选项利弊。`,
  );

  lines.push('');
  lines.push(buildInvariantsAnchor(run, { focus: step?.focus || 'code', reusedSession: Boolean(compactInvariants) }));

  lines.push('');
  const useFileReceipt = Boolean(canWriteResultFile && resultFilePath);
  if (useFileReceipt) {
    const safeResultPath = String(resultFilePath).replace(/\\/g, '/');
    lines.push('## 输出格式要求（保持聊天框清爽：机器回执写文件，聊天框只说大白话）');
    lines.push(
      `1. **机器回执写入文件**：请将下方格式的纯 JSON（不要带 Markdown 围栏）直接写入文件：\`${safeResultPath}\`（AgY 使用 \`write_file\` 且设 \`Overwrite: true\`；Codex 直接用本地文件/命令写入并覆盖原文件）。`,
    );
    lines.push(
      '2. **聊天框回复严格保持清爽**：回复正文**不要粘贴 JSON 代码块，也不要堆代码或函数名**；用简明大白话说明你的核实结果与处置决定。',
    );
    lines.push('```json');
  } else {
    lines.push('## 输出格式要求（务必在回复最末尾附上以下 JSON 块）');
    lines.push('```review-hub-json');
  }
  lines.push(
    JSON.stringify(
      {
        resolution: 'proceed_next | return_to_implementer | escalate_user',
        fix_directives: [
          '仅当 resolution=return_to_implementer 时必填：写清给实施方的定向修改指令、唯一入口与验证命令',
        ],
        decision_questions: [
          '仅当 resolution=escalate_user 时必填：用不含代码和函数名的大白话列出需用户拍板的问题与选项',
        ],
        invariants: [],
        summary: '一句大白话总结你的核实结果与处置决定',
      },
      null,
      2,
    ),
  );
  lines.push('```');
  return lines.join('\n');
}

/**
 * Strict read-only prompt for Tier-2 `complete_receipt_only` recovery (R2-5, R1-2):
 * NEVER edits workspace files; outputs structured JSON solely in reply text.
 */
export function buildReceiptRepairPrompt({
  run,
  step,
  stepKindOverride = '',
  originalPromptSummary = '',
  originalReplyText = '',
  originalParsedReceipt = null,
  originalRawResultFileText = '',
  expectedIssueIds = [],
  validationErrors = [],
  workspaceDiffSummary = '',
  userDecisionNote = '',
}) {
  const effectiveKind = String(stepKindOverride || step?.kind || '').trim();
  const isTriage = effectiveKind === 'triage';
  const isDesignerEscalation = effectiveKind === 'designer_escalation';
  const lines = [];
  lines.push(
    `# 工作流总控台 · 强制只读结构化回执补录（${step.name}${isDesignerEscalation ? ' · 设计统筹核实' : ''}）`,
  );
  lines.push('');
  lines.push(`- **工单**：${run.title} (\`${run.id}\`)`);
  lines.push('- **严格只读声明**：原可写回合已完成工作但缺少合法结构化回执。本次补录**严禁修改任何工作区文件或执行写命令**，仅需基于下方原回合已落盘回执、原回复与只读工作区改动摘要，在回复正文输出合法 `review-hub-json` 块。');
  if (Array.isArray(validationErrors) && validationErrors.length > 0) {
    lines.push(`- **上次未通过原因**：${validationErrors.join('；')}`);
  }
  if (isTriage && expectedIssueIds.length > 0) {
    lines.push(`- **必须 100% 覆盖的问题编号（共 ${expectedIssueIds.length} 条）**：${expectedIssueIds.join('、')}`);
  }
  const repairDecisionsBlock = buildUserDecisionsBlock(run, userDecisionNote);
  if (repairDecisionsBlock) {
    lines.push('');
    lines.push(repairDecisionsBlock);
  }
  if (originalParsedReceipt && typeof originalParsedReceipt === 'object' && !Array.isArray(originalParsedReceipt)) {
    lines.push('');
    lines.push('## 原回合已落盘的部分结构化回执（只允许补全缺失或无效字段，严禁删除或篡改已有决定！）');
    lines.push(
      isDesignerEscalation
        ? '- **硬性保真要求**：若下方原回执已写明 `resolution`、`fix_directives`、`decision_questions` 或 `invariants`，本次补录**必须原样保留**，绝不可改换裁决方向或清空指令。'
        : '- **硬性保真要求**：若下方原回执已写明 `needs_user_decision: true`、具体 `decision_questions`、`anti_patch_self_check` 中的 `false` 结论、`invariants` 架构约束、或任意 `dispositions` 裁决（尤其是 `ESCALATE_USER`），本次补录**必须原样保留**，绝不可改回默认值、清空约束或篡改裁决。',
    );
    lines.push('```json');
    lines.push(JSON.stringify(originalParsedReceipt, null, 2).slice(0, 12_000));
    lines.push('```');
  } else if (originalRawResultFileText && String(originalRawResultFileText).trim()) {
    lines.push('');
    lines.push('## 原回合结果文件原文（请原样保留其中的待确认问题、裁决结论与事实，仅补齐合法 JSON 结构）');
    lines.push(String(originalRawResultFileText).trim().slice(0, 12_000));
  }
  if (originalPromptSummary) {
    lines.push('');
    lines.push('## 原阶段任务摘要');
    lines.push(originalPromptSummary.slice(0, 4000));
  }
  if (originalReplyText) {
    lines.push('');
    lines.push('## 原回合回复原文');
    lines.push(originalReplyText.slice(0, 12_000));
  }
  if (workspaceDiffSummary) {
    lines.push('');
    lines.push('## 当前工作区只读改动摘要');
    lines.push(workspaceDiffSummary.slice(0, 4000));
  }
  lines.push('');
  lines.push('## 输出要求（仅输出 1 句大白话说明 + 下方 `review-hub-json` 代码块，严禁写文件）');
  lines.push('```review-hub-json');
  lines.push(
    JSON.stringify(
      isTriage
        ? {
            invariants: [],
            dispositions: expectedIssueIds.slice(0, 2).map((id) => ({
              issue_id: id,
              action: 'ACCEPT_FIX | ACCEPT_ALT | REJECT | ESCALATE_USER',
              reason: '依据原回合结论整理',
              entry_point_check: '唯一入口核对',
              user_options: [],
            })),
            anti_patch_self_check: {
              single_entry_preserved: true,
              duplicate_branches_cleaned: true,
              notes: '基于原已完成回合补录回执',
            },
            needs_user_decision: false,
            decision_questions: [],
            summary: '已基于原回合成果补齐结构化回执',
          }
        : isDesignerEscalation
          ? {
              resolution: 'proceed_next | return_to_implementer | escalate_user',
              fix_directives: [],
              decision_questions: [],
              invariants: [],
              summary: '已基于原设计统筹核实回合补齐结构化回执',
            }
          : {
              invariants: [],
              anti_patch_self_check: {
                single_entry_preserved: true,
                duplicate_branches_cleaned: true,
                notes: '基于原已完成回合补录回执',
              },
              needs_user_decision: false,
              decision_questions: [],
              summary: '已基于原回合成果补齐结构化回执',
            },
      null,
      2,
    ),
  );
  lines.push('```');
  return lines.join('\n');
}

export function buildHandoffStepPrompt({
  run,
  step,
  finalSummary = '',
  reviewSummaries = [],
  reviewOutcomes = [],
  reviewOutcomeStatus = 'passed',
  impact = null,
  userDecisionNote = '',
}) {
  const lines = [];
  lines.push(`# 工作流总控台 · ${step.name}（结案同步与大白话汇报）`);
  lines.push('');
  const statusLineMap = {
    passed: `工单 **「${run.title}」**（\`${run.id}\`）已通过前置评审并完成本轮闭环`,
    issues_remaining: `工单 **「${run.title}」**（\`${run.id}\`）已到达收口阶段，但最近一轮评审仍记录有待关注/未全部通过的意见（请如实向用户说明，切勿宣称“已全部通过”）`,
    skipped: `工单 **「${run.title}」**（\`${run.id}\`）已进入收口阶段（前置评审阶段已跳过或未完成验收，请如实向用户说明）`,
    not_run: `工单 **「${run.title}」**（\`${run.id}\`）已进入收口阶段（本流程未包含已提交的评审阶段，请如实向用户说明现状）`,
  };
  const intro = statusLineMap[reviewOutcomeStatus] || statusLineMap.not_run;
  lines.push(
    `${intro}，以下为精简事实回执（无需展开代码与测试日志，请记入本对话上下文并向用户做一次清爽的结案汇报）：`,
  );
  lines.push('');
  if (finalSummary) lines.push(`- **最近阶段落地总结**：${finalSummary}`);
  if (Array.isArray(reviewSummaries) && reviewSummaries.length > 0) {
    const revTitle = reviewOutcomeStatus === 'passed' ? '终审通过结论' : '最近一轮评审记录（含未通过项）';
    lines.push(`- **${revTitle}**：`);
    for (const rs of reviewSummaries) lines.push(`  - ${rs}`);
  }
  appendReviewerDesignIdeasBlock(lines, reviewOutcomes, { mode: 'handoff' });
  if (run.invariants?.length) {
    lines.push('- **已落地的架构不变量**：');
    run.invariants.forEach((inv, i) => lines.push(`  ${i + 1}. ${inv}`));
  }
  if (impact?.changedFiles?.length) {
    lines.push(
      `- **实际涉及文件（${impact.changedFiles.length} 个）**：${impact.changedFiles
        .slice(0, 15)
        .map((f) => `\`${f}\``)
        .join('、')}`,
    );
  }
  const decisionsBlock = buildUserDecisionsBlock(run, userDecisionNote);
  if (decisionsBlock) {
    lines.push('');
    lines.push(decisionsBlock);
  }
  lines.push('');
  lines.push(
    '请用**不包含代码、函数名或变量名的大白话**直接向用户做简短结案汇报（说明最终做成了什么效果、评审确认了哪些关键保障、以及是否有需要用户亲自试玩或确认的事项；除非确有必要否则不贴代码，也无需额外改动工作区源码）。',
  );
  return lines.join('\n');
}

export function buildPreCompactSyncPrompt({
  run,
  participantLabel = '设计对话 D',
  currentPct = 70,
  docPaths = [],
  allowDocWrite = true,
  canWriteResultFile = true,
  resultFilePath = '',
}) {
  const lines = [];
  lines.push(`# 工作流总控台 · 压缩前记忆精简落盘（${participantLabel}）`);
  lines.push('');
  lines.push(`- **工单**：${run.title} (\`${run.id}\`)`);
  lines.push(
    `- **触发原因**：当前对话上下文已达 **${Number(currentPct || 0).toFixed(1)}%**，为避免后续任务半路触发系统自动压缩，总控台即将暂停提醒你让用户手动 \`/compact\`（**保留本原对话不换新**）。`,
  );
  appendDocPathsBlock(lines, docPaths);
  lines.push('');
  lines.push('## 请快速完成两件极轻的「精简合并」落盘动作（严禁翻全仓、严禁跑测试、严禁改源码）');
  if (allowDocWrite) {
    lines.push(
      '1. **设计文档精简同步（按需原位合并，绝不无脑追加）**：检查近期刚敲定的重要业务/产品取舍、设计变更或「为什么否决某方案」的理由是否已写入上述关联设计文档。若未写入，请**精简合并到文档原处**并删掉已过时的旧描述；若文档已是最新，则**不要多改任何文件**。',
    );
  } else {
    lines.push(
      '1. **只读模式说明**：本槽位当前为只读权限，**请勿修改任何工作区文档或源码**，只需把关键共识浓缩进下方的 `invariants` 与 `summary` 即可。',
    );
  }
  lines.push(
    '2. **架构不变量精简合并（严格控制在 3～6 条，绝不无脑堆长）**：对照下方现有不变量，**合并同类项、剔除已过时或重复的条文**，输出最新最硬的 3～6 条核心约束（每条精炼为 1 句短话、建议 ≤ 60 字，勿写段落小作文，且**第 1 条须明确或保留本项目的真实运行环境与非目标边界**），总控台将自动覆盖锁定，供 `/compact` 之后继续热注入防遗忘。',
  );
  lines.push('');
  lines.push(buildInvariantsAnchor(run, { compact: true }));
  lines.push('');
  const useFileReceipt = Boolean(canWriteResultFile && resultFilePath);
  if (useFileReceipt) {
    const safeResultPath = String(resultFilePath).replace(/\\/g, '/');
    lines.push('## 输出格式要求（极简回执写文件，聊天框只说 2～3 句大白话）');
    lines.push(
      `1. 请将下方纯 JSON（不要带 Markdown 围栏）直接写入文件：\`${safeResultPath}\`（AgY 使用 \`write_file\` 且设 \`Overwrite: true\`；Codex 直接用本地文件/命令写入并覆盖原文件）。`,
    );
    lines.push(
      '2. 聊天框回复**不要贴 JSON、不要贴代码**，只用 2～3 句大白话告诉用户「已同步了哪些要点、现在可以放心输入 `/compact` 啦」。',
    );
    lines.push('```json');
  } else {
    lines.push('## 输出格式要求（回复末尾附以下精简 JSON 块）');
    lines.push('```review-hub-json');
  }
  lines.push(
    JSON.stringify(
      {
        invariants: ['精简合并后的核心硬约束 1', '精简合并后的核心硬约束 2', '精简合并后的核心硬约束 3'],
        updated_docs: [],
        summary: '已将最新取舍与精简后的架构不变量落盘同步，现在可以放心输入 /compact。',
      },
      null,
      2,
    ),
  );
  lines.push('```');
  return lines.join('\n');
}
