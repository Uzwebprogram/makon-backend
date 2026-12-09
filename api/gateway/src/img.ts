import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { log } from '../../lib/log.ts';

/**
 * GET /v1/img?u=<https photo url>&w=<width>
 *
 * Listing photos come from OLX, joymee and Telegram at full size (often 1000 px+ JPEG). This resizes
 * them to the width the phone actually shows, re-encodes as WebP (JPEG for the rare client without
 * WebP) and keeps the result on disk, so every later request is a file read with a one-year cache.
 *
 * Only https URLs on the allowlisted photo hosts are fetched (no SSRF into the private network),
 * redirects are re-checked against the list, and size and time are capped. If anything fails the
 * client is redirected to the original photo, so a picture never disappears because of the proxy.
 */

/** Widths the mini-app asks for: a tiny blurred placeholder, thumbnails, card and full screen. */
export const WIDTHS = [32, 240, 480, 800, 1200] as const;
const DEFAULT_HOSTS = 'apollo.olxcdn.com,olxcdn.com,joymeemedia.uz,joymee.uz,telesco.pe,telegram-cdn.org,cdn-telegram.org';
const MAX_BYTES = 15 * 1024 * 1024;

const hosts = (process.env.IMG_HOSTS ?? DEFAULT_HOSTS).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const cacheDir = process.env.IMG_CACHE_DIR || join(tmpdir(), 'makon-img');
const cacheLimit = Number(process.env.IMG_CACHE_MB ?? 2048) * 1024 * 1024;

// The box is small: one libvips thread, at most two images in work at once.
sharp.concurrency(1);
sharp.cache(false);
let running = 0;
const queue: (() => void)[] = [];
async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= 2) await new Promise<void>(r => queue.push(r));
  running++;
  try { return await fn(); } finally { running--; queue.shift()?.(); }
}

export function allowedUrl(raw: string | null): URL | null {
  if (!raw || raw.length > 2000) return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return null;
  const h = u.hostname.toLowerCase();
  return hosts.some(a => h === a || h.endsWith('.' + a)) ? u : null;
}

/** Follows at most 3 redirects, each checked against the allowlist; returns the image bytes. */
async function download(url: URL): Promise<Buffer> {
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    const r = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(10_000), headers: { 'user-agent': 'Makon image proxy', accept: 'image/*' } });
    if (r.status >= 300 && r.status < 400) {
      const next = allowedUrl(r.headers.get('location') ? new URL(r.headers.get('location')!, current).toString() : null);
      if (!next) throw new Error('redirect to a host that is not allowed');
      current = next;
      continue;
    }
    if (!r.ok) throw new Error(`origin ${r.status}`);
    if (!(r.headers.get('content-type') ?? '').startsWith('image/')) throw new Error('not an image');
    if (Number(r.headers.get('content-length') ?? 0) > MAX_BYTES) throw new Error('too large');
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > MAX_BYTES) throw new Error('too large');
    return buf;
  }
  throw new Error('too many redirects');
}

const inflight = new Map<string, Promise<Buffer>>();

async function render(url: URL, width: number, format: 'webp' | 'jpeg', file: string): Promise<Buffer> {
  const src = await download(url);
  const out = await slot(() => {
    const img = sharp(src, { failOn: 'none', limitInputPixels: 40_000_000 }).rotate().resize({ width, withoutEnlargement: true });
    return (format === 'webp' ? img.webp({ quality: width <= 32 ? 40 : 72, effort: 3 }) : img.jpeg({ quality: 76, mozjpeg: true })).toBuffer();
  });
  await mkdir(cacheDir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, out);
  await rename(tmp, file);
  return out;
}

export async function serveImage(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const q = new URL(req.url ?? '/', 'http://localhost').searchParams;
  const raw = q.get('u');
  const url = allowedUrl(raw);
  const w = Number(q.get('w'));
  const width = WIDTHS.find(x => x >= w) ?? WIDTHS[WIDTHS.length - 1];
  if (!url) { res.writeHead(400, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end('bad image url'); return; }

  const format = /image\/webp/.test(String(req.headers.accept ?? '')) ? 'webp' : 'jpeg';
  const key = createHash('sha256').update(`${url.href}|${width}|${format}`).digest('hex');
  const file = join(cacheDir, `${key}.${format}`);
  const headers = { 'Content-Type': `image/${format}`, 'Cache-Control': 'public, max-age=31536000, immutable', Vary: 'Accept', 'Cross-Origin-Resource-Policy': 'cross-origin', 'X-Content-Type-Options': 'nosniff' };
  try {
    let body: Buffer;
    try {
      body = await readFile(file);
    } catch {
      let job = inflight.get(key);
      if (!job) {
        job = render(url, width, format, file).finally(() => inflight.delete(key));
        inflight.set(key, job);
      }
      body = await job;
    }
    res.writeHead(200, { ...headers, 'Content-Length': body.length }).end(req.method === 'HEAD' ? undefined : body);
  } catch (err) {
    log('warn', 'image proxy fell back to the original', { host: url.hostname, error: String((err as Error)?.message ?? err) });
    res.writeHead(302, { Location: url.href, 'Cache-Control': 'public, max-age=300' }).end();
  }
}

/** Keeps the disk cache under IMG_CACHE_MB by deleting the least recently written files. */
export async function pruneImageCache(): Promise<void> {
  try {
    const names = await readdir(cacheDir);
    const files = (await Promise.all(names.map(async n => {
      const p = join(cacheDir, n);
      try { const s = await stat(p); return { p, size: s.size, t: s.mtimeMs }; } catch { return null; }
    }))).filter((x): x is { p: string; size: number; t: number } => x !== null);
    let total = files.reduce((a, f) => a + f.size, 0);
    if (total <= cacheLimit) return;
    files.sort((a, b) => a.t - b.t);
    for (const f of files) {
      if (total <= cacheLimit * 0.8) break;
      await unlink(f.p).catch(() => {});
      total -= f.size;
    }
  } catch { /* no cache yet */ }
}
