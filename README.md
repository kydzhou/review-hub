# Review Hub — Antigravity 双评审总控台 & 上下文总览插件集

面向 **Antigravity (AgY)** 的跨项目通用插件工作区，包含两款独立可插拔的实用插件：

- **`plugins/review-hub/`（v2.1.0）— 双评审总控台**：把「设计评审 → 独立裁决 → 实施落地 → 代码双盲评审 → 自动返修 → 结案汇报」串成可控流水线，支持 **AgY + Codex 混搭** 或 **无 Codex 纯 AgY** 运行。
- **`plugins/context-meter/`（v1.2.0）— Context Meter 上下文总览**：128 KB 尾读秒开侧边栏容量卡片、全量对话总览，达到 75% / 90% 时行内零 Token 自动提醒（默认隐藏子代理）。

---

## 核心特性

- **自由评审阵容 + 分层省额度**
  - 支持 AgY + Codex 双盲、纯 AgY 跨模型双盲、单 AgY 快审或自定义 3+ 评委；**未安装 Codex 也可完整使用**。
  - **客观改动风险评估**：基于 `git diff` 与静态 AST 耦合影响面自动分级——命中横切枢纽、多域联动或高危核心路径时强制建议双盲重审；小范围局部改动推荐单 AgY 快审预设（`quick_single_review`，0 Codex 消耗）。
  - **同阶段复审自动省额度**：上一轮已干净通过的评委在同阶段复审时默认自动沿用通过结论、跳过重复派发；跨阶段、换新对话、中途拍板或直聊后自动恢复全员复审。
- **送审前 0-Token 本地机检闸门（默认智能开启）**
  - 进入代码评审前自动在工作区本地执行快检命令：未手动配置时自动探测 `package.json` 的 `check` → `typecheck` → `lint`；也支持在 `⚙ 更多` 按项目自定义（如 `pytest -q --tb=short`）或填 `off` 关闭。
  - 机检挂掉时 **0 消耗评委额度**，直接退回实施方修复（不占用评审轮次与打回上限）；也支持单次跳过直接送审。
- **反凑数评审纪律 + 设计评审首轮灵感献策**
  - **可靠性拦车不凑数**：明确无硬伤直接 `pass` 且 `issues: []` 是最高质量；P0/P1 阻塞项必须写清正常使用触发路径，写不出的归为非阻塞 `P2` 备忘并在前端默认折叠，绝不把通过带 P2 标成黄牌告警。
  - **设计评审首轮补充思路（`design_ideas`）**：仅在设计评审第 1 轮额外开放 0～3 条非阻塞设计思路，独立于 `issues`、不影响通过判定也不拉新复审，自动透传给设计主责 D、人工闸门预览与结案审计摘要。
- **侧栏静默后台 + 严格安全底线**
  - 受管 Codex 走官方 `codex exec` / `exec resume` 静默后台通道（不占桌面侧栏、支持单槽位 `Fast` / `Ultrafast` 速度档位）；受管 AgY 评审与分离实施 A 自动归档隐藏，仅侧栏可见的主责对话 D 适用超阈手动压缩提醒（且最后一步轻量结案不误停）。
  - **诚实权限与零泄密盲审**：仅并行评审与人工闸门强制只读（Codex 只读回合派发前经 `config/read` 全量核验并 Fail-Closed）；并行评审交卷前严格隔离密封；用户已有对话与旧版桌面 Codex 对话按 Option A 永久保护。
- **内置直聊 + 轻量热更新 + 安全清理**
  - 参与对话卡片自带 **「💬 对话」**，随时查看历史记录或直接向指定槽位发消息纠偏。
  - 零依赖轻量常驻入口（`mcp-entry.mjs` / `orchestrator-entry.mjs`），后续增量更新在空闲时自动平滑热替换，无需反复重载插件。
  - 完成后自动落盘 0-Token `closing-audit-summary.md`；支持一键归档收尾与精细预览清理。

---

## 内置 8 套工作流预设

| 预设 ID | 适用场景 | 流水线概要 |
| --- | --- | --- |
| `design_led_full` | 高危架构 / 核心状态改动 | 设计双审 → D 修稿(↺) → D 定稿交 A → A 落地 → 代码双审 → D 定调给 A(↺) → 回 D 结案 |
| `design_ready_impl` | 设计已定稿，直接开工 | A 落地 → 代码双审 → D 定调给 A(↺) → 回 D 结案 |
| `d_triage_code_review` | 代码已写好，D 统筹 A 返修 | 代码双审 → D 评估定调 → A 改码(↺) → 回 D 结案 |
| `fast_code_review` | 中等改动，单对话不分离 D/A | 代码双审 → 本对话核实改码(↺) → 大白话结案 |
| `impl_quick_review` | 常规小功能（未写代码 · 省额度） | 落地实现 → 自动机检 → 单 AgY 快审（0 Codex，上限 2 轮）→ 修真缺陷(↺) → 大白话结案 |
| `quick_single_review` | 常规小改动（已有代码 · 省额度） | 自动机检 → 单 AgY 快审（0 Codex，上限 2 轮）→ 本对话核实修复(↺) → 大白话结案 |
| `prose_dual_review` | 文档 / 文案专项审校 | 文档双审（不跑代码耦合）→ 主责修订(↺) → 大白话结案 |
| `sample_gated_batch` | 批量文案 / 体验打样 | 方案与样张双审 → D 修稿出样张(↺) → 人工确认闸门 → A 批量落地 → 成品双审(↺) → 回 D 结案 |

---

## 快速安装

> 运行环境要求：**Node.js ≥ 18**、已安装 Antigravity；Codex CLI 为**可选项**（未安装时可直接走纯 AgY 模式）。
> 两个插件的 `ui/app.html` 均已预构建并包含锁文件 `package-lock.json`，开箱即用。

### 方式一：交给 Antigravity 自动安装（推荐，最省心）

先拉取仓库到本机任意目录，然后在 Antigravity 对话里直接发一句：

```text
请先执行 git clone https://github.com/kydzhou/review-hub.git 到本机目录，然后阅读其中的 docs/INSTALL-FOR-AGY.md，按步骤帮我安装 Review Hub 和 Context Meter 插件。
```

### 方式二：命令行手动安装

#### 1. 克隆并同步到 Antigravity 插件目录

- **Windows PowerShell**（注意使用 `npm.cmd` 避免执行策略报错）：
  ```powershell
  git clone https://github.com/kydzhou/review-hub.git
  Set-Location .\review-hub
  npm.cmd run deploy:local
  Set-Location "$env:USERPROFILE\.gemini\config\plugins\review-hub"; npm.cmd ci --omit=dev
  Set-Location "$env:USERPROFILE\.gemini\config\plugins\context-meter"; npm.cmd ci --omit=dev
  ```
- **macOS / Linux**：
  ```bash
  git clone https://github.com/kydzhou/review-hub.git
  cd review-hub
  npm run deploy:local
  (cd ~/.gemini/config/plugins/review-hub && npm ci --omit=dev)
  (cd ~/.gemini/config/plugins/context-meter && npm ci --omit=dev)
  ```

#### 2. 启用后台 Sidecar 编排器（一次性配置）

将下面片段**合并**进 `~/.gemini/config/config.json`（保留你原有的其他配置项）：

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

#### 3. 生效与日常升级

- **首次安装**：在 Antigravity 左侧 **Plugins** 确认启用 **双评审总控台**（与 **Context Meter**），重启或重载一次插件即可；看到总控台顶部显示绿色 **「后台就绪」** 即安装成功。
- **后续升级（免重载）**：
  ```powershell
  # 在仓库目录拉取最新代码并同步（空闲时自动平滑热更新）
  git pull
  npm.cmd run deploy:local   # macOS / Linux 用 npm run deploy:local
  ```

更详细的逐项安装与排查步骤请见 [docs/INSTALL-FOR-AGY.md](docs/INSTALL-FOR-AGY.md)。

---

## 日常使用速览

1. **让对话自动搭草案**：在你的设计或开发对话里直接说「根据当前改动，在双评审总控台帮我搭一个工作流草案」，对话会自动探测改动影响面与风险等级并生成草案，核对后点 **「▶ 启动工作流」**。
2. **按项目配本地机检**：带 `package.json` 快检脚本的项目默认自动开启；Python 或自定义项目在工单右上角 **「⚙ 更多」** 填一次命令（如 `pytest -q --tb=short`）并点「保存机检」即可按项目持久生效（填 `off` 关闭）。
3. **打开上下文监控**：在对话右侧边栏点 `+` → **Plugins** → **Context Meter**（可 Pin Tab 常驻）。

---

## 仓库结构与开发命令

```text
.
├── plugins/
│   ├── review-hub/        # 双评审总控台源码、预构建 UI 与 197 项离线隔离测试
│   └── context-meter/     # Context Meter 源码与预构建 UI
├── scripts/               # 语法校验、本机同步部署、UI 构建与对外安装包打包脚本
├── docs/
│   ├── INSTALL-FOR-AGY.md # 给 Antigravity 自动安装/排障指南
│   └── designs/           # 架构演进与设计规格文档
└── AGENTS.md              # 本仓库协作红线与发版约定
```

常用开发与自检命令（Windows PowerShell 请使用 `npm.cmd`）：

```powershell
npm.cmd run check          # 全仓脚本语法检查（115 个模块）
npm.cmd test               # 双评审总控台全套离线隔离测试（197 项，零污染真实状态目录）
npm.cmd run build:ui       # 修改 ui-src/ 后重建两款插件的 ui/app.html
npm.cmd run deploy:local   # 同步部署到 ~/.gemini/config/plugins/ 并写入热更新印记
npm.cmd run pack:release   # （可选）执行纯净检查并生成跨平台单文件离线 ZIP（输出到 dist/）
```
