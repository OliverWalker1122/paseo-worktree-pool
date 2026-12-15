import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { compileFunction } from "node:vm";
import ts from "typescript";
import { indexSnapshot } from "../client/store";
import { messages } from "../shared/i18n";
import type { PoolDto } from "../shared/contracts";

// Render the actual TSX with synchronous host doubles. Native controls are leaves.
const load = createRequire(
  new URL("../client/ComposerPoolPill.tsx", import.meta.url),
);
function surface(file: string) {
  const source = readFileSync(
    new URL("../client/" + file + ".tsx", import.meta.url),
    "utf8",
  );
  const { outputText } = ts.transpileModule(source, {
    fileName: file + ".tsx",
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  return compileFunction(outputText, ["exports", "require"]);
}
const screens = ["ComposerPoolPill", "PoolManagerScreen", "PoolDialog"].map(
  surface,
);
const owner = {
  id: "bg/1",
  title: "Task",
  status: "idle",
  background: true,
  leasedByAgentId: "a",
  leasedByWorkspaceId: "local",
};
const pool: PoolDto = {
  id: "p",
  path: "/repo/p",
  name: "Alpha",
  notes: "",
  createdAt: "now",
  branch: "task",
  status: "leased",
  dirtyFileCount: 0,
  unmergedCount: 0,
  ownerWorkspaces: [owner],
  isBuilding: true,
  buildProcess: "cargo",
  diskBytes: null,
};
type Props = Record<string, any>;
function render(screen: string, pools: PoolDto[], options: Props = {}) {
  const project = {
    projectId: "project",
    repoRoot: "/repo",
    pools,
    enabled: true,
    defaultBaseRef: null,
  };
  const snapshot = indexSnapshot({ projects: [project] });
  const calls: unknown[] = [];
  const theme = { colors: {} };
  const props = {
    theme,
    layout: { compact: true },
    params: { projectId: "project" },
    host: { id: "host 1" },
    agentId: "a",
    workspaceId: "local",
    close: () => calls.push("close"),
    openSettings: () => calls.push("settings"),
    reconnect: () => calls.push("reconnect"),
    run: (fn: Function) => fn(),
    pools,
    dialog: { kind: "more", poolId: "p" },
    ...options,
  };
  const doubles: Props = {
    react: {
      useState: (v: unknown) => [v, () => {}],
      useEffect: () => {},
      useRef: (v: unknown) => ({ current: v }),
    },
    "react-native": { View: "View" },
    "@getpaseo/plugin/client": {
      useWorkspace: () => ({
        kind: "local_checkout",
        ...project,
        directory: "/repo",
      }),
      useAgent: () => ({ excluded: false }),
      useSettings: () => options.settings,
      useProjects: () => [],
      usePaseo: () => ({}),
      openExternalUrl: async (url: string) => {
        calls.push(url);
      },
      useRpc:
        ({ name }: { name: string }) =>
        async (input: unknown) => {
          calls.push([name, input]);
        },
    },
    "@getpaseo/plugin/client/ui": {
      ComposerPill: "pill",
      Modal: { Content: "Content" },
      useToast: () => ({}),
    },
    "@tanstack/react-query": {
      useQuery: ({ queryKey }: Props) => ({
        refetch: () => calls.push("refetch"),
        data:
          queryKey[2] === "projects"
            ? [project]
            : queryKey[2] === "project"
              ? project
              : null,
      }),
      useMutation: ({ mutationFn, onSuccess }: Props) => ({
        mutate: async (v: unknown) => {
          await mutationFn(v);
          onSuccess?.();
        },
      }),
    },
    "./locale": {
      useT: () => (key: keyof typeof messages.en, args: Props) =>
        messages["zh-CN"][key].replace(/{{(\w+)}}/g, (_, k) => String(args[k])),
    },
    "./store": {
      ...load("./store"),
      usePools: (fn: Function) =>
        fn(options.offline ? { ...snapshot, offline: true } : snapshot),
    },
    "./WorkspaceBadge": {
      useWorkspacePool: (id: string) => snapshot.byOwner.get(id),
    },
    "./ui": {
      Button: "Button",
      Inline: "Inline",
      Label: "Label",
      PluginModal: ({ children }: Props) => children,
      PoolDetails: ({ actions }: Props) => actions,
      useTheme: () => theme,
      useFocusRing: () => ({}),
      usePoolCapacity: (rows: PoolDto[]) => ({
        rows,
        queried: new Map(),
        counts: {},
        bytes: null,
      }),
    },
    "./PoolList": { PoolList: ({ render }: Props) => pools.map(render) },
    "./PoolDialog": {},
    "./ProjectPicker": {},
  };
  const exports: Props = {};
  for (const mount of screens)
    mount(exports, (id: string) => doubles[id] ?? load(id));
  const nodes: Props[] = [];
  function visit(node: any) {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node?.props) return;
    if (typeof node.type === "function") return visit(node.type(node.props));
    nodes.push(node.props);
    visit(node.props.children);
  }
  visit(exports[screen](props));
  return {
    calls,
    nodes,
    button: (label: string) => nodes.find((n) => n.label === label),
  };
}

test("Local pill and popover isolate chats, show builds, count multiple leases and open the actual workspace", async () => {
  const other = {
    ...pool,
    id: "q",
    ownerWorkspaces: [{ ...owner, id: "second" }],
  };
  const pools = [pool, other];
  assert.equal(
    render("ComposerPoolPill", pools).button("Alpha · 编译中 +1")?.icon,
    "Hammer",
  );
  assert.ok(
    render("ComposerPoolPill", pools, { agentId: "b" }).button(
      "工作树池 · 0/2 空闲",
    ),
  );
  assert.ok(
    render("ComposerPoolPill", [{ ...pool, isBuilding: false }]).button(
      "Alpha",
    ),
  );
  const local = render("LocalPoolPopover", pools);
  await local.button("打开工作区查看改动")!.onPress();
  assert.deepEqual(local.calls, [
    "paseo://h/host%201/workspace/bg%2F1",
    "close",
  ]);
  assert.equal(local.nodes.filter((n) => n.label === "归还工作树").length, 2);
});

test("0/N independent action gates expansion and explains why", () => {
  for (const [status, autoCreateOnFull, autoCreateMaxPools, disabled, hint] of [
    ["loading", true, 0, true, "无法确认"],
    ["error", true, 0, true, "无法确认"],
    ["ready", false, 8, true, "未开启"],
    ["ready", true, 1, true, "已达"],
    ["ready", true, 0, false, "将自动新建"],
    ["ready", true, 2, false, "将自动新建"],
  ] as const) {
    const ui = render("LocalPoolPopover", [pool], {
      agentId: "b",
      settings: { status, values: { autoCreateOnFull, autoCreateMaxPools } },
    });
    assert.equal(ui.button("新建独立池工作区")?.disabled, disabled);
    assert.ok(
      ui.nodes.some(
        (n) => typeof n.children === "string" && n.children.includes(hint),
      ),
    );
  }
  const free = { ...pool, status: "free" as const, ownerWorkspaces: [] };
  assert.equal(
    render("LocalPoolPopover", [free], {
      settings: { status: "loading" },
    }).button("新建独立池工作区")?.disabled,
    false,
  );
});

test("orphan return actions target only the borrowed owner, close without disk refetch and expose global settings", async () => {
  const foreground = {
    ...owner,
    id: "fg",
    title: "Independent",
    background: false,
  };
  const shared = { ...pool, ownerWorkspaces: [foreground, owner] };
  const manager = render("PoolManagerScreen", [pool]);
  await manager.button("归还工作树")!.onPress();
  manager.button("全局设置")!.onPress();
  const release = ["pool.release-lease", { workspaceId: owner.id }];
  assert.deepEqual(manager.calls, [release, "settings"]);
  assert.ok(!render("PoolManagerScreen", [shared]).button("归还工作树"));
  const dialog = render("PoolDialog", [shared]);
  assert.ok(!dialog.button("归还工作树 · Independent"));
  await dialog.button("归还工作树 · Task")!.onPress();
  assert.deepEqual(dialog.calls, [release]);
  const opened: unknown[] = [];
  const fgOnly = { ...pool, ownerWorkspaces: [foreground] };
  assert.ok(!render("PoolManagerScreen", [fgOnly]).button("归还工作树"));
  const fgMore = render("PoolDialog", [fgOnly], {
    open: (next: unknown) => opened.push(next),
  });
  fgMore.button("归档工作区并释放")!.onPress();
  assert.deepEqual(opened, [
    {
      kind: "archiveWorkspace",
      poolId: "p",
      status: "leased",
      workspaceId: "fg",
      workspaceTitle: "Independent",
    },
  ]);
  const fgConfirm = render("PoolDialog", [fgOnly], {
    dialog: opened[0],
  });
  await fgConfirm.button("归档工作区并释放")!.onPress();
  assert.deepEqual(fgConfirm.calls, [
    ["pool.archive-workspace", { workspaceId: "fg" }],
  ]);
  assert.ok(
    !render("PoolStatusPopover", [shared], { workspaceId: "fg" }).button(
      "归还工作树",
    ),
  );
  const popover = render("PoolStatusPopover", [shared], {
    workspaceId: owner.id,
  });
  await popover.button("归还工作树")!.onPress();
  assert.deepEqual(popover.calls, [release, "close"]);

  const offlineManager = render("PoolManagerScreen", [pool], { offline: true });
  assert.ok(
    offlineManager.nodes.some(
      (n) => n.children === "实时更新已断开，正在自动重连…",
    ),
  );
  offlineManager.button("刷新")!.onPress();
  assert.deepEqual(offlineManager.calls, ["reconnect", "refetch"]);
});

test("PluginModal bridges Theme and PoolContext inside Modal.Content across mobile portals", () => {
  const uiModule = surface("ui");
  const ThemeCtx = { Provider: "Theme.Provider" };
  const StoreCtx = { Provider: "PoolContext.Provider" };
  const fakeTheme = { colors: { foreground: "#111" } };
  const fakeStore = { getSnapshot: () => null };
  const exports: Props = {};
  const doubles: Props = {
    react: {
      createContext: () => ThemeCtx,
      useContext: (ctx: unknown) =>
        ctx === ThemeCtx ? fakeTheme : ctx === StoreCtx ? fakeStore : null,
      useState: (v: unknown) => [v, () => {}],
      useEffect: () => {},
      useRef: (v: unknown) => ({ current: v }),
      useMemo: (fn: Function) => fn(),
    },
    "react-native": {
      View: "View",
      Text: "Text",
      Pressable: "Pressable",
      Platform: { OS: "android" },
      StyleSheet: { absoluteFill: {} },
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      Modal: Object.assign(() => null, { Content: "Modal.Content" }),
      TextInput: "TextInput",
      copyText: async () => {},
      useToast: () => ({}),
    },
    "./store": { PoolContext: StoreCtx },
    "./presentation": {},
    "./locale": { useT: () => (k: string) => k },
  };
  uiModule(exports, (id: string) => doubles[id] ?? load(id));
  // Verify the rendered tree embeds both Providers directly inside Modal.Content.
  const modalEl = exports.PluginModal({
    open: true,
    title: "More",
    onOpenChange: () => {},
    children: "body",
  });
  const contentEl = modalEl.props.children;
  assert.equal(contentEl.type, "Modal.Content");
  const storeProvider = contentEl.props.children;
  assert.equal(storeProvider.type, StoreCtx.Provider);
  assert.equal(storeProvider.props.value, fakeStore);
  const themeProvider = storeProvider.props.children;
  assert.equal(themeProvider.type, ThemeCtx.Provider);
  assert.equal(themeProvider.props.value, fakeTheme);
  assert.equal(themeProvider.props.children, "body");
});

test("dirty action sheet shows task origin, pending files and source workspace jump only when active", () => {
  const jumped: string[] = [];
  const dirtyPool: PoolDto = {
    ...pool,
    status: "dirty",
    ownerWorkspaces: [],
    dirtyFileCount: 6,
    dirtyFiles: [
      "src/billing/invoice-history.js",
      "src/billing/invoice-store.js",
    ],
    lastOwner: {
      title: "历史明细表",
      sourceTitle: "账单接口排查",
      sourceWorkspaceId: "wks_origin",
      sourceWorkspaceActive: true,
      archivedAt: "2026-12-15T00:59:00.000Z",
    },
  };
  const sheet = render("PoolDialog", [dirtyPool], {
    jump: (id: string) => jumped.push(id),
  });
  assert.ok(
    sheet.nodes.some(
      (n) =>
        typeof n.label === "string" &&
        n.label.includes("账单接口排查 · 历史明细表"),
    ),
  );
  assert.ok(
    sheet.nodes.some((n) => n.label === "src/billing/invoice-history.js"),
  );
  sheet.button("打开原工作区")!.onPress();
  assert.deepEqual(jumped, ["wks_origin"]);
  assert.deepEqual(sheet.calls, ["close"]);
  const inactive = render(
    "PoolDialog",
    [
      {
        ...dirtyPool,
        lastOwner: { ...dirtyPool.lastOwner!, sourceWorkspaceActive: false },
      },
    ],
    { jump: (id: string) => jumped.push(id) },
  );
  assert.ok(!inactive.button("打开原工作区"));
});
