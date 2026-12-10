import { Fail } from '../../lib/errors.ts';

/**
 * Rules for the values staff tune on «Настройки». A bad value fails with the field it names, so the
 * admin panel shows the error under that field. Fields not listed here stay plain non-negative numbers.
 */
type Rule = { int?: boolean; min: number; max: number } | { hours: true };
const RULES: Record<string, Record<string, Rule>> = {
  market: { good_pct: { min: 0, max: 100 }, warn_pct: { min: 0, max: 100 }, min_sample: { int: true, min: 1, max: 1000 }, radius_km: { min: 0.1, max: 50 } },
  quota: { owner: { int: true, min: 0, max: 1000 }, realtor_paid: { int: true, min: 0, max: 1000 }, realtor_free: { int: true, min: 0, max: 1000 } },
  radar: { max_active_requests: { int: true, min: 1, max: 100 }, digest_hours: { hours: true } },
  privacy: { phone_retention_days: { int: true, min: 1, max: 3650 } },
  // Claude: on/off switches (1/0), advisor messages per person per day, dollars per UTC day for all AI features together
  ai: { advisor_on: { int: true, min: 0, max: 1 }, parse_on: { int: true, min: 0, max: 1 }, per_user_daily: { int: true, min: 0, max: 500 }, daily_budget_usd: { min: 0, max: 100 } },
};

const bad = (field: string, reason: string): never => { throw new Fail('VALIDATION_ERROR', { field, reason }); };

/** Checks a setting value; returns it with hour lists sorted. */
export function checkSetting(key: string, value: unknown): Record<string, number | number[]> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(value).length > 4000) bad('value', 'invalid');
  const rules = RULES[key] ?? {};
  const out: Record<string, number | number[]> = {};
  for (const [k, x] of Object.entries(value as Record<string, unknown>)) {
    const rule = rules[k];
    if (rule && 'hours' in rule) {
      if (!Array.isArray(x) || !x.length || x.length > 24) bad(k, 'hours_0_23');
      const list = x as unknown[];
      if (list.some(h => typeof h !== 'number' || !Number.isInteger(h) || h < 0 || h > 23)) bad(k, 'hours_0_23');
      if (new Set(list).size !== list.length) bad(k, 'duplicate');
      out[k] = [...(list as number[])].sort((a, b) => a - b);
      continue;
    }
    if (typeof x !== 'number' || !Number.isFinite(x)) bad(k, 'invalid');
    const n = x as number;
    const r = rule ?? { min: 0, max: Number.MAX_SAFE_INTEGER };
    if ('int' in r && r.int && !Number.isInteger(n)) bad(k, 'invalid');
    if (n < r.min || n > r.max) bad(k, 'out_of_range');
    out[k] = n;
  }
  return out;
}
