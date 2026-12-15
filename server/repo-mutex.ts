import { randomUUID } from "node:crypto";
export class RepoMutex {
  private tails = new Map<string, Promise<void>>();
  async runExclusive<T>(key: string, task: () => Promise<T>) {
    const previous = this.tails.get(key);
    let release!: () => void;
    const tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tails.set(key, tail);
    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}
export class Claims {
  private entries = new Map<string, { token: string; expires: number }>();
  constructor(private now = Date.now) {}
  has(id: string) {
    const claim = this.entries.get(id);
    if (!claim) return false;
    if (claim.expires > this.now()) return true;
    this.entries.delete(id);
    return false;
  }
  acquire(id: string, ttlMs = 45000) {
    if (this.has(id)) throw Error("Worktree already reserved");
    const token = randomUUID();
    this.entries.set(id, { token, expires: this.now() + ttlMs });
    return token;
  }
  release(id: string, token: unknown) {
    if (typeof token === "string" && this.entries.get(id)?.token === token)
      this.entries.delete(id);
  }
}
