-- Claude spend and limits. Every call (advisor, search parsing, post extraction) adds to ai_usage per UTC day,
-- feature and model: tokens and dollars, for the admin page «AI». Answers to identical inputs are kept in
-- ai_cache, so one post reposted in ten channels, or the same question asked twice, is paid for once.
CREATE TABLE operations.ai_usage (
  day date NOT NULL,
  feature text NOT NULL CHECK (feature ~ '^[a-z_]{1,32}$'),
  model text NOT NULL,
  calls int NOT NULL DEFAULT 0,
  cache_hits int NOT NULL DEFAULT 0,
  input_tokens bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  cache_read_tokens bigint NOT NULL DEFAULT 0,
  cache_write_tokens bigint NOT NULL DEFAULT 0,
  cost_usd numeric(12, 6) NOT NULL DEFAULT 0,
  PRIMARY KEY (day, feature, model)
);

CREATE TABLE operations.ai_cache (
  feature text NOT NULL,
  key text NOT NULL,
  value jsonb NOT NULL,
  hits int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (feature, key)
);
CREATE INDEX ai_cache_expires ON operations.ai_cache (expires_at);

-- AI advisor: messages per person per day (limit), and the last turns of the conversation (plain text only).
CREATE TABLE operations.ai_user_day (
  subject text NOT NULL,
  day date NOT NULL,
  messages int NOT NULL DEFAULT 0,
  PRIMARY KEY (subject, day)
);
CREATE TABLE operations.ai_chat (
  subject text PRIMARY KEY,
  turns jsonb NOT NULL DEFAULT '[]',
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO operations.setting (key, value) VALUES
  ('ai', '{"advisor_on": 1, "parse_on": 1, "per_user_daily": 20, "daily_budget_usd": 3}')
ON CONFLICT (key) DO NOTHING;
