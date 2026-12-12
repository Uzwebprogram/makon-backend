-- Rebrand Makon -> Kalito (2026-12-12): staff-editable bot texts already in the database (bot.start and others) get
-- the new name. Only the whole word (and its Uzbek forms Makonda/Makonni/...), so the robot «Makonchik» is not touched.
UPDATE operations.content
SET text = regexp_replace(text, '\mMakon(da|ga|ni|ning|dan)?\M', 'Kalito\1', 'g'), updated_at = now()
WHERE text ~ '\mMakon(da|ga|ni|ning|dan)?\M';
