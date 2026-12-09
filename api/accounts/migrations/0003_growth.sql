-- Growth and money: where people come from (links, referrals), broadcasts through the bot, promo codes,
-- A/B experiments, and tariffs with subscriptions and payments that staff record by hand (no online payment yet).

-- Attribution: the mini-app start parameter (t.me/<bot>/<app>?startapp=<code>) on the first sign-in.
ALTER TABLE accounts.account ADD COLUMN source text;
ALTER TABLE accounts.account ADD COLUMN referred_by uuid REFERENCES accounts.account (id);
ALTER TABLE accounts.account ADD COLUMN ref_code text UNIQUE;
CREATE INDEX account_source_idx ON accounts.account (source);
CREATE INDEX account_referred_idx ON accounts.account (referred_by);

CREATE TABLE accounts.track_link (
  code text PRIMARY KEY CHECK (code ~ '^[a-z0-9_]{2,40}$'),
  name text NOT NULL,
  channel text NOT NULL DEFAULT 'other',
  cost_usd numeric(12,2),
  note text,
  active boolean NOT NULL DEFAULT true,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Broadcasts: one text, an audience filter, delivered by the bot in small batches.
CREATE TABLE accounts.campaign (
  id uuid PRIMARY KEY,
  title text NOT NULL,
  text text NOT NULL,
  text_b text,
  button_text text,
  button_path text,
  audience jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'scheduled', 'sending', 'done', 'cancelled')),
  scheduled_at timestamptz,
  started_at timestamptz,
  finished_at timestamptz,
  total int NOT NULL DEFAULT 0,
  created_by text,
  created_by_name text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE accounts.campaign_delivery (
  campaign_id uuid NOT NULL REFERENCES accounts.campaign (id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES accounts.account (id),
  variant text NOT NULL DEFAULT 'a',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'blocked', 'failed')),
  error text,
  sent_at timestamptz,
  opened_at timestamptz,
  PRIMARY KEY (campaign_id, account_id)
);
CREATE INDEX campaign_delivery_pending_idx ON accounts.campaign_delivery (campaign_id) WHERE status = 'pending';

-- Promo codes grant days of a tariff (there is no payment to discount yet).
CREATE TABLE accounts.promo_code (
  code text PRIMARY KEY CHECK (code ~ '^[A-Z0-9_-]{3,32}$'),
  plan text NOT NULL,
  days int NOT NULL CHECK (days BETWEEN 1 AND 366),
  max_uses int,
  used int NOT NULL DEFAULT 0,
  valid_until date,
  only_new boolean NOT NULL DEFAULT false,
  note text,
  active boolean NOT NULL DEFAULT true,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE accounts.promo_redemption (
  code text NOT NULL REFERENCES accounts.promo_code (code),
  account_id uuid NOT NULL REFERENCES accounts.account (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (code, account_id)
);

-- A/B experiments: deterministic assignment by account, exposure and conversion events from the mini-app.
CREATE TABLE accounts.experiment (
  key text PRIMARY KEY CHECK (key ~ '^[a-z0-9_]{2,40}$'),
  name text NOT NULL,
  hypothesis text,
  variants jsonb NOT NULL,
  metric text NOT NULL DEFAULT 'conversion',
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'running', 'stopped')),
  winner text,
  started_at timestamptz,
  stopped_at timestamptz,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE accounts.experiment_event (
  experiment text NOT NULL REFERENCES accounts.experiment (key) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES accounts.account (id),
  variant text NOT NULL,
  event text NOT NULL CHECK (event IN ('exposure', 'conversion')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (experiment, account_id, event)
);

-- Tariffs, subscriptions and manually recorded payments.
CREATE TABLE accounts.plan (
  code text PRIMARY KEY CHECK (code ~ '^[a-z0-9_]{2,30}$'),
  name text NOT NULL,
  audience text NOT NULL DEFAULT 'realtor' CHECK (audience IN ('realtor', 'owner', 'client')),
  price_uzs bigint NOT NULL DEFAULT 0 CHECK (price_uzs >= 0),
  period_days int NOT NULL DEFAULT 30 CHECK (period_days BETWEEN 1 AND 366),
  offers_per_day int,
  features text[] NOT NULL DEFAULT '{}',
  sort int NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO accounts.plan (code, name, price_uzs, offers_per_day, features, sort) VALUES
  ('free', 'Бесплатный', 0, 5, '{}', 0),
  ('paid', 'Профи', 0, 10, '{"Отметка «Проверенный риелтор»"}', 1);

ALTER TABLE accounts.realtor_profile DROP CONSTRAINT IF EXISTS realtor_profile_plan_check;
ALTER TABLE accounts.realtor_profile ADD CONSTRAINT realtor_profile_plan_fk FOREIGN KEY (plan) REFERENCES accounts.plan (code);

CREATE TABLE accounts.subscription (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts.account (id),
  plan text NOT NULL REFERENCES accounts.plan (code),
  starts_at timestamptz NOT NULL DEFAULT now(),
  ends_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'cancelled')),
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'promo', 'trial')),
  promo_code text,
  note text,
  created_by text,
  created_by_name text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX subscription_account_idx ON accounts.subscription (account_id, ends_at DESC);
CREATE INDEX subscription_active_idx ON accounts.subscription (ends_at) WHERE status = 'active';

CREATE TABLE accounts.payment (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts.account (id),
  subscription_id uuid REFERENCES accounts.subscription (id),
  amount_uzs bigint NOT NULL CHECK (amount_uzs > 0),
  method text NOT NULL CHECK (method IN ('cash', 'transfer', 'card', 'click', 'payme', 'other')),
  status text NOT NULL DEFAULT 'paid' CHECK (status IN ('paid', 'refunded')),
  paid_at date NOT NULL DEFAULT current_date,
  reference text,
  note text,
  created_by text,
  created_by_name text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payment_paid_idx ON accounts.payment (paid_at DESC);
