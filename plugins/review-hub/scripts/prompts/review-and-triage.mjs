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
  compactInvariants = false,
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
  if (isDesign) {
    lines.push(
      `0. **反凑数免责与设计定性（重要）**：设计评审定位为「**${
        allowDesignIdeas ? '排 P0 大雷 + 当合伙人献策' : 'P0 硬伤闭环复核'
      }**」，**只有「直接动工必推倒重来」的 \`P0\` 致命伤或 \`confirmed_patch\` 补丁架构才会阻塞打回（最多复审 1 次）**；\`P1\` 重点提醒与 \`P2\` 开工备忘${
        allowDesignIdeas ? '及 `design_ideas` 新思路' : ''
      }**全部不拦车**，直接交由设计方吸收定稿。如果核心方向、数据安全与架构唯一入口均已稳固，**直接给出 \`verdict: "pass"\` 是最高质量的专业表现**；严禁为显得严格强行把普通提醒拔高成 P0。每条 \`P0\`/\`P1\` 须按底部「务实风险标尺」评定并写清 \`trigger_scenario\`（正常使用下如何触发）；写不出正常触发路径的一律归为 \`P2\`。`,
    );
    lines.push(
      '1. **分层架构核查（P0 阻塞 vs P1 非阻塞提醒 vs 产品拍板）**：对照项目 `AGENTS.md`、架构文档与相关域规格：① 仅当存在直接动工必翻车的方向性冲突、丢数据/毁坏旧数据/权限越权、或明显补丁式共享状态模型时标 **`P0`（阻塞项）** 或 `confirmed_patch`；② 其他值得设计方在定稿前补齐的相邻模块联动、边界说明或回滚细节标 **`P1`（非阻塞重点提醒，直通定稿吸收）**；③ 未敲定的产品/业务取舍标 `needs_user_decision: true` 并在 `decision_questions` 用大白话列选项（由设计方整理后请用户拍板，不拉出复审循环）。',
    );
    lines.push(
      '2. **不把纯文字设计评审拖成代码级预审**：具体函数内部写法细节、测试夹具构造、微末实现边角等适合写代码与单测阶段验证的事项，请归类为**非阻塞 `P2` 开工提醒**（供实施方与后续代码双审核验），不要因此卡住开工。',
    );
    if (allowDesignIdeas) {
      lines.push(
        '3. **合伙人式设计思路启发（`design_ideas` · 仅首轮开放、完全非阻塞、0～4 条）**：审完架构与风险后，请换上「资深架构师 / 产品合伙人」的视角通扫整体方案，从以下 3 个切入点发散（有真灵感就大方提，没灵感直接留空 `[]`，不设下限也严禁凑水货）：① **做减法**：有没有能大幅少写代码、直接复用现有机制的更轻做法？② **体验 / 玩法升维**：站在最终用的人视角，有没有换个交互或顺手加一小笔就能体感翻倍的巧思？③ **更巧的架构替代**：有没有几乎不增复杂度、但以后更好改更稳的替代方案？每条用大白话写清**怎么改、好在哪、大概代价**；该字段与 `issues` 完全独立，**绝不因为设计建议把 `verdict` 判成不通过**。',
      );
    }
  } else {
    lines.push(
      '0. **反凑数免责原则（重要）**：如果核心路径、数据安全与架构唯一入口均已稳固，**直接给出 `verdict: "pass"` 且 `issues: []` 是最高质量的专业表现**；严禁为显得严格而强行凑问题。每条 `P0`/`P1` 阻塞项必须按底部「务实风险标尺」评定，并写清 `trigger_scenario`（正常使用下如何触发）；写不出正常触发路径的一律归为非阻塞 `P2`。',
    );
    if (isProse) {
      lines.push(
        '1. 对照项目文档、写作规范与现行文案契约，核查有无逻辑矛盾、模糊表述、遗漏边界或与代码实现不一致之处，所有问题给具体 `文件:行号` 或键值依据。',
      );
      lines.push(
        '2. **允许系统性文风/体感问题归类汇总**：若多处存在同类腔调、译制腔/AI 套话、角色口吻走偏或结构模板化问题，可归类为 1 条系统性问题，在 `file_refs` 标注所属章节/表区段，并在 `evidence` 中摘录 2～3 句典型原文与改写方向；无论 `pass` 与否，请在 `verification_coverage` 如实汇报实际审读/通扫条目数与覆盖范围。',
      );
    } else {
      lines.push(
        '1. **务实的逐行实证审计**：请直接只读查阅工作区全部改动/新增源码、测试文件（含耦合表列出的未跟踪文件）与 `git diff` 独立核查；所有问题须给具体 `文件:行号` 与复现/反例依据，不接受泛泛猜测；如需只读运行 `pytest` 复验，统一使用 `-q --tb=short`；无论 `pass` 与否，请在 `verification_coverage` 用 2～4 条简述实际核查范围与只读验证结果。',
      );
      lines.push(
        '2. **反补丁专项审计（`patch_risk`）**：重点检查本次实现/返修是否收口到唯一入口，有无调用侧特判补丁、旧字段复用两重语义、或漏改耦合表里未动的上游调用方/异常与重启恢复；确认局部补丁标 `"confirmed_patch"`，高度可疑标 `"suspect"`。',
      );
    }
  }
  lines.push(
    '- **只读、双盲与安全底线**：可自由只读查阅工作区任意源码、测试与相关文档交叉核验（上方列出的文档优先读冻结副本）；严禁修改任何工作区文件，严禁读取另一位评审的记录、总控台状态目录或原生对话日志，也**严禁调用任何桌面控制、鼠标/键盘操控、浏览器控制或截屏工具**。',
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
      `2. **尊重基于真实运行环境的务实 \`REJECT\`**：若负责方已如实核对源码，并基于项目真实运行环境给出充分的「常规使用无感 / 需多重崩溃或毫秒竞态叠加 / 收益复杂度失衡」依据，请客观予以关闭，**严禁将同一低概率边缘假设反复升级为 ${
        isDesign ? 'P0 阻塞' : 'P0/P1 阻塞'
      }或标为 \`confirmed_patch\`**。`,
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
  lines.push(buildInvariantsAnchor(run, { focus, reusedSession: Boolean(compactInvariants) }));

  lines.push('');
  lines.push('## 输出格式要求（节省额度：严禁重复写两遍问题明细！）');
  lines.push(
    `1. **正文极简**：回复正文**最多写 1～2 句大白话总评**（如结论与最大关注点），**严禁在正文里把问题列表和依据写一遍、再在末尾 JSON 里重复抄一遍**。`,
  );
  lines.push(
    isDesign
      ? `2. **全部明细只写在末尾 JSON 块里**（每条 \`id\` 在本评审内必须严格唯一，使用 \`${tagPrefix}-1\`、\`${tagPrefix}-2\` 等；**若无 \`P0\` 致命伤、无补丁架构且无需用户拍板，即使附带非阻塞 \`P1\` 提醒${
          allowDesignIdeas ? '、`P2` 备忘或 `design_ideas`' : '或 `P2` 备忘'
        }，请直接将 \`verdict\` 设为 \`"pass"\`**）：`
      : `2. **全部明细只写在末尾 JSON 块里**（每条 \`id\` 在本评审内必须严格唯一，使用 \`${tagPrefix}-1\`、\`${tagPrefix}-2\` 等；**若仅有非阻塞 \`P2\` 建议且无 P0/P1 阻塞项、无补丁风险，请直接将 \`verdict\` 设为 \`"pass"\`**）：`,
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
            trigger_scenario: isDesign
              ? 'P0（阻塞）/ P1（重点提醒）必填（大白话）：正常使用下如何触发该问题；写不出正常触发路径请改标 P2'
              : 'P0/P1 必填（大白话）：正常使用下如何触发该问题；写不出正常触发路径请改标 P2',
            file_refs: ['src/example.py:42'],
            evidence: '源码/契约/反例依据',
            is_patch_smell: false,
            suggestion: '建议方向（供负责方独立裁决）',
          },
        ],
        ...(allowDesignIdeas
          ? {
              design_ideas: [
                '选填（0～4 条大白话，仅设计首轮开放、无下限）：可从「做减法/复用」「体验/玩法升维」「更巧架构替代」挑真有价值的写清【怎么改 + 好在哪 + 代价】，没灵感留空 []；绝不因此把 verdict 判成不通过',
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
  compactInvariants = false,
}) {
  const isDelegate = triageMode === 'delegate_to_execute';
  const isDesignTriage = !isDelegate && (step?.focus || 'code') === 'design';
  const isPurePreCheckFix = Boolean(preReviewCheckMarkdown && reviewOutcomes.length === 0);
  const lines = [];
  lines.push(
    isPurePreCheckFix
      ? `# 工作流总控台 · ${step.name}（送审前机检报错修复）`
      : `# 工作流总控台 · ${step.name}（独立核实与裁决）`,
  );
  lines.push('');
  lines.push(`- **工单**：${run.title} (\`${run.id}\`)`);
  lines.push(`- **当前执行角色**：${participantLabel}`);
  lines.push(
    `- **分工模式**：${
      isDelegate
        ? '🧭 **独立评估定调模式（委托下游实施方改码）**（核对评审问题清单与争议代码行，给下游实施方下达清晰单一入口修改指令，按分工把改码与跑测留给下游实施方以保护本对话上下文）'
        : isDesignTriage
          ? '📐 **设计 P0 硬伤核实与修订模式**（仅针对设计文档与架构方案完成根治修订并顺手吸收合理提醒，无需改动业务源码或跑代码测试）'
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
  if (isPurePreCheckFix) {
    lines.push('## 本轮任务（修复送审前本地机检报错）');
    lines.push('1. 请直接对照下方机检报错定位根因，按唯一共享入口修复后在本地重新跑通该检查命令（跑测试优先用 `-q --tb=short` 等精简参数）。');
    lines.push('2. 本次由本地机检拦截退回，无上游评审 `issue_id`，回执里的 `dispositions` 直接填 `[]` 即可；严禁调用桌面控制/截屏工具。');
  } else {
    lines.push('## 你的决策权限（请严格保持独立判断，切忌照单全收！）');
    lines.push('1. **双关核验（缺一不可）**：每条问题须同时过「事实关（核对源码/契约是否属实）」与「实用与成本收益关（按底部第 1 条真实运行环境评估触发概率与改动复杂度——理论成立不等于必须现在修）」，且必须 100% 覆盖下方全部 `issue_id`（不得遗漏或重复）：');
    lines.push(
      isDesignTriage
        ? '   - **区分 P0 硬伤与非阻塞提醒（P1/P2）**：成立的 `P0` 架构/数据硬伤与补丁模型必须根治并修订设计稿；合理的 `P1` 提醒顺手补进设计文档即可；`P2` 非阻塞建议按需备忘，凡需过度设计或极端防御的直接 `REJECT`，绝不把设计稿写肿。'
        : '   - **区分 P0/P1 与非阻塞提醒（P2）**：正常使用真实可感的缺陷或核心安全底线（P0/P1）必须认真修复；`P2` 非阻塞建议仅在 1～3 行零复杂度代价时顺手改，凡需新增状态追踪、跨模块改动或过度防御的 `P2` 直接 `REJECT`（可记备忘），绝不为此拉出额外返修。',
    );
    if (isDelegate) {
      lines.push(
        '2. **保护本设计对话长期上下文**：按需精准查阅评审 `file_refs` 点到的少量争议代码行即可，把具体改码与跑测试验证交给下游实施方。',
      );
    }
    lines.push(`${isDelegate ? '3' : '2'}. 对每条问题给出四选一${isDelegate ? '裁决' : '处置'}：`);
    lines.push(
      isDelegate
        ? '   - `ACCEPT_FIX`：问题真实成立且值得本轮修复，在 `fix_directives` 写清让下游实施方改哪个唯一入口与跑哪些验证；'
        : isDesignTriage
          ? '   - `ACCEPT_FIX`：问题真实成立，已按**统一入口、非补丁**架构修订设计文档；'
          : '   - `ACCEPT_FIX`：问题真实成立且值得本轮修复，已按**统一入口、非补丁**方式修复并验证；',
    );
    lines.push(
      isDelegate
        ? '   - `ACCEPT_ALT`：问题成立但评审修法偏补丁或过重，在 `fix_directives` 给出更干净轻量的架构修法；'
        : isDesignTriage
          ? '   - `ACCEPT_ALT`：问题成立但评审修法偏补丁或过重，你已在设计稿中采用更干净轻量的架构方案；'
          : '   - `ACCEPT_ALT`：问题成立但评审修法偏补丁或过重，你已采用更干净轻量的架构修法并验证；',
    );
    lines.push(
      `   - \`REJECT\`：${isDelegate ? '严禁下游按此改码' : isDesignTriage ? '不采纳此设计建议' : '不改代码'}——满足以下任一即驳回：① 不成立、误报或与既定设计取舍冲突（附源码/契约反证）；② 虽理论上可构造反例，但按当前运行环境属多重崩溃/断线/毫秒并发叠加、正常无感、非本批历史旁支或收益复杂度失衡的过度防御（写明依据）；`,
    );
    lines.push(
      '   - `ESCALATE_USER`：涉及业务口径、体验或范围取舍时**不要硬猜**，写出清晰选项与推荐理由，总控台将自动暂停请用户拍板。',
    );
    if (!isDelegate && !isDesignTriage) {
      lines.push(
        '3. 若改了代码须写明验证结果：**返修轮次优先跑本次改动及相邻受影响模块的定向单测与项目快检**（仅动到底层共享核心时补跑耗时全量套件），跑测试优先用 `-q --tb=short` / `node --test` 避免 `-vv` 刷爆上下文。',
      );
    }
    lines.push(
      isDesignTriage
        ? '- **安全边界**：本阶段仅修订设计文档与架构方案（无需改业务源码或跑测试），严禁调用桌面控制/截屏工具。'
        : '- **安全边界**：本阶段严禁调用桌面控制/截屏工具（如 `windows-computer-use` 等），仅通过代码读写与终端测试完成核实与裁决。',
    );
  }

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
      '2. **聊天框回复严格保持清爽（大白话优先）**：正文汇报及 JSON 的 `summary`、`decision_questions`、`user_options` **不要粘贴 JSON 代码块，也不要堆代码、函数名或变量名**；用简洁大白话说明采纳/驳回结论、实际效果与待拍板选项（精确文件路径与技术指令只写在 `fix_directives` 和 `entry_point_check` 中）。',
    );
  } else {
    lines.push('## 输出格式要求（只读权限：请务必在回复最末尾附上以下 JSON 块，严禁写文件）');
  }
  if (needExtractInvariants) {
    lines.push(
      '（提示：当前工单尚未填写架构不变量，请顺便在 `invariants` 数组中提炼 3～5 条本任务硬性架构不变量，每条精炼为 1 句短话（建议 ≤ 60 字，勿写段落小作文）——其中**第 1 条须明确当前项目的真实运行环境与非目标边界**，供后续每步自动锁定注入。）',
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
        dispositions: isPurePreCheckFix
          ? []
          : [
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
  iteration = 1,
  tagPrefix = 'R1',
  validationErrors = [],
  attemptNumber = 1,
  maxAttempts = 2,
} = {}) {
  const isDesign = (step?.focus || 'code') === 'design';
  const allowDesignIdeas = isDesign && iteration === 1;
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
  lines.push(
    `## 请直接输出 1 句简短说明 + 下方完整 \`review-hub-json\` 块（必填 \`verdict\`、\`patch_risk\`、\`issues\` 数组、\`summary\`，每条问题 \`id\` 以 \`${tagPrefix}-\` 开头且唯一${
      isDesign ? '；设计评审无 P0/补丁/拍板分歧时可直接设 verdict="pass"' : ''
    }）：`,
  );
  lines.push('```review-hub-json');
  lines.push(
    JSON.stringify(
      {
        verdict: 'pass | issues_found | needs_user_decision',
        patch_risk: 'none | suspect | confirmed_patch',
        patch_notes: '',
        needs_user_decision: false,
        decision_questions: [],
        verification_coverage: ['选填：简述刚才已核查的范围与结论'],
        issues: [
          {
            id: `${tagPrefix}-1`,
            severity: 'P0 | P1 | P2',
            title: '一句话问题标题',
            trigger_scenario: isDesign
              ? 'P0（阻塞）/ P1（重点提醒）必填（大白话）：正常使用下如何触发该问题'
              : 'P0/P1 必填（大白话）：正常使用下如何触发该问题',
            file_refs: ['src/example.mjs:10'],
            evidence: '源码/契约依据',
            is_patch_smell: false,
            suggestion: '建议方向',
          },
        ],
        ...(allowDesignIdeas
          ? { design_ideas: ['选填（0～4 条大白话，无下限）：若有更好设计灵感可保留，无则 []'] }
          : {}),
        summary: '一句话大白话总体结论',
      },
      null,
      2,
    ),
  );
  lines.push('```');
  return lines.join('\n');
}
