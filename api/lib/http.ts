import { timingSafeEqual } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import pg, { type Pool, type PoolClient } from 'pg';
import { ERRORS, errorBody, Fail, negotiate, type Lang } from './errors.ts';
import { UUID, uuidv7 } from './ids.ts';
import { log } from './log.ts';

// bigint ids and counts fit in a JS number here (< 2^53); numeric (ratings, scores) as float.
pg.types.setTypeParser(20, v => Number(v));
pg.types.setTypeParser(1700, v => Number.parseFloat(v));

/**
 * Minimal HTTP framework shared by the services. Services are reachable only through the gateway:
 * every /v1 and /internal/v1 call must carry X-Internal-Token, so the identity headers the gateway
 * sets (x-account-*, x-staff-*) cannot be forged from outside.
 */
export type Caller = { accountId: string | null; accountKind: string | null; staffId: string | null; staffName: string | null; roles: string[] };
export type Outcome = { status: number; body?: unknown; headers?: Record<string, string> };
export type Ctx = {
  req: IncomingMessage;
  method: string;
  path: string;
  params: Record<string, string>;
  query: URLSearchParams;
  lang: Lang;
  requestId: string;
  who: Caller;
  json: () => Promise<Record<string, unknown>>;
  raw: () => Promise<Buffer>;
};
export type Handler = (c: Ctx) => Promise<Outcome> | Outcome;

export const ok = (body: unknown, status = 200): Outcome => ({ status, body });
export const created = (body: unknown): Outcome => ({ status: 201, body });
export const noContent = (): Outcome => ({ status: 204 });

/**
 * A CSV download (UTF-8 with BOM so Excel opens Cyrillic correctly; ';' separator for ru locales).
 * A column: [field, header] or [field, header, format]. A format is a value → label map (enum codes to
 * Russian words; unknown codes stay as they are), 'datetime', or a function. Dates are written as YYYY-MM-DD
 * (Tashkent), 'datetime' columns as YYYY-MM-DD HH:MM, booleans as да/нет.
 */
export type CsvColumn = [string, string] | [string, string, Record<string, string> | 'datetime' | ((v: unknown, row: Record<string, unknown>) => unknown)];
const TZ = 'Asia/Tashkent';
const ymd = (d: Date) => d.toLocaleDateString('sv-SE', { timeZone: TZ });
const ymdhm = (d: Date) => d.toLocaleString('sv-SE', { timeZone: TZ, hour12: false }).slice(0, 16);
export function csvValue(v: unknown, fmt?: CsvColumn[2], row: Record<string, unknown> = {}): string {
  if (typeof fmt === 'function') v = fmt(v, row);
  else if (fmt && fmt !== 'datetime' && v !== null && v !== undefined) v = Array.isArray(v) ? v.map(x => fmt[String(x)] ?? x) : fmt[String(v)] ?? v;
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : fmt === 'datetime' ? ymdhm(v) : ymd(v);
  if (typeof v === 'boolean') return v ? 'да' : 'нет';
  if (Array.isArray(v)) return v.join(', ');
  return String(v);
}
export function csv(filename: string, columns: CsvColumn[], rows: Record<string, unknown>[]): Outcome {
  const cell = (s: string) => (/[";\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s);
  const lines = [columns.map(c => cell(c[1])).join(';'), ...rows.map(r => columns.map(c => cell(csvValue(r[c[0]], c[2], r))).join(';'))];
  return { status: 200, body: '\uFEFF' + lines.join('\r\n') + '\r\n', headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${filename}"` } };
}

/** Report period from ?days= (7..365, default 30). */
export function days(q: URLSearchParams, def = 30): number {
  const n = Number(q.get('days') ?? def);
  return Number.isInteger(n) && n >= 7 && n <= 365 ? n : def;
}

type Route = { method: string; re: RegExp; keys: string[]; h: Handler };
export class Router {
  readonly routes: Route[] = [];
  add(method: string, pattern: string, h: Handler): this {
    const keys: string[] = [];
    const re = new RegExp('^' + pattern.replace(/:([a-zA-Z_]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    this.routes.push({ method, re, keys, h });
    return this;
  }
  get(p: string, h: Handler) { return this.add('GET', p, h); }
  post(p: string, h: Handler) { return this.add('POST', p, h); }
  put(p: string, h: Handler) { return this.add('PUT', p, h); }
  patch(p: string, h: Handler) { return this.add('PATCH', p, h); }
  delete(p: string, h: Handler) { return this.add('DELETE', p, h); }
  match(method: string, path: string): { h: Handler; params: Record<string, string> } | 'method' | null {
    let pathMatched = false;
    for (const r of this.routes) {
      const m = r.re.exec(path);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method) continue;
      const params: Record<string, string> = {};
      r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
      return { h: r.h, params };
    }
    return pathMatched ? 'method' : null;
  }
}

export function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return typeof v === 'string' ? v : undefined;
}

export function sameSecret(given: string, want: string): boolean {
  const a = Buffer.from(given), b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function caller(req: IncomingMessage): Caller {
  const account = header(req, 'x-account-id');
  const staff = header(req, 'x-staff-id');
  const name = header(req, 'x-staff-name');
  return {
    accountId: account && UUID.test(account) ? account : null,
    accountKind: account ? header(req, 'x-account-kind') ?? 'client' : null,
    staffId: staff && /^[0-9a-f-]{36}$/.test(staff) ? staff : null,
    staffName: staff && name ? decodeURIComponent(name).slice(0, 120) : null,
    roles: staff ? (header(req, 'x-staff-roles') ?? '').split(',').map(s => s.trim()).filter(Boolean) : [],
  };
}

async function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > max) throw new Fail('VALIDATION_ERROR', { field: 'body', reason: 'too_large' });
    parts.push(part as Buffer);
  }
  return Buffer.concat(parts);
}

export function parseJson(raw: Buffer): Record<string, unknown> {
  try {
    const body = JSON.parse(raw.toString('utf8') || '{}');
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch { /* fall through */ }
  throw new Fail('VALIDATION_ERROR', { field: 'body' });
}

/** Staff check; ADMIN passes every role check. */
export function staff(who: Caller, roles: readonly string[] = []): string {
  if (!who.staffId) throw new Fail('AUTH_REQUIRED');
  if (roles.length && !who.roles.includes('ADMIN') && !who.roles.some(r => roles.includes(r))) throw new Fail('FORBIDDEN');
  return who.staffId;
}
export function customer(who: Caller): string {
  if (!who.accountId) throw new Fail('AUTH_REQUIRED');
  return who.accountId;
}

export async function tx<T>(pool: Pool, work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const result = await work(db);
    await db.query('COMMIT');
    return result;
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    db.release();
  }
}

/** Every staff write leaves a row in the service's audit_log, in the same transaction as the change. */
export async function audit(db: PoolClient | Pool, schema: string, c: Ctx, action: string, objectType: string, objectId: string | number, details: Record<string, unknown> = {}): Promise<void> {
  await db.query(
    `INSERT INTO ${schema}.audit_log (id, actor_id, actor_name, action, object_type, object_id, details, request_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [uuidv7(), c.who.staffId ?? c.who.accountId ?? 'system', c.who.staffName, action, objectType, String(objectId), details, c.requestId]);
}

/** GET /v1/admin/audit/<service>: shared handler over the service's own audit_log. */
export function auditList(pool: Pool, schema: string): Handler {
  return async c => {
    staff(c.who, ['ADMIN']);
    const { limit, offset } = paging(c.query);
    const rows = (await pool.query(
      `SELECT id, actor_id, actor_name, action, object_type, object_id, details, request_id, created_at FROM ${schema}.audit_log
       ORDER BY created_at DESC, id DESC LIMIT $1 OFFSET $2`, [limit + 1, offset])).rows;
    return ok(page(rows, limit, offset));
  };
}

const cursor = {
  encode: (offset: number) => Buffer.from(JSON.stringify({ o: offset })).toString('base64url'),
  decode(raw: string | null): number {
    if (!raw) return 0;
    try {
      const o = JSON.parse(Buffer.from(raw, 'base64url').toString()).o;
      if (Number.isInteger(o) && o >= 0 && o < 1_000_000) return o;
    } catch { /* fall through */ }
    throw new Fail('VALIDATION_ERROR', { field: 'cursor' });
  },
};
/** `cursor` (opaque) or `page` (1-based page number) choose the offset; `limit` is the page size. */
export function paging(q: URLSearchParams, def = 20, max = 100) {
  const raw = q.get('limit');
  const limit = raw === null || raw === '' ? def : Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > max) throw new Fail('VALIDATION_ERROR', { field: 'limit' });
  const p = q.get('page');
  if (p !== null && p !== '') {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 1 || (n - 1) * limit >= 1_000_000) throw new Fail('VALIDATION_ERROR', { field: 'page' });
    return { limit, offset: (n - 1) * limit };
  }
  return { limit, offset: cursor.decode(q.get('cursor')) };
}
/**
 * Rows were fetched with limit + 1 to know whether a next page exists. When the query selected
 * `count(*) OVER()::int AS _total`, the total row count is returned too (and stripped from the items).
 */
export function page<T>(rows: T[], limit: number, offset: number, extra: Record<string, unknown> = {}) {
  const first = rows[0] as Record<string, unknown> | undefined;
  const counted = first !== undefined && first !== null && typeof first === 'object' && '_total' in first;
  const items = rows.slice(0, limit).map(r => {
    if (!counted) return r;
    const { _total: _t, ...rest } = r as Record<string, unknown>;
    return rest as T;
  });
  const total = counted ? Number(first._total) : rows.length === 0 && offset === 0 ? 0 : undefined;
  return {
    items, next_cursor: rows.length > limit ? cursor.encode(offset + limit) : null,
    prev_cursor: offset > 0 ? cursor.encode(Math.max(0, offset - limit)) : null,
    offset, limit, ...(total === undefined ? {} : { total }), ...extra,
  };
}

export type ServeOptions = {
  port: number;
  router: Router;
  internalToken: string;
  ready?: () => Promise<unknown>;
  maxBody?: number;
};

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string>): void {
  if (status === 204 || body === undefined) { res.writeHead(status, headers).end(); return; }
  if (typeof body === 'string' && headers['Content-Type']) { res.writeHead(status, { 'Cache-Control': 'no-store', ...headers }).end(body); return; }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }).end(JSON.stringify(body));
}

export function serve(o: ServeOptions): http.Server {
  if (o.internalToken.length < 32) throw new Error('INTERNAL_TOKEN must be at least 32 characters');
  const server = http.createServer(async (req, res) => {
    const incoming = header(req, 'x-request-id');
    const requestId = incoming && /^[A-Za-z0-9._-]{8,64}$/.test(incoming) ? incoming : uuidv7();
    const lang = negotiate(header(req, 'accept-language'));
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const base = { 'X-Request-Id': requestId, 'Content-Language': lang };
    const started = Date.now();
    try {
      if (req.method === 'GET' && path === '/healthz') return send(res, 200, { status: 'ok' }, base);
      if (req.method === 'GET' && path === '/readyz') { await o.ready?.(); return send(res, 200, { status: 'ok' }, base); }
      if (!path.startsWith('/v1/') && !path.startsWith('/internal/v1/')) throw new Fail('NOT_FOUND');
      if (!sameSecret(header(req, 'x-internal-token') ?? '', o.internalToken)) throw new Fail('AUTH_REQUIRED');
      const m = o.router.match(req.method ?? 'GET', path);
      if (m === null) throw new Fail('NOT_FOUND');
      if (m === 'method') throw new Fail('METHOD_NOT_ALLOWED');
      let rawBody: Buffer | null = null;
      const raw = async () => (rawBody ??= await readBody(req, o.maxBody ?? 65536));
      const ctx: Ctx = {
        req, method: req.method ?? 'GET', path, params: m.params, query: url.searchParams, lang, requestId, who: caller(req), raw,
        json: async () => {
          if (!(header(req, 'content-type') ?? '').startsWith('application/json')) throw new Fail('VALIDATION_ERROR', { field: 'content-type' });
          return parseJson(await raw());
        },
      };
      const out = await m.h(ctx);
      send(res, out.status, out.body, { ...base, ...(out.headers ?? {}) });
      if (path.startsWith('/v1/admin/') && ctx.method !== 'GET') log('info', 'admin write', { request_id: requestId, path, status: out.status, ms: Date.now() - started });
    } catch (err) {
      const f = err instanceof Fail ? err : null;
      const code = f?.code ?? ((err as { code?: string })?.code === '23505' ? 'ALREADY_EXISTS' : 'INTERNAL_ERROR');
      if (!f && code === 'INTERNAL_ERROR') log('error', 'unhandled', { request_id: requestId, path, error: String((err as Error)?.stack ?? err) });
      // expected 5xx (an upstream down, Telegram refused…) were not logged at all, so a 503 left no trace
      else if (ERRORS[code].status >= 500) log('warn', 'request failed', { request_id: requestId, path, code, details: f?.details ?? null });
      const headers: Record<string, string> = { ...base };
      if (f?.retryAfter !== undefined) headers['Retry-After'] = String(f.retryAfter);
      if (!res.headersSent) send(res, ERRORS[code].status, errorBody(code, lang, requestId, f?.details), headers);
      else res.destroy();
    }
  });
  server.listen(o.port, () => log('info', 'listening', { port: o.port }));
  return server;
}

export function onShutdown(server: http.Server, cleanup: () => Promise<unknown> = async () => {}): void {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => server.close(() => { cleanup().finally(() => process.exit(0)); }));
  }
}
