/**
 * Fixed-window counters. With Redis (several gateway instances) the count is shared; without it (the all-in-one
 * deploy has no Redis) the gateway counts in its own memory, so limits still hold for one instance. Before this
 * fallback, a gateway without REDIS_URL had no rate limit at all.
 */
export class MemoryWindows {
  private hits = new Map<string, { window: number; count: number }>();
  private sweptAt = 0;
  private readonly maxKeys: number;
  constructor(maxKeys = 200_000) { this.maxKeys = maxKeys; }

  /** Adds one hit to key in the current window of `seconds`; returns the count so far. */
  hit(key: string, seconds: number, now = Date.now()): number {
    const window = Math.floor(now / (seconds * 1000));
    const k = `${seconds}:${key}`;
    const cur = this.hits.get(k);
    if (cur && cur.window === window) { cur.count++; return cur.count; }
    this.hits.set(k, { window, count: 1 });
    if (this.hits.size > this.maxKeys || now - this.sweptAt > 60_000) this.sweep(now);
    return 1;
  }

  /** Drops windows that are over (and, if still too many keys, the oldest ones). */
  private sweep(now: number): void {
    this.sweptAt = now;
    for (const [k, v] of this.hits) {
      const seconds = Number(k.slice(0, k.indexOf(':')));
      if (v.window < Math.floor(now / (seconds * 1000))) this.hits.delete(k);
    }
    for (const k of this.hits.keys()) { if (this.hits.size <= this.maxKeys) break; this.hits.delete(k); }
  }

  get size(): number { return this.hits.size; }
}

/** Seconds until the current window of `seconds` ends (for Retry-After). */
export const retryAfter = (seconds: number, now = Date.now()) => Math.max(1, Math.ceil(seconds - (now / 1000) % seconds));

/**
 * Catalogue reads (feed pages, a listing, search parsing) per signed-in client per hour: a person scrolls a few
 * hundred cards a day, a scraper walks the whole catalogue. Returns true for those paths.
 */
export const isCatalogueRead = (method: string, path: string) =>
  method === 'GET' && /^\/v1\/(listings(\/(\d+|pins))?|collections|districts\/prices)$/.test(path) || method === 'POST' && path === '/v1/search/parse';
