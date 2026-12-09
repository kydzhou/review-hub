# Review Hub 侧栏静默化升级设计方案（第 4 版 · 定稿：Codex `exec` 后台通道 + AgY 自动归档 + 仅交互式主责 D 超阈暂停）

- **日期**：2026-12-05
- **状态**：**设计定稿（已通过双盲设计复审，移交实施对话 A 落地）**
- **背景与目标**：
  - 早期版本曾要求在 Codex 与 AgY 侧栏对话列表中可见评审对话以便观察进度；现插件内已提供完整的分槽状态条、右侧实时结构化动作流与历史记录，侧栏里不断堆积的评审与分离实施对话反而占据对话列表空间、且导致 Codex 桌面写入锁冲突与清理残留。
  - 用户已明确拍板 3 项产品口径：
    1. **隐藏范围**：总控台自动新建的**全部评审对话**（AgY 评审、Codex 评审、临时只读补回执会话）与**分离实施对话 A**（含自定义名称的分离实施槽位）均不占侧栏空间；**超阈停下压缩（`pauseOnContextHigh`）仅作用于侧栏可见的交互式 AgY 设计/主责对话 D**（以及单对话模式下的唯一 AgY 主责对话），绝不作用于分离实施对话 A 或后台 Codex 槽位；
    2. **Codex 通道（路线 C1）**：总控台受管 Codex 会话统一切回官方 `codex exec` / `codex exec resume` 非交互后台通道，实现 Codex 桌面侧栏**全程 0 露脸**、保留多轮续跑、原地格式催补、断点续审恢复与插件内实时进度，并允许一键清理真正删除受管 `exec` 会话；
    3. **AgY 侧（自动归档）**：总控台新建的受管隐藏 AgY 对话（评审、临时只读补回执与分离实施 A）在创建拿到 `convId` 后立即调用官方 `ConversationService/UpdateConversation` 标记 `archived: true` 移出主侧栏，续发时幂等保持归档。
- **涉及范围**：仅改动本插件工作区内的 `plugins/review-hub/` 源码、预构建 `ui/app.html`、离线测试及工作区文档（`AGENTS.md`、`plugins/review-hub/README.md`）。严禁触碰任何外部业务项目目录，严禁直接修改 `~/.codex/state_5.sqlite` 或直删 Codex `.jsonl`，严禁在测试中污染真实 `~/.gemini/antigravity/review-hub-state/`。

---

## 一、实机探针实测事实（已于 2026-12-05 零残留完成验证）

在设计定稿前，已对本机真实 Antigravity LS 与 `codex.exe 0.173.0-alpha.4.1` 完成三组轻量实机验证（验证结束后测试会话均已通过官方删除接口清空）：

1. **AgY 自动归档生命周期实测**：
   - `agentapi new-conversation --profile=readonly-reviewer` 在约 208ms 返回 `convId` 时，会话状态已为 `RUN_STATE_RUNNING`；
   - 紧接着调用 `ConversationService/UpdateConversation({ conversationId, annotations: { archived: true } })` 立即返回 `ok: true, archived: true`，**不会打断运行中的第 1 轮执行**，第 1 轮正常完成并保持 `archived: true`，`ListConversations(includeArchived: false)` 中完全不可见；
   - 第 2 轮对该已归档对话调用 `agentapi send-message`，**可正常唤醒进入 `RUN_STATE_RUNNING` 并完成回复，且全程保持 `archived: true`、不会自动取消归档弹回侧栏**；
   - `GetConversation` 状态查询、`transcript.jsonl` 实时读取与 `DeleteConversation` 彻底删除均 100% 正常工作。
2. **Codex `exec` + `exec resume` 实测**：
   - **非 Git 工作区必传参数**：在非 Git 仓库目录（如本插件工作区）运行 `codex exec` 时，若未传 `--skip-git-repo-check`，CLI 会以 exit 1 拒绝启动（`Not inside a trusted directory and --skip-git-repo-check was not specified`）；加上 `--skip-git-repo-check` 与 `-c approval_policy="never"` 后 `exec` 与 `exec resume` 均正常执行；
   - **侧栏 0 露脸验证**：`codex exec`（R1）与 `codex exec resume <threadId>`（R2）完成后，通过 `codex app-server` 查询 `thread/list`（默认未归档列表与 `archived: true` 列表）均**完全不出现**，`thread/read` 证实 `source: "exec"`；
   - **多轮记忆、缓存与实时流验证**：R2 `exec resume` 准确延续 R1 上下文记忆并命中提示词缓存；`--json` 流实时输出 `thread.started`、`turn.started`、`item.started`（含 `command_execution` 命令文本）、`item.completed`（`command_execution`、`agent_message` 等）、`turn.completed`（含 `usage`，但不携带 `turn_id`）；
   - **上下文水位验证**：`getCodexContextCapacity(threadId)` 正常从 rollout `.jsonl` 读取精确 token 占比；
   - **CLI 参数差异确认**：`codex exec` 支持 `-s <sandbox>` 与 `-C <cwd>`；`codex exec resume` 用法为 `codex exec resume [OPTIONS] [SESSION_ID] [PROMPT]`，无 `-s`/`-C` 参数，须在 `SESSION_ID` 之前通过 `-c sandbox_mode="<mode>"` + 共享 `startupFlags` 及 `spawn(..., { cwd })` 传递沙盒与工作目录。
3. **Codex `exec` 会话归档与删除实测**：
   - `thread/read(includeTurns: false)` 对空闲 `exec` 会话返回 `{ source: "exec", status: { type: "notLoaded" } }`；
   - 对 `source === "exec"` 会话执行 `thread/archive` 返回 `{}` 成功，且在默认桌面归档列表 `thread/list({ archived: true })` 中仍为 **`false`**（**不会**反向暴露到 Codex 桌面端已归档抽屉），仅在显式 `sourceKinds: ['exec']` 时可见；
   - `codex delete --force <threadId>` 首次删除成功；但对已不存在的会话二次删除仅报泛化错误 `Error: failed to delete session`，因此清理前的存在性、来源与空闲态核验**必须**通过官方 `app-server` `thread/read` 完成，不可靠本地文件或 `delete` 报错字符串猜测。

---

## 二、核心架构不变量（单一入口、安全底线与务实边界）

1. **单机单人桌面运行环境与非目标边界**：本插件运行于常规单机单人 Antigravity 桌面环境，由单个后台 Sidecar（`orchestrator.mjs`）驱动工单状态机。认真守住只读隔离、不误碰用户既有对话、不丢账本与异常可恢复底线；拒绝为假想的高并发多租户、跨客户端毫秒竞态或恶意本地提权堆砌重型协调器或双执行引擎。
2. **职责分类、会话级可见主责保护、隐藏与超阈暂停的唯一权威入口**：全仓仅在 `scripts/engine/receipts-and-routing.mjs` 定义纯工作流职责分类 `classifyParticipantRole(run, pid, ep)`（纯按工单分工输出 `'primary_owner' | 'separated_implementer' | 'reviewer'`，不混入平台判断）与会话级可见主责保护 `isProtectedVisiblePrimaryAgySession(run, sessionId)`，`isSeparatedImplementerSlot`、`shouldAutoHideManagedSession`、`shouldPauseOnContextHigh` 与 `collectRunAutoCreatedSessions` 全部单源委托：
   - 显式 `designer`/`owner` 始终归类为 `primary_owner`（保护历史 v1 只读 D）；有 `designer`/`owner` 时的任意其他非评审工作槽（含自定义名如 `builder`）均为 `separated_implementer`，与 `resolveDesignerEscalationTarget` 完全一致；单对话主责工作流（如 `fast_code_review`）的唯一工作槽无论选 AgY 还是 Codex 均归类为 `primary_owner`；
   - **会话级保护跟着具体 AgY `sessionId` 走（含旧账兼容）**：新建可见 AgY `primary_owner` 对话时在 `spawnedSessions[]` 写入只增不减的 `preserveVisiblePrimary: true`（`autoArchived` 仅记录归档接口结果，绝不承载保护语义）；只要 `sessionId` 带有 `preserveVisiblePrimary: true`、或在旧版 `spawnedSessions[]` 中明确记录为非临时非自动归档的 `role === 'designer' || role === 'owner'`、或被当前任意 `primary_owner` 槽位绑定，即使同会话被其他槽复用、换绑到新对话或工单后续重配分工，也绝不自动归档、绝不纳入后台清理；独立新建的 `ephemeralSession` 按自身新 `sessionId` 独立处理；
   - **绝不隐藏用户既有对话**（`creationOrigin === 'user_existing'` 恒为 `false`）；
   - **交互式 AgY `primary_owner`（且非本次临时会话）保持侧栏可见，且是 `pauseOnContextHigh` 唯一作用对象**；任意 Codex 槽位（含单对话选 Codex 当主责时）统一走后台 `exec` 静默运行并原生自动压缩，**绝不**触发“切回原对话敲 `/compact`”死胡同暂停；本次已选 `ephemeralSession` 时容量检查直接跳过原会话；全部评审（含只读临时补回执）与分离实施 A 统一侧栏隐藏且绝不触发手动 `/compact` 暂停。
3. **Codex 唯一生产后台通道、不降级只读证明与跨多轮确定性恢复**：
   - 生产受管 Codex 统一走官方 `codex exec`（新开）/ `codex exec resume`（续跑 `codexChannel === 'exec'` 会话，选项位于 `threadId` 之前，必带 `--skip-git-repo-check` 与 `-c approval_policy="never"`，并与 `config/read` 预检共用同一组 `startupFlags`）；
   - `probeCodexCliCapabilities` 区分 `configReadSupport: 'supported' | 'unsupported' | 'unknown'`：仅明确协议方法不受支持（`rpcCode === -32601` / `method not found` / `unknown method`，或旧 CLI 永久无 `app-server`）才允许回退静态只读核验（不匹配泛化参数报错词）；任何超时/瞬时 RPC 错误均保留 `'unknown'`（10s 短 TTL）并在发前强制在线 `config/read`，失败一律 Fail-Closed 暂停 `codex_readonly_surface_unverified`；
   - **多轮 `exec resume` 全链路对齐**：删除旧版“exec 必建新线程”的 3 处遗留降级特判（`runner-turns.mjs` 提前放锁、`runner-steps.mjs` 禁用原地格式催补、`codex-lineage.mjs` 单回合盲假定）；只读续跑在已打开预检连接上采集 `beforeTurnIds`（旧版无 `app-server` CLI 无法取边界时在写首字节前停在 `not_sent`），并在交卷完成时确定并落盘本轮官方 `turnId`（优先 `--json` 若有，否则 1 次只读 `thread/turns/list` 锁定 `beforeTurnIds` 后的唯一新回合），使崩溃恢复及后续再跑多轮后的 Zone C 公开副本补写都能按官方 `turnId`（或中崩时 `beforeTurnIds` 唯一新回合）+ `source === 'exec'` + `expectedReplySha256` 精确取回原文且拒绝本回合内外来插话；
   - 绝不直派 `user_existing` 或升级前遗留的旧版桌面可见受管会话（`codexChannel !== 'exec'`），命中统一走既有暂停引导新建后台 `exec` 会话接班。
4. **AgY 自动归档非致命幂等守卫**：仅对 `shouldAutoHideManagedSession === true`（已排除 `user_existing` 与受保护可见主责 `sessionId`）的 AgY 会话在创建后立即及续发后幂等调用 `updateAgyConversationArchived(convId, true)`；归档失败绝不中断业务回合，成功时（含续发补成功）同步回写 `spawnedSessions[].autoArchived = true`。
5. **一键清理诚实分流与精准范围**：
   - `collectRunAutoCreatedSessions` 复用 `isProtectedVisiblePrimaryAgySession(run, entry.sessionId)` 排除全部受保护可见 AgY 主责会话（独立 `ephemeral: true` 会话按自身 `sessionId` 仍照常清理），确保新清理的界面预览文案、执行端与重试端共用完全一致的候选范围；
   - `cleanup.mjs`（首次执行与 `retryCleanupTask` 共用 `buildCodexCleanupItem` 保留 `codexChannel`）对 `codexChannel === 'exec'` 会话，统一经 `codex-lineage.mjs` 的 `verifyHiddenExecCodexThreadForCleanup` **仅通过官方在线 `app-server` `thread/read` + `turns`（禁用本地 rollout 首行回退）** 证实 `source === 'exec'` 且非运行态后执行 `codex delete --force` 或 `thread/archive`；`CodexAppServerClient` 在 RPC 错误对象上保留未加方法名前缀的 `err.rpcMessage`，仅在 `rpcCode !== -32601` 且 `err.rpcMessage` 明确指向目标线程/会话不存在时记 `already_absent` 计清净，协议方法错误、其他服务端错误或断连一律保留待重试；旧版桌面可见 Codex 会话维持方案 A 永久保护；
   - `listCodexSessions` 对 `!cwd || !source` 补读 rollout 元信息，并**先过滤 `source === 'exec'` 再截断 `limit`**，防止后台评审挤空用户下拉列表。

---

## 三、模块级详细设计

### 3.1 唯一职责分类与策略入口（`plugins/review-hub/scripts/engine/receipts-and-routing.mjs`）

在同一位置定义并由 `engine.mjs` 统一导出以下纯函数，全仓禁止在调用方复制职责判定：

1. **`classifyParticipantRole(run, pid, ep = null)`**（纯按工单分工分类，先于平台判断）：
   - 返回 `'primary_owner' | 'separated_implementer' | 'reviewer'`：
     1) 若 `pid === 'designer' || pid === 'owner'` → 恒返回 `'primary_owner'`（确保历史 v1 只读 D 始终为主责，绝不误判为评审或误归档）；
     2) 结合 `run.steps` 实际分工计算 `inReviewSteps`（是否出现在 `parallel_review`）与 `inWorkSteps`（是否出现在 `triage`/`execute`/`handoff`）：若 `inReviewSteps && !inWorkSteps`，或 `!inWorkSteps && (pid.startsWith('reviewer') || endpoint.defaultWritePolicy === 'read-only')` → 返回 `'reviewer'`；
     3) 若工单存在 `run.participants?.designer || run.participants?.owner` → 其余所有非评审工作槽（含 `implementer` 及自定义槽名如 `builder`）均返回 `'separated_implementer'`，与 `resolveDesignerEscalationTarget` 完全一致；
     4) 无 `designer`/`owner` 的单主责工作流（如 `fast_code_review`）：`pid === 'implementer'` 或唯一工作槽（无论 AgY 还是 Codex！）返回 `'primary_owner'`，其余额外附加工作槽返回 `'separated_implementer'`。
2. **`isProtectedVisiblePrimaryAgySession(run, sessionId, { ephemeralSession = false } = {})`**（会话级可见主责保护，跟着 `sessionId` 走并承接旧账）：
   - 若 `ephemeralSession === true` 或 `!sessionId` → 返回 `false`（独立新建临时会话按自身 `sessionId` 处理，不继承原槽保护）；
   - 若 `run.spawnedSessions` 中存在 `provider === 'agy' && sessionId` 且满足以下任一条 → 返回 `true`：
     - `entry.preserveVisiblePrimary === true`（新版显式保护标记）；
     - `!entry.ephemeral && !entry.autoArchived && (entry.role === 'designer' || entry.role === 'owner')`（兼容升级前旧账创建的可见主责对话，即使 D 后续换绑成新对话仍受保护，而独立临时会话 `ephemeral: true` 不受影响）；
   - 若当前 `run.participants` 中存在任意槽位 `(pId, pEp)` 满足 `pEp?.provider === 'agy' && pEp?.sessionId === sessionId && classifyParticipantRole(run, pId, pEp) === 'primary_owner'` → 返回 `true`；
   - 否则返回 `false`。
3. **`isSeparatedImplementerSlot(run, pid, ep = null)`**：
   - 收口为单行委托：`return classifyParticipantRole(run, pid, ep) === 'separated_implementer';`（兼容全部既有单测与分离实施自动换新）。
4. **`shouldPauseOnContextHigh(run, pid, ep = null, { ephemeralSession = false } = {})`**：
   - `if (!run || !endpoint || run.pauseOnContextHigh === false || ephemeralSession) return false;`
   - `if (endpoint.provider === 'codex') return false;`（所有 Codex 槽位均在后台 `exec` 静默运行并原生自动压缩，永不弹手动 `/compact` 死胡同暂停）
   - `return classifyParticipantRole(run, pid, endpoint) === 'primary_owner';`
5. **`shouldAutoHideManagedSession({ run, pid, ep = null, stepKind = '', ephemeralSession = false, creationOrigin = '' })`**：
   - `if (!endpoint || endpoint.provider !== 'agy') return false;`（Codex 由 `exec` 通道天生隐藏）
   - `if (creationOrigin === 'user_existing') return false;`（硬防线：绝不归档用户既有对话）
   - `if (!ephemeralSession && isProtectedVisiblePrimaryAgySession(run, endpoint.sessionId)) return false;`（会话级保护：即使 D 与 A 共用同条总控台新建对话，或单主责工单后续改配角色，该原主责 `sessionId` 永不归档！）
   - `if (ephemeralSession || stepKind === 'parallel_review') return true;`（临时只读补回执与评审阶段恒隐藏）
   - `return classifyParticipantRole(run, pid, endpoint) !== 'primary_owner';`（覆盖评审与全部分离实施槽位）。

### 3.2 调度器、回合追踪与冷开恢复改造（`runner.mjs`、`runner-turns.mjs`、`runner-steps.mjs`、`store.mjs`）

1. **消除调度器重复跳过补丁 + 容量守卫跟随本次实际派发目标（`runner.mjs`）**：
   - 非 `parallel_review` 阶段的容量守卫循环中：
     - **先检查 `if (ephemeralSlotSet.has(pid)) continue;`**（用户已选本次用全新独立只读临时会话时，跳过读取原 D 水位与压缩暂停，避免原 D 高水位拦住 0% 新临时会话）；
     - 第 1 步：仅当 `isSeparatedImplementerSlot(run, pid, ep) && implRotatePct > 0 && ctx.pct >= implRotatePct` 时执行自动换新并 `continue`；
     - 第 2 步：**不加任何额外 `else continue` 特判**，直接进入 `if (shouldPauseOnContextHigh(run, pid, ep, { ephemeralSession: ephemeralSlotSet.has(pid) }) && !skipCtxOnce && ctx.pct >= warnPct)` —— 分离实施 A（含自定义名 `builder`）、评审槽位与任何 Codex 槽位均由 `shouldPauseOnContextHigh` 统一返回 `false` 而自动放行。
2. **Codex 预检门禁覆盖旧版桌面可见会话（`runner.mjs`）**：
   - 派发前当 `ep.provider === 'codex' && ep.sessionId` 时：
     - `creationOrigin === 'user_existing'` → 保持既有 `borrowed_codex_thread_guard` 暂停；
     - `creationOrigin === 'hub_spawned'` 但权威 `spawnedSessions` 记录中 `codexChannel !== 'exec'`（升级前旧版 `app-server` 桌面可见会话）→ 同样走 `borrowed_codex_thread_guard` 暂停（文案明示“旧版桌面可见受管对话已按安全策略保留不动，点击改由新版静默后台通道新建接班”），复用 `useManagedNewCodexThread: true` 单按钮一键换新，零新增暂停类型。
   - `useManagedNewCodexThread` 换新过滤逻辑同步识别旧版 `codexChannel !== 'exec'` 槽位清槽换新。
3. **移除旧版 `exec` 单次降级的 3 处遗留限制（反补丁核心清理）**：
   - **`runner-turns.mjs:455-473`（消除提前放锁）**：删除“看到 `patch.codexChannel === 'exec' && !patch.sessionId` 就释放 `sessionLockRef`”的旧降级特判，以及 line 471 处 `patch.codexChannel !== 'exec'` 的跳过条件；续跑时 `runCodexExecTurn` 从首条 `onAttemptState`（`not_sent`）起即携带目标 `sessionId: threadId`，全程持有并正常收尾 `session-*.lock`；
   - **`runner-steps.mjs:1197`（恢复 Codex 原地格式催补）**：将 `if (!initialSessionId || res.channel === 'exec') { break; }` 改为 `if (!initialSessionId) { break; }`，让受管 `exec` 评审会话在偶发 JSON 漏填或格式瑕疵时，继续经 `codex exec resume` + `requireSameSession: true` 执行最多 2 次只读原地格式催补；
   - **`codex-lineage.mjs:514-595`（支持多轮 `exec resume` 断点恢复与 Zone C 补写）**：见 §3.4 第 4 项。
4. **血缘字段完整透传与冷开回填（`runner.mjs`、`runner-turns.mjs`、`store.mjs`）**：
   - `_runTrackedTurn` 调用 `shouldAutoHideManagedSession(...)` 计算 `autoHideInSidebar` 并透传给 `this.runTurn`，续跑 Codex 时透传 `codexChannel: spawnedRec?.codexChannel || ''`；
   - `_recordSpawnedSessionOnRun` 新增并合并持久字段 `codexChannel`（`'exec' | 'app-server' | ''`）、`autoArchived`（`boolean`，仅记归档结果）与 `preserveVisiblePrimary`（`boolean`，当新建非临时 AgY `primary_owner` 会话时写入 `true`，只增不减永不清除）；
   - `runner-turns.mjs` 在 `onAttemptState` 与回合返回落盘分支中，即使 `hadSessionBefore === true`，只要本轮产出 `autoArchived === true` 或 `codexChannel` 补齐，也合并更新已有 `spawnedSessions` 记录（修复首轮归档偶发失败、第 2 轮补成功后状态未刷新的边界）；
   - `store.mjs:1177-1335` 冷开恢复 `codexOwnedBackfills` 同步携带并回填 `att.codexChannel`，避免首轮拿到 `threadId` 写入账本后在 `run.json` 落盘前硬崩导致丢失 `codexChannel: 'exec'`。

### 3.3 AgY Provider 自动归档（`plugins/review-hub/scripts/providers/agy-provider.mjs`）

- `runAgyTurn` 接收 `autoHideInSidebar = false` 与 `creationOrigin = 'hub_spawned'`：
  - 统一守卫 `const shouldArchiveNow = Boolean(autoHideInSidebar && creationOrigin !== 'user_existing')`（双保险防误归档用户对话）；
  - **新建分支（`!convId`）**：`agentapi new-conversation` 解析出 `convId` 后，立即执行 `const archRes = await updateAgyConversationArchived(convId, true, 6000, rp)`（捕获一切异常、永不打断任务），将 `autoArchived: Boolean(archRes?.ok)` 写入 `onAttemptState`、`onProgress` 与最终返回值；
  - **续发分支（已有 `convId`）**：`agentapi send-message` 成功后，若 `shouldArchiveNow`，执行一次轻量幂等 `updateAgyConversationArchived(convId, true, 6000, rp)`（兜底首轮归档失败或未来 AgY 行为变化，耗时约 5ms，失败不中断回合），成功时同样返回 `autoArchived: true`。

### 3.4 Codex Provider 统一切换至 `codex exec` / `codex exec resume`（`codex-runner.mjs`、`codex-surface.mjs`、`codex-lineage.mjs`）

1. **CLI 能力探测区分三态防静默降级（`codex-surface.mjs`）**：
   - `probeCodexCliCapabilities` 新增三态字段 `configReadSupport: 'supported' | 'unsupported' | 'unknown'`（保留布尔 `supportsConfigRead: configReadSupport === 'supported'` 兼容旧读取）：
     - `config/read` 成功 → `'supported'`；
     - `config/read` 返回明确方法不存在错误（`rpcCode === -32601` 或 `/method not found|unknown method/i`，不匹配泛化参数报错词），或 CLI 为永久不支持 `app-server` 的老版本 → `'unsupported'`；
     - 其余超时、断连或非 `-32601` 异常 → `'unknown'`，且此时缓存 TTL **严禁**设为永久（`expiresAtMs = Date.now() + 10_000`，允许下次重探）。
2. **唯一启动参数源与 `exec` / `exec resume` 参数构造（`codex-surface.mjs`、`codex-runner.mjs`）**：
   - `resolveCodexTurnOptions` 在 `startupFlags` 中显式附带 `-c approval_policy="never"`，使 `config/read` 预检与 `codex exec` / `exec resume` 共用**完全一致**的 `opts.startupFlags`；
   - 唯一参数构造器 `buildCodexExecArgs({ threadId, opts, tempOutPath })`：
     - 新开（`!threadId`）：`['exec', '-m', opts.model, ...opts.startupFlags, '-C', opts.cwd, '--skip-git-repo-check', '--json', '-o', tempOutPath, '-']`；
     - 续跑（`threadId` 存在，`[OPTIONS]` 严格位于 `SESSION_ID` 之前）：`['exec', 'resume', '-m', opts.model, ...opts.startupFlags, '--skip-git-repo-check', '--json', '-o', tempOutPath, threadId, '-']`（工作目录通过 `spawn(..., { cwd: opts.cwd })` 传递）。
3. **不降级只读预检 + 同连接采集 `beforeTurnIds`（`codex-runner.mjs`）**：
   - 新增唯一预检函数 `preflightCodexExecTurn({ codexExe, opts, cliCaps, resumeThreadId, needTurnBoundary, runtimePaths })`：
     - 若 `opts.sandboxMode === 'read-only'`：
       - 若 `cliCaps.configReadSupport === 'unsupported'`（仅限明确无 `config/read` 的老旧 CLI）：若 `resumeThreadId && needTurnBoundary`（老旧 CLI 无法在线采回合边界），在写首字节前保持 `not_sent` 直接报错中止；否则走静态 Fail-Closed `verifyEffectiveCodexReadonlySurface({ channel: 'exec', ... })`；
       - 否则（`'supported'` 或 `'unknown'`）：启动临时只读 `CodexAppServerClient`（传入完全一致的 `opts.startupFlags` 与 `opts.cwd`），执行 `initialize` → `verifyEffectiveCodexReadonlySurface({ channel: 'app-server', client, ... })`，未通过或超时直接抛 `pauseKind = 'codex_readonly_surface_unverified'`（绝不静默降级为静态放行！）；
       - 在该已打开的预检连接关闭前，若 `resumeThreadId` 存在且 `needTurnBoundary`（如 `parallel_review` 续跑 / 原地格式催补），顺手执行一次 `listAllTurnsPaginated(client, resumeThreadId, { timeoutBudgetMs: 8000 })` 取得精确 `beforeTurnIds`（不增加任何额外子进程启动！若分页未查全，在写首字节前保持 `not_sent` 直接抛错中止本次派发，绝不带残缺边界进入盲审续跑）。
4. **跨多轮 `exec resume` 断点恢复与后续轮次 Zone C 公开副本补写（`codex-runner.mjs`、`codex-lineage.mjs`）**：
   - **派发前**：`runCodexExecTurn` 在写首字节前即将 `beforeTurnIds`（新线程为 `[]`，只读续跑为预检采得的已有回合 ID 数组）连同 `codexChannel: 'exec'`、`sessionId: resumeThreadId || null` 持久化到尝试账本；
   - **交卷时落盘官方 `turnId`**：仅当 `needTurnBoundary === true`（即 `parallel_review`）且回合正常交卷产出有效正文时，优先取 `--json` 中可能出现的 `turn_id`；若未输出（如 Codex 0.173），在释放收容后用 1 次轻量只读 `CodexAppServerClient` 调 `listAllTurnsPaginated(client, capturedThreadId, { timeoutBudgetMs: 8000 })`，仅当 `turnsRes.complete` 且 `beforeTurnIds` 之后恰好存在唯一新回合（`newTurns.length === 1`）时，将该官方 `turnId` 持久化至尝试账本（并随回执透传给 `pendingPublicCopies` / `runner-steps.mjs`）；
   - **恢复核验（`probeCodexTurnTerminalState` 升级 `allowExecSingleTurnMatch` 分支，保留参数名兼容）**：
     - 核验目标线程 `source === 'exec'`（经 `thread/read(includeTurns: false)` 证实，防误匹配非受管交互线程）；
     - **已知官方 `turnId`（如第 2 轮已交卷、待补写公开副本时第 3 轮已合法续评）**：直接定位该精确 `target` 回合，仅校验 `target.status === 'completed'`、本回合内 `userMsgCount <= 1` 与 `sha256(ev.replyText) === expectedReplySha256` —— **不因后续合法第 3 轮新增回合而误报 `exec_extra_turns`**，同时完整保留对本回合内外来插话与哈希篡改的拒绝；
     - **未知 `turnId`（如本轮尚未落盘 `turnId` 就中途硬崩）**：沿用 `newTurns = turns.filter((t) => !beforeSet.has(t.id))` 严格要求 `newTurns.length === 1`、`status === 'completed'`、`userMsgCount <= 1` 与 `sha256(ev.replyText) === expectedReplySha256`（对 `newTurns.length > 1` 仍报 `exec_extra_turns`）。
5. **单一生产执行引擎 `runCodexExecTurn` 与统一动作格式化（`codex-runner.mjs`）**：
   - `formatSafeCodexItemActivity(item, { sandboxMode })` 归一化支持 snake_case（`command_execution`、`file_change`、`mcp_tool_call`、`collab_tool_call`、`reasoning`、`agent_message`）与 camelCase，驱动右侧实时进度条并严格遵守盲审脱敏白名单；
   - `runCodexTurn` 入口防御性拒绝任何无 `codexChannel === 'exec'` 的既有 `endpoint.sessionId`（抛 `borrowed_codex_thread_guard`）；
   - Windows 首字节前绑定禁 `BREAKAWAY` 的 Job Object，急停触发 `killProcessTree` + Job 释放并对接 `locks.mjs` 既有 `codexChannel === 'exec'` 放锁路径；私密 `-o` 文件读入内存后在 `finally` 立即 `unlink`；
   - 精简移除 `codex-runner.mjs` 中不再用于生产的 `app-server` 桌面回合流引擎（保留 `codex-surface.mjs` 与 `codex-lineage.mjs` 供只读预检、恢复核验、清理核验与历史方案 A 兼容）。

### 3.5 一键清理与会话下拉列表（`codex-lineage.mjs`、`cleanup.mjs`、`paths.mjs`）

1. **`paths.mjs`（`listCodexSessions` 先补全过滤再截断）**：
   - 解析 `session_index.jsonl` 后按 `updatedMs` 倒序全量排序（**先不截断 `limit`**）；
   - 按倒序分批对 `!s.cwd || !s.source` 项经 `findCodexSessionFiles` + `readCodexRolloutMeta` 补全 `cwd` 与 `source`（利用现有 `(mtimeMs, size)` 缓存），丢弃 `s.source === 'exec'`，集满 `limit` 条非 `exec` 交互式对话后立刻停止并返回，防止后台 `exec` 评审挤空用户下拉选单。
2. **`codex-lineage.mjs`（新增 `verifyHiddenExecCodexThreadForCleanup`，避免膨胀超千行 `cleanup.mjs`）**：
   - 仅依赖在线 `CodexAppServerClient`（**严禁回退读本地 rollout 首行**）：
     - `!client` → `{ status: 'unverified', reason: '无法连接 Codex 官方协议确认后台会话状态' }`；
     - `client.rpc('thread/read', { threadId, includeTurns: false }, 8000)`：
       - `CodexAppServerClient` 在 `codex-surface.mjs:628-633` 构造 RPC 异常时同步挂载 `err.rpcMessage = String(msg.error.message || '')`（不含客户端包装的 `RPC thread/read failed (...):` 前缀）；
       - 仅当 `err?.rpcCode !== -32601` 且基于服务端原始消息 `rawMsg = err?.rpcMessage ?? stripRpcPrefix(err?.message)` 排除方法不存在（`!/method not found|unknown method/i`）并明确指向目标线程/会话不存在（`/(?:thread|session)[^.\n]{0,40}(?:not found|does not exist|missing)|no (?:such )?(?:thread|session)/i`）时 → 返回 `{ status: 'already_absent' }`（方法不存在 `-32601` 与泛化内部报错如 `file not found` 绝不误判为已删除，一律归入 `unverified` 保留重试！）；
       - `thread.status?.type === 'active'` → `{ status: 'active_turn', reason: '目标后台 Codex 会话当前仍在运行' }`；
       - 接着在同一已打开连接上执行 `listAllTurnsPaginated(client, threadId, { timeoutBudgetMs: 8000 })`：若分页未查全返回 `{ status: 'unverified' }`，若存在 `turn.status === 'inProgress'` 返回 `{ status: 'active_turn' }`；
       - 正面证实 `thread.source === 'exec'` 且无运行中回合 → `{ status: 'clean_hidden_exec' }`；
       - `thread.source !== 'exec'` → `{ status: 'taken_over', reason: '目标会话来源非受管后台 exec，按方案 A 永久保护' }`；
       - 其余超时/RPC 异常 → `{ status: 'unverified' }`。
3. **`cleanup.mjs`（统一候选、统一条目构造、统一分类）**：
   - `collectRunAutoCreatedSessions(run, agyConvMap)`：
     - 复用 `isProtectedVisiblePrimaryAgySession(run, entry.sessionId, { ephemeralSession: Boolean(entry.ephemeral) })` 排除全部受保护的侧栏可见 AgY 主责会话（无论角色后续如何重配，且不依赖 `autoArchived` 状态）；
     - 透传 `codexChannel: entry.codexChannel || ''` 与 `alreadyArchived: Boolean(agyInfo?.archived || entry.autoArchived)`。
   - 新增唯一构造器 `buildCodexCleanupItem(entry, action, extra = {})`，收口删单前落账、删单后合并、读失败兜底、正常队列与失败重试全部 5 处 Codex 清理项拼装，确保 `codexChannel` 永不丢失。
   - 共享分类器 `classifyCodexOptionACheck(check)` 统一处理新状态：
     - `already_absent` → `{ disposition: 'already_cleaned' }`（直接计清净、移出重试清单、不报误告警）；
     - `clean_hidden_exec` → `{ disposition: 'proceed_cleanup' }`（`delete` 走 `codex delete --force`，`archive` 走 `thread/archive`——实测不暴露到桌面已归档抽屉）；
     - `unverified` / `active_turn` → `{ disposition: 'retry' }`；
     - `taken_over` / `user_existing` / 旧版 `clean_owned`（无跨客户端排他锁）→ `{ disposition: 'protect_permanent' }`。

### 3.6 UI、MCP 文案与文档同步（`ui-src/`、`mcp-server.mjs`、`live-and-blind.mjs`、`AGENTS.md`、`README.md`）

1. **`ui-src/render-main.mjs` & `ui-src/render-modals.mjs` & `ui-src/render-editors.mjs`**：
   - 顶部「超阈停下压缩」按钮 `title`、更多设置摘要行（`render-modals.mjs:290`）与阈值标签统一明确：“仅作用于侧栏可见的 AgY 设计/主责对话 D（评审、分离实施 A 与后台 Codex 对话均原生自动压缩，不暂停打扰）”；
   - 角色编辑器（`render-editors.mjs`）当选择 Codex 平台时加 1 行诚实提示：“后台静默运行（不占 Codex 侧栏，自动压缩无需手动 `/compact`）”；
   - 一键清理弹窗（`render-modals.mjs:487`）说明与实际 `collectRunAutoCreatedSessions` 范围严格一致：“总控台后台自动创建的评审、分离实施与临时只读会话已默认隐藏/归档；此处可选彻底删除释放记录（可见设计/主责对话 D 与旧版桌面可见 Codex 对话仍自动保护）”。
2. **`scripts/mcp-server.mjs:713` & `scripts/engine/live-and-blind.mjs:233`**：
   - 同步更新 `pauseOnContextHigh` 工具参数说明；
   - 在 `BLIND_SAFE_ERROR_TEMPLATES` 补入 `borrowed_codex_thread_guard` 盲审安全脱敏模板。
3. **构建与文档同步**：
   - 运行 `npm run build:ui` 重建 `plugins/review-hub/ui/app.html`；
   - 同步更新 `AGENTS.md` 与 `plugins/review-hub/README.md`。

---

## 四、验证与测试计划

1. **新建独立专项测试文件 `plugins/review-hub/tests/sidebar-quiet-exec-archive.test.mjs`（不塞入超千行旧测试文件，全量隔离 `RuntimePaths` 零污染真实目录）**：
   - **单一职责分类、会话级保护与策略矩阵**：覆盖 `design_led_full`（D 可见且超阈暂停、A 与自定义槽 `builder` 隐藏且不暂停、reviewer1/2 隐藏且不暂停）、D 与 A 共用同条总控台新建 AgY 会话及单主责改配分离后原 `preserveVisiblePrimary` 会话永不归档/永不被清理、历史 v1 只读 D（归类 `primary_owner`，绝不误归档、保留超阈暂停）、`fast_code_review`（AgY 与 Codex 单主责均归类 `primary_owner`，但 Codex 主责 `shouldPauseOnContextHigh === false`）、以及 `user_existing` 硬防线；
   - **引擎超阈守卫集成**：分离实施 A（含自定义名 `builder`）在 `implementerAutoRotatePct = 0`、上下文 88% 且 `pauseOnContextHigh = true` 时不暂停直通完成；用户对高水位 D 选择独立只读临时会话（`ephemeralSlotSet`）时不因原 D 水位弹出 `paused_context_high`；同工单 D 常规派发在 72% 时正常触发压缩前落盘并 `paused_context_high`；
   - **AgY 自动归档**：`autoHideInSidebar = true` 新建立即归档并写 `autoArchived: true`；首轮归档失败不中断回合、第 2 轮幂等归档成功并回写 `spawnedSessions[].autoArchived = true`；`user_existing` 与受保护可见主责 `sessionId` 绝不调用归档；
   - **Codex `exec` / `exec resume` 全链路**：验证 `buildCodexExecArgs`（`--skip-git-repo-check`、`[OPTIONS]` 在 `threadId` 之前、共享 `startupFlags` 含 `-c approval_policy="never"`）；`configReadSupport` 三态（超时 `'unknown'` 10s TTL 不静默降级、仅 `-32601`/方法不存在才认定 `'unsupported'` 且不误匹配参数错误、老旧 CLI 拒绝无边界盲审续跑）；第 2 轮 `exec resume` 全程保持 `session-*.lock`（不再提前释放）；原地格式催补在 `channel === 'exec'` 下正常工作；第 2 轮单边已交卷后断点恢复、以及**第 2 轮公开副本暂失败后继续跑完第 3 轮再补写第 2 轮原文**均经官方 `turnId` / `beforeTurnIds` + `source === 'exec'` + `expectedReplySha256` 准确取回原文并拒绝本回合外来插话；`store.mjs` 冷开恢复补回 `codexChannel: 'exec'`；旧版非 `exec` 会话被拦截走 `borrowed_codex_thread_guard`；
   - **一键清理与下拉过滤**：验证 `verifyHiddenExecCodexThreadForCleanup`（在线证实 `source === 'exec'` + 无活跃回合放行删除/归档、基于服务端原始 `rpcMessage` 明确线程不存在记 `already_absent` 计清净、`-32601` 方法不存在 / 包装后的泛化错误 `RPC thread/read failed (-32603): file not found` / `active_turn` / 断连一律保留待重试、伪装 `source === 'vscode'` 永久保护）；`codexChannel` 贯通首清失败 → `cleanup-tasks` 持久化 → `retryCleanupTask`；受保护可见 AgY 主责会话（含**升级前无 `preserveVisiblePrimary` 的旧 D 换绑后首次清理**）被 `collectRunAutoCreatedSessions` 自动排除保护，而独立临时会话仍可正常清理；`listCodexSessions` 在超过 `limit` 条后台 `exec` 记录存在时仍先过滤再截断，保留真实交互式 Codex 对话。
2. **存量测试同步与全量回归**：
   - 同步为 `tests/audit-round9-fixes.test.mjs`（316-337 行）与 `tests/audit-round10-fixes.test.mjs`（74-153 行）中调用 `probeCodexTurnTerminalState` 的 mock client 补齐 `thread/read` 返回 `{ thread: { id, source: 'exec' } }`；并将 `tests/audit-round10-fixes.test.mjs:134` 附近“已知目标 `turnId` 遇后续新回合必须拒绝”的旧断言更新为契约一致的新行为（验证后续合法续评不影响已落盘 `turnId` 的原文恢复，同时保留未知 `turnId` 多候选、本回合内外来插话及 SHA-256 不符的拒绝断言）；
   - 更新或精简依赖旧版桌面可见 `app-server` 生产回合流模拟的过期用例，完整保留并回归全部核心安全不变量测试；
   - 运行 `npm run build:ui`、`npm run check`、`npm test` 全部通过且零污染真实目录；验收后按标准流程 `npm run deploy:local` 部署到本机生效。
