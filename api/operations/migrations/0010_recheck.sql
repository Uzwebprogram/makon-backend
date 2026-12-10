-- Nightly check of collected listings: every listing in the catalogue is opened on its source (site ad page,
-- Telegram post) where the source allows it; ads removed on the site and deleted posts leave the catalogue.
-- It shows on «Парсеры» as one more row: runs, counts, and the removed listings with a link to the source.
ALTER TABLE operations.parser DROP CONSTRAINT IF EXISTS parser_site_check;
ALTER TABLE operations.parser ADD CONSTRAINT parser_site_check
  CHECK (site IN ('olx', 'joymee', 'johny', 'uysot', 'uybor', 'realt24', 'myijara', 'realting', 'hata', 'birbir', 'recheck'));
ALTER TABLE operations.parser_item DROP CONSTRAINT IF EXISTS parser_item_outcome_check;
ALTER TABLE operations.parser_item ADD CONSTRAINT parser_item_outcome_check
  CHECK (outcome IN ('created', 'repost', 'updated', 'skipped', 'failed', 'queued', 'removed'));
ALTER TABLE operations.parser_run ADD COLUMN removed int NOT NULL DEFAULT 0;

INSERT INTO operations.parser (site, title, base_url, config, interval_minutes, max_pages, delay_ms) VALUES
  ('recheck', 'Проверка: снятые объявления', 'https://makon.uz/',
   '{"hour": 3, "label": "Каждую ночь в 03:00 (Ташкент): объявления, снятые на сайте или удалённые в канале, убираются из каталога"}', 1440, 20, 2000)
ON CONFLICT (site) DO NOTHING;
