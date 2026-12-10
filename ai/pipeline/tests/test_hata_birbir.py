"""hata.uz and birbir.uz parsers on synthetic pages shaped like the real ones (no real ads or phones)."""
import json
import unittest

from pipeline.parsers import birbir, hata
from pipeline.parsers.runner import run_parser
from tests.test_parsers import DISTRICTS, PARSER, FakeClients, JohnyFetcher


def hata_ad(**kw):
    img = json.dumps({"original": "https://firsts3.ru/hata-objects/objects/7/a.jpg", "thumb": "https://firsts3.ru/hata-objects/objects/7/thumbs/a.jpg"})
    ad = {"id": 7726724, "code": "arenda-7726724", "title": "Аренда", "localized_title": None,
          "description": "Яшнабадский район 2 ком./9/10 эт. площадь: 45 м2, полностью укомплектованная", "localized_description": None,
          "address": "Локация: Яшнабадский район", "latitude": None, "longitude": None, "price": 600, "currency": "$$",
          "created_at": "2026-12-10T08:59:19", "source": "manual", "status": {"code": "active"}, "is_expired": None,
          "type_deal": {"code": "rent"}, "city": {"alias": "tashkent"}, "area": {"title": "Яшнабадский", "full_title": "Яшнабадский район"},
          "properties": {"rooms": "2", "floor": "9", "floors_total": "10", "area": "45", "images": [img], "olx_id": ""},
          "promotion": {"is_topped": False}, "view_stats": {"total_views": 3}, "agent": None,
          "nearest_metro": {"name": "Тузель", "distance_source": "district"}}
    ad.update(kw)
    return ad


def hata_page(ads):
    flight = '1:["$","div",null,{"initialListings":' + json.dumps(ads, ensure_ascii=False) + ',"total":3}]'
    half = len(flight) // 2  # the payload comes in several pushes
    pushes = "".join(f'<script>self.__next_f.push([1,{json.dumps(part)}])</script>' for part in (flight[:half], flight[half:]))
    return f"<html><body>{pushes}</body></html>"


class HataTest(unittest.TestCase):
    def test_page(self):
        ads = hata.ads_from_page(hata_page([hata_ad(), hata_ad(id=1, source="olx", properties={"olx_id": "55"})]))
        self.assertEqual(len(ads), 2)
        f = hata.to_found(ads[0], DISTRICTS)
        self.assertIsNone(f.skip)
        p = f.payload
        self.assertEqual((p["rooms"], p["area"], p["floor"], p["floors"], p["price_usd"], p["district_id"]), (2, 45.0, 9, 10, 600, 3))
        self.assertEqual((p["source"], p["channel"], p["url"]), ("hata", "hata.uz", "https://hata.uz/listings/object/arenda-7726724"))
        self.assertEqual(p["photos"], ["https://firsts3.ru/hata-objects/objects/7/a.jpg"])
        self.assertEqual(p["posted_at"], "2026-12-10T08:59:19+05:00")
        self.assertNotIn("landmark", p, "a metro guessed from the district is not a landmark")

    def test_skips(self):
        self.assertEqual(hata.to_found(hata_ad(source="olx"), DISTRICTS).skip, "копия объявления с другого сайта")
        self.assertEqual(hata.to_found(hata_ad(source="cloned"), DISTRICTS).skip, "копия объявления с другого сайта")
        self.assertEqual(hata.to_found(hata_ad(city={"alias": "samarkand"}), DISTRICTS).skip, "не город Ташкент")
        self.assertEqual(hata.to_found(hata_ad(type_deal={"code": "sale"}), DISTRICTS).skip, "не аренда")
        self.assertEqual(hata.to_found(hata_ad(agent={"slug": "a"}), DISTRICTS).payload["owner_kind"], "realtor")
        self.assertEqual(hata.ads_from_page("<html>no flight</html>"), [])

    def test_page_urls_and_run(self):
        self.assertEqual(hata.page_url({}, 0), "https://hata.uz/listings/rent/flats/tashkent")
        self.assertEqual(hata.page_url({}, 2), "https://hata.uz/listings/rent/flats/tashkent?page=3")
        pages = {hata.page_url({}, 0): hata_page([hata_ad(), hata_ad(id=2, source="olx")]), hata.page_url({}, 1): hata_page([])}
        c = FakeClients()
        res = run_parser({**PARSER, "site": "hata"}, c, JohnyFetcher(pages))
        self.assertEqual((res["found"], res["skipped"], c.ingested), (2, 1, [7726724]))


def bb_list_ad(**kw):
    ad = {"id": 351642914, "title": "Сдам 2х комнатную квартиру", "price": {"value": 50000, "currency": "USD"},
          "photos": [{"upload": {"cropUrlTemplate": "https://img.birbir.uz/i/%s/files/2b/ac/x.jpg"}}],
          "publishedAt": 1796896200387, "promotion": {"enabled": False},
          "webUriInfo": {"ru": "ru/tashkent/cat/nedvizhimost/arenda/kvartiry/o/sdam-2kh-351642914"}}
    ad.update(kw)
    return ad


def bb_card(**kw):
    feat = lambda t, v: {"title": t, "featureValues": [{"formattedValue": v}]}  # noqa: E731
    card = {"id": 351642914, "title": "Сдам 2х комнатную квартиру", "region": {"key": "tashkent"},
            "description": "Сдам свою 2х комнатную квартиру, свежий ремонт, техника и мебель.",
            "features": [feat("Площадь", "50 м²"), feat("Комнаты", "2-комнатная"), feat("Этаж", "3"), feat("Этажность здания", "4")],
            "price": {"value": 50000, "currency": "USD"}, "publishedAt": 1796896200387,
            "location": {"point": {"coordinates": [69.285692, 41.292562]}, "description": "Парк Фуркат",
                         "components": [{"kind": 120, "title": "Ташкент"}, {"kind": 210, "title": "Яшнабадский район"}]},
            "path": [{"key": "nedvizhimost"}, {"key": "arenda"}, {"key": "kvartiry"}],
            "photos": [{"upload": {"cropUrlTemplate": "https://img.birbir.uz/i/%s/files/2b/ac/x.jpg"}}], "agency": None, "business": None}
    card.update(kw)
    return card


def bb_page(st):
    return f'<html><script id="__INITIAL_STATE__" type="application/json">{json.dumps(st, ensure_ascii=False)}</script></html>'


class BirbirTest(unittest.TestCase):
    def test_list_and_card(self):
        ads = birbir.ads_from_page(bb_page({"offers": {"offers": {"data": [bb_list_ad()]}}}))
        f = birbir.found_from_list(ads[0])
        self.assertEqual(f.url, "https://birbir.uz/ru/tashkent/cat/nedvizhimost/arenda/kvartiry/o/sdam-2kh-351642914")
        self.assertTrue(f.posted_at.startswith("2026-12-"))
        birbir.apply_card(f, bb_card(), DISTRICTS)
        self.assertIsNone(f.skip)
        p = f.payload
        self.assertEqual((p["rooms"], p["area"], p["floor"], p["floors"], p["price_usd"], p["district_id"]), (2, 50.0, 3, 4, 500, 3))
        self.assertEqual((p["lat"], p["lng"], p["landmark"]), (41.3, 69.3, "Парк Фуркат"))
        self.assertEqual(p["photos"], ["https://img.birbir.uz/i/800x800-fit/files/2b/ac/x.jpg"])

    def test_prices_in_hundredths_and_skips(self):
        new = lambda: birbir.found_from_list(bb_list_ad())  # noqa: E731
        uzs = birbir.apply_card(new(), bb_card(price={"value": 606000000, "currency": "UZS"}), DISTRICTS, rate=12120)
        self.assertEqual(uzs.payload["price_usd"], 500)
        self.assertEqual(birbir.apply_card(new(), bb_card(region={"key": "samarkand"}), DISTRICTS).skip, "не город Ташкент")
        self.assertEqual(birbir.apply_card(new(), bb_card(path=[{"key": "posutochno"}, {"key": "kvartiry"}]), DISTRICTS).skip, "не квартира в аренду")
        self.assertEqual(birbir.apply_card(new(), bb_card(agency={"id": 1}), DISTRICTS).payload["owner_kind"], "realtor")
        self.assertIsNone(birbir.fetch_page(None, {}, 1, DISTRICTS, {}), "no second page: it needs a query string")

    def test_run(self):
        url = "https://birbir.uz/ru/tashkent/cat/nedvizhimost/arenda/kvartiry/o/sdam-2kh-351642914"
        pages = {birbir.page_url({}): bb_page({"offers": {"offers": {"data": [bb_list_ad()]}}}),
                 url: bb_page({"offers": {"offer": {"card": bb_card()}}})}
        c = FakeClients()
        res = run_parser({**PARSER, "site": "birbir"}, c, JohnyFetcher(pages))
        self.assertEqual((res["found"], c.ingested), (1, [351642914]))
