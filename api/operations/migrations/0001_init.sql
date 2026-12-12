-- Telegram channels (and later partner feeds) the pipeline reads.
CREATE TABLE operations.source (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind text NOT NULL DEFAULT 'telegram_channel' CHECK (kind IN ('telegram_channel', 'partner_feed')),
  handle text NOT NULL UNIQUE,
  title text NOT NULL DEFAULT '',
  lang text NOT NULL DEFAULT 'mixed' CHECK (lang IN ('uz', 'ru', 'mixed')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'removed')),
  poll_minutes int NOT NULL DEFAULT 15 CHECK (poll_minutes BETWEEN 1 AND 1440),
  last_message_id bigint NOT NULL DEFAULT 0,
  last_polled_at timestamptz,
  note text,
  added_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE operations.pipeline_run (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_id bigint REFERENCES operations.source (id),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  posts_in int NOT NULL DEFAULT 0,
  skipped int NOT NULL DEFAULT 0,
  listings_created int NOT NULL DEFAULT 0,
  reposts int NOT NULL DEFAULT 0,
  errors int NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'partial', 'failed')),
  error_sample text
);
CREATE INDEX pipeline_run_started_idx ON operations.pipeline_run (started_at DESC);

-- Business rules staff can tune without a deploy (quotas, market thresholds, texts).
CREATE TABLE operations.setting (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO operations.setting (key, value) VALUES
  ('market', '{"good_pct": 10, "warn_pct": 30, "min_sample": 3, "radius_km": 2}'),
  ('quota', '{"owner": 5, "realtor_paid": 10, "realtor_free": 5}'),
  ('radar', '{"max_active_requests": 3, "digest_hours": [9, 19]}'),
  ('privacy', '{"phone_retention_days": 90}');

-- Texts of the bot and the mini-app that staff edit, per language.
CREATE TABLE operations.content (
  key text NOT NULL,
  lang text NOT NULL CHECK (lang IN ('uz', 'ru', 'en')),
  text text NOT NULL,
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (key, lang)
);
INSERT INTO operations.content (key, lang, text) VALUES
  ('bot.start', 'uz', 'Assalomu alaykum! Kalito Toshkentdagi ijara kvartiralarini bitta joyga yig''adi. Ilovani oching:'),
  ('bot.start', 'ru', 'Здравствуйте! Kalito собирает объявления об аренде квартир в Ташкенте в одном месте. Откройте приложение:'),
  ('bot.start', 'en', 'Hi! Kalito collects Tashkent flat rentals in one place. Open the app:'),
  ('faq.scam', 'uz', 'Hech qachon oldindan to''lov qilmang. Kvartirani ko''rmasdan pul o''tkazmang.'),
  ('faq.scam', 'ru', 'Никогда не платите заранее. Не переводите деньги, не увидев квартиру.'),
  ('faq.scam', 'en', 'Never pay in advance. Do not send money before you have seen the flat.');

CREATE TABLE operations.ticket (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id uuid NOT NULL,
  topic text NOT NULL CHECK (topic IN ('listing', 'payment', 'bug', 'realtor', 'other')),
  subject text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'waiting', 'closed')),
  assignee text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ticket_status_idx ON operations.ticket (status, updated_at DESC);
CREATE TABLE operations.ticket_message (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ticket_id bigint NOT NULL REFERENCES operations.ticket (id),
  author text NOT NULL CHECK (author IN ('client', 'staff')),
  author_id text NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE operations.audit_log (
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
CREATE INDEX audit_created_idx ON operations.audit_log (created_at DESC);
