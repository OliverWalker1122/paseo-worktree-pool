import {
  dirtyActions,
  statusTone,
  resolveLiveProject,
  resolveProject,
  managerSelection,
  filterProjects,
  branchLabel,
  relativePath,
  shortBase,
  dragTarget,
  reordered,
  diskReading,
  poolCapacity,
  assignmentChoices,
  dirtyFilesPreview,
  pendingOriginLabel,
} from "../client/presentation";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import {
  poolWatch,
  type ProjectPoolSummaryDto,
  type PoolDto,
} from "../shared/contracts";
import { settingsDraft, checkDraft } from "../client/settingsDraft";
import { GlobalSettingsSchema } from "../shared/settings";
import { messages } from "../shared/i18n";
import { translations } from "../client/locale";
import {
  choiceMetadata,
  connectPoolWatch,
  createPoolStore,
  indexSnapshot,
  matchWorkspacePool,
  shouldClearChoice,
  syncAssignment,
} from "../client/store";

const pool: PoolDto = {
  id: "pool_1",
  name: "Alpha",
  notes: "",
  createdAt: "2026",
  path: "/repo/.worktrees/a",
  status: "free",
  ownerWorkspaces: [],
  branch: null,
  dirtyFileCount: 0,
  unmergedCount: 0,
  isBuilding: false,
  buildProcess: null,
  diskBytes: null,
};
const project: ProjectPoolSummaryDto = {
  repoRoot: "/repo",
  projectId: "p",
  enabled: true,
  defaultBaseRef: null,
  pools: [pool],
};
const workspace = { id: "w", directory: pool.path, metadata: {} };
const picked = {
  isolation: "worktree" as const,
  project: { id: "p", name: "App" },
  baseRef: null,
  metadata: choiceMetadata(pool.id),
};

test("host snapshot fans out locally and stays stable between events", () => {
  const store = createPoolStore();
  const other = createPoolStore();
  const counts = [0, 0];
  const stops = counts.map((_, i) => store.subscribe(() => counts[i]++));
  store.receive(poolWatch.event.parse({ projects: [project] }));
  const snapshot = store.getSnapshot();
  assert.ok(snapshot);
  assert.equal(snapshot, store.getSnapshot());
  assert.equal(snapshot.byRoot.get("/repo"), snapshot.byProject.get("p"));
  assert.equal(snapshot.dirty, 0);
  assert.equal(other.getSnapshot(), null);
  stops[0]();
  store.receive({
    projects: [{ ...project, pools: [{ ...pool, status: "dirty" }] }],
  });
  assert.equal(store.getSnapshot()?.dirty, 1);
  assert.equal(snapshot.dirty, 0);
  stops[1]();
  store.disconnect();
  assert.ok(store.getSnapshot()?.offline);
  assert.equal(store.getSnapshot()?.byId.size, 0);
  assert.deepEqual(counts, [1, 2]);
});

test("metadata name is provisional and ID wins over a different matching path", () => {
  const metadata = {
    "worktreePool.poolName": "Old",
    "worktreePool.poolId": "pool_2",
  };
  const w = { ...workspace, metadata };
  assert.equal(matchWorkspacePool(w, null), "Old");
  assert.equal(matchWorkspacePool(workspace, null), null);
  assert.equal(matchWorkspacePool(w, indexSnapshot({ projects: [] })), null);
  const renamed = {
    ...pool,
    id: "pool_2",
    name: "Beta",
    path: "/repo/b",
    isBuilding: true,
    buildProcess: "cargo",
  };
  const snapshot = indexSnapshot({
    projects: [{ ...project, pools: [pool, renamed] }],
  });
  const match = matchWorkspacePool(w, snapshot);
  assert.ok(match && typeof match !== "string");
  assert.equal(match.pool, renamed);
  assert.equal(match, matchWorkspacePool(w, snapshot));
  assert.equal(
    matchWorkspacePool(
      { ...w, metadata: { "worktreePool.poolId": "unknown" } },
      snapshot,
    ),
    snapshot.byId.get(pool.id),
  );
});

test("path matching respects directory boundaries, subdirectories and daemon paths", () => {
  const snapshot = indexSnapshot({ projects: [project] });
  for (const suffix of ["", "/", "//pkg/./src", "/pkg/../src"]) {
    assert.equal(
      matchWorkspacePool(
        { ...workspace, directory: pool.path + suffix },
        snapshot,
      ),
      snapshot.byId.get(pool.id),
    );
  }
  for (const suffix of ["2", "/../b", "-copy/pkg"]) {
    assert.equal(
      matchWorkspacePool(
        { ...workspace, directory: pool.path + suffix },
        snapshot,
      ),
      null,
    );
  }
  const windows = indexSnapshot({
    projects: [{ ...project, pools: [{ ...pool, path: "C:\\work\\one" }] }],
  });
  assert.equal(
    matchWorkspacePool({ ...workspace, directory: "c:/work/one/pkg" }, windows),
    windows.byId.get(pool.id),
  );
  const alias = indexSnapshot({
    projects: [
      {
        ...project,
        pools: [
          {
            ...pool,
            status: "leased",
            ownerWorkspaces: [{ id: "w", title: "App", status: "idle" }],
          },
        ],
      },
    ],
  });
  assert.equal(
    matchWorkspacePool({ ...workspace, directory: "/alias" }, alias),
    alias.byId.get(pool.id),
  );
});

test("project switches, change requests and disabled projects clear both choice keys", () => {
  for (const metadata of [choiceMetadata("bypass"), picked.metadata]) {
    const draft = { ...picked, metadata };
    assert.equal(shouldClearChoice(draft, true, undefined), true);
    assert.equal(shouldClearChoice(draft, false, undefined), false);
    assert.equal(shouldClearChoice(draft, false, null), true);
    assert.equal(
      shouldClearChoice(draft, false, { ...project, enabled: false }),
      true,
    );
    assert.equal(
      shouldClearChoice(
        { ...draft, baseRef: { type: "change-request", number: 7 } },
        false,
        project,
      ),
      true,
    );
    assert.equal(shouldClearChoice(draft, false, project), false);
  }
  assert.deepEqual(choiceMetadata("auto"), {
    "worktreePool.preferredPoolId": null,
    "worktreePool.bypass": null,
  });
  assert.equal(
    shouldClearChoice({ ...picked, metadata: {} }, true, null),
    false,
  );
});

test("a busy, dirty, missing or unregistered preference is stale", () => {
  for (const status of ["leased", "dirty", "missing"] as const) {
    assert.ok(
      shouldClearChoice(picked, false, {
        ...project,
        pools: [{ ...pool, status }],
      }),
    );
  }
  assert.ok(shouldClearChoice(picked, false, { ...project, pools: [] }));
});

test("Local never selects worktree isolation and clears both choices even before the snapshot", () => {
  const cycle = { id: "p" };
  const patches: unknown[] = [];
  const draft = {
    ...picked,
    isolation: "local" as const,
    metadata: choiceMetadata("auto"),
    setIsolation: () => assert.fail("unexpected isolation change"),
    setMetadata: async (patch: unknown) => {
      patches.push(patch);
    },
  };
  syncAssignment(cycle, draft, undefined);
  syncAssignment(cycle, draft, project);
  syncAssignment(
    cycle,
    { ...draft, project: { id: "q", name: "Other" } },
    project,
  );
  assert.deepEqual(patches, []);
  syncAssignment(cycle, { ...draft, metadata: picked.metadata }, undefined);
  syncAssignment(
    cycle,
    { ...draft, metadata: choiceMetadata("bypass") },
    project,
  );
  assert.deepEqual(patches, [choiceMetadata("auto"), choiceMetadata("auto")]);
});

test("all project IDs resolve, with the closest repository winning", () => {
  const parent = { ...project, projectIds: ["p", "q", "nested"] };
  const child = { ...project, repoRoot: "/repo/sub", projectId: "nested" };
  const { byProject } = indexSnapshot({ projects: [child, parent] });
  assert.equal(byProject.get("q"), parent);
  assert.equal(byProject.get("nested"), child);
});

test("both locales register valid messages, with matching keys and clean listing copy", async () => {
  const zh = messages["zh-CN"];
  assert.deepEqual(Object.keys(messages.en).sort(), Object.keys(zh).sort());
  for (const key of Object.keys(zh) as (keyof typeof zh)[]) {
    const placeholders = (text: string) =>
      (text.match(/{{\w+}}/g) ?? []).sort();
    assert.deepEqual(
      placeholders(zh[key]),
      placeholders(messages.en[key]),
      key,
    );
  }
  assert.ok(translations.message("manage"));
  const manifest = JSON.parse(await readFile("paseo-plugin.json", "utf8"));
  assert.equal(manifest.name, messages.en.title);
  assert.equal(manifest.translations["zh-CN"].name, zh.title);
  for (const value of [
    ...Object.values(messages.en),
    ...Object.values(zh),
    JSON.stringify(manifest),
  ]) {
    assert.ok(value.trim());
    assert.doesNotMatch(value, /\u69fd/u);
  }
});

test("drag crosses uneven card midpoints, skips multiple rows, and preserves source order", () => {
  const frames = [
    { y: 0, height: 80 },
    { y: 92, height: 160 },
    { y: 264, height: 60 },
  ];
  assert.equal(dragTarget(frames, 0, 91), 0);
  assert.equal(dragTarget(frames, 0, 92), 1);
  assert.equal(dragTarget(frames, 0, 214), 2);
  assert.equal(dragTarget(frames, 2, -91), 2);
  assert.equal(dragTarget(frames, 2, -92), 1);
  assert.equal(dragTarget(frames, 2, -1000), 0);
  assert.equal(dragTarget(frames, 1, 0), 1);
  assert.equal(dragTarget(frames, 2, 1000), 2);
  const items = ["a", "b", "c"];
  assert.deepEqual(reordered(items, 0, 2), ["b", "c", "a"]);
  assert.deepEqual(reordered(items, 2, 0), ["c", "a", "b"]);
  assert.equal(reordered(items, 1, 1), items);
  assert.deepEqual(items, ["a", "b", "c"]);
});

test("branch descriptions keep named branches and distinguish ready trees from snapshots", () => {
  const text = (locale: keyof typeof messages) =>
    ((key: keyof typeof messages.en, args?: { base: string }) =>
      messages[locale][key].replace(
        "{{base}}",
        args?.base ?? "",
      )) as Parameters<typeof branchLabel>[1];
  const zh = text("zh-CN"),
    en = text("en");
  for (const baseRef of ["refs/heads/main", "refs/remotes/origin/main"]) {
    assert.equal(branchLabel({ ...pool, baseRef }, zh), "待命 · 已对齐 main");
    assert.equal(branchLabel({ ...pool, baseRef }, en), "Ready · on main");
  }
  assert.equal(shortBase("refs/heads/release/v1"), "release/v1");
  assert.equal(
    branchLabel({ ...pool, status: "dirty" }, zh),
    "临时快照（未绑分支）",
  );
  assert.equal(
    branchLabel({ ...pool, status: "dirty" }, en),
    "Detached snapshot",
  );
  assert.equal(branchLabel({ ...pool, branch: "work/task" }, zh), "work/task");
  assert.equal(branchLabel(pool, zh), "待命");
});

test("short paths respect repository boundaries and daemon separators", () => {
  assert.equal(relativePath("/repo/", pool.path), ".worktrees/a");
  assert.equal(relativePath("/repo", "/repo2/tree"), "/repo2/tree");
  assert.equal(
    relativePath("C:\\Repos\\App", "c:/repos/app/.worktrees/Task"),
    ".worktrees/Task",
  );
});

test("disk readings survive null query and live updates without leaking across paths or missing trees", () => {
  const known = { ...pool, diskBytes: 1042 };
  assert.equal(diskReading(pool, known), 1042);
  assert.equal(diskReading(known, pool), 1042);
  assert.equal(diskReading(pool, pool, 1042), 1042);
  assert.equal(diskReading({ ...pool, diskBytes: 0 }, known), 0);
  assert.equal(diskReading({ ...pool, status: "missing" }, known, 1042), null);
  assert.equal(diskReading(pool, { ...known, path: "/other" }), null);
});

const hostProjects = ["first", "configured", "enabled", "other"].map(
  (projectId) => ({
    projectId,
    projectRootPath: "/repos/" + projectId,
    projectDisplayName: projectId,
    projectCustomName: projectId === "configured" ? "工具 Kit" : null,
  }),
);

test("manager prioritizes a valid choice and explicit project or repository over enabled pools", () => {
  const snapshot = indexSnapshot({
    projects: [
      { ...project, projectId: "other", repoRoot: "/canonical" },
      {
        ...project,
        projectId: "enabled",
        repoRoot: "/repos/enabled",
        pools: [],
      },
      {
        ...project,
        projectId: "configured",
        repoRoot: "/repos/configured",
        enabled: false,
      },
    ],
  });
  const params = { projectId: "configured", repoRoot: "/canonical" };
  assert.equal(
    resolveProject(hostProjects, "first", params, snapshot)?.projectId,
    "first",
  );
  assert.equal(
    resolveProject(hostProjects, undefined, params, snapshot)?.projectId,
    "configured",
  );
  assert.equal(
    resolveProject(
      hostProjects,
      undefined,
      { repoRoot: "/canonical" },
      snapshot,
    )?.projectId,
    "other",
  );
  assert.equal(
    resolveProject(
      hostProjects,
      undefined,
      { repoRoot: "/repos/first" },
      snapshot,
    )?.projectId,
    "first",
  );
  assert.equal(
    resolveProject(hostProjects, undefined, {}, snapshot)?.projectId,
    "enabled",
  );
  assert.equal(
    resolveProject(hostProjects, "removed", { projectId: "gone" }, snapshot)
      ?.projectId,
    "enabled",
  );
});

test("manager falls back to configured worktrees, then the first host project, and handles empty lists", () => {
  const snapshot = indexSnapshot({
    projects: [
      {
        ...project,
        enabled: false,
        projectId: "first",
        pools: [],
        repoRoot: "/repos/first",
      },
      {
        ...project,
        enabled: false,
        projectId: "configured",
        repoRoot: "/repos/configured",
      },
    ],
  });
  assert.equal(
    resolveProject(hostProjects, undefined, {}, snapshot)?.projectId,
    "configured",
  );
  assert.equal(
    resolveProject(hostProjects, undefined, {}, indexSnapshot({ projects: [] }))
      ?.projectId,
    "first",
  );
  assert.equal(
    resolveProject(hostProjects, undefined, {}, null)?.projectId,
    "first",
  );
  assert.equal(resolveProject([], undefined, {}, snapshot), undefined);
});

test("picker searches custom and display names and paths without changing host order", () => {
  assert.equal(filterProjects(hostProjects, "  "), hostProjects);
  for (const term of [" 工具 ", "KIT", "CONFIGURED", "repos/ConF"]) {
    assert.deepEqual(filterProjects(hostProjects, term), [hostProjects[1]]);
  }
  assert.deepEqual(filterProjects(hostProjects, "/REPOS/"), hostProjects);
  assert.deepEqual(filterProjects(hostProjects, "unlisted"), []);
});

test("manager waits for a live default, keeps B after disable, removal of its pools and disconnect, then replaces a removed project", () => {
  const store = createPoolStore();
  const list = hostProjects.slice(0, 2);
  const [a, b] = list;
  const entry = { ...project, projectId: b.projectId };
  let choice: string | undefined;
  function render(projects = list) {
    const snapshot = store.getSnapshot();
    const resolved = resolveProject(projects, choice, {}, snapshot);
    const selection = managerSelection(
      resolved,
      choice,
      {},
      snapshot?.offline,
      false,
    );
    choice = selection.nextChoice;
    return selection.projectId;
  }
  assert.equal(render(), "");
  store.receive({ projects: [entry] });
  assert.equal(render(), b.projectId);
  assert.equal(choice, b.projectId);
  store.receive({
    projects: [
      { ...entry, enabled: false },
      { ...project, projectId: a.projectId, repoRoot: a.projectRootPath },
    ],
  });
  assert.equal(render(), b.projectId);
  store.receive({ projects: [{ ...entry, enabled: false, pools: [] }] });
  assert.equal(render(), b.projectId);
  store.receive({ projects: [] });
  assert.equal(render(), b.projectId);
  store.disconnect();
  assert.equal(render(), b.projectId);
  assert.equal(choice, b.projectId);
  store.receive({ projects: [] });
  assert.equal(render([a]), a.projectId);
  assert.equal(choice, a.projectId);
  assert.equal(render([]), "");
  assert.equal(choice, undefined);
});

test("offline and timed-out defaults stay provisional and explicit navigation skips the first snapshot wait", () => {
  const [a, b] = hostProjects;
  for (const [offline, timedOut] of [
    [true, false],
    [undefined, true],
  ] as const) {
    const fallback = managerSelection(a, undefined, {}, offline, timedOut);
    assert.equal(fallback.projectId, a.projectId);
    assert.equal(fallback.nextChoice, undefined);
  }
  for (const params of [
    { projectId: b.projectId },
    { repoRoot: b.projectRootPath },
  ]) {
    const resolved = resolveProject(hostProjects, undefined, params, null);
    assert.equal(
      managerSelection(resolved, undefined, params, undefined, false).projectId,
      b.projectId,
    );
  }
});

test("commit-only worktrees offer branch retention without discard; edits take priority", () => {
  const dirty = { ...pool, status: "dirty" as const };
  const commits = dirtyActions({ ...dirty, unmergedCount: 1 });
  assert.equal(commits.canDiscard, false);
  assert.equal(commits.releaseLabel, "keepBranchRelease");
  assert.equal(messages["zh-CN"][commits.releaseLabel], "保留分支并释放");
  assert.equal(messages.en[commits.releaseLabel], "Keep branch & release");
  for (const unmergedCount of [0, 1]) {
    const edits = dirtyActions({ ...dirty, dirtyFileCount: 24, unmergedCount });
    assert.equal(edits.canDiscard, true);
    assert.equal(edits.releaseLabel, "stash");
    assert.equal(messages["zh-CN"][edits.releaseLabel], "暂存改动并释放");
    assert.equal(messages.en[edits.releaseLabel], "Stash & release");
  }
  assert.deepEqual(dirtyActions(dirty), {
    canDiscard: false,
    releaseLabel: null,
  });
  assert.equal(
    dirtyActions({ ...pool, status: "leased", dirtyFileCount: 1 }).canDiscard,
    false,
  );
});

test("active and free states do not share the green accent and both project badges specify worktree units", () => {
  assert.equal(statusTone.free, "statusSuccess");
  assert.equal(statusTone.leased, "foreground");
  assert.equal(messages.en.poolDisabled, "Off · {{count}} worktrees");
  assert.equal(messages.en.poolEnabled, "Enabled · {{count}} worktrees");
});

test("capacity follows optimistic order and counts each visible tree once", () => {
  const trees = (["leased", "free", "dirty", "missing"] as const).map(
    (status, i) => ({
      ...pool,
      status,
      id: String(i),
      path: "/repo/" + i,
      diskBytes: (i + 1) * 1024,
    }),
  );
  const summary = poolCapacity(reordered(trees, 2, 0), new Map());
  assert.deepEqual(
    summary.rows.map((p) => p.status),
    ["dirty", "leased", "free", "missing"],
  );
  assert.deepEqual(summary.counts, {
    leased: 1,
    free: 1,
    dirty: 1,
    missing: 1,
  });
  assert.equal(summary.bytes, 6144);
  assert.equal(summary.unknown, 0);
  assert.equal(summary.rows[3].diskBytes, null);
  assert.equal(trees[3].diskBytes, 4096);
  assert.deepEqual(
    poolCapacity(trees, new Map()).rows.map((p) => p.id),
    ["0", "1", "2", "3"],
  );
});

test("disk totals keep partial, zero, missing and unknown readings distinct across refreshes", () => {
  const known = { ...pool, diskBytes: 123 };
  const previous = new Map([[pool.id, known]]);
  const other = { ...pool, id: "other", path: "/repo/other" };
  const partial = poolCapacity([pool, other], new Map(), previous);
  assert.equal(partial.bytes, 123);
  assert.equal(partial.unknown, 1);
  assert.equal(partial.rows[0].diskBytes, 123);
  assert.equal(
    poolCapacity(
      [pool],
      new Map([[pool.id, { ...pool, diskBytes: 0 }]]),
      previous,
    ).bytes,
    0,
  );
  assert.equal(poolCapacity([{ ...pool, diskBytes: 42 }], previous).bytes, 42);
  const changed = poolCapacity(
    [{ ...pool, path: "/moved" }],
    previous,
    previous,
  );
  assert.equal(changed.bytes, null);
  assert.equal(changed.unknown, 1);
  for (const trees of [[], [{ ...pool, status: "missing" as const }]]) {
    const summary = poolCapacity(trees, previous, previous);
    assert.equal(summary.bytes, null);
    assert.equal(summary.unknown, 0);
  }
});

test("assignment preview follows the first free tree without pinning or claiming it", () => {
  const busy = (["dirty", "missing", "leased"] as const).map((status) => ({
    ...pool,
    status,
  }));
  const second = { ...pool, id: "b", name: "Beta" };
  const trees = [...busy, pool, second];
  assert.deepEqual(assignmentChoices(trees), {
    free: [pool, second],
    next: "Alpha",
  });
  assert.equal(assignmentChoices(reordered(trees, 4, 0)).next, "Beta");
  assert.deepEqual(assignmentChoices(busy), { free: [], next: undefined });
  assert.equal(choiceMetadata("auto")["worktreePool.preferredPoolId"], null);
});

test("settings compare validated numbers and every switch with the saved revision", () => {
  const initial = GlobalSettingsSchema.parse({});
  const draft = settingsDraft(initial);
  assert.equal(checkDraft(initial, draft).isDirty, false);
  assert.equal(
    checkDraft(initial, {
      ...draft,
      autoCreateMaxPools: " 08 ",
      autoCleanSizeThresholdGb: "20.0",
    }).isDirty,
    false,
  );
  for (const key of ["autoCreateOnFull", "autoCleanBuildArtifacts"] as const)
    assert.equal(
      checkDraft(initial, { ...draft, [key]: !draft[key] }).isDirty,
      true,
    );
  for (const key of ["rust", "node", "python"] as const) {
    const cleanLanguages = { ...draft.cleanLanguages, [key]: false };
    assert.equal(
      checkDraft(initial, { ...draft, cleanLanguages }).isDirty,
      true,
    );
    assert.equal(
      checkDraft(initial, {
        ...draft,
        cleanLanguages: { ...cleanLanguages, [key]: true },
      }).isDirty,
      false,
    );
  }
  for (const [key, valid, invalid] of [
    ["autoCreateMaxPools", "0", ""],
    ["autoCleanSizeThresholdGb", "1.5", "501"],
    ["autoCleanMaxAgeDays", "365", "0"],
  ]) {
    const edit = checkDraft(initial, { ...draft, [key]: valid });
    assert.equal(edit.result.success, true);
    assert.equal(edit.isDirty, true);
    assert.equal(
      checkDraft(initial, { ...draft, [key]: invalid }).result.success,
      false,
    );
    assert.ok(edit.result.success);
    assert.equal(
      checkDraft(edit.result.data, settingsDraft(edit.result.data)).isDirty,
      false,
    );
  }
});

test("pending origin label and dirty file preview format cleanly and disambiguate basenames", () => {
  const t = ((key: keyof typeof messages.en, args?: Record<string, unknown>) =>
    messages["zh-CN"][key].replace(/{{(\w+)}}/g, (_, k) =>
      String(args?.[k] ?? ""),
    )) as Parameters<typeof pendingOriginLabel>[1];
  const now = new Date(2026, 11, 15, 11, 25);
  const sameDay = new Date(2026, 11, 15, 8, 59).toISOString();
  const prevDay = new Date(2026, 11, 14, 21, 5).toISOString();
  assert.equal(
    pendingOriginLabel(
      {
        title: "持久化日志",
        sourceTitle: "账单接口排查",
        archivedAt: sameDay,
      },
      t,
      now,
    ),
    "来自 账单接口排查 · 持久化日志 · 08:59",
  );
  assert.equal(
    pendingOriginLabel(
      {
        title: "独立任务",
        sourceTitle: "独立任务",
        archivedAt: prevDay,
      },
      t,
      now,
    ),
    "来自 独立任务 · 12-14 21:05",
  );
  assert.equal(
    dirtyFilesPreview(
      ["src/billing/README.md", "src/scripts/README.md", "src/a.js"],
      6,
      t,
      2,
    ),
    "billing/README.md, scripts/README.md +4 项",
  );
  assert.equal(
    dirtyFilesPreview(["src/billing/invoice-history.js"], 1, t, 2),
    "invoice-history.js",
  );
  assert.equal(dirtyFilesPreview([], 0, t, 2), null);
});

test("connectPoolWatch reconnects with capped exponential backoff, ignores stale handles and supports manual reconnect", async () => {
  const store = createPoolStore();
  const scheduled: Array<{ id: number; delay: number; run: () => void }> = [];
  let nextTimerId = 1;
  const setTimer = ((fn: () => void, delay = 0) => {
    const id = nextTimerId++;
    scheduled.push({ id, delay, run: fn });
    return id as unknown as ReturnType<typeof globalThis.setTimeout>;
  }) as typeof globalThis.setTimeout;
  const clearTimer = ((id: ReturnType<typeof globalThis.setTimeout>) => {
    const idx = scheduled.findIndex((item) => item.id === (id as unknown));
    if (idx >= 0) scheduled.splice(idx, 1);
  }) as typeof globalThis.clearTimeout;

  type FakeConn = {
    onEvent: (event: { projects: ProjectPoolSummaryDto[] }) => void;
    onClosed: () => void;
    rejectReady: (err: Error) => void;
    released: number;
  };
  const conns: FakeConn[] = [];
  let mode: "normal" | "syncClose" | "throw" = "normal";

  const watch = connectPoolWatch(
    store,
    (onEvent, { onClosed }) => {
      if (mode === "throw") {
        mode = "normal";
        throw new Error("host offline");
      }
      let rejectReady!: (err: Error) => void;
      const ready = new Promise<void>((_, reject) => {
        rejectReady = reject;
      });
      const conn: FakeConn = { onEvent, onClosed, rejectReady, released: 0 };
      conns.push(conn);
      if (mode === "syncClose") {
        mode = "normal";
        onClosed();
      }
      return {
        ready,
        release: () => {
          conn.released++;
        },
      };
    },
    {
      baseDelayMs: 1000,
      maxDelayMs: 15_000,
      setTimeout: setTimer,
      clearTimeout: clearTimer,
    },
  );

  // Initial connection goes live; manual reconnect is a no-op while healthy.
  assert.equal(conns.length, 1);
  conns[0].onEvent({ projects: [project] });
  assert.equal(store.getSnapshot()?.offline, false);
  watch.reconnect();
  assert.equal(conns.length, 1);

  // Disconnect triggers offline + 1000ms retry; ready.catch on same attempt must not double-schedule.
  conns[0].onClosed();
  conns[0].rejectReady(new Error("closed"));
  await Promise.resolve();
  assert.equal(store.getSnapshot()?.offline, true);
  assert.equal(conns[0].released, 1);
  assert.deepEqual(
    scheduled.map((t) => t.delay),
    [1000],
  );

  // Backoff progresses 1s -> 2s -> 4s -> 8s -> 15s -> 15s across consecutive failures
  // including synchronous throw and synchronous onClosed.
  const observedDelays: number[] = [];
  for (const nextMode of [
    "throw",
    "syncClose",
    "normal",
    "normal",
    "normal",
  ] as const) {
    mode = nextMode;
    scheduled.shift()!.run();
    if (nextMode === "normal") {
      conns.at(-1)!.rejectReady(new Error("still down"));
      await Promise.resolve();
    }
    observedDelays.push(scheduled[0].delay);
  }
  assert.deepEqual(observedDelays, [2000, 4000, 8000, 15_000, 15_000]);

  // Manual reconnect cancels the 15s backoff immediately and resets attempt count.
  watch.reconnect();
  assert.equal(scheduled.length, 0);
  const recovered = conns.at(-1)!;
  const stale = conns[0];
  stale.onEvent({ projects: [] });
  assert.equal(store.getSnapshot()?.offline, true);

  recovered.onEvent({ projects: [project] });
  assert.equal(store.getSnapshot()?.offline, false);
  assert.equal(store.getSnapshot()?.byId.size, 1);

  // After recovering via a real event, the next disconnect starts back at 1000ms.
  recovered.onClosed();
  assert.equal(store.getSnapshot()?.offline, true);
  assert.deepEqual(
    scheduled.map((t) => t.delay),
    [1000],
  );

  // Release clears pending timer and blocks late events.
  await watch.release();
  assert.equal(scheduled.length, 0);
  watch.reconnect();
  assert.equal(scheduled.length, 0);
  recovered.onEvent({ projects: [project] });
  assert.equal(store.getSnapshot()?.offline, true);
});

test("stale watch snapshots never overwrite newer query state, newer events take over and Windows roots match case-insensitively", () => {
  const store = createPoolStore();
  // Initial empty watch event arrives before the manager screen queries disk.
  store.receive({ projects: [] });
  const staleVersion = store.getSnapshot()!.version;
  assert.equal(staleVersion, 1);

  // Query ran at staleVersion and saw a real project on disk: stale empty snapshot must not clobber it.
  assert.equal(
    resolveLiveProject(
      store.getSnapshot(),
      { repoRoot: "D:\\js\\multichrome", watchVersion: staleVersion },
      "p",
    ),
    undefined,
  );

  // While initial query is still pending, warm subscription data can paint immediately.
  const winProject: ProjectPoolSummaryDto = {
    ...project,
    repoRoot: "D:\\js\\multichrome",
    projectId: "p",
  };
  store.receive({ projects: [winProject] });
  assert.equal(store.getSnapshot()!.version, 2);
  assert.equal(
    resolveLiveProject(store.getSnapshot(), { isPending: true }, "p"),
    winProject,
  );

  // Newer watch event (version 2 > query.watchVersion 1) wins and matches Windows path casing/separators.
  assert.equal(
    resolveLiveProject(
      store.getSnapshot(),
      { repoRoot: "d:/js/multichrome", watchVersion: staleVersion },
      "p",
    ),
    winProject,
  );

  // When a newer watch event legitimately removes the project (version 3 > 2), live resolves to null.
  store.receive({ projects: [] });
  assert.equal(
    resolveLiveProject(
      store.getSnapshot(),
      { repoRoot: "D:\\js\\multichrome", watchVersion: 2 },
      "p",
    ),
    null,
  );

  // Disconnect preserves version and falls back to query state.
  store.disconnect();
  assert.equal(store.getSnapshot()?.version, 3);
  assert.equal(
    resolveLiveProject(
      store.getSnapshot(),
      { repoRoot: "D:\\js\\multichrome", watchVersion: 2 },
      "p",
    ),
    undefined,
  );
});
