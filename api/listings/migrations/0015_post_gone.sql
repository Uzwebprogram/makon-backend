-- The nightly check marks posts that are gone on their source (site ad removed, Telegram post deleted).
-- A listing whose every post is gone is archived with hidden_reason 'source_removed'.
ALTER TABLE listings.post ADD COLUMN gone_at timestamptz;
