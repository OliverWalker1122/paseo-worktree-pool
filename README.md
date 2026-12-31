# Worktree Pool

English | [简体中文](./README.zh-CN.md)

[![CI](https://github.com/OliverWalker1122/paseo-worktree-pool/actions/workflows/ci.yml/badge.svg)](https://github.com/OliverWalker1122/paseo-worktree-pool/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.18.0-brightgreen.svg)](./package.json)
[![Paseo](https://img.shields.io/badge/paseo-%3E%3D0.21.2-informational)](https://paseo.sh)

Pool and reuse persistent Git worktrees in [Paseo](https://paseo.sh): keep checkouts and build caches on disk after archiving, and automatically assign or lease isolated worktrees on demand with safe return.

Solves slow cold rebuilds and runaway disk growth from throwaway worktrees, manual checkout collisions or lost uncommitted changes across parallel tasks, and idle worktrees sitting occupied during read-only discussion.

![Worktree Pool with one checkout building, one free, one awaiting review and one missing, totaling 17.5 GiB on disk](./assets/worktree-pool-en.png)

The manager above uses sample data. Each bar segment represents one worktree. Disk usage is measured separately.

## Get started

Use Git on a plugin-enabled Windows, macOS, Linux or WSL host. Install separately on each host. A local WSL directory belongs to the WSL host. Both the daemon and the app need Paseo 0.21.2 or later. The plugin needs no separate account or token. Review [what it can access](#permissions-and-data) before installing trusted code on your host.

```bash
paseo plugin add git:OliverWalker1122/paseo-worktree-pool
```

1. Open **Worktree Pool** from the sidebar or Command Center. Select a Git project with at least one commit.
2. Choose **New worktree** and enable the pool, or choose **Import existing** to register selected linked worktrees and enable the pool. New worktrees default to `.worktrees/` under the repository root.
3. Drag worktrees into priority order. Set a default base in **Project settings** if needed.

## From discussion to development

**Stay in the same chat.** Use Local in the main checkout for research and planning. It occupies **zero pooled worktrees**. On enabled projects, compatible interactive agents receive a read-only instruction. This depends on provider support and does not restrict filesystem permissions.

1. Once you approve implementation, the agent calls `worktree_pool_lease` with a task title and optional branch. The background workspace preserves the project subdirectory and stays out of the default workspace list.
2. The agent passes the returned `workspaceId` on every coding and review dispatch. Your conversation stays in Local. Repeated compatible requests reuse its lease. Other chats borrow separately. Use `allowMultiple: true` for parallel tasks in one chat.
3. After the work is complete, the agent calls `worktree_pool_release` with that ID. Return is blocked while agents initialize, run or await approval. You can inspect changes or return the lease from the composer or manager.

**Start a separate task.** Choose **New independent pool workspace** above the composer if you prefer a separate conversation or your provider lacks the tools. In New workspace, select Worktree to use automatic assignment, choose a free worktree or bypass the pool. Local and change-request checkouts skip assignment.

### What happens on archive?

After the last owner archives, the plugin runs any `worktree.teardown` commands from `paseo.json` (for trusted checkouts), then inspects Git state. A clean worktree with a valid base returns to detached HEAD, and auto-generated `wt/...` branches already merged into the base are pruned automatically (explicitly named and unmerged or pushed-only branches stay). Uncommitted files or unmerged commits can leave it pending. Open it to finish, stash changes or keep the branch and release as appropriate. Discarding changes requires confirmation. Removing a registration keeps the files. **Deleting the physical worktree also deletes ignored files.**

## Capacity and cache cleanup

Open **Global settings** in the manager. Automatic expansion and cleanup both default to off. If the pool is full, automatic assignment fails unless expansion is enabled and within its limit. The default limit is 8 worktrees per project (0 means unlimited).

On a clean return, optional cleanup checks the combined size of eligible caches in that worktree. The default trigger is 20 GB (20 GiB in bytes), with a 7-day retention period. This differs from the manager's total for entire checkouts. Manual cleanup can target stale entries or all eligible caches.

| Preset               | What cleanup covers                                                                                                                                                                                                                                |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rust                 | Cargo `tmp/`, `incremental/`, `deps/`, `build/` and `examples/` across `debug`, `release` and custom profiles. Stale cleanup keeps active dependencies and newest incremental caches while removing old test binaries and unused duplicate hashes. |
| Node.js & TypeScript | Next.js and Turbo cache entries, keeping webpack packs together. Vite and Parcel caches are treated as whole directories.                                                                                                                          |
| Python               | Entire pytest, mypy and Ruff cache directories.                                                                                                                                                                                                    |

All three presets start enabled and apply to both cleanup modes. Discovery searches up to four levels deep, skipping dependencies, nested repositories and virtual environments. Cleanup skips caches with tracked files or Git-visible changes, requires Git ignore rules and stops on a detected build. A recent descendant protects its whole cleanup unit in stale mode. Build detection is best effort.

Windows estimates file sizes, counts hard links once per tree and skips symbolic links and junctions. Other hosts use `du`. Windows CIM lacks working directories, so build indicators rely on paths in command lines. Cleanup stops if the probe fails or a standalone compiler cannot be located.

## Permissions and data

- Paseo plugins run as trusted code. The daemon reads workspace and Git state, runs local Git commands, measures disk use and can change branches, create or remove checkouts and delete eligible cache files. It can add `/.worktrees/` to Git's local exclude file.
- The default registry at `~/.config/paseo-worktree-pool/registry.json` stores project settings, worktree names, paths and notes. Paseo stores host settings. Connected clients receive pool state, including paths, branches and workspace titles. Paseo can notify you of pending changes.
- Build detection uses `/proc` on Linux and WSL, `ps` and `lsof` on macOS, and PowerShell with CIM on Windows. It checks candidate command lines and available working directories. It never reads `environ`. Clients receive build status and tool names.
- The plugin has no external telemetry. Paseo can send appended instructions and agent tool results, including workspace IDs, paths and branches, to the configured model provider.

## Paseo 0.21.2 limits

- Native diffs for worktrees outside Paseo ownership use the repository default branch. Archive checks use the recorded base when available.
- The built-in agent MCP tool `create_workspace` bypasses the pool's creation hook.
- Unarchiving skips that hook too. Restored workspaces can share a checkout. Refresh the manager to check active owners.
- Lifecycle commands use `cmd.exe` on Windows and Bash elsewhere. Windows requires a drive path for these commands to avoid running in the wrong directory on UNC shares. For portable commands, call a shared Node.js script.
- Pooled worktrees run `worktree.setup` (on assignment/lease, capped at 25 s to fit Paseo's 30 s creation hook limit) and `worktree.teardown` (when the last trusted owner archives) from `paseo.json`, falling back to the main checkout's `paseo.json` without copying untracked files. Auto-launched `worktree.terminals` in `paseo.json` are still not started automatically.

## Development

Use Node.js 22.18.0 or later with Git. Run these offline checks after installing dependencies.

```bash
npm ci
npm run check
```

See [Contributing](./CONTRIBUTING.md) for local installation and live test precautions, [Security](./SECURITY.md) for private reports and the [changelog](./CHANGELOG.md) for release notes.

## License

[MIT](./LICENSE) © 2026 OliverWalker1122
