-- The extractor now reads Uzbek Cyrillic posts (#ижарага, #2хона, қават, 1.000.000 Сўм), labelled forms
-- ("Количество комнат: 2", "Этаж: 2", "Цена: 550"), "900ming", "som" and 💲. Re-read the channels added
-- in 0007 so the posts skipped on their first poll are looked at again (posts already saved are kept once).
UPDATE operations.source SET last_message_id = 0, last_polled_at = NULL
 WHERE kind = 'telegram_channel' AND added_by = 'migration' AND handle IN (
  '@arenda_kvartira_ijaraga_makler', '@studentlarga_kvartira_bezmakler', '@arenda_kvartira_toshkent_makler',
  '@arzon_kvartira_uz', '@kvartira_dom_arenda', '@maklersiztop_toshkent_ijara', '@arentash',
  '@bez_makler_kvartira_arenda_ijara', '@arenda_ijara_domlar', '@arenda_taw', '@ijaraga_kvartiralar_bezmakler', '@bez_makler');
