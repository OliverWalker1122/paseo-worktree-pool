import test from "node:test";
import assert from "node:assert/strict";
import { link, mkdir, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fixture } from "./support";
import { git, exists } from "../server/git-ops";
import {
  cleanArtifacts,
  discover,
  eligibleCacheBytes,
  meetsThreshold,
} from "../server/artifact-cleaner";
import { linuxProcesses, matchBuilds } from "../server/builds";
import { cleanBuildCache } from "../shared/contracts";

async function builds(paths: string[], proc: string) {
  return matchBuilds(paths, await linuxProcesses(proc)).found;
}

test("nested cargo and Next caches, age, threshold, profiles and explicit full clean", async (t) => {
  const { pool, key, rpc, before } = await fixture(t);
  const root = join(pool.path, "a/b");
  const paths = [
    "target/debug/incremental/old",
    "target/release/incremental/old",
    "target/tmp/old",
    ".next/cache/old",
    "target/debug/deps/old",
    "target/release/build/old",
    "target/debug/incremental/new",
  ].map((p) => join(root, p));
  for (const path of paths) {
    await mkdir(path, { recursive: true });
    if (path.endsWith("old")) await utimes(path, 1, 1);
  }
  await writeFile(join(root, "Cargo.toml"), "");
  assert.equal((await discover(pool.path)).length, 2);
  assert.equal(await meetsThreshold(pool.path, 1024 ** 3), false);
  assert.ok(await exists(paths[0]));
  await rpc(cleanBuildCache, { ...key, scope: "stale_only" });
  assert.deepEqual(await Promise.all(paths.map(exists)), [
    false,
    false,
    false,
    false,
    true,
    true,
    true,
  ]);
  await rpc(cleanBuildCache, { ...key, scope: "all_caches" });
  assert.ok(!(await Promise.all(paths.map(exists))).some(Boolean));
  await git(pool.path, "add", "a/b/Cargo.toml");
  await git(pool.path, "commit", "-m", "cargo");
  await git(pool.path, "update-ref", "refs/heads/main", "HEAD");
  await before();
  await assert.rejects(
    rpc(cleanBuildCache, { ...key, scope: "all_caches" }),
    /leased/,
  );
});
test("ignore check, tracked descendants, Cargo signature, symlink and depth guards", async (t) => {
  const { pool, tmp } = await fixture(t);
  for (const prefix of [
    "node_modules",
    "a/b/c/d",
    "ok",
    "tracked",
    "invalid",
    "unsafe",
  ]) {
    const target = join(pool.path, prefix, "target");
    await mkdir(join(target, "tmp"), { recursive: true });
    await writeFile(
      join(target, "CACHEDIR.TAG"),
      prefix === "invalid"
        ? "fake"
        : "Signature: 8a477f597d28d172789f06886806bc55",
    );
  }
  await git(pool.path, "add", "-f", "tracked/target/CACHEDIR.TAG");
  await symlink(join(pool.path, "ok"), join(pool.path, "alias"), "junction");
  const outside = join(tmp, "outside");
  await mkdir(join(outside, "deps"), { recursive: true });
  await writeFile(join(outside, "deps/file"), "keep");
  await symlink(outside, join(pool.path, "unsafe/target/debug"), "junction");
  assert.deepEqual(
    (await discover(pool.path)).map((c) => c.path).sort(),
    ["ok", "unsafe"].map((p) => join(pool.path, p, "target")),
  );
  await cleanArtifacts(pool.path, "all_caches", 1);
  assert.ok(await exists(join(outside, "deps/file")));
  await writeFile(join(pool.path, ".gitignore"), "");
  assert.equal((await discover(pool.path)).length, 0);
});
test("proc checks comm before cwd or cmdline and rejects path prefix collisions", async (t) => {
  const { tmp, pool } = await fixture(t);
  const proc = join(tmp, "proc");
  for (const [i, comm] of ["node", "cargo", "rustc"].entries()) {
    const path = join(proc, String(i));
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "comm"), comm + "\n");
    await symlink(
      i ? pool.path + "2" : pool.path,
      join(path, "cwd"),
      "junction",
    );
    await writeFile(
      join(path, "cmdline"),
      i === 2 ? "rustc\0--out-dir=" + pool.path + "/target\0" : "",
    );
  }
  assert.equal((await builds([pool.path], proc)).get(pool.path), "rustc");
  await writeFile(join(proc, "2/comm"), "unrelated");
  assert.equal((await builds([pool.path], proc)).size, 0);
});

test("deletion guard sees a reservation acquired during discovery", async (t) => {
  const { core, pool, root, paseo } = await fixture(t);
  const path = join(pool.path, ".next/cache/old");
  await mkdir(path, { recursive: true });
  await utimes(path, 1, 1);
  await assert.rejects(
    cleanArtifacts(pool.path, "stale_only", 1, async () => {
      core.claims.acquire(pool.id);
      core.assertIdle(
        await core.one(paseo, await core.store.get(root), pool.id),
      );
    }),
    /leased/,
  );
  assert.ok(await exists(path));
});
test("disk measurements for a path share one in-flight operation", async (t) => {
  const { pool, core } = await fixture(t);
  const pending = core.disk.measure(pool.path);
  assert.equal(core.disk.measure(pool.path), pending);
  assert.equal(await pending, core.disk.get(pool.path));
});

test("wrappers only recognize the actual build script or module, including modern Linux Node names", async (t) => {
  const { tmp, pool } = await fixture(t);
  const proc = join(tmp, "proc"),
    pid = join(proc, "1");
  await mkdir(pid, { recursive: true });
  await symlink(pool.path, join(pid, "cwd"), "junction");
  for (const [comm, args, expected] of [
    ["node", "./node_modules/.bin/tsc", "tsc"],
    ["node-MainThread", "--require setup.js ./vite/bin/vite.js", "vite"],
    ["node", "--import=setup ./node_modules/.bin/next build", "next"],
    ["bun", "bin/turbo.cjs", "turbo"],
    ["turbo", "build", "turbo"],
    ["next-server (v1", "", "next"],
    ["python3", "-m pytest", "pytest"],
    ["python3.12", "-X dev -m mypy.main", "mypy"],
    ["python", "scripts/ruff.py", "ruff"],
    ["node", "server.js tsc", undefined],
    ["node-MainThread", "-e vite", undefined],
    ["python3", "app.py pytest", undefined],
    ["python3", "-c pytest", undefined],
    ["python3", "-m other pytest", undefined],
    ["unrelated", "tsc", undefined],
  ] as const) {
    await writeFile(join(pid, "comm"), comm + "\n");
    await writeFile(
      join(pid, "cmdline"),
      [comm, ...args.split(" ")].join("\0"),
    );
    assert.equal(
      (await builds([pool.path], proc)).get(pool.path),
      expected,
      comm + " " + args,
    );
  }
});

test("atomic units respect self-ignore, ordinary probe names, tracked files and negated files", async (t) => {
  const { pool } = await fixture(t);
  const root = pool.path;
  for (const [dir, pattern] of [
    [".pytest_cache", "*"],
    [".ruff_cache", "*\n!keep"],
    [".mypy_cache", "*"],
    [".vite", ".*"],
    [".parcel-cache", ".worktree*"],
  ]) {
    await mkdir(join(root, dir));
    await writeFile(join(root, dir, ".gitignore"), pattern + "\n");
    await writeFile(join(root, dir, "keep"), "data");
  }
  await git(root, "add", "-f", ".mypy_cache/keep");
  assert.deepEqual((await discover(root)).map((c) => c.rule.id).sort(), [
    "pytest",
    "ruff",
  ]);
  await cleanArtifacts(root, "all_caches", 1);
  assert.equal(await exists(join(root, ".pytest_cache")), false);
  for (const dir of [".ruff_cache", ".mypy_cache", ".vite", ".parcel-cache"])
    assert.ok(await exists(join(root, dir, "keep")));
});

test("deep mtimes protect atomic caches, Cargo units and webpack pack indexes, full clean preserves top-level markers", async (t) => {
  const { pool } = await fixture(t);
  const root = pool.path;
  await writeFile(
    join(root, ".gitignore"),
    "target/\n.next/\n.turbo/\n.vite/\n.parcel-cache/\n",
  );
  await writeFile(join(root, "Cargo.toml"), "");
  const units = [
    ".vite",
    ".next/cache/webpack/client-development",
    ".turbo/cache/bundle",
    "target/debug/incremental/crate",
  ];
  for (const unit of units) {
    const dir = join(root, unit);
    await mkdir(join(dir, "deep"), { recursive: true });
    await writeFile(join(dir, "deep/active"), "");
    for (const name of [
      ".gitignore",
      "CACHEDIR.TAG",
      "_metadata.json",
      "index.pack",
    ]) {
      await writeFile(join(dir, name), "");
      await utimes(join(dir, name), 1, 1);
    }
    await utimes(join(dir, "deep"), 1, 1);
    await utimes(dir, 1, 1);
  }
  for (const path of [
    ".parcel-cache",
    ".next/cache/webpack/server-production",
    ".turbo/cache/old",
  ]) {
    await mkdir(join(root, path), { recursive: true });
    await utimes(join(root, path), 1, 1);
  }
  const markers = [
    ".next/cache/.gitignore",
    ".turbo/cache/CACHEDIR.TAG",
    "target/debug/incremental/lock",
  ];
  for (const path of markers) {
    await writeFile(join(root, path), "");
    await utimes(join(root, path), 1, 1);
  }
  await cleanArtifacts(root, "stale_only", 1);
  for (const path of markers) assert.ok(await exists(join(root, path)));
  for (const unit of units) {
    for (const name of [
      ".gitignore",
      "CACHEDIR.TAG",
      "_metadata.json",
      "index.pack",
      "deep/active",
    ])
      assert.ok(await exists(join(root, unit, name)));
  }
  for (const path of [
    ".parcel-cache",
    ".next/cache/webpack/server-production",
    ".turbo/cache/old",
  ])
    assert.ok(!(await exists(join(root, path))));
  await cleanArtifacts(root, "all_caches", 1);
  for (const path of [...units, ".next/cache/webpack", markers[2]])
    assert.ok(!(await exists(join(root, path))));
  for (const path of markers.slice(0, 2))
    assert.ok(await exists(join(root, path)));
});

test("manual and threshold checks honor presets, depth four and traversal exclusions", async (t) => {
  const { pool, key, rpc, policy } = await fixture(t);
  const root = pool.path;
  await writeFile(join(root, ".gitignore"), ".vite/\n.mypy_cache/\n");
  const blocked = [
    "node_modules",
    ".venv",
    "venv",
    "virtual",
    "nested",
    "one/two/three/four",
    ".next",
    "target",
  ];
  for (const path of [...blocked, "one/two/three"])
    await mkdir(join(root, path, ".vite"), { recursive: true });
  await writeFile(join(root, "virtual/pyvenv.cfg"), "");
  await writeFile(join(root, "nested/.git"), "");
  await mkdir(join(root, ".mypy_cache"));
  assert.equal((await discover(root)).length, 2);
  policy.cleanLanguages = { node: false, rust: true, python: false };
  assert.equal(await meetsThreshold(root, 0, policy.cleanLanguages), false);
  await rpc(cleanBuildCache, { ...key, scope: "all_caches" });
  assert.equal((await discover(root)).length, 2);
  policy.cleanLanguages.node = true;
  assert.equal(await meetsThreshold(root, 0, policy.cleanLanguages), true);
  await rpc(cleanBuildCache, { ...key, scope: "all_caches" });
  assert.equal(await exists(join(root, "one/two/three/.vite")), false);
  assert.ok(await exists(join(root, ".mypy_cache")));
  for (const path of blocked)
    assert.ok(await exists(join(root, path, ".vite")));
});

test("even full cleanup leaves virtual environments within recognized caches intact", async (t) => {
  const { pool } = await fixture(t);
  const root = pool.path;
  await writeFile(join(root, "Cargo.toml"), "");
  for (const dir of ["target/debug", ".next/cache/item"]) {
    await mkdir(join(root, dir, "deps"), { recursive: true });
    await writeFile(join(root, dir, "pyvenv.cfg"), "");
    await writeFile(join(root, dir, "deps/file"), "");
  }
  await cleanArtifacts(root, "all_caches", 1);
  for (const dir of ["target/debug", ".next/cache/item"])
    assert.ok(await exists(join(root, dir, "deps/file")));
});

test("Cargo stale cleanup deduplicates incremental hashes and old finalized sessions while preserving working sessions", async (t) => {
  const { pool } = await fixture(t);
  const root = pool.path;
  await writeFile(join(root, "Cargo.toml"), "");
  const inc = join(root, "target/debug/incremental");
  const nowSec = Math.floor(Date.now() / 1000);
  const crates = [
    ["my_crate-aaaaaaaa1111", nowSec - 10],
    ["my_crate-bbbbbbbb2222", nowSec - 20],
    ["my_crate-cccccccc3333", nowSec - 30],
    ["my_crate-dddddddd4444", nowSec - 40],
  ] as const;
  for (const [dir, ts] of crates) {
    const p = join(inc, dir);
    await mkdir(p, { recursive: true });
    await writeFile(join(p, "marker"), "x");
    await utimes(join(p, "marker"), ts, ts);
    await utimes(p, ts, ts);
  }
  // Put two finalized sessions + one -working session in the newest crate hash.
  const newest = join(inc, crates[0][0]);
  const oldSess = join(newest, "s-hp0dh00xi8-05b4y1w-bhab82u2j7ywohroz7dh");
  const newSess = join(newest, "s-hp2agdogtf-1bj7bho-5xejv00kwczaf11852kd");
  const workingSess = join(newest, "s-hp2agdogtf-9999999-working");
  for (const [dir, ts] of [
    [oldSess, nowSec - 60],
    [newSess, nowSec - 5],
    [workingSess, nowSec - 120],
  ] as const) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "dep-graph.bin"), "g");
    await writeFile(join(dir, "query-cache.bin"), "q");
    await utimes(join(dir, "dep-graph.bin"), ts, ts);
    await utimes(join(dir, "query-cache.bin"), ts, ts);
    await utimes(dir, ts, ts);
  }
  await writeFile(join(newest, "s-hp0dh00xi8-05b4y1w.lock"), "");
  await writeFile(join(newest, "s-hp2agdogtf-1bj7bho.lock"), "");

  await cleanArtifacts(root, "stale_only", 7);

  // Top 2 hashes stay; surplus 3rd and 4th hashes are pruned even within 7 days.
  assert.ok(await exists(join(inc, crates[0][0])));
  assert.ok(await exists(join(inc, crates[1][0])));
  assert.equal(await exists(join(inc, crates[2][0])), false);
  assert.equal(await exists(join(inc, crates[3][0])), false);
  // Newer finalized session and working session stay; older finalized session + lock are pruned.
  assert.ok(await exists(newSess));
  assert.ok(await exists(join(newest, "s-hp2agdogtf-1bj7bho.lock")));
  assert.ok(await exists(workingSess));
  assert.equal(await exists(oldSess), false);
  assert.equal(await exists(join(newest, "s-hp0dh00xi8-05b4y1w.lock")), false);
});

test("Cargo stale cleanup preserves active atime-read deps, hardlinked binaries and build bin+out pairs while pruning dead hashes", async (t) => {
  const { pool } = await fixture(t);
  const root = pool.path;
  await writeFile(join(root, "Cargo.toml"), "");
  const debug = join(root, "target/debug");
  const deps = join(debug, "deps");
  const build = join(debug, "build");
  const examples = join(debug, "examples");
  await mkdir(deps, { recursive: true });
  await mkdir(build, { recursive: true });
  await mkdir(examples, { recursive: true });

  const nowSec = Math.floor(Date.now() / 1000);
  const tenDaysAgo = nowSec - 10 * 86400;
  const eightDaysAgo = nowSec - 8 * 86400;

  // 1. Single-copy ancient dependency must ALWAYS be preserved in stale_only.
  const solo = join(deps, "libsolo-1111111111111111.rlib");
  await writeFile(solo, "solo");
  await utimes(solo, tenDaysAgo, tenDaysAgo);

  // 2. Old mtime (10d) but fresh atime (now) must beat newer mtime (8d) with stale atime (8d).
  const activeLib = join(deps, "libtokio-aaaaaaaaaaaaaaaa.rlib");
  const activeMeta = join(deps, "libtokio-aaaaaaaaaaaaaaaa.rmeta");
  const activeDep = join(deps, "tokio-aaaaaaaaaaaaaaaa.d");
  const deadLib = join(deps, "libtokio-bbbbbbbbbbbbbbbb.rlib");
  const deadDep = join(deps, "tokio-bbbbbbbbbbbbbbbb.d");
  for (const f of [activeLib, activeMeta, activeDep, deadLib, deadDep])
    await writeFile(f, "x");
  await utimes(activeLib, nowSec, tenDaysAgo);
  await utimes(activeMeta, tenDaysAgo, tenDaysAgo);
  await utimes(activeDep, tenDaysAgo, tenDaysAgo);
  await utimes(deadLib, eightDaysAgo, eightDaysAgo);
  await utimes(deadDep, eightDaysAgo, eightDaysAgo);

  // 3. Hardlinked top-level binary stays; unlinked test binaries keep only newest fresh one.
  const suffix = process.platform === "win32" ? ".exe" : "";
  const topBin = join(debug, "my_app" + suffix);
  const linkedDepBin = join(deps, "my_app-2222222222222222" + suffix);
  await writeFile(linkedDepBin, "bin");
  await link(linkedDepBin, topBin);
  await utimes(linkedDepBin, tenDaysAgo, tenDaysAgo);
  const freshTestBin = join(deps, "my_test-3333333333333333" + suffix);
  const dupTestBin = join(deps, "my_test-4444444444444444" + suffix);
  const dupTestDep = join(deps, "my_test-4444444444444444.d");
  const oldTestBin = join(deps, "old_test-5555555555555555" + suffix);
  for (const f of [freshTestBin, dupTestBin, dupTestDep, oldTestBin])
    await writeFile(f, "test");
  await utimes(freshTestBin, nowSec - 10, nowSec - 10);
  await utimes(dupTestBin, nowSec - 60, nowSec - 60);
  await utimes(dupTestDep, nowSec - 60, nowSec - 60);
  await utimes(oldTestBin, tenDaysAgo, tenDaysAgo);

  // 4. Release churn cap (>4 copies within retention days trims surplus hashes).
  const relDeps = join(root, "target/release/deps");
  await mkdir(relDeps, { recursive: true });
  for (let i = 0; i < 6; i++) {
    const h = i.toString(16).padStart(16, "0");
    const f = join(relDeps, `libchurn-${h}.rlib`);
    await writeFile(f, "churn");
    const ts = nowSec - (6 - i) * 60;
    await utimes(f, ts, ts);
  }

  // 5. build/ keeps both bin and out roles independently while pruning stale duplicates.
  const bOutKeep = join(build, "jemalloc-aaaaaaaaaaaaaaaa");
  const bOutOld = join(build, "jemalloc-bbbbbbbbbbbbbbbb");
  const bBinKeep = join(build, "jemalloc-cccccccccccccccc");
  const bBinOld = join(build, "jemalloc-dddddddddddddddd");
  await mkdir(join(bOutKeep, "out"), { recursive: true });
  await mkdir(join(bOutOld, "out"), { recursive: true });
  await mkdir(bBinKeep, { recursive: true });
  await mkdir(bBinOld, { recursive: true });
  await writeFile(join(bOutKeep, "output"), "ok");
  await writeFile(join(bOutOld, "output"), "old");
  await writeFile(join(bBinKeep, "build-script-build"), "bin");
  await writeFile(join(bBinOld, "build-script-build"), "bin");
  await utimes(join(bOutKeep, "out"), tenDaysAgo, tenDaysAgo);
  await utimes(join(bOutKeep, "output"), nowSec, tenDaysAgo);
  await utimes(bOutKeep, tenDaysAgo, tenDaysAgo);
  await utimes(join(bOutOld, "out"), eightDaysAgo, eightDaysAgo);
  await utimes(join(bOutOld, "output"), eightDaysAgo, eightDaysAgo);
  await utimes(bOutOld, eightDaysAgo, eightDaysAgo);
  await utimes(join(bBinKeep, "build-script-build"), nowSec, tenDaysAgo);
  await utimes(bBinKeep, tenDaysAgo, tenDaysAgo);
  await utimes(join(bBinOld, "build-script-build"), eightDaysAgo, eightDaysAgo);
  await utimes(bBinOld, eightDaysAgo, eightDaysAgo);

  // 6. Unlinked stale examples binary is pruned.
  const staleEx = join(examples, "demo-6666666666666666");
  await writeFile(staleEx, "demo");
  await utimes(staleEx, tenDaysAgo, tenDaysAgo);

  await cleanArtifacts(root, "stale_only", 7);

  assert.ok(await exists(solo));
  assert.ok(await exists(activeLib));
  assert.ok(await exists(activeMeta));
  assert.ok(await exists(activeDep));
  assert.equal(await exists(deadLib), false);
  assert.equal(await exists(deadDep), false);
  assert.ok(await exists(topBin));
  assert.ok(await exists(linkedDepBin));
  assert.ok(await exists(freshTestBin));
  assert.equal(await exists(dupTestBin), false);
  assert.equal(await exists(dupTestDep), false);
  assert.equal(await exists(oldTestBin), false);
  // Release cap keeps newest 4 (indices 2..5) and removes 0..1.
  assert.equal(
    await exists(join(relDeps, "libchurn-0000000000000000.rlib")),
    false,
  );
  assert.equal(
    await exists(join(relDeps, "libchurn-0000000000000001.rlib")),
    false,
  );
  assert.ok(await exists(join(relDeps, "libchurn-0000000000000005.rlib")));
  assert.ok(await exists(bOutKeep));
  assert.ok(await exists(bBinKeep));
  assert.equal(await exists(bOutOld), false);
  assert.equal(await exists(bBinOld), false);
  assert.equal(await exists(staleEx), false);
});

test("Cargo cleans custom profiles with fingerprint+deps while ignoring non-profile subdirectories", async (t) => {
  const { pool } = await fixture(t);
  const root = pool.path;
  await writeFile(join(root, "Cargo.toml"), "");
  const customProfile = join(root, "target/custom-bench");
  const userReport = join(root, "target/perf-report");
  await mkdir(join(customProfile, ".fingerprint"), { recursive: true });
  await mkdir(join(customProfile, "deps"), { recursive: true });
  await mkdir(userReport, { recursive: true });
  const oldBin = join(customProfile, "deps/probe-1111111111111111");
  const keepReport = join(userReport, "summary.csv");
  await writeFile(oldBin, "x".repeat(4096));
  await writeFile(keepReport, "x".repeat(128 * 1024));
  await utimes(oldBin, 1, 1);

  // eligibleCacheBytes must ignore non-profile target/perf-report (~128 KiB).
  const bytes = await eligibleCacheBytes(root);
  assert.ok(bytes !== null && bytes < 64 * 1024);

  await cleanArtifacts(root, "stale_only", 7);
  assert.equal(await exists(oldBin), false);
  assert.ok(await exists(keepReport));

  // Even full cleanup must never touch non-profile custom directories inside target/.
  await writeFile(
    join(customProfile, "deps/liba-2222222222222222.rlib"),
    "lib",
  );
  await cleanArtifacts(root, "all_caches", 7);
  assert.equal(
    await exists(join(customProfile, "deps/liba-2222222222222222.rlib")),
    false,
  );
  assert.ok(await exists(keepReport));
});

test("automatic cleanup skips redundant sweeps via watermark until eligible cache grows again", async (t) => {
  const { pool, policy, handlers, paseo, before, after } = await fixture(t);
  const root = pool.path;
  await writeFile(join(root, "Cargo.toml"), "");
  await git(root, "add", "Cargo.toml");
  await git(root, "commit", "-m", "cargo");
  await git(root, "update-ref", "refs/heads/main", "HEAD");
  const deps = join(root, "target/debug/deps");
  await mkdir(deps, { recursive: true });
  const nowSec = Math.floor(Date.now() / 1000);
  const oldSec = nowSec - 10 * 86400;
  // Kept hot single-copy dependency (~32 KiB) stays above threshold (~1 KiB) after clean.
  const hot = join(deps, "libhot-1111111111111111.rlib");
  await writeFile(hot, "h".repeat(32 * 1024));
  const firstStale = join(deps, "old_one-2222222222222222");
  await writeFile(firstStale, "s".repeat(16 * 1024));
  await utimes(firstStale, oldSec, oldSec);

  policy.autoCleanBuildArtifacts = true;
  policy.autoCleanSizeThresholdGb = 1 / (1024 * 1024); // 1 KiB
  policy.autoCleanMaxAgeDays = 7;

  async function leaseAndArchive(id: string) {
    const req = await before();
    await after(req);
    await handlers.get("workspace.archive.after")!(
      {
        workspace: { id, cwd: req.source.path, metadata: req.metadata },
      },
      { paseo },
    );
  }
  async function waitUntil(cond: () => Promise<boolean>, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await cond()) return true;
      await new Promise((r) => setTimeout(r, 40));
    }
    return false;
  }

  // First return exceeds threshold -> cleans firstStale and records post-clean watermark.
  await leaseAndArchive("w1");
  assert.ok(await waitUntil(async () => !(await exists(firstStale))));
  assert.ok(await exists(hot));

  // Second return with zero extra disk blocks -> watermark suppresses redundant sweep.
  const tiny = join(deps, "tiny-3333333333333333");
  await writeFile(tiny, "");
  await utimes(tiny, oldSec, oldSec);
  await leaseAndArchive("w2");
  await new Promise((r) => setTimeout(r, 250));
  assert.ok(await exists(tiny));

  // Third return after cache grows past watermark margin -> sweep runs again and cleans both.
  const grown = join(deps, "grown-4444444444444444");
  await writeFile(grown, "g".repeat(64 * 1024));
  await utimes(grown, oldSec, oldSec);
  await leaseAndArchive("w3");
  assert.ok(
    await waitUntil(
      async () => !(await exists(grown)) && !(await exists(tiny)),
    ),
  );
  assert.ok(await exists(hot));
});
