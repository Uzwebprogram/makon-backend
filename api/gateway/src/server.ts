import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { createClient } from 'redis';
import { integer, optional, required, url } from '../../lib/env.ts';
import { errorBody, ERRORS, Fail, negotiate, type Lang } from '../../lib/errors.ts';
import { uuidv7 } from '../../lib/ids.ts';
import { log } from '../../lib/log.ts';
import { InvalidToken as InvalidClientToken, loadKey, verifyClientToken } from '../../lib/token.ts';
import { InvalidToken, Jwks, verifyStaffToken } from './jwks.ts';
import { acceptUpload, MAX_UPLOAD, pruneImageCache, serveImage } from './img.ts';
import { isCatalogueRead, MemoryWindows, retryAfter } from './ratelimit.ts';
import { findRoute, type Auth, type Route, type Upstream } from './routes.ts';
import { SessionCheck } from './sessions.ts';

/**
 * The only public entry point. Verifies the caller (Kalito client token for the mini-app, Keycloak
 * token for the admin panel), applies rate limits, and forwards to the owning service with the
 * caller's identity in trusted headers plus the shared X-Internal-Token.
 */
const config = {
  port: integer('PORT', 8000, 1, 65535),
  internalToken: required('INTERNAL_TOKEN'),
  upstreams: {
    accounts: url('ACCOUNTS_URL'), listings: url('LISTINGS_URL'), radar: url('RADAR_URL'),
    operations: url('OPERATIONS_URL'), bot: url('TELEGRAM_BOT_URL', ''), pipeline: url('PIPELINE_URL', ''),
  } satisfies Record<Upstream, string>,
  clientKey: loadKey(required('CLIENT_TOKEN_PUBLIC_KEY'), 'public'),
  keycloak: {
    certs: `${url('KEYCLOAK_URL')}/realms/${optional('KEYCLOAK_REALM', 'makon-staff')}/protocol/openid-connect/certs`,
    issuer: `${url('KEYCLOAK_ISSUER_BASE', process.env.KEYCLOAK_URL ?? '')}/realms/${optional('KEYCLOAK_REALM', 'makon-staff')}`,
    audience: optional('STAFF_AUDIENCE', 'makon-admin-api'),
  },
  redisUrl: optional('REDIS_URL'),
  perIp: integer('RATE_LIMIT_IP_PER_MINUTE', 300, 1, 1_000_000),
  perSubject: integer('RATE_LIMIT_SUBJECT_PER_MINUTE', 120, 1, 1_000_000),
  trustProxyHops: integer('TRUST_PROXY_HOPS', 0, 0, 10),
  corsOrigins: optional('CORS_ORIGINS').split(',').map(s => s.trim()).filter(Boolean),
  timeoutMs: integer('UPSTREAM_TIMEOUT_MS', 10000, 100, 120000),
  // A feed page shows dozens of photos, so images get their own, larger per-IP budget.
  imgPerIp: integer('RATE_LIMIT_IMG_PER_MINUTE', 1500, 1, 1_000_000),
  uploadsPerSubject: integer('RATE_LIMIT_UPLOADS_PER_MINUTE', 20, 1, 1000),
  // catalogue reads per signed-in client per hour (anti-scraping; a person reads a few hundred cards a day)
  cataloguePerHour: integer('RATE_LIMIT_CATALOGUE_PER_HOUR', 600, 1, 1_000_000),
  // sign-in attempts per IP per minute (Telegram sign-in, cabinet code requests)
  authPerIp: integer('RATE_LIMIT_AUTH_IP_PER_MINUTE', 120, 1, 1_000_000),
  // how long "this cabinet session is alive / revoked" is remembered
  sessionCacheMs: integer('WEB_SESSION_CHECK_CACHE_SECONDS', 15, 0, 300) * 1000,
  // public price map reads per IP per minute (the site makes one call per filter change; the answer is cached)
  publicPerIp: integer('RATE_LIMIT_PUBLIC_IP_PER_MINUTE', 60, 1, 1_000_000),
};
const PUBLIC_PATH = /^\/v1\/public\//;
const jwks = new Jwks(config.keycloak.certs);
const sessions = new SessionCheck(async sid => {
  const r = await fetch(`${config.upstreams.accounts}/internal/v1/web-sessions/${sid}`, { headers: { 'x-internal-token': config.internalToken }, signal: AbortSignal.timeout(3000) });
  if (r.status === 404 || r.status === 400) return false;
  if (!r.ok) throw new Error('accounts ' + r.status);
  return Boolean(((await r.json()) as { alive?: boolean }).alive);
}, config.sessionCacheMs);
const STAFF_ROLES = new Set(['ADMIN', 'MODERATOR', 'ANALYST', 'MARKETER', 'SUPPORT', 'FINANCE']);
const REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;
// Request headers passed through; cookies and any identity headers from outside are dropped.
const FORWARD = ['content-type', 'content-length', 'accept', 'accept-language', 'idempotency-key', 'user-agent', 'x-telegram-bot-api-secret-token'];
const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer']);

const redis = config.redisUrl ? createClient({ url: config.redisUrl, socket: { reconnectStrategy: n => Math.min(n * 200, 3000), connectTimeout: 2000 } }) : null;
redis?.on('error', () => { /* reported by limit() when it matters */ });
redis?.connect().catch(() => {});

function clientIp(req: IncomingMessage): string {
  let ip = req.socket.remoteAddress ?? 'unknown';
  if (config.trustProxyHops > 0) {
    const chain = String(req.headers['x-forwarded-for'] ?? '').split(',').map(s => s.trim()).filter(Boolean);
    ip = chain[chain.length - config.trustProxyHops] ?? ip;
  }
  return ip;
}

const memory = new MemoryWindows();
/**
 * Fixed windows (one minute unless said otherwise): in Redis when configured, else in this process's memory.
 * If Redis is configured but down, requests pass: availability over strictness.
 */
async function limit(key: string, max: number, seconds = 60): Promise<void> {
  if (!redis) {
    if (memory.hit(key, seconds) > max) throw new Fail('RATE_LIMITED', {}, retryAfter(seconds));
    return;
  }
  if (!redis.isReady) return;
  const window = Math.floor(Date.now() / (seconds * 1000));
  try {
    const k = `rl:${key}:${seconds}:${window}`;
    const [count] = await redis.multi().incr(k).expire(k, seconds + 10).exec() as unknown as [number, number];
    if (Number(count) > max) throw new Fail('RATE_LIMITED', {}, retryAfter(seconds));
  } catch (err) {
    if (err instanceof Fail) throw err;
    log('warn', 'rate limit skipped', { error: String(err) });
  }
}

async function authenticate(req: IncomingMessage, auth: Auth): Promise<Record<string, string>> {
  if (auth === 'none') return {};
  const raw = req.headers.authorization;
  const token = typeof raw === 'string' && raw.startsWith('Bearer ') ? raw.slice(7).trim() : null;
  if (!token) {
    if (auth === 'optional') return {};
    throw new Fail('AUTH_REQUIRED');
  }
  if (auth === 'staff') {
    let claims;
    try {
      claims = await verifyStaffToken(jwks, token, config.keycloak.issuer, config.keycloak.audience);
    } catch (err) {
      if (err instanceof InvalidToken) throw new Fail('AUTH_INVALID_TOKEN');
      throw new Fail('SERVICE_UNAVAILABLE', { upstream: 'keycloak' });
    }
    const roles = (claims.realm_access?.roles ?? []).filter(r => STAFF_ROLES.has(r));
    if (!roles.length) throw new Fail('FORBIDDEN');
    await limit('sub:' + claims.sub, config.perSubject);
    const name = String(claims.name ?? claims.preferred_username ?? '').slice(0, 100);
    return { 'x-staff-id': claims.sub, 'x-staff-roles': roles.join(','), 'x-staff-name': encodeURIComponent(name) };
  }
  try {
    const claims = verifyClientToken(config.clientKey, token);
    if (claims.sid) {
      let alive: boolean;
      try { alive = await sessions.alive(claims.sid, claims.sub); } catch (err) {
        log('warn', 'session check failed', { error: String(err) });
        throw new Fail('SERVICE_UNAVAILABLE', { upstream: 'accounts' });
      }
      if (!alive) {
        if (auth === 'optional') return {};
        throw new Fail('SESSION_REVOKED');
      }
    }
    await limit('sub:' + claims.sub, config.perSubject);
    // x-session-id tells services the caller is a cabinet session (handoff is for mini-app tokens only)
    return { 'x-account-id': claims.sub, 'x-account-kind': claims.kind, ...(claims.sid ? { 'x-session-id': claims.sid } : {}) };
  } catch (err) {
    if (err instanceof Fail) throw err;
    if (err instanceof InvalidClientToken) {
      if (auth === 'optional') return {}; // an expired token must not break the public feed
      throw new Fail('AUTH_INVALID_TOKEN');
    }
    throw err;
  }
}

function cors(req: IncomingMessage, res: ServerResponse, path: string): boolean {
  const origin = req.headers.origin;
  // The public price map is read by the marketing site (and may be embedded by media): any origin, GET only, no credentials.
  if (PUBLIC_PATH.test(path) && typeof origin === 'string') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id, Retry-After');
    return true;
  }
  if (typeof origin !== 'string' || !config.corsOrigins.includes(origin)) return false;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin, Accept-Language');
  res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id, Retry-After, Content-Language, Content-Disposition');
  return true;
}

function proxy(req: IncomingMessage, res: ServerResponse, route: Route, identity: Record<string, string>, requestId: string, lang: Lang): Promise<void> {
  const target = new URL(req.url ?? '/', config.upstreams[route.upstream]);
  const headers: Record<string, string> = { 'x-internal-token': config.internalToken, 'x-request-id': requestId, ...identity };
  for (const name of FORWARD) {
    const v = req.headers[name];
    if (typeof v === 'string') headers[name] = v;
  }
  headers['x-forwarded-for'] = clientIp(req);
  return new Promise(resolve => {
    const upstream = http.request(target, { method: req.method, headers, timeout: config.timeoutMs }, up => {
      for (const [k, v] of Object.entries(up.headers)) if (v !== undefined && !HOP.has(k)) res.setHeader(k, v);
      res.setHeader('X-Request-Id', requestId);
      res.writeHead(up.statusCode ?? 502);
      up.pipe(res);
      up.on('end', resolve);
      up.on('error', () => { res.destroy(); resolve(); });
    });
    upstream.on('timeout', () => upstream.destroy(new Error('upstream timeout')));
    upstream.on('error', err => {
      log('error', 'upstream failed', { request_id: requestId, upstream: route.upstream, error: err.message });
      if (!res.headersSent) fail(res, requestId, lang, new Fail('SERVICE_UNAVAILABLE'));
      else res.destroy();
      resolve();
    });
    req.pipe(upstream);
  });
}

/** Health of every upstream (and Keycloak) for the admin "Мониторинг" page. */
async function monitor(): Promise<Record<string, unknown>> {
  const probe = async (name: string, target: string) => {
    const started = Date.now();
    try {
      const r = await fetch(target, { signal: AbortSignal.timeout(3000), headers: { 'x-internal-token': config.internalToken } });
      return { name, ok: r.ok, status: r.status, ms: Date.now() - started };
    } catch (err) {
      return { name, ok: false, status: 0, ms: Date.now() - started, error: String((err as Error)?.message ?? err).slice(0, 200) };
    }
  };
  const checks = await Promise.all([
    ...Object.entries(config.upstreams).filter(([, u]) => u).map(([name, u]) => probe(name, new URL(name === 'pipeline' || name === 'bot' ? '/healthz' : '/readyz', u).toString())),
    probe('keycloak', config.keycloak.certs),
  ]);
  const mem = process.memoryUsage();
  return { checked_at: new Date().toISOString(), services: checks, gateway: { uptime_s: Math.round(process.uptime()), rss_mb: Math.round(mem.rss / 1048576), node: process.version } };
}

/** Reads a request body up to max bytes; a larger one is refused before it is all read. */
function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  if (Number(req.headers['content-length'] ?? 0) > max) return Promise.reject(new Fail('VALIDATION_ERROR', { field: 'photo', reason: 'too_large' }));
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let size = 0;
    req.on('data', (b: Buffer) => {
      size += b.length;
      if (size > max) { req.destroy(); reject(new Fail('VALIDATION_ERROR', { field: 'photo', reason: 'too_large' })); return; }
      parts.push(b);
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}

function fail(res: ServerResponse, requestId: string, lang: Lang, f: Fail): void {
  const headers: Record<string, string> = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Request-Id': requestId, 'Content-Language': lang };
  if (f.retryAfter !== undefined) headers['Retry-After'] = String(f.retryAfter);
  if (f.code === 'AUTH_REQUIRED' || f.code === 'AUTH_INVALID_TOKEN' || f.code === 'SESSION_REVOKED') headers['WWW-Authenticate'] = 'Bearer';
  res.writeHead(ERRORS[f.code].status, headers).end(JSON.stringify(errorBody(f.code, lang, requestId, f.details)));
}

const server = http.createServer(async (req, res) => {
  const incoming = req.headers['x-request-id'];
  const requestId = typeof incoming === 'string' && REQUEST_ID.test(incoming) ? incoming : uuidv7();
  const lang = negotiate(typeof req.headers['accept-language'] === 'string' ? req.headers['accept-language'] : undefined);
  const path = new URL(req.url ?? '/', 'http://localhost').pathname;
  if (path === '/healthz') { res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"status":"ok"}'); return; }
  const allowed = cors(req, res, path);
  if (req.method === 'OPTIONS') {
    if (allowed) {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept-Language, Idempotency-Key, X-Request-Id');
      res.setHeader('Access-Control-Max-Age', '600');
    }
    res.writeHead(allowed ? 204 : 403).end();
    return;
  }
  try {
    if (path === '/v1/admin/monitor' && req.method === 'GET') {
      await limit('ip:' + clientIp(req), config.perIp);
      await authenticate(req, 'staff');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Request-Id': requestId }).end(JSON.stringify(await monitor()));
      return;
    }
    if (path === '/v1/me/photos' && req.method === 'POST') {
      await limit('ip:' + clientIp(req), config.perIp);
      const who = await authenticate(req, 'client');
      await limit('up:' + who['x-account-id'], config.uploadsPerSubject);
      if (!String(req.headers['content-type'] ?? '').startsWith('image/')) throw new Fail('VALIDATION_ERROR', { field: 'content-type' });
      const body = await readBody(req, MAX_UPLOAD);
      let saved: string;
      try { saved = await acceptUpload(body); } catch { throw new Fail('VALIDATION_ERROR', { field: 'photo' }); }
      res.writeHead(201, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Request-Id': requestId }).end(JSON.stringify({ path: saved }));
      return;
    }
    if (path.startsWith('/v1/img/') && (req.method === 'GET' || req.method === 'HEAD')) {
      await limit('img:' + clientIp(req), config.imgPerIp);
      await serveImage(req, res);
      return;
    }
    const route = findRoute(path);
    if (!route) throw new Fail('NOT_FOUND');
    const identity = await authenticate(req, route.auth);
    // Signed-in callers are limited per account (in authenticate) and the per-IP budget is for anonymous calls:
    // many people share one mobile carrier IP (CGNAT). Telegram's webhook calls come from a few IPs and are not limited.
    if (!identity['x-account-id'] && !identity['x-staff-id'] && route.upstream !== 'bot') await limit('ip:' + clientIp(req), config.perIp);
    if (PUBLIC_PATH.test(path)) {
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new Fail('NOT_FOUND');
      await limit('pub:' + clientIp(req), config.publicPerIp);
    }
    if (route.auth === 'none' && /^\/v1\/auth\//.test(path) && req.method === 'POST') await limit('auth:' + clientIp(req), config.authPerIp);
    if (identity['x-account-id'] && isCatalogueRead(req.method ?? 'GET', path)) await limit('cat:' + identity['x-account-id'], config.cataloguePerHour, 3600);
    if (!config.upstreams[route.upstream]) throw new Fail('SERVICE_UNAVAILABLE');
    await proxy(req, res, route, identity, requestId, lang);
    // sessions revoked through us take effect at once here (other gateway instances: within the cache time)
    if (identity['x-account-id'] && req.method !== 'GET' && /^\/v1\/me\/sessions(\/|$)/.test(path) && res.statusCode < 300) sessions.forgetAccount(identity['x-account-id']);
  } catch (err) {
    if (!(err instanceof Fail)) log('error', 'gateway error', { request_id: requestId, error: String(err) });
    if (!res.headersSent) fail(res, requestId, lang, err instanceof Fail ? err : new Fail('SERVICE_UNAVAILABLE'));
  }
});

server.listen(config.port, () => log('info', 'gateway listening', { port: config.port }));
void pruneImageCache();
setInterval(() => void pruneImageCache(), 3600_000).unref();
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => server.close(() => { void redis?.quit().catch(() => {}); process.exit(0); }));
}
