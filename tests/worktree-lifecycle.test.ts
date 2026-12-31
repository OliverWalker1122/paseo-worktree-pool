import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { exists, git, pruneMergedBranch } from "../server/git-ops";
import { Hooks } from "../server/hooks";
import {
  readWorktreeLifecycle,
  runWorktreeLifecycleCommands,
} from "../server/worktree-lifecycle";
import { createPool } from "../shared/contracts";
import { GlobalSettingsSchema } from "../shared/settings";
import { fixture } from "./support";

if (process.platform === "win32") {
  test("Windows 共享路径不执行可能回退到系统目录的命令", async () => {
    const options = {
      repoRoot: "\\\\host\\share",
      worktreePath: "\\\\host\\share\\pool",
      branch: "test",
      timeoutMs: 1000,
      kind: "setup" as const,
    };
    await runWorktreeLifecycleCommands([], options);
    await assert.rejects(
      runWorktreeLifecycleCommands(["echo test"], options),
      /drive path/,
    );
  });
}

async function hasBranch(root: string, branch: string) {
  try {
    await git(root, "show-ref", "--verify", "--quiet", "refs/heads/" + branch);
    return true;
  } catch {
    return false;
  }
}

test("auto-generated branches prune on clean merge or empty release, while explicit, pushed-only and dirty branches stay", async (t) => {
  const { root, pool, before, after, state } = await fixture(t);

  // 1. Auto branch with 0 commits is pruned on clean archive.
  const empty = await before();
  const emptyBranch = empty.metadata["worktreePool.branch"] as string;
  assert.equal(empty.metadata["worktreePool.autoBranch"], true);
  await after(empty);
  await after(empty, true);
  assert.equal((await state()).status, "free");
  assert.equal(await hasBranch(root, emptyBranch), false);

  // 2. Auto branch with commit merged into main is pruned on clean archive.
  const merged = await before();
  const mergedBranch = merged.metadata["worktreePool.branch"] as string;
  await after(merged);
  await writeFile(join(pool.path, "pkg/file"), "merged-work");
  await git(pool.path, "commit", "-am", "merged commit");
  await git(root, "merge", "--ff-only", mergedBranch);
  await after(merged, true);
  assert.equal((await state()).status, "free");
  assert.equal(await hasBranch(root, mergedBranch), false);

  // 3. Auto branch pushed to origin but NOT merged into main releases to free yet keeps the branch.
  await git(root, "remote", "add", "origin", root);
  const pushed = await before();
  const pushedBranch = pushed.metadata["worktreePool.branch"] as string;
  await after(pushed);
  await writeFile(join(pool.path, "pkg/file"), "pr-work");
  await git(pool.path, "commit", "-am", "pr commit");
  await git(
    pool.path,
    "update-ref",
    "refs/remotes/origin/" + pushedBranch,
    "HEAD",
  );
  await after(pushed, true);
  assert.equal((await state()).status, "free");
  assert.equal(await hasBranch(root, pushedBranch), true);

  // 4. Explicit branchName is never marked autoBranch and stays after merge & archive.
  const named = await before({ branchName: "feat/keep-named" });
  assert.equal(named.metadata["worktreePool.autoBranch"], undefined);
  await after(named);
  await after(named, true);
  assert.equal((await state()).status, "free");
  assert.equal(await hasBranch(root, "feat/keep-named"), true);

  // 5. Dirty auto branch stays checked out and is never pruned.
  const dirty = await before();
  const dirtyBranch = dirty.metadata["worktreePool.branch"] as string;
  await after(dirty);
  await writeFile(join(pool.path, "draft"), "pending");
  await after(dirty, true);
  assert.equal((await state()).status, "dirty");
  assert.equal(await hasBranch(root, dirtyBranch), true);
  assert.equal(await pruneMergedBranch(root, dirtyBranch, ["main"]), false);
});

test("paseo.json setup and teardown run with Paseo variables, fallback to repo root without copying, and worktree config overrides", async (t) => {
  const { root, tmp, pool, before, after, state } = await fixture(t);
  const log = join(tmp, "lifecycle.log");
  const marker = join(pool.path, "ephemeral-setup-marker");

  const script = join(tmp, "lifecycle commands.cjs");
  await writeFile(
    script,
    `
    const fs = require('node:fs');
    const phase = process.argv[2];
    const vars = process.env;
    if (vars.PASEO_SOURCE_CHECKOUT_PATH !== ${JSON.stringify(root)}
      || vars.PASEO_ROOT_PATH !== ${JSON.stringify(root)}
      || vars.PASEO_WORKTREE_PATH !== process.cwd()
      || vars.PASEO_BRANCH_NAME !== "feat/hooks"
      || !Number(vars.PASEO_WORKTREE_PORT)
      || vars.BASH_ENV) process.exit(2);
    fs.appendFileSync(${JSON.stringify(log)}, phase + "|" + vars.PASEO_WORKTREE_PORT + "\\n");
    if (phase === "setup") fs.writeFileSync("ephemeral-setup-marker", "ready");
    else fs.unlinkSync("ephemeral-setup-marker");
  `,
  );
  await writeFile(
    join(root, "paseo.json"),
    JSON.stringify({
      worktree: {
        setup: [`node "${script}" setup`],
        teardown: [`node "${script}" teardown`],
      },
    }),
  );

  const prevBashHook = process.env.BASH_ENV;
  process.env.BASH_ENV = join(tmp, "should-not-run.sh");
  t.after(() => {
    if (prevBashHook === undefined) delete process.env.BASH_ENV;
    else process.env.BASH_ENV = prevBashHook;
  });

  const request = await before({ branchName: "feat/hooks" });
  const port = request.metadata["worktreePool.port"];
  assert.equal(typeof port, "number");
  assert.ok((port as number) > 0);
  // Fallback never copies untracked paseo.json into the pooled worktree.
  assert.equal(await exists(join(pool.path, "paseo.json")), false);
  assert.equal(await exists(marker), true);

  await after(request);
  // Archive runs teardown BEFORE git inspection, so removing the untracked marker yields free.
  await after(request, true);
  assert.equal(await exists(marker), false);
  assert.equal((await state()).status, "free");

  // Repeated archive hook for the same workspace ID never runs teardown twice.
  await after(request, true);

  const lines = (await readFile(log, "utf8")).trim().split("\n");
  assert.deepEqual(lines, [`setup|${port}`, `teardown|${port}`]);

  // Worktree-local paseo.json takes precedence over repoRoot paseo.json (including empty setup).
  await writeFile(
    join(pool.path, "paseo.json"),
    JSON.stringify({ worktree: { setup: [] } }),
  );
  const resolved = await readWorktreeLifecycle(pool.path, root);
  assert.deepEqual(resolved.setup, []);
  assert.deepEqual(resolved.teardown, []);
  await rm(join(pool.path, "paseo.json"));
});

test("setup failure, timeout, abort and invalid paseo.json roll back checkout, branch and claim cleanly", async (t) => {
  const { root, core, paseo, policy, pool, state } = await fixture(t);
  const hooks = new Hooks(
    core,
    async () => policy,
    { send: async () => ({ status: "deduplicated" }) },
    () => {},
    1000,
  );

  // 1. Non-zero exit rolls back branch & claim and surfaces stderr.
  await writeFile(
    join(root, "paseo.json"),
    JSON.stringify({
      worktree: { setup: `node -e "console.error('boom');process.exit(2)"` },
    }),
  );
  await assert.rejects(
    hooks.before(
      { source: { kind: "worktree", cwd: root, branchName: "fail-setup" } },
      paseo,
    ),
    /Worktree setup command failed:.*boom/s,
  );
  assert.equal(core.claims.has(pool.id), false);
  assert.equal(await hasBranch(root, "fail-setup"), false);
  assert.equal((await state()).status, "free");

  // 2. Setup exceeding timeout is terminated and rolled back cleanly.
  await writeFile(
    join(root, "paseo.json"),
    JSON.stringify({
      worktree: { setup: `node -e "setTimeout(()=>{}, 5000)"` },
    }),
  );
  await assert.rejects(
    hooks.before(
      { source: { kind: "worktree", cwd: root, branchName: "slow-setup" } },
      paseo,
    ),
    /timed out/,
  );
  assert.equal(core.claims.has(pool.id), false);
  assert.equal(await hasBranch(root, "slow-setup"), false);
  assert.equal((await state()).status, "free");

  // 3. Aborting signal mid-setup cancels and rolls back cleanly.
  const controller = new AbortController();
  const slowHooks = new Hooks(
    core,
    async () => GlobalSettingsSchema.parse({}),
    { send: async () => ({ status: "deduplicated" }) },
    () => {},
    5000,
  );
  const pending = slowHooks.before(
    { source: { kind: "worktree", cwd: root, branchName: "abort-setup" } },
    paseo,
    controller.signal,
  );
  setTimeout(() => controller.abort(), 60);
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(core.claims.has(pool.id), false);
  assert.equal(await hasBranch(root, "abort-setup"), false);
  assert.equal((await state()).status, "free");

  // 4. Malformed paseo.json fails cleanly and rolls back.
  await writeFile(join(root, "paseo.json"), "{ invalid json");
  await assert.rejects(
    slowHooks.before(
      { source: { kind: "worktree", cwd: root, branchName: "bad-json" } },
      paseo,
    ),
    /Failed to parse paseo\.json/,
  );
  assert.equal(core.claims.has(pool.id), false);
  assert.equal(await hasBranch(root, "bad-json"), false);
  assert.equal((await state()).status, "free");
});

test("slow setup on one pool does not block leasing another pool in the same repository", async (t) => {
  const { root, rpc, before, after, tmp } = await fixture(t);
  const { pools } = await rpc(createPool, {
    cwd: root,
    items: [{ name: "two" }],
  });
  const poolOne = pools[0];
  const poolTwo = pools[1];
  const gate = join(tmp, "gate");
  const script = join(tmp, "wait.cjs");
  const started = join(tmp, "started");
  await writeFile(
    script,
    `
    const fs = require("node:fs");
    if (process.cwd() === ${JSON.stringify(poolOne.path)}) {
      fs.writeFileSync(${JSON.stringify(started)}, "");
      const timer = setInterval(() => {
        if (fs.existsSync(${JSON.stringify(gate)})) clearInterval(timer);
      }, 20);
    }
  `,
  );
  await writeFile(
    join(root, "paseo.json"),
    JSON.stringify({ worktree: { setup: `node "${script}"` } }),
  );
  const first = before({}, { "worktreePool.preferredPoolId": poolOne.id });
  const deadline = Date.now() + 10000;
  while (!(await exists(started)) && Date.now() < deadline)
    await new Promise((r) => setTimeout(r, 20));
  assert.ok(await exists(started));
  const second = await before(
    {},
    { "worktreePool.preferredPoolId": poolTwo.id },
  ).finally(() => writeFile(gate, ""));
  assert.equal(second.source.path, poolTwo.path);
  const firstReq = await first;
  await after(firstReq);
  await after(second);
});

test("concurrent archive settlements coalesce teardown to a single run, tolerate failures and skip untrusted workspaces", async (t) => {
  const { root, tmp, core, paseo, policy, pool, state } = await fixture(t);
  const hooks = new Hooks(
    core,
    async () => policy,
    { send: async () => ({ status: "deduplicated" }) },
    () => {},
  );
  const countFile = join(tmp, "teardown-count.log");
  await writeFile(
    join(root, "paseo.json"),
    JSON.stringify({
      worktree: {
        teardown: `node -e "setTimeout(()=>console.log(1),150)" >> "${countFile}"`,
      },
    }),
  );

  // 1. Concurrent settlement calls for the same workspace coalesce into one teardown and both return free.
  const req = await hooks.before(
    { source: { kind: "worktree", cwd: root } },
    paseo,
  );
  assert.ok(req);
  await hooks.created(
    {
      id: "w-concurrent",
      projectId: "test",
      cwd: req.source.path,
      name: "w",
      archivedAt: null,
      untrusted: false,
      metadata: req.metadata,
    },
    paseo,
  );
  const ws = {
    id: "w-concurrent",
    cwd: req.source.path,
    metadata: req.metadata,
  };
  const [a, b] = await Promise.all([
    hooks.settleArchivedWorkspace(ws, paseo),
    hooks.settleArchivedWorkspace(ws, paseo),
  ]);
  assert.equal(a?.status, "free");
  assert.equal(b?.status, "free");
  assert.equal(core.claims.has(pool.id), false);
  assert.equal(
    (await readFile(countFile, "utf8")).trim().split("\n").length,
    1,
  );

  // 2. Untrusted workspace skips teardown completely.
  const req2 = await hooks.before(
    { source: { kind: "worktree", cwd: root } },
    paseo,
  );
  assert.ok(req2);
  await hooks.created(
    {
      id: "w-untrusted",
      projectId: "test",
      cwd: req2.source.path,
      name: "u",
      archivedAt: null,
      untrusted: true,
      metadata: req2.metadata,
    },
    paseo,
  );
  await hooks.archived(
    {
      id: "w-untrusted",
      projectId: "test",
      cwd: req2.source.path,
      name: "u",
      archivedAt: "now",
      untrusted: true,
      metadata: req2.metadata,
    },
    paseo,
  );
  assert.equal((await state()).status, "free");
  assert.equal(
    (await readFile(countFile, "utf8")).trim().split("\n").length,
    1,
  );

  // 3. Failing teardown logs a warning without leaving the worktree claimed/wedged.
  await writeFile(
    join(root, "paseo.json"),
    JSON.stringify({ worktree: { teardown: `node -e "process.exit(1)"` } }),
  );
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(args));
  const req3 = await hooks.before(
    { source: { kind: "worktree", cwd: root } },
    paseo,
  );
  assert.ok(req3);
  await hooks.created(
    {
      id: "w-fail-teardown",
      projectId: "test",
      cwd: req3.source.path,
      name: "f",
      archivedAt: null,
      untrusted: false,
      metadata: req3.metadata,
    },
    paseo,
  );
  const settled = await hooks.settleArchivedWorkspace(
    { id: "w-fail-teardown", cwd: req3.source.path, metadata: req3.metadata },
    paseo,
  );
  assert.equal(settled?.status, "free");
  assert.equal(core.claims.has(pool.id), false);
  assert.ok(
    warnings.some((args) => String(args[0]).includes("teardown failed")),
  );
});
