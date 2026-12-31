# Changelog

## [0.1.3] - 2026-12-31

- 将客户端和服务端对开发依赖 `@getpaseo/client` 的类型引用改为从插件 SDK（`@getpaseo/plugin/client` 与 `@getpaseo/plugin/server`）推导，修复无 `node_modules` 的干净目录、Git 来源和商店安装在 Paseo 0.23+ 下编译失败的问题。
- 升级 `scripts/check.mjs` 静态审计，拦截运行时源码中的非白名单外部依赖导入，并跳过本地 `.worktrees/` 目录。

## [0.1.2] - 2026-12-31

- 支持 Windows 原生 Git 路径、文件大小统计和 `cmd.exe` 启动及收尾命令。Windows 与 WSL 需要分别安装插件。
- Windows 通过 PowerShell 和 CIM 检测构建，macOS 使用 `ps` 和 `lsof`。Linux 与 WSL 继续使用 `/proc`，并能识别进程名为 `MainThread` 的 Node.js 构建。
- 构建检测失败或无法确定独立编译命令的工作目录时，保留缓存。新增 Windows 和 macOS 持续集成检查。

## [0.1.1] - 2026-12-18

- Automatically reconnect the `poolWatch` live subscription after host disconnects and offer manual reconnect from the manager screen.
- Tolerate unremovable empty directories during discard-and-release and publish watch refreshes even when a mutation fails.
- Simplified the local main-checkout guard prompt and lease/release tool descriptions: removed stale occupancy wording and extra approval friction, clarified both direct path edits and passing `workspaceId` to every subagent working on the task, kept minimal required call signatures (`worktree_pool_lease({ title })`, `worktree_pool_release({ workspaceId })`), and aligned release wording with merge checks.

### 中文摘要

- 宿主机断连后自动重连 `poolWatch` 实时订阅，并在管理页提供手动重连入口。
- 丢弃并释放脏工作树时容错无法移除的空目录，且在写操作失败时仍刷新实时监听状态。
- 精简主目录只读守卫提示词与租约工具描述：移除静态占位文案与多余审批摩擦，明确支持直接在租用路径修改或向该任务的全部子会话传递 `workspaceId`，保留最小必填调用签名并对齐合并检查语义。

## [0.1.0] - 2026-12-15

Initial release of Worktree Pool for Paseo 0.21.2 and later.

- Create, import and prioritize persistent Git worktrees. Keep checkouts and build caches when workspaces are archived.
- Borrow a background workspace from a Local chat or start an independent task. Review pending changes before reuse.
- Track occupancy, build activity and disk usage. Configure optional expansion and cleanup for Rust, Node.js, TypeScript and Python projects.

### 中文摘要

首版支持创建、导入、排序和复用常驻 Git 工作树。可从 Local 原对话借用后台工作区，也可新建独立工作区。归档后保留检出目录和构建缓存，有改动时可继续处理。管理页显示容量、构建状态和磁盘占用，自动扩容与多语言缓存清理默认关闭。
