import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { projectConfig, type ProjectPoolConfig } from "../shared/contracts";
import { RepoMutex } from "./repo-mutex";

export const absent = (e: unknown) =>
  (e as NodeJS.ErrnoException).code === "ENOENT";
const schema = projectConfig.array();
export class RegistryStore {
  private writes = new RepoMutex();
  constructor(
    private file = process.env.PASEO_WORKTREE_POOL_REGISTRY_PATH ||
      join(homedir(), ".config/paseo-worktree-pool/registry.json"),
  ) {}
  async list() {
    try {
      return schema.parse(JSON.parse(await readFile(this.file, "utf8")));
    } catch (e) {
      if (absent(e)) return [];
      throw e;
    }
  }
  async get(repoRoot: string): Promise<ProjectPoolConfig> {
    return (
      (await this.list()).find((p) => p.repoRoot === repoRoot) ?? {
        repoRoot,
        enabled: false,
        defaultBaseRef: null,
        pools: [],
      }
    );
  }
  // Serialize only the read/modify/rename, including updates from different repositories.
  save(config: ProjectPoolConfig) {
    return this.writes.runExclusive(this.file, async () => {
      const projects = (await this.list()).filter(
        (p) => p.repoRoot !== config.repoRoot,
      );
      if (config.enabled || config.pools.length || config.defaultBaseRef)
        projects.push(config);
      const tmp = this.file + "." + randomUUID();
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      try {
        await writeFile(tmp, JSON.stringify(schema.parse(projects), null, 2), {
          flag: "wx",
          mode: 0o600,
        });
        await rename(tmp, this.file);
      } finally {
        await rm(tmp, { force: true });
      }
      return config;
    });
  }
}
