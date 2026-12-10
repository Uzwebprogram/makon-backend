"""uybor.uz, realt24.uz, myijara.uz and realting.uz parsers on synthetic pages shaped like the real ones
(no real ads or phone numbers)."""
import json
import unittest

from pipeline.parsers import myijara, realt24, realting, uybor
from pipeline.parsers.runner import run_parser
from tests.test_parsers import DISTRICTS, PARSER, FakeClients, JohnyFetcher


def uybor_ad(**kw):
    ad = {"id": 501, "operationType": "rent", "categoryId": 7, "description": "<p>Сдаётся квартира в Чиланзаре, евроремонт</p>",
          "price": 500, "priceCurrency": "usd", "prices": {"usd": 500, "uzs": 6050000}, "room": "2", "square": 54, "floor": 3,
          "floorTotal": 9, "pricePeriodUnit": "month", "lat": 41.285, "lng": 69.204, "createdAt": "2026-12-09T15:53:46.106Z",
          "district": {"id": 1, "name": {"ru": "Чиланзарский район", "uz": "Chilonzor tumani"}},
          "media": [{"url": "https://api.uybor.uz/api/v1/media/n/1.jpeg"}, {"url": "https://api.uybor.uz/api/v1/media/n/2.jpeg"}],
          "user": {"id": 9, "role": "private", "firstName": "X"}, "moderationStatus": "approved", "isActive": True, "views": 42,
          "isVip": False, "isPremium": False}
    ad.update(kw)
    return ad


class UyborFetcher:
    def __init__(self, pages):
        self.pages, self.requests, self.urls = pages, 0, []

    def get_json(self, url, headers=None):
        self.requests += 1
        self.urls.append(url)
        page = int(url.split("&page=")[1].split("&")[0]) - 1
        return {"results": self.pages[page] if page < len(self.pages) else [], "total": 3}


class UyborTest(unittest.TestCase):
    def test_page_url_filters(self):
        u = uybor.page_url({}, 1)
        for part in ("operationType__eq=rent", "category__eq=7", "region__eq=13", "page=2", "order=createdAt"):
            self.assertIn(part, u)

    def test_fields(self):
        f = uybor.to_found(uybor_ad(), DISTRICTS)
        p = f.payload
        self.assertIsNone(f.skip)
        self.assertEqual((p["rooms"], p["area"], p["floor"], p["floors"], p["price_usd"], p["district_id"]), (2, 54.0, 3, 9, 500, 2))
        self.assertEqual((p["owner_kind"], p["views"], p["source"], p["channel"]), ("owner", 42, "uybor", "uybor.uz"))
        self.assertEqual(p["photos"], ["https://api.uybor.uz/api/v1/media/o/1.jpeg", "https://api.uybor.uz/api/v1/media/o/2.jpeg"], "originals, not the 2.5 KB thumbnails")
        self.assertEqual(p["url"], "https://uybor.uz/listings/501")
        self.assertNotIn("user", f.raw)  # no personal data kept in the run log

    def test_skips(self):
        self.assertEqual(uybor.to_found(uybor_ad(pricePeriodUnit="day"), DISTRICTS).skip, "посуточная аренда")
        self.assertEqual(uybor.to_found(uybor_ad(isActive=False), DISTRICTS).skip, "объявление снято")
        self.assertEqual(uybor.to_found(uybor_ad(operationType="sale"), DISTRICTS).skip, "не аренда")
        self.assertEqual(uybor.to_found(uybor_ad(user={"role": "agent"}), DISTRICTS).payload["owner_kind"], "realtor")
        self.assertNotIn("lat", uybor.to_found(uybor_ad(lat=55.7, lng=37.6), DISTRICTS).payload)  # point outside Tashkent dropped

    def test_run(self):
        f = UyborFetcher([[uybor_ad(), uybor_ad(id=502, room="1")]])
        c = FakeClients()
        res = run_parser({**PARSER, "site": "uybor"}, c, f)
        self.assertEqual((res["found"], res["failed"], len(c.ingested)), (2, 0, 2))


def realt24_page(ads, rent=True):
    key = "addressRouteKey=tashkentcity&categoryType=" + ("rent" if rent else "sale") + "&page=1"
    data = {"props": {"pageProps": {"dehydratedState": {"queries": [
        {"queryKey": ["/menu"], "state": {"data": {}}},
        {"queryKey": ["/properties", key], "state": {"data": {"data": ads}}}]}}}}
    return f'<html><script id="__NEXT_DATA__" type="application/json">{json.dumps(data)}</script></html>'


def realt24_ad(**kw):
    ad = {"id": "25722", "name": "2 xonali kvartira − 46 m², 4/9 qavat", "description": "Chilonzor 9 kvartal, mebel bor",
          "price": {"usd": 600, "uzs": 7200000}, "statusKey": "active", "subCategory": {"key": "flatrent"},
          "address": {"fullAddress": "Toshkent, Chilonzor tumani", "geoLocation": {"latitude": 41.28, "longitude": 69.2}},
          "imageSets": [{"original": "https://storage.realt24.uz/files/a.webp", "w900": "https://storage.realt24.uz/files/a.w900.webp"}],
          "propertyUser": {"role": {"key": "owner"}}, "phone": "+998 90 000 00 00", "viewCount": 7, "tariffKey": "free",
          "publishedAt": "2026-11-28T16:30:08.161152+00:00"}
    ad.update(kw)
    return ad


class Realt24Test(unittest.TestCase):
    def test_page_urls_use_only_page(self):
        self.assertEqual(realt24.page_url({}, 0), "https://realt24.uz/toshkent/ijaraga-olmoq/kvartiralar/")
        self.assertEqual(realt24.page_url({}, 2), "https://realt24.uz/toshkent/ijaraga-olmoq/kvartiralar/?page=3")

    def test_fields_from_name(self):
        ads = realt24.ads_from_page(realt24_page([realt24_ad()]))
        f = realt24.to_found(ads[0], DISTRICTS)
        p = f.payload
        self.assertEqual((p["rooms"], p["area"], p["floor"], p["floors"], p["price_usd"], p["district_id"]), (2, 46.0, 4, 9, 600, 2))
        self.assertEqual((p["owner_kind"], p["phone"], p["url"]), ("owner", "+998900000000", "https://realt24.uz/listing/25722/"))
        self.assertEqual(p["photos"], ["https://storage.realt24.uz/files/a.w900.webp"])

    def test_skips_and_other_queries(self):
        self.assertEqual(realt24.ads_from_page(realt24_page([realt24_ad()], rent=False)), [])
        self.assertEqual(realt24.ads_from_page("<html></html>"), [])
        self.assertEqual(realt24.to_found(realt24_ad(statusKey="archived"), DISTRICTS).skip, "объявление снято")
        self.assertEqual(realt24.to_found(realt24_ad(subCategory={"key": "roomrent"}), DISTRICTS).skip, "не квартира в аренду")
        self.assertTrue(realt24.to_found(realt24_ad(tariffKey="top"), DISTRICTS).promoted)

    def test_unordered_catalogue_is_walked_to_max_pages(self):
        pages = {realt24.page_url({}, i): realt24_page([realt24_ad(id=str(100 + i))]) for i in range(3)}
        c = FakeClients()
        state = {"newest": "2026-12-31T00:00:00+00:00"}  # every ad is "older" than the cursor
        res = run_parser({**PARSER, "site": "realt24", "max_pages": 3, "state": state}, c, JohnyFetcher(pages))
        self.assertEqual(res["pages"], 3)


def myijara_page(ld):
    return f'<html><script type="application/ld+json">{json.dumps({"@type": "WebSite"})}</script>' \
           f'<script type="application/ld+json">{json.dumps(ld)}</script></html>'


def myijara_ld(**kw):
    ld = {"@type": "RealEstateListing", "name": "2 xonali kvartira, 50 m², Chilonzor tuman",
          "description": "2-xonali kvartira, 50 m², 6/8-qavat, Chilonzor tuman, 800 USD/oy.", "datePosted": "2026-12-10T10:57:34+05:00",
          "image": ["https://myijara.uz/storage/media/a.jpg", "https://myijara.uz/storage/media/b.jpg"],
          "about": {"@type": "Apartment", "numberOfRooms": 2, "floorLevel": "6", "floorSize": {"value": 50},
                    "address": {"addressLocality": "Chilonzor tuman", "addressRegion": "Toshkent shahar", "streetAddress": "X ko'chasi"},
                    "geo": {"latitude": 41.29, "longitude": 69.21}},
          "offers": {"price": 800, "priceCurrency": "USD", "businessFunction": "http://purl.org/goodrelations/v1#LeaseOut",
                     "priceSpecification": {"unitText": "MON"}}}
    ld.update(kw)
    return ld


MYIJARA_INDEX = "<sitemapindex><sitemap><loc>https://myijara.uz/sitemap-pages.xml</loc></sitemap>" \
                "<sitemap><loc>https://myijara.uz/sitemap-apartments-1.xml</loc></sitemap></sitemapindex>"
MYIJARA_SM = "<urlset>" \
             "<url><loc>https://myijara.uz/elon/2-xonali-kvartira-50-m2-chilonzor-tuman-5434</loc><lastmod>2026-12-10T10:57:34+05:00</lastmod></url>" \
             "<url><loc>https://myijara.uz/elon/1-xonali-kvartira-30-m2-sergeli-tuman-5001</loc><lastmod>2026-12-01T10:00:00+05:00</lastmod></url>" \
             "<url><loc>https://myijara.uz/elonlar/toshkent-shahar</loc></url></urlset>"


class MyIjaraTest(unittest.TestCase):
    def test_sitemaps(self):
        f = JohnyFetcher({myijara.INDEX: MYIJARA_INDEX, "https://myijara.uz/sitemap-apartments-1.xml": MYIJARA_SM})
        ads = myijara.ads_from_sitemaps(f)
        self.assertEqual([a[0] for a in ads], ["5434", "5001"])
        self.assertNotIn("https://myijara.uz/sitemap-pages.xml", f.urls)

    def test_listing(self):
        from pipeline.parsers.common import Found
        ld = myijara.listing_from_html(myijara_page(myijara_ld()))
        f = myijara.apply_listing(Found(external_id="5434", url="u", title="t", posted_at=""), ld, DISTRICTS)
        p = f.payload
        self.assertIsNone(f.skip)
        self.assertEqual((p["rooms"], p["area"], p["floor"], p["floors"], p["price_usd"], p["district_id"]), (2, 50.0, 6, 8, 800, 2))
        self.assertEqual(p["message_id"], 5434)

    def test_skips(self):
        from pipeline.parsers.common import Found
        new = lambda: Found(external_id="1", url="u", title="t", posted_at="")
        day = myijara_ld(offers={"price": 40, "priceCurrency": "USD", "priceSpecification": {"unitText": "DAY"}})
        self.assertEqual(myijara.apply_listing(new(), day, DISTRICTS).skip, "посуточная аренда")
        sam = myijara_ld(about={**myijara_ld()["about"], "address": {"addressRegion": "Samarqand viloyati"}})
        self.assertEqual(myijara.apply_listing(new(), sam, DISTRICTS).skip, "не город Ташкент")
        self.assertIsNone(myijara.listing_from_html("<html></html>"))

    def test_run(self):
        pages = {myijara.INDEX: MYIJARA_INDEX, "https://myijara.uz/sitemap-apartments-1.xml": MYIJARA_SM,
                 "https://myijara.uz/elon/2-xonali-kvartira-50-m2-chilonzor-tuman-5434": myijara_page(myijara_ld()),
                 "https://myijara.uz/elon/1-xonali-kvartira-30-m2-sergeli-tuman-5001": "<html>removed</html>"}
        c = FakeClients()
        res = run_parser({**PARSER, "site": "myijara"}, c, JohnyFetcher(pages))
        self.assertEqual((res["found"], res["skipped"], len(c.ingested)), (2, 1, 1))


def realting_page(city="Ташкент", title="Долгосрочная аренда Квартира 2 комнаты, 60 м²", price="$1 200", desc="Сдается квартира, Юнусабад, без комиссии"):
    params = [("Город", city), ("Район", "Юнусабадский район"), ("Метро", "Юнусабад (500 м)"), ("Метро", "Минор (~ 900 м)"), ("Этаж", "5"),
              ("Количество комнат", "2"), ("Общая площадь", "60 м²"), ("Количество этажей", "9")]
    block = "".join(f'<div class="fs-small color-dark">{k}</div>\n<div>{v}</div>' for k, v in params)
    return (f'<html><head><meta property="og:title" content="{title}, {price} - Ташкент | #12345"></head><body>{block}'
            f'<div class="description"><div class="readmore word-break" data-more="Узнать больше"><p>{desc}</p></div></div>'
            '<img src="https://static2.realting.com/uploads/bigSlider/a.jpg"><img src="https://static2.realting.com/uploads/bigSlider/a.jpg">'
            '</body></html>')


class RealtingTest(unittest.TestCase):
    def test_newest_sitemaps_only(self):
        index = "".join(f"<sitemap><loc>https://realting.uz/sitemap_estate_{i}.xml</loc></sitemap>" for i in (1, 3, 2))
        sm = lambda ids: "<urlset>" + "".join(f"<url><loc>https://realting.uz/property-to-rent/{i}</loc></url>" for i in ids) + \
            "<url><loc>https://realting.uz/property-for-sale/9</loc></url></urlset>"
        f = JohnyFetcher({realting.INDEX: f"<sitemapindex>{index}</sitemapindex>",
                          "https://realting.uz/sitemap_estate_2.xml": sm([20, 21]), "https://realting.uz/sitemap_estate_3.xml": sm([30])})
        ads = realting.ads_from_sitemaps(f)
        self.assertEqual([a[0] for a in ads], ["30", "21", "20"])
        self.assertNotIn("https://realting.uz/sitemap_estate_1.xml", f.urls)

    def test_page(self):
        from pipeline.parsers.common import Found
        f = realting.apply_page(Found(external_id="12345", url="u", title="t", posted_at="2026-12-01"), realting.parse_page(realting_page()), DISTRICTS)
        p = f.payload
        self.assertIsNone(f.skip)
        self.assertEqual((p["rooms"], p["area"], p["floor"], p["floors"], p["price_usd"], p["district_id"]), (2, 60.0, 5, 9, 1200, 11))
        self.assertEqual((p["owner_kind"], p["landmark"], len(p["photos"])), ("owner", "Юнусабад", 1))
        self.assertEqual(f.title, "Долгосрочная аренда Квартира 2 комнаты, 60 м², $1 200 - Ташкент")
        self.assertIn("без комиссии", p["description"])

    def test_skips(self):
        from pipeline.parsers.common import Found
        new = lambda: Found(external_id="1", url="u", title="t", posted_at="2026-12-01")
        self.assertEqual(realting.apply_page(new(), realting.parse_page(realting_page(city="Самарканд")), DISTRICTS).skip, "не город Ташкент")
        self.assertEqual(realting.apply_page(new(), realting.parse_page(realting_page(title="Офис 100 м²")), DISTRICTS).skip, "не квартира")
        agency = realting.apply_page(new(), realting.parse_page(realting_page(desc="Агентство недвижимости, комиссия 50%")), DISTRICTS)
        self.assertEqual(agency.payload["owner_kind"], "realtor")


if __name__ == "__main__":
    unittest.main()
