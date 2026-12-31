import type { Stats } from "node:fs";
import { lstat, readFile, readdir, rm } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { git, inside } from "./git-ops";
import { absent } from "./registry-store";
import { ensureNotBuilding } from "./builds";
import { diskUsage } from "./observability";
import { LANGUAGE_PRESETS, type CacheRule } from "../shared/languages";
import { defaultLanguages, type GlobalSettings } from "../shared/settings";

type Languages = GlobalSettings["cleanLanguages"];
type Cache = { path: string; rule: CacheRule };
type Activity = { mtimeMs: number; fileAtimeMs: number };

const rules = new Map(
  LANGUAGE_PRESETS.flatMap((p) =>
    p.caches.map((rule) => [rule.matchDir, { language: p.id, rule }] as const),
  ),
);
const maxDepth = Math.max(
  ...Array.from(rules.values(), (r) => r.rule.maxDepth),
);
const protectedNames = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "pyvenv.cfg",
]);
function skipEntry(name: string) {
  const lower = name.toLowerCase();
  return (
    protectedNames.has(lower) ||
    lower === ".gitignore" ||
    lower === "cachedir.tag"
  );
}
const incrementalHashRe = /^(.*)-([0-9a-zA-Z]{8,16})$/;
const cargoHashFileRe = /^(.*)-([0-9a-f]{16})(\..+)?$/;
const cargoHashDirRe = /^(.*)-([0-9a-f]{16})$/;
const finalizedSessionRe = /^s-[0-9a-z]+-[0-9a-z]+-[0-9a-z]+$/;
const CARGO_INCREMENTAL_KEEP = 2;
const CARGO_DEBUG_HASH_CAP = 8;
const CARGO_RELEASE_HASH_CAP = 4;

async function info(path: string) {
  try {
    return await lstat(path);
  } catch (e) {
    if (!absent(e)) throw e;
  }
}
async function directory(root: string, path: string) {
  if (!inside(root, path) || !(await info(root))?.isDirectory()) return false;
  let current = root;
  for (const part of relative(root, path).split(sep)) {
    current = join(current, part);
    if (!(await info(current))?.isDirectory()) return false;
  }
  return true;
}
async function ignored(root: string, path: string) {
  const rel = relative(root, path).split(sep).join("/");
  try {
    await git(root, "check-ignore", "-q", "--", rel + "/__paseo_cache_probe__");
  } catch (e) {
    if ((e as { code: number }).code === 1) return false;
    throw e;
  }
  // A forced, tracked file can still live underneath an ignored parent.
  return !(await git(root, "--literal-pathspecs", "ls-files", "-z", "--", rel));
}
async function cargo(path: string) {
  if ((await info(join(path, "..", "Cargo.toml")))?.isFile()) return true;
  const tag = join(path, "CACHEDIR.TAG");
  const file = await info(tag);
  return (
    file?.isFile() &&
    file.size < 65536 &&
    (await readFile(tag, "utf8")).startsWith(
      "Signature: 8a477f597d28d172789f06886806bc55",
    )
  );
}
export async function discover(
  root: string,
  enabled: Languages = defaultLanguages,
) {
  const caches: Cache[] = [];
  if (
    !Object.values(enabled).some(Boolean) ||
    !(await info(root))?.isDirectory() ||
    (await info(join(root, "pyvenv.cfg")))
  )
    return caches;
  async function visit(parent: string, depth: number) {
    for (const entry of await readdir(parent, { withFileTypes: true })) {
      if (!entry.isDirectory() || protectedNames.has(entry.name.toLowerCase()))
        continue;
      const match = rules.get(entry.name);
      if (
        match
          ? !enabled[match.language] || depth > match.rule.maxDepth
          : depth >= maxDepth
      )
        continue;
      const path = join(parent, entry.name);
      if (!(await directory(root, path)) || (await boundary(path))) continue;
      if (!match) {
        await visit(path, depth + 1);
        continue;
      }
      const { rule } = match;
      if (rule.requireCargoSignature && !(await cargo(path))) continue;
      const cache = rule.subPath ? join(path, rule.subPath) : path;
      if (
        rule.subPath &&
        (!(await directory(root, cache)) || (await boundary(cache)))
      )
        continue;
      if (await ignored(root, cache)) caches.push({ path: cache, rule });
    }
  }
  await visit(root, 1);
  return caches;
}
async function boundary(path: string) {
  return (
    (await info(join(path, ".git"))) || (await info(join(path, "pyvenv.cfg")))
  );
}

async function cargoProfiles(root: string, targetDir: string) {
  const found: { name: string; path: string }[] = [];
  if (!(await directory(root, targetDir)) || (await boundary(targetDir)))
    return found;
  for (const entry of await readdir(targetDir, { withFileTypes: true })) {
    if (
      !entry.isDirectory() ||
      protectedNames.has(entry.name.toLowerCase()) ||
      entry.name === "tmp"
    )
      continue;
    const profilePath = join(targetDir, entry.name);
    if (!(await directory(root, profilePath)) || (await boundary(profilePath)))
      continue;
    if (entry.name === "debug" || entry.name === "release") {
      found.push({ name: entry.name, path: profilePath });
      continue;
    }
    const hasFingerprint = (
      await info(join(profilePath, ".fingerprint"))
    )?.isDirectory();
    if (!hasFingerprint) continue;
    const hasArtifacts =
      (await info(join(profilePath, "deps")))?.isDirectory() ||
      (await info(join(profilePath, "incremental")))?.isDirectory();
    if (hasArtifacts) found.push({ name: entry.name, path: profilePath });
  }
  return found;
}

async function cleanablePaths(root: string, cache: Cache) {
  if (cache.rule.strategy !== "cargo_target") return [cache.path];
  const paths: string[] = [];
  const tmp = join(cache.path, "tmp");
  if ((await directory(root, tmp)) && !(await boundary(tmp))) paths.push(tmp);
  for (const profile of await cargoProfiles(root, cache.path)) {
    for (const sub of ["incremental", "deps", "build", "examples"]) {
      const subPath = join(profile.path, sub);
      if ((await directory(root, subPath)) && !(await boundary(subPath)))
        paths.push(subPath);
    }
  }
  return paths;
}

export async function eligibleCacheBytes(
  root: string,
  enabled: Languages = defaultLanguages,
  stopAt?: number,
): Promise<number | null> {
  const caches = await discover(root, enabled);
  if (!caches.length) return null;
  let bytes = 0;
  let hasTarget = false;
  for (const cache of caches) {
    const targets = await cleanablePaths(root, cache);
    for (const target of targets) {
      const size = await diskUsage(target);
      if (size === null) return null;
      hasTarget = true;
      bytes += size;
      if (stopAt !== undefined && bytes >= stopAt) return bytes;
    }
  }
  if (!hasTarget) {
    // Discovered an empty eligible cache directory; only threshold 0 qualifies.
    return stopAt === 0 ? 0 : null;
  }
  return bytes;
}

export async function meetsThreshold(
  root: string,
  threshold: number,
  enabled: Languages = defaultLanguages,
) {
  const bytes = await eligibleCacheBytes(root, enabled, threshold);
  return bytes !== null && bytes >= threshold;
}

function isAtimePolluted(items: readonly Activity[]) {
  if (items.length < 20) return false;
  const atimes = items
    .map((item) => item.fileAtimeMs)
    .filter((ts) => ts > 0)
    .sort((a, b) => a - b);
  if (atimes.length < 20) return false;
  const p10 = atimes[Math.floor(atimes.length * 0.1)];
  const p90 = atimes[Math.floor(atimes.length * 0.9)];
  const mtimes = items
    .map((item) => item.mtimeMs)
    .filter((ts) => ts > 0)
    .sort((a, b) => a - b);
  const mSpan = mtimes.length ? mtimes[mtimes.length - 1] - mtimes[0] : 0;
  return p90 - p10 < 15 * 60_000 && mSpan > 60 * 60_000;
}

function lastUsedMs(activity: Activity, polluted: boolean) {
  if (polluted || activity.fileAtimeMs <= 0) return activity.mtimeMs;
  return Math.max(activity.mtimeMs, activity.fileAtimeMs);
}

async function subtreeActivity(
  path: string,
  stat: Stats,
): Promise<Activity | null> {
  let mtimeMs = stat.mtimeMs;
  let fileAtimeMs = stat.isFile() ? stat.atimeMs : 0;
  if (!stat.isDirectory()) return { mtimeMs, fileAtimeMs };
  const entries = await readdir(path, { withFileTypes: true });
  if (entries.some((e) => protectedNames.has(e.name.toLowerCase())))
    return null;
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const child = join(path, entry.name);
    const item = await info(child);
    if (!item) return null;
    if (item.isSymbolicLink()) continue;
    const sub = await subtreeActivity(child, item);
    if (!sub) return null;
    if (sub.mtimeMs > mtimeMs) mtimeMs = sub.mtimeMs;
    if (sub.fileAtimeMs > fileAtimeMs) fileAtimeMs = sub.fileAtimeMs;
  }
  return { mtimeMs, fileAtimeMs };
}

// A protected subtree also vetoes removal of its containing unit, even on a full clean.
async function hasFreshDescendant(
  path: string,
  stat: Stats,
  cutoff: number,
): Promise<boolean> {
  if (stat.mtimeMs >= cutoff) return true;
  if (!stat.isDirectory()) return false;
  const entries = await readdir(path, { withFileTypes: true });
  if (entries.some((e) => protectedNames.has(e.name.toLowerCase())))
    return true;
  for (const entry of entries) {
    if (entry.isSymbolicLink() || (cutoff === Infinity && entry.isFile()))
      continue;
    const child = join(path, entry.name);
    const item = await info(child);
    if (
      !item ||
      (!item.isSymbolicLink() &&
        (await hasFreshDescendant(child, item, cutoff)))
    )
      return true;
  }
  return false;
}

export async function cleanArtifacts(
  root: string,
  scope: "stale_only" | "all_caches",
  days: number,
  guard: () => Promise<void> = async () => {},
  enabled: Languages = defaultLanguages,
) {
  const caches = await discover(root, enabled);
  if (caches.length) await ensureNotBuilding(root);
  // 进程查询可能耗时数秒，删除前再核对工作树是否已被借用。
  await guard();
  const all = scope === "all_caches";
  const cutoff = all ? Infinity : Date.now() - days * 86400000;

  async function removeUnit(
    path: string,
    directoriesOnly = false,
    unitCutoff = cutoff,
  ) {
    const item = await info(path);
    if (
      !item ||
      item.isSymbolicLink() ||
      (directoriesOnly && !item.isDirectory()) ||
      (await hasFreshDescendant(path, item, unitCutoff))
    )
      return;
    if (!(await directory(root, dirname(path))))
      throw Error("Cache path changed");
    await rm(path, { recursive: true, force: true });
  }
  async function entries(
    dir: string,
    groups: readonly string[] = [],
    directoriesOnly = false,
  ) {
    if (!(await directory(root, dir)) || (await boundary(dir))) return;
    for (const name of await readdir(dir)) {
      if (skipEntry(name)) continue;
      const child = join(dir, name);
      if (!all && groups.includes(name)) await entries(child);
      else await removeUnit(child, directoriesOnly);
    }
  }

  async function pruneIncrementalSessions(crateDir: string) {
    if (!(await directory(root, crateDir)) || (await boundary(crateDir)))
      return;
    const sessions: { name: string; path: string; mtimeMs: number }[] = [];
    for (const entry of await readdir(crateDir, { withFileTypes: true })) {
      if (
        !entry.isDirectory() ||
        protectedNames.has(entry.name.toLowerCase()) ||
        entry.name.endsWith("-working") ||
        !finalizedSessionRe.test(entry.name)
      )
        continue;
      const sessionPath = join(crateDir, entry.name);
      const item = await info(sessionPath);
      if (!item?.isDirectory()) continue;
      if (
        !(await info(join(sessionPath, "dep-graph.bin")))?.isFile() ||
        !(await info(join(sessionPath, "query-cache.bin")))?.isFile()
      )
        continue;
      const activity = await subtreeActivity(sessionPath, item);
      if (!activity) continue;
      sessions.push({
        name: entry.name,
        path: sessionPath,
        mtimeMs: activity.mtimeMs,
      });
    }
    if (sessions.length < 2) return;
    sessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of sessions.slice(1)) {
      await removeUnit(stale.path, true, Infinity);
      const parts = stale.name.split("-");
      if (parts.length >= 3) {
        const lockPath = join(crateDir, parts.slice(0, 3).join("-") + ".lock");
        if ((await info(lockPath))?.isFile())
          await removeUnit(lockPath, false, Infinity);
      }
    }
  }

  async function cleanCargoIncremental(incDir: string) {
    if (all) {
      await entries(incDir);
      return;
    }
    if (!(await directory(root, incDir)) || (await boundary(incDir))) return;
    const hashed: {
      prefix: string;
      path: string;
      activity: Activity;
    }[] = [];
    for (const name of await readdir(incDir)) {
      if (skipEntry(name)) continue;
      const child = join(incDir, name);
      const item = await info(child);
      if (!item?.isDirectory()) continue;
      const match = incrementalHashRe.exec(name);
      if (!match) {
        await removeUnit(child, true);
        continue;
      }
      const activity = await subtreeActivity(child, item);
      if (!activity) continue;
      hashed.push({ prefix: match[1], path: child, activity });
    }
    const polluted = isAtimePolluted(hashed.map((h) => h.activity));
    const byCrate = new Map<string, typeof hashed>();
    for (const item of hashed) {
      const list = byCrate.get(item.prefix);
      if (list) list.push(item);
      else byCrate.set(item.prefix, [item]);
    }
    for (const group of byCrate.values()) {
      group.sort(
        (a, b) =>
          lastUsedMs(b.activity, polluted) - lastUsedMs(a.activity, polluted) ||
          b.activity.mtimeMs - a.activity.mtimeMs,
      );
      for (let i = 0; i < group.length; i++) {
        const entry = group[i];
        const used = lastUsedMs(entry.activity, polluted);
        if (i < CARGO_INCREMENTAL_KEEP && used >= cutoff) {
          await pruneIncrementalSessions(entry.path);
        } else {
          await removeUnit(entry.path, true, Infinity);
        }
      }
    }
  }

  async function cleanCargoDeps(depsDir: string, isDebug: boolean) {
    if (all) {
      await entries(depsDir);
      return;
    }
    if (!(await directory(root, depsDir)) || (await boundary(depsDir))) return;
    type DepFile = {
      stem: string;
      hash: string;
      ext: string;
      path: string;
      activity: Activity;
      nlink: number;
    };
    const parsed: DepFile[] = [];
    for (const name of await readdir(depsDir)) {
      if (skipEntry(name)) continue;
      const child = join(depsDir, name);
      const item = await info(child);
      if (!item?.isFile()) continue;
      const match = cargoHashFileRe.exec(name);
      if (!match) continue;
      parsed.push({
        stem: match[1],
        hash: match[2],
        ext: match[3] ?? "",
        path: child,
        activity: { mtimeMs: item.mtimeMs, fileAtimeMs: item.atimeMs },
        nlink: item.nlink,
      });
    }
    if (!parsed.length) return;
    const polluted = isAtimePolluted(parsed.map((f) => f.activity));
    const keptHashes = new Set<string>();
    const deletedHashes = new Set<string>();
    const unlinkedBins = new Map<string, DepFile[]>();
    const libUnits = new Map<
      string,
      Map<string, { hash: string; files: DepFile[]; activity: Activity }>
    >();
    const depInfos: DepFile[] = [];

    for (const file of parsed) {
      const binary = file.ext === "" || file.ext === ".exe";
      if (binary && file.nlink > 1) {
        keptHashes.add(file.hash);
      } else if (binary) {
        const list = unlinkedBins.get(file.stem);
        if (list) list.push(file);
        else unlinkedBins.set(file.stem, [file]);
      } else if (file.ext === ".d") {
        depInfos.push(file);
      } else {
        let byHash = libUnits.get(file.stem);
        if (!byHash) {
          byHash = new Map();
          libUnits.set(file.stem, byHash);
        }
        const unit = byHash.get(file.hash);
        if (unit) {
          unit.files.push(file);
          if (file.activity.mtimeMs > unit.activity.mtimeMs)
            unit.activity.mtimeMs = file.activity.mtimeMs;
          if (file.activity.fileAtimeMs > unit.activity.fileAtimeMs)
            unit.activity.fileAtimeMs = file.activity.fileAtimeMs;
        } else {
          byHash.set(file.hash, {
            hash: file.hash,
            files: [file],
            activity: { ...file.activity },
          });
        }
      }
    }

    for (const group of unlinkedBins.values()) {
      group.sort(
        (a, b) =>
          lastUsedMs(b.activity, polluted) - lastUsedMs(a.activity, polluted) ||
          b.activity.mtimeMs - a.activity.mtimeMs,
      );
      for (let i = 0; i < group.length; i++) {
        const file = group[i];
        if (i === 0 && lastUsedMs(file.activity, polluted) >= cutoff) {
          keptHashes.add(file.hash);
        } else {
          await removeUnit(file.path, false, Infinity);
          deletedHashes.add(file.hash);
        }
      }
    }

    const maxKeep = isDebug ? CARGO_DEBUG_HASH_CAP : CARGO_RELEASE_HASH_CAP;
    for (const byHash of libUnits.values()) {
      const units = Array.from(byHash.values()).sort(
        (a, b) =>
          lastUsedMs(b.activity, polluted) - lastUsedMs(a.activity, polluted) ||
          b.activity.mtimeMs - a.activity.mtimeMs,
      );
      for (let i = 0; i < units.length; i++) {
        const unit = units[i];
        const used = lastUsedMs(unit.activity, polluted);
        if (i === 0 || (i < maxKeep && used >= cutoff)) {
          keptHashes.add(unit.hash);
        } else {
          for (const file of unit.files)
            await removeUnit(file.path, false, Infinity);
          deletedHashes.add(unit.hash);
        }
      }
    }

    for (const file of depInfos) {
      if (deletedHashes.has(file.hash) && !keptHashes.has(file.hash))
        await removeUnit(file.path, false, Infinity);
    }
  }

  async function cleanCargoBuild(buildDir: string, isDebug: boolean) {
    if (all) {
      await entries(buildDir);
      return;
    }
    if (!(await directory(root, buildDir)) || (await boundary(buildDir)))
      return;
    const hashed: { key: string; path: string; activity: Activity }[] = [];
    for (const name of await readdir(buildDir)) {
      if (skipEntry(name)) continue;
      const child = join(buildDir, name);
      const item = await info(child);
      if (!item?.isDirectory()) continue;
      const match = cargoHashDirRe.exec(name);
      if (!match) continue;
      const activity = await subtreeActivity(child, item);
      if (!activity) continue;
      const isOut =
        (await info(join(child, "out")))?.isDirectory() ||
        (await info(join(child, "output")))?.isFile() ||
        (await info(join(child, "invoked.timestamp")))?.isFile();
      hashed.push({
        key: match[1] + "\0" + (isOut ? "out" : "bin"),
        path: child,
        activity,
      });
    }
    if (!hashed.length) return;
    const polluted = isAtimePolluted(hashed.map((h) => h.activity));
    const groups = new Map<string, typeof hashed>();
    for (const item of hashed) {
      const list = groups.get(item.key);
      if (list) list.push(item);
      else groups.set(item.key, [item]);
    }
    const maxKeep = isDebug ? CARGO_DEBUG_HASH_CAP : CARGO_RELEASE_HASH_CAP;
    for (const group of groups.values()) {
      group.sort(
        (a, b) =>
          lastUsedMs(b.activity, polluted) - lastUsedMs(a.activity, polluted) ||
          b.activity.mtimeMs - a.activity.mtimeMs,
      );
      for (let i = 1; i < group.length; i++) {
        const entry = group[i];
        if (i < maxKeep && lastUsedMs(entry.activity, polluted) >= cutoff)
          continue;
        await removeUnit(entry.path, true, Infinity);
      }
    }
  }

  async function cleanCargoExamples(exDir: string) {
    if (all) {
      await entries(exDir);
      return;
    }
    if (!(await directory(root, exDir)) || (await boundary(exDir))) return;
    const parsed: { key: string; path: string; activity: Activity }[] = [];
    for (const name of await readdir(exDir)) {
      if (skipEntry(name)) continue;
      const child = join(exDir, name);
      const item = await info(child);
      if (!item?.isFile() || item.nlink > 1) continue;
      const match = cargoHashFileRe.exec(name);
      if (!match) continue;
      parsed.push({
        key: match[1] + "\0" + (match[3] ?? ""),
        path: child,
        activity: { mtimeMs: item.mtimeMs, fileAtimeMs: item.atimeMs },
      });
    }
    if (!parsed.length) return;
    const polluted = isAtimePolluted(parsed.map((f) => f.activity));
    const groups = new Map<string, typeof parsed>();
    for (const item of parsed) {
      const list = groups.get(item.key);
      if (list) list.push(item);
      else groups.set(item.key, [item]);
    }
    for (const group of groups.values()) {
      group.sort(
        (a, b) =>
          lastUsedMs(b.activity, polluted) - lastUsedMs(a.activity, polluted) ||
          b.activity.mtimeMs - a.activity.mtimeMs,
      );
      for (let i = 0; i < group.length; i++) {
        const file = group[i];
        if (i === 0 && lastUsedMs(file.activity, polluted) >= cutoff) continue;
        await removeUnit(file.path, false, Infinity);
      }
    }
  }

  for (const { path, rule } of caches) {
    if (
      !(await directory(root, path)) ||
      (await boundary(path)) ||
      !(await ignored(root, path))
    )
      continue;
    // A probe can be ignored while a negated pattern still exposes real files.
    if (
      await git(
        root,
        "--literal-pathspecs",
        "status",
        "--porcelain=v1",
        "-unormal",
        "--",
        relative(root, path),
      )
    )
      continue;
    switch (rule.strategy) {
      case "atomic":
        await removeUnit(path);
        break;
      case "entries":
        await entries(path, rule.atomicSubdirs);
        break;
      case "cargo_target":
        await entries(join(path, "tmp"));
        for (const profile of await cargoProfiles(root, path)) {
          const isDebug = profile.name === "debug";
          await cleanCargoIncremental(join(profile.path, "incremental"));
          await cleanCargoDeps(join(profile.path, "deps"), isDebug);
          await cleanCargoBuild(join(profile.path, "build"), isDebug);
          await cleanCargoExamples(join(profile.path, "examples"));
        }
    }
  }
}
