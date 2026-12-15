import type {
  PluginAgentSnapshot,
  PluginWorkspaceSnapshot,
} from "@getpaseo/plugin";
import type { GlobalSettings } from "../shared/settings";
import type { ProjectPoolSummaryDto } from "../shared/contracts";
import { preferredKey, isLease } from "./store";

export function selectAgent(
  a: Pick<PluginAgentSnapshot, "background" | "parentAgentId" | "labels">,
) {
  return {
    excluded: Boolean(
      a.background ||
      a.parentAgentId ||
      a.labels["paseo.parent-agent-id"]?.trim(),
    ),
  };
}
type Agent = ReturnType<typeof selectAgent> | null;
export function localTarget(
  workspace: Pick<
    PluginWorkspaceSnapshot,
    "projectId" | "directory" | "kind"
  > | null,
  project: ProjectPoolSummaryDto | null,
  agent: Agent,
) {
  if (
    !project?.enabled ||
    agent?.excluded ||
    (workspace?.kind !== "local_checkout" && workspace?.kind !== "checkout")
  )
    return null;
  return { workspace, agent, project };
}

export function leasesForAgent(
  project: ProjectPoolSummaryDto,
  agentId: string,
) {
  return project.pools.flatMap((pool) =>
    pool.ownerWorkspaces
      .filter((owner) => isLease(owner) && owner.leasedByAgentId === agentId)
      .map((owner) => ({ pool, workspaceId: owner.id })),
  );
}

export function expansionHint(
  settings: GlobalSettings | undefined,
  total: number,
) {
  if (!settings) return "settingsUnavailable";
  if (!settings.autoCreateOnFull) return "expansionOff";
  if (settings.autoCreateMaxPools > 0 && total >= settings.autoCreateMaxPools)
    return "expansionLimit";
  return "willExpand";
}

export function blankWorkspace(
  workspace: Pick<PluginWorkspaceSnapshot, "directory" | "projectId">,
  preferredPoolId?: string,
) {
  return {
    source: {
      kind: "worktree" as const,
      cwd: workspace.directory,
      projectId: workspace.projectId,
    },
    ...(preferredPoolId
      ? { metadata: { [preferredKey]: preferredPoolId } }
      : {}),
  };
}
