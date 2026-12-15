import assert from "node:assert/strict";
import test from "node:test";

import { blankWorkspace, localTarget, selectAgent } from "../client/local-pool";

const raw = {
  status: "idle" as const,
  attentionReason: null,
  parentAgentId: null,
  labels: {},
  metadata: {},
  background: false,
};
const idle = selectAgent(raw);
test("independent workspace preserves the project subdirectory and only passes explicit choices", () => {
  const workspace = { directory: "/repo/pkg", projectId: "p" };
  const source = { kind: "worktree", projectId: "p", cwd: workspace.directory };
  assert.deepEqual(blankWorkspace(workspace), { source });
  assert.deepEqual(blankWorkspace(workspace, "pool"), {
    source,
    metadata: { "worktreePool.preferredPoolId": "pool" },
  });
});

test("only enabled Local projects offer the independent workspace action, even without an active agent for blank workspaces", () => {
  const workspace = {
    projectId: "p",
    directory: "/repo/pkg",
    kind: "local_checkout" as const,
  };
  const project = {
    projectId: "p",
    repoRoot: "/repo",
    enabled: true,
    defaultBaseRef: null,
    pools: [],
  };
  assert.ok(localTarget(workspace, project, idle));
  assert.ok(localTarget({ ...workspace, kind: "checkout" }, project, null));
  assert.equal(
    localTarget(workspace, project, { ...idle, excluded: true }),
    null,
  );
  assert.equal(
    localTarget(workspace, { ...project, enabled: false }, idle),
    null,
  );
  assert.equal(localTarget(workspace, null, idle), null);
  for (const kind of ["worktree", "directory"] as const)
    assert.equal(localTarget({ ...workspace, kind }, project, idle), null);
});
