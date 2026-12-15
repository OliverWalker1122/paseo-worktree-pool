import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
const name = z.string().trim().min(1);
const path = z.string().min(1);
const locator = {
  projectId: name.optional(),
  cwd: path.optional(),
  repoRoot: path.optional(),
};
const identity = { repoRoot: path, poolId: name };
const count = z.int().nonnegative();
export const poolLastOwner = z.object({
  title: z.string(),
  sourceTitle: z.string().optional(),
  sourceWorkspaceId: name.optional(),
  sourceAgentId: name.optional(),
  archivedAt: z.string(),
});
export type PoolLastOwner = z.infer<typeof poolLastOwner>;
export const poolEntry = z.object({
  id: name,
  name,
  path,
  notes: z.string(),
  createdAt: z.string(),
  lastOwner: poolLastOwner.optional(),
});
export const projectConfig = z.object({
  repoRoot: path,
  enabled: z.boolean(),
  defaultBaseRef: name.nullable(),
  pools: z.array(poolEntry),
});
export type ProjectPoolConfig = z.infer<typeof projectConfig>;
export type PoolEntryRecord = z.infer<typeof poolEntry>;
const runtime = poolEntry.extend({
  status: z.enum(["missing", "leased", "dirty", "free"]),
  ownerWorkspaces: z.array(
    z.object({
      id: name,
      title: z.string(),
      status: z.string(),
      leasedByAgentId: name.optional(),
      leasedByWorkspaceId: name.optional(),
      background: z.boolean().optional(),
    }),
  ),
  branch: z.string().nullable(),
  dirtyFileCount: count,
  dirtyFiles: z.array(z.string()).optional(),
  unmergedCount: count,
  lastOwner: poolLastOwner
    .extend({ sourceWorkspaceActive: z.boolean().optional() })
    .optional(),
  isBuilding: z.boolean(),
  buildProcess: z.string().nullable(),
  diskBytes: count.nullable(),
  diskPending: z.boolean().optional(),
  baseRef: name.nullable().optional(),
});
export type PoolDto = z.infer<typeof runtime>;
export type PoolRuntimeStatus = PoolDto["status"];
const summary = projectConfig.extend({
  projectIds: z.array(name).optional(),
  projectId: name.nullable(),
  pools: z.array(runtime),
});
export type ProjectPoolSummaryDto = z.infer<typeof summary>;
export const poolWatch = defineSubscription({
  name: "pool.watch",
  input: z.object({}),
  event: z.object({ projects: z.array(summary) }),
});
export const getProjectState = defineRpc({
  name: "pool.get-project-state",
  input: z.object({
    ...locator,
    includeCandidates: z.boolean().optional(),
    includeDiskSize: z.boolean().optional(),
    poolId: name.optional(),
  }),
  output: z.object({
    isGitRepo: z.boolean(),
    repoRoot: path.nullable(),
    projectId: name.nullable(),
    defaultBranch: name.nullable(),
    config: projectConfig.nullable(),
    pools: z.array(runtime),
    candidates: z
      .array(z.object({ path, name, branch: z.string().nullable() }))
      .optional(),
  }),
});
export const setProjectConfig = defineRpc({
  name: "pool.set-project-config",
  input: z.object({
    ...locator,
    patch: projectConfig
      .pick({ enabled: true, defaultBaseRef: true })
      .partial(),
  }),
  output: projectConfig,
});
export const createPool = defineRpc({
  name: "pool.create",
  input: z.object({
    ...locator,
    items: z
      .array(
        z.object({ name, path: path.optional(), notes: z.string().optional() }),
      )
      .min(1),
    enableProject: z.boolean().optional(),
  }),
  output: projectConfig,
});
export const updatePool = defineRpc({
  name: "pool.update",
  input: z.object({
    ...identity,
    patch: z.object({
      name: name.optional(),
      notes: z.string().optional(),
      moveOrder: z.union([z.enum(["up", "down"]), count]).optional(),
    }),
  }),
  output: projectConfig,
});
export const deletePool = defineRpc({
  name: "pool.delete",
  input: z.object({
    ...identity,
    mode: z.enum(["unregister_only", "delete_disk"]),
    force: z.boolean().optional(),
  }),
  output: projectConfig,
});
export const resolveDirty = defineRpc({
  name: "pool.resolve-dirty",
  input: z.object({
    ...identity,
    projectId: name.optional(),
    action: z.enum([
      "reopen_workspace",
      "stash_and_release",
      "discard_and_release",
    ]),
    confirmDiscard: z.boolean().optional(),
  }),
  output: z.object({ reopenedWorkspaceId: name.optional() }),
});
export const cleanBuildCache = defineRpc({
  name: "pool.clean-build-cache",
  input: z.object({ ...identity, scope: z.enum(["stale_only", "all_caches"]) }),
  output: z.object({
    reclaimedBytes: count.nullable(),
    diskBytes: count.nullable(),
  }),
});

export const ReleaseResultSchema = runtime
  .pick({
    status: true,
    branch: true,
    dirtyFileCount: true,
    unmergedCount: true,
  })
  .extend({ workspaceId: name, poolId: name, poolName: name });
export const releaseLease = defineRpc({
  name: "pool.release-lease",
  input: z.object({ workspaceId: name }),
  output: ReleaseResultSchema,
});
export const archivePoolWorkspace = defineRpc({
  name: "pool.archive-workspace",
  input: z.object({ workspaceId: name }),
  output: ReleaseResultSchema,
});
