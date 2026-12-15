import { basename, dirname, join, relative } from "node:path";
import { realpath } from "node:fs/promises";
import type {
  PluginHookRequests,
  PluginHookWorkspace,
  PluginNotifications,
} from "@getpaseo/plugin/server";
import type { GlobalSettings } from "../shared/settings";
import type {
  PoolEntryRecord,
  PoolDto,
  PoolLastOwner,
  ProjectPoolConfig,
} from "../shared/contracts";
import { messages } from "../shared/i18n";
import {
  addPools,
  checkoutPool,
  commit,
  detach,
  exists,
  idleBase,
  inside,
  pruneMergedBranch,
  requiredBase,
  rollbackCheckout,
  worktrees,
} from "./git-ops";
import { leaseTools } from "./lease-tools";
import { locate, type Paseo } from "./paseo-queries";
import { Reconciler } from "./reconciler";
import { cleanArtifacts, eligibleCacheBytes } from "./artifact-cleaner";
import {
  allocateWorktreePort,
  DEFAULT_SETUP_TIMEOUT_MS,
  readWorktreeLifecycle,
  runWorktreeLifecycleCommands,
} from "./worktree-lifecycle";

export function metadata(root: string, pool: PoolEntryRecord) {
  return {
    "worktreePool.poolId": pool.id,
    "worktreePool.poolName": pool.name,
    "worktreePool.poolPath": pool.path,
    "worktreePool.repoRoot": root,
  };
}
function describe(p: PoolDto) {
  return [
    p.name,
    p.status,
    ...p.ownerWorkspaces.map((w) => w.title),
    p.dirtyFileCount + " files",
    p.unmergedCount + " unmerged",
  ].join(" ");
}
const guard =
  "Worktree Pool · This local main checkout is read-only (0 pool worktrees occupied). Answer questions, read files, plan, and run read-only research or ops checks freely. Never create, edit or delete repository files here. Never dispatch write-capable agents in this main workspace.";
export class Hooks {
  private readonly tools;
  private readonly settledEffects = new Set<string>();
  private readonly settledTeardowns = new Set<string>();
  private readonly inflightSettlements = new Map<
    string,
    Promise<PoolDto | undefined>
  >();
  private readonly cleanWatermarks = new Map<
    string,
    { key: string; bytes: number; at: number }
  >();
  constructor(
    private core: Reconciler,
    private settings: () => Promise<GlobalSettings>,
    private notify: PluginNotifications,
    private changed: () => void,
    private setupTimeoutMs = DEFAULT_SETUP_TIMEOUT_MS,
  ) {
    this.tools = leaseTools(core, this);
  }
  private remember(set: Set<string>, key: string) {
    set.add(key);
    if (set.size > 512) set.delete(set.values().next().value!);
  }
  async openAgent(
    request: PluginHookRequests["agent.open.before"],
    paseo: Paseo,
  ) {
    try {
      const { purpose, background, labels, metadata, capabilities } = request;
      if (
        purpose !== "interactive" ||
        background ||
        labels?.["paseo.parent-agent-id"]?.trim()
      )
        return;
      // Metadata writes wait for open to finish, so never await them here.
      const setTool = (value: boolean | null) => {
        if (metadata?.["worktreePool.leaseTools"] !== (value ?? undefined))
          void paseo.agents
            .ref(request.agentId)
            .setMetadata({ "worktreePool.leaseTools": value })
            .catch(() => {});
      };
      const enabled = (await this.core.store.list()).filter((c) => c.enabled);
      if (!enabled.length) return setTool(null);
      const cwd = await realpath(request.cwd);
      const config = enabled
        .filter((c) => inside(c.repoRoot, cwd))
        .sort((a, b) => b.repoRoot.length - a.repoRoot.length)[0];
      if (!config || config.pools.some((p) => inside(p.path, cwd)))
        return setTool(null);
      for (
        let dir = cwd;
        dir !== config.repoRoot && inside(config.repoRoot, dir);
        dir = dirname(dir)
      ) {
        if (await exists(join(dir, ".git"))) return setTool(null);
      }
      const allowedTools = capabilities.tools
        ? this.tools.filter(
            (tool) => !capabilities.disabledTools.includes(tool.name),
          )
        : [];
      setTool(allowedTools.length > 0);
      if (!allowedTools.length && !capabilities.appendSystemPrompt) return;
      const prompt =
        guard +
        (allowedTools.length === this.tools.length
          ? " When the user approves code changes, stay in this conversation: call worktree_pool_lease({ title, branchName?, baseBranch?, preferredPoolId?, allowMultiple? }) (title is a required short task title, up to 120 chars; returns { workspaceId, poolId, poolName, path, branch, reused }) to borrow a background pooled workspace, pass that exact workspaceId on every coding or review subagent dispatch, keep holding that workspaceId across follow-up edits or while waiting for commit/merge approval, and call worktree_pool_release({ workspaceId }) only after changes are committed/merged or the task is finished (pass allowDirty: true only to hand off uncommitted/unmerged changes for manual handling)."
          : " For implementation, use the Worktree Pool button above the composer to create an independent pool workspace.");
      const prompts = request.appendSystemPrompt ?? [];
      return {
        ...request,
        ...(capabilities.appendSystemPrompt && !prompts.includes(prompt)
          ? { appendSystemPrompt: [...prompts, prompt] }
          : {}),
        tools: allowedTools,
      };
    } catch {
      console.warn("[worktree-pool] agent.open.before skipped");
      return;
    }
  }

  async before(
    request: PluginHookRequests["workspace.create.before"],
    paseo: Paseo,
    signal?: AbortSignal,
  ) {
    const { source, metadata: meta } = request;
    function checkCancelled() {
      if (signal?.aborted)
        throw "reason" in signal
          ? signal.reason
          : Error("Workspace creation aborted");
    }
    const leased = typeof meta?.["worktreePool.leasedByAgentId"] === "string";
    if (
      source.kind !== "worktree" ||
      meta?.["worktreePool.bypass"] === true ||
      source.checkoutSource !== undefined ||
      source.githubPrNumber !== undefined
    ) {
      if (leased) throw Error("Invalid lease source");
      return;
    }
    const { store, mutex, claims } = this.core;
    if (!leased && !(await store.list()).some((p) => p.enabled)) return;
    const location = await locate(paseo, source);
    if (!location?.projectId) {
      if (leased) throw Error("Unknown Git project");
      return;
    }
    if (leased && location.sourceRoot !== location.repoRoot)
      throw Error("Leasing requires the main checkout");
    const { repoRoot, sourceRoot, cwd, projectId } = location;
    const reserved = await mutex.runExclusive(repoRoot, async () => {
      checkCancelled();
      const config = await store.get(repoRoot);
      if (!config.enabled) {
        if (leased)
          throw Error("Worktree pool is not enabled for this project");
        return null;
      }
      const base = await requiredBase(config);
      const preferred = meta?.["worktreePool.preferredPoolId"];
      const pools = await this.core.reconcile(paseo, config, {
        base,
        firstFree: true,
        only: typeof preferred === "string" ? preferred : undefined,
      });
      let pool: PoolEntryRecord | undefined = pools.find(
        (p) => p.status === "free",
      );
      const expanding = !pool;
      if (!pool) {
        if (preferred) {
          const all = await this.core.reconcile(paseo, config, { base });
          const free = all.filter((p) => p.status === "free");
          const hint = free.length
            ? " (free alternatives: " +
              free.map((p) => `${p.name} [${p.id}]`).join(", ") +
              "; omit preferredPoolId to auto-assign)"
            : " (no other free worktrees)";
          throw Error(
            "Preferred worktree unavailable: " +
              (pools.map(describe).join(", ") || "unknown") +
              hint,
          );
        }
        const policy = await this.settings();
        if (
          !policy.autoCreateOnFull ||
          (policy.autoCreateMaxPools &&
            config.pools.length >= policy.autoCreateMaxPools)
        )
          throw Error("Pool full: " + pools.map(describe).join(", "));
        const trees = await worktrees(repoRoot);
        for (let n = 1; ; n++) {
          const name = "worktree" + n,
            path = join(repoRoot, ".worktrees", name);
          if (
            config.pools.some((p) => p.name === name || p.path === path) ||
            trees.some((t) => t.path === path) ||
            (await exists(path))
          )
            continue;
          checkCancelled();
          await addPools(config, [{ name }], () => store.save(config));
          pool = config.pools.at(-1)!;
          break;
        }
      }
      let token: string | undefined;
      try {
        checkCancelled();
        const checked = await checkoutPool(
          pool,
          source,
          base,
          relative(sourceRoot, cwd),
          (path, branch, effective, outcome) => {
            checkCancelled();
            token = claims.acquire(pool.id);
            this.changed();
            return {
              pool,
              idle: base,
              branch,
              created: outcome.created,
              start: outcome.start,
              token,
              request: {
                ...request,
                source: { kind: "directory" as const, path, projectId },
                metadata: {
                  ...meta,
                  ...metadata(repoRoot, pool),
                  "worktreePool.baseRef": effective,
                  "worktreePool.branch": branch,
                  ...(outcome.autoBranch
                    ? { "worktreePool.autoBranch": true }
                    : {}),
                  "worktreePool.claimToken": token,
                },
              },
            };
          },
        );
        const stored = config.pools.find((p) => p.id === pool.id);
        if (stored?.lastOwner) {
          delete stored.lastOwner;
          await store.save(config).catch(() => {});
        }
        return checked;
      } catch (e) {
        claims.release(pool.id, token);
        if (expanding) this.changed();
        throw e;
      }
    });
    if (!reserved) return;
    try {
      checkCancelled();
      const lifecycle = await readWorktreeLifecycle(
        reserved.pool.path,
        repoRoot,
      );
      if (lifecycle.setup.length) {
        const port = await allocateWorktreePort();
        await runWorktreeLifecycleCommands(lifecycle.setup, {
          kind: "setup",
          repoRoot,
          worktreePath: reserved.pool.path,
          branch: reserved.branch,
          port,
          timeoutMs: this.setupTimeoutMs,
          signal,
        });
        checkCancelled();
        return {
          ...reserved.request,
          metadata: {
            ...reserved.request.metadata,
            "worktreePool.port": port,
          },
        };
      }
      return reserved.request;
    } catch (e) {
      await mutex.runExclusive(repoRoot, async () => {
        await rollbackCheckout(
          reserved.pool.path,
          reserved.idle,
          reserved.created,
          reserved.start,
        );
        claims.release(reserved.pool.id, reserved.token);
      });
      this.changed();
      throw e;
    }
  }
  private async match(w: Pick<PluginHookWorkspace, "cwd">, poolId?: unknown) {
    const configs = await this.core.store.list();
    if (!configs.length) return;
    const path = await realpath(w.cwd).catch(() => w.cwd);
    for (const config of configs) {
      const pool = config.pools.find(
        (p) => inside(p.path, path) && (!poolId || p.id === poolId),
      );
      if (pool) return { root: config.repoRoot, id: pool.id };
    }
  }
  async created(w: PluginHookWorkspace, paseo: Paseo) {
    const match = await this.match(w);
    if (!match) return;
    const { root, id } = match;
    const pool = await this.core.mutex.runExclusive(root, async () => {
      const record = (await this.core.store.get(root)).pools.find(
        (p) => p.id === id,
      );
      this.core.claims.release(id, w.metadata["worktreePool.claimToken"]);
      return record;
    });
    this.changed();
    if (pool && w.metadata["worktreePool.poolId"] !== id)
      await paseo.workspaces.ref(w.id).setMetadata(metadata(root, pool));
  }
  async archived(w: PluginHookWorkspace, paseo: Paseo) {
    await this.settleArchivedWorkspace(w, paseo);
  }
  async settleArchivedWorkspace(
    w: Pick<PluginHookWorkspace, "id" | "cwd" | "metadata"> & {
      name?: string | null;
      untrusted?: boolean;
    },
    paseo: Paseo,
  ) {
    const match = await this.match(w, w.metadata["worktreePool.poolId"]);
    if (!match) return;
    const inflightKey = match.id + ":" + w.id;
    const existing = this.inflightSettlements.get(inflightKey);
    if (existing) return existing;
    const task = this.runSettlement(w, paseo, match).finally(() => {
      if (this.inflightSettlements.get(inflightKey) === task)
        this.inflightSettlements.delete(inflightKey);
    });
    this.inflightSettlements.set(inflightKey, task);
    return task;
  }
  private async resolveLastOwner(
    w: Pick<PluginHookWorkspace, "metadata"> & { name?: string | null },
    entry: PoolEntryRecord | undefined,
    poolBranch: string | null,
    paseo: Paseo,
  ): Promise<PoolLastOwner | undefined> {
    const text = (value: unknown) =>
      typeof value === "string" ? value.trim() : "";
    const leaseTitle = text(w.metadata["worktreePool.leaseTitle"]);
    const wsName = text(w.name);
    const sourceWorkspaceId = text(
      w.metadata["worktreePool.leasedByWorkspaceId"],
    );
    const sourceAgentId = text(w.metadata["worktreePool.leasedByAgentId"]);
    let sourceTitle = text(w.metadata["worktreePool.leasedByWorkspaceTitle"]);
    if (
      !sourceTitle &&
      sourceWorkspaceId &&
      typeof paseo.workspaces?.ref === "function"
    ) {
      const origin = await paseo.workspaces
        .ref(sourceWorkspaceId)
        .refresh()
        .catch(() => null);
      sourceTitle = text(origin?.title ?? origin?.name);
    }
    const archivedAt = new Date().toISOString();
    // Reopening a dirty worktree and re-archiving it should keep the original task context.
    if (
      !leaseTitle &&
      !sourceWorkspaceId &&
      entry?.lastOwner &&
      (!wsName || wsName === poolBranch)
    )
      return { ...entry.lastOwner, archivedAt };
    const title = leaseTitle || wsName || sourceTitle;
    if (!title) return entry?.lastOwner;
    return {
      title,
      ...(sourceTitle && sourceTitle !== title ? { sourceTitle } : {}),
      ...(sourceWorkspaceId ? { sourceWorkspaceId } : {}),
      ...(sourceAgentId ? { sourceAgentId } : {}),
      archivedAt,
    };
  }
  private async runSettlement(
    w: Pick<PluginHookWorkspace, "id" | "cwd" | "metadata"> & {
      name?: string | null;
      untrusted?: boolean;
    },
    paseo: Paseo,
    match: { root: string; id: string },
  ) {
    const { root, id } = match;
    const { mutex, store, claims } = this.core;
    const teardownKey = id + ":" + w.id;
    const branch = w.metadata["worktreePool.branch"];
    const finalizeLocked = async (config: ProjectPoolConfig) => {
      const idle = await idleBase(config);
      const compare = w.metadata["worktreePool.baseRef"];
      const base =
        typeof compare === "string" && compare
          ? await commit(root, compare).catch(() => idle)
          : idle;
      let pool = await this.core.one(paseo, config, id, base);
      if (pool.status === "leased" || pool.status === "missing") return;
      if (branch && pool.branch && branch !== pool.branch) return;
      // The other archive path may already have detached at a newer idle
      // revision. Its commits must not be attributed to the old task base.
      if (
        branch &&
        !pool.branch &&
        pool.unmergedCount &&
        idle &&
        (await commit(pool.path, "HEAD")) === (await commit(root, idle))
      ) {
        pool = await this.core.one(paseo, config, id, idle);
        if (
          pool.status === "leased" ||
          pool.status === "missing" ||
          pool.branch
        )
          return;
      }
      // Commits created from a pinned base SHA or older branch may already be
      // merged into the configured idle base (e.g. main).
      if (
        pool.status === "dirty" &&
        !pool.dirtyFileCount &&
        pool.unmergedCount &&
        idle &&
        idle !== base
      ) {
        const merged = await this.core.one(paseo, config, id, idle);
        if (merged.status === "free") pool = merged;
      }
      if (pool.status === "free") {
        if (!idle) return;
        const pruneBranch =
          w.metadata["worktreePool.autoBranch"] === true &&
          typeof branch === "string" &&
          pool.branch === branch
            ? branch
            : null;
        await detach(pool.path, idle);
        if (pruneBranch) {
          await pruneMergedBranch(root, pruneBranch, [base, idle]).catch(() =>
            console.warn("[worktree-pool] skipped deleting merged auto branch"),
          );
        }
        const entry = config.pools.find((p) => p.id === id);
        if (entry?.lastOwner) {
          delete entry.lastOwner;
          await store.save(config).catch(() => {});
        }
        return { ...pool, branch: null, lastOwner: undefined };
      }
      const entry = config.pools.find((p) => p.id === id);
      const nextOwner = await this.resolveLastOwner(
        w,
        entry,
        pool.branch,
        paseo,
      );
      if (entry && nextOwner) {
        entry.lastOwner = nextOwner;
        await store.save(config).catch(() => {});
        return { ...pool, lastOwner: nextOwner };
      }
      return pool;
    };
    const step = await mutex.runExclusive(root, async () => {
      // Archive may beat the asynchronous create event. A matching token
      // belongs to this lease only and cannot clear a successor reservation.
      if (typeof w.metadata["worktreePool.leasedByAgentId"] === "string")
        claims.release(id, w.metadata["worktreePool.claimToken"]);
      if (claims.has(id))
        return {
          kind: "done" as const,
          result: undefined as PoolDto | undefined,
        };
      const config = await store.get(root);
      const entry = config.pools.find((p) => p.id === id);
      if (!entry)
        return {
          kind: "done" as const,
          result: undefined as PoolDto | undefined,
        };
      if (!w.untrusted && !this.settledTeardowns.has(teardownKey)) {
        const lifecycle = await readWorktreeLifecycle(entry.path, root).catch(
          (err) => {
            console.warn(
              "[worktree-pool] failed to read paseo.json for teardown:",
              err instanceof Error ? err.message : String(err),
            );
            return null;
          },
        );
        if (lifecycle?.teardown.length) {
          const pool = await this.core.one(paseo, config, id);
          if (
            pool.status === "leased" ||
            pool.status === "missing" ||
            (branch && pool.branch && branch !== pool.branch)
          ) {
            return {
              kind: "done" as const,
              result: undefined as PoolDto | undefined,
            };
          }
          this.remember(this.settledTeardowns, teardownKey);
          const rawPort = w.metadata["worktreePool.port"];
          const port =
            typeof rawPort === "number" &&
            Number.isInteger(rawPort) &&
            rawPort > 0
              ? rawPort
              : null;
          const token = claims.acquire(
            id,
            Math.max(45000, lifecycle.teardownTimeoutMs + 15000),
          );
          return {
            kind: "teardown" as const,
            plan: {
              poolPath: entry.path,
              branch:
                pool.branch ??
                (typeof branch === "string" && branch
                  ? branch
                  : basename(entry.path)),
              port,
              token,
              commands: lifecycle.teardown,
              timeoutMs: lifecycle.teardownTimeoutMs,
            },
          };
        }
      }
      return { kind: "done" as const, result: await finalizeLocked(config) };
    });
    let result: PoolDto | undefined;
    if (step.kind === "done") {
      result = step.result;
    } else {
      let released = false;
      try {
        try {
          await runWorktreeLifecycleCommands(step.plan.commands, {
            kind: "teardown",
            repoRoot: root,
            worktreePath: step.plan.poolPath,
            branch: step.plan.branch,
            port: step.plan.port,
            timeoutMs: step.plan.timeoutMs,
          });
        } catch (err) {
          console.warn(
            "[worktree-pool] worktree teardown failed:",
            err instanceof Error ? err.message : String(err),
          );
        }
        result = await mutex.runExclusive(root, async () => {
          claims.release(id, step.plan.token);
          released = true;
          if (claims.has(id)) return;
          const config = await store.get(root);
          if (!config.pools.some((p) => p.id === id)) return;
          return finalizeLocked(config);
        });
      } finally {
        if (!released) claims.release(id, step.plan.token);
      }
    }
    this.changed();
    if (!result) return;
    // Always reconcile and detach. Deduplicate only the effects of the two archive paths.
    const key = result.status + ":" + id + ":" + w.id;
    if (this.settledEffects.has(key)) return result;
    this.remember(this.settledEffects, key);
    if (result.status === "dirty") {
      await this.notify.send({
        title: messages.en.preserved,
        body: describe(result),
        key,
        open: {
          type: "screen",
          screenId: "pool-manager",
          params: { repoRoot: root, poolId: id },
        },
      });
      return result;
    }
    const policy = await this.settings();
    if (policy.autoCleanBuildArtifacts) {
      const threshold = policy.autoCleanSizeThresholdGb * 1024 ** 3;
      const watermarkKey = [
        policy.autoCleanMaxAgeDays,
        policy.cleanLanguages.rust,
        policy.cleanLanguages.node,
        policy.cleanLanguages.python,
      ].join(":");
      const growthMargin = Math.min(
        1024 ** 3,
        Math.max(1, Math.floor(threshold * 0.05)),
      );
      const watermarkTtlMs = Math.min(
        86400000,
        policy.autoCleanMaxAgeDays * 86400000,
      );
      // Discovery and du can take minutes. Only serialize the recheck and deletion.
      void eligibleCacheBytes(result.path, policy.cleanLanguages)
        .then(async (bytes) => {
          if (bytes === null || bytes < threshold) {
            this.cleanWatermarks.delete(result.path);
            return;
          }
          const prev = this.cleanWatermarks.get(result.path);
          if (
            prev &&
            prev.key === watermarkKey &&
            Date.now() - prev.at < watermarkTtlMs &&
            bytes < prev.bytes + growthMargin
          )
            return;
          let cleaned = false;
          await mutex.runExclusive(root, async () => {
            const config = await store.get(root);
            if (
              !config.pools.some((p) => p.id === id && p.path === result.path)
            )
              return;
            const pool = await this.core.one(paseo, config, id);
            if (pool.status !== "free") return;
            await cleanArtifacts(
              pool.path,
              "stale_only",
              policy.autoCleanMaxAgeDays,
              async () => {
                const current = await this.core.one(paseo, config, id);
                if (current.status !== "free") throw Error("Worktree changed");
              },
              policy.cleanLanguages,
            );
            cleaned = true;
            this.core.disk.forget(pool.path);
            this.changed();
          });
          if (!cleaned) return;
          const after = await eligibleCacheBytes(
            result.path,
            policy.cleanLanguages,
          );
          if (after !== null && after >= threshold) {
            if (this.cleanWatermarks.size > 128)
              this.cleanWatermarks.delete(
                this.cleanWatermarks.keys().next().value!,
              );
            this.cleanWatermarks.set(result.path, {
              key: watermarkKey,
              bytes: after,
              at: Date.now(),
            });
          } else {
            this.cleanWatermarks.delete(result.path);
          }
        })
        .catch(() => console.warn("Automatic cache cleanup skipped"));
    }
    return result;
  }
}
