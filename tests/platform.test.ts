import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  link,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type {
  PaseoProject as ClientPaseoProject,
  PaseoWorkspace as ClientPaseoWorkspace,
} from "@getpaseo/client";
import type { Project as PresentationProject } from "../client/presentation";
import { cleanArtifacts } from "../server/artifact-cleaner";
import type { PaseoWorkspace as DerivedPaseoWorkspace } from "../server/paseo-queries";
import {
  ensureNotBuilding,
  macProcesses,
  matchBuilds,
  processProbe,
  refreshBuilds,
  windowsProcesses,
} from "../server/builds";
import { exists, validLinked, worktrees } from "../server/git-ops";
import { diskUsage, logicalBytes } from "../server/observability";
import { createPool } from "../shared/contracts";
import { fixture } from "./support";

async function scratch(t: TestContext) {
  const tmp = await mkdtemp(join(await realpath(tmpdir()), "pool 测试-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  return tmp;
}

test("工作树路径保留中文、空格与本机分隔符", async (t) => {
  const { root, rpc } = await fixture(t);
  const path = join(root, ".worktrees", "项目 A");
  await rpc(createPool, { cwd: root, items: [{ name: "开发", path }] });
  assert.ok((await worktrees(root)).some((tree) => tree.path === path));
  assert.ok(await validLinked(root, path));
});

test("Windows 容量统计跳过目录联接、避免硬链接重复计数，区分空目录和读取失败", async (t) => {
  const tmp = await scratch(t);
  const root = join(tmp, "tree");
  await mkdir(root);
  assert.equal(await logicalBytes(root), 0);
  assert.equal(await logicalBytes(join(tmp, "missing")), null);
  const file = join(root, "file");
  await writeFile(file, "hello");
  await link(file, join(root, "copy"));
  await writeFile(join(tmp, "outside"), "outside");
  await symlink(tmp, join(root, "loop"), "junction");
  assert.equal(await logicalBytes(root), 5);
  if (process.platform === "win32") assert.equal(await diskUsage(root), 5);
});

test("Windows 识别带引号的工具参数、盘符、大小写和目录边界", () => {
  const roots = ["C:\\项目 A", "C:\\项目 A2", "D:\\项目 A", "C:\\other"];
  const rows = windowsProcesses(
    JSON.stringify([
      {
        Name: "NODE.EXE",
        CommandLine:
          '"C:\\Program Files\\node.exe" "c:/项目 a/node_modules/vite/bin/vite.js"',
      },
      {
        Name: "Cargo.exe",
        CommandLine:
          'cargo.exe build --manifest-path="C:\\项目 A2\\Cargo.toml"',
      },
      { Name: "python.exe", CommandLine: 'python -m pytest "d:\\项目 A\\pkg"' },
      { Name: "node.exe", CommandLine: "node app.js C:\\other\\tsc" },
      { Name: "esbuild.exe", CommandLine: "esbuild.exe --service=0.27" },
    ]),
  );
  const { found, uncertain } = matchBuilds(roots, rows, true);
  assert.deepEqual(
    [...found],
    [
      [roots[0], "vite"],
      [roots[1], "cargo"],
      [roots[2], "pytest"],
    ],
  );
  assert.equal(uncertain, false);
});

test("macOS 只查询候选进程的参数，按进程号匹配工作目录", async () => {
  const rows = await macProcesses(async (file, args) => {
    if (args.includes("-axo"))
      return " 21 /bin/other\n 22 /opt/node\n 23 /usr/bin/cargo\n";
    assert.equal(args[args.indexOf("-p") + 1], "22,23");
    return file.endsWith("lsof")
      ? "p23\nfcwd\nn/tmp/repo2\np22\nfcwd\nn/tmp/repo A/pkg\n"
      : " 22 node ./node_modules/.bin/tsc\n 23 cargo check\n";
  });
  assert.deepEqual(
    [
      ...matchBuilds(["/tmp/repo", "/tmp/repo A", "/tmp/repo2"], rows, false)
        .found,
    ],
    [
      ["/tmp/repo A", "tsc"],
      ["/tmp/repo2", "cargo"],
    ],
  );
});

test("本机进程探测能识别临时工作树里的构建并拒绝清理", async (t) => {
  const path = await scratch(t);
  const script = join(path, "vite.js");
  await writeFile(
    script,
    "process.stdout.write('ready');setTimeout(()=>{},30000)",
  );
  const child = spawn(
    process.execPath,
    [process.platform === "win32" ? script : "vite.js"],
    { cwd: path, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
  );
  try {
    await once(child.stdout, "data");
    const item = { path, isBuilding: false, buildProcess: null };
    assert.ok(await refreshBuilds([item]));
    assert.equal(item.buildProcess, "vite");
    await assert.rejects(ensureNotBuilding(path), /Build in progress/);
  } finally {
    if (child.exitCode === null) {
      const done = once(child, "close");
      child.kill();
      await done;
    }
  }
});

test("探测失败或无法定位工作目录时保留缓存和租用状态", async (t) => {
  const { pool } = await fixture(t);
  const cache = join(pool.path, ".next/cache/data");
  await mkdir(cache, { recursive: true });
  const item = { path: pool.path, isBuilding: true, buildProcess: "rustc" };
  t.mock.method(processProbe, "read", async () => {
    throw Error("probe failed");
  });
  assert.equal(await refreshBuilds([item]), false);
  assert.equal(item.buildProcess, "rustc");
  await assert.rejects(
    cleanArtifacts(pool.path, "all_caches", 1),
    /Cannot verify/,
  );
  t.mock.method(processProbe, "read", async () => [
    { name: "cargo", args: ["cargo", "build"] },
  ]);
  await assert.rejects(
    cleanArtifacts(pool.path, "stale_only", 1),
    /Cannot verify/,
  );
  assert.ok(await exists(cache));
});

test("从插件 SDK 推导的客户端与服务端类型与 @getpaseo/client 完全等价", () => {
  type AssertExact<A, B> = [A] extends [B]
    ? [B] extends [A]
      ? true
      : never
    : never;
  type ExpectedProject = Pick<
    ClientPaseoProject,
    "projectId" | "projectRootPath" | "projectCustomName" | "projectDisplayName"
  >;
  const exactProject: AssertExact<PresentationProject, ExpectedProject> = true;
  const exactWorkspace: AssertExact<
    DerivedPaseoWorkspace,
    ClientPaseoWorkspace
  > = true;
  assert.deepEqual([exactProject, exactWorkspace], [true, true]);
});
