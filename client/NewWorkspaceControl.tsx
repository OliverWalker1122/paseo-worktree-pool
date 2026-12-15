import { useEffect, useRef } from "react";
import { useNewWorkspace } from "@getpaseo/plugin/client";
import { Select } from "@getpaseo/plugin/client/ui";
import { relativePath } from "./presentation";
import { useT } from "./locale";
import {
  usePools,
  preferredKey,
  bypassKey,
  syncAssignment,
  choiceMetadata,
} from "./store";

export function NewWorkspaceControl() {
  const draft = useNewWorkspace();
  const t = useT();
  const id = draft.project?.id;
  const project = usePools((snapshot) =>
    snapshot ? (snapshot.byProject.get(id ?? "") ?? null) : undefined,
  );
  const cycle = useRef<{ id: string | undefined }>({ id });
  useEffect(
    () => syncAssignment(cycle.current, draft, project),
    [draft, id, project],
  );
  if (
    !project?.enabled ||
    draft.isolation !== "worktree" ||
    draft.baseRef?.type === "change-request"
  )
    return null;
  const free = project.pools.filter((pool) => pool.status === "free");
  const count = t("availability", {
    free: free.length,
    total: project.pools.length,
  });
  const picked = draft.metadata[preferredKey];
  const value =
    draft.metadata[bypassKey] === true
      ? "bypass"
      : (free.find((p) => p.id === picked)?.id ?? "auto");
  const options = [
    { value: "auto", label: t("auto") },
    ...free.map((p) => ({
      value: p.id,
      label: p.name,
      description: relativePath(project.repoRoot, p.path),
    })),
    { value: "bypass", label: t("bypass") },
  ];
  return (
    <Select
      title={t("title")}
      icon="FolderGit2"
      value={value}
      options={options.map((option) =>
        option.value === value
          ? { ...option, label: count + " · " + option.label }
          : option,
      )}
      onValueChange={({ value }) => draft.setMetadata(choiceMetadata(value))}
    />
  );
}
