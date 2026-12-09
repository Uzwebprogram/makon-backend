-- One row per account per day it opened the mini-app: daily/monthly active users over time.
CREATE TABLE accounts.activity_day (
  account_id uuid NOT NULL REFERENCES accounts.account (id),
  day date NOT NULL DEFAULT current_date,
  PRIMARY KEY (day, account_id)
);
INSERT INTO accounts.activity_day (account_id, day) SELECT id, last_seen_at::date FROM accounts.account ON CONFLICT DO NOTHING;
INSERT INTO accounts.activity_day (account_id, day) SELECT id, created_at::date FROM accounts.account ON CONFLICT DO NOTHING;
