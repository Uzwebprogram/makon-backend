-- Why Telegram posts were skipped (reason -> count per run), shown on the source card.
ALTER TABLE operations.pipeline_run ADD COLUMN skip_reasons jsonb;

-- The rules now read realtor-channel posts ("3Xona", "3/2/9", "800$ ga beriladi", local phone numbers) that
-- were skipped before: read the recent posts of every channel again. Ingest is idempotent per (channel, message).
UPDATE operations.source SET last_message_id = 0, last_polled_at = NULL WHERE kind = 'telegram_channel';
