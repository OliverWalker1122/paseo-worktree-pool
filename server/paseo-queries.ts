import { realpath } from "node:fs/promises";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { inside, repository } from "./git-ops";
export type Paseo = PluginHandlerContext["paseo"];
export type PaseoWorkspace = Awaited<
  ReturnType<Paseo["workspaces"]["list"]>
>["entries"][number];
export type Project = Pick<
  Awaited<ReturnType<Paseo["projects"]["list"]>>["projects"][number],
  "projectId" | "projectRootPath"
>;
export async function listAllActiveWorkspaces(paseo: Paseo) {
  const seen = new Set<string>();
  const entries = new Map<string, PaseoWorkspace>();
  let cursor: string | undefined;
  for (;;) {
    const result = await paseo.workspaces.list({
      includeBackground: true,
      filter: { includeInternal: true },
      sort: [{ key: "project_id", direction: "asc" }],
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    for (const item of result.entries) entries.set(item.id, item);
    if (!result.pageInfo.hasMore) break;
    const next = result.pageInfo.nextCursor;
    if (!next || seen.has(next)) throw Error("Incomplete workspace pagination");
    cursor = next;
    seen.add(next);
  }
  return [...entries.values()];
}
export function resolveActiveProjectId(
  projects: Project[],
  root: string,
  cwd: string,
  id?: string,
) {
  const matches = projects.filter(
    (p) =>
      (!id || id === p.projectId) &&
      (p.projectRootPath === root || inside(p.projectRootPath, cwd)),
  );
  return (
    (
      matches.find((p) => p.projectRootPath === root) ??
      matches.sort(
        (a, b) => b.projectRootPath.length - a.projectRootPath.length,
      )[0]
    )?.projectId ?? null
  );
}
export async function locate(
  paseo: Paseo,
  input: { projectId?: string; cwd?: string; repoRoot?: string },
) {
  const { projects } = await paseo.projects.list();
  const project = projects.find((p) => p.projectId === input.projectId);
  const path = input.cwd ?? input.repoRoot ?? project?.projectRootPath;
  if (!path) return null;
  const repo = await repository(path).catch(() => null);
  if (!repo) return null;
  const candidates = project ? [project] : projects;
  let projectId = resolveActiveProjectId(
    candidates,
    repo.repoRoot,
    repo.cwd,
    input.projectId,
  );
  if (!projectId) {
    for (const p of candidates) {
      if (input.projectId && p.projectId !== input.projectId) continue;
      const canonical = await realpath(p.projectRootPath).catch(() => null);
      if (
        canonical &&
        (canonical === repo.repoRoot || inside(canonical, repo.cwd))
      ) {
        projectId = p.projectId;
        break;
      }
    }
  }
  if (input.projectId && !projectId) return null;
  return { ...repo, projectId };
}
