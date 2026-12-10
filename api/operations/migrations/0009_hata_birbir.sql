-- Two more flat-rental sites, read within their robots.txt:
--  hata.uz: catalogue pages (?page=N) rendered with the ads in flight data; Hata's copies of OLX ads are skipped;
--  birbir.uz: the category page (no query strings allowed: newest 40 ads) and the ad pages.
ALTER TABLE operations.parser DROP CONSTRAINT IF EXISTS parser_site_check;
ALTER TABLE operations.parser ADD CONSTRAINT parser_site_check
  CHECK (site IN ('olx', 'joymee', 'johny', 'uysot', 'uybor', 'realt24', 'myijara', 'realting', 'hata', 'birbir'));

INSERT INTO operations.parser (site, title, base_url, config, interval_minutes, max_pages, delay_ms) VALUES
  ('hata', 'Hata.uz', 'https://hata.uz/listings/rent/flats/tashkent',
   '{"path": "/listings/rent/flats/tashkent", "deal": "rent", "label": "Квартиры · аренда · город Ташкент (без копий OLX)"}', 120, 5, 3000),
  ('birbir', 'BirBir.uz', 'https://birbir.uz/ru/tashkent/cat/nedvizhimost/arenda/kvartiry',
   '{"path": "/ru/tashkent/cat/nedvizhimost/arenda/kvartiry", "deal": "rent", "label": "Квартиры · аренда · Ташкент (40 новых)"}', 30, 1, 3000)
ON CONFLICT (site) DO NOTHING;
