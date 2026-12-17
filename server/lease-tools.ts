import { randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import { defineAgentTool } from "@getpaseo/plugin/server";
import type { PaseoWorkspace } from "@getpaseo/client";
import { z } from "zod";
import type { PoolEntryRecord } from "../shared/contracts";
import type { Hooks } from "./hooks";
import {
  commit,
  exists,
  idleBase,
  inside,
  inspectPoolGitState,
} from "./git-ops";
import { locate, listAllActiveWorkspaces, type Paseo } from "./paseo-queries";
import type { Reconciler } from "./reconciler";
import { RepoMutex } from "./repo-mutex";

const text = z.string().trim().min(1);
const leaseInput = z.object({
  title: text
    .max(120)
    .describe(
      "Required short task title for the borrowed background workspace (1-120 chars).",
    ),
  branchName: text
    .optional()
    .describe(
      "Optional new branch name; defaults to an automatic wt/<pool>-<timestamp> branch.",
    ),
  baseBranch: text
    .optional()
    .describe(
      "Optional base branch or commit ref; defaults to the project default base.",
    ),
  preferredPoolId: text
    .optional()
    .describe(
      "Optional pool ID to borrow instead of automatic priority selection.",
    ),
  allowMultiple: z
    .boolean()
    .optional()
    .describe(
      "Set true to borrow another worktree alongside an existing lease in this chat.",
    ),
});
const borrower = "worktreePool.leasedByAgentId";
const origin = "worktreePool.leasedByWorkspaceId";
const poolKey = "worktreePool.poolId";

function result(data: object) {
  return { text: JSON.stringify(data), structuredContent: data };
}
function describe(ws: PaseoWorkspace, pool: PoolEntryRecord, reused: boolean) {
  const branch = ws.metadata?.["worktreePool.branch"];
  if (typeof branch !== "string" || !branch)
    throw Error("Missing lease branch");
  return {
    workspaceId: ws.id,
    poolId: pool.id,
    poolName: pool.name,
    path: ws.workspaceDirectory,
    branch,
    reused,
  };
}

export function leaseTools(core: Reconciler, hooks: Hooks) {
  // Creation re-enters the repository mutex in workspace.create.before.
  const leaseMutex = new RepoMutex();
  const lease = defineAgentTool({
    name: "worktree_pool_lease",
    title: "Borrow a worktree",
    description:
      "Borrow an isolated background worktree for a task that edits repository files. Requires a short title; returns { workspaceId, poolId, poolName, path, branch, reused }. Edit inside the returned path or pass workspaceId to every subagent working on the task. Reuses this conversation's lease unless allowMultiple is true.",
    input: leaseInput,
    execute(input, { agent, paseo, signal }) {
      return leaseMutex.runExclusive(agent.id, async () => {
        const caller = agent.workspaceId
          ? await paseo.workspaces.ref(agent.workspaceId).refresh()
          : null;
        const location = await locate(paseo, {
          cwd: agent.cwd,
          projectId: caller?.projectId,
        });
        if (!location?.projectId) throw Error("Unknown Git project");
        const { repoRoot, projectId } = location;
        if (location.sourceRoot !== repoRoot)
          throw Error("Leasing requires the main checkout");
        const config = await core.store.get(repoRoot);
        if (!config.enabled)
          throw Error("Worktree pool is not enabled for this project");
        if (!input.allowMultiple) {
          let conflict;
          for (const ws of await listAllActiveWorkspaces(paseo)) {
            if (
              ws.archivingAt ||
              !ws.background ||
              ws.metadata?.[borrower] !== agent.id
            )
              continue;
            const pool = config.pools.find(
              (p) => p.id === ws.metadata?.[poolKey],
            );
            if (!pool) continue;
            if (!inside(pool.path, await realpath(ws.workspaceDirectory)))
              throw Error("Invalid lease path");
            const current = describe(ws, pool, true);
            if (
              (!input.preferredPoolId || input.preferredPoolId === pool.id) &&
              (!input.branchName || input.branchName === current.branch)
            )
              return result(current);
            conflict ??= current;
          }
          if (conflict)
            return {
              isError: true,
              text: `This conversation holds ${conflict.poolName} (workspaceId=${conflict.workspaceId}, branch=${conflict.branch}). Reuse that workspaceId, call worktree_pool_release first, or specify allowMultiple: true.`,
            };
        }
        const callerTitle = (caller?.title ?? caller?.name)?.trim();
        const workspaceId = "wks_" + randomBytes(8).toString("hex");
        if (signal.aborted)
          throw "reason" in signal ? signal.reason : Error("Lease aborted");
        try {
          const handle = await paseo.workspaces.create({
            workspaceId,
            title: input.title,
            background: true,
            source: {
              kind: "worktree",
              cwd: agent.cwd,
              projectId,
              ...(input.branchName ? { branchName: input.branchName } : {}),
              ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
            },
            metadata: {
              [borrower]: agent.id,
              "worktreePool.leaseTitle": input.title,
              ...(agent.workspaceId ? { [origin]: agent.workspaceId } : {}),
              ...(callerTitle
                ? { "worktreePool.leasedByWorkspaceTitle": callerTitle }
                : {}),
              ...(input.preferredPoolId
                ? { "worktreePool.preferredPoolId": input.preferredPoolId }
                : {}),
            },
          });
          const current = handle.current();
          const ws = current?.metadata?.[poolKey]
            ? current
            : await handle.refresh();
          const pool = (await core.store.get(repoRoot)).pools.find(
            (p) => p.id === ws?.metadata?.[poolKey],
          );
          if (
            !ws?.background ||
            ws.id !== workspaceId ||
            ws.metadata?.[borrower] !== agent.id ||
            !pool ||
            !inside(pool.path, await realpath(ws.workspaceDirectory))
          )
            throw Error("Invalid pooled workspace");
          return result(describe(ws, pool, false));
        } catch (error) {
          // Only roll back our own partially provisioned background workspace.
          const partial = await paseo.workspaces
            .ref(workspaceId)
            .refresh()
            .catch(() => null);
          if (
            partial?.background &&
            partial.metadata?.[borrower] === agent.id &&
            !partial.archivingAt
          )
            await assertNoActiveAgents(paseo, workspaceId)
              .then(() => paseo.workspaces.archive(workspaceId))
              .catch(() => {});

          throw error;
        }
      });
    },
  });
  const release = defineAgentTool({
    name: "worktree_pool_release",
    title: "Return a worktree",
    description:
      "Return a borrowed background workspace by workspaceId after subagents finish and changes are merged or discarded. Keep holding the lease across follow-up turns while changes remain uncommitted or unmerged. Refuses worktrees with uncommitted or unmerged changes unless allowDirty is true (pending changes stay on disk).",
    input: z.object({
      workspaceId: text.describe(
        "Required workspaceId returned by worktree_pool_lease.",
      ),
      allowDirty: z
        .boolean()
        .optional()
        .describe(
          "Set true only to intentionally release a worktree with uncommitted or unmerged changes for manual handling.",
        ),
    }),
    async execute({ workspaceId, allowDirty }, { agent, paseo }) {
      const resolved = await validateOwnedWorkspace(paseo, core, workspaceId, {
        requireBackgroundLease: true,
        caller: { agentId: agent.id, workspaceId: agent.workspaceId },
      });
      if (!allowDirty) {
        const pending = await pendingChanges(
          resolved.config,
          resolved.pool,
          resolved.meta,
        );
        if (pending) {
          const summary = [
            pending.dirtyFileCount
              ? `${pending.dirtyFileCount} uncommitted file${pending.dirtyFileCount === 1 ? "" : "s"}`
              : null,
            pending.unmergedCount
              ? `${pending.unmergedCount} unmerged commit${pending.unmergedCount === 1 ? "" : "s"}`
              : null,
          ]
            .filter(Boolean)
            .join(", ");
          return {
            isError: true,
            text: `Refused to release ${resolved.pool.name} (workspaceId=${workspaceId}, branch=${pending.branch}) because it still has pending changes (${summary}). Keep holding this workspaceId if follow-up edits, commits, or merges are still needed—releasing it marks the worktree dirty and prevents re-leasing it. To release anyway and leave pending changes for manual handling, call worktree_pool_release({ workspaceId: ${JSON.stringify(workspaceId)}, allowDirty: true }).`,
          };
        }
      }
      return result(
        await finalizeWorkspaceRelease(paseo, core, hooks, resolved),
      );
    },
  });
  return [lease, release];
}

async function assertNoActiveAgents(paseo: Paseo, workspaceId: string) {
  const active = new Set<string>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await paseo.agents.list({
      includeBackground: true,
      filter: { workspaceId },
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    for (const { agent: a } of page.entries) {
      if (
        !a.archivedAt &&
        (a.status === "initializing" ||
          a.status === "running" ||
          (Array.isArray(a.pendingPermissions) && a.pendingPermissions.length))
      )
        active.add(a.id);
    }
    if (!page.pageInfo.hasMore) break;
    const next = page.pageInfo.nextCursor;
    if (!next || seen.has(next)) throw Error("Incomplete agent pagination");
    cursor = next;
    seen.add(next);
  }
  if (active.size)
    throw Error(
      "Cannot return worktree while agents are active or awaiting approval: " +
        [...active].join(", "),
    );
}

async function pendingChanges(
  config: Awaited<ReturnType<Reconciler["store"]["list"]>>[number],
  pool: PoolEntryRecord,
  meta: Record<string, unknown>,
) {
  if (!(await exists(pool.path))) return null;
  const idle = await idleBase(config);
  const compare = meta["worktreePool.baseRef"];
  const base =
    typeof compare === "string" && compare
      ? await commit(config.repoRoot, compare).catch(() => idle)
      : idle;
  let state = await inspectPoolGitState(pool.path, base);
  if (state.unmergedCount && idle && idle !== base) {
    const againstIdle = await inspectPoolGitState(pool.path, idle);
    if (againstIdle.unmergedCount === 0) state = againstIdle;
  }
  if (!state.dirtyFileCount && !state.unmergedCount) return null;
  const branch =
    state.branch ??
    (typeof meta["worktreePool.branch"] === "string" &&
    meta["worktreePool.branch"].trim()
      ? meta["worktreePool.branch"]
      : "detached");
  return { ...state, branch };
}

async function validateOwnedWorkspace(
  paseo: Paseo,
  core: Reconciler,
  workspaceId: string,
  options: {
    requireBackgroundLease: boolean;
    caller?: { agentId: string; workspaceId: string | null };
  },
) {
  const ws = await paseo.workspaces.ref(workspaceId).refresh();
  if (!ws || ws.archivingAt || ws.id !== workspaceId)
    throw Error(`Workspace ${workspaceId} not found or already archived`);
  const path = await realpath(ws.workspaceDirectory);
  const meta = ws.metadata ?? {};
  const matches = (p: PoolEntryRecord) =>
    (options.requireBackgroundLease
      ? p.id === meta[poolKey]
      : !meta[poolKey] || p.id === meta[poolKey]) && inside(p.path, path);
  const config = (await core.store.list()).find((c) => c.pools.some(matches));
  const pool = config?.pools.find(matches);
  if (!config || !pool) throw Error("Not a registered pool workspace");
  if (
    options.requireBackgroundLease &&
    (!ws.background ||
      typeof meta[borrower] !== "string" ||
      !meta[borrower].trim())
  )
    throw Error("Not a background lease");
  if (
    options.caller &&
    meta[borrower] !== options.caller.agentId &&
    !(options.caller.workspaceId && meta[origin] === options.caller.workspaceId)
  )
    throw Error("Lease belongs to another workspace");
  await assertNoActiveAgents(paseo, workspaceId);
  return { ws, path, meta, config, pool };
}

async function finalizeWorkspaceRelease(
  paseo: Paseo,
  core: Reconciler,
  hooks: Hooks,
  resolved: Awaited<ReturnType<typeof validateOwnedWorkspace>>,
) {
  const { ws, path, meta, config, pool } = resolved;
  const archive = await paseo.workspaces.archive(ws.id);
  if (archive.error || !archive.archivedAt)
    throw Error(archive.error || "Workspace archive failed");
  const settled =
    (await hooks.settleArchivedWorkspace(
      {
        id: ws.id,
        cwd: path,
        name: ws.title ?? ws.name ?? null,
        metadata: meta,
      },
      paseo,
    )) ?? (await core.one(paseo, config, pool.id));
  const { status, branch, dirtyFileCount, unmergedCount } = settled;
  return {
    workspaceId: ws.id,
    poolId: pool.id,
    poolName: pool.name,
    status,
    branch,
    dirtyFileCount,
    unmergedCount,
  };
}

export async function releaseLeasedWorkspace(
  paseo: Paseo,
  core: Reconciler,
  hooks: Hooks,
  workspaceId: string,
  caller?: { agentId: string; workspaceId: string | null },
) {
  const resolved = await validateOwnedWorkspace(paseo, core, workspaceId, {
    requireBackgroundLease: true,
    caller,
  });
  return finalizeWorkspaceRelease(paseo, core, hooks, resolved);
}

export async function archiveOwnedWorkspace(
  paseo: Paseo,
  core: Reconciler,
  hooks: Hooks,
  workspaceId: string,
) {
  const resolved = await validateOwnedWorkspace(paseo, core, workspaceId, {
    requireBackgroundLease: false,
  });
  return finalizeWorkspaceRelease(paseo, core, hooks, resolved);
}
