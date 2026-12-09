-- Listings posted in the mini-app by registered owners and realtors (TZ: «Свои объявления»).
-- They start hidden and wait for a moderator; the author confirms every few days that the flat is still free.
ALTER TABLE listings.listing ADD COLUMN author_id uuid;
ALTER TABLE listings.listing ADD COLUMN moderation text CHECK (moderation IN ('pending', 'approved', 'rejected'));
ALTER TABLE listings.listing ADD COLUMN moderation_note text;
ALTER TABLE listings.listing ADD COLUMN confirmed_at timestamptz;
CREATE INDEX listing_author_idx ON listings.listing (author_id, created_at DESC) WHERE author_id IS NOT NULL;
CREATE INDEX listing_moderation_idx ON listings.listing (created_at) WHERE moderation = 'pending';
