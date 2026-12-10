-- Uybor's /media/n/<id> is a ~2.5 KB thumbnail; /media/o/<id> is the original photo. Point the rows
-- the first runs stored at the originals (the image proxy resizes them anyway).
UPDATE listings.listing
   SET photos = ARRAY(SELECT replace(p, 'https://api.uybor.uz/api/v1/media/n/', 'https://api.uybor.uz/api/v1/media/o/') FROM unnest(photos) AS p)
 WHERE array_to_string(photos, ' ') LIKE '%api.uybor.uz/api/v1/media/n/%';

UPDATE listings.candidate
   SET payload = replace(payload::text, 'https://api.uybor.uz/api/v1/media/n/', 'https://api.uybor.uz/api/v1/media/o/')::jsonb
 WHERE payload::text LIKE '%api.uybor.uz/api/v1/media/n/%';
