import { Fail } from './errors.ts';

/** Small, explicit validators: every failure names the field, so the UI can point at it. */
type Body = Record<string, unknown>;
const bad = (field: string, reason = 'invalid'): never => { throw new Fail('VALIDATION_ERROR', { field, reason }); };

export function only(body: Body, allowed: string[]): void {
  const extra = Object.keys(body).find(k => !allowed.includes(k));
  if (extra) bad(extra, 'unknown_field');
}

export function str(body: Body, name: string, o: { min?: number; max?: number; optional?: boolean; pattern?: RegExp } = {}): string | undefined {
  const v = body[name];
  if (v === undefined || v === null || v === '') { if (o.optional) return undefined; return bad(name, 'required'); }
  if (typeof v !== 'string') return bad(name);
  const s = v.trim();
  if (s.length < (o.min ?? 1)) bad(name, 'too_short');
  if (s.length > (o.max ?? 500)) bad(name, 'too_long');
  if (o.pattern && !o.pattern.test(s)) bad(name);
  return s;
}
export function reqStr(body: Body, name: string, o: { min?: number; max?: number; pattern?: RegExp } = {}): string {
  return str(body, name, o) as string;
}

export function int(body: Body, name: string, o: { min?: number; max?: number; optional?: boolean } = {}): number | undefined {
  const v = body[name];
  if (v === undefined || v === null || v === '') { if (o.optional) return undefined; return bad(name, 'required'); }
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) return bad(name);
  if (v < (o.min ?? Number.MIN_SAFE_INTEGER) || v > (o.max ?? Number.MAX_SAFE_INTEGER)) bad(name, 'out_of_range');
  return v;
}
export function num(body: Body, name: string, o: { min?: number; max?: number; optional?: boolean } = {}): number | undefined {
  const v = body[name];
  if (v === undefined || v === null || v === '') { if (o.optional) return undefined; return bad(name, 'required'); }
  if (typeof v !== 'number' || !Number.isFinite(v)) return bad(name);
  if (v < (o.min ?? -Infinity) || v > (o.max ?? Infinity)) bad(name, 'out_of_range');
  return v;
}
export function bool(body: Body, name: string, optional = false): boolean | undefined {
  const v = body[name];
  if (v === undefined) { if (optional) return undefined; return bad(name, 'required'); }
  if (typeof v !== 'boolean') return bad(name);
  return v;
}
export function oneOf<T extends string>(body: Body, name: string, list: readonly T[], optional = false): T | undefined {
  const v = body[name];
  if (v === undefined || v === null || v === '') { if (optional) return undefined; return bad(name, 'required'); }
  if (typeof v !== 'string' || !(list as readonly string[]).includes(v)) return bad(name);
  return v as T;
}
export function intList(body: Body, name: string, o: { min?: number; max?: number; maxItems?: number; optional?: boolean } = {}): number[] | undefined {
  const v = body[name];
  if (v === undefined || v === null) { if (o.optional) return undefined; return bad(name, 'required'); }
  if (!Array.isArray(v) || v.length > (o.maxItems ?? 50)) return bad(name);
  for (const x of v) if (typeof x !== 'number' || !Number.isSafeInteger(x) || x < (o.min ?? 0) || x > (o.max ?? Number.MAX_SAFE_INTEGER)) bad(name);
  return [...new Set(v as number[])];
}
export function strList(body: Body, name: string, o: { max?: number; maxItems?: number; optional?: boolean; pattern?: RegExp } = {}): string[] | undefined {
  const v = body[name];
  if (v === undefined || v === null) { if (o.optional) return undefined; return bad(name, 'required'); }
  if (!Array.isArray(v) || v.length > (o.maxItems ?? 50)) return bad(name);
  for (const x of v) if (typeof x !== 'string' || !x.length || x.length > (o.max ?? 200) || (o.pattern && !o.pattern.test(x))) bad(name);
  return [...new Set(v as string[])];
}
export function date(body: Body, name: string, optional = false): string | undefined {
  const s = str(body, name, { optional, pattern: /^\d{4}-\d{2}-\d{2}$/, max: 10 });
  if (s && Number.isNaN(Date.parse(s))) bad(name);
  return s;
}

/** Query-string helpers. */
export function qInt(q: URLSearchParams, name: string, min: number, max: number): number | undefined {
  const v = q.get(name);
  if (v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < min || n > max) bad(name);
  return n;
}
export function qOne<T extends string>(q: URLSearchParams, name: string, list: readonly T[]): T | undefined {
  const v = q.get(name);
  if (v === null || v === '') return undefined;
  if (!(list as readonly string[]).includes(v)) bad(name);
  return v as T;
}
export function qStr(q: URLSearchParams, name: string, max = 100): string | undefined {
  const v = q.get(name)?.trim();
  if (!v) return undefined;
  if (v.length > max) bad(name, 'too_long');
  return v;
}
export function idParam(raw: string, name = 'id'): number {
  const n = Number(raw);
  if (!/^\d{1,15}$/.test(raw) || !Number.isSafeInteger(n) || n < 1) bad(name);
  return n;
}
export function uuidParam(raw: string, name = 'id'): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(raw)) bad(name);
  return raw;
}
