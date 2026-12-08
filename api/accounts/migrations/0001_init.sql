CREATE TABLE accounts.account (
  id uuid PRIMARY KEY,
  telegram_id bigint NOT NULL UNIQUE,
  first_name text NOT NULL DEFAULT '',
  last_name text NOT NULL DEFAULT '',
  username text,
  photo_url text,
  lang text NOT NULL DEFAULT 'ru' CHECK (lang IN ('uz', 'ru', 'en')),
  notify_mode text NOT NULL DEFAULT 'now' CHECK (notify_mode IN ('now', 'digest', 'off')),
  kind text NOT NULL DEFAULT 'client' CHECK (kind IN ('client', 'owner', 'realtor')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'blocked')),
  blocked_reason text,
  rating numeric(2,1),
  rating_count int NOT NULL DEFAULT 0,
  allows_write_to_pm boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX account_created_idx ON accounts.account (created_at DESC);
CREATE INDEX account_search_idx ON accounts.account (lower(first_name || ' ' || last_name || ' ' || coalesce(username, '')));

-- Realtors and agencies apply from the mini-app; staff verify them.
CREATE TABLE accounts.realtor_profile (
  account_id uuid PRIMARY KEY REFERENCES accounts.account (id),
  agency text,
  phone text,
  verification text NOT NULL DEFAULT 'pending' CHECK (verification IN ('pending', 'verified', 'rejected')),
  plan text NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'paid')),
  note text,
  decided_by text,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE accounts.audit_log (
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
CREATE INDEX audit_created_idx ON accounts.audit_log (created_at DESC);
