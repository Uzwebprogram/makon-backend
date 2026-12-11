import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findRoute } from '../src/routes.ts';

test('admin routes need a staff (Keycloak) token, client routes a client token', () => {
  assert.equal(findRoute('/v1/admin/listings')?.auth, 'staff');
  assert.equal(findRoute('/v1/admin/staff/abc/roles')?.auth, 'staff');
  assert.equal(findRoute('/v1/admin/audit/radar')?.upstream, 'radar');
  assert.equal(findRoute('/v1/me/requests')?.auth, 'client');
  assert.equal(findRoute('/v1/me/favorites/5')?.upstream, 'listings');
  assert.equal(findRoute('/v1/listings')?.auth, 'client');
  assert.equal(findRoute('/v1/listings/12')?.auth, 'client');
  assert.equal(findRoute('/v1/districts')?.auth, 'none');
  assert.equal(findRoute('/v1/districts/prices')?.auth, 'client');
  assert.equal(findRoute('/v1/listings/pins')?.auth, 'client');
  // the public price map: aggregates only, no token; nothing else under /v1/public
  assert.equal(findRoute('/v1/public/hex-prices')?.auth, 'none');
  assert.equal(findRoute('/v1/public/listings'), undefined);
  assert.equal(findRoute('/v1/auth/telegram')?.auth, 'none');
  assert.equal(findRoute('/v1/telegram/webhook')?.upstream, 'bot');
});

test('unknown and internal paths are not exposed', () => {
  assert.equal(findRoute('/internal/v1/ingest'), undefined);
  assert.equal(findRoute('/v1/admin/../internal'), undefined);
  assert.equal(findRoute('/v1/unknown'), undefined);
});

test('own listings and registration routes need a client token', () => {
  assert.equal(findRoute('/v1/me/register')?.auth, 'client');
  assert.equal(findRoute('/v1/me/listings')?.upstream, 'listings');
  assert.equal(findRoute('/v1/me/listings/12/confirm')?.auth, 'client');
  assert.equal(findRoute('/v1/admin/moderation')?.auth, 'staff');
});

test('cabinet sign-in is public, cabinet data needs a client token', () => {
  for (const p of ['start', 'verify', 'poll', 'telegram', 'webapp', 'handoff', 'refresh', 'logout', 'config']) assert.equal(findRoute('/v1/auth/web/' + p)?.auth, 'none');
  assert.equal(findRoute('/v1/auth/web/other'), undefined);
  assert.equal(findRoute('/v1/me/sessions/0193')?.auth, 'client');
  assert.equal(findRoute('/v1/me/web-handoff')?.upstream, 'accounts');
  assert.equal(findRoute('/v1/me/agency/members')?.upstream, 'accounts');
  assert.equal(findRoute('/v1/me/listings/stats')?.upstream, 'listings');
  assert.equal(findRoute('/v1/agency/listings')?.auth, 'client');
  assert.equal(findRoute('/v1/agency/stats')?.upstream, 'listings');
});
