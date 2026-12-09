-- Отбор лучших: site ads (OLX, joymee, johny) first land here as candidates. A selection pass compares
-- prices across all sites, scores each ad and puts only the best into the catalogue. When the same flat
-- is on several sites, only the best copy is kept; the other copies keep no data (just the ad id, so the
-- next run does not look at them again).
ALTER TABLE listings.post DROP CONSTRAINT IF EXISTS post_source_check;
ALTER TABLE listings.post ADD CONSTRAINT post_source_check CHECK (source IN ('telegram', 'olx', 'joymee', 'johny'));

CREATE TABLE listings.candidate (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source text NOT NULL CHECK (source IN ('olx', 'joymee', 'johny')),
  message_id bigint NOT NULL,
  url text,
  payload jsonb,
  views int,
  rooms smallint,
  district_id smallint,
  area numeric(7,1),
  floor smallint,
  price_usd int,
  phone_hash text,
  photos smallint NOT NULL DEFAULT 0,
  owner_kind text,
  posted_at timestamptz,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'published', 'duplicate', 'rejected')),
  score smallint,
  market_usd int,
  delta_pct smallint,
  reason text,
  listing_id bigint,
  dup_of bigint REFERENCES listings.candidate (id) ON DELETE SET NULL,
  dup_count int NOT NULL DEFAULT 0,
  dup_sources text[] NOT NULL DEFAULT '{}',
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source, message_id)
);
CREATE INDEX candidate_status_idx ON listings.candidate (status, created_at DESC);
CREATE INDEX candidate_match_idx ON listings.candidate (rooms, district_id) WHERE status IN ('pending', 'published');

CREATE TABLE listings.selection_settings (
  id int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  enabled boolean NOT NULL DEFAULT true,
  min_score int NOT NULL DEFAULT 45 CHECK (min_score BETWEEN 0 AND 100),
  max_over_pct int NOT NULL DEFAULT 25 CHECK (max_over_pct BETWEEN 0 AND 300),
  max_under_pct int NOT NULL DEFAULT 55 CHECK (max_under_pct BETWEEN 10 AND 95),
  min_photos int NOT NULL DEFAULT 1 CHECK (min_photos BETWEEN 0 AND 10),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text
);
INSERT INTO listings.selection_settings (id) VALUES (1);
