# Worktree Pool

Pool and reuse persistent Git worktrees in Paseo: keep checkouts and build caches on disk after archiving, and automatically assign or lease isolated worktrees on demand with safe return.

Solves slow cold rebuilds and runaway disk growth from throwaway worktrees, manual checkout collisions or lost uncommitted changes across parallel tasks, and idle worktrees sitting occupied during read-only discussion.

## Set up a project

Use Paseo 0.21.2 or later with Git on Windows, macOS, Linux or WSL. Use a Git project with at least one commit. No separate account or token is required.

1. Open Worktree Pool from the sidebar or Command Center and select a project.
2. Add a named worktree and enable the pool, or scan for existing linked worktrees and import the selected ones. Import also enables the pool. Drag worktrees to set priority and optionally choose a default base.
3. Keep Local for discussion. Select Worktree explicitly to use automatic assignment, pick a free worktree or bypass the pool. When full, assignment fails unless automatic expansion is enabled. Local and change-request checkouts skip the pool.

## From discussion to implementation

Local uses **zero worktrees from the pool**. On enabled projects the plugin asks interactive agents in the main checkout to keep research and planning read-only, including delegated work. This is a prompt guardrail, not a filesystem restriction. Providers must support appended instructions.

When you approve changes, stay in Local. The agent calls `worktree_pool_lease` and passes the returned `workspaceId` on every coding and review dispatch. The background workspace preserves the project subdirectory and stays out of the default workspace list. Repeated compatible requests reuse this chat’s lease. Other chats borrow separately. Use `allowMultiple: true` for parallel tasks in one chat.

After all work finishes, call `worktree_pool_release` with that ID. Return is blocked while agents initialize, run or await approval. On a clean return, auto-generated `wt/...` temporary branches whose commits are merged into the base branch are automatically pruned, while explicitly named or unmerged branches are preserved. The composer shows the borrowed name and build activity. Open it to inspect changes or return a worktree. You can also return it from the borrowed workspace or from the manager, even after closing the original chat.

Without a lease, the pill shows free capacity. Choose **New independent pool workspace** for a separate task or when tools are unavailable. If no worktree is free, check **Global settings** in the manager for automatic expansion, cleanup and language presets.

## Management

The workspace badge and composer pill show the worktree name and build activity. Open the pill for details and disk usage. Reopen pending work, stash and release it, or confirm discarding it. Unregistering preserves files. Physical removal deletes the checkout, including ignored files.

Automatic expansion and cleanup default to off. Expansion defaults to eight worktrees per project (zero means unlimited). On a clean return, automatic cleanup defaults to a threshold of 20 GB (20 GiB in bytes) of eligible caches in that worktree and a retention period of seven days. Manual cleanup can remove stale or all eligible caches. Both paths honor the language switches, all enabled by default. Only Git-ignored caches without tracked or visible changes qualify. Discovery goes four levels deep and skips dependencies, nested repositories and Python virtual environments.

- Rust requires a Cargo manifest or cache signature and covers `debug`, `release` and verified custom profiles (directories with `.fingerprint` plus `deps` or `incremental`). Stale cleanup removes old temporary entries, surplus/expired incremental hashes and older finalized sessions, stale unlinked test/example binaries, and unused duplicate `deps`/`build` hashes while keeping active dependencies (using file access and modification times). Full cleanup removes all `deps`, `build`, `examples`, `incremental` and `tmp` entries in those profiles while leaving non-profile subdirectories untouched.
- Node.js and TypeScript clean Next.js and Turbo caches by entry, keeping webpack packs together. Vite and Parcel caches are removed as whole directories.
- Python cleans entire pytest, mypy and Ruff cache directories, including self-ignored caches.

Detection of an active build stops cleanup, but some builds may go undetected. A recent descendant protects the entire unit during stale cleanup. Build detection also recognizes tools launched through Node, Bun and Python.

Windows estimates file sizes, counts hard links once per tree and skips symbolic links and junctions. Other hosts use `du`. Windows CIM lacks working directories, so build indicators rely on paths in command lines. Cleanup stops if the probe fails or a standalone compiler cannot be located.

## Permissions and data

The plugin runs with the daemon's permissions. It reads Git and Paseo state, measures disk use, manages branches and checkouts, and can delete eligible caches. By default it stores names, paths, notes and project settings in `~/.config/paseo-worktree-pool/registry.json`. Paseo stores global settings and can notify you of pending changes.

Build detection uses `/proc` on Linux and WSL, `ps` and `lsof` on macOS, and PowerShell with CIM on Windows. It checks candidate command lines and available working directories. It never reads `environ`. Connected clients receive pool state including paths, branches, workspace titles and build tool names.

The plugin has no external telemetry. Paseo can send appended instructions and agent tool results, including workspace IDs, paths and branches, to the configured model provider.

## Paseo 0.21.2 limits

- Native diffs for worktrees outside Paseo ownership use the repository default branch. The archive check uses the recorded base when available.
- The built-in agent MCP tool `create_workspace` bypasses the creation hook and pool assignment.
- Unarchive has no creation hook. Restoring a workspace can share a checkout. The next reconciliation counts all active owners. Refresh the manager to check.
- Lifecycle commands use `cmd.exe` on Windows and Bash elsewhere. Windows requires a drive path for these commands to avoid running in the wrong directory on UNC shares. For portable commands, call a shared Node.js script.
- Pooled worktrees run `worktree.setup` (on assignment/lease, bounded to 25 s within Paseo's 30 s creation hook limit) and `worktree.teardown` (when the last trusted owner archives) from `paseo.json`, falling back to the main checkout's `paseo.json` without copying untracked files. Auto-launched `worktree.terminals` in `paseo.json` are still not started automatically.
