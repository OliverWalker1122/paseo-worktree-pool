import type { PluginPaseoApi } from "@getpaseo/plugin/client";
import { findProjectByRoot, type indexSnapshot } from "./store";
import type { PoolDto, ProjectPoolSummaryDto } from "../shared/contracts";
import type { useT } from "./locale";

export const statusTone = {
  free: "statusSuccess",
  leased: "foreground",
  dirty: "statusWarning",
  missing: "statusDanger",
} as const;

export function dirtyActions(pool: PoolDto) {
  const canDiscard = pool.status === "dirty" && pool.dirtyFileCount > 0;
  return {
    canDiscard,
    releaseLabel: canDiscard
      ? "stash"
      : pool.status === "dirty" && pool.unmergedCount > 0
        ? "keepBranchRelease"
        : null,
  } as const;
}

export function shortBase(ref: string) {
  return ref
    .replace(/^refs\/(heads|remotes\/origin)\//, "")
    .replace(/^([a-f0-9]{8})[a-f0-9]{32}$/, "$1");
}

export function branchLabel(pool: PoolDto, t: ReturnType<typeof useT>) {
  if (pool.branch) return pool.branch;
  if (pool.status !== "free") return t("snapshot");
  return pool.baseRef
    ? t("readyOn", { base: shortBase(pool.baseRef) })
    : t("ready");
}

export function relativePath(root: string, path: string) {
  const win = /^(?:[a-z]:[\\/]|\\\\)/i.test(root);
  const normalize = (s: string) => (win ? s.replaceAll("\\", "/") : s);
  const prefix = normalize(root).replace(/\/+$/, "") + "/";
  const value = normalize(path);
  const inside = win
    ? value.toLowerCase().startsWith(prefix.toLowerCase())
    : value.startsWith(prefix);
  return inside ? value.slice(prefix.length) : path;
}

export function diskReading(
  pool: PoolDto,
  queried?: PoolDto,
  previous?: number | null,
) {
  if (pool.status === "missing") return null;
  const same = queried?.id === pool.id && queried.path === pool.path;
  return (
    pool.diskBytes ?? (same ? queried.diskBytes : null) ?? previous ?? null
  );
}

export type Frame = { y: number; height: number };

// Cross the next card's midpoint with the leading edge of the moving card.
export function dragTarget(frames: Frame[], from: number, dy: number) {
  const start = frames[from];
  let index = from;
  if (dy > 0) {
    const bottom = start.y + start.height + dy;
    while (index + 1 < frames.length) {
      const next = frames[index + 1];
      if (bottom < next.y + next.height / 2) break;
      index++;
    }
  } else {
    while (index > 0) {
      const prev = frames[index - 1];
      if (start.y + dy > prev.y + prev.height / 2) break;
      index--;
    }
  }
  return index;
}

export function reordered<T>(items: T[], from: number, to: number) {
  if (from === to) return items;
  const copy = items.slice();
  copy.splice(to, 0, ...copy.splice(from, 1));
  return copy;
}

type PaseoProject = Awaited<
  ReturnType<PluginPaseoApi["projects"]["list"]>
>["projects"][number];

export type Project = Pick<
  PaseoProject,
  "projectId" | "projectRootPath" | "projectCustomName" | "projectDisplayName"
>;

export function resolveProject(
  list: Project[],
  choice: string | undefined,
  params: { projectId?: string; repoRoot?: string },
  snapshot: ReturnType<typeof indexSnapshot> | null,
) {
  const byId = (id?: string | null) =>
    id ? list.find((p) => p.projectId === id) : undefined;
  const root = params.repoRoot;
  return (
    byId(choice) ??
    byId(params.projectId) ??
    (root
      ? (byId(findProjectByRoot(snapshot, root)?.projectId) ??
        list.find((p) => p.projectRootPath === root))
      : undefined) ??
    list.find((p) => snapshot?.byProject.get(p.projectId)?.enabled) ??
    list.find((p) => snapshot?.byProject.get(p.projectId)?.pools.length) ??
    list[0]
  );
}

// A subscription snapshot captured before a fresh RPC query started must not
// overwrite the query's newer disk state until a newer watch event arrives.
export function resolveLiveProject(
  snapshot: ReturnType<typeof indexSnapshot> | null,
  query: {
    repoRoot?: string | null;
    watchVersion?: number;
    isPending?: boolean;
  },
  projectId: string,
): ProjectPoolSummaryDto | null | undefined {
  if (!snapshot || snapshot.offline) return undefined;
  if (query.repoRoot) {
    if (
      typeof query.watchVersion === "number" &&
      snapshot.version <= query.watchVersion
    )
      return undefined;
    return findProjectByRoot(snapshot, query.repoRoot) ?? null;
  }
  if (query.isPending) return snapshot.byProject.get(projectId);
  return undefined;
}

// A missing snapshot is still loading. An offline snapshot can use the host
// list immediately, but its fallback must not override the first live default.
export function managerSelection(
  resolved: Project | undefined,
  choice: string | undefined,
  params: { projectId?: string; repoRoot?: string },
  offline: boolean | undefined,
  timedOut: boolean,
) {
  const selected = choice === resolved?.projectId ? choice : undefined;
  const waiting =
    !!resolved &&
    !selected &&
    !params.projectId &&
    !params.repoRoot &&
    offline === undefined &&
    !timedOut;
  return {
    waiting,
    projectId: waiting ? "" : (resolved?.projectId ?? ""),
    nextChoice: offline === false ? resolved?.projectId : selected,
  };
}

export function filterProjects(list: Project[], search: string) {
  const term = search.trim().toLowerCase();
  return term
    ? list.filter((p) =>
        [p.projectCustomName, p.projectDisplayName, p.projectRootPath].some(
          (value) => value?.toLowerCase().includes(term),
        ),
      )
    : list;
}

export function poolCapacity(
  pools: PoolDto[],
  queried: ReadonlyMap<string, PoolDto>,
  previous?: ReadonlyMap<string, PoolDto>,
) {
  const counts = { free: 0, leased: 0, dirty: 0, missing: 0 };
  let bytes: number | null = null;
  let unknown = 0;
  const rows = pools.map((pool) => {
    counts[pool.status]++;
    const last = previous?.get(pool.id);
    const query = queried.get(pool.id);
    const diskPending =
      pool.diskPending ??
      (query?.path === pool.path ? query.diskPending : undefined);
    const diskBytes = diskReading(
      pool,
      query,
      last?.path === pool.path ? last.diskBytes : null,
    );
    if (diskBytes !== null) bytes = (bytes ?? 0) + diskBytes;
    else if (pool.status !== "missing") unknown++;
    return diskBytes === pool.diskBytes && diskPending === pool.diskPending
      ? pool
      : { ...pool, diskBytes, diskPending };
  });
  return { rows, counts, bytes, unknown };
}

export function assignmentChoices(pools: PoolDto[]) {
  const free = pools.filter((pool) => pool.status === "free");
  return { free, next: free[0]?.name };
}

function pad2(n: number) {
  return String(n).padStart(2, "0");
}

export function shortTimestamp(iso: string, now = new Date()) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const hhmm = pad2(date.getHours()) + ":" + pad2(date.getMinutes());
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  )
    return hhmm;
  return pad2(date.getMonth() + 1) + "-" + pad2(date.getDate()) + " " + hhmm;
}

export function pendingOriginLabel(
  lastOwner: NonNullable<PoolDto["lastOwner"]>,
  t: ReturnType<typeof useT>,
  now?: Date,
) {
  const source = lastOwner.sourceTitle?.trim() || "";
  const title = lastOwner.title.trim();
  const label =
    source && title && source !== title
      ? source + " · " + title
      : title || source;
  if (!label) return "";
  const time = shortTimestamp(lastOwner.archivedAt, now);
  const base = t("lastTask", { label });
  return time ? base + " · " + time : base;
}

export function dirtyFilesPreview(
  files: readonly string[] | undefined,
  total: number,
  t: ReturnType<typeof useT>,
  limit = 2,
) {
  if (!files?.length || limit <= 0) return null;
  const slice = files.slice(0, limit);
  const parts = slice.map((file) =>
    file.replaceAll("\\", "/").split("/").filter(Boolean),
  );
  const baseCounts = new Map<string, number>();
  for (const p of parts) {
    const base = p.at(-1) ?? "";
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
  }
  const labels = parts.map((p, index) => {
    const base = p.at(-1) ?? slice[index];
    return (baseCounts.get(base) ?? 0) > 1 && p.length > 1
      ? p.slice(-2).join("/")
      : base;
  });
  const joined = labels.join(", ");
  const remaining = Math.max(0, Math.max(total, files.length) - labels.length);
  return remaining > 0
    ? t("moreFiles", { files: joined, count: remaining })
    : joined;
}
