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

    def test_mask(self):
        self.assertEqual(mask_phones("+998 90 123 45 67"), "+998 90 *** 45 67")


if __name__ == "__main__":
    unittest.main()
