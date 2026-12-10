-- Four more listing sites (uybor, realt24, myijara, realting) and smarter duplicate search.
-- A candidate is now compared with what is already taken by a score built from evidence (same phone,
-- same text on another site, nearby point, area, floor, building height, price). A high score is a
-- duplicate; a middle score is a 'suspect' that waits for staff ("Это дубль" / "Разные квартиры").
ALTER TABLE listings.post DROP CONSTRAINT IF EXISTS post_source_check;
ALTER TABLE listings.post ADD CONSTRAINT post_source_check
  CHECK (source IN ('telegram', 'olx', 'joymee', 'johny', 'uybor', 'realt24', 'myijara', 'realting'));
ALTER TABLE listings.candidate DROP CONSTRAINT IF EXISTS candidate_source_check;
ALTER TABLE listings.candidate ADD CONSTRAINT candidate_source_check
  CHECK (source IN ('olx', 'joymee', 'johny', 'uybor', 'realt24', 'myijara', 'realting'));
ALTER TABLE listings.candidate DROP CONSTRAINT IF EXISTS candidate_status_check;
ALTER TABLE listings.candidate ADD CONSTRAINT candidate_status_check
  CHECK (status IN ('pending', 'published', 'duplicate', 'rejected', 'suspect'));

ALTER TABLE listings.candidate
  ADD COLUMN floors smallint,
  ADD COLUMN lat double precision,
  ADD COLUMN lng double precision,
  -- 64-bit simhash of the ad text: the same text reposted on another site is a few bits away
  ADD COLUMN text_hash bigint,
  ADD COLUMN dup_score smallint,
  ADD COLUMN dup_reasons text[] NOT NULL DEFAULT '{}',
  -- staff said "Разные квартиры": that match ('l<listing id>' / 'c<candidate id>') is not offered again
  ADD COLUMN dup_dismissed text[] NOT NULL DEFAULT '{}';

UPDATE listings.candidate SET floors = (payload->>'floors')::smallint, lat = (payload->>'lat')::double precision, lng = (payload->>'lng')::double precision
  WHERE payload IS NOT NULL;
CREATE INDEX candidate_suspect_idx ON listings.candidate (created_at DESC) WHERE status = 'suspect';
