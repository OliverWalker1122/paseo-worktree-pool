import { realpath } from "node:fs/promises";
import { inside } from "./git-ops";
import type { PoolDto, ProjectPoolSummaryDto } from "../shared/contracts";
import { refreshBuilds } from "./observability";
import { listAllActiveWorkspaces, type Paseo } from "./paseo-queries";
import type { Reconciler } from "./reconciler";

type Listener = (event: { projects: ProjectPoolSummaryDto[] }) => Promise<void>;
export class Watch {
  private listeners = new Set<Listener>();
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private pending = false;
  private paseo?: Paseo;
  constructor(private core: Reconciler) {}
  subscribe(paseo: Paseo, push: Listener) {
    this.paseo = paseo;
    this.listeners.add(push);
    this.changed();
    return () => {
      this.listeners.delete(push);
      if (!this.listeners.size) this.stop();
    };
  }
  stop() {
    clearTimeout(this.timer);
    this.listeners.clear();
    this.paseo = undefined;
  }
  changed = () => {
    if (!this.listeners.size) return;
    clearTimeout(this.timer);
    if (this.running) {
      this.pending = true;
      return;
    }
    void this.refresh();
  };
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
      const projects = previous ?? (await this.snapshot(this.paseo!));
      if (!this.listeners.size || this.pending) return;
      const leased = projects.flatMap((p) =>
        p.pools.filter((pool) => pool.status === "leased"),
      );
      const changed = await refreshBuilds(leased);
      if (!this.pending && (!previous || changed))
        await Promise.allSettled(
          [...this.listeners].map((push) => push({ projects })),
        );
      // The periodic probe only needs process data. Claims without owners also need a TTL check.
      if (this.listeners.size && leased.length)
        this.timer = setTimeout(() => {
          if (
            leased.some(
              (p) => !p.ownerWorkspaces.length && !this.core.claims.has(p.id),
            )
          )
            this.changed();
          else void this.refresh(projects);
        }, 3000);
    } catch {
      if (this.listeners.size) this.timer = setTimeout(this.changed, 3000);
    } finally {
      this.running = false;
      if (this.pending) {
        this.pending = false;
        this.changed();
      }
    }
  }
}
