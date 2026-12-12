-- Auto offers: collected listings (site parsers, Telegram channels) that fit a request well are offered to
-- the client by Kalito itself, in «Предложения», next to what owners and realtors send by hand.
-- They have no sending account; «Интересно» opens the listing's contact (owner, or our realtor).
ALTER TABLE radar.offer ALTER COLUMN from_account_id DROP NOT NULL;
ALTER TABLE radar.offer DROP CONSTRAINT IF EXISTS offer_from_kind_check;
ALTER TABLE radar.offer ADD CONSTRAINT offer_from_kind_check CHECK (from_kind IN ('owner', 'realtor_paid', 'realtor_free', 'makon'));
ALTER TABLE radar.offer ADD COLUMN score smallint;
CREATE UNIQUE INDEX offer_makon_uniq ON radar.offer (request_id, listing_id) WHERE from_kind = 'makon';
