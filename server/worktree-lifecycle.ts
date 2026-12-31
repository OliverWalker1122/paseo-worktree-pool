import { execFile, spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import net from "node:net";
import { join } from "node:path";
import { absent } from "./registry-store";

const PASEO_CONFIG_FILE = "paseo.json";
const MAX_PASEO_CONFIG_BYTES = 256 * 1024;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const MAX_OUTPUT_CHARS = 4096;
const KILL_GRACE_MS = 1000;
const windows = process.platform === "win32";
const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");

export const DEFAULT_SETUP_TIMEOUT_MS = 25_000;
export const DEFAULT_TEARDOWN_TIMEOUT_MS = 60_000;

export interface WorktreeLifecycleConfig {
  setup: string[];
  teardown: string[];
  teardownTimeoutMs: number;
}

export interface LifecycleRunOptions {
  kind: "setup" | "teardown";
  repoRoot: string;
  worktreePath: string;
  branch: string;
  port?: number | null;
  timeoutMs: number;
  signal?: AbortSignal;
}

function normalizeCommands(raw: unknown): string[] {
  if (typeof raw === "string") return raw.trim() ? [raw] : [];
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is string =>
      typeof entry === "string" && entry.trim().length > 0,
  );
}

function parseTimeout(raw: unknown): number {
  if (
    typeof raw === "number" &&
    Number.isInteger(raw) &&
    raw > 0 &&
    raw <= MAX_TIMER_DELAY_MS
  )
    return raw;
  return DEFAULT_TEARDOWN_TIMEOUT_MS;
}

async function readConfigFile(filePath: string): Promise<string | null> {
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if (absent(error)) return null;
    throw error;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size > MAX_PASEO_CONFIG_BYTES)
      throw Error(
        `${PASEO_CONFIG_FILE} must be a regular file of at most ${MAX_PASEO_CONFIG_BYTES} bytes`,
      );
    const buffer = Buffer.alloc(MAX_PASEO_CONFIG_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        buffer.length - offset,
        null,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > MAX_PASEO_CONFIG_BYTES)
      throw Error(`${PASEO_CONFIG_FILE} exceeds byte limit`);
    return buffer.toString("utf8", 0, offset);
  } finally {
    await handle.close();
  }
}

export async function readWorktreeLifecycle(
  worktreePath: string,
  repoRoot: string,
): Promise<WorktreeLifecycleConfig> {
  const candidates =
    worktreePath === repoRoot
      ? [join(worktreePath, PASEO_CONFIG_FILE)]
      : [
          join(worktreePath, PASEO_CONFIG_FILE),
          join(repoRoot, PASEO_CONFIG_FILE),
        ];
  for (const configPath of candidates) {
    const text = await readConfigFile(configPath);
    if (text === null) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw Error(
        `Failed to parse ${PASEO_CONFIG_FILE} at ${configPath}: ${detail}`,
        {
          cause,
        },
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw Error(
        `Failed to parse ${PASEO_CONFIG_FILE} at ${configPath}: expected a JSON object`,
      );
    }
    const worktree = (parsed as { worktree?: unknown }).worktree;
    if (!worktree || typeof worktree !== "object" || Array.isArray(worktree)) {
      return {
        setup: [],
        teardown: [],
        teardownTimeoutMs: DEFAULT_TEARDOWN_TIMEOUT_MS,
      };
    }
    const record = worktree as Record<string, unknown>;
    return {
      setup: normalizeCommands(record.setup),
      teardown: normalizeCommands(record.teardown),
      teardownTimeoutMs: parseTimeout(record.teardownTimeoutMs),
    };
  }
  return {
    setup: [],
    teardown: [],
    teardownTimeoutMs: DEFAULT_TEARDOWN_TIMEOUT_MS,
  };
}

export async function allocateWorktreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(Error("Failed to allocate worktree port")));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
  });
}

function appendTail(current: string, chunk: string): string {
  const combined = current + chunk;
  return combined.length <= MAX_OUTPUT_CHARS
    ? combined
    : combined.slice(-MAX_OUTPUT_CHARS);
}

function killGroup(child: ChildProcess, sig: NodeJS.Signals) {
  const { pid } = child;
  if (!pid) return;
  if (windows) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    // cmd.exe 及其子进程要一起终止，Windows 不支持负进程号。
    execFile(
      join(system32, "taskkill.exe"),
      ["/pid", String(pid), "/t", "/f"],
      {
        windowsHide: true,
        timeout: KILL_GRACE_MS,
      },
      (error) => {
        if (error && child.exitCode === null) child.kill();
      },
    );
    return;
  }
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      /* Process already exited. */
    }
  }
}

function formatTimeout(ms: number): string {
  return ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${ms}ms`;
}

async function runSingleCommand(
  command: string,
  options: LifecycleRunOptions,
  env: NodeJS.ProcessEnv,
  remainingMs: number,
): Promise<void> {
  if (options.signal?.aborted) {
    throw "reason" in options.signal
      ? options.signal.reason
      : Error(`Worktree ${options.kind} canceled before: ${command}`);
  }
  if (remainingMs <= 0) {
    throw Error(
      `Worktree ${options.kind} command timed out after ${formatTimeout(options.timeoutMs)}: ${command}`,
    );
  }
  await new Promise<void>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const child = spawn(
      windows ? join(system32, "cmd.exe") : "bash",
      windows ? ["/d", "/s", "/c", `"${command}"`] : ["-c", command],
      {
        cwd: options.worktreePath,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: !windows,
        windowsHide: true,
        windowsVerbatimArguments: windows,
      },
    );
    const terminate = () => {
      if (killTimer) return;
      killGroup(child, "SIGTERM");
      killTimer = setTimeout(() => {
        if (!windows) killGroup(child, "SIGKILL");
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, KILL_GRACE_MS);
      killTimer.unref();
    };
    const cleanup = () => {
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onAbort = () => {
      aborted = true;
      terminate();
    };
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, remainingMs);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = appendTail(stdout, chunk.toString("utf8"));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = appendTail(stderr, chunk.toString("utf8"));
    });
    child.once("error", (error) => {
      fail(
        Error(
          `Worktree ${options.kind} command failed: ${command}\n${error.message}`,
          {
            cause: error,
          },
        ),
      );
    });
    child.once("close", (code) => {
      if (timedOut) {
        fail(
          Error(
            `Worktree ${options.kind} command timed out after ${formatTimeout(options.timeoutMs)}: ${command}`,
          ),
        );
        return;
      }
      if (aborted || options.signal?.aborted) {
        fail(
          options.signal && "reason" in options.signal
            ? options.signal.reason
            : Error(`Worktree ${options.kind} canceled during: ${command}`),
        );
        return;
      }
      if (code !== 0) {
        const detail = (stderr || stdout).trim();
        fail(
          Error(
            `Worktree ${options.kind} command failed: ${command}` +
              (detail ? `\n${detail}` : ""),
          ),
        );
        return;
      }
      succeed();
    });
  });
}

export async function runWorktreeLifecycleCommands(
  commands: readonly string[],
  options: LifecycleRunOptions,
): Promise<void> {
  if (!commands.length) return;
  // cmd.exe 无法在 UNC 路径中保持工作目录，可能回退到系统目录。
  if (windows && !/^[a-z]:[\\/]/i.test(options.worktreePath))
    throw Error("Worktree commands on Windows require a drive path");
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.BASH_ENV;
  env.PASEO_SOURCE_CHECKOUT_PATH = options.repoRoot;
  env.PASEO_ROOT_PATH = options.repoRoot;
  env.PASEO_WORKTREE_PATH = options.worktreePath;
  env.PASEO_BRANCH_NAME = options.branch;
  if (options.port !== null && options.port !== undefined)
    env.PASEO_WORKTREE_PORT = String(options.port);
  const deadline = Date.now() + options.timeoutMs;
  for (const command of commands) {
    await runSingleCommand(command, options, env, deadline - Date.now());
  }
}
