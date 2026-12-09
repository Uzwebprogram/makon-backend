-- Site parsers (OLX.uz, joymee.uz): configuration, schedule, run log and what every run did with each ad.
-- The Python worker (ai/pipeline/pipeline/parsers) reads this through /internal/v1/parsers*.
CREATE TABLE operations.parser (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  site text NOT NULL UNIQUE CHECK (site IN ('olx', 'joymee')),
  title text NOT NULL,
  base_url text NOT NULL,
  -- site-specific filters (category, region, deal); edited in code, shown in the admin panel
  config jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  interval_minutes int NOT NULL DEFAULT 60 CHECK (interval_minutes BETWEEN 10 AND 1440),
  max_pages int NOT NULL DEFAULT 5 CHECK (max_pages BETWEEN 1 AND 20),
  delay_ms int NOT NULL DEFAULT 2500 CHECK (delay_ms BETWEEN 1000 AND 30000),
  run_requested_at timestamptz,
  run_requested_by text,
  stop_requested_at timestamptz,
  -- incremental cursor kept by the worker (newest ad time already processed)
  state jsonb NOT NULL DEFAULT '{}',
  last_run_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE operations.parser_run (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  parser_id bigint NOT NULL REFERENCES operations.parser (id),
  trigger text NOT NULL DEFAULT 'schedule' CHECK (trigger IN ('schedule', 'manual')),
  started_by text,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'partial', 'failed', 'stopped')),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  heartbeat_at timestamptz NOT NULL DEFAULT now(),
  pages int NOT NULL DEFAULT 0,
  requests int NOT NULL DEFAULT 0,
  found int NOT NULL DEFAULT 0,
  created int NOT NULL DEFAULT 0,
  reposts int NOT NULL DEFAULT 0,
  updated int NOT NULL DEFAULT 0,
  skipped int NOT NULL DEFAULT 0,
  failed int NOT NULL DEFAULT 0,
  error_sample text,
  errors jsonb NOT NULL DEFAULT '[]'
);
CREATE INDEX parser_run_parser_idx ON operations.parser_run (parser_id, started_at DESC);
CREATE INDEX parser_run_started_idx ON operations.parser_run (started_at DESC);

-- One row per ad a run looked at (kept 30 days): the admin sees where each listing came from.
CREATE TABLE operations.parser_item (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id bigint NOT NULL REFERENCES operations.parser_run (id) ON DELETE CASCADE,
  external_id text NOT NULL,
  url text,
  title text,
  outcome text NOT NULL CHECK (outcome IN ('created', 'repost', 'updated', 'skipped', 'failed')),
  reason text,
  listing_id bigint,
  price_usd int,
  rooms smallint,
  district_id smallint,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX parser_item_run_idx ON operations.parser_item (run_id, id);
CREATE INDEX parser_item_created_idx ON operations.parser_item (created_at);

INSERT INTO operations.parser (site, title, base_url, config, interval_minutes, max_pages, delay_ms) VALUES
  ('olx', 'OLX.uz', 'https://www.olx.uz/nedvizhimost/kvartiry/arenda-dolgosrochnaya/tashkent/',
   '{"category_id": 1147, "region_id": 5, "city_id": 4, "deal": "rent", "label": "Квартиры · аренда долгосрочная · Ташкент"}', 60, 5, 2500),
  ('joymee', 'Joymee.uz', 'https://joymee.uz/',
   '{"deal_type": 2, "category": 4, "region": 59, "deal": "rent", "label": "Квартиры · аренда · город Ташкент"}', 60, 5, 2500);
