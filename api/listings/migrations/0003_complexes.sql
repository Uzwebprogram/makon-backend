-- Residential complexes (ЖК) and developers. Listings are linked by name/alias found in the post text.
CREATE TABLE listings.complex (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL,
  developer text NOT NULL DEFAULT '',
  district_id smallint REFERENCES listings.district (id),
  address text,
  lat double precision,
  lng double precision,
  stage text NOT NULL DEFAULT 'building' CHECK (stage IN ('project', 'pit', 'building', 'done')),
  completion text,
  floors smallint CHECK (floors IS NULL OR floors BETWEEN 1 AND 100),
  flats_total int CHECK (flats_total IS NULL OR flats_total >= 0),
  price_m2_usd int CHECK (price_m2_usd IS NULL OR price_m2_usd > 0),
  aliases text[] NOT NULL DEFAULT '{}',
  photo text,
  website text,
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'partner', 'import')),
  partner boolean NOT NULL DEFAULT false,
  note text,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX complex_name_idx ON listings.complex (lower(name));
ALTER TABLE listings.listing ADD COLUMN complex_id bigint REFERENCES listings.complex (id);
CREATE INDEX listing_complex_idx ON listings.listing (complex_id) WHERE complex_id IS NOT NULL;
