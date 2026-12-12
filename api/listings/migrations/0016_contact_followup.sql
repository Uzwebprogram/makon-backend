-- Kiki's question the day after a client opened a contact: «How did the call go?».
-- One question per opened contact; the answer helps mark owners and realtors and catch flats already let.
ALTER TABLE listings.contact_reveal ADD COLUMN followup_sent_at timestamptz;
ALTER TABLE listings.contact_reveal ADD COLUMN followup_answer text
  CHECK (followup_answer IS NULL OR followup_answer IN ('owner', 'fee', 'taken', 'no_answer', 'not_yet'));
ALTER TABLE listings.contact_reveal ADD COLUMN followup_answered_at timestamptz;
-- contacts opened before this change are not asked about
UPDATE listings.contact_reveal SET followup_sent_at = created_at;
CREATE INDEX contact_reveal_followup_idx ON listings.contact_reveal (created_at) WHERE followup_sent_at IS NULL;
