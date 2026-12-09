-- Owners and realtors confirm their phone (Telegram "share contact") before they can post listings.
-- One phone, one account: limits and the owner/realtor role are tied to the number.
ALTER TABLE accounts.account ADD COLUMN IF NOT EXISTS phone text;
ALTER TABLE accounts.account ADD COLUMN IF NOT EXISTS phone_verified_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS account_phone_uidx ON accounts.account (phone) WHERE phone IS NOT NULL;
