import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  realpath,
  mkdtemp,
  writeFile,
  mkdir,
  rm,
  readFile,
  stat,
} from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import test from "node:test";

const rpcOnly = process.argv.includes("--rpc-only");
const plugin = "paseo-worktree-pool";
test(
  rpcOnly
    ? "Paseo 0.21.2 live pool RPCs only"
    : "Paseo 0.21.2 live background leases and cross-workspace delegation",
  async (t) => {
    const status = JSON.parse(
      execFileSync("paseo", ["daemon", "status", "--json"], {
        encoding: "utf8",
      }),
    );
    assert.equal(status.daemonVersion, "0.21.2");
    assert.match(status.listen, /^127\.0\.0\.1:\d+$/);
    // Use the installed 0.21.2 CLI's own authenticated local connector. Test only.
    const cli = await realpath(
      execFileSync("which", ["paseo"], { encoding: "utf8" }).trim(),
    );
    const { e: connectLocal } = await import(
      join(cli, "../../dist/chunks/chunk-DDOTM7N6.js")
    );
    const host = await connectLocal({
      target: { kind: "instance", home: status.home },
      preferLocalCredential: true,
    });
    const root = await mkdtemp("/tmp/worktree-pool-live-");
    const git = (path, ...args) =>
      execFileSync("git", ["-C", path, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    const rpc = (name, input) =>
      host.invokePluginRpc(plugin, "pool." + name, input);
    const state = () => rpc("get-project-state", { cwd: root });
    const active = new Set();
    const created = new Set();
    let projectId, pool;
    async function waitFor(check, description, timeout = 15000) {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        if (await check()) return;
        await delay(timeout > 30000 ? 500 : 150);
      }
      throw Error("Timed out waiting for " + description);
    }
    async function archive(id) {
      const result = await host.archiveWorkspace(id);
      assert.ok(!result.error && result.archivedAt, "workspace archive failed");
      active.delete(id);
      assert.notEqual(result.removedDirectory, true);
    }
    async function projectWorkspaces() {
      const result = await host.fetchWorkspaces({
        includeBackground: true,
        filter: { projectId, includeInternal: true },
      });
      return result.entries.filter(
        (w) =>
          w.projectId === projectId &&
          (w.workspaceDirectory === root ||
            w.workspaceDirectory.startsWith(root + "/")),
      );
    }
    const agents = new Set();
    async function listAgents(workspaceId) {
      const { entries, pageInfo } = await host.fetchAgents({
        includeBackground: true,
        filter: { workspaceId },
        page: { limit: 200 },
      });
      assert.ok(!pageInfo.hasMore, "unexpected number of test agents");
      return entries.map(({ agent }) => {
        assert.equal(agent.workspaceId, workspaceId);
        assert.ok(agent.cwd.startsWith(root + "/") || agent.cwd === root);
        agents.add(agent.id);
        return agent;
      });
    }
    async function timeline(id) {
      const page = await host.fetchAgentTimeline(id, {
        direction: "tail",
        wholeTurns: true,
        limit: 12,
      });
      return page.entries.map((e) => e.item);
    }
    function toolName(item) {
      return item.mcp?.tool ?? item.name.split("__").at(-1);
    }
    async function call(caller, tool, args) {
      await host.sendMessage(
        caller,
        [
          "Isolated plugin test. No commands, files, other tools or additional actions.",
          "Call " + tool + " exactly once with " + JSON.stringify(args) + ".",
          "Reply only with its JSON result, without Markdown.",
        ].join("\n"),
        { activeTurnBehavior: "queue" },
      );
      let turn = await host.waitForFinish(caller, 120000);
      if (turn.status === "permission") {
        const { agent } = await host.fetchAgent(caller);
        const [permission] = agent.pendingPermissions;
        assert.equal(agent.pendingPermissions.length, 1);
        assert.equal(permission.kind, "tool");
        assert.equal(permission.mcp?.server, "paseo");
        assert.equal(permission.mcp?.tool, tool);
        assert.equal(agent.cwd, join(root, "pkg"));
        await host.respondToPermissionAndWait(caller, permission.id, {
          behavior: "allow",
        });
        turn = await host.waitForFinish(caller, 120000);
      }
      assert.equal(turn.status, "idle");
      assert.ok(
        (await timeline(caller)).some(
          (i) =>
            i.type === "tool_call" &&
            toolName(i) === tool &&
            i.status === "completed",
        ),
        "missing completed " + tool,
      );
      const output = turn.lastMessage?.match(/\{[^{}]+\}/)?.[0];
      assert.ok(output, "expected JSON result");
      return JSON.parse(output);
    }
    async function crossWorkspace(caller, target) {
      // Discover the role dispatcher from the session. No plugin ID, private RPC or settings.
      for (const [role, task, marker] of [
        [
          "developer",
          "Write POOL_CHANGED and one newline to example in your current directory. Change no other files. No commits. Finish with DEV_OK.",
          "DEV_OK",
        ],
        [
          "code-reviewer",
          "Read only example and verify that it contains POOL_CHANGED plus one newline. On success reply APPROVE REVIEW_OK.",
          "REVIEW_OK",
        ],
      ]) {
        await host.sendMessage(
          caller,
          [
            "Integration test, explicitly approved. Use the attached role dispatch plugin tool ending in _dispatch exactly once.",
            "Pass exactly these arguments: " +
              JSON.stringify({
                role,
                workspaceId: target.workspaceId,
                prompt: task,
              }),
            "Never use native agent creation or any other tools. Do not run commands or access files yourself.",
            "End this turn after dispatch. When the result arrives acknowledge only. Do not release or dispatch anything else.",
          ].join("\n"),
          { activeTurnBehavior: "queue" },
        );
        let child;
        await waitFor(
          async () => {
            child = (await listAgents(target.workspaceId)).find((a) =>
              Object.entries(a.labels ?? {}).some(
                ([key, value]) => key.endsWith(".role") && value === role,
              ),
            );
            return !!child;
          },
          role + " dispatch",
          120000,
        );
        assert.equal(child.cwd, target.path);
        assert.equal(
          child.parentAgentId ?? child.labels["paseo.parent-agent-id"],
          caller,
        );
        if (role === "developer") {
          await waitFor(
            async () =>
              (await host.fetchAgent(child.id))?.agent.status === "running",
            "running developer",
            30000,
          );
          await assert.rejects(
            rpc("release-lease", { workspaceId: target.workspaceId }),
            (e) => e.message.includes(child.id),
          );
          assert.ok(await host.fetchWorkspace(target.workspaceId));
        }
        await waitFor(
          async () => {
            const items = await timeline(caller);
            return items.some(
              (i) =>
                i.agentMessage?.sender.id === child.id &&
                i.agentMessage.text.includes(marker),
            );
          },
          role + " result in original conversation",
          240000,
        );
        const items = await timeline(caller);
        assert.ok(
          items.filter(
            (i) =>
              i.type === "tool_call" &&
              toolName(i).endsWith("_dispatch") &&
              i.status === "completed",
          ).length >= (role === "developer" ? 1 : 2),
        );
        assert.equal((await host.waitForFinish(caller, 120000)).status, "idle");
        assert.equal(
          await readFile(join(target.path, "example"), "utf8"),
          "POOL_CHANGED\n",
        );
      }
    }
    async function backgroundLeases() {
      const cwd = join(root, "pkg");
      const id = "wks_" + randomBytes(8).toString("hex");
      active.add(id);
      created.add(id);
      const { workspace } = await host.createWorkspace({
        workspaceId: id,
        source: { kind: "directory", path: cwd, projectId },
      });
      assert.equal(workspace?.workspaceKind, "local_checkout");
      assert.equal(workspace.workspaceDirectory, cwd);
      const callers = [];
      for (const title of ["Local A", "Local B"]) {
        const agent = await host.createAgent({
          workspaceId: id,
          config: { provider: "codex", cwd },
          title,
        });
        agents.add(agent.id);
        assert.equal(agent.workspaceId, id);
        assert.equal(agent.cwd, cwd);
        await waitFor(
          async () =>
            (await host.fetchAgent(agent.id))?.agent.metadata?.[
              "worktreePool.leaseTools"
            ] === true,
          "lease tools",
        );
        callers.push(agent.id);
      }
      assert.ok((await state()).pools.every((p) => p.status === "free"));
      const targets = [];
      for (const [index, caller] of callers.entries()) {
        const branchName = "borrow-" + index;
        const target = await call(caller, "worktree_pool_lease", {
          title: branchName,
          branchName,
          baseBranch: "main",
        });
        const record = (await projectWorkspaces()).find(
          (w) => w.id === target.workspaceId,
        );
        assert.equal(record?.background, true);
        active.add(record.id);
        created.add(record.id);
        const visible = await host.fetchWorkspaces({ filter: { projectId } });
        assert.ok(visible.entries.some((w) => w.id === id));
        assert.ok(!visible.entries.some((w) => w.id === record.id));
        assert.equal(record.metadata["worktreePool.leasedByAgentId"], caller);
        assert.equal(record.metadata["worktreePool.leasedByWorkspaceId"], id);
        const current = (await state()).pools.find(
          (p) => p.id === target.poolId,
        );
        assert.equal(current.status, "leased");
        assert.equal(current.ownerWorkspaces.length, 1);
        const [owner] = current.ownerWorkspaces;
        assert.equal(owner.id, record.id);
        assert.equal(owner.background, true);
        assert.equal(owner.leasedByAgentId, caller);
        assert.equal(target.reused, false);
        assert.equal(target.path, join(current.path, "pkg"));
        assert.equal(record.workspaceDirectory, target.path);
        assert.equal(git(target.path, "branch", "--show-current"), branchName);
        assert.equal((await listAgents(record.id)).length, 0);
        targets.push(target);
      }
      const [a, b] = targets;
      assert.notEqual(a.poolId, b.poolId);
      assert.notEqual(a.path, b.path);
      const clean = await call(callers[1], "worktree_pool_release", {
        workspaceId: b.workspaceId,
      });
      assert.equal(clean.status, "free");
      assert.equal(clean.branch, null);
      assert.equal(git(b.path, "branch", "--show-current"), "");
      assert.equal(await host.fetchWorkspace(b.workspaceId), null);
      const returned = (await state()).pools.find((p) => p.id === b.poolId);
      assert.equal(returned.status, "free");
      assert.equal(returned.branch, null);
      active.delete(b.workspaceId);
      await crossWorkspace(callers[0], a);
      const dirty = await call(callers[0], "worktree_pool_release", {
        workspaceId: a.workspaceId,
        allowDirty: true,
      });
      assert.equal(dirty.status, "dirty");
      assert.equal(dirty.dirtyFileCount, 1);
      assert.equal(dirty.unmergedCount, 0);
      assert.equal(dirty.branch, a.branch);
      assert.equal(
        await readFile(join(a.path, "example"), "utf8"),
        "POOL_CHANGED\n",
      );
      assert.equal(await readFile(join(cwd, "example"), "utf8"), "sample");
      assert.equal(await host.fetchWorkspace(a.workspaceId), null);
      const preserved = (await state()).pools.find((p) => p.id === a.poolId);
      assert.equal(preserved.status, "dirty");
      assert.equal(preserved.branch, a.branch);
      assert.equal(preserved.dirtyFileCount, 1);
      active.delete(a.workspaceId);
      await archive(id);
    }
    try {
      await mkdir(join(root, "pkg"));
      await writeFile(join(root, "pkg/example"), "sample");
      git(root, "init", "-b", "main");
      git(root, "add", ".");
      git(
        root,
        "-c",
        "user.name=Smoke",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-m",
        "init",
      );

      if (!rpcOnly) {
        const { project } = await host.addProject(root);
        assert.equal(project?.projectRootPath, root);
        projectId = project.projectId;
      }
      const config = await rpc("create", {
        cwd: root,
        items: [{ name: "smoke", notes: "Phase B" }, { name: "second" }],
        enableProject: true,
      });
      pool = config.pools[0];
      assert.equal(pool.path, join(root, ".worktrees/smoke"));
      await t.test(
        "pool.watch initial state and on-demand disk update",
        async () => {
          const watch = host.observePluginRpc(plugin, "pool.watch", {});
          let current;
          const stop = watch.subscribe({
            snapshot() {},
            update(message) {
              if (message.type !== "plugin.rpc.event") return;
              current = message.payload.event.projects
                .find((entry) => entry.repoRoot === root)
                ?.pools.find((entry) => entry.id === pool.id);
            },
          });
          try {
            await watch.ready;
            await waitFor(
              () => current?.status === "free",
              "first pool snapshot",
            );
            assert.equal(current.notes, "Phase B");
            assert.equal(current.diskBytes, null);
            const measured = await rpc("get-project-state", {
              cwd: root,
              poolId: pool.id,
              includeDiskSize: true,
            });
            const bytes = measured.pools[0].diskBytes;
            assert.ok(bytes > 0);
            await waitFor(
              () => current?.diskBytes === bytes,
              "disk size broadcast",
            );
          } finally {
            stop();
            await watch.release();
          }
        },
      );
      await t.test(
        "release RPC fails closed for a missing workspace",
        async () => {
          await assert.rejects(
            rpc("release-lease", {
              workspaceId: "wks_" + randomBytes(8).toString("hex"),
            }),
            /not found or already archived/,
          );
          assert.ok(
            (await state()).pools.every(
              (p) => p.status === "free" && p.branch === null,
            ),
          );
        },
      );
      if (rpcOnly) return;
      for (const scenario of ["root", "subdirectory", "dirty"]) {
        await t.test(scenario, async () => {
          const rel = scenario === "subdirectory" ? "pkg" : "";
          const cwd = join(root, rel);
          const target = join(pool.path, rel);
          const id = "wks_" + randomBytes(8).toString("hex");
          active.add(id);
          created.add(id);
          const request = {
            workspaceId: id,
            source: {
              kind: "worktree",
              cwd,
              branchName: "smoke-" + scenario,
              ...(rel ? {} : { projectId }),
            },
            ...(scenario === "dirty"
              ? {}
              : { agent: { config: { provider: "codex", cwd } } }),
          };
          const { workspace, agent, error } =
            await host.createWorkspace(request);
          assert.ok(
            !error && workspace,
            "creation failed (" + (error?.code ?? "no descriptor") + ")",
          );
          if (agent) agents.add(agent.id);
          assert.equal(workspace.id, id);
          assert.equal(workspace.projectId, projectId);
          assert.equal(workspace.workspaceDirectory, target);
          if (request.agent) assert.equal(agent?.cwd, target);
          const record = await host.fetchWorkspace(id);
          assert.equal(record?.metadata?.["worktreePool.poolId"], pool.id);
          await assert.rejects(
            rpc("release-lease", { workspaceId: id }),
            /Not a background lease/,
          );
          assert.equal(record.metadata["worktreePool.repoRoot"], root);
          assert.equal(
            record.metadata["worktreePool.branch"],
            "smoke-" + scenario,
          );
          const lease = (await state()).pools[0];
          assert.equal(lease.status, "leased");
          assert.deepEqual(
            lease.ownerWorkspaces.map((w) => w.id),
            [id],
          );
          const draft = join(pool.path, "pending.txt");
          if (scenario === "dirty") await writeFile(draft, "preserve");
          await archive(id);
          const expected = scenario === "dirty" ? "dirty" : "free";
          await waitFor(async () => {
            const current = (await state()).pools[0];
            return (
              current.status === expected &&
              (expected === "dirty" || current.branch === null)
            );
          }, expected);
          assert.ok((await stat(pool.path)).isDirectory());
          assert.equal(
            git(pool.path, "branch", "--show-current"),
            scenario === "dirty" ? "smoke-dirty" : "",
          );
          if (scenario === "dirty") {
            assert.equal(await readFile(draft, "utf8"), "preserve");
            await rm(draft);
          } else
            assert.equal(
              git(pool.path, "rev-parse", "HEAD"),
              git(root, "rev-parse", "main"),
            );
        });
        if (active.size) break;
      }
      if (!active.size)
        await t.test(
          "Local A and B, isolation, delegation, callbacks, active guard, clean and dirty returns",
          backgroundLeases,
        );
    } finally {
      const failures = [];
      const cleanup = async (label, run) => {
        try {
          await run();
        } catch {
          failures.push(label);
        }
      };
      if (projectId)
        await cleanup("discover test workspaces", async () => {
          for (const w of await projectWorkspaces()) {
            active.add(w.id);
            created.add(w.id);
          }
        });
      for (const id of active)
        await cleanup("discover agents", async () => {
          if (await host.fetchWorkspace(id)) await listAgents(id);
        });
      for (const id of active)
        await cleanup("archive", async () => {
          if (await host.fetchWorkspace(id)) await archive(id);
        });
      for (const id of agents)
        await cleanup("delete test agent", async () => {
          if (await host.fetchAgent(id)) await host.deleteAgent(id);
          assert.ok(!(await host.fetchAgent(id)));
        });
      await cleanup("registry", async () => {
        const { pools } = await state();
        for (const p of pools)
          await rpc("delete", {
            repoRoot: root,
            poolId: p.id,
            mode: "unregister_only",
          });
        await rpc("set-project-config", {
          cwd: root,
          patch: { enabled: false, defaultBaseRef: null },
        });
        const cleared = await state();
        assert.equal(cleared.pools.length, 0);
        assert.equal(cleared.config.enabled, false);
        assert.equal(cleared.config.defaultBaseRef, null);
      });
      if (projectId) {
        await cleanup("project", async () => {
          await host.removeProject(projectId);
          const remaining = await host.fetchWorkspaces({
            includeBackground: true,
            filter: { projectId, includeInternal: true },
          });
          assert.equal(remaining.entries.length, 0);
          for (const id of created)
            assert.equal(await host.fetchWorkspace(id), null);
          assert.ok(
            !(await host.listProjects()).projects.some(
              (p) => p.projectId === projectId,
            ),
          );
        });
      }
      await cleanup("close", () => host.close());
      await cleanup("temporary repository", () =>
        rm(root, { recursive: true, force: true, maxRetries: 3 }),
      );
      await assert.rejects(stat(root), { code: "ENOENT" });
      assert.deepEqual(
        failures,
        [],
        "cleanup failures: " + failures.join(", "),
      );
    }
  },
);
