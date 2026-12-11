-- Robot voice v2: speech is cached as short reusable phrases. Fixed lines are pinned (kept for good); phrases that
-- name a particular flat (price, place) are linked to the listing and removed when it stops being active.
-- Old whole-sentence rows are no longer used: removed. The first test calls were booked at list price although
-- they were within the free 500K characters: set to $0.
DELETE FROM operations.tts_cache;
ALTER TABLE operations.tts_cache ADD COLUMN pinned boolean NOT NULL DEFAULT false;
ALTER TABLE operations.tts_cache ADD COLUMN text text;
CREATE TABLE operations.tts_listing (
  key text NOT NULL REFERENCES operations.tts_cache (key) ON DELETE CASCADE,
  listing_id bigint NOT NULL,
  PRIMARY KEY (key, listing_id)
);
CREATE INDEX tts_listing_listing ON operations.tts_listing (listing_id);
UPDATE operations.ai_usage SET cost_usd = 0 WHERE feature = 'tts';
