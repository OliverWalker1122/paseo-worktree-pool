import { execFile } from "node:child_process";
import { readFile, readdir, readlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { LANGUAGE_PRESETS } from "../shared/languages";
import { inside } from "./git-ops";
export function diskUsage(path: string): Promise<number | null> {
  return new Promise<number | null>((resolve) => {
    // du can emit a usable total even when some files vanished during the scan.
    execFile("du", ["-sk", "--", path], { timeout: 120000 }, (_, stdout) => {
      const blocks = /^\s*(\d+)(?=\s|$)/.exec(stdout)?.[1];
      const bytes = Number(blocks) * 1024;
      resolve(Number.isSafeInteger(bytes) ? bytes : null);
    });
  }).catch(() => null);
}
export class DiskCache {
  private values = new Map<string, number>();
  private flights = new Map<string, Promise<number | null>>();
  // Share the two background slots across manager and popover requests.
  private requests = new Map<string, Promise<number | null>>();
  private queue: (() => void)[] = [];
  private active = 0;
  private failed = new Set<string>();
  pending(path: string) {
    if (this.requests.has(path)) return true;
    return this.failed.has(path) ? false : undefined;
  }
  request(path: string, changed: () => void) {
    const existing = this.requests.get(path);
    if (existing) return existing;
    const ready = new Promise<void>((start) => {
      if (this.active < 2) {
        this.active++;
        start();
      } else this.queue.push(start);
    });
    const task = ready
      .then(() => this.measure(path))
      .catch(() => null)
      .then((bytes) => {
        if (bytes === null) this.failed.add(path);
        else this.failed.delete(path);
        this.requests.delete(path);
        const next = this.queue.shift();
        if (next) next();
        else this.active--;
        changed();
        return bytes;
      });
    this.requests.set(path, task);
    return task;
  }
  get(path: string) {
    return this.values.get(path) ?? null;
  }
  forget(path: string) {
    this.values.delete(path);
    this.failed.delete(path);
  }
  measure(path: string) {
    let flight = this.flights.get(path);
    if (!flight) {
      flight = diskUsage(path)
        .then((bytes) => {
          if (bytes === null) this.forget(path);
          else this.values.set(path, bytes);
          return bytes;
        })
        .finally(() => this.flights.delete(path));
      this.flights.set(path, flight);
    }
    return flight;
  }
}
const compilers = new Set(LANGUAGE_PRESETS.flatMap((p) => p.processes));
const wrappers = /^(?:node(?:-MainThread)?|bun|python3?(?:\.\d+)?)$/;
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
    const name = basename(arg).replace(/\.(?:[cm]?js|ts|py|exe)$/i, "");
    return compilers.has(name) ? name : null;
  }
  return null;
}
export async function builds(paths: string[], proc = "/proc") {
  const found = new Map<string, string>();
  if (!paths.length) return found;
  const pids = (await readdir(proc)).filter((pid) => /^\d+$/.test(pid));
  // Bound open descriptors on busy hosts. Never collect command arguments for unrelated processes.
  for (let start = 0; start < pids.length; start += 32) {
    await Promise.all(
      pids.slice(start, start + 32).map(async (pid) => {
        const dir = join(proc, pid);
        const comm = (
          await readFile(join(dir, "comm"), "utf8").catch(() => "")
        ).trim();
        const direct = comm.startsWith("next-server")
          ? "next"
          : compilers.has(comm)
            ? comm
            : null;
        if (!direct && !wrappers.test(comm)) return;
        const args = (
          await readFile(join(dir, "cmdline"), "utf8").catch(() => "")
        )
          .split("\0")
          .filter(Boolean);
        const tool = direct ?? scriptTool(args);
        if (!tool) return;
        const cwd = await readlink(join(dir, "cwd")).catch(() => "");
        for (const path of paths) {
          if (
            (cwd && inside(path, cwd)) ||
            args.some((arg) =>
              arg
                .split("=")
                .some(
                  (value) => value === path || value.startsWith(path + "/"),
                ),
            )
          )
            found.set(path, tool);
        }
      }),
    );
  }
  return found;
}

export async function refreshBuilds(
  leased: { path: string; buildProcess: string | null; isBuilding: boolean }[],
) {
  if (!leased.length || process.platform !== "linux") return false;
  const active = await builds(leased.map((p) => p.path));
  let changed = false;
  for (const pool of leased) {
    const name = active.get(pool.path) ?? null;
    if (name !== pool.buildProcess) changed = true;
    pool.buildProcess = name;
    pool.isBuilding = !!name;
  }
  return changed;
}
