-- A client's saved search ("Мой Радар"). Matching listings are pushed to Telegram; owners and
-- realtors can answer it with offers ("встречный подбор"). Contacts open only after "Интересно".
CREATE TABLE radar.request (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL,
  deal text NOT NULL DEFAULT 'rent' CHECK (deal IN ('rent', 'sale')),
  district_ids smallint[] NOT NULL DEFAULT '{}',
  rooms smallint[] NOT NULL DEFAULT '{}',
  price_min int CHECK (price_min IS NULL OR price_min >= 0),
  price_max int CHECK (price_max IS NULL OR price_max > 0),
  move_in date,
  household text CHECK (household IS NULL OR household IN ('family', 'single', 'couple', 'students')),
  owners_only boolean NOT NULL DEFAULT false,
  raw_text text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'closed')),
  close_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX request_account_idx ON radar.request (account_id, created_at DESC);
CREATE INDEX request_active_idx ON radar.request (status) WHERE status = 'active';

CREATE TABLE radar.match (
  request_id uuid NOT NULL REFERENCES radar.request (id),
  listing_id bigint NOT NULL,
  snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  seen_at timestamptz,
  notified_at timestamptz,
  PRIMARY KEY (request_id, listing_id)
);
CREATE INDEX match_created_idx ON radar.match (created_at DESC);

CREATE TABLE radar.offer (
  id uuid PRIMARY KEY,
  request_id uuid NOT NULL REFERENCES radar.request (id),
  from_account_id uuid NOT NULL,
  from_kind text NOT NULL CHECK (from_kind IN ('owner', 'realtor_paid', 'realtor_free')),
  listing_id bigint,
  listing_snapshot jsonb,
  message text,
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'seen', 'open', 'declined')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (request_id, from_account_id, listing_id)
);
CREATE INDEX offer_request_idx ON radar.offer (request_id, created_at DESC);
CREATE INDEX offer_from_idx ON radar.offer (from_account_id, created_at DESC);

CREATE TABLE radar.inbox (
  event_id uuid PRIMARY KEY,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE radar.outbox (
  id uuid PRIMARY KEY,
  topic text NOT NULL,
  payload jsonb NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  next_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbox_pending_idx ON radar.outbox (next_at) WHERE sent_at IS NULL;

CREATE TABLE radar.audit_log (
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
CREATE INDEX audit_created_idx ON radar.audit_log (created_at DESC);
