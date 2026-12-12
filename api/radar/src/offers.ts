import { Fail } from '../../lib/errors.ts';
import { int, intList, only, str } from '../../lib/valid.ts';

/**
 * An owner or realtor answers a client's request with several of their own flats at once (cabinet: tick the
 * flats, add an optional note, «Отправить»). Each flat becomes its own offer, exactly like Kalito's own picks,
 * so the client sees the same card for each; one Telegram post tells the client about all of them.
 */
export const OFFER_BATCH_MAX = 5;

/** Body: listing_id (older clients) and/or listing_ids, plus an optional message; a message alone is an offer too. */
export function offerInput(b: Record<string, unknown>): { listingIds: number[]; message?: string } {
  only(b, ['listing_id', 'listing_ids', 'message']);
  const one = int(b, 'listing_id', { min: 1, optional: true });
  const many = intList(b, 'listing_ids', { min: 1, optional: true }) ?? [];
  const listingIds = [...new Set([...(one ? [one] : []), ...many])];
  if (listingIds.length > OFFER_BATCH_MAX) throw new Fail('VALIDATION_ERROR', { field: 'listing_ids', reason: 'too_many', max: OFFER_BATCH_MAX });
  const message = str(b, 'message', { max: 500, optional: true })?.trim() || undefined;
  if (!listingIds.length && !message) throw new Fail('VALIDATION_ERROR', { field: 'listing_id', reason: 'required' });
  return { listingIds, ...(message ? { message } : {}) };
}

/**
 * Which picked flats go out. Flats this sender already offered for the request are skipped (all of them
 * skipped is a conflict); the quota left today must cover every new offer, so a batch never goes out half.
 */
export function planBatch(listingIds: number[], already: number[], used: number, limit: number, kind: string): { send: number[]; skipped: number[] } {
  const skipped = listingIds.filter(id => already.includes(id));
  const send = listingIds.filter(id => !already.includes(id));
  if (listingIds.length && !send.length) throw new Fail('ALREADY_EXISTS', { field: 'listing_ids', reason: 'already_offered' });
  const need = Math.max(send.length, 1);
  if (used + need > limit) throw new Fail('OFFER_QUOTA_EXCEEDED', { kind, limit, left: Math.max(0, limit - used) });
  return { send, skipped };
}
