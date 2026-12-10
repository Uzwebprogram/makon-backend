import { createHash } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import type { Pool } from 'pg';
import { log } from '../../../lib/log.ts';

/**
 * Shared Claude plumbing for every AI feature: the client, the spend ledger (operations.ai_usage), the daily
 * dollar budget, the answer cache for identical inputs (operations.ai_cache) and the «ai» settings.
 * Python (post extraction) reports through the same ledger via /internal/v1/ai/gate and /internal/v1/ai/record.
 */
export type Usage = { input_tokens?: number | null; output_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null };
export type AiSettings = { advisor_on: number; parse_on: number; per_user_daily: number; daily_budget_usd: number };

const DEFAULTS: AiSettings = { advisor_on: 1, parse_on: 1, per_user_daily: 20, daily_budget_usd: 3 };

// $ per million tokens (prompts up to 100K tokens). Cache reads 0.1x input, 5-minute cache writes 1.25x input.
const PRICES: Record<string, { in: number; out: number }> = {
  'claude-haiku-5-5': { in: 0.10, out: 0.50 },
  'claude-sonnet-5-5': { in: 2, out: 10 },
  'claude-opus-5-5': { in: 4, out: 20 },
};

export function costUsd(model: string, u: Usage): number {
  const p = PRICES[model] ?? PRICES['claude-sonnet-5-5'];
  const n = (x: number | null | undefined) => Math.max(0, Number(x) || 0);
  return (n(u.input_tokens) * p.in + n(u.cache_creation_input_tokens) * p.in * 1.25 + n(u.cache_read_input_tokens) * p.in * 0.1 + n(u.output_tokens) * p.out) / 1e6;
}

/** Cache key of a text: case, spaces, punctuation and phone numbers do not matter. */
export function textKey(...parts: (string | number | null | undefined)[]): string {
  const norm = parts.map(p => String(p ?? '').toLowerCase().replace(/ё/g, 'е').replace(/[‘’ʻʼ`]/g, "'").replace(/\+?\d[\d\s()-]{7,}\d/g, '#').replace(/[^\p{L}\p{N}$#']+/gu, ' ').trim());
  return createHash('sha256').update(norm.join('\u0001')).digest('hex').slice(0, 40);
}

export class Ai {
  readonly hasKey = Boolean(process.env.ANTHROPIC_API_KEY);
  private client: Anthropic | null = null;
  private settingsAt = 0;
  private settingsValue: AiSettings = DEFAULTS;
  private spentAt = 0;
  private spentValue = 0;
  private spentDay = '';
  /** Set after an auth/permission error (until restart) or a billing error (for 30 minutes). */
  disabledReason: string | null = null;
  private disabledUntil = 0;

  private pool: Pool;
  constructor(pool: Pool) { this.pool = pool; }

  api(): Anthropic {
    this.client ??= new Anthropic({ timeout: 40_000, maxRetries: 2 });
    return this.client;
  }

  async settings(): Promise<AiSettings> {
    if (Date.now() - this.settingsAt < 60_000) return this.settingsValue;
    try {
      const row = (await this.pool.query(`SELECT value FROM operations.setting WHERE key = 'ai'`)).rows[0];
      this.settingsValue = { ...DEFAULTS, ...(row?.value ?? {}) };
    } catch { /* keep the last value */ }
    this.settingsAt = Date.now();
    return this.settingsValue;
  }

  /** Off when there is no key, after a key/billing error, or AI_ALL=off. */
  available(): boolean {
    if (!this.hasKey || (process.env.AI_ALL ?? 'on').toLowerCase() === 'off') return false;
    if (this.disabledReason && this.disabledUntil && Date.now() > this.disabledUntil) { this.disabledReason = null; this.disabledUntil = 0; }
    return !this.disabledReason;
  }

  async spentToday(): Promise<number> {
    const day = new Date().toISOString().slice(0, 10);
    if (day === this.spentDay && Date.now() - this.spentAt < 30_000) return this.spentValue;
    const row = (await this.pool.query(`SELECT coalesce(sum(cost_usd), 0)::float AS usd FROM operations.ai_usage WHERE day = current_date`)).rows[0];
    this.spentValue = Number(row.usd);
    this.spentDay = day;
    this.spentAt = Date.now();
    return this.spentValue;
  }

  /** True while today's spend (all features) is under the daily budget. */
  async withinBudget(): Promise<boolean> {
    const s = await this.settings();
    return (await this.spentToday()) < s.daily_budget_usd;
  }

  async record(feature: string, model: string, u: Usage, calls = 1): Promise<number> {
    const usd = costUsd(model, u);
    this.spentValue += usd;
    await this.pool.query(`INSERT INTO operations.ai_usage (day, feature, model, calls, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd)
      VALUES (current_date, $1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (day, feature, model) DO UPDATE SET calls = ai_usage.calls + excluded.calls, input_tokens = ai_usage.input_tokens + excluded.input_tokens,
        output_tokens = ai_usage.output_tokens + excluded.output_tokens, cache_read_tokens = ai_usage.cache_read_tokens + excluded.cache_read_tokens,
        cache_write_tokens = ai_usage.cache_write_tokens + excluded.cache_write_tokens, cost_usd = ai_usage.cost_usd + excluded.cost_usd`,
    [feature, model, calls, u.input_tokens ?? 0, u.output_tokens ?? 0, u.cache_read_input_tokens ?? 0, u.cache_creation_input_tokens ?? 0, usd]).catch(err => log('warn', 'ai usage not recorded', { error: String(err) }));
    return usd;
  }

  async cacheGet<T>(feature: string, key: string): Promise<T | null> {
    const row = (await this.pool.query(`UPDATE operations.ai_cache SET hits = hits + 1 WHERE feature = $1 AND key = $2 AND expires_at > now() RETURNING value`, [feature, key])).rows[0];
    if (!row) return null;
    await this.pool.query(`INSERT INTO operations.ai_usage (day, feature, model, cache_hits) VALUES (current_date, $1, 'cache', 1)
      ON CONFLICT (day, feature, model) DO UPDATE SET cache_hits = ai_usage.cache_hits + 1`, [feature]).catch(() => {});
    return row.value as T;
  }

  async cachePut(feature: string, key: string, value: unknown, ttlSeconds: number): Promise<void> {
    await this.pool.query(`INSERT INTO operations.ai_cache (feature, key, value, expires_at) VALUES ($1, $2, $3, now() + make_interval(secs => $4))
      ON CONFLICT (feature, key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at, created_at = now()`, [feature, key, JSON.stringify(value), ttlSeconds]).catch(() => {});
  }

  /** Maps an SDK error to a log line; auth/permission switch AI off until restart, billing for 30 minutes. */
  onError(feature: string, err: unknown): void {
    if (err instanceof Anthropic.AuthenticationError) { this.disabledReason = 'auth'; log('error', 'Claude API: invalid ANTHROPIC_API_KEY, AI off until restart', { feature }); return; }
    if (err instanceof Anthropic.PermissionDeniedError) { this.disabledReason = 'permission'; log('error', 'Claude API: key not allowed, AI off until restart', { feature }); return; }
    if (err instanceof Anthropic.BadRequestError && /credit|billing/i.test(err.message)) {
      this.disabledReason = 'billing'; this.disabledUntil = Date.now() + 30 * 60_000;
      log('error', 'Claude API: out of credit, AI off for 30 minutes', { feature, error: err.message }); return;
    }
    if (err instanceof Anthropic.RateLimitError) { log('warn', 'Claude API rate limited', { feature }); return; }
    if (err instanceof Anthropic.APIError) { log('warn', 'Claude API error', { feature, status: err.status, error: err.message }); return; }
    log('warn', 'AI call failed', { feature, error: String(err) });
  }

  /** Old cache rows and old conversations go away once an hour. */
  async cleanup(): Promise<void> {
    await this.pool.query(`DELETE FROM operations.ai_cache WHERE expires_at < now()`);
    await this.pool.query(`DELETE FROM operations.ai_chat WHERE updated_at < now() - interval '2 days'`);
    await this.pool.query(`DELETE FROM operations.ai_user_day WHERE day < current_date - 40`);
  }
}
