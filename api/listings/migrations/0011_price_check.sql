-- Price check for collected listings. Room shares priced per person are marked `shared` (published, kept out
-- of the market price); other suspiciously cheap collected listings wait hidden for a moderator.
ALTER TABLE listings.listing ADD COLUMN shared boolean NOT NULL DEFAULT false;
ALTER TABLE listings.listing ADD COLUMN shared_checked_at timestamptz;
ALTER TABLE listings.listing ADD COLUMN price_check text CHECK (price_check IN ('pending', 'approved', 'rejected'));
CREATE INDEX listing_price_check_idx ON listings.listing (price_check) WHERE price_check = 'pending';
