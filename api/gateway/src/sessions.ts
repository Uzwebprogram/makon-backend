/**
 * Cabinet (web) access tokens carry the session id (sid). A signed-out or revoked session must stop working at
 * once, not when its 15-minute token runs out, so the gateway asks accounts whether the session is alive and
 * remembers the answer for a few seconds (both "alive" and "dead": a revoked token hammering the API costs nothing).
 */
export type AliveFetcher = (sid: string) => Promise<boolean>;

export class SessionCheck {
  private cache = new Map<string, { alive: boolean; at: number; sub: string }>();
  private readonly ttlMs: number;
  private readonly fetcher: AliveFetcher;
  private readonly max: number;
  constructor(fetcher: AliveFetcher, ttlMs = 15_000, max = 20_000) { this.fetcher = fetcher; this.ttlMs = ttlMs; this.max = max; }

  /** true/false from accounts or the cache. When accounts cannot be asked, an earlier answer (however old) is used, else it throws. */
  async alive(sid: string, sub: string, now = Date.now()): Promise<boolean> {
    const hit = this.cache.get(sid);
    if (hit && now - hit.at < this.ttlMs) return hit.alive;
    let alive: boolean;
    try {
      alive = await this.fetcher(sid);
    } catch (err) {
      if (hit) return hit.alive;
      throw err;
    }
    if (this.cache.size >= this.max) this.cache.delete(this.cache.keys().next().value!);
    this.cache.delete(sid);
    this.cache.set(sid, { alive, at: now, sub });
    return alive;
  }

  /** Called after an account revoked its sessions through this gateway: its cached answers are dropped. */
  forgetAccount(sub: string): void {
    for (const [sid, v] of this.cache) if (v.sub === sub) this.cache.delete(sid);
  }
}
