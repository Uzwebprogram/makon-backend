import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aggregate, GRID, hexCentre, hexOf, parseFilter, type Flat } from '../src/publicmap.ts';

test('a hexagon centre maps back to its own hexagon, and points near it stay there', () => {
  for (const [q, r] of [[0, 0], [3, -2], [-7, 5], [12, 9], [-15, -11]]) {
    const [lat, lng] = hexCentre(q, r);
    assert.deepEqual(hexOf(lat, lng), [q, r]);
    // ~250 m away in any direction: still inside (inner radius is ~346 m)
    for (let a = 0; a < 360; a += 45) {
      const dLat = (0.25 * Math.sin(a * Math.PI / 180)) / 110.57;
      const dLng = (0.25 * Math.cos(a * Math.PI / 180)) / (Math.cos(GRID.lat0 * Math.PI / 180) * 111.32);
      assert.deepEqual(hexOf(lat + dLat, lng + dLng), [q, r]);
    }
  }
});

test('hexagons are about 700 m across', () => {
  const [a1, b1] = hexCentre(0, 0), [a2, b2] = hexCentre(1, 0);
  const km = Math.hypot((a2 - a1) * 110.57, (b2 - b1) * Math.cos(GRID.lat0 * Math.PI / 180) * 111.32);
  assert.ok(km > 0.66 && km < 0.72, String(km));
});

const [cLat, cLng] = hexCentre(2, 3);
const flat = (price: number, o: Partial<Flat> = {}): Flat => ({ price, rooms: 2, owner: false, district: 4, lat: cLat, lng: cLng, ...o });

test('only hexagons and districts with enough flats come out, with their median', () => {
  const flats = [400, 500, 600, 700, 800].map(p => flat(p));
  flats.push(flat(300, { lat: 41.35, lng: 69.3 }), flat(350, { lat: 41.35, lng: 69.3 })); // a lone pair elsewhere
  flats.push(flat(900, { lat: null, lng: null })); // no point: district only
  const out = aggregate(flats, { rooms: 0, owners: false }, 5);
  assert.equal(out.cells.length, 1);
  assert.deepEqual([out.cells[0].q, out.cells[0].r, out.cells[0].count, out.cells[0].median_usd], [2, 3, 5, 600]);
  assert.equal(out.districts.length, 1);
  assert.equal(out.districts[0].count, 8);
  assert.equal(out.total, 8);
  // nothing that identifies a flat
  assert.deepEqual(Object.keys(out.cells[0]).sort(), ['count', 'lat', 'lng', 'median_usd', 'p25_usd', 'p75_usd', 'q', 'r']);
});

test('filters: rooms (4 means 4 and more) and owners only', () => {
  const flats = [flat(500, { rooms: 1 }), flat(900, { rooms: 4 }), flat(1200, { rooms: 5 }), flat(700, { rooms: 2, owner: true })];
  assert.equal(aggregate(flats, { rooms: 4, owners: false }, 1).total, 2);
  assert.equal(aggregate(flats, { rooms: 1, owners: false }, 1).total, 1);
  assert.equal(aggregate(flats, { rooms: 0, owners: true }, 1).total, 1);
  assert.equal(aggregate(flats, { rooms: 0, owners: false }, 5).city, null);
});

test('points outside Tashkent are ignored for hexagons', () => {
  const flats = [1, 2, 3, 4, 5].map(i => flat(500 + i, { lat: 40.1, lng: 65 }));
  assert.equal(aggregate(flats, { rooms: 0, owners: false }, 5).cells.length, 0);
});

test('filter parsing accepts only the known values', () => {
  assert.deepEqual(parseFilter(new URLSearchParams('')), { rooms: 0, owners: false });
  assert.deepEqual(parseFilter(new URLSearchParams('rooms=3&owners=1')), { rooms: 3, owners: true });
  assert.throws(() => parseFilter(new URLSearchParams('rooms=7')));
  assert.throws(() => parseFilter(new URLSearchParams('owners=yes')));
});
