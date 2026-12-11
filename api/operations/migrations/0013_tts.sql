-- Makonchik's voice (Azure neural text-to-speech). One row per distinct sentence and voice: the same words are
-- synthesised once and then served from here. Rows nobody has played for 60 days are removed.
CREATE TABLE operations.tts_cache (
  key text PRIMARY KEY,
  voice text NOT NULL,
  mime text NOT NULL,
  audio bytea NOT NULL,
  chars int NOT NULL,
  hits int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  used_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tts_cache_used ON operations.tts_cache (used_at);
