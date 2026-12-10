import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.INTERNAL_TOKEN ??= 'test-internal-token-for-photo-seal';
const { clientPhoto, openPhoto, sealPhoto } = await import('../../lib/imgtoken.ts');
const { allowedUrl } = await import('../src/img.ts');

test('image proxy fetches only https photos on allowlisted hosts', () => {
  assert.ok(allowedUrl('https://frankfurt.apollo.olxcdn.com/v1/files/abc/image;s=1000x700'));
  assert.ok(allowedUrl('https://cdn.joymeemedia.uz/a.jpg'));
  assert.ok(allowedUrl('https://cdn4.telesco.pe/file/x.jpg'));
  assert.equal(allowedUrl('http://cdn.joymeemedia.uz/a.jpg'), null);
  assert.equal(allowedUrl('https://evil-joymeemedia.uz/a.jpg'), null);
  assert.equal(allowedUrl('https://joymeemedia.uz.evil.com/a.jpg'), null);
  assert.equal(allowedUrl('https://user:pw@cdn.joymeemedia.uz/a.jpg'), null);
  assert.equal(allowedUrl('https://cdn.joymeemedia.uz:8443/a.jpg'), null);
  assert.equal(allowedUrl('https://127.0.0.1/a.jpg'), null);
  assert.equal(allowedUrl(null), null);
});

test('clients get opaque photo paths that hide the source', () => {
  const src = 'https://frankfurt.apollo.olxcdn.com/v1/files/abc/image;s=1000x700';
  const path = clientPhoto(src)!;
  assert.match(path, /^\/v1\/img\/[A-Za-z0-9_-]+$/);
  assert.ok(!/olx|apollo/i.test(path));
  assert.equal(clientPhoto(src), path, 'same photo, same token (cacheable)');
  assert.equal(openPhoto(path.slice(8)), src);
  assert.equal(clientPhoto('/demo/a.jpg'), '/demo/a.jpg');
  assert.equal(clientPhoto(null), null);
  const t = sealPhoto(src);
  const bad = t.slice(0, 20) + (t[20] === 'A' ? 'B' : 'A') + t.slice(21);
  assert.equal(openPhoto(bad), null, 'tampered token is refused');
  assert.equal(openPhoto('not-a-token'), null);
});

test('photos sent without a content-type are recognised by their bytes', async () => {
  const { looksLikeImage } = await import('../src/img.ts');
  const sharp = (await import('sharp')).default;
  const jpeg = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#000' } }).jpeg().toBuffer();
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#000' } }).png().toBuffer();
  const webp = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#000' } }).webp().toBuffer();
  assert.ok(looksLikeImage(jpeg) && looksLikeImage(png) && looksLikeImage(webp));
  assert.equal(looksLikeImage(Buffer.from('<!doctype html><html>nope</html>')), false);
  assert.equal(looksLikeImage(Buffer.alloc(3)), false);
});
