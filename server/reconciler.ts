import { realpath } from "node:fs/promises";
import { relative } from "node:path";
import type { PoolDto, ProjectPoolConfig } from "../shared/contracts";
import {
  inside,
  inspectPoolGitState,
  validLinked,
  worktrees,
  idleBase,
} from "./git-ops";
import { listAllActiveWorkspaces, type Paseo } from "./paseo-queries";
import { Claims, RepoMutex } from "./repo-mutex";
import { RegistryStore } from "./registry-store";
import { DiskCache } from "./observability";

export class Reconciler {
  readonly mutex = new RepoMutex();
  readonly claims = new Claims();
  readonly disk = new DiskCache();
  constructor(readonly store = new RegistryStore()) {}
  async reconcile(
    paseo: Paseo,
    config: ProjectPoolConfig,
    options: {
      only?: string;
      firstFree?: boolean;
      base?: string | null;
      active?: Awaited<ReturnType<typeof listAllActiveWorkspaces>>;
    } = {},
  ) {
    const pools = config.pools.filter(
      (p) => !options.only || options.only === p.id,
    );
    if (!pools.length) return [];
    const root = config.repoRoot;
    const [active, trees, base] = await Promise.all([
      options.active ?? listAllActiveWorkspaces(paseo),
      worktrees(root),
      options.base === undefined ? idleBase(config) : options.base,
    ]);
    const owners = await Promise.all(
      active.map(async (w) => {
        const directory = w.workspaceDirectory;
        const relevant =
          !w.projectRootPath ||
          inside(root, directory) ||
          w.metadata?.["worktreePool.repoRoot"] === root ||
          w.projectRootPath === root ||
          pools.some(
            (p) =>
              inside(p.path, directory) ||
              w.metadata?.["worktreePool.poolId"] === p.id,
          );
        const path = relevant
          ? await realpath(directory).catch(() => directory)
          : directory;
        const agent = w.metadata?.["worktreePool.leasedByAgentId"];
        const workspace = w.metadata?.["worktreePool.leasedByWorkspaceId"];
        return {
          path,
          owner: {
            id: w.id,
            title: w.title ?? w.name,
            status: w.status,
            background: w.background,
            ...(typeof agent === "string" && agent.trim()
              ? { leasedByAgentId: agent }
              : {}),
            ...(typeof workspace === "string" && workspace.trim()
              ? { leasedByWorkspaceId: workspace }
              : {}),
          },
        };
      }),
    );
    const activeIds = new Set(
      active.filter((w) => !w.archivingAt).map((w) => w.id),
    );
    const result: PoolDto[] = [];
    for (const pool of pools) {
      const { lastOwner: storedOwner, ...entry } = pool;
      const ownerWorkspaces = owners
        .filter((w) => inside(pool.path, w.path))
        .map(({ owner }) => owner);
      const present =
        trees.some((t) => relative(t.path, pool.path) === "") &&
        (await validLinked(root, pool.path));
      const state = present
        ? await inspectPoolGitState(pool.path, base)
        : {
            branch: null,
            dirtyFileCount: 0,
            dirtyFiles: [] as string[],
            unmergedCount: 0,
          };
      const leased = ownerWorkspaces.length || this.claims.has(pool.id);
      const status = !present
        ? "missing"
        : leased
          ? "leased"
          : state.dirtyFileCount || state.unmergedCount
            ? "dirty"
            : "free";
      const lastOwner =
        status === "dirty" && storedOwner
          ? {
              ...storedOwner,
              sourceWorkspaceActive: storedOwner.sourceWorkspaceId
                ? activeIds.has(storedOwner.sourceWorkspaceId)
                : false,
            }
          : undefined;
      result.push({
        ...entry,
        branch: state.branch,
        dirtyFileCount: state.dirtyFileCount,
        ...(state.dirtyFiles.length ? { dirtyFiles: state.dirtyFiles } : {}),
        unmergedCount: state.unmergedCount,
        ...(lastOwner ? { lastOwner } : {}),
        status,
        ownerWorkspaces,
        buildProcess: null,
        isBuilding: false,
        baseRef: base,
        diskPending: present ? this.disk.pending(pool.path) : undefined,
        diskBytes: present ? this.disk.get(pool.path) : null,
      });
      if (options.firstFree && status === "free") break;
    }
    return result;
  }
  async one(
    paseo: Paseo,
    config: ProjectPoolConfig,
    id: string,
    base?: string | null,
  ) {
    const [pool] = await this.reconcile(paseo, config, { only: id, base });
    if (!pool) throw Error("Unknown worktree");
    return pool;
  }
  assertIdle(pool: PoolDto) {
    if (
      pool.status === "leased" ||
      pool.ownerWorkspaces.length ||
      this.claims.has(pool.id)
    )
      throw Error("Worktree leased");
    if (pool.status === "missing") throw Error("Worktree missing");
  }
}
