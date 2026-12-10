-- Clients only see flats with photos: Telegram posts with no photo stay hidden ('no_photo') until a repost
-- brings photos. Own listings (author_id) and site ads (selection checks photos) are not touched.
UPDATE listings.listing l SET status = 'hidden', hidden_reason = 'no_photo', updated_at = now()
 WHERE l.status = 'active' AND cardinality(l.photos) = 0 AND l.author_id IS NULL
   AND EXISTS (SELECT 1 FROM listings.post p WHERE p.listing_id = l.id AND p.source = 'telegram');

-- Telegram duplicate suggestions are now scored (dedup.ts). Open suggestions the score would never make
-- go away: prices more than 25% apart, or nothing but rooms + district in common.
DELETE FROM listings.duplicate_candidate dc
 USING listings.listing a, listings.listing b
 WHERE dc.status = 'open' AND a.id = dc.listing_a AND b.id = dc.listing_b
   AND (abs(a.price_usd - b.price_usd)::numeric / greatest(a.price_usd, b.price_usd, 1) > 0.25
        OR ((a.area IS NULL OR b.area IS NULL) AND (a.floor IS NULL OR b.floor IS NULL)));
