import test from "node:test";
import assert from "node:assert/strict";
import { writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { fixture } from "./support";
import { listAllActiveWorkspaces, type Paseo } from "../server/paseo-queries";
import { git, inspectPoolGitState, releaseDirty } from "../server/git-ops";
import { Claims } from "../server/repo-mutex";
test("pagination includes background workspaces, deduplicates and refuses stalled cursors", async () => {
  const calls: string[] = [];
  const paseo = {
    workspaces: {
      list: async ({
        page,
        includeBackground,
      }: {
        page: { cursor?: string; limit: number };
        includeBackground: boolean;
      }) => {
        assert.equal(page.limit, 200);
        assert.ok(includeBackground);
        calls.push(page.cursor ?? "");
        return {
          entries: Array.from({ length: 200 }, (_, i) => ({
            id: String(i + (page.cursor ? 199 : 0)),
          })),
          pageInfo: {
            hasMore: !page.cursor || calls.length > 2,
            nextCursor: "next",
          },
        };
      },
    },
  } as unknown as Paseo;
  assert.equal((await listAllActiveWorkspaces(paseo)).length, 399);
  assert.deepEqual(calls, ["", "next"]);
  await assert.rejects(listAllActiveWorkspaces(paseo), /pagination/);
});
test("expired tokens cannot release successor claims", () => {
  let now = 0;
  const claims = new Claims(() => now);
  const old = claims.acquire("x");
  now = 44999;
  assert.throws(() => claims.acquire("x"));
  now++;
  const token = claims.acquire("x");
  claims.release("x", old);
  assert.ok(claims.has("x"));
  claims.release("x", token);
  assert.ok(!claims.has("x"));
});
test("owners include subdirectories, missing wins and sibling prefixes never match", async (t) => {
  const { active, pool, state } = await fixture(t);
  for (const [id, path] of [
    pool.path,
    pool.path + "/pkg",
    pool.path + "2",
  ].entries())
    active.push({
      id: String(id),
      workspaceDirectory: path,
      name: "title",
      status: "idle",
    });
  assert.equal((await state()).ownerWorkspaces.length, 2);
  assert.equal((await state()).status, "leased");
  await rename(pool.path, pool.path + "-gone");
  assert.equal((await state()).status, "missing");
});
test("branch-off has no upstream, handles duplicates and rollback removes only new branches", async (t) => {
  const { before, after, root, pool } = await fixture(t);
  await git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  await git(root, "config", "branch.autoSetupMerge", "always");
  const request = await before({
    branchName: "topic",
    refName: "refs/remotes/origin/main",
  });
  await assert.rejects(git(pool.path, "rev-parse", "@{upstream}"));
  await after(request);
  await after(request, true);
  assert.equal(await git(pool.path, "branch", "--show-current"), "");
  await git(root, "branch", "old");
  await git(root, "rm", "-r", "pkg");
  await git(root, "commit", "-m", "remove");
  await git(root, "checkout", "old");
  await assert.rejects(
    before({ cwd: join(root, "pkg"), branchName: "topic", refName: "main" }),
  );
  await assert.rejects(git(root, "show-ref", "--verify", "refs/heads/topic-2"));
  assert.ok(await git(root, "show-ref", "--verify", "refs/heads/topic"));
  assert.equal(await git(pool.path, "branch", "--show-current"), "");
  await assert.rejects(before({ refName: " " }), /Invalid/);
  const second = await before({ branchName: "topic" });
  assert.equal(second.metadata["worktreePool.branch"], "topic-2");
});
test("checkout detects conflicts and tracks remote, pushed commits release", async (t) => {
  const { root, pool, before, after, state } = await fixture(t);
  await assert.rejects(
    before({ action: "checkout", refName: "main" }),
    /already in/,
  );
  await git(root, "remote", "add", "origin", root);
  await git(root, "update-ref", "refs/remotes/origin/topic", "HEAD");
  const request = await before({
    action: "checkout",
    refName: "refs/remotes/origin/topic",
  });
  assert.equal(
    await git(pool.path, "rev-parse", "--abbrev-ref", "@{upstream}"),
    "origin/topic",
  );
  await after(request);
  await writeFile(join(pool.path, "pkg/file"), "two");
  await git(pool.path, "commit", "-am", "ahead");
  assert.equal((await state()).unmergedCount, 1);
  await git(pool.path, "update-ref", "refs/remotes/origin/topic", "HEAD");
  await after(request, true);
  assert.equal((await state()).status, "free");
  assert.equal((await state()).branch, null);
});
test("patch-equivalent commit recognized by cherry", async (t) => {
  const { root, pool } = await fixture(t);
  await git(pool.path, "checkout", "-b", "topic");
  for (const path of [pool.path, root]) {
    await writeFile(join(path, "pkg/file"), "same");
    await git(path, "commit", "-am", path);
  }
  assert.equal((await inspectPoolGitState(pool.path, "main")).unmergedCount, 0);
});

test("existing local checkout keeps its branch and does not create another", async (t) => {
  const { root, pool, before } = await fixture(t);
  await git(root, "branch", "topic");
  const request = await before({
    action: "checkout",
    refName: "refs/heads/topic",
  });
  assert.equal(request.metadata["worktreePool.branch"], "topic");
  assert.equal(await git(pool.path, "branch", "--show-current"), "topic");
});

test("a detached commit under a punctuation-only name is backed up before release", async (t) => {
  const { root, tmp } = await fixture(t);
  const path = join(tmp, "+++");
  await git(root, "worktree", "add", "--detach", path);
  await writeFile(join(path, "pkg/file"), "change");
  await git(path, "commit", "-am", "detached");
  const head = await git(path, "rev-parse", "HEAD");
  const short = await git(path, "rev-parse", "--short", "HEAD");
  await releaseDirty(path, "main", false);
  assert.equal(
    await git(root, "rev-parse", "backup/worktree-pool-pool-" + short),
    head,
  );
  assert.equal(
    await git(path, "rev-parse", "HEAD"),
    await git(root, "rev-parse", "main"),
  );
});

test("inspectPoolGitState extracts UTF-8 and renamed dirty file paths capped at five", async (t) => {
  const { pool } = await fixture(t);
  for (const name of ["a.js", "b.js", "c.js", "d.js", "中文说明.md", "z.js"])
    await writeFile(join(pool.path, name), "x");
  await git(pool.path, "mv", "pkg/file", "pkg/renamed.txt");
  const state = await inspectPoolGitState(pool.path, "main");
  assert.equal(state.dirtyFileCount, 7);
  assert.equal(state.dirtyFiles.length, 5);
  assert.ok(state.dirtyFiles.includes("pkg/renamed.txt"));
  assert.ok(
    !state.dirtyFiles.some((f) => f.includes("\\")),
    "expected unescaped paths",
  );
});
