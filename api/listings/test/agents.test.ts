import assert from 'node:assert/strict';
import { test } from 'node:test';
import { maskContacts } from '../src/agents.ts';

test('maskContacts hides phones, handles and links in a realtor text', () => {
  const t = 'Сдаётся 2-комн. Звоните +998 90 123 45 67 или 93-555-12-34, пишите @rieltor_aziz, t.me/aziz_flats, https://olx.uz/d/abc. 3 этаж, 65 м²';
  const m = maskContacts(t)!;
  assert.ok(!/\d{3}[\s-]?\d{2}[\s-]?\d{2}/.test(m), m);
  assert.ok(!m.includes('@rieltor'));
  assert.ok(!m.includes('t.me') && !m.includes('olx.uz'));
  assert.ok(m.includes('3 этаж, 65 м²'));
  assert.equal(maskContacts(null), null);
});
