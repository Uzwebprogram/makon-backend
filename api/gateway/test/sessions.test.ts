import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SessionCheck } from '../src/sessions.ts';

test('session check: answers are cached for the TTL, dead ones too', async () => {
  const asked: string[] = [];
  const state = new Map([['s1', true], ['s2', false]]);
  const c = new SessionCheck(async sid => { asked.push(sid); return state.get(sid) ?? false; }, 15_000);
  assert.equal(await c.alive('s1', 'a', 1000), true);
  assert.equal(await c.alive('s2', 'a', 1000), false);
  state.set('s1', false);
  assert.equal(await c.alive('s1', 'a', 10_000), true, 'still cached');
  assert.equal(await c.alive('s2', 'a', 10_000), false);
  assert.deepEqual(asked, ['s1', 's2']);
  assert.equal(await c.alive('s1', 'a', 16_001), false, 'asked again after the TTL');
  assert.deepEqual(asked, ['s1', 's2', 's1']);
});

test('session check: revoking through the gateway drops the account\'s cached answers', async () => {
  let alive = true;
  const c = new SessionCheck(async () => alive, 15_000);
  assert.equal(await c.alive('s1', 'acc', 0), true);
  await c.alive('s9', 'other', 0);
  alive = false;
  c.forgetAccount('acc');
  assert.equal(await c.alive('s1', 'acc', 1), false);
  assert.equal(await c.alive('s9', 'other', 1), true, 'another account keeps its cached answer');
});

test('session check: accounts down → the last answer is used, without one it throws', async () => {
  let up = true;
  const c = new SessionCheck(async () => { if (!up) throw new Error('down'); return true; }, 1000);
  assert.equal(await c.alive('s1', 'a', 0), true);
  up = false;
  assert.equal(await c.alive('s1', 'a', 60_000), true);
  await assert.rejects(c.alive('s2', 'a', 60_000), /down/);
});
