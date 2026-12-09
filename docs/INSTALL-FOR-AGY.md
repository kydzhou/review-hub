# AgY 插件对外安装包 · 给 Antigravity 对话的安装指南

> **给用户的 1 句话用法**：克隆仓库（`git clone https://github.com/kydzhou/review-hub.git`）或解压发行包到目标电脑任意目录后，打开 Antigravity 对话，把目录路径发给它并说：
> **`请阅读 <仓库或解压目录>/docs/INSTALL-FOR-AGY.md（发行包根目录为 INSTALL-FOR-AGY.md），并按里面的步骤帮我安装 Review Hub 和 Context Meter 插件`**

---

## 本包包含内容（均已预构建 `ui/app.html` 与精确锁定 `package-lock.json`，跨平台通用、零硬编码个人路径）

1. **`plugins/review-hub/`（核心：双评审总控台 v2.1 · 静默后台与自由工作流版）**
   - **支持纯 AgY 与 AgY+Codex 自由混搭 + 客观风险分级 + 0-Token 送审前机检**：内置一键评审阵容切换（AgY+Codex、纯 AgY 双审、单 AgY 或自定义 3+ 评审）与 8 套工作流模板（含常规小功能省额度单 AgY 快审 `impl_quick_review` / `quick_single_review` 与「打样定调 → 人工确认 → 批量落地」模板）；**没有安装 Codex 也可纯 AgY 双审**。评审槽位默认自动拉齐至所选模型系列的最高思考强度；进入代码评审前默认自动探测 `package.json` 快检脚本（支持自定义命令或填 `off` 关闭）以 0 评审额度拦截低级报错；设计评审首轮额外开放非阻塞 `design_ideas` 思路献策，不计入 `issues` 也不触发额外复审。
   - **侧栏静默运行 + Codex 单槽位速度模式 + Option A 永久保护**：受管 Codex 统一通过官方 `codex exec` / `exec resume` 静默后台运行（不占 Codex 侧栏、自动压缩），支持按单个 Codex 槽位独立选择标准 / `Fast` / `Ultrafast` 速度模式（不修改全局 `config.toml`）；受管 AgY 评审与分离实施 A 自动归档不占侧栏，用户已有对话、可见设计/主责 D 及旧版桌面可见 Codex 对话按 Option A 永久保护。
   - **诚实权限边界与工作区门禁**：仅并行评审与人工闸门强制只读（且对只读 Codex 表面使用同启动参数执行完整 `config/read` 核验与 Fail-Closed 拦截）；设计对话 D、主责对话与实施对话 A 均为可写，可写阶段派发前强制要求明确的绝对工作区目录，老工单保留旧只读设置直到用户手动点击升级。
   - **紧凑阶段进度条 + 严密盲审 + 同阶段省额度复审 + 智能提示音**：单行紧凑大阶段进度条（如 `设计评审 → 设计 → 实施 → 实施评审 → 完成`）并支持随时展开调整步骤；同阶段复审默认自动跳过上一轮已干净通过的评委以节省额度（跨阶段、换新对话、中途拍板/直聊或强制重审时自动恢复全员复审）；参与对话卡片支持内置「💬 对话」随时查看记录或直发消息沟通；顶部一键切换「超阈停下压缩 / 自动压缩不停」（仅对侧栏可见的 AgY 主责 D 生效）及「🔇 / 🔔 智能提示音」（默认关闭，开启后已归档评审与自动流转中间轮静音，仅普通对话结束或需人工介入/结案时提示）；并行评审交卷前严格密封零泄密，格式缺失自动只读催补/补录。
   - **轻量热更新入口与安全恢复清理**：MCP Server 与后台 Sidecar 采用零依赖轻量常驻入口（`mcp-entry.mjs` / `orchestrator-entry.mjs`），后续增量更新无需反复重载插件；原子锁与持久化命令队列单点防复活与防并发覆盖；工单完成后支持一键「📦 归档收尾」，顶部「🧹 一键清理」即使 0 工单也可用，按预览显式勾选清单精准清理，失败自动落盘可一键重试。
2. **`plugins/context-meter/`（推荐配套：实时上下文容量监控）**
   - 128 KB 尾读秒开侧边栏监控卡 + 全量对话总览 + ≥75% / ≥90% 零 token 自动行内提醒（默认隐藏子代理）。

---

## 给 Antigravity (AgY) 对话的自动安装步骤

请按以下 6 步依次执行；每一步失败请如实向用户报告原因，不要跳过验证。

### 第 1 步：检查运行环境

- 检查 Node.js（需要 **Node.js ≥ 18**）与 `npm`：
  - Windows PowerShell 注意使用 `npm.cmd`（避免 `npm.ps1` 执行策略报错）。
  - macOS / Linux 直接使用 `npm`。
- 确认 Antigravity 用户插件目录存在（不存在则创建）：
  - Windows：`%USERPROFILE%\.gemini\config\plugins`
  - macOS / Linux：`~/.gemini/config/plugins`
- （可选）检查本机是否有 `codex`（PATH 中的 `codex`、Windows Store `OpenAI.Codex`、或 macOS `/Applications/Codex.app/Contents/Resources/codex`）。**如果没有安装 Codex 也完全不影响安装与使用**——在总控台把评审槽位都选 `AgY` 即可正常使用。

### 第 2 步：复制插件目录到 `~/.gemini/config/plugins/`

把本解压目录下的两个文件夹原样复制到 Antigravity 插件目录（如果目标目录已存在旧版，先询问用户是否覆盖）：

- `<解压目录>/plugins/review-hub` → `~/.gemini/config/plugins/review-hub`
- `<解压目录>/plugins/context-meter` → `~/.gemini/config/plugins/context-meter`（若用户只要 Review Hub，可跳过此项）

> 注意：两个插件的 `ui/app.html` 均已预构建完毕，**无需**运行 `build:ui` 或安装 `esbuild`。

### 第 3 步：安装精确锁定的精简运行时依赖（仅 `@modelcontextprotocol/sdk` 与 `zod`）

分别在已复制的插件目录使用 `npm ci --omit=dev` 按随包 `package-lock.json` 安装纯 JS 运行时依赖（不装 devDependencies）：

- Windows PowerShell：
  ```powershell
  Set-Location "$env:USERPROFILE\.gemini\config\plugins\review-hub"; npm.cmd ci --omit=dev
  Set-Location "$env:USERPROFILE\.gemini\config\plugins\context-meter"; npm.cmd ci --omit=dev
  ```
- macOS / Linux：
  ```bash
  (cd ~/.gemini/config/plugins/review-hub && npm ci --omit=dev)
  (cd ~/.gemini/config/plugins/context-meter && npm ci --omit=dev)
  ```

> 若公司内网使用私有 npm 镜像且锁文件源地址与内网策略冲突，可改用 `npm install --omit=dev`。

### 第 4 步：设置当前项目的默认工作区路径（可选同时配置项目编号）

写入 `~/.gemini/antigravity/review-hub-state/settings.json`（若目录不存在请先创建），将 `defaultWorkspace` 设为当前工作区的绝对路径（可选补充 `defaultProjectId` 以便宿主缓存仅含项目编号时自动绑定），例如：

```json
{
  "defaultWorkspace": "C:\\work\\your-project",
  "defaultProjectId": "<可选：当前项目的 projectId>"
}
```

这样总控台每次打开会自动扫描该项目的 `git diff` 与近期改动文档，无需修改插件源码。

### 第 5 步：启用 Review Hub 后台 Sidecar 编排器（一次性配置）

Antigravity 规定插件 Sidecar 默认关闭；只有启用 `review-hub/orchestrator` 后，总控台才能在后台调度 AgY（`agentapi`）与 Codex 对话。

1. 先检查当前项目的 `projectId`（可从 `~/.gemini/antigravity/context-meter-state/ls-cache.json`、Antigravity 项目配置或已有对话元数据中查看；若无法自动查到，请向用户说明如何查看或先留空询问用户）。
2. 向用户展示下面需要合并进 `~/.gemini/config/config.json` 的配置片段（**注意：不要直接覆盖用户原有的其他配置项，应由用户确认后安全合并，或请用户自行粘贴**）：

```json
{
  "sidecars": {
    "review-hub/orchestrator": {
      "enabled": true,
      "projectId": "<替换为当前项目的 projectId>"
    }
  }
}
```

### 第 6 步：运行本地验证并提示用户重载插件

1. 在 `~/.gemini/config/plugins/review-hub` 下运行全套离线隔离单测与语法检查：
   - Windows PowerShell：
     ```powershell
     Set-Location "$env:USERPROFILE\.gemini\config\plugins\review-hub"
     npm.cmd test
     node --check ./scripts/mcp-entry.mjs
     node --check ./scripts/mcp-server.mjs
     node --check ./scripts/orchestrator-entry.mjs
     node --check ./scripts/orchestrator.mjs
     ```
   - macOS / Linux：
     ```bash
     cd ~/.gemini/config/plugins/review-hub
     npm test
     node --check ./scripts/mcp-entry.mjs
     node --check ./scripts/mcp-server.mjs
     node --check ./scripts/orchestrator-entry.mjs
     node --check ./scripts/orchestrator.mjs
     ```
   - 预期结果：**全部离线隔离测试通过（当前 197 项），零失败、零报错**。
2. 若安装了 `context-meter`，同步检查：
   ```bash
   node --check ~/.gemini/config/plugins/context-meter/scripts/mcp-server.mjs
   node --check ~/.gemini/config/plugins/context-meter/scripts/hook-tracker.mjs
   ```
3. 提醒用户完成最后一步：
   - 打开 Antigravity 左侧 **Plugins** → 确认 **双评审总控台**（与 **Context Meter**）已开启；
   - 重启一次 Antigravity 桌面端（或关闭再重新开启插件），让 MCP Server、只读 Agent（`readonly-reviewer`）与 Sidecar 编排器生效；
   - 生效后检查 `~/.gemini/antigravity/review-hub-state/heartbeat.json` 是否已生成（或打开 **双评审总控台** 看顶部显示绿色「后台就绪」）。

---

## 安装完成后的日常用法

- **对话自主搭工作流**：在设计/开发对话里聊完后，直接说「根据当前改动，在双评审总控台帮我搭一个工作流草案」，对话会自动探测实时上下文水位与改动文档，生成待启动草案等你点「▶ 启动工作流」。
- **纯 AgY 双审（无 Codex 环境）**：如果公司电脑没装 Codex，建工单时把「评审 1」和「评审 2」都选 `AgY`（可混搭不同模型如 Gemini + Claude）即可正常并行盲审。
- **实时上下文监控**：点击对话右侧边栏 `+` → **Plugins** → **上下文监控**（可右键 Pin Tab 固定）。
