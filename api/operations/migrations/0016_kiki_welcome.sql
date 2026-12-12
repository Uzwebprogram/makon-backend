-- Kalito bot, Kiki (2026-12-12): the /start greeting becomes Kiki's welcome. {active} and {fresh} are filled with
-- live numbers (flats in the feed now, new in 24 hours); staff can still edit it in «Сервис → Тексты».
UPDATE operations.content SET text = '🤖 Salom! Men Kiki, Kalito yordamchisiman.
Toshkentdagi ijara kvartiralarini siz uchun kuzataman: hozir {active} ta e’lon, so‘nggi 24 soatda {fresh} ta yangi.

Men nima qila olaman:
🔎 3 ta savol bilan mos kvartiralarni topaman va yangilari chiqishi bilan shu yerga yuboraman
💵 Istalgan e’lonning narxini tuman bozori bilan solishtiraman: arzonmi, normalmi yoki qimmat
🗺 Tumanlar bo‘yicha haqiqiy narxlarni xaritada ko‘rsataman
💬 Savollaringizga faqat bizdagi e’lonlar va narxlar asosida javob beraman

Pastdagi tugmani bosing yoki o‘zingiz yozing, masalan: «Chilonzorda 2 xonali 500$ gacha».', updated_by = NULL, updated_at = now() WHERE key = 'bot.start' AND lang = 'uz';
UPDATE operations.content SET text = '🤖 Привет! Я Кики, помощник Kalito.
Слежу за арендой квартир в Ташкенте за вас. Сейчас в ленте: {active}, новых за сутки: {fresh}.

Что я умею:
🔎 По трём вопросам подберу квартиры и буду присылать новые сюда, как только они появятся
💵 Сравню цену любого объявления с рынком района: дёшево, нормально или дорого
🗺 Покажу на карте реальные цены по районам
💬 Отвечу на вопросы, только по нашим объявлениям и ценам

Нажмите кнопку ниже или напишите сами, например: «двушка в Чиланзаре до 500$».', updated_by = NULL, updated_at = now() WHERE key = 'bot.start' AND lang = 'ru';
UPDATE operations.content SET text = '🤖 Hi! I’m Kiki, Kalito’s helper.
I watch Tashkent flat rentals for you: {active} listings right now, {fresh} new in the last 24 hours.

What I can do:
🔎 Find matching flats from three questions and send new ones here as soon as they appear
💵 Compare any listing’s price with its district market: cheap, fair or expensive
🗺 Show real prices by district on a map
💬 Answer your questions, only from our listings and prices

Tap a button below or just write, for example: «2-room in Chilanzar under $500».', updated_by = NULL, updated_at = now() WHERE key = 'bot.start' AND lang = 'en';
