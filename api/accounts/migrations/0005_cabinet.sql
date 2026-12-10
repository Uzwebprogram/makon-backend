-- Кабинет риелтора/агентства на своём домене. Без паролей: вход подтверждается в Telegram
-- (код от нашего бота или кнопка «Это я»), через Telegram Login (OIDC) или переходом из мини-приложения.

-- One sign-in attempt. account_id is NULL when the number is not registered (kept for per-IP limits).
CREATE TABLE accounts.web_login (
  id uuid PRIMARY KEY,
  account_id uuid REFERENCES accounts.account (id),
  kind text NOT NULL DEFAULT 'phone' CHECK (kind IN ('phone', 'handoff')),
  code_hash text,
  -- number matching: the browser shows this 2-digit number, the bot asks which of three numbers is on the screen
  match smallint CHECK (match BETWEEN 10 AND 99),
  poll_hash text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'used', 'unknown')),
  attempts int NOT NULL DEFAULT 0,
  ip text,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  decided_at timestamptz
);
CREATE INDEX web_login_account_idx ON accounts.web_login (account_id, created_at DESC);
CREATE INDEX web_login_ip_idx ON accounts.web_login (ip, created_at DESC);
-- a mini-app handoff code is looked up by its hash while it is still unused
CREATE INDEX web_login_handoff_idx ON accounts.web_login (poll_hash) WHERE kind = 'handoff' AND status = 'approved';

-- A signed-in browser or phone. The refresh token is stored as a hash and rotated on every use.
-- The previous hash is kept: a rotated-out token shown again long after the rotation means it leaked,
-- and the whole session is revoked (reuse detection).
CREATE TABLE accounts.web_session (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts.account (id),
  refresh_hash text NOT NULL UNIQUE,
  prev_refresh_hash text,
  rotated_at timestamptz,
  method text NOT NULL CHECK (method IN ('code', 'confirm', 'telegram', 'webapp', 'handoff')),
  ip text,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX web_session_account_idx ON accounts.web_session (account_id, last_used_at DESC);
CREATE INDEX web_session_prev_refresh_idx ON accounts.web_session (prev_refresh_hash) WHERE prev_refresh_hash IS NOT NULL;

-- Agencies: an owner (a realtor) and the agents they invited by phone number.
CREATE TABLE accounts.agency (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  owner_id uuid NOT NULL UNIQUE REFERENCES accounts.account (id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE accounts.agency_member (
  agency_id uuid NOT NULL REFERENCES accounts.agency (id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES accounts.account (id),
  role text NOT NULL CHECK (role IN ('owner', 'agent')),
  status text NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'active')),
  invited_at timestamptz NOT NULL DEFAULT now(),
  joined_at timestamptz,
  PRIMARY KEY (agency_id, account_id)
);
-- A person works in one agency at a time (invitations from several are allowed until one is accepted).
CREATE UNIQUE INDEX agency_member_active_uidx ON accounts.agency_member (account_id) WHERE status = 'active';
