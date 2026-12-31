import { Hooks } from "../server/hooks";
import { GlobalSettingsSchema } from "../shared/settings";
import { symlink } from "node:fs/promises";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fixture } from "./support";
import { git, exists } from "../server/git-ops";
import {
  createPool,
  deletePool,
  getProjectState,
  resolveDirty,
  setProjectConfig,
  updatePool,
  poolWatch,
} from "../shared/contracts";

test("source resolution, bypass, project binding and monorepo placement", async (t) => {
  const { before, root, pool, projects, after } = await fixture(t);
  assert.equal(await before({ kind: "directory", path: root }), undefined);
  assert.equal(await before({ githubPrNumber: 8 }), undefined);
  assert.equal(
    await before({ checkoutSource: { kind: "change_request", number: 2 } }),
    undefined,
  );
  assert.equal(await before({}, { "worktreePool.bypass": true }), undefined);
  assert.equal(await before({ projectId: "missing" }), undefined);
  const request = await before({ cwd: join(root, "pkg") }, { other: 1 });
  assert.deepEqual(request.source, {
    kind: "directory",
    path: join(pool.path, "pkg"),
    projectId: "test",
  });
  assert.equal(request.metadata.other, 1);
  await after(request);
  await after(request, true);
  assert.equal(
    (await before({ projectId: "test", cwd: undefined })).source.projectId,
    "test",
  );
  projects.length = 0;
  assert.equal(await before(), undefined);
});
test("concurrent reservation, preferred pool, expansion limit and local exclude", async (t) => {
  const { before, root, pool, policy } = await fixture(t);
  const results = await Promise.allSettled([before(), before()]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  await assert.rejects(before(), /Pool full: one leased/);
  policy.autoCreateOnFull = true;
  await assert.rejects(
    before({}, { "worktreePool.preferredPoolId": pool.id }),
    /unavailable.*no other free worktrees/,
  );
  await mkdir(join(root, ".worktrees/worktree1"));
  policy.autoCreateMaxPools = 2;
  assert.equal(
    (await before()).source.path,
    join(root, ".worktrees/worktree2"),
  );
  await assert.rejects(before(), /Pool full/);
  assert.equal(
    (await readFile(join(root, ".git/info/exclude"), "utf8"))
      .split("\n")
      .filter((s) => s === "/.worktrees/").length,
    1,
  );
  assert.equal(await git(root, "status", "--porcelain"), "");
});
test("archive guards claims, other owners and external branch changes", async (t) => {
  const { before, after, pool, active, rpc, key, state } = await fixture(t);
  const request = await before({ branchName: "mine" });
  await after(request, true);
  assert.equal((await state()).branch, "mine");
  await after(request);
  active.push({
    id: "other",
    workspaceDirectory: pool.path + "/pkg",
    name: "other",
    status: "idle",
  });
  await after(request, true);
  assert.equal((await state()).branch, "mine");
  await assert.rejects(
    rpc(deletePool, { ...key, mode: "delete_disk", force: true }),
    /leased/,
  );
  active.length = 0;
  await git(pool.path, "checkout", "-b", "external");
  await after(request, true);
  assert.equal((await state()).branch, "external");
});
test("dirty archive preserves files, reopens only on active project, confirmed discard releases", async (t) => {
  const {
    before,
    after,
    pool,
    root,
    rpc,
    key,
    state,
    notifications,
    reopened,
    projects,
  } = await fixture(t);
  const request = await before();
  await after(request);
  const file = join(pool.path, "draft");
  await writeFile(file, "pending");
  await after(request, true);
  assert.equal(await readFile(file, "utf8"), "pending");
  assert.equal((await state()).status, "dirty");
  assert.equal(notifications[0].key, "dirty:" + pool.id + ":w");
  assert.equal(notifications[0].open?.type, "screen");
  await assert.rejects(
    rpc(deletePool, { ...key, mode: "delete_disk" }),
    /Confirm/,
  );
  assert.equal(
    (await rpc(resolveDirty, { ...key, action: "reopen_workspace" }))
      .reopenedWorkspaceId,
    "new",
  );
  assert.deepEqual(reopened, [
    {
      source: { kind: "directory", path: pool.path, projectId: "test" },
      metadata: {
        "worktreePool.poolId": pool.id,
        "worktreePool.poolPath": pool.path,
        "worktreePool.poolName": "one",
        "worktreePool.repoRoot": root,
      },
    },
  ]);
  projects.length = 0;
  await assert.rejects(
    rpc(resolveDirty, { ...key, action: "reopen_workspace" }),
    /active project/,
  );
  await assert.rejects(
    rpc(resolveDirty, { ...key, action: "discard_and_release" }),
    /Confirm/,
  );
  await rpc(resolveDirty, {
    ...key,
    action: "discard_and_release",
    confirmDiscard: true,
  });
  assert.equal(await exists(file), false);
  assert.equal((await state()).status, "free");
});
test("stash preserves untracked files and detached commits on a backup branch", async (t) => {
  const { pool, before, after, key, rpc, state, notifications } =
    await fixture(t);
  const request = await before();
  await after(request);
  await git(pool.path, "checkout", "--detach");
  await writeFile(join(pool.path, "pkg/file"), "new");
  await git(pool.path, "commit", "-am", "unmerged");
  const head = await git(pool.path, "rev-parse", "HEAD");
  await after(request, true);
  assert.equal(notifications.length, 1);
  assert.equal((await state()).unmergedCount, 1);
  await writeFile(join(pool.path, "draft"), "keep");
  await rpc(resolveDirty, { ...key, action: "stash_and_release" });
  assert.equal(await git(pool.path, "show", "stash^3:draft"), "keep");
  assert.equal(
    await git(
      pool.path,
      "for-each-ref",
      "--format=%(objectname)",
      "refs/heads/backup",
    ),
    head,
  );
  assert.equal((await state()).status, "free");
});
test("CRUD imports linked trees, omits managed trees and rolls back failed batches", async (t) => {
  const { root, tmp, pool, rpc, key, active, patches, after } =
    await fixture(t);
  const path = join(tmp, "existing"),
    managed = join(tmp, "managed");
  for (const p of [path, managed])
    await git(root, "worktree", "add", "--detach", p, "HEAD");
  const admin = await git(managed, "rev-parse", "--absolute-git-dir");
  await mkdir(join(admin, "paseo"));
  await writeFile(join(admin, "paseo/worktree.json"), "{}");
  const info = await rpc(getProjectState, {
    cwd: root,
    includeCandidates: true,
    includeDiskSize: true,
  });
  assert.deepEqual(
    info.candidates?.map((p) => p.path),
    [path],
  );
  assert.ok(info.pools[0].diskBytes || info.pools[0].diskPending);
  await assert.rejects(
    rpc(createPool, {
      cwd: root,
      items: [{ name: "two" }, { name: "bad", path: managed }],
    }),
  );
  assert.ok(!(await exists(join(root, ".worktrees/two"))));
  await rpc(createPool, {
    cwd: root,
    items: [{ name: "two", path, notes: "imported" }],
  });
  assert.equal(
    (await rpc(getProjectState, { cwd: root })).pools[1].notes,
    "imported",
  );
  active.push({
    id: "a",
    workspaceDirectory: pool.path,
    name: "opened",
    status: "idle",
  });
  await after({ source: { path: pool.path }, metadata: {} });
  const updated = await rpc(updatePool, {
    ...key,
    patch: { moveOrder: "down", name: "new", notes: "ok" },
  });
  assert.equal(updated.pools[1].notes, "ok");
  assert.equal(patches.length, 2);
  active.length = 0;
  await rpc(deletePool, { ...key, mode: "unregister_only" });
  assert.ok(await exists(pool.path));
  await rpc(deletePool, {
    ...key,
    poolId: updated.pools[0].id,
    mode: "delete_disk",
  });
  assert.ok(!(await exists(path)));
  await rpc(setProjectConfig, { cwd: root, patch: { enabled: false } });
  assert.equal(
    (await rpc(getProjectState, { cwd: root })).config?.enabled,
    false,
  );
});
test("watch publishes validated snapshot and releases", async (t) => {
  const { handlers, paseo } = await fixture(t);
  const snapshot = await new Promise<unknown>((resolve) => {
    const release = handlers.get(poolWatch.name)!(
      {},
      {
        paseo,
        push: async (value: unknown) => {
          resolve(value);
          release();
        },
      },
    );
  });
  assert.equal(
    poolWatch.event.parse(snapshot).projects[0].pools[0].status,
    "free",
  );
});

test("alias project and workspace paths resolve to the canonical linked tree", async (t) => {
  const { root, tmp, pool, projects, before, after, state, active } =
    await fixture(t);
  const alias = join(tmp, "source-alias");
  await symlink(root, alias, "junction");
  projects[0].projectRootPath = alias;
  const request = await before({ cwd: join(alias, "pkg") });
  assert.equal(request.source.path, join(pool.path, "pkg"));
  await after(request);
  const link = join(tmp, "checkout-alias");
  await symlink(pool.path, link, "junction");
  active.push({
    id: "alias",
    name: "alias",
    workspaceDirectory: join(link, "pkg"),
    status: "idle",
  });
  await after(request, true);
  assert.equal((await state()).status, "leased");
});
test("archive checks the requested base then detaches at the configured idle base", async (t) => {
  const { root, pool, rpc, before, after, state } = await fixture(t);
  await git(root, "checkout", "-b", "alternate");
  await writeFile(join(root, "pkg/file"), "base");
  await git(root, "commit", "-am", "alternate");
  await git(root, "checkout", "main");
  await rpc(setProjectConfig, { cwd: root, patch: { defaultBaseRef: "main" } });
  const request = await before({ refName: "alternate" });
  assert.equal(request.metadata["worktreePool.baseRef"], "alternate");
  assert.equal(await readFile(join(pool.path, "pkg/file"), "utf8"), "base");
  await after(request);
  await after(request, true);
  assert.equal((await state()).status, "free");
  assert.equal(await readFile(join(pool.path, "pkg/file"), "utf8"), "one");
});
test("failed claim publication rolls back the new branch and reservation", async (t) => {
  const { core, paseo, pool, root } = await fixture(t);
  const hooks = new Hooks(
    core,
    async () => GlobalSettingsSchema.parse({}),
    { send: async () => ({ status: "deduplicated" }) },
    () => {
      throw Error("publish failed");
    },
  );
  await assert.rejects(
    hooks.before(
      { source: { kind: "worktree", cwd: root, branchName: "rollback" } },
      paseo,
    ),
    /publish failed/,
  );
  assert.ok(!core.claims.has(pool.id));
  assert.equal(await git(pool.path, "branch", "--show-current"), "");
  await assert.rejects(
    git(root, "show-ref", "--verify", "refs/heads/rollback"),
  );
});
test("registry writes for different repositories do not lose updates", async (t) => {
  const { core, root, tmp } = await fixture(t);
  const config = await core.store.get(root);
  await Promise.all(
    ["another", "third"].map((name) =>
      core.store.save({ ...config, repoRoot: join(tmp, name), pools: [] }),
    ),
  );
  assert.equal((await core.store.list()).length, 3);
});

test("cancelled creation leaves the worktree free", async (t) => {
  const { handlers, root, paseo, state } = await fixture(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    handlers.get("workspace.create.before")!(
      { request: { source: { kind: "worktree", cwd: root } } },
      { paseo, signal: controller.signal },
    ),
    { name: "AbortError" },
  );
  assert.equal((await state()).status, "free");
});

test("numeric moveOrder persists the target index used by drag and automatic assignment", async (t) => {
  const { rpc, root, key, pool, before } = await fixture(t);
  const config = await rpc(createPool, {
    cwd: root,
    items: [{ name: "two" }, { name: "three" }],
  });
  await rpc(updatePool, { ...key, patch: { moveOrder: 2 } });
  const info = await rpc(getProjectState, { cwd: root });
  assert.deepEqual(
    info.pools.map((p) => p.id),
    [config.pools[1].id, config.pools[2].id, pool.id],
  );
  assert.equal((await before()).source.path, config.pools[1].path);
  await assert.rejects(
    before({}, { "worktreePool.preferredPoolId": config.pools[1].id }),
    new RegExp(
      `Preferred worktree unavailable:.*free alternatives:.*${config.pools[2].id}`,
    ),
  );
});
