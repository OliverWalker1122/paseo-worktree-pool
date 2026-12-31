import { mkdtemp, mkdir, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type {
  PluginServerContext,
  PluginNotificationSendInput,
} from "@getpaseo/plugin/server";
import type { PluginRpcContract, RpcInput, RpcOutput } from "@getpaseo/plugin";
import contribute from "../index.server";
import { git } from "../server/git-ops";
import { processProbe } from "../server/builds";
import { RegistryStore } from "../server/registry-store";
import { Reconciler } from "../server/reconciler";
import type { Paseo } from "../server/paseo-queries";
import { GlobalSettingsSchema } from "../shared/settings";
import { createPool, getProjectState } from "../shared/contracts";

export async function fixture(t: TestContext) {
  // 临时仓库的测试结果不应取决于开发机上其他项目的编译任务。
  t.mock.method(processProbe, "read", async () => []);
  const tmp = await mkdtemp(join(await realpath(tmpdir()), "pool-unit-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const root = join(tmp, "repo");
  await mkdir(join(root, "pkg"), { recursive: true });
  await git(root, "init", "-b", "main");
  await git(root, "config", "user.email", "test@example.invalid");
  await git(root, "config", "user.name", "Test");
  await git(root, "config", "commit.gpgSign", "false");
  await writeFile(join(root, "pkg/file"), "one");
  await writeFile(join(root, ".gitignore"), "target/\n.next/\n");
  await git(root, "add", ".");
  await git(root, "commit", "-m", "init");
  const core = new Reconciler(new RegistryStore(join(tmp, "registry.json")));
  const policy = GlobalSettingsSchema.parse({});
  const notifications: PluginNotificationSendInput[] = [];
  const handlers = new Map<string, Function>();
  const projects = [{ projectRootPath: root, projectId: "test" }];
  const active: {
    id: string;
    workspaceDirectory: string;
    name: string;
    status: string;
  }[] = [];
  const patches: unknown[] = [],
    reopened: unknown[] = [];
  const paseo = {
    projects: { list: async () => ({ projects }) },
    workspaces: {
      list: async () => ({ entries: active, pageInfo: { hasMore: false } }),
      ref: () => ({
        setMetadata: async (patch: unknown) => {
          patches.push(patch);
        },
      }),
      create: async (input: unknown) => {
        reopened.push(input);
        return { id: "new" };
      },
    },
  } as unknown as Paseo;
  const server = {
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: policy }),
    }),
    addHook: (name: string, fn: Function) => {
      handlers.set(name, fn);
      return () => {};
    },
    handle: (contract: PluginRpcContract, fn: Function) =>
      handlers.set(contract.name, async (input: unknown, ctx: unknown) => {
        const output = await fn(contract.input.parse(input), ctx);
        return contract.output?.parse(output);
      }),
    notifications: {
      send: async (n: PluginNotificationSendInput) => {
        notifications.push(n);
        return { status: "sent" };
      },
    },
  } as unknown as PluginServerContext;
  const stop = contribute(server, core);
  t.after(stop);
  const rpc = <T extends PluginRpcContract>(
    contract: T,
    input: RpcInput<T>,
  ): Promise<RpcOutput<T>> => handlers.get(contract.name)!(input, { paseo });
  const config = await rpc(createPool, {
    projectId: "test",
    items: [{ name: "one" }],
    enableProject: true,
  });
  const pool = config.pools[0];
  const key = { repoRoot: root, poolId: pool.id };
  const state = async () =>
    (await rpc(getProjectState, { cwd: root })).pools.find(
      (p) => p.id === pool.id,
    )!;
  const before = (source: object = {}, metadata: object = {}) =>
    handlers.get("workspace.create.before")!(
      {
        request: {
          source: { kind: "worktree", cwd: root, ...source },
          metadata,
        },
      },
      { paseo },
    );
  const after = (
    request: { source: { path: string }; metadata: object },
    archive = false,
  ) =>
    handlers.get(
      archive ? "workspace.archive.after" : "workspace.create.after",
    )!(
      {
        workspace: {
          id: "w",
          cwd: request.source.path,
          metadata: request.metadata,
        },
      },
      { paseo },
    );
  return {
    tmp,
    root,
    pool,
    key,
    core,
    policy,
    projects,
    active,
    patches,
    notifications,
    reopened,
    paseo,
    rpc,
    state,
    before,
    after,
    handlers,
  };
}
