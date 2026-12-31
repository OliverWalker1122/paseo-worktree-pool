import { execFile } from "node:child_process";
import { lstat, readdir } from "node:fs/promises";
import { join, resolve as absolute } from "node:path";

// Windows 按文件长度估算。只记有硬链接的文件，避免索引整个工作树。
export async function logicalBytes(root: string): Promise<number | null> {
  const deadline = Date.now() + 120000;
  const stack = [root];
  const seen = new Set<string>();
  let bytes = 0;
  try {
    while (stack.length) {
      if (Date.now() >= deadline) return null;
      await Promise.all(
        stack.splice(-16).map(async (path) => {
          const stat = await lstat(path, { bigint: true });
          if (stat.isDirectory()) {
            for (const name of await readdir(path))
              stack.push(join(path, name));
          } else if (stat.isFile()) {
            if (stat.nlink > 1n && stat.ino !== 0n) {
              const key = `${stat.dev}:${stat.ino}`;
              if (seen.has(key)) return;
              seen.add(key);
            }
            bytes += Number(stat.size);
          }
        }),
      );
    }
    return Number.isSafeInteger(bytes) ? bytes : null;
  } catch {
    return null;
  }
}

export function diskUsage(path: string): Promise<number | null> {
  if (process.platform === "win32") return logicalBytes(path);
  return new Promise<number | null>((resolve) => {
    // du can emit a usable total even when some files vanished during the scan.
    execFile(
      "du",
      ["-sk", absolute(path)],
      { timeout: 120000 },
      (_, stdout) => {
        const blocks = /^\s*(\d+)(?=\s|$)/.exec(stdout)?.[1];
        const bytes = Number(blocks) * 1024;
        resolve(Number.isSafeInteger(bytes) ? bytes : null);
      },
    );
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
