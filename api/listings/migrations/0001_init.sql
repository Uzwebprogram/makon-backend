CREATE TABLE listings.district (
  id smallint PRIMARY KEY,
  slug text NOT NULL UNIQUE,
  name_uz text NOT NULL,
  name_ru text NOT NULL,
  name_en text NOT NULL,
  -- spellings seen in posts (uz latin/cyrillic, ru), used by the query parser and the pipeline
  aliases text[] NOT NULL DEFAULT '{}',
  lat double precision,
  lng double precision,
  active boolean NOT NULL DEFAULT true
);

-- One listing = one flat. Reposts of the same flat in other channels become extra rows in post.
CREATE TABLE listings.listing (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'hidden', 'archived')),
  deal text NOT NULL DEFAULT 'rent' CHECK (deal IN ('rent', 'sale')),
  rooms smallint NOT NULL CHECK (rooms BETWEEN 0 AND 10),
  area numeric(6,1) CHECK (area IS NULL OR area BETWEEN 5 AND 2000),
  floor smallint CHECK (floor IS NULL OR floor BETWEEN -2 AND 100),
  floors smallint CHECK (floors IS NULL OR floors BETWEEN 1 AND 100),
  price_usd int NOT NULL CHECK (price_usd > 0),
  district_id smallint REFERENCES listings.district (id),
  landmark text,
  lat double precision,
  lng double precision,
  owner_kind text NOT NULL DEFAULT 'unknown' CHECK (owner_kind IN ('verified', 'owner', 'realtor', 'unknown')),
  commission_pct smallint CHECK (commission_pct IS NULL OR commission_pct BETWEEN 0 AND 100),
  description text NOT NULL DEFAULT '',
  photos text[] NOT NULL DEFAULT '{}',
  contact_phone text,
  contact_tg text,
  phone_hash text,
  market_price_usd int,
  market_delta_pct smallint,
  market_sample int NOT NULL DEFAULT 0,
  suspicious boolean NOT NULL DEFAULT false,
  hidden_reason text,
  views int NOT NULL DEFAULT 0,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX listing_feed_idx ON listings.listing (status, first_seen_at DESC, id DESC);
CREATE INDEX listing_match_idx ON listings.listing (district_id, rooms, status);
CREATE INDEX listing_phone_idx ON listings.listing (phone_hash) WHERE phone_hash IS NOT NULL;

CREATE TABLE listings.post (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  listing_id bigint NOT NULL REFERENCES listings.listing (id),
  channel text NOT NULL,
  message_id bigint NOT NULL,
  posted_at timestamptz NOT NULL,
  text text NOT NULL,
  price_usd int,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (channel, message_id)
);
CREATE INDEX post_listing_idx ON listings.post (listing_id, posted_at DESC);

CREATE TABLE listings.duplicate_candidate (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  listing_a bigint NOT NULL REFERENCES listings.listing (id),
  listing_b bigint NOT NULL REFERENCES listings.listing (id),
  score numeric(3,2) NOT NULL,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'merged', 'distinct')),
  resolved_by text,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (listing_a, listing_b),
  CHECK (listing_a < listing_b)
);

CREATE TABLE listings.report (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  listing_id bigint NOT NULL REFERENCES listings.listing (id),
  account_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('realtor', 'same', 'scam', 'rented', 'wrong', 'other')),
  comment text,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'rejected')),
  resolved_by text,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (listing_id, account_id, kind)
);
CREATE INDEX report_open_idx ON listings.report (status, created_at DESC);

CREATE TABLE listings.favorite (
  account_id uuid NOT NULL,
  listing_id bigint NOT NULL REFERENCES listings.listing (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, listing_id)
);

CREATE TABLE listings.contact_reveal (
  account_id uuid NOT NULL,
  listing_id bigint NOT NULL REFERENCES listings.listing (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, listing_id)
);

CREATE TABLE listings.outbox (
  id uuid PRIMARY KEY,
  topic text NOT NULL,
  payload jsonb NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  next_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbox_pending_idx ON listings.outbox (next_at) WHERE sent_at IS NULL;

CREATE TABLE listings.audit_log (
  id uuid PRIMARY KEY,
  actor_id text NOT NULL,
  actor_name text,
  action text NOT NULL,
  object_type text NOT NULL,
  object_id text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}',
  request_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_created_idx ON listings.audit_log (created_at DESC);
