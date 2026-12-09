-- Two more sites: top.johny.uz (flat rentals, third listing source) and uysot.uz (new-build complexes, ЖК).
-- Listing sources now go through selection in Listings, so items get the outcome 'queued'; the run keeps
-- the selection result (published / duplicates / rejected).
ALTER TABLE operations.parser DROP CONSTRAINT IF EXISTS parser_site_check;
ALTER TABLE operations.parser ADD CONSTRAINT parser_site_check CHECK (site IN ('olx', 'joymee', 'johny', 'uysot'));
ALTER TABLE operations.parser_item DROP CONSTRAINT IF EXISTS parser_item_outcome_check;
ALTER TABLE operations.parser_item ADD CONSTRAINT parser_item_outcome_check CHECK (outcome IN ('created', 'repost', 'updated', 'skipped', 'failed', 'queued'));
ALTER TABLE operations.parser_run ADD COLUMN queued int NOT NULL DEFAULT 0;
ALTER TABLE operations.parser_run ADD COLUMN published int NOT NULL DEFAULT 0;
ALTER TABLE operations.parser_run ADD COLUMN duplicates int NOT NULL DEFAULT 0;
ALTER TABLE operations.parser_run ADD COLUMN rejected int NOT NULL DEFAULT 0;

INSERT INTO operations.parser (site, title, base_url, config, interval_minutes, max_pages, delay_ms) VALUES
  ('johny', 'Johny.uz', 'https://top.johny.uz/kvartiralar',
   '{"category_id": 624, "region_id": 208, "deal_field": 877, "deal_value": "For rent", "deal": "rent", "label": "Квартиры · аренда · город Ташкент"}', 60, 5, 2500),
  ('uysot', 'Uysot.uz', 'https://uysot.uz/gorod-tashkent/novostroyki',
   '{"city": "gorod-tashkent", "kind": "complexes", "label": "Новостройки (ЖК) · город Ташкент"}', 1440, 20, 3000);
