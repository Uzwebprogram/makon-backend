import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { onPhotoHost, openPhoto } from '../../lib/imgtoken.ts';
import { log } from '../../lib/log.ts';

/**
 * GET /v1/img/<token>?w=<width>
 *
 * Listing photos come from OLX, joymee and Telegram at full size (often 1000 px+ JPEG). This resizes
 * them to the width the phone actually shows, re-encodes as WebP (JPEG for the rare client without
 * WebP) and keeps the result on disk, so every later request is a file read with a one-year cache.
 *
 * The token is the photo URL sealed by the listings service (lib/imgtoken.ts), so clients never see
 * where a photo, and so a flat, came from, and cannot make the proxy fetch anything else. Only https
 * URLs on the photo hosts are fetched, redirects are re-checked, size and time are capped. If the
 * origin fails the client gets a neutral beige tile (briefly cached), never a link to the source.
 */

/** Widths the mini-app asks for: a tiny blurred placeholder, thumbnails, card and full screen. */
export const WIDTHS = [32, 240, 480, 800, 1200] as const;
const MAX_BYTES = 15 * 1024 * 1024;

const cacheDir = process.env.IMG_CACHE_DIR || join(tmpdir(), 'makon-img');
// Photos that owners and realtors upload from the mini-app. Must sit on a persistent volume in production.
const uploadDir = process.env.IMG_UPLOAD_DIR || join(tmpdir(), 'makon-uploads');
const UPLOAD_ID = /^[a-f0-9]{32}$/;
export const MAX_UPLOAD = 12 * 1024 * 1024;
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
  return raw ? onPhotoHost(raw) : null;
}

let blank: Promise<Buffer> | null = null;
/** Neutral tile in the app's beige, shown when the origin photo cannot be had. */
const placeholder = () => (blank ??= sharp({ create: { width: 8, height: 6, channels: 3, background: '#E3D7C4' } }).png().toBuffer());

const UNTYPED = new Set(['', 'application/octet-stream', 'binary/octet-stream']);

/** JPEG, PNG, WebP, GIF or AVIF/HEIF by their first bytes. */
export function looksLikeImage(b: Buffer): boolean {
  if (b.length < 12) return false;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true;
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return true;
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return true;
  if (b.toString('latin1', 0, 4) === 'GIF8') return true;
  return b.toString('latin1', 4, 8) === 'ftyp' && /^(avif|avis|heic|heix|mif1)$/.test(b.toString('latin1', 8, 12));
}

/** Follows at most 3 redirects, each checked against the allowlist; returns the image bytes. */
async function download(url: URL): Promise<Buffer> {
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    const r = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(10_000), headers: { 'user-agent': 'Kalito image proxy', accept: 'image/*' } });
    if (r.status >= 300 && r.status < 400) {
      const next = allowedUrl(r.headers.get('location') ? new URL(r.headers.get('location')!, current).toString() : null);
      if (!next) throw new Error('redirect to a host that is not allowed');
      current = next;
      continue;
    }
    if (!r.ok) throw new Error(`origin ${r.status}`);
    const type = (r.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    // Some origins (api.uybor.uz) send photos with no content-type at all: then the bytes must say image
    if (!type.startsWith('image/') && !UNTYPED.has(type)) throw new Error('not an image');
    if (Number(r.headers.get('content-length') ?? 0) > MAX_BYTES) throw new Error('too large');
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > MAX_BYTES) throw new Error('too large');
    if (!type.startsWith('image/') && !looksLikeImage(buf)) throw new Error('not an image');
    return buf;
  }
  throw new Error('too many redirects');
}

const inflight = new Map<string, Promise<Buffer>>();

async function render(load: () => Promise<Buffer>, width: number, format: 'webp' | 'jpeg', file: string): Promise<Buffer> {
  const src = await load();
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
  const parsed = new URL(req.url ?? '/', 'http://localhost');
  const q = parsed.searchParams;
  const rest = parsed.pathname.slice('/v1/img/'.length);
  // /v1/img/u/<id>: a photo uploaded in the mini-app; anything else is a sealed source URL.
  const upload = rest.startsWith('u/') && UPLOAD_ID.test(rest.slice(2)) ? rest.slice(2) : null;
  const url = upload ? null : allowedUrl(openPhoto(rest));
  const w = Number(q.get('w'));
  const width = WIDTHS.find(x => x >= w) ?? WIDTHS[WIDTHS.length - 1];
  if (!url && !upload) { res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end('not found'); return; }
  const load = upload ? () => readFile(join(uploadDir, `${upload}.webp`)) : () => download(url!);
  const source = upload ? `upload:${upload}` : url!.href;

  const format = /image\/webp/.test(String(req.headers.accept ?? '')) ? 'webp' : 'jpeg';
  const key = createHash('sha256').update(`${source}|${width}|${format}`).digest('hex');
  const file = join(cacheDir, `${key}.${format}`);
  const headers = { 'Content-Type': `image/${format}`, 'Cache-Control': 'public, max-age=31536000, immutable', Vary: 'Accept', 'Cross-Origin-Resource-Policy': 'cross-origin', 'X-Content-Type-Options': 'nosniff' };
  try {
    let body: Buffer;
    try {
      body = await readFile(file);
    } catch {
      let job = inflight.get(key);
      if (!job) {
        job = render(load, width, format, file).finally(() => inflight.delete(key));
        inflight.set(key, job);
      }
      body = await job;
    }
    res.writeHead(200, { ...headers, 'Content-Length': body.length }).end(req.method === 'HEAD' ? undefined : body);
  } catch (err) {
    log('warn', 'image proxy served a placeholder', { host: url?.hostname ?? 'upload', error: String((err as Error)?.message ?? err) });
    const tile = await placeholder();
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': tile.length, 'Cache-Control': 'public, max-age=120', 'X-Content-Type-Options': 'nosniff' }).end(req.method === 'HEAD' ? undefined : tile);
  }
}

/**
 * POST /v1/me/photos (raw image body). Normalises an owner's photo once: EXIF rotation applied, metadata
 * (GPS included) stripped, at most 1600 px, WebP. Returns the path the listing stores: /v1/img/u/<id>.
 */
export async function acceptUpload(body: Buffer): Promise<string> {
  const meta = await sharp(body, { failOn: 'error', limitInputPixels: 50_000_000 }).metadata().catch(() => null);
  if (!meta?.format || !['jpeg', 'png', 'webp', 'heif', 'avif', 'gif', 'tiff'].includes(meta.format)) throw new Error('not an image');
  const out = await slot(() => sharp(body, { failOn: 'none', limitInputPixels: 50_000_000 }).rotate()
    .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).webp({ quality: 80, effort: 4 }).toBuffer());
  const id = randomBytes(16).toString('hex');
  await mkdir(uploadDir, { recursive: true });
  const file = join(uploadDir, `${id}.webp`);
  await writeFile(`${file}.tmp`, out);
  await rename(`${file}.tmp`, file);
  return `/v1/img/u/${id}`;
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
