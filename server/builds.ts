import { execFile } from "node:child_process";
import { readFile, readdir, readlink } from "node:fs/promises";
import { basename, join, win32 } from "node:path";
import { promisify } from "node:util";
import { LANGUAGE_PRESETS } from "../shared/languages";
import { inside } from "./git-ops";

const compilers = new Set(LANGUAGE_PRESETS.flatMap((p) => p.processes));
const wrappers = /^(?:node(?:-MainThread)?|MainThread|bun|python3?(?:\.\d+)?)$/;
const takesValue = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "--conditions",
  "-C",
  "--preload",
  "-W",
  "-X",
]);
function scriptTool(args: string[]) {
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (["-c", "-e", "--eval", "-p", "--print"].includes(arg)) return null;
    if (takesValue.has(arg)) {
      i++;
      continue;
    }
    if (arg === "-m") {
      const name = args[i + 1]?.split(".")[0];
      return compilers.has(name) ? name : null;
    }
    if (arg.startsWith("-")) continue;
    const name = win32
      .basename(arg)
      .replace(/\.(?:[cm]?js|ts|py|exe)$/i, "")
      .toLowerCase();
    return compilers.has(name) ? name : null;
  }
  return null;
}

type Candidate = { name: string; args: string[]; cwd?: string };

function direct(name: string) {
  if (name.startsWith("next-server")) return "next";
  return compilers.has(name) ? name : null;
}

function vanished(error: NodeJS.ErrnoException) {
  // 进程可能在列出 PID 后已经退出。读取权限或设备故障不能当作构建已结束。
  if (error.code === "ENOENT" || error.code === "ESRCH") return "";
  throw error;
}

export async function linuxProcesses(proc: string) {
  const result: Candidate[] = [];
  const pids = (await readdir(proc)).filter((pid) => /^\d+$/.test(pid));
  for (let start = 0; start < pids.length; start += 32) {
    await Promise.all(
      pids.slice(start, start + 32).map(async (pid) => {
        const dir = join(proc, pid);
        const name = (
          await readFile(join(dir, "comm"), "utf8").catch(vanished)
        ).trim();
        if (!direct(name) && !wrappers.test(name)) return;
        const args = (
          await readFile(join(dir, "cmdline"), "utf8").catch(vanished)
        )
          .split("\0")
          .filter(Boolean);
        if (!direct(name) && !scriptTool(args)) return;
        const cwd = await readlink(join(dir, "cwd")).catch(() => "");
        result.push({ name, args, cwd });
      }),
    );
  }
  return result;
}

const exec = promisify(execFile);
async function output(file: string, args: string[]) {
  const { stdout } = await exec(file, args, {
    windowsHide: true,
    timeout: 8000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout;
}

function argumentsOf(line: string) {
  return (line.match(/(?:[^\s"]+|"[^"]*")+/g) ?? []).map((arg) =>
    arg.replaceAll('"', ""),
  );
}

export function windowsProcesses(json: string): Candidate[] {
  const rows = JSON.parse(json);
  if (!Array.isArray(rows)) throw Error("Invalid process list");
  return rows.map(({ Name, CommandLine }) => ({
    name: Name.toLowerCase().replace(/\.exe$/, ""),
    args: argumentsOf(CommandLine ?? ""),
  }));
}

async function readWindows() {
  // 查询条件只有固定的工具名，工作树路径不进入命令。
  const filter = [...compilers, "node", "bun", "python", "python3"]
    .map((name) => "Name='" + name + ".exe'")
    .join(" OR ");
  const script = [
    "$ErrorActionPreference='Stop'",
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
    '$items = @(Get-CimInstance Win32_Process -Filter "' +
      filter +
      '" -Property Name,CommandLine | Select-Object Name,CommandLine)',
    "ConvertTo-Json -InputObject $items -Compress",
  ].join("; ");
  const powershell = join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  return windowsProcesses(
    await output(powershell, [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      script,
    ]),
  );
}

export async function macProcesses(run = output) {
  const processes = new Map<string, Candidate>();
  const list = await run("/bin/ps", ["-axo", "pid=,comm="]);
  for (const [, pid, command] of list.matchAll(/^\s*(\d+)\s+(.+)$/gm)) {
    const name = basename(command);
    if (direct(name) || wrappers.test(name))
      processes.set(pid, { name, args: [] });
  }
  if (!processes.size) return [];
  const ids = [...processes.keys()].join(",");
  const [commands, directories] = await Promise.all([
    run("/bin/ps", ["-ww", "-p", ids, "-o", "pid=,args="]),
    run("/usr/sbin/lsof", ["-nP", "-a", "-d", "cwd", "-p", ids, "-Fpn"]),
  ]);
  for (const [, pid, command] of commands.matchAll(/^\s*(\d+)\s+(.+)$/gm)) {
    const item = processes.get(pid);
    if (item) item.args = argumentsOf(command);
  }
  let item: Candidate | undefined;
  for (const line of directories.split("\n")) {
    if (line.startsWith("p")) item = processes.get(line.slice(1));
    if (item && line.startsWith("n/")) item.cwd = line.slice(1);
  }
  return [...processes.values()];
}

async function readProcesses() {
  switch (process.platform) {
    case "linux":
      return linuxProcesses("/proc");
    case "darwin":
      return macProcesses();
    case "win32":
      return readWindows();
    default:
      throw Error("Unsupported platform");
  }
}

export function matchBuilds(
  paths: string[],
  candidates: Candidate[],
  windows = process.platform === "win32",
) {
  const found = new Map<string, string>();
  let uncertain = false;
  for (const { name, args, cwd } of candidates) {
    const tool =
      direct(name) ?? (wrappers.test(name) ? scriptTool(args) : null);
    if (!tool) {
      if (wrappers.test(name) && !args.length) uncertain = true;
      continue;
    }
    let matched = false;
    for (const path of paths) {
      const contains = (value: string) => {
        if (!windows) return value === path || value.startsWith(path + "/");
        if (!win32.isAbsolute(value)) return false;
        const rel = win32.relative(path, value);
        return (
          !win32.isAbsolute(rel) && rel !== ".." && !rel.startsWith("..\\")
        );
      };
      if (
        (cwd && inside(path, cwd)) ||
        args.some(
          (arg) => contains(arg) || contains(arg.slice(arg.indexOf("=") + 1)),
        )
      ) {
        found.set(path, tool);
        matched = true;
      }
    }
    // Windows 的 CIM 不提供工作目录。没有路径的独立编译命令需要保守处理。
    // esbuild 的常驻服务会随编辑器启动，单凭服务存在无法判断是否正在编译。
    if (
      !matched &&
      !cwd &&
      !(tool === "esbuild" && args.some((arg) => arg.startsWith("--service=")))
    )
      uncertain = true;
  }
  return { found, uncertain };
}

export const processProbe = { read: readProcesses };
let refreshing: Promise<Candidate[]> | undefined;

export async function ensureNotBuilding(root: string) {
  const scan = await processProbe
    .read()
    .then((candidates) => matchBuilds([root], candidates))
    .catch(() => null);
  if (scan?.found.has(root)) throw Error("Build in progress");
  if (!scan || scan.uncertain)
    throw Error("Cannot verify build status. Cache cleanup skipped.");
}

export async function refreshBuilds(
  leased: { path: string; buildProcess: string | null; isBuilding: boolean }[],
) {
  if (!leased.length) return false;
  let active: Map<string, string>;
  try {
    // 面板与订阅共享正在进行的查询。清理前始终重新检查。
    refreshing ??= processProbe.read().finally(() => {
      refreshing = undefined;
    });
    active = matchBuilds(
      leased.map((p) => p.path),
      await refreshing,
    ).found;
  } catch {
    // 探测失败时仍然发布租用状态，保留已有的构建标记。
    return false;
  }
  let changed = false;
  for (const pool of leased) {
    const name = active.get(pool.path) ?? null;
    if (name !== pool.buildProcess) changed = true;
    pool.buildProcess = name;
    pool.isBuilding = !!name;
  }
  return changed;
}
