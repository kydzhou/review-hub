# AgY 插件工作区（双评审总控台 + 上下文总览）

本工作区统一维护两款跨项目通用的 Antigravity 插件：

- **`plugins/review-hub/`** — **双评审总控台（Review Hub v2.1）**：支持 AgY + Codex 与纯 AgY 自由阵容双盲评审、Codex 桌面可见与永久接管保护、自动原地格式催补与只读补回执、超阈暂停开关、安全恢复与一键清理。
- **`plugins/context-meter/`** — **上下文总览（Context Meter v1.0.1）**：轻量尾读秒开侧边栏容量卡片、全量对话总览与高水位回复提醒。

## 目录结构

- `plugins/review-hub/`：双评审总控台唯一源码、测试与预构建界面
- `plugins/context-meter/`：上下文总览唯一源码与预构建界面
- `docs/INSTALL-FOR-AGY.md`：给目标电脑 Antigravity 对话的对外安装包安装指南
- `docs/designs/`：架构设计规格文档
- `scripts/`：语法检查、本机插件同步部署与对外安装包一键打包脚本
- `dist/`：打包生成的对外安装包目录与压缩包（不入库）
- `_local/`：本地历史评审过程归档（不入库）

## 常用命令（Windows PowerShell 请用 `npm.cmd`）

```powershell
# 1. 全量脚本语法检查（覆盖两款插件与工作区脚本）
npm.cmd run check

# 2. 运行双评审总控台全套离线隔离测试（零污染真实状态目录）
npm.cmd test

# 3. 修改前端界面后重新构建两款插件的 ui/app.html
npm.cmd run build:ui

# 4. 将两款插件干净同步部署到本机 ~/.gemini/config/plugins/
npm.cmd run deploy:local

# 5. 一键执行隐私纯净检查并生成跨平台纯正斜杠对外安装包 ZIP（输出到 dist/）
npm.cmd run pack:release
```
