import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkSetting } from '../src/settings.ts';

const reason = (fn: () => unknown) => { try { fn(); } catch (e: any) { return `${e.details?.field}:${e.details?.reason}`; } return 'ok'; };

test('digest hours: whole hours 0–23, no repeats, sorted', () => {
  assert.deepEqual(checkSetting('radar', { max_active_requests: 3, digest_hours: [19, 9] }), { max_active_requests: 3, digest_hours: [9, 19] });
  assert.equal(reason(() => checkSetting('radar', { digest_hours: [99] })), 'digest_hours:hours_0_23');
  assert.equal(reason(() => checkSetting('radar', { digest_hours: [9.5] })), 'digest_hours:hours_0_23');
  assert.equal(reason(() => checkSetting('radar', { digest_hours: ['abc'] })), 'digest_hours:hours_0_23');
  assert.equal(reason(() => checkSetting('radar', { digest_hours: [] })), 'digest_hours:hours_0_23');
  assert.equal(reason(() => checkSetting('radar', { digest_hours: [9, 9] })), 'digest_hours:duplicate');
});

test('numbers stay in range', () => {
  assert.equal(reason(() => checkSetting('radar', { max_active_requests: 0 })), 'max_active_requests:out_of_range');
  assert.equal(reason(() => checkSetting('quota', { owner: 2.5 })), 'owner:invalid');
  assert.equal(reason(() => checkSetting('market', { good_pct: 150 })), 'good_pct:out_of_range');
  assert.equal(reason(() => checkSetting('privacy', { phone_retention_days: '90' })), 'phone_retention_days:invalid');
  assert.equal(reason(() => checkSetting('privacy', [])), 'value:invalid');
  assert.deepEqual(checkSetting('market', { good_pct: 10, warn_pct: 30, min_sample: 3, radius_km: 2 }), { good_pct: 10, warn_pct: 30, min_sample: 3, radius_km: 2 });
});
