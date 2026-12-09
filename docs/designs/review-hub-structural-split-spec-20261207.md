# 双评审总控台（Review Hub）纯结构拆分设计规格

- **日期**：2026-12-07
- **范围**：仅拆分 `plugins/review-hub/` 下 11 个超过 1,100 行的生产源码文件（Wave 1 四大 2,000+ 行文件 + Wave 2 七个 1,100～1,600 行文件），不改任何外部行为、持久化格式、MCP 协议契约、UI 视觉/交互、提示词语义或安全边界。
- **非目标**：
  - 不改动 `plugins/context-meter/`，不触碰任何其他业务项目目录。
  - 不拆分 `scripts/providers/codex-surface.mjs`（1,084 行）和 `scripts/engine/runner-turns.mjs`（1,049 行），两者职责已高度单一，避免过度碎化。
  - 不拆分现有离线测试文件，不借机重构业务逻辑、修改算法或顺手加新功能。

---

## 一、硬性架构约束与反补丁纪律

1. **纯结构拆分、零行为变化**：所有导出函数签名、返回值、错误码、状态机流转、持锁范围、盲审单次原子揭盲提交、日志/回执结构与异常恢复语义必须与拆分前逐项等价；170 项离线测试全部原样通过。
2. **100% 精确门面兼容（不缺不增）**：11 个原文件路径全部保留，并使用**显式具名重导出**（禁止对含内部共享函数的子模块盲用 `export *`），保证拆后每个原入口的公开导出名集合与拆前 **100% 逐项相等**（既不缺项、也不把 `appendDocPathsBlock`、`participatesInWorkStep`、`extractCodexServiceTiers` 等原本私有函数意外暴露为公共导出）。
3. **单一规则唯一拥有者、严禁循环依赖**：
   - 每个共享规则/判定只归属唯一子模块，禁止在多个子模块间复制粘贴 helper；内部跨子模块复用的私有函数可由底层子模块导出供同域子模块导入，但不得在原入口门面重新对外导出。
   - 同一目录/子域内依赖严格单向有向无环（DAG）：底层纯规则/工具 → 中层求值/构建/投影 → 上层状态协调/编排 → 入口门面，严禁 A↔B 循环 import，亦严禁子模块反向 import 顶层入口脚本（如 `mcp-server.mjs`）。
4. **控制单文件体量与模块内聚**：拆分后每个新子模块与原入口文件控制在约 **250～800 行**（硬上限 **≤ 850 行**），按清晰业务职责划界，不拆零碎小文件；对于原本单函数/单类即超过 900 行的核心引擎文件，必须按本规格明确的内部接缝拆分，避免实施阶段临时发明未经评审的拆法。
5. **静态测试、路径深度与构建范围兼容**：
   - `scripts/check-syntax.mjs`、`scripts/deploy-local.mjs`、`scripts/pack-release.mjs` 与 `esbuild` 均递归扫描子目录，天然兼容新子目录。
   - 拆分前需核对 `plugins/review-hub/tests/*.mjs` 中是否存在 `fs.readFile(...)` 直接读取原文件文本做静态断言的用例（已核实：`codex-tier-and-guidance.test.mjs` 静态读取 `scripts/mcp-server.mjs` 校验 `serviceTier: z` 与参数引导文案）；核心 schema、文案常量与 4 个模型工具保留在 `scripts/mcp-server.mjs` 以确保零改动通过。
   - 任何随子目录加深一层的路径解析（如 `mcp-server.mjs` 的 `PLUGIN_ROOT`）必须由原入口作为唯一权威显式注入，严禁在子模块中照搬 `path.resolve(__dirname, '..')` 导致路径错层。
   - 本工单严禁触碰 `plugins/context-meter/`：重建前端必须使用限定单插件的 `npm.cmd --prefix plugins/review-hub run build:ui`（禁止运行会同时重写 `context-meter/ui/app.html` 的根目录 `npm.cmd run build:ui`）；验收后若需本机部署，须使用 `npm.cmd run deploy:local -- --plugin=review-hub`。

---

## 二、Wave 1：四大 2,000+ 行文件拆分清单

### 1. `scripts/engine/receipts-and-routing.mjs`（2,822 行 → 门面 + 6 个子模块，严格三层无环 DAG）

按职责拆至 `scripts/engine/routing/`，**严格三层单向无环 DAG**（同层互不依赖，绝不向上导入）：
- **底层（Layer 1）**：`roles-and-sidebar.mjs`、`receipts-validation.mjs`（仅依赖 `schema-and-policy.mjs` / `paths.mjs` / `prompts.mjs`）
- **中层（Layer 2）**：`step-evaluators.mjs`、`pause-actions.mjs`、`projections-and-handoff.mjs`（仅向下依赖 Layer 1，三者彼此零依赖）
- **上层（Layer 3）**：`run-transitions.mjs`（单向依赖 Layer 1 与 Layer 2）
- **门面层**：`scripts/engine/receipts-and-routing.mjs`（仅按拆前 39 项公开名单显式重导出）

| 层级与模块路径 | 预计行数 | 职责与核心导出 |
| --- | --- | --- |
| L1 `scripts/engine/routing/roles-and-sidebar.mjs` | ~120–145 | 槽位角色分类与可见主责保护：`classifyParticipantRole`, `isProtectedVisiblePrimaryAgySession`, `isProtectedVisiblePrimaryAgySessionInRuns`, `collectProtectedVisiblePrimaryAgySessionIds`, `isSeparatedImplementerSlot`, `shouldPauseOnContextHigh`, `shouldAutoHideManagedSession`, `resolveDesignerEscalationTarget`, `getEffectiveStepParticipantIds`（内部保留私有辅助 `participatesInWorkStep`, `isReviewerParticipant`） |
| L1 `scripts/engine/routing/receipts-validation.mjs` | ~690–720 | 结构化回执与补录守卫：`MAX_DESIGNER_ESCALATION_LOOPS`, `validateStructuredReceipt`, `readStructuredResult`, `computeLatestCommittedBoundary`, `isAttemptSupersededBySettlement`, `verifyAttemptStepKindMatch`, `isReadonlyReceiptRepairAttempt`, `reconcileRepairedReceiptWithOriginal`, `evaluateReceiptRepairEligibility`, `normalizeReviewerOutcome`, `deduplicateRoundIssueIds` |
| L2 `scripts/engine/routing/step-evaluators.mjs` | ~500–530 | 纯阶段求值器：`evaluateParallelReviewStep`, `evaluateTriageStep`, `evaluateExecuteStep`, `evaluateDesignerEscalationStep`（仅依赖 L1） |
| L2 `scripts/engine/routing/pause-actions.mjs` | ~725–750 | 暂停动作契约生成器：仅放 `buildPauseActionSpec`（仅向下依赖 L1 的 `evaluateReceiptRepairEligibility` 与 `getEffectiveStepParticipantIds`，彻底杜绝与协调层形成循环依赖） |
| L2 `scripts/engine/routing/projections-and-handoff.mjs` | ~510–540 | 模型/宿主安全投影、交接与结案摘要：`projectRunSummariesForHost`, `resolveDefaultRunIdForConversation`, `serializeRunForModel`, `formatRunOutline`, `getVerifiedRunHandoffMaterial`, `buildReviewerSessionHandoffDigest`, `findPriorTriageForReviewStep`, `extractUpstreamTechnicalHandoff`, `formatUpstreamTechnicalHandoffMarkdown`, `buildClosingAuditSummaryMarkdown`（仅依赖 L1/基础库） |
| L3 `scripts/engine/routing/run-transitions.mjs` | ~325–355 | 状态流转与暂停动作恢复协调：`applyParallelReviewTransitionInMutation`, `reconcilePausedRunActionSpec`, `migrateLegacyRun`, `applyRunPatch`（单向调用 L1/L2 的 `buildPauseActionSpec`、`evaluateParallelReviewStep`、`findPriorTriageForReviewStep` 等，旧单迁移与流程编辑继续共享同一恢复入口） |
| 门面 `scripts/engine/receipts-and-routing.mjs` | ~80 | 纯门面显式重导出拆前全部 39 个公开符号（不暴露内部私有 helper），与 `engine.mjs` 及所有测试 100% 兼容 |

### 2. `scripts/engine/runner-steps.mjs`（2,438 行 → 门面 + 4 个子模块）

继续沿用现有 `apply*Methods(TargetClass)` Mixin 装配模式（零类继承复杂度、零外部接口变化），拆至 `scripts/engine/steps/`（注：人工 `gate` 阶段暂停处理实际位于主调度 `runner.mjs`/`runner/preflight.mjs`，不在 `work-steps.mjs`；原 `runner-steps.mjs` 中的 `_verifyAttemptEligibleForReceiptRepair` 与 `_tryAutoRepairWritableReceipt` 与 `runner.mjs` 的 `completeReceiptOnly` 属于同一「自动+手动回执补录」业务域，统一收口到下方第 3 项 `scripts/engine/runner/receipt-repair.mjs`）：

| 模块路径 | 预计行数 | 职责与边界约束 |
| --- | --- | --- |
| `scripts/engine/steps/settlement.mjs` | ~610–650 | 结案摘要落盘（`_writeClosingAuditSummaryBestEffort`）、提交后 outbox 登记与排空（`_registerPostCommitOutboxInMutation`, `_drainPostCommitOutbox`）、提交围栏判定（`_canCommitExecutionSettlement`）与统一阶段提交（`_settleStepReceipt`） |
| `scripts/engine/steps/parallel-review-slot.mjs` | ~460–500 | 并行盲审单槽执行与封盲恢复：`_recoverSubmittedReviewSlotReply` 与 `_executeParallelReviewSlot`（严格封装盲审隔离域内的单槽 Zone A 隔离、Zone B 零明文检查点、Codex 方案 A 桌面接管剥离、有界只读原地格式催补与盲审合规等待徽标） |
| `scripts/engine/steps/parallel-review-step.mjs` | ~530–580 | 并行盲审轮次总编排 `_runParallelReviewStep`：冻结文档/复用与未完成轮次恢复、并发调度 `this._executeParallelReviewSlot(...)`、双盲揭盲硬闸、工作区漂移检测、**单次原子揭盲+状态推进+outbox 登记提交**，以及提交后统一 outbox 排空（严禁拆裂单次原子揭盲提交） |
| `scripts/engine/steps/work-steps.mjs` | ~640–690 | `_runTriageStep`、`_runExecuteStep`（含分离实施 A 上报设计统筹）、`_runDesignerEscalationStep`、`_runHandoffStep` |
| `scripts/engine/runner-steps.mjs` | ~40 | `applyRunnerStepMethods(TargetClass)` 统一入口门面，按序挂载上述 4 个 step Mixin，并单向调用 `./runner/receipt-repair.mjs` 导出的两个补录辅助挂载函数（`applyWritableReceiptRepairMethods`），确保对空类单独调用 `applyRunnerStepMethods` 仍完整挂载原全部 13 个方法且零循环依赖（`runner/receipt-repair.mjs` → `runner-steps.mjs` → `runner.mjs`） |

### 3. `scripts/engine/runner.mjs`（2,118 行 → 核心类 + 3 个辅助 Mixin）

拆至 `scripts/engine/runner/`，保留 `scripts/engine/runner.mjs` 导出 `ReviewHubRunner`（显式切出派发前门禁与完整回执补录域，使 `executeWorkflow` 清晰聚焦主循环并继续完整掌管原有 `run-*.lock` 持锁范围、异常脱敏与进度排空）：

| 模块路径 | 预计行数 | 职责与边界约束 |
| --- | --- | --- |
| `scripts/engine/runner/control-and-outbox.mjs` | ~730–780 | 急停通知与 drain 等待、进度变更追踪、会话观测记录、`passGateAtomic`/`passGate`、`acceptFrozenReviewAtomic`/`acceptFrozenReview`、`_selectBlockedAttemptForPause`、`retryPendingPublicCopies`、`persistPreDispatchGatePause` |
| `scripts/engine/runner/receipt-repair.mjs` | ~530–590 | 自动与手动回执补录唯一域：`_verifyAttemptEligibleForReceiptRepair`（共享停机与资格核验）、`_tryAutoRepairWritableReceipt`（自动只读补录）、`completeReceiptOnly`（手动补录恢复入口）；提供两个细粒度挂载入口（`applyWritableReceiptRepairMethods` 由 `runner-steps.mjs` 调用以保持原 13 个步骤方法完整兼容，`applyRunnerReceiptRepairMethods` 挂载 `completeReceiptOnly` 给 `ReviewHubRunner`） |
| `scripts/engine/runner/preflight.mjs` | ~370–420 | 派发前门禁与换槽检查：`requiresNewManagedCodexThread`（内部唯一判定）、`_applyExactSlotOptionARotation`（方案 A 精确单槽换班）、`_runStepPreDispatchChecks`（人工 `gate` 阶段暂停、`_assertCanDispatchStep` 账本完整性闸门、Codex 借用线程防护、AgY 只读强制闸门、可写阶段绝对工作区校验、上下文容量守卫与一次性 `rotateReviewersNextTurn`/压缩前落盘） |
| `scripts/engine/runner.mjs` | ~730–780 | `ReviewHubRunner` 核心构造、主调度循环 `executeWorkflow`（完整持有 `run-*.lock` 的 `try/catch/finally` 生命周期、步骤分派、后置推进、脱敏异常处理与进度排空）及全部 Mixin 挂载 |

### 4. `ui-src/ui-logic.mjs`（2,058 行 → 门面 + 4 个纯逻辑模块）

保持零 DOM 依赖（Node 离线单测可直接导入），拆至 `ui-src/logic/`（严格单向依赖：`display-meta-and-phases` → `card-projections` / `draft-and-workspace` → `state-sync` → 门面；其中 `state-sync` 直接复用 `draft-and-workspace` 的唯一实现，零循环依赖）：

| 模块路径 | 预计行数 | 职责 |
| --- | --- | --- |
| `ui-src/logic/display-meta-and-phases.mjs` | ~400–450 | 静态中文状态/标签字典（`STATUS_META`～`LIVE_PHASE_META`）与 `get*Meta`、Codex 速度档位与模型展示格式化、`buildCompactProgressPhases` 紧凑进度条投影、`fmtDurationSec`、`detectSidePaneSurface`、`resolveRunListLayout` |
| `ui-src/logic/card-projections.mjs` | ~430–470 | `isLegacyStopUnverifiedRun`、`getActiveStepParticipantIds`、`getParticipantLatestConclusion`、`getLatestGatePreview`、`getParticipantCardStatus`、`getParticipantActivityView`（仅向下依赖 `display-meta-and-phases.mjs`） |
| `ui-src/logic/draft-and-workspace.mjs` | ~680–730 | 工作区规范化与项目会话匹配、`resetDraftForWorkspaceChange`、`reconcileDraftWorkspaceBeforeSubmit`、评审阵容切换、`addReviewerToDraft` 与 `makeNewStepClient`（私有辅助 `reconcileAutoBoundParticipantsInPlace` 等不对外重导出） |
| `ui-src/logic/state-sync.mjs` | ~540–580 | `buildInitialUiState`、`bumpUserActionSeq`、草稿输入与待确认命令绑定、`compareLiveCursors`、`acceptHubState` 单调接受与防回退状态机 |
| `ui-src/ui-logic.mjs` | ~90 | 纯门面显式重导出拆前全部 46 个公开符号（不泄露私有 helper） |

---

## 三、Wave 2：七个 1,100～1,600 行文件拆分清单

### 5. `scripts/cleanup.mjs`（1,601 行 → 门面 + 4 个子模块）

拆至 `scripts/cleanup/`（严格单向依赖：`session-cleanup` → `journal-and-preview` → `executor` / `retry-executor` → 门面；其中 `journal-and-preview` 直接复用 `session-cleanup` 的唯一实现，零循环依赖）：

| 模块路径 | 预计行数 | 职责 |
| --- | --- | --- |
| `scripts/cleanup/session-cleanup.mjs` | ~430–480 | Codex 方案 A 分类与安全清理、`cleanupAgyConversationsSafely`、`collectRunAutoCreatedSessions`、测试缓存与目录统计工具 |
| `scripts/cleanup/journal-and-preview.mjs` | ~320–380 | 待重试清理任务读写/公开投影/断点落盘、`scanCleanupCandidates` |
| `scripts/cleanup/executor.mjs` | ~570–610 | `executeCleanup` 主清理执行流（含逐项 journal checkpoint 落盘） |
| `scripts/cleanup/retry-executor.mjs` | ~300–340 | `probeUnconfirmedCleanupCommand` 与 `retryCleanupTask` 独立重试执行流（与 `executor.mjs` 零互引） |
| `scripts/cleanup.mjs` | ~45 | 纯门面显式重导出拆前全部 10 个公开符号（不暴露内部私有 helper） |

### 6. `scripts/engine/store.mjs`（1,483 行 → 门面/核心类 + 2 个子模块）

拆至 `scripts/engine/store/`（严格单向依赖：`artifacts-and-eligibility` / `recovery` → `store.mjs`；子模块函数均以参数注入 `store` 实例，严禁反向 import `store.mjs`）：

| 模块路径 | 预计行数 | 职责 |
| --- | --- | --- |
| `scripts/engine/store/artifacts-and-eligibility.mjs` | ~410–450 | `recordSpawnedSessionOnRun`、受管产物目录枚举/统计/清理、`evaluateRunDeletionEligibility`，以及 `executeDeleteRunSafely(store, runId, opts)`（与删单资格/产物清理高内聚，通过参数注入 `store` 零循环依赖） |
| `scripts/engine/store/recovery.mjs` | ~330–370 | `markRunAsInterrupted`、`recoverInterruptedRunsInStore` 冷启动中断恢复 |
| `scripts/engine/store.mjs` | ~760–800 | `ReviewHubStore` 核心类（原子锁、账本读写、版本化提交、`createRun`、上下文缓存；`deleteRunSafely` 薄委托至 `executeDeleteRunSafely(this, runId, opts)`）并显式重导出拆前全部 8 个公开符号 |

### 7. `scripts/mcp-server.mjs`（1,401 行 → 主入口 + 2 个子模块）

拆至 `scripts/mcp/`，**且将唯一权威的 `PLUGIN_ROOT`、`rp`、`store`、`participantSchema`、`stepSchema`、参数引导文案与 4 个模型可调用工具保留在 `mcp-server.mjs`**（既确保 `codex-tier-and-guidance.test.mjs` 静态测试零改动通过，又通过单向依赖注入彻底杜绝路径错层与反向循环 import）：

| 模块路径 | 预计行数 | 职责与注入约束 |
| --- | --- | --- |
| `scripts/mcp/hub-state.mjs` | ~520–570 | 导出 `createHubStateHelpers({ pluginRoot, rp, store })`：包含 `readUiHtml`（严格保留 `process.env.REVIEW_HUB_HTML || path.join(pluginRoot, 'ui', 'app.html')` 选路优先级，仅用注入的 `pluginRoot` 计算默认路径，禁止子模块私算 `..`）、`getHostConvId`、`getSystemStatus`、`loadPickerOptions`、命令队列入队/等待、`readLiveActivityForRun`、`buildHubState`、`rememberCustomModelsAndEfforts`、`formatReviewerThinkingUpgradeNotes` |
| `scripts/mcp/app-tools.mjs` | ~480–530 | 导出 `registerAppOnlyTools(server, ctx)`：注册全部 `app_*` 界面专用工具与 `dispatchAgyConversationCleanup`；全部依赖（`rp`、`store`、`participantSchema`、`stepSchema` 及 `hubState` 方法）严格通过 `ctx` 单向注入，**严禁反向 import `../mcp-server.mjs`** |
| `scripts/mcp-server.mjs` | ~400–460 | 单一权威 `PLUGIN_ROOT`、`rp`、`store`、`participantSchema`、`stepSchema`、参数引导文案常量、4 个模型可调用工具（`open_review_hub`、`review_hub_inspect`、`review_hub_propose_workflow`、`review_hub_update_workflow`）与 `main()` 启动 |

### 8. `scripts/paths.mjs`（1,363 行 → 门面 + 3 个子模块）

拆至 `scripts/paths/`（严格单向依赖：`core-io` → `codex-discovery` / `agy-discovery` → `paths.mjs`）：

| 模块路径 | 预计行数 | 职责 |
| --- | --- | --- |
| `scripts/paths/core-io.mjs` | ~420–460 | 常量、`createRuntimePaths`、路径安全校验、原子读写、`readHubSettings`/`updateHubSettings`、`resolveDefaultWorkspace`/`resolveDefaultProjectId`、`getRunArtifactsDir` |
| `scripts/paths/codex-discovery.mjs` | ~430–470 | `resolveCodexExe`、`buildCodexSpawnSpec`、`readCodexRolloutMeta`、`listCodexSessions`、`findCodexSessionFiles`、`normalizeCodexServiceTier`、`formatCodexServiceTierLabel`、`formatCodexModelDisplay`、`pickHighestCodexEffort`、`listCodexModels`（私有辅助 `extractCodexServiceTiers` 不对外暴露） |
| `scripts/paths/agy-discovery.mjs` | ~480–530 | `resolveAgentApiBin`、`AGY_MODELS`、`listAgyModels`、`fetchAgyConversationsFromLS`、`listAgyMainConversations`、`resolveProjectMatchedConversation`、`resolveConversationWorkspace`、`callAgyConversationService`、`updateAgyConversationArchived`、`deleteAgyConversation` |
| `scripts/paths.mjs` | ~95 | 纯门面显式重导出拆前全部 54 个公开符号（不暴露私有 helper） |

### 9. `ui-src/bind-events.mjs`（1,244 行 → 主入口 + 2 个子模块）

拆至 `ui-src/events/`：

| 模块路径 | 预计行数 | 职责 |
| --- | --- | --- |
| `ui-src/events/modal-events.mjs` | ~580–630 | 清理弹窗、新建任务弹窗、「⚙ 更多」弹窗事件绑定 + 通用选择器 `bindParticipantModelSelectors` 与私有 Toast 格式化 |
| `ui-src/events/main-events.mjs` | ~570–620 | 顶栏按钮、任务切换、主卡片决策/闸门/急停/归档按钮、流程内联编辑器、角色内联编辑器事件绑定 |
| `ui-src/bind-events.mjs` | ~50 | 组合入口，显式重导出拆前全部 2 个公开符号（`bindParticipantModelSelectors`, `bindEvents`） |

### 10. `scripts/context-tail.mjs`（1,221 行 → 门面 + 3 个子模块）

拆至 `scripts/context/`（严格单向依赖：`capacity-tail` 独立；`agy-transcript-parser` → `agy-transcript-reader` → 门面）：

| 模块路径 | 预计行数 | 职责 |
| --- | --- | --- |
| `scripts/context/capacity-tail.mjs` | ~400–440 | 模型容量上限、`computeCodexContextPct`、缓存管理、`getAgyContextCapacity`、`findCodexSessionFile`、`getCodexContextCapacity`、`getEndpointContext` |
| `scripts/context/agy-transcript-parser.mjs` | ~490–530 | 纯日志解析（无文件 I/O）：`extractSystemMessageStatusHeader`、`formatSafeAgyToolActivity`、`analyzeAgyTranscriptTurn`、`matchAgyAttemptReply` 及相关私有正则/清洗 helper |
| `scripts/context/agy-transcript-reader.mjs` | ~330–370 | 文件定位、身份校验与流式读取轮询：`getAgyTranscriptIdentity`、`inspectAgyTurnState`、`findAgyConversationByAttemptNonce`、`readAgyReplyAtStep`（仅向下依赖 `agy-transcript-parser.mjs`） |
| `scripts/context-tail.mjs` | ~50 | 纯门面显式重导出拆前全部 15 个公开符号（不暴露私有 helper） |

### 11. `scripts/prompts.mjs`（1,153 行 → 门面 + 3 个子模块）

拆至 `scripts/prompts/`（严格单向依赖：`shared-anchors` → `review-and-triage` / `work-and-repair` → 门面）：

| 模块路径 | 预计行数 | 职责 |
| --- | --- | --- |
| `scripts/prompts/shared-anchors.mjs` | ~230–270 | `parseReviewHubJson`、`buildInvariantsAnchor`、`buildUserDecisionsBlock`、`buildAgyLauncherPrompt`、`buildAgyAutoRetryPrompt`，以及仅供同域子模块内部导入的 `appendDocPathsBlock` |
| `scripts/prompts/review-and-triage.mjs` | ~420–460 | `buildParallelReviewPrompt`、`buildTriageStepPrompt`、`buildReviewFormatNudgePrompt` |
| `scripts/prompts/work-and-repair.mjs` | ~460–510 | `buildExecuteStepPrompt`、`buildDesignerEscalationPrompt`、`buildReceiptRepairPrompt`、`buildHandoffStepPrompt`、`buildPreCompactSyncPrompt` |
| `scripts/prompts.mjs` | ~40 | 纯门面显式重导出拆前全部 13 个公开符号（**严禁重导出私有 `appendDocPathsBlock`**） |

---

## 四、实施顺序与验证标准

1. **拆前记录导出基线**：开工前先记录全部 11 个原入口的拆前公开导出名单——其中 9 个无顶层副作用的纯库入口（`receipts-and-routing.mjs`、`runner-steps.mjs`、`runner.mjs`、`ui-logic.mjs`、`cleanup.mjs`、`store.mjs`、`paths.mjs`、`context-tail.mjs`、`prompts.mjs`）用 `Object.keys(await import(...)).sort()` 记录；浏览器入口 `ui-src/bind-events.mjs` 静态核对精确 2 项导出（`bindParticipantModelSelectors`、`bindEvents`）；CLI 入口 `scripts/mcp-server.mjs` 有顶层 `main()` 副作用，仅静态核对 0 对外导出（严禁直接 `import()`）。
2. **分批落地、逐模块语法核验**：先完成 Wave 1（4 个 2,000+ 行文件），每拆完 1 个文件立刻跑 `npm.cmd run check` 与对应测试；Wave 1 全部通过后再继续 Wave 2（7 个文件）。
3. **体量、无环与精确导出门面校验**：
   - 核实 11 个原入口文件及所有新建子模块行数均 **≤ 850 行**（目标 ≤ 800 行）。
   - 用静态依赖检查脚本确认全部新目录与入口之间 **0 循环 import**、**0 孤立未引用文件**。
   - 对比 11 个原入口拆前拆后的公开导出名称集合，确保 **0 缺项、0 多项**；并对空类单独调用 `applyRunnerStepMethods`，确认原 13 个步骤方法（含 `_canCommitExecutionSettlement` 及两个补录辅助）均已完整挂载。
4. **全量回归、隔离 MCP 面板读取与单插件构建验收**：
   - `npm.cmd --prefix plugins/review-hub run build:ui` 成功重建 `plugins/review-hub/ui/app.html`（无 esbuild 报错或未解析符号，且**绝不改写 `plugins/context-meter/ui/app.html`**）。
   - 在隔离环境中分别验证两次 MCP `resources/read` 读取 `ui://review-hub/app.html`：① **不设置 `REVIEW_HUB_HTML` 覆盖**时经注入的 `PLUGIN_ROOT` 正确返回非空界面 HTML；② **设置临时 `REVIEW_HUB_HTML` 覆盖**时自定义路径优先级仍生效。
   - `npm.cmd run check` 全部 `.mjs`/`.js` 零语法错误。
   - `npm.cmd test` 全部 170 项离线隔离测试 100% 通过且零污染真实状态目录。
   - 确认隐私/路径门禁规则对新目录结构完全无违例；不自动执行 Git 提交/推送；验收后若需本机同步，使用 `npm.cmd run deploy:local -- --plugin=review-hub`。
