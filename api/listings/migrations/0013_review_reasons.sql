-- Why a collected listing waits in «Не опубликованы для клиентов»: too cheap, no photos, no area, no floor.
-- price_check stays the review state (pending / approved / rejected); this column says what is wrong.
ALTER TABLE listings.listing ADD COLUMN review_reasons text[] NOT NULL DEFAULT '{}';
UPDATE listings.listing SET review_reasons = '{cheap}' WHERE price_check = 'pending';
