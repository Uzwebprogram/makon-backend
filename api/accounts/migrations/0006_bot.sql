-- The Kalito bot (Kiki): language chosen in the bot, the one-time «Where did you hear about us?» answer,
-- and a switch for Kiki's after-call questions.
ALTER TABLE accounts.account ADD COLUMN heard_from text CHECK (heard_from IS NULL OR heard_from ~ '^[a-z_]{2,20}$');
ALTER TABLE accounts.account ADD COLUMN heard_at timestamptz;
ALTER TABLE accounts.account ADD COLUMN heard_asked_at timestamptz;
ALTER TABLE accounts.account ADD COLUMN followups_off boolean NOT NULL DEFAULT false;
ALTER TABLE accounts.account ADD COLUMN bot_started_at timestamptz;
CREATE INDEX account_heard_idx ON accounts.account (heard_from) WHERE heard_from IS NOT NULL;
