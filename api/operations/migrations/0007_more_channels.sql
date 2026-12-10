-- Twelve big Tashkent rent channels the user picked (2026-12-10), read from their public t.me/s pages.
-- Channels named "bez makler" / "maklersiz" are owners' channels; only "...makler" alone marks a realtors' channel
-- (see extract.py NO_REALTOR). Staff can pause or remove any of them in «Источники».
INSERT INTO operations.source (handle, title, lang, poll_minutes, added_by) VALUES
  ('@arenda_kvartira_ijaraga_makler', '', 'mixed', 15, 'migration'),
  ('@studentlarga_kvartira_bezmakler', '', 'mixed', 15, 'migration'),
  ('@arenda_kvartira_toshkent_makler', '', 'mixed', 15, 'migration'),
  ('@arzon_kvartira_uz', '', 'mixed', 15, 'migration'),
  ('@kvartira_dom_arenda', '', 'mixed', 15, 'migration'),
  ('@maklersiztop_toshkent_ijara', '', 'mixed', 15, 'migration'),
  ('@arentash', '', 'mixed', 15, 'migration'),
  ('@bez_makler_kvartira_arenda_ijara', '', 'mixed', 15, 'migration'),
  ('@arenda_ijara_domlar', '', 'mixed', 15, 'migration'),
  ('@arenda_taw', '', 'mixed', 15, 'migration'),
  ('@ijaraga_kvartiralar_bezmakler', '', 'mixed', 15, 'migration'),
  ('@bez_makler', '', 'mixed', 15, 'migration')
ON CONFLICT (handle) DO UPDATE SET status = 'active' WHERE operations.source.status = 'removed';
