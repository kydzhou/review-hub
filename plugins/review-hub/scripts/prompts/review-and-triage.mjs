import {
  buildInvariantsAnchor,
  buildUserDecisionsBlock,
  appendDocPathsBlock,
  appendReviewerDesignIdeasBlock,
} from './shared-anchors.mjs';

export function buildParallelReviewPrompt({
  run,
  step,
  iteration = 1,
  tagPrefix = 'R1',
  sourceReplyText = '',
  impactMarkdown = '',
  preReviewCheckMarkdown = '',
  priorTriage = null,
  priorTriageSummaryPath = '',
  priorSessionHandoff = '',
  docPaths = [],
  frozenDocs = [],
  userDecisionNote = '',
  existingSessionWarning = false,
}) {
  const focus = step.focus || 'code';
  const isDesign = focus === 'design';
  const isProse = focus === 'prose';
  const isRereview = iteration > 1;
  const allowDesignIdeas = isDesign && iteration === 1;

  const lines = [];
  lines.push(
    `# 工作流总控台 · ${step.name}（第 ${iteration} 轮 · ${tagPrefix} 独立只读评审）`,
  );
  lines.push('');
  lines.push(`- **工单**：${run.title} (\`${run.id}\`)`);
  lines.push(
    `- **审校焦点**：${
      isDesign ? '设计架构定稿评审（聚焦方向、产品取舍、共享状态与高危边界）' : isProse ? '文档 / 文案专项审校' : '代码实现与架构逐行复核'
    }`,
  );
  if (run.goal) lines.push(`- **任务目标**：${run.goal}`);
  appendDocPathsBlock(lines, docPaths, frozenDocs, { strictFrozenOnly: true });
  if (existingSessionWarning) {
    lines.push(
      '- **严格只读声明**：本次复用已有会话执行只读评审，**严禁修改任何工作区文件或执行写操作**。',
    );
  }
  if (step.instructions) {
    lines.push(`- **本阶段专项指令**：${step.instructions}`);
  }

  const decisionsBlock = buildUserDecisionsBlock(run, userDecisionNote);
  if (decisionsBlock) {
    lines.push('');
    lines.push(decisionsBlock);
  }

  lines.push('');
  lines.push('## 评审职责与重点');
  lines.push(
    '0. **反凑数免责原则（重要）**：如果核心路径、数据安全与架构唯一入口均已稳固，**直接给出 `verdict: "pass"` 且 `issues: []` 是最高质量的专业表现**；严禁为了显得“认真严格”而去强行凑问题，或把极端理论假设、手工篡改底层文件、多重崩溃叠加硬抬成 P0/P1 阻塞。每条 `P0`/`P1` 阻塞项必须写清 `trigger_scenario`（正常使用下用户如何触发）；写不出正常触发路径的一律归为非阻塞 `P2`。',
  );
  if (isDesign) {
    lines.push(
      '1. **架构级边界（阻塞项仅限 P0/P1 硬伤）**：对照项目 `AGENTS.md`、项目架构文档与相关域规格，严格拦截：① 方向性冲突或漏掉强相邻模块；② 共享状态/单一入口模型缺陷或明显补丁架构；③ 丢数据、毁坏旧数据、并发破坏、权限/安全越权等高危边界；④ 未敲定的产品/业务取舍（标 `needs_user_decision: true` 并用大白话列选项）。',
    );
    lines.push(
      '2. **不把纯文字设计评审拖成代码级预审**：具体函数内部写法细节、测试夹具构造、微末实现边角等适合写代码与单测阶段验证的事项，请归类为**非阻塞 `P2` 开工提醒**（供实施方与后续代码双审核验），不要因此卡住开工。',
    );
    lines.push(
      '3. **可读范围与独立盲审**：可自由只读查阅工作区任意源码、测试与相关文档交叉核验（上述已列出文档读冻结副本即可）；只需严守双盲隔离——严禁翻看总控台状态目录、另一位评审的记录或原生对话日志。',
    );
    if (allowDesignIdeas) {
      lines.push(
        '4. **可选补充设计思路（`design_ideas` · 仅首轮开放、绝不拦车）**：除了拦截 P0/P1 架构与数据硬伤外，如果你发现有明显更轻量的结构、更好的交互/体验/玩法替代做法、可复用的设计亮点或更有灵感的方案，欢迎在选填字段 `design_ideas` 里补充 **0～3 条**大白话建议（每条简述做法与为什么更好，取舍权交由设计与用户审定）。**没有明显更好的方案就留空 `[]`，严禁凑数，且绝不因为设计建议把 `verdict` 判成不通过**。',
      );
    }
  } else if (isProse) {
    lines.push(
      '1. 对照项目文档与写作规范及现行文案契约，检查文档/文案有无逻辑矛盾、模糊表述、遗漏边界或与代码实现不一致之处。',
    );
    lines.push(
      '2. 可自由只读查阅工作区相关源码、配置与文档对照核验（上述已列出文档优先读冻结副本），仅基于真实文件证据提出问题并给出具体 `文件:行号` 或键值；严禁读取另一位评审的产物或总控台状态目录。',
    );
    lines.push(
      '3. **允许系统性文风/体感问题归类汇总**：若发现多处存在同类腔调、译制腔/AI 套话、角色口吻走偏或结构模板化问题，可归类为 1 条系统性问题，在 `file_refs` 标注所属章节/表区段，并在 `evidence` 中直接摘录 2～3 句典型原文样句与对照改写方向，不必机械拆成零碎单行代码缺陷；无论 `pass` 与否，请在 `verification_coverage` 如实汇报本轮实际审读/通扫的条目数与抽样覆盖范围。',
    );
  } else {
    lines.push(
      '1. **务实的逐行实证审计**：按项目文档声明的真实运行环境与本批范围定级，基于真实源码、现行契约与下方静态 AST 耦合影响表独立核查；所有问题必须给具体 `文件:行号` 与复现/反例依据，不接受泛泛猜测，也严禁将极端理论假设、手工篡改底层状态或非本批历史旁支标为 P0/P1 阻塞。',
    );
    lines.push(
      '2. **反补丁专项审计（`patch_risk`）**：重点检查本次实现/返修是否真正收口到唯一入口，有无在调用侧加特判补丁、旧字段复用两重语义、或漏改耦合表里未动的上游调用方/异常与重启恢复。',
    );
    lines.push(
      '3. 若发现本轮修改确实是局部补丁，请在 JSON 中把 `patch_risk` 标为 `"confirmed_patch"`（高度可疑标 `"suspect"`）。',
    );
    lines.push(
      '4. **自由读取工作区源码与只读复验**：请直接只读查阅工作区全部改动/新增源码、测试文件（含耦合表列出的新增未跟踪文件）、上下游模块与 `git diff` 做逐行实证，无需等待或索要冻结代码补丁包；如需只读运行 `pytest` 复验，统一使用 `-q --tb=short`，避免 `-vv` 刷爆上下文；无论 `pass` 与否，请在 `verification_coverage` 中用 2～4 条简述本轮实际核查过的文件范围与只读验证结果；严守双盲隔离——严禁读取另一位评审的记录、总控台状态目录或原生对话日志。',
    );
  }
  lines.push(
    '- **严禁越权操控桌面**：只读评审严禁修改任何工作区文件，也**严禁调用任何桌面控制、鼠标/键盘操控、浏览器控制或截屏工具**。',
  );

  if (priorSessionHandoff) {
    lines.push('');
    lines.push('## ♻️ 上任评审会话精简交接摘要');
    lines.push(priorSessionHandoff);
  }

  // Whole-entry priorTriage (never mid-sentence 8000-char truncated, R2-18)
  if (isRereview) {
    lines.push('');
    lines.push(`## 🎯 第 ${iteration} 轮复审收敛纪律（严防无休止边缘拉锯）`);
    lines.push(
      '1. **聚焦回归与闭合**：第 2 轮及以后的复审，重点核实上轮采纳项是否真正闭合、有无引入新回归以及架构不变量是否稳固。',
    );
    lines.push(
      '2. **尊重基于真实运行环境的务实 `REJECT`**：若负责方已如实核对源码，并基于项目真实运行环境给出充分的「常规使用无感 / 需多重崩溃或毫秒竞态叠加 / 收益复杂度失衡」依据，请客观予以关闭，**严禁将同一低概率边缘假设反复升级为 P0/P1 阻塞或标为 `confirmed_patch`**。',
    );
    if (iteration >= 3) {
      lines.push(
        `3. **高轮次收敛放行提醒（当前第 ${iteration} 轮）**：若核心路径、安全边界与架构不变量均已稳固，**严禁沿着上轮防御代码继续向下深挖更极端的微秒级/多重崩溃叠加边缘来阻断放行**；确有值得记下供后续参考的微小优化，请仅标为非阻塞 \`P2\` 并在 \`verdict\` 给出 \`"pass"\`。`,
      );
    }
  }
  if (isRereview && priorTriage) {
    lines.push('');
    lines.push(`## 上一轮（第 ${iteration - 1} 轮）负责方独立裁决与反驳记录`);
    lines.push(
      '请逐条核实修改是否真正闭合且无补丁味；对负责方标为 `REJECT` 或 `ACCEPT_ALT` 的条目，请基于源码、架构不变量与项目真实运行环境客观复议——若对方反证或收益复杂度判断成立请关闭问题，仅在常规使用核心风险仍成立时保留阻塞项并给反例：',
    );
    if (priorTriageSummaryPath) {
      lines.push(`- 完整只读裁决副本：\`${String(priorTriageSummaryPath).replace(/\\/g, '/')}\``);
    }
    if (priorTriage.summary) lines.push(`- **上轮总结**：${priorTriage.summary}`);
    const disps = Array.isArray(priorTriage.dispositions) ? priorTriage.dispositions : [];
    for (const d of disps) {
      lines.push(`- **[${d.issue_id}] ${d.action}**：${d.reason || ''}`);
      if (d.entry_point_check) lines.push(`  - 唯一入口：${d.entry_point_check}`);
    }
  }

  if (sourceReplyText) {
    lines.push('');
    lines.push('## 上游阶段技术交接与最新说明');
    lines.push(sourceReplyText.slice(0, 12_000));
  }

  if (preReviewCheckMarkdown) {
    lines.push('');
    lines.push(preReviewCheckMarkdown);
  }

  if (impactMarkdown && step.attachCoupling) {
    lines.push('');
    lines.push(impactMarkdown);
  }

  lines.push('');
  lines.push(buildInvariantsAnchor(run));

  lines.push('');
  lines.push('## 输出格式要求（节省额度：严禁重复写两遍问题明细！）');
  lines.push(
    `1. **正文极简**：回复正文**最多写 1～2 句大白话总评**（如结论与最大关注点），**严禁在正文里把问题列表和依据写一遍、再在末尾 JSON 里重复抄一遍**。`,
  );
  lines.push(
    `2. **全部明细只写在末尾 JSON 块里**（每条 \`id\` 在本评审内必须严格唯一，使用 \`${tagPrefix}-1\`、\`${tagPrefix}-2\` 等；**若仅有非阻塞 \`P2\` 建议且无 P0/P1 阻塞项、无补丁风险，请直接将 \`verdict\` 设为 \`"pass"\`**）：`,
  );
  lines.push('```review-hub-json');
  lines.push(
    JSON.stringify(
      {
        verdict: 'pass | issues_found | needs_user_decision',
        patch_risk: 'none | suspect | confirmed_patch',
        patch_notes: '如有补丁味风险在此简述，否则留空',
        needs_user_decision: false,
        decision_questions: ['仅在需要用户拍板产品/业务口径时填写（请用不含代码的大白话写清选项与影响）'],
        verification_coverage: [
          '选填推荐（2～4 条）：简述本轮实际核查的文件/条目范围、抽样或全表通扫统计、只读校验命令结果（即使 pass 也如实交代审了什么）',
        ],
        issues: [
          {
            id: `${tagPrefix}-1`,
            severity: 'P0 | P1 | P2',
            title: '一句话问题标题',
            trigger_scenario: 'P0/P1 必填（大白话）：正常使用下如何触发该问题；写不出正常触发路径请改标 P2',
            file_refs: ['src/example.py:42'],
            evidence: '源码/契约/反例依据',
            is_patch_smell: false,
            suggestion: '建议方向（供负责方独立裁决）',
          },
        ],
        ...(allowDesignIdeas
          ? {
              design_ideas: [
                '选填（0～3 条大白话，仅设计评审首轮开放；无明显更好思路直接留空 []，严禁凑数，也绝不因此把 verdict 判成不通过）',
              ],
            }
          : {}),
        summary: '一句话大白话总体结论（供用户快速看懂，避免堆代码与函数名）',
      },
      null,
      2,
    ),
  );
  lines.push('```');
  return lines.join('\n');
}

export function buildTriageStepPrompt({
  run,
  step,
  participantLabel = '负责方',
  reviewOutcomes = [],
  impactMarkdown = '',
  preReviewCheckMarkdown = '',
  priorSessionHandoff = '',
  docPaths = [],
  userDecisionNote = '',
  needExtractInvariants = false,
  triageMode = 'direct_fix',
  canWriteResultFile = true,
  resultFilePath = '',
}) {
  const isDelegate = triageMode === 'delegate_to_execute';
  const lines = [];
  lines.push(`# 工作流总控台 · ${step.name}（独立核实与裁决）`);
  lines.push('');
  lines.push(`- **工单**：${run.title} (\`${run.id}\`)`);
  lines.push(`- **当前执行角色**：${participantLabel}`);
  lines.push(
    `- **分工模式**：${
      isDelegate
        ? '🧭 **独立评估定调模式（委托下游实施方改码）**（核对评审问题清单与争议代码行，给下游实施方下达清晰单一入口修改指令，按分工把改码与跑测留给下游实施方以保护本对话上下文）'
        : '✍️ **核实并直接修改模式**（独立判断后，对成立项直接按单一入口修复并跑验证）'
    }`,
  );
  appendDocPathsBlock(lines, docPaths);
  if (step.instructions) {
    lines.push(`- **本阶段专项指令**：${step.instructions}`);
  }

  const decisionsBlock = buildUserDecisionsBlock(run, userDecisionNote);
  if (decisionsBlock) {
    lines.push('');
    lines.push(decisionsBlock);
  }

  const confirmedPatchRevs = (reviewOutcomes || []).filter((r) => r.patchRisk === 'confirmed_patch');
  if (confirmedPatchRevs.length > 0) {
    lines.push('');
    lines.push('## ⚠️ 评审标记了补丁风险（`confirmed_patch` · 请独立核实勿盲从）');
    lines.push(`- **标记来源**：${confirmedPatchRevs.map((r) => r.label).join('、')}`);
    for (const r of confirmedPatchRevs) {
      if (r.patchNotes) lines.push(`- **【${r.label}】说明**：${r.patchNotes}`);
    }
    lines.push(
      '- **独立核查准则**：请先独立核实上述指控**同时满足两条**：① 确实是局部特判/补丁式写法；② 对应场景属于当前运行环境下的真实风险。若两条均成立，应回唯一共享入口根治；若原场景本身属于多重崩溃/毫秒竞态叠加或收益复杂度失衡的过度防御，**请直接 `REJECT` 并写清依据，严禁为了迎合告警去堆叠更复杂的状态机或锁**；若涉及产品口径取舍则标 `ESCALATE_USER`。',
    );
  }

  lines.push('');
  lines.push('## 你的决策权限（请严格保持独立判断，切忌照单全收！）');
  lines.push('1. **双关核验（缺一不可）**：每条问题必须同时过两关，不得仅凭「代码上理论上能构造出反例」就全部接受，且必须 100% 覆盖下方全部 `issue_id`（不得遗漏或重复）：');
  lines.push('   - **事实关**：对照源码与契约，核实问题本身是否真实存在；');
  lines.push(
    '   - **实用与成本收益关**：对照项目真实运行环境（见下方第 1 条架构不变量；未声明高并发/多租户/对抗场景时默认按常规单机/单人使用评定），评估正常使用触发概率与改动复杂度——**理论成立不等于必须现在修**！',
  );
  lines.push(
    '- **明确区分必改阻塞（P0/P1）与非阻塞提醒（P2）**：常规使用真实可感的缺陷或核心安全底线破坏（P0/P1）必须认真修复；对于 **`P2` 非阻塞建议**，仅在顺手且零复杂度代价（如 1～3 行清晰纠偏）时顺带修复；凡需新增状态追踪、跨模块改动、或仅防毫秒级竞态/多重崩溃叠加窗口的 `P2` 建议，**应直接 `REJECT`（可记为后续备忘）而绝不为此拖延放行或拉出新一轮返修**。',
  );
  if (isDelegate) {
    lines.push(
      '2. **保护本设计对话长期上下文**：按需精准查阅评审 `file_refs` 点到的少量争议代码行即可，把具体改码与跑全量测试交给下游实施方。',
    );
    lines.push('3. 对每一条问题明确给出四选一裁决：');
    lines.push('   - `ACCEPT_FIX`：问题在正常使用或核心底线下真实成立且值得本轮修复，在 `fix_directives` 中写清要求下游实施方在哪个唯一入口如何修、补什么验证；');
    lines.push('   - `ACCEPT_ALT`：问题成立且值得修，但评审建议的修法偏补丁或过重，在 `fix_directives` 中给出更干净轻量的架构修法；');
    lines.push(
      '   - `REJECT`：满足以下任一条件即可直接驳回（**严禁下游按此改码**）：① 问题不成立、误报或与既定设计取舍冲突（附源码/契约反证）；② 虽在极端条件下理论上可复现，但按当前运行环境属于多重崩溃/断线/毫秒并发叠加、正常使用无感、非本批历史旁支或收益复杂度明显失衡的过度防御（写明触发前提、实际影响与成本收益依据）；',
    );
    lines.push('   - `ESCALATE_USER`：你自己不确定，或涉及业务口径/体验/范围取舍，**不要硬猜**，写出清晰选项、影响与推荐理由，总控台将自动暂停请用户拍板。');
  } else {
    lines.push('2. 对每一条问题明确给出四选一处置：');
    lines.push('   - `ACCEPT_FIX`：问题在正常使用或核心底线下真实成立且值得本轮修复，已按**统一入口、非补丁**方式修复并验证；');
    lines.push('   - `ACCEPT_ALT`：问题成立且值得修，但评审建议偏补丁或过重，你已采用更干净轻量的架构修法并验证；');
    lines.push(
      '   - `REJECT`：满足以下任一条件即可直接驳回（**不改代码**）：① 问题不成立、误报或与既定设计取舍冲突（附源码/契约/实测反证）；② 虽在极端条件下理论上可复现，但按当前运行环境属于多重崩溃/断线/毫秒并发叠加、正常使用无感、非本批历史旁支或收益复杂度明显失衡的过度防御（写明触发前提、实际影响与成本收益依据）；',
    );
    lines.push('   - `ESCALATE_USER`：你自己不确定，或涉及业务口径/体验/范围取舍，**不要硬猜**，写出清晰选项与推荐理由，总控台将自动暂停请用户拍板。');
    lines.push('3. 若本次改了代码，必须在处置中写明修改后的验证结果（专项测试 / 项目检查命令）。');
    lines.push(
      '4. **测试输出控体积**：跑测试时优先使用精简输出参数（如 `pytest -q --tb=short` 或 `node --test`），避免使用 `-vv` 在失败时把巨型局部变量刷爆上下文。',
    );
  }
  lines.push(
    '- **面向用户的汇报口径（大白话优先）**：给用户看的正文汇报，以及 JSON 里的 `summary`、`decision_questions`、`user_options`，请直接用**不包含代码、函数名、变量名或代码片段的大白话**，从实际效果、体验和取舍利弊讲清楚；精确的文件路径与改码技术要求只写在 `fix_directives` 和 `entry_point_check` 中。',
  );
  lines.push(
    '- **安全边界**：本阶段严禁调用桌面控制/截屏工具（如 `windows-computer-use` 等），仅通过代码读写与终端测试完成核实与裁决。',
  );

  if (priorSessionHandoff) {
    lines.push('');
    lines.push('## ♻️ 上任会话精简交接摘要');
    lines.push(priorSessionHandoff);
  }

  lines.push('');
  if (preReviewCheckMarkdown) {
    lines.push(preReviewCheckMarkdown);
    lines.push('');
    lines.push('请先针对上述送审前机检报错完成根因修复并本地复验通过（本次无上游评审 issue_id，`dispositions` 留空数组 `[]` 即可）。');
    lines.push('');
  }
  if (reviewOutcomes.length > 0) {
    lines.push('## 上游评审汇总');
    for (const rev of reviewOutcomes) {
      lines.push(`### ${rev.label}（${rev.provider.toUpperCase()} · ${rev.modelDisplay}）`);
      lines.push(
        `- 结论：\`${rev.verdict}\` · 补丁风险：\`${rev.patchRisk}\` · 摘要：${rev.summary || '（见正文）'}`,
      );
      if (rev.patchNotes) lines.push(`- 补丁风险说明：${rev.patchNotes}`);
      if (rev.decisionQuestions?.length > 0) {
        lines.push(`- 提请用户拍板：${rev.decisionQuestions.join('；')}`);
      }
      if (rev.issues?.length > 0) {
        for (const iss of rev.issues) {
          const refs = (iss.file_refs || []).map((r) => `\`${r}\``).join(', ');
          const patchTag = iss.is_patch_smell ? ' [补丁味]' : '';
          lines.push(`- **[${iss.id}] (${iss.severity})${patchTag} ${iss.title}**${refs ? ` — ${refs}` : ''}`);
          if (iss.trigger_scenario) lines.push(`  - 正常触发场景：${iss.trigger_scenario}`);
          if (iss.evidence) lines.push(`  - 依据：${iss.evidence}`);
          if (iss.suggestion) lines.push(`  - 建议：${iss.suggestion}`);
        }
      } else if (!rev.parseOk && rev.rawPreview) {
        lines.push('- （未提取到标准 JSON，原文摘录如下）：');
        lines.push(rev.rawPreview);
      }
      lines.push('');
    }
    if (appendReviewerDesignIdeasBlock(lines, reviewOutcomes, { mode: 'triage' })) {
      lines.push('');
    }
  }

  if (impactMarkdown && step.attachCoupling) {
    lines.push(impactMarkdown);
    lines.push('');
  }

  lines.push(buildInvariantsAnchor(run));

  lines.push('');
  const useFileReceipt = Boolean(canWriteResultFile && resultFilePath);
  if (useFileReceipt) {
    const safeResultPath = String(resultFilePath).replace(/\\/g, '/');
    lines.push('## 输出格式要求（保持聊天框清爽：机器回执写文件，聊天框只说大白话）');
    lines.push(
      `1. **机器回执写入文件**：请将下方格式的纯 JSON（不要带 Markdown 围栏）直接写入文件：\`${safeResultPath}\`（AgY 使用 \`write_file\` 且设 \`Overwrite: true\`；Codex 直接用本地文件/命令写入并覆盖原文件）。`,
    );
    lines.push(
      '2. **聊天框回复严格保持清爽**：给用户的聊天回复里**不要粘贴 JSON 代码块，也不要堆代码、函数名或变量名**；直接用简洁大白话告诉用户你采纳了什么、驳回了什么、实际改出了什么效果，以及如有需要用户拍板的事项用通俗选项说明。',
    );
  } else {
    lines.push('## 输出格式要求（只读权限：请务必在回复最末尾附上以下 JSON 块，严禁写文件）');
  }
  if (needExtractInvariants) {
    lines.push(
      '（提示：当前工单尚未填写架构不变量，请顺便在 `invariants` 数组中提炼 3～5 条本任务硬性架构不变量——其中**第 1 条须明确当前项目的真实运行环境与非目标边界**，供后续每步自动锁定注入。）',
    );
  }
  lines.push(useFileReceipt ? '```json' : '```review-hub-json');
  lines.push(
    JSON.stringify(
      {
        invariants: needExtractInvariants
          ? [
              '运行环境与非目标边界：明确本项目真实运行环境（如单人本地工具/单机应用还是高并发多租户服务），不追求超出该环境的极端叠加防御',
              '唯一入口：...',
              '状态模型与同步下游：...',
            ]
          : [],
        dispositions: [
          {
            issue_id: 'R1-1',
            action: 'ACCEPT_FIX | ACCEPT_ALT | REJECT | ESCALATE_USER',
            reason: '核实依据（必含：正常使用触发概率/实际影响 + 采纳或驳回的成本收益判断）',
            entry_point_check: '改动应落在哪个唯一入口、须删净哪些重复分支（REJECT 时可写无需改动）',
            user_options: ['仅 ESCALATE_USER 时填写：选项A / 选项B 及推荐理由'],
          },
        ],
        ...(isDelegate
          ? {
              fix_directives: [
                '仅针对 ACCEPT_FIX / ACCEPT_ALT 填写：明确告诉下游实施方改哪个唯一入口、禁止在哪里加特判、改完跑哪些测试',
              ],
            }
          : {}),
        anti_patch_self_check: {
          single_entry_preserved: true,
          duplicate_branches_cleaned: true,
          notes: '简述改动落点、如何避免打补丁式修复以及验证结果（总控台将自动提取给下游评审）',
        },
        review_focus_hints: ['选填：希望下轮评审重点核查的 2～4 个高风险接缝或边界，无则留空 []'],
        sample_outputs: [
          '选填：纯代码任务留空 []；涉及文案/UI/AI 输出时放 3～6 条真实渲染或实跑样张，供人工闸门与双审直接评估体感',
        ],
        pragmatism_self_check: {
          evaluated_real_world_impact: true,
          rejected_over_engineering: true,
          notes: '简述本轮如何按项目真实运行环境区分常规必改项与可驳回的极端边缘建议',
        },
        needs_user_decision: false,
        decision_questions: [],
        summary: isDelegate ? '本轮独立裁决与架构定调总结' : '本轮独立核实、修改与验证总结',
      },
      null,
      2,
    ),
  );
  lines.push('```');
  return lines.join('\n');
}

export function buildReviewFormatNudgePrompt({
  run,
  step,
  tagPrefix = 'R1',
  validationErrors = [],
  attemptNumber = 1,
  maxAttempts = 2,
} = {}) {
  const lines = [];
  lines.push(`# 工作流总控台 · 只读评审回执格式自动催补（第 ${attemptNumber}/${maxAttempts} 次 · ${step?.name || '评审'}）`);
  lines.push('');
  lines.push(`- **工单**：${run?.title || ''} (\`${run?.id || ''}\`)`);
  lines.push(
    '- **严格只读且无需重审**：你刚才提交的评审回复未通过结构化格式校验。**无需重新读取工作区或重新审查代码**，只需基于你刚才已经完成的独立评审结论，立即补充输出一个完整合规的 `review-hub-json` 代码块。',
  );
  if (Array.isArray(validationErrors) && validationErrors.length > 0) {
    lines.push(`- **未通过原因**：${validationErrors.join('；')}`);
  }
  lines.push('');
  lines.push(`## 请直接输出 1 句简短说明 + 下方完整 \`review-hub-json\` 块（必填 \`verdict\`、\`patch_risk\`、\`issues\` 数组、\`summary\`，每条问题 \`id\` 以 \`${tagPrefix}-\` 开头且唯一）：`);
  lines.push('```review-hub-json');
  lines.push(
    JSON.stringify(
      {
        verdict: 'pass | issues_found | needs_user_decision',
        patch_risk: 'none | suspect | confirmed_patch',
        patch_notes: '',
        needs_user_decision: false,
        decision_questions: [],
        issues: [
          {
            id: `${tagPrefix}-1`,
            severity: 'P0 | P1 | P2',
            title: '一句话问题标题',
            file_refs: ['src/example.mjs:10'],
            evidence: '源码/契约依据',
            is_patch_smell: false,
            suggestion: '建议方向',
          },
        ],
        summary: '一句话大白话总体结论',
      },
      null,
      2,
    ),
  );
  lines.push('```');
  return lines.join('\n');
}
