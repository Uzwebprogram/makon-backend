import { Fail } from '../../lib/errors.ts';

/**
 * The exact point an owner or realtor puts on the map for their own listing (cabinet «Адрес на карте»).
 * Tashkent and the ring around it: a pin outside is a slip of the finger, not an address.
 */
export const PIN_BOX = { s: 41.1, n: 41.55, w: 69.0, e: 69.6 } as const;

const bad = (field: string, reason = 'invalid'): never => { throw new Fail('VALIDATION_ERROR', { field, reason }); };
const round6 = (x: number) => Math.round(x * 1e6) / 1e6;

/**
 * lat and lng come together or not at all; null clears the point. On an edit (partial) a body without
 * either keeps the stored point. Returns the columns to write.
 */
export function pinFields(b: Record<string, unknown>, partial: boolean): { lat?: number | null; lng?: number | null } {
  if (partial && !('lat' in b) && !('lng' in b)) return {};
  const lat = b.lat ?? null, lng = b.lng ?? null;
  if (lat === null && lng === null) return { lat: null, lng: null };
  if (lat === null) return bad('lat', 'required');
  if (lng === null) return bad('lng', 'required');
  if (typeof lat !== 'number' || !Number.isFinite(lat)) return bad('lat');
  if (typeof lng !== 'number' || !Number.isFinite(lng)) return bad('lng');
  if (lat < PIN_BOX.s || lat > PIN_BOX.n) return bad('lat', 'out_of_range');
  if (lng < PIN_BOX.w || lng > PIN_BOX.e) return bad('lng', 'out_of_range');
  return { lat: round6(lat), lng: round6(lng) };
}
