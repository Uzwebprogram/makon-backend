import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowedUrl } from '../src/img.ts';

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
  assert.equal(allowedUrl('https://localhost/a.jpg'), null);
  assert.equal(allowedUrl(null), null);
});
