-- Listings now also come from sites (OLX.uz, joymee.uz), not only Telegram channels.
-- post.channel holds the site host ('olx.uz') and message_id the site's ad id; url links to the original ad.
ALTER TABLE listings.post ADD COLUMN url text;
ALTER TABLE listings.post ADD COLUMN source text NOT NULL DEFAULT 'telegram' CHECK (source IN ('telegram', 'olx', 'joymee'));
CREATE INDEX post_source_idx ON listings.post (source, posted_at DESC);
