import assert from 'node:assert/strict';
import { test } from 'node:test';
import { variantsOf } from '../src/growth.ts';

const reason = (fn: () => unknown) => { try { fn(); } catch (e: any) { return `${e.details?.field}:${e.details?.reason}`; } return 'ok'; };

test('A/B variants: shares must add up to 100%', () => {
  assert.equal(variantsOf([{ key: 'a', name: 'A', weight: 50 }, { key: 'b', name: 'B', weight: 50 }]).length, 2);
  assert.equal(variantsOf([{ key: 'a', name: 'A', weight: 34 }, { key: 'b', name: 'B', weight: 33 }, { key: 'c', name: 'C', weight: 33 }]).length, 3);
  assert.equal(reason(() => variantsOf([{ key: 'a', name: 'A', weight: 50 }, { key: 'b', name: 'B', weight: 60 }])), 'variants:weights_sum_100');
  assert.equal(reason(() => variantsOf([{ key: 'a', name: 'A', weight: 50 }, { key: 'a', name: 'B', weight: 50 }])), 'variants:duplicate_key');
});
