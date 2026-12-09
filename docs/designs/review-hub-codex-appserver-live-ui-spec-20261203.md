# Review Hub 升级设计方案（第 11 版 · 开工定稿）：Codex 客户端可见化（方案 2）+ 实时动态流（方案 3）+ 非程序员极简 UI

- **状态**：**设计定稿（待用户确认后直接进入开工第 1 步实机冒烟，不再增开第 9 轮纯文字设计评审）**。全部产品与体验口径均已由用户正式锁定：
  1. **选项 A**：用户在 Codex 客户端接手续聊（新回合、`turn/steer` 或分支）的原总控台对话永久保护不进清理；
  2. **诚实权限（只有评审只读，D 和 A 全部如实可写）**；
  3. **R2-27 拍板 1.A + 2.A**：绑定用户既有 Codex 桌面对话一律取消强制借用、只走新建独立受管对话保证原对话零串话零改权；总控台自建可见对话第 2 轮复用前必查接管与空闲，接管则永久保护并自动换新，未碰且空闲则复用保多轮记忆；
  4. **实用体验四项定稿**：① 评审与独立实施**默认不自动换新**（客户端自行压缩，不削弱审查深度）+ 顶部提供一键单次开关 **「下次评审：沿用原对话 / 换新对话（仅一次）」**（用完自动弹回）；② 模型与思考强度**自动发现新模型 + 支持手输自定义**；③ 评审输出**不重复写两遍明细**（正文仅 1～2 句总评 + 末尾结构化明细一遍）+ 运行卡与「对话与容量」卡片同步显示 **「✅ 本轮已交卷（等待另一位评审）」**；④ **设计评审 vs 代码评审提示词分工边界**（设计评审仅对方向/取舍/状态归属/安全丢数据设阻塞，具体写法边角归非阻塞 `P2` 提醒；代码评审保持最严逐行实证审计）。
- **第 8 轮双盲复审收口**：评审 1（6 项）与评审 2（19 项）均无产品分歧（`needs_user_decision: false`），连同本轮实机抓到的 `read_file` 误认后台任务真 bug，已全部按单一入口合入本版开工定稿，留待代码实现与自动化测试一次性验证。
- **日期**：2026-12-03
- **涉及代码与文档范围**：
  - 本机部署目录：`~/.gemini/config/plugins/review-hub/`（`plugin.json`、`README.md`、`package.json`、`package-lock.json`、`scripts/paths.mjs`、`scripts/providers.mjs`、`scripts/context-tail.mjs`、`scripts/prompts.mjs`、`scripts/presets.mjs`、`scripts/engine.mjs`、`scripts/orchestrator.mjs`、`scripts/cleanup.mjs`、`scripts/mcp-server.mjs`、`ui-src/main.js`、`ui-src/styles.css`、`tests/state-machine.test.mjs`）
  - 对外发行包：`dist/agy-review-hub-installer-v2/`（`INSTALL-FOR-AGY.md`、`plugins/review-hub/` 与 `plugins/context-meter/` 中性锁文件，严格按第 6.1 节差异保护清单逐文件同步、独立构建 `ui/app.html`、按 POSIX 正斜杠路径重新打包 ZIP 并执行中央目录 + 干净目录安装 + 解压回读 0 隐私命中审计）
- **明确不改动**：主项目仓库源码、数据表与业务文档；严禁直接修改 Codex 内部 SQLite 数据库（`~/.codex/state_5.sqlite`）。

---

## 一、实测事实与全仓共享底座统一收口

### 1.1 Codex 实测事实与开工第 1 步验证边界（R1-1、R2-8、R2-44）
对本机 `~/.codex/state_5.sqlite`（只读核验）与 `codex.exe`（`0.171.0-alpha.13.2`）实测结论：
- 本机既有桌面端对话与 `codex exec` 对话差异在于 `threads.source`（`vscode` vs `exec`），官方 `thread/list` 默认按交互式来源筛选；以 Review Hub 真实身份调 `codex app-server` 是否在 Codex 桌面侧边栏目标项目可见并可续聊，将在**开工第 1 步零模型费用实机冒烟核实**（未见则如实报告，绝不伪造标识或改库）。
- 实测 `codex features list` 与隔离 `config/read` 确认：`hooks`、`plugins`、`remote_plugin`、`apps`、`computer_use`、`browser_use*`、`in_app_*` 均为稳定开启项，且 `config.notify` 外部命令独立于 `hooks.json`；实测 `--disable <未知特性>` 在旧版 CLI 会以退出码 1 崩溃，而 `-c features.<名称>=false` 兼容返回 0——因此只读参数**一律仅用 `-c` 覆写（禁用 `--disable`）**并增补 `-c notify=[]` 与 `-c features.remote_plugin=false`。

### 1.2 全仓共享规则唯一入口根治（零补丁、零绕过分支）

1. **受管归属校验、统一删单资格与单提交锁防复活（R2-1、R2-50、R2-62、P0）**：
   - 共享 `isManagedRunArtifactDir(dirName, fullPath)`（`^rh-\d{8}-[a-f0-9]{6,}$`）；`store.listRunsWithDiagnostics()` 读失败一律跳过保护并告警；`executeCleanup` 仅处理预览确认过的三类显式目标（`runIds`/`orphanPaths`/`selectedCachePaths`，空数组恒删 0 项）。
   - **单删与批删合并唯一入口 + 与 `mutateRun` 共用同一提交锁（根治 R2-50 竞态复活）**：
     - 在 `scripts/engine.mjs` 建立唯一 `evaluateRunDeletionEligibility(run, runLock, attemptLedgers)` 与 `store.deleteRunSafely(runId, { expectedVersion, removeArtifacts, reason })`，`app_delete_run` 与 `cleanup.mjs` 全部共用；
     - **严格双锁顺序**：先抢占 `run-<runId>.lock`（转 `deleting`/`cleaning`）再抢占 **`mutate-<runId>.lock`**，在 `mutate-<runId>.lock` 内完成最终存在性/版本校验与删盘；`store.mutateRun` 同样在 `mutate-<runId>.lock` 内重读检查权威 `runs/<runId>.json` 仍存在并验 `expectedVersion`——即便写者在删前已读到 v7，待删后尝试提交 v8 时也会在提交锁内看到 `RUN_DELETED` 立即中止，绝不复活缺附件工单；
     - **升级前旧运行单保护（R2-62）**：区分可证明从未派发的 `draft`/`idle` 与升级前处于 `running`/`paused_interrupted` 但缺少新版 `activeExecutionId`/槽位账本的旧单——后者统一标为 `legacyStopUnverified: true`（视同 `executionStopState = 'unverified'`），先进入待核查状态，禁止静默单删、批删或盲目重跑。

2. **全仓单写提交、原生原子锁发布、防误销后台任务证据与统一再执行/只读补回执（R1-2、R1-5、R2-2、R2-3、R2-5、R2-10、R2-27、R2-35、R2-47、R2-51、R2-59、P0/P1）**：
   - **唯一带版本提交 `store.mutateRun(runId, mutatorFn, { expectedVersion, lockToken })`（R2-2、R2-49）**：
     - 全仓写入经此提交，彻底删除 `executeWorkflow` 旧副本 `saveRun` 与 `mcp-server.mjs:817-820` 竞态写盘；`serializeRunForModel` 返回不含隐私的整数 `version`；
     - **历史只读提权硬防线（R2-49）**：`store.mutateRun` 在提交点比较旧/新有效权限——凡工单含历史受保护只读角色/步骤（v1 迁移或旧 v2 只读 D/A），普通 `app_update_run` / `review_hub_update_workflow` 一律拒收将其提权为 `workspace-write`，**仅接受专属用户升级动作（`explicitLegacyPermissionUpgrade: true`）** 才允许提权！
   - **原子锁发布（无空锁窗口、拒绝不安全文件系统，R2-51）**：
     - 所有锁（`run-*.lock`、`session-*.lock`、`mutate-*.lock`、`<lockPath>.takeover`）持久化完整持有人身份 `{ lockToken, owner, pid, processStartTimeMs, exePath, acquiredAtMs, state, runId, executionId, attemptId }`；
     - 统一原语 `acquireAtomicLock` 先完整写入唯一 `.tmp` 并 `fsync` 关闭，再经 **`fs.link(tmpPath, lockPath)`** 原子无覆盖发布并删 `.tmp`（NTFS / APFS / ext4 保证现身即完整、无 0 字节窗口）；**取消不安全的超时 `mkdir` 回退**——若状态目录位于不支持原子硬链接的特殊磁盘（如 FAT32），启动即刻 Fail-Fast 明示请将状态目录置于本地标准磁盘；
     - 仅在 OS 实时证实持锁进程确已死亡后经同一 `acquireAtomicLock` 抢占 `.takeover` 接手。
   - **完整防误判的 AgY 后台任务证据与三通道统一放锁（根治 R2-35 + 实机踩坑 `read_file` 假任务，P0）**：
     - `inspectAgyTurnState(convId, afterStepIndex, { sinceByteOffset, expectedTranscriptIdentity, knownPendingTaskIds, runtimePaths })`（`scripts/context-tail.mjs`）：
       1) **工具调用 1-to-1 配对防读文件误判（实机抓获 P0 Bug）**：追踪每条 `PLANNER_RESPONSE.tool_calls` 与后续 `GENERIC` 输出的对应关系，**仅检查可产生后台任务的工具（`run_command`、`invoke_subagent`、`schedule`、`run_workflow`）输出**，彻底忽略 `read_file`/`grep_search` 等文件正文；并用行锚定正则匹配真实后台任务启动格式，杜绝测试夹具字符串被误认为后台任务导致卡死；
       2) **严格终态销账（修复 R2-35 “50% 进度误销账”）**：收到 `SYSTEM_MESSAGE` 时，**仅当消息同时精确命中目标 `taskId` 且包含正面终态词（`finished|exited|completed|failed|stopped|killed|terminated|cancelled`）且非 `still running`/进度通知时，才从待完成集合移除该任务**；
       3) **日志连续性与坏行硬保护**：发前记录日志身份（`inode/birthtime/首行哈希` + `beforeByteOffset`）并在运行中持久化 `knownPendingTaskIds`；核验时从 `beforeByteOffset`（或同身份文件 byte 0）分块流式扫描——凡**文件缺失、日志轮换致身份变化、读取失败、截断或存在无法解析的损坏 JSONL 行**，一律返回 `backgroundTasksEvidence: 'incomplete_*' | 'read_error'`，绝不静默跳过坏行或返回 `'confirmed_empty'`！
     - **唯一放锁入口 `canReleaseSessionLock`（补齐 Codex 三路径，R2-59）**：
       - **AgY**：必须同时满足 `queryAgyRunState` 返回明确终态枚举（非 `null`）**且** `backgroundTasksEvidence === 'confirmed_empty'`；
       - **Codex**：显式分三路径：① `deliveryState === 'not_sent'` 直接放锁；② 私有 `exec` 降级通道须子进程树证实退出且见自身 `turn.completed`/退出码 0 专属结果；③ 已派发 `app-server` 须子进程/后代证实停止（或满足平台收容证明）且服务端核验原回合明确终态（老 CLI 缺证据时派前明示限制）；
       - 任何证据不足保持 `executionStopState = 'unverified'` 与会话锁 `state: 'unverified_remote_active'`。
   - **不可变命令终态回执 + 防重入轮询 + `draining` 单槽接棒（R1-2、R2-29）**：
     - `commands/<id>.json` → `commands/claimed/<id>.json` → 不可变 `command-results/<id>.json` → 删 claimed（消费者不删，24h/500 条 GC）；`pollCommands` 防重入；`draining` 挂单槽 `pendingResume`。
   - **独立槽位账本、职责分离的 `settlementState`/`executionStopState`、统一 `canReexecuteAttempt` 与严格只读补回执（R1-2、R2-5、R2-10、R2-27）**：
     - 账本 `<stateDir>/attempts/<runId>/<executionId>/<stepId>-<stepRunCount>/<pid>.json` 持久化 `deliveryState`（`'not_sent' | 'dispatching_unconfirmed' | 'sent_unconfirmed' | 'running' | 'terminal'`）、`effectiveWritePolicy`、`executionStopState`（**仅由唯一停机核查入口写入！**）、`settlementState`（`'unsettled' | 'turn_completed_pending_publish' | 'committed_to_history' | 'effect_unknown' | 'receipt_unrecoverable'`）、`workCompletedEvidence`、`ownedPromptNonces`、`childProcessFingerprint` 与 `reviewInputManifestId`；
     - **职责严隔离（修正 R2-10）**：冷开恢复遇到答卷取不回或哈希不符时，**只写 `settlementState = 'receipt_unrecoverable'`，严禁顺手改写 `executionStopState = 'confirmed_stopped'`**；仅当停机核查独立证实 `executionStopState === 'confirmed_stopped'` 且 `settlementState === 'receipt_unrecoverable'` 时，界面才开放只读单槽重跑；
     - **统一再执行门禁 `canReexecuteAttempt(attempt, mode)`（含 `terminal` 与碰撞场景，R2-5、R2-27；2026-12-03 用户拍板放开同对话安全续跑）**：在线唤醒、非法回执、碰撞换新、人工继续/「从此跑」与冷开全部共用——可写步越过 `not_sent`（含 `terminal`）未结算时，**跨会话重派与整步重跑**仍一律禁止自动重试与普通重跑（桌面碰撞后的换新只决定“下一次用哪条对话”，**是否允许再次执行仍由原尝试账本的 `canReexecuteAttempt` 裁定**）；但当同一 AgY 对话因瞬时错误（如 404/503）中断且**正面证实彻底空闲（`RUN_STATE_IDLE`）且无在途后台任务（`backgroundTasksEvidence === 'confirmed_empty'`）**时，允许经 `sameConversationContinue: true` 在原对话内自动发送安全续跑短句（先核对工作区已有改动与上文进度、严禁重复已完成修改，最多 3 次，退避 15s→30s→60s）；未证实停机或仍有后台任务时一律保持拦截；
     - **专属只读补回执 `complete_receipt_only({ runId, expectedVersion, sourceAttemptId })` 与共享结算推进（R1-2、R2-5）**：
       1) **严格资格校验**：核验 `sourceAttemptId` 归属当前 `(runId, stepId, participantId)`、尚未 `committed_to_history`、满足 `executionStopState === 'confirmed_stopped'` **且具备原回合正常完成工作的正面证据**（被急停取消、中途报错或 `effect_unknown` 一律拒绝补录，保持待核查）；
       2) **两层只读路径 + 绝不覆写原对话**：第 1 层先从已有产物/回复文本零模型提取校验；第 2 层启动绑定 `sourceAttemptId` 的强制只读子尝试（`attemptKind: 'receipt_repair'`, `ephemeralSession: true`, `effectiveWritePolicy: 'read-only'`, `canWriteResultFile: false`）——`_runTrackedTurn` 对全部 `ephemeralSession: true`（含 `useEphemeralReadonlySession`）**只记入 `spawnedSessions`（标 `ephemeral: true`）供清理，严禁覆写 `run.participants[pid].sessionId`**；
       3) **共享结算流转入口 `settleStepReceipt(run, step, stepIdx, sourceAttempt, parsedReceipt, { fromReceiptRepair })`**：正常结束与 `complete_receipt_only` 共用，完成 `evaluateTriageStep`/`evaluateExecuteStep`、不变量提炼、`run.history` 幂等提交与步骤/流转推进，且绝不二次递增 `step.runCount`/`autoLoopCount`。
   - **AgY 归属绑定：启动短句内嵌标记 + 兼容只读自动唤醒重试（R1-5、R2-47）**：
     - `[RH-ATTEMPT:${attemptId}]` 直接嵌入实际发给 `agentapi new-conversation` / `send-message` 的**启动短句**（不仅写在 `prompt.md`），若 `new-conversation` 已建对话但返回 `convId` 前崩溃，冷开扫描新建对话首条 `USER_INPUT` 凭唯一 `[RH-ATTEMPT:${attemptId}]` 精确认领（多命中或无命中则暂停保待核查）；
     - AgY 自动唤醒重试（只读与经停机证实的可写同对话续跑）统一生成递增受管子标记 `[RH-ATTEMPT:${attemptId}:r${retry}]` 写入账本 `ownedPromptNonces` 并推进有效派发起点，`matchAgyAttemptReply` 同时识别新建对话的 `USER_INPUT` 与既有对话 `send-message` 写入的 `SYSTEM_MESSAGE`，忽略 `/compact` 指令，仅将非受管外部 `USER_INPUT` 判定为 `agy_external_interjection`。

3. **诚实权限、显式 `triageMode` 全边界贯通、真实 v1 迁移、并行槽位唯一与全表面 Codex 只读证明（R1-1、R1-6、R2-44、R2-45、R2-49、R2-58）**：
   - 5 套内置预设仅 `reviewer1`/`reviewer2` 与 `parallel_review` 为 `read-only`；D/A 槽位及全部内置步骤为 `workspace-write`；`triageMode` 与 `delegateTargetStepId` 贯通共享 `stepSchema`（全部 4 个建单/改单 MCP 工具）、`normalizeStep`、`validateWorkflowRun`、`presets.mjs`、提示词、智能跳过、UI 编辑器与快捷插步 `quickInsertDTriageBtn`；
   - `validateWorkflowRun` 与派前校验确保 `parallel_review` 槽位 ID 严格唯一（无论 `sessionId` 是否绑定）、已绑定会话唯一且不与生产/裁决槽位重合；
   - 真实 v1 工单迁移使用冻结的 `LEGACY_V1_STEP_POLICIES` 保留历史只读 D，旧 v1/v2 单仅经专属显式升级按钮提权；
   - **Codex 双通道全表面只读证明（R1-1、R2-44）**：CLI 协议能力按 `(exePath, mtimeMs, cliVersion)` 缓存；每次只读启动按 `(workspacePath, codexHomeDir, channel)` 动态核验，统一**仅使用 `-c` 参数（禁止 `--disable`）**：`-c sandbox_mode="read-only"`、`-c notify=[]`、`-c features.hooks=false`、`-c features.plugins=false`、`-c features.remote_plugin=false`、`-c features.apps=false`、`-c features.computer_use=false`、`-c features.browser_use=false`、`-c features.browser_use_external=false`、`-c features.browser_use_full_cdp_access=false`、`-c features.in_app_browser=false`、`-c features.in_app_local_automation=false` + 扫描系统/用户/工作区配置禁用全部非白名单外部 `mcp_servers.*`（默认白名单 `[]`），禁用 `--dangerously-bypass-hook-trust`，并在创建/恢复线程或启动 `exec` 前经 `config/read`（或 `exec` 有效配置与 `hooks.json` 核查）正面证实全部禁用，否则 Fail-Closed 暂停（`codex_readonly_surface_unverified`）。

4. **全轮唯一 `issue.id`、结构化回执、全调度器回环上限与精简/分工提示词（含用户新增定稿）**：
   - 单评审内重复 `issue.id` 拒收、跨评审碰撞加 `${tagPrefix}:` 前缀；`validateStructuredReceipt` 按步骤类型校验；全调度器回边统一检 `maxLoops`；
   - **评审输出不重复写两遍（用户已确认）**：`buildParallelReviewPrompt` 明确要求评审回复正文最多 1～2 句大白话总评，全部问题明细、依据与建议只在末尾结构化结果块中写一遍；
   - **设计评审 vs 代码评审提示词边界（用户已确认）**：`focus === 'design'` 明确仅对方向性冲突、未定产品/体验取舍、共享状态与单一入口架构缺陷、丢数据/毁存档/权限越权及遗漏强相邻域列阻塞项，具体实现写法边角与测试构造细节归非阻塞 `P2` 开工提醒；`focus === 'code'` 维持最严逐行源码与测试实证审计。
   - **默认不自动换新 + 一键单次换新按钮（用户已确认）**：新建工单默认 `reviewerAutoRotatePct = 0`、`implementerAutoRotatePct = 0`（不因百分比自动换新，由 AgY/Codex 原生自动压缩，保留原对话上下文与提示词缓存；百分比阈值仍保留在「对话与容量」里供按需开启）；工单新增持久化布尔字段 **`rotateReviewersNextTurn`**（默认 `false`，运行中途也可经 `store.mutateRun` 安全切换），当下一轮 `parallel_review` 真正消费该标志完成评审换新后，在同一原子提交内自动复位为 `false`。

5. **引擎统一暂停契约、专用闸门放行、用户裁决透传与唤醒复位（R1-6、R2-18、R2-56）**：
   - 引擎暂停时统一持久化权威 `run.pauseActionSpec`（覆盖 `review_deadlock`、`review_max_loops`、`review_no_next_step`、`escalation_needs_revision`、`rejection_confirm`、`execute_needs_user_decision`、`anti_patch_self_check_failed`、`readonly_enforcement_required`、`codex_readonly_surface_unverified`、`borrowed_codex_thread_guard`、`thread_exclusivity_unverified`、`foreign_active_turn`、`invalid_receipt_writable`、`invalid_receipt_readonly`、`blind_review_contaminated`、`review_input_changed`、`agy_external_interjection`、`custom_loop_max_reached`）；
   - **人工闸门专属动作 `pass_gate({ runId, expectedVersion, gateStepId, userDecisionNote, cmdId })`（R2-56）**：原子记录说明、标 `gateStepId` 完成并推进（兼容最后一个闸门直达完成），不依赖传下一步索引绕过闸门结算；
   - 唯一 `buildUserDecisionsBlock` 注入全阶段；`buildParallelReviewPrompt` 完整传递 `priorTriage`（无 8000 字截断）；`handleTurnProgress` 恢复 `running` 时经 `store.mutateRun` 即时复位 `run.statusMessage`。

---

## 二、方案 2 设计：Codex 官方 `app-server` 协议通道

### 2.1 完整握手、三层预检与三态线程归属/已锁定 1.A + 2.A（R1-1、R1-3、R2-27、R2-44）
1. **完整握手 + 三层预检**：全部连接走 `initialize(experimentalApi: true, optOutNotificationMethods)` → `initialized`；`not_sent` 拆分 CLI 协议能力缓存、每次工作目录只读表面核验、复用线程历史证据可读核验。
2. **三态分离 + 已锁定 1.A / 2.A 完整分支（补齐 `unverified` 与首轮命名时序，R1-3、R2-27）**：
   - 拆分 `creationOrigin: 'hub_spawned' | 'user_existing'`、`userTakenOver: boolean`、`dispatchExclusivity: 'proven_exclusive_new' | 'idle_checked_toctou_window' | 'unverified'`；
   - **首轮新线程顺序（修正 R2-27）**：`thread/start` 后**先立即发 `turn/start`（带 `clientUserMessageId`），再异步/随后调用 `thread/name/set`**，并在首轮同样校验 `item.clientId`，消除创建与首发之间的命名间隙；
   - **1.A（`user_existing`）**：前后端彻底移除强制借用入口，命中即暂停 `borrowed_codex_thread_guard`，仅给 `useManagedNewCodexThread: true` 或修改槽位（原桌面对话 0 消息、0 配置变更）；
   - **2.A（`hub_spawned` 第 2 轮复用三分支，补齐 R1-3）**：经唯一 `verifyHubSpawnedThreadBeforeReuse` 查验：
     1) 检出接管/分支/活跃外来回合 → 永久标 `userTakenOver = true`，不误断原线程，按 `canReexecuteAttempt` 核可后带 `getVerifiedRunHandoffMaterial` 自动新建受管线程；
     2) 证实未接管且空闲 → 复用同线程保多轮记忆；若发送瞬间撞上桌面抢话，立即标 `userTakenOver = true`、不发 `turn/interrupt`、不入历史、暂停 `foreign_active_turn`（是否允许换新重跑仍严格受原尝试 `canReexecuteAttempt` 约束，可写步撞车绝不直接重改文件！）；
     3) **`unverified` 第三分支（R1-3）**：老版 CLI/`exec` 降级天生缺 `app-server` 归属证据时，不误标 `userTakenOver`，Fail-Closed 自动带摘要新建受管线程；支持证据的 `app-server` 遇瞬时探查失败时，保持 `userTakenOver` 不变并暂停 `thread_exclusivity_unverified`（给「↻ 重试核查」或「🛡️ 新建受管对话继续」）。
3. **槽位配置、`.cmd` 封装与 28KB `cwd` 读取**：`resolveCodexTurnOptions` 统一驱动双通道（`thread/start` 不传 `excludeTurns`，`thread/resume` 传 `excludeTurns: true`）；`resolveCodexExe` 优先 `.exe` 并安全封装 `.cmd`；已知线程优先读官方 `thread.cwd`，本地 rollout 按 16KB 分块读至首个 `\n`（512KB 上限，`(mtimeMs, size)` 缓存）。

### 2.2 精确 JSON-RPC 分流、90s 业务态探针与版本适配 `ServerRequest`（R2-6、R2-59、R2-68）
- `hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && (typeof msg.id === 'number' || typeof msg.id === 'string')`（含 `id === 0`）；EOF 前 flush 行缓冲；分级超时 + 90s 无通知发 10s **目标回合业务态探针**（`thread/read` / `thread/turns/list` 核查目标 `turnId` 终态）；
- 10 种 `ServerRequest` 严格按 `0.171` 类型拒绝（补齐 R2-68：`elicitation` 返回 **`{ action: 'decline', content: null }`**；v1 `applyPatchApproval`/`execCommandApproval` 返回 `{ decision: { denied: { rejection: '...' } } }`；`permissions` 返回 `{ permissions: {}, scope: 'turn' }`；未知方法按原 `id` 回 `-32601`）。

### 2.3 急停解耦、发后至多一次（`≤ 1`）核对、去私聊与诚实平台收容边界（R1-2、R2-4、R2-40、R2-59）
1. 仅 `hub_spawned` + `hub_initiated` + 未观测 `user_intervened` 的私有 `stdio` 活跃回合急停执行 `turn/interrupt`（1.5s）→ `thread/unsubscribe`（2s）→ 全树回收；其余严禁 `turn/interrupt`，安全 `thread/unsubscribe` 并收本方子进程（注：`thread/unsubscribe` 仅解除订阅，绝不作为停机证据）。
2. 四类发后异常进 `reconcileUnconfirmedCodexTurn`（15–30s），严守发后至多受理一次（`≤ 1`，禁止静默降级 `exec` 或自动补发），输出 `accepted_1` / `accepted_0`（仅 `not_sent`） / `unconfirmed_ambiguous`（保账本与锁）。
3. 精准结算 + 3 条交接路径统一收口 `getVerifiedRunHandoffMaterial(run)`，删净 3 处 `readParticipantLatestReply`。
4. **跨平台后代回收与诚实收容证明（修正 R2-40）**：
   - **Windows**：拉起子进程后、**发送首条业务指令前**即绑定禁止 `BREAKAWAY` 的 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object（强内核收容，覆盖一切脱组后代）+ `await taskkill /T /F`；
   - **Linux**：有用户级 `systemd-run --user --scope` / cgroup v2 时为强内核收容；否则为弱隔离模式（监督器 + `REVIEW_HUB_ATTEMPT_ID` 全 UID 扫描清理可观测残余）；
   - **macOS**：全 UID `REVIEW_HUB_ATTEMPT_ID` 扫描清理可观测残余；
   - **区分“清理可发现残余”与“证明全后代已收净”**：仅强收容（Windows 禁 breakaway Job Object / Linux cgroup v2）或正面确认原线程终态无外部子进程时才自动标 `confirmed_stopped`；在弱隔离环境下若发生异常硬崩且无法覆盖可能改写环境的脱组后代，保持 `executionStopState = 'unverified'` 并向用户如实明示平台限制。

### 2.4 一键清理：方案 A、全供应商三组独立血缘查询与可重试清单
- 经 `experimentalApi: true` 官方连接执行三组全分页、全供应商（`modelProviders: []`、`sourceKinds: ALL`、`archived: false/true`）血缘查验（全量扫 `forkedFromId`/`parentThreadId`、`ancestorThreadId`、`attachedToThreadId`）+ `thread/turns/list` + `thread/items/list` 核验全部 `item.clientId`（仅放行 Ultra 只读 `subAgent*`）；缺排他前置条件的桌面交互对话按方案 A 保留并明示；取消直删 `.jsonl`，经 `<stateDir>/cleanup-tasks/<taskId>.json` 持久化可重试清单。

---

## 三、方案 3 设计：不可变双盲副本、全路径脱敏实时流与单写串行刷盘

### 3.1 全依赖隔离（含 `defaultWorkspace`）、串行单写动态流、后台活性投影与全路径脱敏（R2-52、R2-53、R2-63、R2-65）
- `RuntimePaths` 完整注入 **`{ defaultWorkspace, stateDir, codexHomeDir, agyDataDir, contextMeterStateDir, settingsDir, tmpBaseDir, agyClient }`**（补齐 R2-65，省略 `workspacePath` 的测试绝不落回真实项目）；`writeJsonAtomic` 5 次指数退避（20–320ms）并清 `.tmp`。
- **串行单写 + 代次隔离 `LiveActivityBuffer`（修正 R2-53、R2-63）**：
  - 按 `(runId, executionId)` 命名 `<stateDir>/live/<runId>--<executionId>.json`，每个执行代次仅设**唯一汇总写者，同时最多 1 笔刷盘在途**（在途期间并发事件合入待写缓冲，≥800ms 节流；停写严格停收 → 取消定时器 → 等唯一在途写完 → 清理自身代次文件），彻底杜绝旧快照反超覆盖新快照；
  - **后台硬崩未重启时的服务端活性投影（R2-53）**：`app_get_state` 不仅看 `run.status === 'running'`，同步核验编排器 `heartbeat.json` 新鲜度与 `run-<runId>.lock` 持有人进程存活——若后台已硬崩未重启，立即在展示层投影为 **「⚠️ 后台编排器已中断 · 待核查」** 并附最后活动时间（绝不继续显示「运行中」），同时完整保留磁盘恢复材料。
- **全公开路径统一脱敏与解盲条件（堵住异常直落盘漏洞，R2-52；选项 A 经用户 2026-12-03 拍板确认）**：
  - 以**本轮并行评审成对答卷全部通过校验并提交至 `run.history`**作为唯一解盲条件；解盲前，**包括 `LiveActivityBuffer`、`handleTurnProgress`、`engine.mjs` `catch` 块、`orchestrator.mjs` `catch` 块、`run.pauseReason`/`run.logs`/`run.statusMessage` 在内的全部公开写入点**全部经唯一 `projectPublicProgressEvent` / `sanitizePublicError` 过滤，仅放行白名单枚举与结构化字段 `{ slotId, slotLabel, provider, phase, startedAtMs, elapsedSec, toolCallCount, eventCount, statusCode, retryCount, currentAction, recentActions }`（支持明确展示 `submitted_waiting_peer` = 「✅ 本轮已交卷（等待另一位评审）」），零答卷正文、零自由格式文本、零命令原文、零判词与严重度词；
  - **盲审右侧安全进度动作口径（用户 2026-12-03 确认选项 A）**：`currentAction` 与 `recentActions` 仅由白名单结构化 `actionKind` 模板合成，禁止任何自由文本回退；仅面向**给人看的界面实时卡片**（`live/*.json` → UI 右侧实时动作栏），允许在查看/浏览动作中附带经白名单正则与去判词校验的短文件名与 `#L起-止` 行号范围（贴合 Antigravity 图 1 体验），**严禁透传给另一位评审员、`open_review_hub`、`summaryOnly` 或任何模型提示词**；`live/*.json` 硬上限 40 条事件 / 单条 ≤160 字 / 最终落盘字节 ≤32 KB；
  - 区 B（`attempts/.../<pid>.json`）严格仅存归属指针、`manifestId`、`receiptSha256` 与不透明状态/错误码，严禁写入答卷原文或原始 stderr 片段。

### 3.2 不可变冻结副本双盲、只读可见范围与独立容量条件轮询（R2-46、R2-55、R2-64）
1. **唯一附件冻结与唯一送审指向（修正 R2-46）**：`freezeReviewInputSnapshot` 合并手选 `extraDocPaths` 与自动识别 `autoDetectedDocs`（完整 `allDocs`），一次读字节生成 `reviewInputManifest` 与区 A 不可变副本 `input-<nonce>/docs/`；`buildParallelReviewPrompt` 在首部明示**本方区 A 冻结副本为唯一权威送审稿，专项指令或上游摘要中提及的原路径仅供溯源不得绕开副本直读原件**；单槽补跑沿用同轮副本；结算核对两槽 `manifestId` 一致并对比冻结时与结算时原路径可观察哈希漂移（有漂移暂停 `review_input_changed`）。
2. **只读评审可见边界与宿主持有材料（R2-64）**：明确划分评审可读范围（工作区源码、冻结副本、本方 `input-<nonce>/prompt.md`）与宿主私有恢复材料（对侧原生对话日志、区 B 账本与 `exec -o` 临时文件——老 `exec` 专属 `-o` 读入内存算哈希后立即 `unlink`，不留在共享可见位置），并在单测以等价评审身份验证对侧正文不可读，同时如实说明单用户本地桌面可见 Codex rollout 的 OS 平台边界。
3. **4 个模型工具契约 + 独立限频容量条件轮询（R2-55）**：`serializeRunForModel` 含 `version` 零隐私泄露；`app_get_state` 校验三重身份免传大工单详情的同时独立返回带服务端采样时间戳 `contextsSampledAtMs` 的轻量 `selectedParticipantContexts`（手动刷新传 `forceRefreshContexts: true` 即时重采样，大详情不重传）。

---

## 四、非程序员极简 UI 重构方案（运行卡双槽进度 + 单次换新 + 新模型自定义 + 全局单调防乱序）

### 4.1 统一中文词汇表、顶栏与运行卡双槽实时进度（R2-66 + 用户确认优化）
- 中文状态：`draft → 待启动`、`idle → 待命`、`running → 运行中`、`paused_for_user → 待你拍板`、`paused_interrupted → 已中断`、`paused_context_high → 需压缩对话`、`paused_gate → 等待放行`、`paused_step → 单步暂停`、`completed → 已完成`、`error → 执行异常`（后台失活叠加「⚠️ 后台已中断 · 待核查」）。
- 顶栏常驻（空列表可用）：**「● 后台就绪」**、**「＋ 新建任务」**、**「🧹 一键清理」**（含 `pendingCleanupTasks` 角标与重试）、**「↻ 刷新」**（`forceRefreshContexts: true`）。
- **核心快捷开关栏**：并排放置 **「流转：智能流转 / 单步暂停」** 与新增一键单次开关 **「下次评审：沿用原对话」↔「下次评审：换新对话（仅一次）」**（运行中途可随时切换/取消，下轮评审真正换新后自动弹回「沿用原对话」）。
- **运行卡 + 「参与对话」竖排双列卡片同步显示每槽实时进展（R2-66 + 用户截图与选项 A 确认）**：
  - 顶部运行卡内嵌紧凑单行分槽交卷状态条，与下方竖排「参与对话」卡片左侧状态徽章及右侧结构化实时动作栏共用同一份安全槽位投影，实时展示 **`⏳ 评审中（已用时 X分X秒）`**、**`✅ 本轮已交卷（等待另一位评审）`**（严守双盲绝不剧透通过/问题数）、**`🔄 重试中`**、**`待命`** 及安全结构化查看进度（如 `查看 providers.mjs #L250-450`，零自由文本、零模型透传）。

### 4.2 全状态按钮、草稿防丢、模型自定义与统一工作区附件（R1-4、R1-6、R2-54、R2-56、R2-57 + 用户确认优化）
- **引擎权威 `run.pauseActionSpec` 驱动全暂停子类**：完整覆盖 `review_deadlock` / `review_max_loops` / `review_no_next_step` / `escalation_needs_revision` / `rejection_confirm` / `execute_needs_user_decision` / `anti_patch_self_check_failed` / `readonly_enforcement_required` / `codex_readonly_surface_unverified` / `borrowed_codex_thread_guard`（锁定 1.A 无强制借用）/ `thread_exclusivity_unverified` / `foreign_active_turn`（锁定 2.A 受 `canReexecuteAttempt` 约束）/ `invalid_receipt_writable`（`complete_receipt_only`）/ `invalid_receipt_readonly` / `blind_review_contaminated` / `review_input_changed` / `agy_external_interjection` / `custom_loop_max_reached`；
- **`paused_gate` 专用放行 + 草稿确认受理后才清空（R2-56）**：`paused_gate` 提供可选说明输入框 + **「▶ 通过闸门，继续下一步」** 按钮调用专属 `pass_gate({ gateStepId, userDecisionNote, cmdId, expectedVersion })`；**所有暂停输入草稿绑定 `(runId, pendingCmdId)`，仅在服务端确认受理后清空**（版本冲突或提交失败绝不丢用户输入！）；
- **模型与思考强度自动发现 + 自定义输入（用户已确认）**：Codex 自动读取 `models_cache.json`；AgY 自动合并内置模型与近期本地 AgY 对话中实际用过的新模型 ID；AgY 模型、Codex 模型与 Codex 思考强度均提供 **「下拉选择 + 自定义手输」**（并记住常用自定义值）；
- **统一工作区附件 + 项目归属自动绑定**：`resolveProjectMatchedConversation` 覆盖首次打开默认 B / 切模板 / A→B 三路径；手填与勾选合并为带 `workspacePath` 归属的 `draft.attachments`，切工作区同步清空；
- **全局单调状态接收 `acceptHubState`（R1-4、R2-54）**：单飞后台轮询（`pollInFlight`）+ 维护全局单调 `latestUserActionSeq`（手动刷新、保存、派发、新建、单删、批删、切单均递增），**一律拒收 `requestSeq < latestUserActionSeq` 的在途后台轮询**（彻底杜绝旧 80% 容量覆盖新 20% 或旧轮询把已删工单复活回侧边栏）；`selectedParticipantContexts` 校验槽位绑定与 `contextsSampledAtMs` 单调递增；候选列表按 `(normalizedWorkspacePath, draftGeneration)` 接收；全程中文 IME 保护并恢复 `scrollTop`。

---

## 五、架构不变量（精炼 5 条）

1. **官方协议唯一通道、每工作目录全表面只读证明与已锁定 1.A/2.A/选项 A**：严禁改 `~/.codex/state_5.sqlite` 或直删 `.jsonl`；只读启动统一用 `-c`（禁用 `--disable`）关闭 `notify=[]`、`hooks`、`plugins`、`remote_plugin`、`apps`、`computer_use`、`browser_use*`、`in_app_*` 与全量非白名单外部 MCP 并在发前正面核实；锁定 1.A（既有桌面线程零强制借用）与 2.A（自建线程三分支含 `unverified`、首轮先发后命名、碰撞换新仍受 `canReexecuteAttempt` 约束）；全供应商三组独立血缘查询落地选项 A。
2. **诚实权限、双锁单写防复活、原生原子锁、防误销后台任务与只读补回执**：仅评审只读、D/A 如实可写且 `triageMode`/`delegateTargetStepId` 贯通全部边界，历史只读提权仅限专属显式升级动作；单删/批删共用资格门禁并与 `mutateRun` 共守 `run-*.lock → mutate-*.lock` 双锁防迟到写复活，升级前无账本旧单先入待核查；所有锁经 `write+fsync → fs.link` 原子发布；AgY 后台任务 1-to-1 配对工具排除 `read_file`、仅认正面终态销账并校验日志连续与坏行，Codex 放锁覆盖未发/私有 `exec`/`app-server` 三路径；`settlementState` 与 `executionStopState` 职责分离，`complete_receipt_only` 验工作完成证据、走 `ephemeralSession` 不覆写原会话并共用 `settleStepReceipt`。
3. **全依赖隔离、唯一冻结副本双盲、串行单写脱敏实时流与后台活性投影**：`RuntimePaths` 含 `defaultWorkspace` 全隔离；双审冻结完整 `allDocs` 不可变副本为唯一送审稿；解盲前全部公开写入（含引擎/编排器异常落盘）走白名单脱敏且区 B 零正文/原始 stderr；单写串行 `LiveActivityBuffer` 按 `(runId, executionId)` 落盘并结合心跳/持锁进程投影真实活性；条件轮询独立返回带采样时间戳的 `selectedParticipantContexts`。
4. **私有急停、发后至多一次（`≤ 1`）核对、90s 业务探针与诚实收容边界**：私有自建无插话急停走 `turn/interrupt → thread/unsubscribe → 全树回收`，外来/插话严禁误断；四类发后异常严守至多受理一次并配 90s 业务态探针；`elicitation` 拒绝含 `content: null`；Windows 首业务前入禁 breakaway Job Object，弱隔离平台如实区分清理残余与证明收净；AgY 启动短句内嵌标记并登记只读自动重试子标记 `ownedPromptNonces`。
5. **极简全状态 UI、单次换新/模型自定义、全局单调防乱序与锁定依赖 POSIX 发布**：引擎统一 `pauseActionSpec` + 专属 `pass_gate` + 草稿确认受理后清空；运行卡与容量卡实时显示每槽「已交卷/评审中」；默认不自动换新 + 单次换新按钮 + 新模型自动发现与自定义；`acceptHubState` 维护 `latestUserActionSeq`、容量时间戳与草稿代次防乱序；双端同步含 `plugin.json`/`README.md`/`INSTALL-FOR-AGY.md` 与中性 `package-lock.json`（`npm ci --omit=dev`），以 POSIX 正斜杠打包最终 ZIP 并完整审计。

---

## 六、双端差异保护清单与验证计划

### 6.1 双端必须保留的合法差异（严禁整文件覆盖）
| 文件 | 家用版 | 便携版（必须保持） |
| --- | --- | --- |
| `scripts/paths.mjs` | 固定默认工作区与项目 ID | 动态解析工作区 + 跨平台路径探测 |
| `scripts/providers.mjs` | 旧版业务专用只读 profile | 通用只读 profile（`readonly-reviewer`）+ 完整支持无 Codex 纯 AgY 环境 |
| `scripts/prompts.mjs` | 含本项目专用技能、总地图与设计/代码评审分工及精简输出规则 | 全量泛化通用规范文案（同步合入设计/代码分工与精简输出） |
| `scripts/presets.mjs` / `coupling.mjs` | 家用预设（仅评审只读、D/A 可写、默认不自动换新、显式 `triageMode`）与项目域耦合映射 | 便携通用预设（同步更新）与通用 AST 耦合扫描 |
| `scripts/engine.mjs` / `mcp-server.mjs` | 使用默认工作区常量（可经 `RuntimePaths` 覆盖） | 使用 `resolveDefaultWorkspace()`，兼容首次空工作区引导 |
| `ui-src/main.js` / `ui/app.html` | 本机独立 `build:ui` | 独立 `build:ui`（严禁拷贝家用产物），无项目专名 |
| `tests/state-machine.test.mjs` | 含家用场景测试夹具 | 中性通用测试夹具 |
| `plugin.json`、`README.md`、`package.json`、`package-lock.json` 与便携 `INSTALL-FOR-AGY.md`（R1-6、R2-61、R2-67） | 同步诚实口径与锁定依赖；保留家用 `projectId` 与家用描述 | 同步诚实口径、锁定中性依赖（`npm ci --omit=dev`、移除 `"latest"`）、更新真实单测数；保留 `<替换为当前项目的 projectId>` 与跨平台说明 |

### 6.2 开工与验证计划
1. **开工第 1 步（零模型费用实机协议与桌面可见冒烟）**：
   - 以真实身份 `review-hub` 调 `codex app-server` 完成 `initialize(experimentalApi)` → `initialized` → `config/read` 实核 `-c notify=[]` / `features.hooks=false` / `features.remote_plugin=false` / 全外部 MCP 禁用 → `thread/start`（非默认模型/档位 + `read-only`）→ `thread/name/set`（角色中文标题）→ `thread/list`（`sourceKinds` + `cwd`）；请用户实机核验 Codex 桌面端目标项目侧边栏可见并可点开续聊（任何真实付费模型调用/中断均先单独请示）。
2. **全量隔离自动化测试（双隔离 `RuntimePaths` 含 `defaultWorkspace`，零接触真实目录）**：
   - 覆盖全部第 1～5 节契约与第 8 轮全量边界（`notify`/`remote_plugin`/`hooks.json`/MCP 双通道哨兵、`read_file` 夹具防误判 + 50% 进度不误销账 + 坏行/轮换保锁、`ephemeralSession` 不覆写原会话 + `settleStepReceipt`、工作完成证据门禁、`unverified` 第三分支 + 碰撞受 `canReexecuteAttempt` 约束、`run.lock → mutate.lock` 删前已读删后提交不复活、旧无账本运行单待核查、模型/界面普通编辑禁止静默提权、一槽先抛异常另一槽仍在跑的零泄密、冻结副本唯一送审指针、`new-conversation` 返回前崩溃认领与只读自动重试 `ownedPromptNonces`、`exec`/`app-server`/`not_sent` 三路径放锁、后台硬崩仅开界面投影待核查、串行单写 `LiveActivityBuffer`、`latestUserActionSeq` 防 80% 盖 20% 与复活已删单、专属 `pass_gate` 与失败保草稿、单次换新按钮消耗自动复位、自定义新模型/思考强度、运行卡实时显示「已交卷/评审中」且中文 IME 不失焦、`elicitation` `{ action: 'decline', content: null }`）。
3. **双端构建、POSIX ZIP 中央目录与干净目录真实安装审计**：
   - 家用版 & 便携版均通过 `build:ui`、`node --check`、全量 `npm test`；
   - 以标准正斜杠 POSIX 成员路径生成 `agy-review-hub-portable-v2.zip`，直接校验该最终 ZIP 原始中央目录（`backslashEntries === 0`、POSIX 存在两个插件 `plugin.json` 与中性 `package-lock.json`），在干净临时目录按 `INSTALL-FOR-AGY.md` 执行 `npm ci --omit=dev` 完成依赖安装、MCP 握手与纯 AgY 启动验证，并全文件解压回读确保 0 `node_modules`（压缩包内）、0 运行时状态文件、0 隐私命中，记录扫描范围与压缩包 SHA-256。
