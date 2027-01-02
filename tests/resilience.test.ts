import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { chmod, mkdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { git, exists } from "../server/git-ops";
import { Hooks } from "../server/hooks";
import { Watch } from "../server/watch";
import {
  cleanBuildCache,
  createPool,
  getProjectState,
  poolWatch,
  resolveDirty,
  setProjectConfig,
  type ProjectPoolSummaryDto,
} from "../shared/contracts";
import { fixture } from "./support";

test("du exit 1 preserves partial totals and unknown sizes never block status or cleaning", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX du only");
  const { rpc, key, root, pool, core } = await fixture(t);
  const original = childProcess.execFile;
  let output = "23\tpartial";
  // Exercise the real execFile callback and its nonzero exit path, even as root.
  const mock = t.mock.method(
    childProcess,
    "execFile",
    (
      file: string,
      args: string[],
      options: object,
      done: Parameters<typeof original>[3],
    ) => {
      if (file !== "du") return original(file, args, options, done);
      return original(
        "/bin/sh",
        ["-c", 'echo "$1"; exit 1', "du", output],
        options,
        done,
      );
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  const status = async () =>
    (await rpc(getProjectState, { cwd: root, includeDiskSize: true })).pools[0];
  const clean = () => rpc(cleanBuildCache, { ...key, scope: "all_caches" });
  assert.equal((await status()).diskBytes, 23 * 1024);
  assert.deepEqual(await clean(), { diskBytes: 23 * 1024, reclaimedBytes: 0 });
  output = "12oops";
  assert.equal((await status()).diskBytes, null);
  assert.equal(core.disk.get(pool.path), null);
  const cache = join(pool.path, ".next/cache/item");
  await mkdir(cache, { recursive: true });
  assert.deepEqual(await clean(), { diskBytes: null, reclaimedBytes: null });
  assert.equal(await exists(cache), false);
});

test(
  "a deleted repo degrades locally without a retry timer and live subdirectory projects still update",
  { timeout: 30000 },
  async (t) => {
    const { tmp, root, pool, projects, paseo, core } = await fixture(t);
    const gone = join(tmp, "gone");
    await mkdir(gone);
    await git(gone, "init", "-b", "main");
    const config = await core.store.get(root);
    await core.store.save({
      ...config,
      repoRoot: gone,
      pools: [{ ...pool, id: "gone", path: join(gone, "one") }],
    });
    await rm(gone, { recursive: true });
    await core.store.save(config);
    projects[0].projectRootPath = join(root, "pkg");
    const timer = t.mock.method(globalThis, "setTimeout");
    const watch = new Watch(core);
    let receive: (projects: ProjectPoolSummaryDto[]) => void;
    const next = () =>
      new Promise<ProjectPoolSummaryDto[]>((resolve) => {
        receive = resolve;
      });
    const first = next();
    const release = watch.subscribe(paseo, async (data) =>
      receive(poolWatch.event.parse(data).projects),
    );
    t.after(release);
    const [broken, healthy] = await first;
    assert.equal(broken.repoRoot, gone);
    assert.deepEqual(broken.pools[0], {
      ...pool,
      id: "gone",
      path: join(gone, "one"),
      status: "missing",
      branch: null,
      ownerWorkspaces: [],
      dirtyFileCount: 0,
      unmergedCount: 0,
      diskBytes: null,
      isBuilding: false,
      buildProcess: null,
    });
    assert.equal(healthy.projectId, "test");
    assert.equal(healthy.pools[0].status, "free");
    const alias = join(tmp, "alias");
    await symlink(root, alias, "junction");
    projects[0].projectRootPath = alias;
    await writeFile(join(pool.path, "draft"), "pending");
    const second = next();
    watch.changed();
    const updated = (await second)[1];
    assert.equal(updated.projectId, "test");
    assert.equal(updated.pools[0].status, "dirty");
    await setImmediate();
    assert.equal(
      timer.mock.calls.filter((c) => c.arguments[1] === 3000).length,
      0,
    );
  },
);

test("deleted configured base keeps the manager usable but cannot silently change new branches", async (t) => {
  const { root, rpc, before, pool } = await fixture(t);
  await git(root, "branch", "gone");
  await rpc(setProjectConfig, { cwd: root, patch: { defaultBaseRef: "gone" } });
  await git(root, "branch", "-D", "gone");
  const info = await rpc(getProjectState, { cwd: root, includeDiskSize: true });
  assert.equal(info.config?.defaultBaseRef, "gone");
  assert.equal(info.defaultBranch, "refs/heads/main");
  assert.equal(info.pools[0].status, "free");
  await assert.rejects(before(), /Invalid base ref: gone/);
  await rpc(setProjectConfig, { cwd: root, patch: { defaultBaseRef: null } });
  await assert.rejects(before({ refName: "gone" }), /Invalid base ref: gone/);
  assert.equal(await git(pool.path, "branch", "--show-current"), "");
});

test("an unborn project can be configured before its first commit", async (t) => {
  const { tmp, rpc, projects, before } = await fixture(t);
  const cwd = join(tmp, "empty");
  await mkdir(cwd);
  await git(cwd, "init", "-b", "main");
  projects.push({ projectId: "empty", projectRootPath: cwd });
  await rpc(setProjectConfig, { cwd, patch: { enabled: true } });
  const info = await rpc(getProjectState, {
    projectId: "empty",
    includeCandidates: true,
    includeDiskSize: true,
  });
  assert.equal(info.isGitRepo, true);
  assert.equal(info.defaultBranch, null);
  assert.ok(info.config?.enabled);
  assert.deepEqual(info.pools, []);
  await assert.rejects(before({ cwd }), /initial commit/);
});

test("archive falls back after the recorded base disappears, detaches clean work and notifies on unmerged commits", async (t) => {
  const { before, after, root, pool, notifications, state } = await fixture(t);
  for (const dirty of [false, true]) {
    await git(root, "branch", "temporary");
    const request = await before({ refName: "temporary" });
    await after(request);
    await git(root, "branch", "-D", "temporary");
    if (dirty) await git(pool.path, "commit", "--allow-empty", "-m", "pending");
    await after(request, true);
    const result = await state();
    assert.equal(result.status, dirty ? "dirty" : "free");
    assert.equal(
      result.branch,
      dirty ? request.metadata["worktreePool.branch"] : null,
    );
    assert.equal(notifications.length, Number(dirty));
  }
});

test("no resolvable idle base still preserves dirty files and notifies on archive", async (t) => {
  const { before, after, root, pool, notifications, rpc } = await fixture(t);
  const request = await before();
  await after(request);
  await git(root, "update-ref", "-d", "refs/heads/main");
  await writeFile(join(pool.path, "draft"), "keep");
  await after(request, true);
  const info = await rpc(getProjectState, { cwd: root });
  assert.equal(info.defaultBranch, null);
  assert.equal(info.pools[0].status, "dirty");
  assert.equal(info.pools[0].unmergedCount, 0);
  assert.equal(notifications.length, 1);
  assert.ok(await exists(join(pool.path, "draft")));
});

test("symbol-only worktree names use the stable ID for the path and branch", async (t) => {
  const { root, rpc, before } = await fixture(t);
  const config = await rpc(createPool, { cwd: root, items: [{ name: "🚀" }] });
  const added = config.pools[1];
  assert.equal(added.path, join(root, ".worktrees", added.id));
  const request = await before(
    {},
    { "worktreePool.preferredPoolId": added.id },
  );
  assert.ok(
    request.metadata["worktreePool.branch"].startsWith("wt/" + added.id + "-"),
  );
});

test("failed checkout after expansion publishes the persisted worktree", async (t) => {
  const { root, core, paseo, policy, pool } = await fixture(t);
  core.claims.acquire(pool.id);
  let changes = 0;
  const hooks = new Hooks(
    core,
    async () => ({ ...policy, autoCreateOnFull: true }),
    { send: async () => ({ status: "deduplicated" }) },
    () => changes++,
  );
  await assert.rejects(
    hooks.before(
      { source: { kind: "worktree", cwd: root, branchName: "-bad" } },
      paseo,
    ),
    /Invalid branch/,
  );
  assert.equal((await core.store.get(root)).pools.length, 2);
  assert.equal(changes, 1);
});

test("watch ranks all canonical root and subproject IDs independently of host order", async (t) => {
  const { projects, root, core, paseo } = await fixture(t);
  projects.push(
    ...["pkg", "aaa", "bbb", "pkg/nested"].map((name) => ({
      projectId: name,
      projectRootPath: join(root, name),
    })),
    { projectId: "alias", projectRootPath: root },
  );
  const snapshot = () =>
    new Promise<ProjectPoolSummaryDto>((resolve) => {
      const watch = new Watch(core);
      const stop = watch.subscribe(paseo, async (value) => {
        stop();
        resolve(poolWatch.event.parse(value).projects[0]);
      });
    });
  const ordered = ["alias", "test", "aaa", "bbb", "pkg", "pkg/nested"];
  for (const candidates of [
    [...projects],
    [...projects].reverse(),
    projects.filter((p) => p.projectRootPath !== root),
  ]) {
    projects.splice(0, projects.length, ...candidates);
    const p = await snapshot();
    const expected =
      candidates.length === ordered.length ? ordered : ordered.slice(2);
    assert.equal(p.projectId, expected[0]);
    assert.deepEqual(p.projectIds, expected);
  }
});

test(
  "disk measurement returns partial totals within the budget and streams each remaining result, two at a time",
  { timeout: 60000 },
  async (t) => {
    const { rpc, root, core, paseo, handlers } = await fixture(t);
    const { pools } = await rpc(createPool, {
      cwd: root,
      items: [{ name: "two" }, { name: "three" }, { name: "four" }],
    });
    const measure = core.disk.measure.bind(core.disk);
    const gates = new Map<string, () => void>();
    let active = 0,
      peak = 0;
    const calls: string[] = [];
    t.mock.method(core.disk, "measure", async (path: string) => {
      calls.push(path);
      peak = Math.max(peak, ++active);
      if (path !== pools[1].path)
        await new Promise<void>((resume) => gates.set(path, resume));
      try {
        return await measure(path);
      } finally {
        active--;
      }
    });
    let receive: (project: ProjectPoolSummaryDto) => void;
    const next = () =>
      new Promise<ProjectPoolSummaryDto>((done) => {
        receive = done;
      });
    const initial = next();
    const release = handlers.get(poolWatch.name)!(
      {},
      {
        paseo,
        push: async (data: unknown) => {
          receive(poolWatch.event.parse(data).projects[0]);
        },
      },
    );
    t.after(release);
    await initial;
    const first = next();
    let start = 0;
    const request = core.disk.request.bind(core.disk);
    let markRepeated!: () => void;
    const repeated = new Promise<void>((resolve) => {
      markRepeated = resolve;
    });
    let scheduled = 0;
    t.mock.method(core.disk, "request", (path: string, changed: () => void) => {
      if (!start) start = Date.now();
      if (++scheduled === 5) markRepeated();
      return request(path, changed);
    });
    const info = await rpc(getProjectState, {
      cwd: root,
      includeDiskSize: true,
    });
    assert.ok(Date.now() - start < 2500);
    const streamed = await first;
    for (const i of [0, 2, 3]) assert.ok(info.pools[i].diskPending);
    assert.ok(streamed.pools[1].diskBytes);
    if (!info.pools[1].diskPending)
      assert.equal(streamed.pools[1].diskBytes, info.pools[1].diskBytes);
    assert.equal(calls.length, 3);
    const again = rpc(getProjectState, {
      cwd: root,
      poolId: pools[3].id,
      includeDiskSize: true,
    });
    await repeated;
    for (const i of [2, 0, 3]) {
      const event = next();
      gates.get(pools[i].path)!();
      const updated = await event;
      assert.ok(updated.pools[i].diskBytes);
      assert.equal(updated.pools[i].diskBytes, core.disk.get(pools[i].path));
      assert.ok(!updated.pools[i].diskPending);
    }
    const last = (await again).pools[3];
    assert.ok(last.diskPending || last.diskBytes);
    assert.deepEqual(
      calls,
      pools.map((p) => p.path),
    );
    assert.equal(peak, 2);
  },
);

test("discard_and_release tolerates unremovable empty dirs, rethrows when untracked files remain, and still publishes watch updates on failure", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) {
    t.skip("requires non-root user for chmod read-only directory test");
    return;
  }
  const { rpc, key, pool, paseo, handlers, state } = await fixture(t);
  const emptyParent = join(pool.path, ".tmp-empty");
  const stuckParent = join(pool.path, ".tmp-stuck");
  t.after(async () => {
    await chmod(emptyParent, 0o755).catch(() => {});
    await chmod(stuckParent, 0o755).catch(() => {});
  });

  // Case 1: unremovable empty dir (e.g. root-owned Docker temp dir) ->
  // git clean -fd deletes normal untracked files and exits non-zero only on the empty dir;
  // git status is clean so discard_and_release detaches to main cleanly.
  await git(pool.path, "checkout", "-b", "wt/stuck-branch");
  await mkdir(join(emptyParent, "inner"), { recursive: true });
  await chmod(emptyParent, 0o555);
  await writeFile(join(pool.path, "note.txt"), "discard me");
  assert.equal((await state()).status, "dirty");
  await rpc(resolveDirty, {
    ...key,
    action: "discard_and_release",
    confirmDiscard: true,
  });
  const released = await state();
  assert.equal(released.status, "free");
  assert.equal(released.branch, null);
  await chmod(emptyParent, 0o755);
  await rm(emptyParent, { recursive: true, force: true });

  // Case 2: unremovable dir containing a real untracked file ->
  // git reset resets tracked edits, git clean fails with Permission denied,
  // discard_and_release rethrows AND mutate's finally publishes the updated watch state.
  await writeFile(join(pool.path, "README"), "tracked edit");
  await git(pool.path, "add", "README");
  await git(pool.path, "commit", "-m", "seed tracked");
  await writeFile(join(pool.path, "README"), "modified tracked");
  await mkdir(stuckParent, { recursive: true });
  await writeFile(join(stuckParent, "stuck.txt"), "cannot remove");
  await chmod(stuckParent, 0o555);

  let receive!: (projects: ProjectPoolSummaryDto[]) => void;
  const next = () =>
    new Promise<ProjectPoolSummaryDto[]>((resolve) => {
      receive = resolve;
    });
  const initial = next();
  const stop = handlers.get(poolWatch.name)!(
    {},
    {
      paseo,
      push: async (data: unknown) => {
        receive(poolWatch.event.parse(data).projects);
      },
    },
  );
  t.after(stop);
  const before = (await initial)[0].pools[0];
  assert.equal(before.dirtyFileCount, 2);

  const afterFailure = next();
  await assert.rejects(
    rpc(resolveDirty, {
      ...key,
      action: "discard_and_release",
      confirmDiscard: true,
    }),
    /Permission denied|failed to remove/i,
  );
  const updated = (await afterFailure)[0].pools[0];
  assert.equal(updated.status, "dirty");
  assert.equal(updated.dirtyFileCount, 1);
  assert.deepEqual(updated.dirtyFiles, [".tmp-stuck"]);

  await chmod(stuckParent, 0o755);
  await rpc(resolveDirty, {
    ...key,
    action: "discard_and_release",
    confirmDiscard: true,
  });
  assert.equal((await state()).status, "free");
});

test("multi-client watch survives later subscriber disconnect, abort signal and ended call scopes", async (t) => {
  const { root, pool, core, paseo } = await fixture(t);
  const timer = t.mock.method(globalThis, "setTimeout");
  const scoped = (disposed: () => boolean) =>
    ({
      projects: {
        list: async () => {
          if (disposed()) throw Error("Plugin call scope ended");
          return paseo.projects.list();
        },
      },
      workspaces: {
        list: async (input: Parameters<typeof paseo.workspaces.list>[0]) => {
          if (disposed()) throw Error("Plugin call scope ended");
          return paseo.workspaces.list(input);
        },
      },
    }) as unknown as typeof paseo;

  let desktopClosed = false;
  let mobileClosed = false;
  let tabletClosed = false;
  const desktopPaseo = scoped(() => desktopClosed);
  const mobilePaseo = scoped(() => mobileClosed);
  const tabletPaseo = scoped(() => tabletClosed);

  const watch = new Watch(core);
  const desktopEvents: ProjectPoolSummaryDto[][] = [];
  let waitDesktop!: (projects: ProjectPoolSummaryDto[]) => void;
  const nextDesktop = () =>
    new Promise<ProjectPoolSummaryDto[]>((resolve) => {
      waitDesktop = resolve;
    });

  // 1. Desktop subscribes first, then mobile subscribes and disconnects via cleanup.
  const first = nextDesktop();
  const stopDesktop = watch.subscribe(desktopPaseo, async (data) => {
    const parsed = poolWatch.event.parse(data).projects;
    desktopEvents.push(parsed);
    waitDesktop?.(parsed);
  });
  t.after(stopDesktop);
  assert.equal((await first)[0].pools[0].status, "free");

  let stopMobile!: () => void;
  const mobileReady = new Promise<void>((resolve) => {
    stopMobile = watch.subscribe(mobilePaseo, async () => resolve());
  });
  t.after(stopMobile);
  await mobileReady;
  mobileClosed = true;
  stopMobile();

  await writeFile(join(pool.path, "from-desktop"), "dirty");
  const afterMobileLeave = nextDesktop();
  watch.changed();
  assert.equal((await afterMobileLeave)[0].pools[0].status, "dirty");

  // 2. Tablet subscribes with AbortSignal; abort removes it and disposes its scope.
  const tabletController = new AbortController();
  const tabletReady = new Promise<void>((resolve) => {
    watch.subscribe(
      tabletPaseo,
      async () => resolve(),
      tabletController.signal,
    );
  });
  await tabletReady;
  tabletClosed = true;
  tabletController.abort();

  await rm(join(pool.path, "from-desktop"));
  const afterTabletAbort = nextDesktop();
  watch.changed();
  assert.equal((await afterTabletAbort)[0].pools[0].status, "free");

  // 3. Even if the FIRST subscriber's scope dies before its cleanup runs, watch fails over
  // immediately to another live subscriber without stalling on the 3s retry timer.
  const backupEvents: ProjectPoolSummaryDto[][] = [];
  let waitBackup!: (projects: ProjectPoolSummaryDto[]) => void;
  const nextBackup = () =>
    new Promise<ProjectPoolSummaryDto[]>((resolve) => {
      waitBackup = resolve;
    });
  const backupInitial = nextBackup();
  const stopBackup = watch.subscribe(paseo, async (data) => {
    const parsed = poolWatch.event.parse(data).projects;
    backupEvents.push(parsed);
    waitBackup?.(parsed);
  });
  t.after(stopBackup);
  await backupInitial;

  desktopClosed = true;
  await writeFile(join(pool.path, "failover"), "dirty");
  const afterFailover = nextBackup();
  watch.changed();
  assert.equal((await afterFailover)[0].pools[0].status, "dirty");
  assert.equal(
    timer.mock.calls.filter((c) => c.arguments[1] === 3000).length,
    0,
  );
  assert.ok(desktopEvents.length >= 3);
  assert.ok(backupEvents.length >= 2);
  await rm(join(pool.path, "failover"));
  assert.equal((await core.store.get(root)).pools.length, 1);
});

test("detached automatic cache cleanup uses long-lived background client after hook scope ends", async (t) => {
  const { root, pool, core, paseo, policy } = await fixture(t);
  let scopedClosed = false;
  const scopedPaseo = {
    projects: {
      list: async () => {
        if (scopedClosed) throw Error("Plugin call scope ended");
        return paseo.projects.list();
      },
    },
    workspaces: {
      list: async (input: Parameters<typeof paseo.workspaces.list>[0]) => {
        if (scopedClosed) throw Error("Plugin call scope ended");
        return paseo.workspaces.list(input);
      },
    },
  } as unknown as typeof paseo;

  const cacheDir = join(pool.path, ".next/cache");
  const cacheFile = join(cacheDir, "item");
  await mkdir(cacheDir, { recursive: true });
  await writeFile(cacheFile, "x".repeat(16 * 1024));
  const old = new Date(Date.now() - 3 * 86400_000);
  await utimes(cacheFile, old, old);
  await utimes(cacheDir, old, old);

  let waitingCleanup = false;
  let cleanedResolve!: () => void;
  const cleaned = new Promise<void>((resolve) => {
    cleanedResolve = resolve;
  });
  const hooks = new Hooks(
    core,
    async () => ({
      ...policy,
      autoCleanBuildArtifacts: true,
      autoCleanSizeThresholdGb: 1 / (1024 * 1024),
      autoCleanMaxAgeDays: 1,
    }),
    { send: async () => ({ status: "deduplicated" }) },
    () => {
      if (waitingCleanup) cleanedResolve();
    },
    undefined,
    paseo,
  );

  const req = await hooks.before(
    { source: { kind: "worktree", cwd: root }, metadata: {} },
    scopedPaseo,
  );
  assert.ok(req);
  const workspace = {
    id: "w",
    projectId: "test",
    name: "w",
    cwd: req.source.path,
    archivedAt: null,
    untrusted: false,
    metadata: req.metadata,
  };
  await hooks.created(workspace, scopedPaseo);
  await hooks.archived(workspace, scopedPaseo);
  // Immediately dispose the hook-scoped client once archived() returns.
  scopedClosed = true;
  waitingCleanup = true;
  await cleaned;
  // Let the post-cleanup watermark measurement finish before test teardown deletes tmp.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(await exists(cacheFile), false);
});
