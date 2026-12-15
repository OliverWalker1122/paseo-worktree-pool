import {
  useWorkspace,
  type PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { matchWorkspacePool, usePools } from "./store";

export function useWorkspacePool(workspaceId: string) {
  const workspace = useWorkspace(
    workspaceId,
    ({ id, directory, metadata }) => ({ id, directory, metadata }),
    (a, b) =>
      a?.id === b?.id &&
      a?.directory === b?.directory &&
      a?.metadata === b?.metadata,
  );
  return usePools((snapshot) => matchWorkspacePool(workspace, snapshot));
}

export function WorkspaceBadge({
  workspaceId,
}: PluginWorkspaceRowBadgeItemProps) {
  const match = useWorkspacePool(workspaceId);
  if (!match) return null;
  const building = typeof match !== "string" && match.pool.isBuilding;
  return (
    <WorkspaceRowBadge
      icon={building ? "Hammer" : "FolderGit2"}
      tone={building ? "info" : "muted"}
      label={typeof match === "string" ? match : match.pool.name}
    />
  );
}
