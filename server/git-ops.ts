import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  appendFile,
  lstat,
  mkdir,
  readFile,
  realpath,
  stat,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
  sep,
} from "node:path";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import type { PluginHookRequests } from "@getpaseo/plugin/server";
import type { ProjectPoolConfig } from "../shared/contracts";
import { absent } from "./registry-store";

const exec = promisify(execFile);
export async function git(path: string, ...args: string[]) {
  const { stdout } = await exec(
    "git",
    ["--no-optional-locks", "-C", path, ...args],
    { maxBuffer: 16 * 1024 * 1024, timeout: 25000, windowsHide: true },
  );
  return stdout.replace(/\n$/, "");
}
export const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
};
export async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (e) {
    if (absent(e)) return false;
    throw e;
  }
}
export async function worktrees(root: string) {
  const output = await git(
    root,
    "-c",
    "core.quotepath=false",
    "worktree",
    "list",
    "--porcelain",
  );
  return output
    .split("\n\n")
    .filter(Boolean)
    .map((record) => {
      const [first, ...fields] = record.split("\n");
      return {
        path: normalize(first.slice("worktree ".length)),
        branch:
          fields
            .find((f) => f.startsWith("branch "))
            ?.slice("branch refs/heads/".length) ?? null,
      };
    });
}
export async function repository(path: string) {
  if (!isAbsolute(path)) throw Error("Absolute path required");
  const cwd = await realpath(path);
  const top = await git(cwd, "rev-parse", "--show-toplevel");
  const sourceRoot = await realpath(top);
  const repoRoot = await realpath((await worktrees(sourceRoot))[0].path);
  if (!inside(sourceRoot, cwd)) throw Error("Invalid checkout path");
  return { repoRoot, sourceRoot, cwd };
}
function managedPath(path: string) {
  return (
    inside(join(homedir(), ".paseo", "worktrees"), path) ||
    /[/\\]worktrees[/\\][a-f0-9]{6,}[/\\][^/\\]+(?:[/\\]|$)/i.test(path)
  );
}
export async function validLinked(root: string, path: string) {
  if (
    relative(root, path) === "" ||
    managedPath(path) ||
    !(await exists(path)) ||
    (await realpath(path)) !== path
  )
    return false;
  if (!(await exists(join(path, ".git")))) return false;
  const [checkout, common] = await Promise.all([
    git(
      path,
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--absolute-git-dir",
      "--git-common-dir",
    ),
    git(root, "rev-parse", "--path-format=absolute", "--git-common-dir"),
  ]);
  const [top, admin, shared] = checkout.split("\n");
  return (
    relative(top, path) === "" &&
    relative(shared, common) === "" &&
    relative(admin, common) !== "" &&
    !(await exists(join(admin, "paseo/worktree.json")))
  );
}

async function hasRef(root: string, ref: string) {
  try {
    await git(root, "show-ref", "--verify", "--quiet", ref);
    return true;
  } catch (e) {
    if ((e as { code: number }).code === 1) return false;
    throw e;
  }
}
export async function commit(root: string, ref: string) {
  if (!ref.trim() || ref.startsWith("-")) throw Error("Invalid base ref");
  return git(
    root,
    "rev-parse",
    "--verify",
    "--end-of-options",
    ref + "^{commit}",
  ).catch((cause) => {
    throw Error("Invalid base ref: " + ref, { cause });
  });
}
export async function defaultBase(root: string) {
  const remote = await git(
    root,
    "symbolic-ref",
    "-q",
    "refs/remotes/origin/HEAD",
  ).catch(() => null);
  if (remote && (await commit(root, remote).catch(() => null))) return remote;
  if (await commit(root, "refs/heads/main").catch(() => null))
    return "refs/heads/main";
  return commit(root, "HEAD").catch(() => null);
}
// Reconciliation may recover from a deleted ref. Never silently change a requested checkout.
export async function idleBase(config: ProjectPoolConfig) {
  if (!config.defaultBaseRef) return defaultBase(config.repoRoot);
  return requiredBase(config).catch(() => defaultBase(config.repoRoot));
}
export async function requiredBase({
  repoRoot,
  defaultBaseRef,
}: ProjectPoolConfig) {
  if (defaultBaseRef) {
    const sha = await commit(repoRoot, defaultBaseRef);
    return defaultBaseRef === "HEAD" ? sha : defaultBaseRef;
  }
  const base = await defaultBase(repoRoot);
  if (!base)
    throw Error("No valid base commit. Create an initial commit first.");
  return base;
}
export async function currentBranch(path: string) {
  return (await git(path, "branch", "--show-current")) || null;
}
function parsePorcelainPath(line: string) {
  let raw = line.slice(3);
  if ((line[0] === "R" || line[0] === "C") && raw.includes(" -> "))
    raw = raw.slice(raw.lastIndexOf(" -> ") + 4);
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"'))
    raw = raw.slice(1, -1).replace(/\\(["\\])/g, "$1");
  return raw.replace(/\/+$/, "").trim();
}
export async function inspectPoolGitState(path: string, base: string | null) {
  const [branch, status, sha] = await Promise.all([
    currentBranch(path),
    git(
      path,
      "-c",
      "core.quotepath=false",
      "status",
      "--porcelain=v1",
      "-unormal",
    ),
    base ? commit(path, base) : null,
  ]);
  const lines = status ? status.split("\n").filter(Boolean) : [];
  const dirtyFileCount = lines.length;
  const dirtyFiles = lines.slice(0, 5).map(parsePorcelainPath).filter(Boolean);
  if (!sha) return { branch, dirtyFileCount, dirtyFiles, unmergedCount: 0 };
  const ahead = async (ref: string) =>
    Number(await git(path, "rev-list", "--count", ref + "..HEAD", "--"));
  let unmergedCount = await ahead(sha);
  if (unmergedCount && branch) {
    const upstream = await git(
      path,
      "rev-parse",
      "--symbolic-full-name",
      "@{upstream}",
    ).catch(() => null);
    const origin = "refs/remotes/origin/" + branch;
    if (
      (upstream && (await ahead(upstream)) === 0) ||
      ((await hasRef(path, origin)) && (await ahead(origin)) === 0)
    )
      unmergedCount = 0;
  }
  if (unmergedCount) {
    const cherry = await git(path, "cherry", sha, "HEAD");
    const plus = cherry
      .split("\n")
      .filter((line) => line.startsWith("+")).length;
    // cherry omits merges. A merge may contain conflict resolutions of its own.
    const merges = Number(
      await git(path, "rev-list", "--count", "--merges", sha + "..HEAD", "--"),
    );
    unmergedCount = plus + merges;
  }
  return { branch, dirtyFileCount, dirtyFiles, unmergedCount };
}
export async function detach(path: string, base: string) {
  await git(
    path,
    "checkout",
    "--no-overwrite-ignore",
    "--detach",
    await commit(path, base),
  );
}
async function isAncestor(root: string, ancestor: string, descendant: string) {
  try {
    await git(root, "merge-base", "--is-ancestor", ancestor, descendant);
    return true;
  } catch (e) {
    if ((e as { code?: number }).code === 1) return false;
    throw e;
  }
}
export async function pruneMergedBranch(
  root: string,
  branch: string,
  targets: ReadonlyArray<string | null | undefined>,
) {
  if (!branch.trim() || branch.startsWith("-") || branch === "HEAD")
    return false;
  const ref = "refs/heads/" + branch;
  const tip = await commit(root, ref).catch(() => null);
  if (!tip) return false;
  if ((await worktrees(root)).some((t) => t.branch === branch)) return false;
  const seen = new Set<string>();
  let merged = false;
  for (const target of targets) {
    if (!target) continue;
    const sha = await commit(root, target).catch(() => null);
    if (!sha || seen.has(sha)) continue;
    seen.add(sha);
    if (await isAncestor(root, tip, sha)) {
      merged = true;
      break;
    }
  }
  if (!merged) return false;
  await git(root, "update-ref", "-d", ref, tip);
  await git(root, "config", "--remove-section", "branch." + branch).catch(
    () => {},
  );
  return true;
}
export async function rollbackCheckout(
  path: string,
  idle: string,
  created?: string,
  start?: string,
) {
  try {
    await detach(path, idle);
    if (
      created &&
      start &&
      (await commit(path, "refs/heads/" + created)) === start
    )
      await git(path, "branch", "-D", "--", created);
  } catch {
    /* Preserve the original failure and any branch we cannot safely remove. */
  }
}
export function slug(name: string, fallback?: string) {
  const value = name.replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "");
  if (!value && fallback) return fallback;
  if (!value) throw Error("Invalid worktree name");
  return value;
}
async function uniqueBranch(path: string, stem: string) {
  if (!stem || stem.startsWith("-") || stem === "HEAD")
    throw Error("Invalid branch");
  await git(path, "check-ref-format", "refs/heads/" + stem);
  const names = new Set(
    (
      await git(
        path,
        "for-each-ref",
        "--format=%(refname:strip=2)",
        "refs/heads",
      )
    ).split("\n"),
  );
  let name = stem;
  for (let n = 2; names.has(name); n++) name = stem + "-" + n;
  return name;
}
type WorktreeSource = Extract<
  PluginHookRequests["workspace.create.before"]["source"],
  { kind: "worktree" }
>;
async function checkoutRef(path: string, ref: string) {
  if (!ref.trim() || ref.startsWith("-")) throw Error("Invalid checkout ref");
  const local = ref.replace(/^refs\/heads\//, "");
  let branch = local;
  let remote: string | undefined;
  if (
    ref.startsWith("refs/remotes/") ||
    !(await hasRef(path, "refs/heads/" + local))
  ) {
    const full = ref.startsWith("refs/remotes/") ? ref : "refs/remotes/" + ref;
    remote = (await hasRef(path, full)) ? full : "refs/remotes/origin/" + ref;
    if (!(await hasRef(path, remote))) throw Error("Unknown branch " + ref);
    branch = remote.split("/").slice(3).join("/");
  }
  if (branch.startsWith("-") || branch === "HEAD")
    throw Error("Invalid branch");
  await git(path, "check-ref-format", "refs/heads/" + branch);
  const busy = (await worktrees(path)).find(
    (t) => t.branch === branch && relative(t.path, path) !== "",
  );
  if (busy) throw Error("Branch already in " + busy.path);
  if (await hasRef(path, "refs/heads/" + branch)) {
    await git(path, "checkout", "--no-overwrite-ignore", branch, "--");
    return { branch, created: false };
  }
  await git(
    path,
    "checkout",
    "--no-overwrite-ignore",
    "--track",
    "-b",
    branch,
    remote!,
  );
  return { branch, created: true };
}
export interface CheckoutOutcome {
  autoBranch: boolean;
  created?: string;
  start?: string;
}
export async function checkoutPool<T>(
  pool: { id: string; path: string; name: string },
  source: WorktreeSource,
  idle: string,
  subdir: string,
  finish: (
    directory: string,
    branch: string,
    base: string,
    outcome: CheckoutOutcome,
  ) => T,
) {
  const { path } = pool;
  let created: string | undefined;
  let start: string | undefined;
  let autoBranch = false;
  try {
    let base = idle,
      branch: string;
    if (source.action === "checkout") {
      const result = await checkoutRef(path, source.refName ?? "");
      branch = result.branch;
      if (result.created) created = branch;
    } else {
      base = source.refName ?? source.baseBranch ?? idle;
      start = await commit(path, base);
      if (base === "HEAD") base = start;
      const explicit = source.branchName ?? source.worktreeSlug;
      autoBranch = !explicit;
      const stamp = new Date()
        .toISOString()
        .slice(5, 16)
        .replace(/[-:]/g, "")
        .replace("T", "-");
      branch = await uniqueBranch(
        path,
        explicit ?? "wt/" + slug(pool.name, pool.id) + "-" + stamp,
      );
      await git(
        path,
        "checkout",
        "--no-overwrite-ignore",
        "--no-track",
        "-b",
        branch,
        start,
      );
      created = branch;
    }
    if (created && !start) start = await commit(path, "HEAD");
    const directory = resolve(path, subdir);
    if (
      !inside(path, directory) ||
      !inside(path, await realpath(directory)) ||
      !(await stat(directory)).isDirectory()
    )
      throw Error("Invalid project subdirectory");
    return await finish(directory, branch, base, {
      autoBranch,
      created,
      start,
    });
  } catch (e) {
    await rollbackCheckout(path, idle, created, start);
    throw e;
  }
}
export async function releaseDirty(
  path: string,
  base: string,
  discard: boolean,
) {
  await commit(path, base);
  if (discard) {
    await git(path, "reset", "--hard", "HEAD");
    try {
      await git(path, "clean", "-fd");
    } catch (error) {
      // Unremovable empty directories (e.g. root-owned temp dirs) do not make
      // the worktree dirty; rethrow only if tracked/untracked files remain.
      if (await git(path, "status", "--porcelain=v1", "-unormal")) throw error;
    }
  } else {
    const state = await inspectPoolGitState(path, base);
    if (!state.branch && state.unmergedCount) {
      const stem =
        "backup/worktree-pool-" +
        slug(basename(path), "pool") +
        "-" +
        (await git(path, "rev-parse", "--short", "HEAD"));
      await git(path, "branch", await uniqueBranch(path, stem), "HEAD");
    }
    if (state.dirtyFileCount)
      await git(path, "stash", "push", "-u", "-m", "Worktree Pool");
  }
  if (await git(path, "status", "--porcelain=v1", "-unormal"))
    throw Error("Unresolved changes remain");
  await detach(path, base);
}
async function exclude(root: string) {
  const common = await git(
    root,
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  );
  const file = join(common, "info/exclude");
  await mkdir(dirname(file), { recursive: true });
  if ((await realpath(dirname(file))) !== dirname(file))
    throw Error("Unsafe exclude directory");
  if (
    (
      await lstat(file).catch((e) => {
        if (!absent(e)) throw e;
      })
    )?.isSymbolicLink()
  )
    throw Error("Unsafe exclude path");
  const current = await readFile(file, "utf8").catch((e) => {
    if (absent(e)) return "";
    throw e;
  });
  if (!current.split(/\r?\n/).includes("/.worktrees/"))
    await appendFile(file, "\n/.worktrees/\n");
}
export async function addPools(
  config: ProjectPoolConfig,
  items: { name: string; path?: string; notes?: string }[],
  save: () => Promise<ProjectPoolConfig>,
) {
  const root = config.repoRoot;
  const parent = join(root, ".worktrees");
  const trees = await worktrees(root);
  const added: string[] = [];
  try {
    for (const item of items) {
      const id = "pool_" + randomBytes(4).toString("hex");
      const requested = item.path ?? join(parent, slug(item.name, id));
      if (!isAbsolute(requested)) throw Error("Absolute path required");
      let path = resolve(requested);
      if (
        managedPath(path) ||
        inside(join(root, ".git"), path) ||
        relative(path, parent) === ""
      )
        throw Error("Reserved worktree path");
      const present = await exists(path);
      if (present) path = await realpath(path);
      else {
        let ancestor = dirname(path);
        while (!(await exists(ancestor))) ancestor = dirname(ancestor);
        if ((await realpath(ancestor)) !== ancestor)
          throw Error("Unsafe worktree parent");
      }
      if (
        config.pools.some((p) => inside(p.path, path) || inside(path, p.path))
      )
        throw Error("Overlapping pool paths");
      if (present) {
        if (
          !trees.some((t) => relative(t.path, path) === "") ||
          !(await validLinked(root, path))
        )
          throw Error("Not an unmanaged linked worktree");
      } else {
        if (inside(parent, path)) await exclude(root);
        await git(
          root,
          "worktree",
          "add",
          "--detach",
          path,
          await commit(root, await requiredBase(config)),
        );
        added.push(path);
      }
      config.pools.push({
        id,
        name: item.name,
        path,
        notes: item.notes ?? "",
        createdAt: new Date().toISOString(),
      });
    }
    return await save();
  } catch (e) {
    for (const path of added.reverse())
      await git(root, "worktree", "remove", path).catch(() => {});
    throw e;
  }
}
