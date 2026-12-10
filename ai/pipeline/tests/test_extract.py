import unittest

from pipeline.extract import Extracted, Skipped, extract, mask_phones

D = [
    {"id": 2, "aliases": ["chilonzor", "chilanzar", "чиланзар", "чилонзор"]},
    {"id": 5, "aliases": ["mirzo ulugbek", "ulugbek", "мирзо-улугбек", "улугбек"]},
    {"id": 11, "aliases": ["yunusobod", "yunusabad", "юнусабад", "юнусобод"]},
]


class ExtractTest(unittest.TestCase):
    def test_uzbek_owner_post(self):
        x = extract("#ijara #egasidan Yunusobod 4-kvartal, 2 xonali, 62 m², 5/9 qavat. Yevroremont. 550$ + kommunal. "
                    "Rieltorlar bezovta qilmasin. Tel: +998 90 123 45 12", D, "@uylar_toshkent")
        self.assertIsInstance(x, Extracted)
        self.assertEqual((x.rooms, x.area, x.floor, x.floors, x.price_usd, x.district_id), (2, 62.0, 5, 9, 550, 11))
        self.assertEqual(x.owner_kind, "owner")
        self.assertEqual(x.phone, "+998901234512")
        self.assertNotIn("123 45 12", x.description)

    def test_russian_realtor_post(self):
        x = extract("Сдаётся 3-комн. квартира, Мирзо-Улугбек, м. Буюк Ипак Йули, 84 м², 7/12. Новый ремонт. 780$. Услуга 50%. @uyplus_agent",
                    D, "@arenda_tashkent")
        self.assertIsInstance(x, Extracted)
        self.assertEqual((x.rooms, x.price_usd, x.district_id, x.owner_kind, x.commission_pct), (3, 780, 5, "realtor", 50))
        self.assertEqual(x.telegram, "@uyplus_agent")
        self.assertEqual(x.landmark, "Буюк Ипак Йули")

    def test_price_in_sum(self):
        x = extract("Chilonzor 9-kvartal 1 xonali ijaraga beriladi, 4 500 000 so'm", D)
        self.assertIsInstance(x, Extracted)
        self.assertTrue(300 <= x.price_usd <= 400)
        self.assertIn("price_from_uzs", x.signals)

    def test_skips(self):
        self.assertEqual(extract("Sotiladi 3 xonali kvartira 75000$ Yunusobod", D).reason, "sale_not_in_mvp")
        self.assertIsInstance(extract("Assalomu alaykum, kanalimizga obuna bo'ling!", D), Skipped)
        self.assertEqual(extract("Сдаётся 2-комн квартира в Юнусабаде, цена договорная", D).reason, "no_price")

    def test_realtor_channel_card(self):
        post = ("#Kvartira\nOLDIN YAXSHILAB O'QING\n\nKimlarga: Oilaga Yoki 5Ta Qizga\nManzil: Yunusobod-19, Turkiston Metrodan O'tganda\n"
                "Xonalar Soni: 4Xona 2/5\nSharoitlar: Hamma Sharoiti Bor\nNarx: 800$ _ 600$ Ga Oberladi\n\nMAKLERSKI\n\n"
                "TEL. 941112233 / 931112244\n\nTelegram @Some_agent1")
        x = extract(post, D, "@tashkent_kvartira_arenda_makler", "Тошкент Квартира Аренда Маклер")
        self.assertIsInstance(x, Extracted)
        self.assertEqual((x.rooms, x.floor, x.floors, x.price_usd, x.district_id), (4, 2, 5, 600, 11))
        self.assertEqual((x.owner_kind, x.phone, x.telegram), ("realtor", "+998941112233", "@Some_agent1"))
        self.assertNotIn("1112233", x.description)

    def test_no_makler_channel_is_not_a_realtor_channel(self):
        post = "Yunusobod-19, 2 xonali kvartira 3/9, oilaga ijaraga beriladi. Narx 500$. Tel 941112233"
        for handle, title in (("@bez_makler", "Bez Makler"), ("@maklersiztop_toshkent_ijara", "Maklersiz TOP"), ("@ijaraga_kvartiralar_bezmakler", "BezMakler Kvartiralar")):
            x = extract(post, D, handle, title)
            self.assertIsInstance(x, Extracted)
            self.assertNotEqual(x.owner_kind, "realtor", handle)
        self.assertEqual(extract(post, D, "@arenda_kvartira_ijaraga_makler", "KVARTIRA ARENDA IJARAGA").owner_kind, "realtor")

    def test_realtor_shorthand(self):
        x = extract("Сабзавод. Навастройка. 3/1/3 мебель техника. 550. Уе. Ойла. Кизла. 991112233 г/м", D,
                    "@some_arenda", "ARZON ARENDA YUNUSOBOD РЕЛТОР")
        self.assertIsInstance(x, Extracted)
        self.assertEqual((x.rooms, x.floor, x.floors, x.price_usd, x.owner_kind), (3, 1, 3, 550, "realtor"))
        self.assertEqual(x.phone, "+998991112233")

    def test_landmark_before_metro(self):
        x = extract("2 xonali ijaraga, Mirzo Ulugbek, Buyuk Ipak Yo'li Metro Yonida, 500$", D)
        self.assertEqual(x.landmark, "Buyuk Ipak Yo'li metro")

    def test_mask(self):
        self.assertEqual(mask_phones("+998 90 123 45 67"), "+998 90 *** 45 67")


    def test_uzbek_cyrillic_post(self):
        x = extract("🚩 Чилонзор туманида #квартира #ижарага берилади\nⓂ️ #2хона, 6-қават, 7 қаватли уй\n"
                    "💰 Нархи: 500$\n📞 Тел: +998338404344", D, "@arenda_ijara_domlar")
        self.assertEqual((x.rooms, x.price_usd, x.floor, x.floors, x.district_id), (2, 500, 6, 7, 2))
        y = extract("🚩 Чилонзор тумани #квартира #ижарага берилади\nⓂ️ #3хона\n💰 Нархи: 1.000.000 Сўм, коммунал ичида", D)
        self.assertEqual((y.rooms, y.price_usd), (3, 80))
        self.assertEqual(extract("#участка #ижарага берилади Ⓜ️ #13хона, 3 қаватли уй 💰 Нархи: 1.000.000 Сўм", D).reason, "no_rooms")

    def test_labelled_russian_form(self):
        x = extract("Местонахождение: Мирзо-Улугбекский район, массив ЯлангачКоличество комнат: 2Общая площадь: 45"
                    "Этаж: 2Этажность: 4Цена: 550 + коммунальные платежи (залог 250)Номер: 909817273 Сдается", D, "@arentash")
        self.assertEqual((x.rooms, x.price_usd, x.floor, x.floors, x.district_id), (2, 550, 2, 4, 5))
        y = extract("метро Космонавты Количество комнат: евро 2Общая площадь: 65Этаж: 2Этажность: 4Цена: 12 млн (1000) #риелтор Услуга 50%", D)
        self.assertEqual((y.rooms, y.price_usd, y.owner_kind), (2, 945, "realtor"))

    def test_som_ming_and_dollar_emoji(self):
        self.assertEqual(extract("Talaba qizlarga Manzil: Chilonzor tumani Narxi: 1 000 000 somXonalar soni: 3 Sharoitlari bor", D).rooms, 3)
        self.assertEqual(extract("Arzon kvartira qizlarga Chilonzor 900mingdan 1xona bor Tel 90-105-76-76", D).price_usd, 70)
        self.assertEqual(extract("МЕТРО ЧИЛАНЗАР 2 ХОНА 2/7/9 ремонт Для семьи 500 💲 услуги", D).price_usd, 500)


if __name__ == "__main__":
    unittest.main()
