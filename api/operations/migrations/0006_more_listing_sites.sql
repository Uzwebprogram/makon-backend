-- Four more flat-rental sites, all read within their robots.txt: uybor.uz (public API), realt24.uz
-- (catalogue pages, ?page=N only), myijara.uz and realting.uz (sitemaps + public ad pages).
-- Competitor aggregators (kvadro.app) and sites that ask not to be reused (rentmi.uz) are not added.
ALTER TABLE operations.parser DROP CONSTRAINT IF EXISTS parser_site_check;
ALTER TABLE operations.parser ADD CONSTRAINT parser_site_check
  CHECK (site IN ('olx', 'joymee', 'johny', 'uysot', 'uybor', 'realt24', 'myijara', 'realting'));

INSERT INTO operations.parser (site, title, base_url, config, interval_minutes, max_pages, delay_ms) VALUES
  ('uybor', 'Uybor.uz', 'https://uybor.uz/',
   '{"operation": "rent", "category": 7, "region": 13, "deal": "rent", "label": "Квартиры · аренда помесячно · город Ташкент"}', 60, 5, 2500),
  ('realt24', 'Realt24.uz', 'https://realt24.uz/toshkent/ijaraga-olmoq/kvartiralar/',
   '{"path": "/toshkent/ijaraga-olmoq/kvartiralar/", "deal": "rent", "label": "Квартиры · аренда · город Ташкент"}', 120, 5, 3000),
  ('myijara', 'MyIjara.uz', 'https://myijara.uz/elonlar/toshkent-shahar',
   '{"deal": "rent", "label": "Квартиры · аренда помесячно · город Ташкент (по карте сайта)"}', 120, 5, 3000),
  ('realting', 'Realting.uz', 'https://realting.uz/',
   '{"deal": "rent", "label": "Квартиры · долгосрочная аренда · Ташкент (по карте сайта)"}', 180, 5, 3000)
ON CONFLICT (site) DO NOTHING;
