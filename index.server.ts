import { basename } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  archivePoolWorkspace,
  cleanBuildCache,
  createPool,
  deletePool,
  getProjectState,
  poolWatch,
  releaseLease,
  resolveDirty,
  setProjectConfig,
  updatePool,
} from "./shared/contracts";
import { globalSettingsDef } from "./shared/settings";
import {
  archiveOwnedWorkspace,
  releaseLeasedWorkspace,
} from "./server/lease-tools";
import { Reconciler } from "./server/reconciler";
import { Watch } from "./server/watch";
import { Hooks, metadata } from "./server/hooks";
import { locate, type Paseo } from "./server/paseo-queries";
import {
  addPools,
  commit,
  defaultBase,
  git,
  requiredBase,
  releaseDirty,
  validLinked,
  worktrees,
} from "./server/git-ops";
import { refreshBuilds } from "./server/builds";
import { cleanArtifacts } from "./server/artifact-cleaner";

export default function contribute(
  server: PluginServerContext,
  core = new Reconciler(),
) {
  const { store, disk, mutex } = core;
  const global = server.registerSettings(globalSettingsDef);
  async function settings() {
    const state = await global.read();
    if (state.status !== "ready") throw Error("Invalid global settings");
    return state.values;
  }
  const serverPaseo = (server as { paseo?: Paseo }).paseo;
  const watch = new Watch(core);
  const hooks = new Hooks(
    core,
    settings,
    server.notifications,
    watch.changed,
    undefined,
    serverPaseo,
  );
  const stops = [
    server.addHook("agent.open.before", async ({ request }, { paseo }) =>
      hooks.openAgent(request, paseo),
    ),
    server.addHook(
      "workspace.create.before",
      async ({ request }, { paseo, signal }) =>
        hooks.before(request, paseo, signal),
    ),
    server.addHook("workspace.create.after", async ({ workspace }, { paseo }) =>
      hooks.created(workspace, paseo),
    ),
    server.addHook(
      "workspace.archive.after",
      async ({ workspace }, { paseo }) => hooks.archived(workspace, paseo),
    ),
  ];
  server.handle(releaseLease, ({ workspaceId }, { paseo }) =>
    releaseLeasedWorkspace(paseo, core, hooks, workspaceId),
  );
  server.handle(archivePoolWorkspace, ({ workspaceId }, { paseo }) =>
    archiveOwnedWorkspace(paseo, core, hooks, workspaceId),
  );
  server.handle(poolWatch, (_, { paseo, push, signal }) =>
    watch.subscribe(paseo, push, signal),
  );
  async function rootFor(paseo: Paseo, input: Parameters<typeof locate>[1]) {
    const location = await locate(paseo, input);
    if (!location) throw Error("Unknown Git project");
    return location.repoRoot;
  }
  async function mutate<T>(
    root: string,
    task: (config: Awaited<ReturnType<typeof store.get>>) => Promise<T>,
  ) {
    try {
      return await mutex.runExclusive(root, async () =>
        task(await store.get(root)),
      );
    } finally {
      watch.changed();
    }
  }
  server.handle(getProjectState, async (input, { paseo }) => {
    const deadline = Date.now() + 1500;
    const location = await locate(paseo, input);
    if (!location)
      return {
        isGitRepo: false,
        repoRoot: null,
        projectId: null,
        defaultBranch: null,
        config: null,
        pools: [],
      };
    const { repoRoot, projectId } = location;
    const config = await store.get(repoRoot);
    const pools = await core.reconcile(paseo, config);
    const candidates = [];
    if (input.includeCandidates) {
      for (const tree of await worktrees(repoRoot)) {
        if (
          !pools.some((p) => p.path === tree.path) &&
          (await validLinked(repoRoot, tree.path))
        )
          candidates.push({ ...tree, name: basename(tree.path) });
      }
    }
    const [defaultBranch] = await Promise.all([
      defaultBase(repoRoot),
      refreshBuilds(pools.filter((p) => p.status === "leased")),
    ]);
    if (input.includeDiskSize) {
      const targets = pools.filter(
        (pool) =>
          pool.status !== "missing" &&
          (!input.poolId || pool.id === input.poolId),
      );
      const tasks = targets.map((pool) =>
        disk.request(pool.path, watch.changed),
      );
      // Return small totals inline. The watch publishes the rest as they finish.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(tasks),
        new Promise<void>((done) => {
          timer = setTimeout(done, Math.max(0, deadline - Date.now()));
        }),
      ]);
      clearTimeout(timer);
      for (const pool of targets) {
        pool.diskBytes = disk.get(pool.path);
        pool.diskPending = disk.pending(pool.path) ?? false;
      }
    }
    return {
      isGitRepo: true,
      repoRoot,
      projectId,
      defaultBranch,
      config,
      pools,
      ...(input.includeCandidates ? { candidates } : {}),
    };
  });
  server.handle(setProjectConfig, async (input, { paseo }) =>
    mutate(await rootFor(paseo, input), async (config) => {
      if (input.patch.defaultBaseRef)
        await commit(config.repoRoot, input.patch.defaultBaseRef);
      return store.save({ ...config, ...input.patch });
    }),
  );
  server.handle(createPool, async (input, { paseo }) =>
    mutate(await rootFor(paseo, input), async (config) => {
      if (input.enableProject) config.enabled = true;
      return addPools(config, input.items, () => store.save(config));
    }),
  );
  server.handle(updatePool, async ({ repoRoot, poolId, patch }, { paseo }) =>
    mutate(repoRoot, async (config) => {
      const index = config.pools.findIndex((p) => p.id === poolId);
      if (index < 0) throw Error("Unknown worktree");
      const owners = patch.name
        ? (await core.one(paseo, config, poolId)).ownerWorkspaces
        : [];
      const [pool] = config.pools.splice(index, 1);
      if (patch.name) pool.name = patch.name;
      if (patch.notes !== undefined) pool.notes = patch.notes;
      const move = patch.moveOrder;
      config.pools.splice(
        move === "up"
          ? Math.max(0, index - 1)
          : move === "down"
            ? index + 1
            : (move ?? index),
        0,
        pool,
      );
      await store.save(config);
      await Promise.allSettled(
        owners.map((w) =>
          paseo.workspaces
            .ref(w.id)
            .setMetadata({ "worktreePool.poolName": pool.name })
            .catch(() => console.warn("Workspace rename pending")),
        ),
      );
      return config;
    }),
  );
  server.handle(
    deletePool,
    async ({ repoRoot, poolId, mode, force }, { paseo }) =>
      mutate(repoRoot, async (config) => {
        const pool = await core.one(paseo, config, poolId);
        if (
          pool.status !== "missing" ||
          pool.ownerWorkspaces.length ||
          core.claims.has(pool.id)
        )
          core.assertIdle(pool);
        if (mode === "delete_disk") {
          if (pool.status === "missing") throw Error("Missing worktree");
          if (pool.status === "dirty" && !force)
            throw Error("Confirm dirty worktree removal");
          await git(
            repoRoot,
            "worktree",
            "remove",
            ...(force ? ["--force"] : []),
            pool.path,
          );
        }
        disk.forget(pool.path);
        config.pools = config.pools.filter((p) => p.id !== poolId);
        return store.save(config);
      }),
  );
  server.handle(
    resolveDirty,
    async (
      { repoRoot, poolId, action, projectId, confirmDiscard },
      { paseo },
    ) =>
      mutate(repoRoot, async (config) => {
        const pool = await core.one(paseo, config, poolId);
        core.assertIdle(pool);
        if (pool.status !== "dirty") throw Error("No pending changes");
        if (action === "reopen_workspace") {
          const location = await locate(paseo, { repoRoot, projectId });
          if (!location?.projectId) throw Error("No active project");
          const workspace = await paseo.workspaces.create({
            source: {
              kind: "directory",
              path: pool.path,
              projectId: location.projectId,
            },
            metadata: metadata(repoRoot, pool),
          });
          return { reopenedWorkspaceId: workspace.id };
        }
        const discard = action === "discard_and_release";
        if (discard && confirmDiscard !== true) throw Error("Confirm discard");
        await releaseDirty(pool.path, await requiredBase(config), discard);
        const entry = config.pools.find((p) => p.id === poolId);
        if (entry?.lastOwner) {
          delete entry.lastOwner;
          await store.save(config);
        }
        return {};
      }),
  );
  server.handle(
    cleanBuildCache,
    async ({ repoRoot, poolId, scope }, { paseo }) =>
      mutate(repoRoot, async (config) => {
        const pool = await core.one(paseo, config, poolId);
        core.assertIdle(pool);
        const before = await disk.measure(pool.path);
        const policy = await settings();
        await cleanArtifacts(
          pool.path,
          scope,
          policy.autoCleanMaxAgeDays,
          async () => core.assertIdle(await core.one(paseo, config, poolId)),
          policy.cleanLanguages,
        );
        const diskBytes = await disk.measure(pool.path);
        const reclaimedBytes =
          before === null || diskBytes === null
            ? null
            : Math.max(0, before - diskBytes);
        return { reclaimedBytes, diskBytes };
      }),
  );
  return () => {
    watch.stop();
    for (const stop of stops) stop();
  };
}
