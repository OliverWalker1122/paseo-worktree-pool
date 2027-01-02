import { createContext, useContext, useSyncExternalStore } from "react";
import type {
  PluginWorkspaceSnapshot,
  SubscriptionEvent,
} from "@getpaseo/plugin";
import type { PluginNewWorkspace } from "@getpaseo/plugin/client";
import type {
  PoolDto,
  ProjectPoolSummaryDto,
  poolWatch,
} from "../shared/contracts";

type Event = SubscriptionEvent<typeof poolWatch>;
type Match = { pool: PoolDto; repoRoot: string; projectId: string | null };
type Workspace = Pick<PluginWorkspaceSnapshot, "id" | "directory" | "metadata">;

// Paths are from the daemon, which may use different separators than the client.
function pathKey(path: string) {
  const windows = /^(?:[a-z]:[\\/]|\\\\)/i.test(path);
  if (windows) path = path.replaceAll("\\", "/").toLowerCase();
  if (!windows && !path.startsWith("/")) return "";
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return "/" + parts.join("/");
}

export function isLease(owner: PoolDto["ownerWorkspaces"][number] | undefined) {
  return owner?.background === true && !!owner.leasedByAgentId;
}

export function indexSnapshot({ projects }: Event, version = 0) {
  const byId = new Map<string, Match>();
  const byPath = new Map<string, Match>();
  const byOwner = new Map<string, Match>();
  const byProject = new Map<string, ProjectPoolSummaryDto>();
  const byRoot = new Map<string, ProjectPoolSummaryDto>();
  const byRootKey = new Map<string, ProjectPoolSummaryDto>();
  let dirty = 0;
  for (const project of projects) {
    const { repoRoot, projectId } = project;
    for (const id of project.projectIds ?? (projectId ? [projectId] : [])) {
      const existing = byProject.get(id);
      if (!existing || existing.repoRoot.length < repoRoot.length)
        byProject.set(id, project);
    }
    byRoot.set(repoRoot, project);
    const rootKey = pathKey(repoRoot);
    if (rootKey) byRootKey.set(rootKey, project);
    for (const pool of project.pools) {
      const match = { pool, repoRoot, projectId };
      byId.set(pool.id, match);
      byPath.set(pathKey(pool.path), match);
      for (const owner of pool.ownerWorkspaces) byOwner.set(owner.id, match);
      if (pool.status === "dirty") dirty++;
    }
  }
  return {
    byId,
    byPath,
    byOwner,
    byProject,
    byRoot,
    byRootKey,
    dirty,
    offline: false,
    version,
  };
}

type Snapshot = ReturnType<typeof indexSnapshot> | null;

export function findProjectByRoot(
  snapshot: Snapshot,
  repoRoot: string | null | undefined,
) {
  if (!snapshot || !repoRoot) return undefined;
  return (
    snapshot.byRoot.get(repoRoot) ?? snapshot.byRootKey.get(pathKey(repoRoot))
  );
}

export function matchWorkspacePool(
  workspace: Workspace | null,
  snapshot: Snapshot,
): Match | string | null {
  if (!workspace) return null;
  const id = workspace.metadata["worktreePool.poolId"];
  const name = workspace.metadata["worktreePool.poolName"];
  if (!snapshot) return typeof name === "string" && name.trim() ? name : null;
  if (typeof id === "string") {
    const match = snapshot.byId.get(id);
    if (match) return match;
  }
  let path = pathKey(workspace.directory);
  while (path) {
    const match = snapshot.byPath.get(path);
    if (match) return match;
    path = path.slice(0, path.lastIndexOf("/"));
  }
  // The daemon can resolve symlinks that a native client cannot.
  return snapshot.byOwner.get(workspace.id) ?? null;
}

export function createPoolStore() {
  let snapshot: Snapshot = null;
  let version = 0;
  const listeners = new Set<() => void>();
  function publish(next: Snapshot) {
    snapshot = next;
    listeners.forEach((listener) => listener());
  }
  return {
    getSnapshot: () => snapshot,
    receive(event: Event) {
      publish(indexSnapshot(event, ++version));
    },
    disconnect() {
      if (!snapshot?.offline)
        publish({ ...indexSnapshot({ projects: [] }, version), offline: true });
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export interface PoolWatchHandle {
  readonly ready: Promise<void>;
  release: () => Promise<void> | void;
}

export type PoolWatchSubscribe = (
  onEvent: (event: Event) => void,
  options: { onClosed: () => void },
) => PoolWatchHandle;

export function connectPoolWatch(
  store: Pick<
    ReturnType<typeof createPoolStore>,
    "getSnapshot" | "receive" | "disconnect"
  >,
  subscribe: PoolWatchSubscribe,
  options: {
    baseDelayMs?: number;
    maxDelayMs?: number;
    setTimeout?: typeof globalThis.setTimeout;
    clearTimeout?: typeof globalThis.clearTimeout;
  } = {},
) {
  const baseDelayMs = options.baseDelayMs ?? 1000;
  const maxDelayMs = options.maxDelayMs ?? 15_000;
  const scheduleTimer = options.setTimeout ?? globalThis.setTimeout;
  const cancelTimer = options.clearTimeout ?? globalThis.clearTimeout;
  let generation = 0;
  let attempt = 0;
  let disposed = false;
  let active: PoolWatchHandle | null = null;
  let timer: ReturnType<typeof globalThis.setTimeout> | undefined;

  function clearRetry() {
    if (timer !== undefined) {
      cancelTimer(timer);
      timer = undefined;
    }
  }

  function releaseHandle(handle: PoolWatchHandle | null) {
    if (!handle) return Promise.resolve();
    try {
      return Promise.resolve(handle.release()).catch(() => {});
    } catch {
      return Promise.resolve();
    }
  }

  function schedule() {
    if (disposed || timer !== undefined) return;
    const delay = Math.min(
      maxDelayMs,
      baseDelayMs * 2 ** Math.min(attempt, 10),
    );
    attempt++;
    timer = scheduleTimer(() => {
      timer = undefined;
      connect();
    }, delay);
  }

  function connect() {
    if (disposed) return;
    clearRetry();
    const previous = active;
    active = null;
    void releaseHandle(previous);
    const current = ++generation;
    let settled = false;
    let handle: PoolWatchHandle | null = null;

    const fail = () => {
      if (disposed || current !== generation || settled) return;
      settled = true;
      if (active === handle) active = null;
      void releaseHandle(handle);
      store.disconnect();
      schedule();
    };

    try {
      handle = subscribe(
        (event) => {
          if (disposed || current !== generation || settled) return;
          attempt = 0;
          store.receive(event);
        },
        { onClosed: fail },
      );
    } catch {
      fail();
      return;
    }

    if (disposed || current !== generation || settled) {
      void releaseHandle(handle);
      return;
    }

    active = handle;
    void Promise.resolve(handle.ready).catch(fail);
  }

  connect();

  return {
    reconnect() {
      if (disposed) return;
      if (active && timer === undefined && !store.getSnapshot()?.offline)
        return;
      attempt = 0;
      connect();
    },
    async release() {
      if (disposed) return;
      disposed = true;
      generation++;
      clearRetry();
      const current = active;
      active = null;
      await releaseHandle(current);
    },
  };
}

export const PoolContext = createContext<ReturnType<
  typeof createPoolStore
> | null>(null);
export function usePools<T>(select: (snapshot: Snapshot) => T) {
  const store = useContext(PoolContext);
  if (!store) throw Error("Missing pool store");
  return useSyncExternalStore(store.subscribe, () =>
    select(store.getSnapshot()),
  );
}

export const preferredKey = "worktreePool.preferredPoolId";
export const bypassKey = "worktreePool.bypass";
export function choiceMetadata(value: string) {
  return {
    [preferredKey]: value === "auto" || value === "bypass" ? null : value,
    [bypassKey]: value === "bypass" ? true : null,
  };
}

export function shouldClearChoice(
  draft: Pick<
    PluginNewWorkspace,
    "metadata" | "baseRef" | "project" | "isolation"
  >,
  switched: boolean,
  project: ProjectPoolSummaryDto | null | undefined,
) {
  const picked = draft.metadata[preferredKey];
  if (picked == null && draft.metadata[bypassKey] == null) return false;
  if (
    draft.isolation !== "worktree" ||
    switched ||
    !draft.project ||
    draft.baseRef?.type === "change-request"
  )
    return true;
  if (project === undefined) return false; // Still waiting for the first snapshot.
  return (
    !project?.enabled ||
    (picked != null &&
      !project.pools.some((p) => p.id === picked && p.status === "free"))
  );
}

export function syncAssignment(
  cycle: { id: string | undefined },
  draft: Pick<
    PluginNewWorkspace,
    "project" | "baseRef" | "metadata" | "isolation" | "setMetadata"
  >,
  project: ProjectPoolSummaryDto | null | undefined,
) {
  const id = draft.project?.id;
  const switched = cycle.id !== id;
  cycle.id = id;
  if (shouldClearChoice(draft, switched, project))
    draft.setMetadata(choiceMetadata("auto")).catch(() => {});
}
