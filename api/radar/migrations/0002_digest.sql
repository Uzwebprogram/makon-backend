-- Radar matches are no longer pushed one by one: once an hour (or at 09:00/19:00 for the
-- "Утром и вечером" mode) each client gets one album post. A digest keeps the cards shown in it,
-- so the "Смотреть" button can send them one by one later, and only to the client it was meant for.
CREATE TABLE radar.digest (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL,
  telegram_id bigint,
  total int NOT NULL,
  listings jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  opened_at timestamptz
);
CREATE INDEX digest_account_idx ON radar.digest (account_id, created_at DESC);
