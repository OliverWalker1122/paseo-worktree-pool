import { realpath } from "node:fs/promises";
import { inside } from "./git-ops";
import type { PoolDto, ProjectPoolSummaryDto } from "../shared/contracts";
import { refreshBuilds } from "./builds";
import { listAllActiveWorkspaces, type Paseo } from "./paseo-queries";
import type { Reconciler } from "./reconciler";

type Listener = (event: { projects: ProjectPoolSummaryDto[] }) => Promise<void>;
export class Watch {
  private subscribers = new Map<Listener, { paseo: Paseo; stop: () => void }>();
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private pending = false;
  constructor(private core: Reconciler) {}
  subscribe(paseo: Paseo, push: Listener, signal?: AbortSignal) {
    if (signal?.aborted) return () => {};
    let closed = false;
    const stop = () => {
      if (closed) return;
      closed = true;
      signal?.removeEventListener("abort", stop);
      if (this.subscribers.delete(push) && !this.subscribers.size) this.stop();
    };
    this.subscribers.set(push, { paseo, stop });
    signal?.addEventListener("abort", stop, { once: true });
    this.changed();
    return stop;
  }
  stop() {
    clearTimeout(this.timer);
    this.timer = undefined;
    const entries = [...this.subscribers.values()];
    this.subscribers.clear();
    for (const { stop } of entries) stop();
  }
  changed = () => {
    if (!this.subscribers.size) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.running) {
      this.pending = true;
      return;
    }
    void this.refresh();
  };
  private async fetchSnapshot(): Promise<ProjectPoolSummaryDto[] | null> {
    const tried = new Set<Paseo>();
    let lastError: unknown;
    for (;;) {
      let candidate: Paseo | undefined;
      for (const { paseo } of this.subscribers.values()) {
        if (!tried.has(paseo)) {
          candidate = paseo;
          break;
        }
      }
      if (!candidate) {
        if (!tried.size) return null;
        throw lastError;
      }
      tried.add(candidate);
      try {
        return await this.snapshot(candidate);
      } catch (error) {
        lastError = error;
      }
    }
  }
  private async snapshot(paseo: Paseo) {
    const configs = await this.core.store.list();
    const projects: ProjectPoolSummaryDto[] = [];
    if (!configs.length) return projects;
    const [active, host] = await Promise.all([
      listAllActiveWorkspaces(paseo),
      paseo.projects.list(),
    ]);
    const candidates = await Promise.all(
      host.projects.map(async ({ projectId, projectRootPath }) => ({
        projectId,
        path: await realpath(projectRootPath).catch(() => projectRootPath),
      })),
    );
    candidates.sort(
      (a, b) =>
        a.path.length - b.path.length ||
        a.path.localeCompare(b.path) ||
        a.projectId.localeCompare(b.projectId),
    );
    for (const config of configs) {
      const projectIds = candidates
        .filter((p) => inside(config.repoRoot, p.path))
        .map((p) => p.projectId);
      let pools: PoolDto[];
      try {
        pools = await this.core.reconcile(paseo, config, { active });
      } catch {
        // A stale registry entry must not suppress updates for other repositories.
        pools = config.pools.map((pool) => ({
          ...pool,
          status: "missing",
          ownerWorkspaces: [],
          branch: null,
          dirtyFileCount: 0,
          unmergedCount: 0,
          isBuilding: false,
          buildProcess: null,
          diskBytes: null,
        }));
      }
      projects.push({
        ...config,
        projectId: projectIds[0] ?? null,
        projectIds,
        pools,
      });
    }
    return projects;
  }
  private async refresh(previous?: ProjectPoolSummaryDto[]) {
    this.running = true;
    try {
      const projects = previous ?? (await this.fetchSnapshot());
      if (!projects || !this.subscribers.size || this.pending) return;
      const leased = projects.flatMap((p) =>
        p.pools.filter((pool) => pool.status === "leased"),
      );
      const changed = await refreshBuilds(leased);
      if (!this.pending && (!previous || changed))
        await Promise.allSettled(
          [...this.subscribers.keys()].map((push) => push({ projects })),
        );
      // The periodic probe only needs process data. Claims without owners also need a TTL check.
      if (this.subscribers.size && leased.length)
        this.timer = setTimeout(() => {
          if (
            leased.some(
              (p) => !p.ownerWorkspaces.length && !this.core.claims.has(p.id),
            )
          )
            this.changed();
          else void this.refresh(projects);
        }, 3000);
    } catch (error) {
      if (this.subscribers.size) {
        console.warn(
          "[worktree-pool] watch refresh failed:",
          error instanceof Error ? error.message : String(error),
        );
        this.timer = setTimeout(this.changed, 3000);
      }
    } finally {
      this.running = false;
      if (this.pending) {
        this.pending = false;
        this.changed();
      }
    }
  }
}
