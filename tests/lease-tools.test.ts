import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PaseoWorkspaceCreateOptions } from "@getpaseo/client";
import { fixture } from "./support";
import { git } from "../server/git-ops";
import { GlobalSettingsSchema } from "../shared/settings";
import {
  archivePoolWorkspace,
  releaseLease,
  resolveDirty,
} from "../shared/contracts";
const toolName = "worktree_pool_lease";
const returnTool = "worktree_pool_release";
const flag = "worktreePool.leaseTools";
const capabilities = {
  tools: true,
  disabledTools: [],
  appendSystemPrompt: true,
};
const brief = {
  title: "Task",
};
async function local(t: TestContext) {
  const f = await fixture(t);
  const agent = {
    id: "caller",
    cwd: f.root,
    workspaceId: "source",
    provider: "codex",
  };
  const handle = {
    setMetadata: (patch: unknown) => {
      f.patches.push(patch);
      return new Promise<void>(() => {});
    },
  };
  const paseo = {
    ...f.paseo,
    agents: {
      ref: () => handle,
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
    },
  };
  const open = (patch: object = {}) =>
    f.handlers.get("agent.open.before")!(
      {
        request: {
          purpose: "interactive",
          agentId: agent.id,
          cwd: f.root,
          labels: {},
          metadata: {},
          tools: [],
          appendSystemPrompt: ["other"],
          capabilities,
          ...patch,
        },
      },
      { paseo },
    );
  const controller = new AbortController();
  const context = { agent, paseo, signal: controller.signal };
  Object.assign(paseo.workspaces, {
    ref: () => ({ refresh: async () => null }),
  });
  return { ...f, open, context, controller };
}

test("Local guard appends once without waiting for metadata, respects prompt and tool capabilities", async (t) => {
  const { open, patches, root, state } = await local(t);
  const result = await open({ cwd: join(root, "pkg") });
  assert.equal(result.tools.length, 2);
  const [tool, release] = result.tools;
  assert.equal(release.name, returnTool);
  assert.equal(tool.name, toolName);
  for (const bad of [
    { title: " " },
    { branchName: "" },
    { baseBranch: " " },
    { title: "x".repeat(121) },
    { preferredPoolId: " " },
  ]) {
    assert.equal(tool.input.safeParse({ ...brief, ...bad }).success, false);
  }
  assert.deepEqual(patches, [{ [flag]: true }]);
  const [other, prompt] = result.appendSystemPrompt;
  assert.equal(other, "other");
  for (const phrase of [
    "read-only",
    "never create, edit, or delete",
    "dispatch write-capable subagents",
    "When a task requires repository edits",
    "leased worktree `path`",
    "every subagent working on that task",
    "worktree_pool_lease({ title })",
    "worktree_pool_release({ workspaceId })",
    "workspaceId",
    "allowDirty: true",
    returnTool,
    toolName,
  ])
    assert.ok(prompt.includes(phrase), "missing prompt phrase: " + phrase);
  for (const removed of [
    "0 pool worktrees occupied",
    "When the user approves code changes",
    "every coding or review subagent dispatch",
    "preferredPoolId?",
  ])
    assert.ok(!prompt.includes(removed), "unexpected stale phrase: " + removed);
  assert.ok(tool.description.includes("title"));
  assert.ok(!tool.description.includes("approved task"));
  assert.ok(tool.description.includes("every subagent working on the task"));
  assert.ok(release.description.includes("workspaceId"));
  for (const key of [
    "title",
    "branchName",
    "baseBranch",
    "preferredPoolId",
    "allowMultiple",
  ] as const) {
    assert.ok(
      tool.input.shape[key].description?.trim(),
      "missing schema description for " + key,
    );
  }
  assert.ok(release.input.shape.workspaceId.description?.trim());
  assert.ok(release.input.shape.allowDirty.description?.trim());
  assert.equal(
    (await open({ ...result, metadata: { [flag]: true } })).appendSystemPrompt
      .length,
    2,
  );
  assert.equal(patches.length, 1);
  const disabled = await open({
    capabilities: { ...capabilities, disabledTools: [toolName, returnTool] },
  });
  assert.deepEqual(patches.at(-1), { [flag]: false });
  assert.deepEqual(disabled.tools, []);
  const partial = await open({
    capabilities: { ...capabilities, disabledTools: [toolName] },
  });
  assert.deepEqual(partial.tools, [release]);
  assert.match(
    disabled.appendSystemPrompt[1],
    /read-only.*dispatch write-capable subagents.*independent pool workspace/,
  );
  assert.ok(!disabled.appendSystemPrompt[1].includes(toolName));
  assert.equal(
    await open({
      capabilities: {
        ...capabilities,
        tools: false,
        appendSystemPrompt: false,
      },
    }),
    undefined,
  );
  assert.deepEqual(
    (
      await open({
        capabilities: { ...capabilities, appendSystemPrompt: false },
      })
    ).appendSystemPrompt,
    ["other"],
  );
  assert.equal((await state()).status, "free");
});

test("open skips nested checkouts including their roots, children, background and history, and tolerates failures", async (t) => {
  const { open, root, core, pool, tmp, patches } = await local(t);
  const nested = join(root, "other");
  await git(root, "worktree", "add", "--detach", nested);
  const sub = join(root, "sub");
  await mkdir(join(sub, ".git"), { recursive: true });
  const alias = join(tmp, "alias");
  await symlink(nested, alias, "junction");
  for (const cwd of [
    pool.path,
    join(pool.path, "pkg"),
    tmp,
    nested,
    join(nested, "pkg"),
    alias,
    sub,
  ])
    assert.equal(await open({ cwd }), undefined);
  for (const patch of [
    { purpose: "history" },
    { background: true },
    { labels: { "paseo.parent-agent-id": "parent" } },
  ])
    assert.equal(await open(patch), undefined);
  assert.equal(patches.length, 0);
  const config = await core.store.get(root);
  await core.store.save({ ...config, enabled: false });
  assert.equal(await open(), undefined);
  await core.store.save(config);
  assert.ok(await open());
  t.mock.method(console, "warn", () => {});
  assert.equal(await open({ cwd: join(root, "missing") }), undefined);
  await writeFile(join(tmp, "registry.json"), "bad json");
  assert.equal(await open(), undefined);
});

test("lease rejects linked worktrees, missing projects, disabled pools and cancellation before creation", async (t) => {
  const { open, context, core, root, tmp, pool, controller, reopened } =
    await local(t);
  const [tool] = (await open()).tools;
  for (const [cwd, error] of [
    [pool.path, /main checkout/],
    [tmp, /Unknown Git project/],
  ] as const) {
    context.agent.cwd = cwd;
    await assert.rejects(tool.execute(brief, context), error);
  }
  context.agent.cwd = root;
  controller.abort();
  await assert.rejects(tool.execute(brief, context), /abort/i);
  await core.store.save({ ...(await core.store.get(root)), enabled: false });
  await assert.rejects(tool.execute(brief, context), /not enabled/);
  assert.deepEqual(reopened, []);
});

test("failed creation archives only a provisioned workspace and preserves the original error", async (t) => {
  const { open, context, before, after, state } = await local(t);
  const [tool] = (await open()).tools;
  let provision = false;
  let request: Awaited<ReturnType<typeof before>>;
  let id: string | undefined;
  const archives: string[] = [];
  Object.assign(context.paseo.workspaces, {
    create: async (input: PaseoWorkspaceCreateOptions) => {
      id = input.workspaceId;
      if (provision) {
        request = await before(input.source, input.metadata);
        await after(request);
      }
      throw Error("creation failed");
    },
    ref: (key: string) => ({
      refresh: async () => {
        if (key === "source") return null;
        assert.equal(key, id);
        return provision
          ? { id, background: true, metadata: request.metadata }
          : null;
      },
    }),
    archive: async (key: string) => {
      archives.push(key);
      await after(request, true);
    },
  });
  await assert.rejects(tool.execute(brief, context), /creation failed/);
  assert.deepEqual(archives, []);
  provision = true;
  await assert.rejects(tool.execute(brief, context), /creation failed/);
  assert.deepEqual(archives, [id]);
  assert.equal((await state()).branch, null);
  assert.equal((await state()).status, "free");
});

test("legacy settings and reset enable every preset and strip obsolete keys", () => {
  for (const saved of [{}, { autoCreateOnFull: true }]) {
    const settings = GlobalSettingsSchema.parse(saved);
    assert.deepEqual(
      GlobalSettingsSchema.parse({ ...saved, legacyRemovedOption: false }),
      settings,
    );
    assert.deepEqual(settings.cleanLanguages, {
      rust: true,
      node: true,
      python: true,
    });
  }
  assert.deepEqual(
    GlobalSettingsSchema.parse({ cleanLanguages: { node: false } })
      .cleanLanguages,
    { rust: true, node: false, python: true },
  );
});

test("lease cannot silently create an ordinary worktree if the project changes during creation", async (t) => {
  const { before, root, pool, projects, core, state } = await local(t);
  const meta = { "worktreePool.leasedByAgentId": "caller" };
  await assert.rejects(before({ cwd: pool.path }, meta), /main checkout/);
  await core.store.save({ ...(await core.store.get(root)), enabled: false });
  await assert.rejects(before({}, meta), /not enabled/);
  assert.equal(await before(), undefined);
  projects.length = 0;
  await assert.rejects(before({}, meta), /Unknown Git project/);
  assert.equal((await state()).status, "free");
});

test(
  "unmatched or disabled projects clear stale lease metadata without awaiting the opening agent",
  { timeout: 30000 },
  async (t) => {
    const { open, core, root, pool, tmp, patches } = await local(t);
    for (const cwd of [tmp, pool.path]) {
      assert.equal(await open({ cwd, metadata: { [flag]: true } }), undefined);
    }
    const config = await core.store.get(root);
    await core.store.save({ ...config, enabled: false });
    for (const value of [true, false]) {
      assert.equal(await open({ metadata: { [flag]: value } }), undefined);
    }
    assert.equal(await open(), undefined);
    assert.deepEqual(
      patches,
      Array.from({ length: 4 }, () => ({ [flag]: null })),
    );
  },
);

// Exercise the registered tools, hooks and RPC against real linked checkouts.
async function session(t: TestContext) {
  const f = await local(t);
  const { context, active, handlers, projects, root } = f;
  const { paseo, agent } = context;
  const cwd = join(root, "pkg");
  agent.cwd = cwd;
  projects.push({ projectId: "pkg", projectRootPath: cwd });
  f.policy.autoCreateOnFull = true;
  const [borrow, giveBack] = (await f.open()).tools;
  const requests: PaseoWorkspaceCreateOptions[] = [];
  const archived: string[] = [];
  const events: Array<() => Promise<void>> = [];
  const controls = {
    hookFirst: false,
    archiveError: false,
    delayCreated: false,
  };
  Object.assign(f.paseo, { agents: paseo.agents });
  Object.assign(paseo.workspaces, {
    ref: (id: string) => ({
      refresh: async () =>
        id === agent.workspaceId
          ? { projectId: "pkg" }
          : active.find((w) => w.id === id),
    }),
    create: async (input: PaseoWorkspaceCreateOptions) => {
      requests.push(input);
      const req = await f.before(input.source, input.metadata);
      const ws = {
        id: input.workspaceId!,
        workspaceDirectory: req.source.path,
        metadata: req.metadata,
        background: input.background,
        name: "task",
        status: "idle",
      };
      active.push(ws);
      if (!controls.delayCreated)
        await handlers.get("workspace.create.after")!(
          { workspace: { ...ws, cwd: ws.workspaceDirectory } },
          { paseo },
        );
      return { current: () => null, refresh: async () => ws };
    },
    archive: async (id: string) => {
      if (controls.archiveError)
        return { error: "Archive denied", archivedAt: null };
      const ws = active.find((w) => w.id === id)!;
      active.splice(active.indexOf(ws), 1);
      archived.push(id);
      const event = () =>
        handlers.get("workspace.archive.after")!(
          { workspace: { ...ws, cwd: ws.workspaceDirectory } },
          { paseo },
        );
      events.push(event);
      if (controls.hookFirst) await event();
      return { error: null, archivedAt: "now" };
    },
  });
  const lease = (patch: object = {}, id = agent.id) =>
    borrow.execute(
      { ...brief, ...patch },
      { ...context, agent: { ...agent, id } },
    );
  const release = (
    workspaceId: string,
    scope: object = {},
    inputPatch: object = {},
  ) =>
    giveBack.execute(
      { workspaceId, ...inputPatch },
      { ...context, agent: { ...agent, ...scope } },
    );
  return { ...f, requests, archived, events, controls, lease, release };
}

test(
  "concurrent calls serialize per conversation, preserve caller project and reuse only matching leases",
  { timeout: 30000 },
  async (t) => {
    const { requests, lease, state, pool } = await session(t);
    const params = {
      branchName: "task",
      baseBranch: "main",
      preferredPoolId: pool.id,
    };
    const [first, again] = await Promise.all([lease(params), lease(params)]);
    const data = first.structuredContent;
    assert.match(data.workspaceId, /^wks_[0-9a-f]{16}$/);
    assert.deepEqual(data, {
      workspaceId: data.workspaceId,
      poolId: pool.id,
      poolName: pool.name,
      path: join(pool.path, "pkg"),
      branch: "task",
      reused: false,
    });
    assert.deepEqual(again.structuredContent, { ...data, reused: true });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].background, true);
    assert.ok(!("agent" in requests[0]));
    assert.equal(requests[0].source.projectId, "pkg");
    assert.deepEqual((await state()).ownerWorkspaces, [
      {
        id: data.workspaceId,
        title: "task",
        status: "idle",
        background: true,
        leasedByAgentId: "caller",
        leasedByWorkspaceId: "source",
      },
    ]);
    for (const patch of [
      { branchName: "other" },
      { preferredPoolId: "other" },
    ]) {
      const error = await lease(patch);
      assert.equal(error.isError, true);
      assert.ok(error.text.includes(data.workspaceId));
      assert.match(error.text, /branch=task.*allowMultiple/);
    }
    const second = (await lease({ branchName: "other", allowMultiple: true }))
      .structuredContent;
    assert.notEqual(data.poolId, second.poolId);
    assert.equal(
      (await lease({ branchName: "other" })).structuredContent.workspaceId,
      second.workspaceId,
    );
  },
);

test("parallel Local conversations in one workspace never share a lease", async (t) => {
  const { lease, requests } = await session(t);
  const [a, b] = await Promise.all([lease({}, "A"), lease({}, "B")]);
  assert.equal(requests.length, 2);
  for (const key of ["workspaceId", "poolId", "path"])
    assert.notEqual(a.structuredContent[key], b.structuredContent[key]);
  assert.equal(
    (await lease({}, "B")).structuredContent.workspaceId,
    b.structuredContent.workspaceId,
  );
});

test("release validates path, membership, background, borrower, authorization and archive acknowledgement", async (t) => {
  const { lease, release, active, root, archived, controls } = await session(t);
  const { workspaceId } = (await lease()).structuredContent;
  const ws = active[0] as (typeof active)[number] & {
    background: boolean;
    metadata: Record<string, string>;
  };
  const original = { ...ws };
  for (const [patch, pattern] of [
    [{ archivingAt: "now" }, /already archived/],
    [{ workspaceDirectory: root }, /registered/],
    [
      { metadata: { ...ws.metadata, "worktreePool.poolId": "unknown" } },
      /registered/,
    ],
    [{ background: false }, /background lease/],
    [
      { metadata: { ...ws.metadata, "worktreePool.leasedByAgentId": null } },
      /background lease/,
    ],
  ] as const) {
    active[0] = { ...original, ...patch };
    await assert.rejects(release(workspaceId), pattern);
  }
  active[0] = original;
  await assert.rejects(
    release(workspaceId, { id: "other", workspaceId: "alien" }),
    /another workspace/,
  );
  await assert.rejects(
    release(workspaceId, { id: "other", workspaceId: null }),
    /another workspace/,
  );
  controls.archiveError = true;
  await assert.rejects(release(workspaceId), /Archive denied/);
  assert.deepEqual(archived, []);
  controls.archiveError = false;
  const result = await release(workspaceId, { id: "successor" });
  assert.equal(result.structuredContent.status, "free");
  assert.equal(result.structuredContent.branch, null);
  await assert.rejects(release(workspaceId), /already archived/);
});

test("release scans all background agent pages, blocks active and pending agents and rejects stalled pagination", async (t) => {
  const { lease, release, context, archived, rpc } = await session(t);
  const { workspaceId } = (await lease()).structuredContent;
  let stalled = false;
  Object.assign(context.paseo.agents, {
    list: async ({
      includeBackground,
      filter,
      page,
    }: {
      includeBackground: boolean;
      filter: object;
      page: { cursor?: string; limit: number };
    }) => {
      assert.equal(includeBackground, true);
      assert.deepEqual(filter, { workspaceId });
      assert.equal(page.limit, 200);
      const agents = page.cursor
        ? [
            { id: "starting", status: "initializing" },
            { id: "working", status: "running" },
            { id: "approval", status: "idle", pendingPermissions: [{}] },
          ]
        : [{ id: "old", archivedAt: "now", status: "running" }];
      return {
        entries: agents.map((agent) => ({ agent })),
        pageInfo: { hasMore: !page.cursor || stalled, nextCursor: "next" },
      };
    },
  });
  for (const run of [
    () => release(workspaceId),
    () => rpc(releaseLease, { workspaceId }),
  ]) {
    await assert.rejects(run(), /starting, working, approval$/);
  }
  stalled = true;
  await assert.rejects(release(workspaceId), /pagination/);
  assert.deepEqual(archived, []);
});

for (const hookFirst of [true, false])
  for (const dirty of [true, false]) {
    test(`synchronous release (dirty=${dirty}, archive hook first=${hookFirst})`, async (t) => {
      const {
        lease,
        release,
        controls,
        rpc,
        state,
        events,
        pool,
        archived,
        notifications,
      } = await session(t);
      controls.hookFirst = hookFirst;
      const { workspaceId, branch } = (await lease()).structuredContent;
      if (dirty) await writeFile(join(pool.path, "unsaved"), "test");
      if (!hookFirst && dirty) {
        const blocked = await release(workspaceId);
        assert.equal(blocked.isError, true);
        assert.match(
          blocked.text,
          new RegExp(`1 uncommitted file.*${workspaceId}.*allowDirty: true`),
        );
        assert.deepEqual(archived, []);
        assert.equal((await state()).status, "leased");
      }
      const result = hookFirst
        ? await rpc(releaseLease, { workspaceId })
        : (
            await release(
              workspaceId,
              {},
              dirty ? { allowDirty: true } : undefined,
            )
          ).structuredContent;
      assert.deepEqual(result, {
        workspaceId,
        poolId: pool.id,
        poolName: pool.name,
        status: dirty ? "dirty" : "free",
        branch: dirty ? branch : null,
        dirtyFileCount: dirty ? 1 : 0,
        unmergedCount: 0,
      });
      assert.equal(
        await git(pool.path, "branch", "--show-current"),
        dirty ? branch : "",
      );
      await events[0]();
      assert.equal(notifications.length, dirty ? 1 : 0);
      assert.equal((await state()).status, result.status);
    });
  }

test("worktree_pool_release blocks unmerged commits until merged or allowDirty is set", async (t) => {
  const { lease, release, pool, root, archived, state } = await session(t);
  const { workspaceId, branch } = (
    await lease({ baseBranch: "HEAD", branchName: "feature/guard" })
  ).structuredContent;
  await writeFile(join(pool.path, "pkg/file"), "committed");
  await git(pool.path, "commit", "-am", "unmerged change");
  const blocked = await release(workspaceId);
  assert.equal(blocked.isError, true);
  assert.match(blocked.text, /1 unmerged commit.*allowDirty: true/);
  assert.deepEqual(archived, []);
  assert.equal((await state()).status, "leased");
  await git(root, "merge", "--ff-only", branch);
  const released = (await release(workspaceId)).structuredContent;
  assert.equal(released.status, "free");
  assert.equal(released.branch, null);
  assert.equal(released.unmergedCount, 0);
});

test("archivePoolWorkspace releases foreground pool workspaces, blocks active agents and rejects non-pool workspaces", async (t) => {
  const { active, pool, root, rpc, state, context } = await session(t);
  await writeFile(join(pool.path, "unsaved"), "keep");
  active.push({
    id: "fg-1",
    workspaceDirectory: pool.path,
    name: "fg",
    status: "done",
  });
  active.push({
    id: "outside",
    workspaceDirectory: root,
    name: "root",
    status: "done",
  });
  await assert.rejects(
    rpc(archivePoolWorkspace, { workspaceId: "outside" }),
    /registered/,
  );
  const originalList = context.paseo.agents.list;
  Object.assign(context.paseo.agents, {
    list: async () => ({
      entries: [{ agent: { id: "busy", status: "running" } }],
      pageInfo: { hasMore: false },
    }),
  });
  await assert.rejects(
    rpc(archivePoolWorkspace, { workspaceId: "fg-1" }),
    /busy/,
  );
  Object.assign(context.paseo.agents, { list: originalList });
  const res = await rpc(archivePoolWorkspace, { workspaceId: "fg-1" });
  assert.equal(res.workspaceId, "fg-1");
  assert.equal(res.poolId, pool.id);
  assert.equal(res.status, "dirty");
  assert.equal(res.dirtyFileCount, 1);
  assert.equal((await state()).status, "dirty");
});

test("immediate return settles even if the create event has not yet arrived", async (t) => {
  const { controls, lease, release, core, pool } = await session(t);
  controls.delayCreated = true;
  const { workspaceId } = (await lease()).structuredContent;
  assert.ok(core.claims.has(pool.id));
  const { structuredContent } = await release(workspaceId);
  assert.equal(structuredContent.status, "free");
  assert.equal(structuredContent.branch, null);
  assert.ok(!core.claims.has(pool.id));
});
test("a second settlement of an older task base does not count idle commits as pending", async (t) => {
  const { controls, lease, release, root, notifications } = await session(t);
  controls.hookFirst = true;
  await git(root, "branch", "old");
  await writeFile(join(root, "pkg/file"), "new main");
  await git(root, "commit", "-am", "advance fixture");
  const { workspaceId } = (await lease({ baseBranch: "old" }))
    .structuredContent;
  const { structuredContent } = await release(workspaceId);
  assert.equal(structuredContent.status, "free");
  assert.equal(structuredContent.unmergedCount, 0);
  assert.equal(structuredContent.branch, null);
  assert.equal(notifications.length, 0);
});

test("dirty release persists task provenance across reopen and clears when freed", async (t) => {
  const { lease, release, active, pool, root, rpc, key, state, core, context } =
    await session(t);
  const origRef = context.paseo.workspaces.ref;
  Object.assign(context.paseo.workspaces, {
    ref: (id: string) => ({
      refresh: async () =>
        id === "source"
          ? { id: "source", projectId: "pkg", title: "Billing API review" }
          : await origRef(id).refresh(),
    }),
  });
  active.push({
    id: "source",
    workspaceDirectory: root,
    name: "Billing API review",
    status: "idle",
  });
  const { workspaceId, branch } = (await lease({ title: "Invoice history" }))
    .structuredContent;
  await writeFile(join(pool.path, "pkg/alpha.js"), "a");
  await writeFile(join(pool.path, "pkg/beta.js"), "b");
  const released = (await release(workspaceId, {}, { allowDirty: true }))
    .structuredContent;
  assert.equal(released.status, "dirty");
  const dirty = await state();
  assert.deepEqual(dirty.dirtyFiles, ["pkg/alpha.js", "pkg/beta.js"]);
  assert.equal(dirty.lastOwner?.title, "Invoice history");
  assert.equal(dirty.lastOwner?.sourceTitle, "Billing API review");
  assert.equal(dirty.lastOwner?.sourceWorkspaceId, "source");
  assert.equal(dirty.lastOwner?.sourceWorkspaceActive, true);
  // Reopening and archiving the branch-named foreground workspace keeps original task provenance.
  active.push({
    id: "reopened-fg",
    workspaceDirectory: pool.path,
    name: branch,
    status: "done",
  });
  await rpc(archivePoolWorkspace, { workspaceId: "reopened-fg" });
  const stillDirty = await state();
  assert.equal(stillDirty.lastOwner?.title, "Invoice history");
  assert.equal(stillDirty.lastOwner?.sourceWorkspaceId, "source");
  // When source workspace is archived, sourceWorkspaceActive flips to false.
  active.splice(
    active.findIndex((w) => w.id === "source"),
    1,
  );
  assert.equal((await state()).lastOwner?.sourceWorkspaceActive, false);
  // Discarding clears lastOwner from both runtime DTO and persisted registry.
  await rpc(resolveDirty, {
    ...key,
    action: "discard_and_release",
    confirmDiscard: true,
  });
  const freed = await state();
  assert.equal(freed.status, "free");
  assert.equal(freed.lastOwner, undefined);
  assert.equal(
    (await core.store.get(root)).pools.find((p) => p.id === pool.id)?.lastOwner,
    undefined,
  );
});
