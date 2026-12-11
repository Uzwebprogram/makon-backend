import json
import pathlib
import unittest
import urllib.error

from pipeline.clients import FALLBACK_DISTRICTS
from pipeline.parsers import common, johny, joymee, olx, uysot
from pipeline.parsers.http import Fetcher, FetchError
from pipeline.parsers.runner import run_parser

FIX = pathlib.Path(__file__).parent / "fixtures"
DISTRICTS = FALLBACK_DISTRICTS + [{"id": 6, "aliases": ["sergeli", "сергели", "сергелийский"]}, {"id": 3, "aliases": ["yashnobod", "яшнабад", "яшнабадский"]}]


def fixture(name):
    return json.loads((FIX / name).read_text())


class CommonTest(unittest.TestCase):
    def test_phone(self):
        self.assertEqual(common.norm_phone("+998 90 123-45-67"), "+998901234567")
        self.assertEqual(common.norm_phone("901234567"), "+998901234567")
        self.assertIsNone(common.norm_phone("12345"))
        self.assertEqual(common.phone_from_text("Звоните 90 123 45 67, хозяин"), "+998901234567")
        self.assertEqual(common.phone_from_text("тел:(+998)93-555-11-22"), "+998935551122")
        self.assertIsNone(common.phone_from_text("площадь 123456789012 м"))
        self.assertIsNone(common.phone_from_text("цена 450 000 000 сум"))

    def test_usd(self):
        self.assertEqual(common.usd(300, "UYE"), 300)
        self.assertEqual(common.usd(3_000_000, "UZS", 12000), 250)
        self.assertIsNone(common.usd(None, "UYE"))

    def test_check(self):
        self.assertEqual(common.check({"rooms": 2, "price_usd": 10}, "x"), "цена вне диапазона аренды ($10)")
        self.assertEqual(common.check({"rooms": 2, "price_usd": 400}, "Qizlarni olamiz sheriklikka"), "койко-место / подселение")
        self.assertIsNone(common.check({"rooms": 2, "price_usd": 400}, "2 xonali"))


class OlxTest(unittest.TestCase):
    def setUp(self):
        self.found = olx.parse_page(fixture("olx_offers.json"), DISTRICTS)

    def test_page_url(self):
        self.assertIn("offset=50&limit=50&category_id=1147&region_id=5&city_id=4", olx.page_url({}, 1))
        self.assertIsNone(olx.page_url({}, 20))  # OLX serves 1000 results at most

    def test_promoted_and_skips(self):
        share, sergeli, yunus = self.found
        self.assertTrue(share.promoted)
        self.assertEqual(share.skip, "койко-место / подселение")
        self.assertIsNone(sergeli.skip)
        self.assertIsNone(yunus.skip)

    def test_fields(self):
        p = self.found[1].payload
        self.assertEqual((p["channel"], p["message_id"], p["source"]), ("olx.uz", 67066409, "olx"))
        self.assertEqual((p["rooms"], p["area"], p["floor"], p["floors"], p["price_usd"]), (1, 38.0, 5, 5, 300))
        self.assertEqual(p["district_id"], 6)
        self.assertEqual(p["owner_kind"], "realtor")
        self.assertEqual(p["phone"], "+998901234567")
        self.assertEqual(p["photos"][0], "https://frankfurt.apollo.olxcdn.com/v1/files/488sveqtd4wc1-UZ/image;s=1000x700")
        self.assertNotIn("<br", p["text"])
        self.assertNotIn("lat", p)  # blurred point is not sent

    def test_total_area_not_living_area(self):
        p = self.found[2].payload
        self.assertEqual(p["area"], 42.0)  # "Общая площадь", not "Жилая площадь" (40) or kitchen (4)
        self.assertEqual(p["owner_kind"], "owner")
        self.assertEqual(p["district_id"], 11)
        self.assertEqual(p["phone"], "+998901234567")

    def test_negotiable_price_and_bad_rooms(self):
        ad = fixture("olx_offers.json")["data"][1]
        ad["params"][0]["value"]["arranged"] = True  # "договорная" still has the asking price
        ad["params"][1]["value"]["key"] = "280"      # nonsense in the form, title says 1 комнатная
        f = olx.to_found(ad, DISTRICTS, None)
        self.assertIsNone(f.skip)
        self.assertEqual((f.payload["price_usd"], f.payload["rooms"]), (300, 1))

    def test_uzs_price_uses_olx_rate(self):
        # the UYE ad on the page says 300 у.е. = 3 622 620 сум, so 3 000 000 сум is about $248
        self.assertEqual(self.found[2].payload["price_usd"], 248)


class JoymeeTest(unittest.TestCase):
    def test_list(self):
        found = joymee.parse_list(fixture("joymee_list.json"))
        self.assertEqual([f.external_id for f in found], ["639662", "640131", "612018"])
        self.assertTrue(found[0].promoted)
        self.assertEqual(found[2].skip, "не город Ташкент")
        self.assertTrue(joymee.needs_detail(found[0]))
        self.assertFalse(joymee.needs_detail(found[2]))

    def test_detail(self):
        f = joymee.parse_list(fixture("joymee_list.json"))[0]
        joymee.apply_detail(f, fixture("joymee_detail.json"), DISTRICTS)
        p = f.payload
        self.assertIsNone(f.skip)
        self.assertEqual((p["channel"], p["message_id"], p["url"]), ("joymee.uz", 639662, "https://joymee.uz/announcements/639662"))
        self.assertEqual((p["rooms"], p["area"], p["floor"], p["floors"], p["price_usd"]), (1, 42.0, 2, 9, 300))
        self.assertEqual((p["owner_kind"], p["phone"], p["district_id"]), ("owner", "+998901234567", 3))
        self.assertEqual(p["photos"], ["https://cdn.joymeemedia.uz/a.jpg", "https://cdn.joymeemedia.uz/a2.jpg"])
        self.assertAlmostEqual(p["lat"], 41.2843, places=3)


class FakeFetcher:
    def __init__(self, pages, details=None, fail_pages=()):
        self.pages, self.details, self.fail_pages, self.requests, self.urls = pages, details or {}, fail_pages, 0, []

    def get_json(self, url, headers=None):
        self.requests += 1
        self.urls.append(url)
        if "/announcement/" in url and "?" not in url:
            ad_id = url.rstrip("/").rsplit("/", 1)[1]
            if ad_id not in self.details:
                raise FetchError(url, "HTTP 404", 404)
            return self.details[ad_id]
        page = int(url.split("offset=")[1].split("&")[0]) // 50 if "offset=" in url else int(url.split("page=")[1].split("&")[0]) - 1
        if page in self.fail_pages:
            raise FetchError(url, "HTTP 503, 4 попытки", 503)
        return self.pages[page] if page < len(self.pages) else {"data": [], "results": []}


class FakeClients:
    def __init__(self, stop_after=None, ingest_fail=()):
        self.progress, self.finished, self.ingested = [], None, []
        self.stop_after, self.ingest_fail = stop_after, ingest_fail

    def districts(self):
        return DISTRICTS

    def start_parser_run(self, pid):
        return {"id": 7}

    def ingest(self, payload):
        if payload["message_id"] in self.ingest_fail:
            raise urllib.error.HTTPError("u", 400, "bad", {}, None)
        self.ingested.append(payload["message_id"])
        return {"listing_id": 100 + len(self.ingested), "outcome": "created" if len(self.ingested) == 1 else "updated_post"}

    def parser_progress(self, run_id, body):
        self.progress.append(body)
        return {"stop": self.stop_after is not None and len(self.progress) >= self.stop_after}

    def finish_parser_run(self, run_id, body):
        self.finished = body
        return {"id": run_id}

    def error_text(self, err):
        return "VALIDATION_ERROR"


PARSER = {"id": 1, "site": "olx", "config": {}, "max_pages": 3, "delay_ms": 1000, "state": {}}


class RunnerTest(unittest.TestCase):
    def test_olx_run(self):
        page = fixture("olx_offers.json")
        c = FakeClients()
        res = run_parser(PARSER, c, FakeFetcher([page]))
        self.assertEqual(res["status"], "ok")
        self.assertEqual((res["pages"], res["found"], res["created"], res["updated"], res["skipped"]), (1, 3, 1, 1, 1))
        self.assertEqual(c.finished["state"]["newest"], "2026-12-09T12:09:59+05:00")
        items = [i for b in c.progress + [c.finished] for i in b["items"]]
        self.assertEqual(sorted(i["outcome"] for i in items), ["created", "skipped", "updated"])
        self.assertTrue(all(i["url"].startswith("https://www.olx.uz/") for i in items))

    def test_stops_at_seen_page(self):
        page = fixture("olx_offers.json")
        f = FakeFetcher([page, page, page])
        c = FakeClients()
        run_parser({**PARSER, "state": {"newest": "2026-12-09T13:00:00+05:00"}}, c, f)
        self.assertEqual(len(f.urls), 1)  # page 1 had nothing new, page 2 is not requested

    def test_one_bad_ad_and_bad_page_do_not_stop_the_run(self):
        page = fixture("olx_offers.json")
        c = FakeClients(ingest_fail=(67066409,))
        res = run_parser(PARSER, c, FakeFetcher([page], fail_pages=(1,)))
        self.assertEqual(res["status"], "partial")
        self.assertEqual((res["failed"], res["created"]), (1, 1))
        errors = [e for b in c.progress + [c.finished] for e in b["errors"]]
        self.assertTrue(any("67066409" in e for e in errors))
        self.assertTrue(any("стр. 2" in e for e in errors))

    def test_first_page_down_fails_run(self):
        c = FakeClients()
        res = run_parser(PARSER, c, FakeFetcher([], fail_pages=(0,)))
        self.assertEqual(res["status"], "failed")
        self.assertIn("HTTP 503", c.finished["error_sample"])
        self.assertNotIn("newest", c.finished["state"])

    def test_empty_first_page_fails_run(self):
        # a site that changed its markup returns a page without ads: that is a failure, not "nothing new"
        c = FakeClients()
        res = run_parser(PARSER, c, FakeFetcher([]))
        self.assertEqual(res["status"], "failed")
        self.assertIn("первая страница", c.finished["error_sample"])
        self.assertNotIn("newest", c.finished["state"])

    def test_json_log_lines(self):
        import json, logging
        from pipeline.logfmt import JsonFormatter
        rec = logging.LogRecord("httpx", logging.INFO, "f", 1, 'HTTP Request: POST "HTTP/1.1 200 OK"', None, None)
        line = json.loads(JsonFormatter("parsers").format(rec))
        self.assertEqual((line["level"], line["service"]), ("INFO", "parsers"))
        self.assertIn('"HTTP/1.1 200 OK"', line["msg"])

    def test_staff_stop(self):
        page = fixture("olx_offers.json")
        c = FakeClients(stop_after=1)
        res = run_parser(PARSER, c, FakeFetcher([page, page]))
        self.assertEqual(res["status"], "stopped")
        self.assertEqual(res["pages"], 1)

    def test_joymee_run_opens_only_new_ads(self):
        lst, det = fixture("joymee_list.json"), fixture("joymee_detail.json")
        f = FakeFetcher([lst], details={"639662": det})
        c = FakeClients()
        res = run_parser({**PARSER, "site": "joymee"}, c, f)
        # 639662 ingested, 640131 detail missing -> failed, 612018 outside Tashkent -> skipped without a request
        self.assertEqual((res["created"], res["failed"], res["skipped"]), (1, 1, 1))
        self.assertEqual(sum("?" not in u for u in f.urls), 2)
        self.assertEqual(res["status"], "partial")


class FetcherTest(unittest.TestCase):
    def test_retries_then_gives_up(self):
        calls = []

        def opener(req, timeout):
            calls.append(req.full_url)
            if req.full_url.endswith("/robots.txt"):
                raise urllib.error.HTTPError(req.full_url, 404, "nf", {}, None)
            raise urllib.error.HTTPError(req.full_url, 503, "busy", {}, None)

        f = Fetcher(1000, opener=opener, sleep=lambda s: None)
        with self.assertRaises(FetchError) as ctx:
            f.get_json("https://retry.example/api")
        self.assertEqual(f.requests, 4)
        self.assertIn("HTTP 503", str(ctx.exception))

    def test_robots_disallow(self):
        class R:
            def __init__(self, body): self.body = body
            def read(self): return self.body
            def __enter__(self): return self
            def __exit__(self, *a): return False

        def opener(req, timeout):
            return R(b"User-agent: *\nDisallow: /private/\n")

        f = Fetcher(1000, opener=opener, sleep=lambda s: None)
        with self.assertRaises(FetchError):
            f.get_json("https://robots.example/private/x")
        self.assertEqual(f.requests, 0)

    def test_robots_longest_match_and_wildcards(self):
        from pipeline.parsers.http import Robots
        shop = Robots("User-Agent: *\nAllow: /\nDisallow: /chat\nDisallow: /*?8\nDisallow: /*&8\n")
        self.assertTrue(shop.allowed("https://top.johny.uz/ad-details/x-id1"))
        self.assertTrue(shop.allowed("https://top.johny.uz/sitemap.xml"))
        self.assertFalse(shop.allowed("https://top.johny.uz/toshkent/kvartiralar?877=For+rent"))
        self.assertFalse(shop.allowed("https://top.johny.uz/chat/5"))
        api = Robots("User-agent: *\nDisallow: /storage/chat/\nAllow: /storage/\nDisallow: /\n")
        self.assertFalse(api.allowed("https://top-admin.johny.uz/api/get-item?page=1"))
        self.assertTrue(api.allowed("https://top-admin.johny.uz/storage/item_images/a.jpg"))
        self.assertFalse(api.allowed("https://top-admin.johny.uz/storage/chat/a.mp3"))
        self.assertTrue(Robots("User-agent: *\nDisallow:\n").allowed("https://x.example/a"))
        self.assertTrue(Robots("User-agent: other\nDisallow: /\n").allowed("https://x.example/a"))


if __name__ == "__main__":
    unittest.main()


def johny_page(ad: dict) -> str:
    """A minimal Next.js page: the ad object split across two flight chunks, as the real pages do."""
    flight = json.dumps({"item": ad}, ensure_ascii=False, separators=(",", ":"))
    half = len(flight) // 2
    push = lambda part: '<script>self.__next_f.push([1,%s])</script>' % json.dumps(part)
    return "<html><body>" + push("0:" + flight[:half]) + push(flight[half:]) + "</body></html>"


SITEMAP_XML = """<?xml version="1.0"?><urlset>
<url><loc>https://top.johny.uz</loc><lastmod>2026-12-09T12:00:00.000Z</lastmod></url>
<url><loc>https://top.johny.uz/ad-details/1-xonali-kvartira-ijaraga-beriladi-yashnobod-id6701</loc><lastmod>2026-12-09T10:00:00.000Z</lastmod></url>
<url><loc>https://top.johny.uz/ad-details/1-xonali-kvartira-ijaraga-beriladi-yashnobod-id6701?lang=ru</loc><lastmod>2026-12-09T10:00:00.000Z</lastmod></url>
<url><loc>https://top.johny.uz/ad-details/yunusobodda-6-xonali-kvartira-ijaraga-id6650</loc><lastmod>2026-12-09T11:00:00.000Z</lastmod></url>
<url><loc>https://top.johny.uz/ad-details/4-xonali-kvartira-sotiladi-id6688</loc><lastmod>2026-12-09T11:30:00.000Z</lastmod></url>
<url><loc>https://top.johny.uz/ad-details/lesa-ijaraga-buxoro-id2631</loc><lastmod>2026-12-09T11:40:00.000Z</lastmod></url>
</urlset>"""


class JohnyFetcher:
    def __init__(self, pages: dict):
        self.pages, self.requests, self.urls = pages, 0, []

    def get_text(self, url, headers=None):
        self.requests += 1
        self.urls.append(url)
        if url not in self.pages:
            raise FetchError(url, "HTTP 404", 404)
        return self.pages[url]


class JohnyTest(unittest.TestCase):
    def test_sitemap_keeps_flat_rentals_newest_first(self):
        ads = johny.sitemap_ads(SITEMAP_XML)
        self.assertEqual([a[0] for a in ads], ["6650", "6701"])  # sale, non-flat and ?lang copies dropped

    def test_ad_from_page(self):
        ad = fixture("johny_items.json")["data"]["data"][0]
        got = johny.ad_from_html(johny_page({**ad, "user": {"mobile": "+998"}}), str(ad["id"]))
        self.assertEqual(got["id"], ad["id"])
        self.assertNotIn("user", got)
        self.assertIsNone(johny.ad_from_html("<html></html>", "1"))

    def test_run_reads_sitemap_then_pages(self):
        a, b = fixture("johny_items.json")["data"]["data"][:2]
        b = {**b, "id": 6650}
        f = JohnyFetcher({johny.SITEMAP: SITEMAP_XML,
                          "https://top.johny.uz/ad-details/1-xonali-kvartira-ijaraga-beriladi-yashnobod-id6701": johny_page(a),
                          "https://top.johny.uz/ad-details/yunusobodda-6-xonali-kvartira-ijaraga-id6650": johny_page(b)})
        c = FakeClients()
        res = run_parser({**PARSER, "site": "johny"}, c, f)
        self.assertEqual((res["found"], res["skipped"], res["failed"], len(c.ingested)), (2, 0, 0, 2))
        self.assertEqual(f.urls[0], johny.SITEMAP)
        self.assertTrue(all("top-admin" not in u for u in f.urls))

    def test_items(self):
        ads = fixture("johny_items.json")["data"]["data"]
        a, b, sale, region = [johny.to_found(x, DISTRICTS, 12100) for x in ads]
        self.assertIsNone(a.skip)
        p = a.payload
        self.assertEqual((p["source"], p["channel"], p["message_id"]), ("johny", "top.johny.uz", 6701))
        self.assertEqual(p["url"], "https://top.johny.uz/ad-details/1-xonali-kvartira-ijaraga-beriladi-yashnobod-id6701")
        self.assertEqual((p["rooms"], p["area"], p["floor"], p["floors"], p["price_usd"]), (1, 35.0, 1, 1, 350))
        self.assertEqual(p["owner_kind"], "realtor")
        self.assertEqual(p["phone"], "+998955055514")
        self.assertEqual(p["views"], 7)
        self.assertEqual(p["district_id"], 3)
        self.assertEqual(len(p["photos"]), 2)  # the cover repeated in the gallery counts once
        self.assertEqual((b.payload["rooms"], b.payload["price_usd"], b.payload["owner_kind"]), (6, 500, "owner"))
        self.assertEqual(sale.skip, "не аренда")
        self.assertEqual(region.skip, "не город Ташкент")


class UysotTest(unittest.TestCase):
    def test_complexes(self):
        data = fixture("uysot_complexes.json")["data"]["data"]
        items = [uysot.to_item(c, DISTRICTS, {}, 12500) for c in data]
        self.assertIsNone(items[1])
        t = items[0]
        self.assertEqual(t["name"], "Turon")
        self.assertEqual(t["developer"], "Renaissance Buildings")
        self.assertEqual(t["district_id"], 5)
        self.assertEqual(t["price_m2_usd"], round(645000000 / 43 / 12500))
        self.assertEqual(t["website"], "https://uysot.uz/gorod-tashkent/novostroyki/turon-668")
        self.assertEqual(t["photo"], "https://src2.marketplace.uysot.uz/image/a.webp")

    def test_run_imports_pages(self):
        page = fixture("uysot_complexes.json")

        class F:
            requests = 0
            def get_json(self, url, headers=None):
                self.requests += 1
                return page if "page=1" in url else {"data": {"data": [], "total": 2}}

        class C(FakeClients):
            def import_complexes(self, items):
                self.imported = items
                return {"created": len(items), "updated": 0, "failed": 0}

        c = C()
        res = run_parser({"id": 4, "site": "uysot", "config": {"city": "gorod-tashkent"}, "max_pages": 5, "delay_ms": 1000, "state": {}}, c, F())
        self.assertEqual(res["status"], "ok")
        self.assertEqual((res["created"], res["found"]), (1, 1))
        self.assertEqual(c.imported[0]["name"], "Turon")


class SelectionRunTest(unittest.TestCase):
    def test_queued_ads_go_through_selection(self):
        ads = fixture("johny_items.json")["data"]["data"]
        urls = {f"https://top.johny.uz/ad-details/kvartira-ijaraga-id{a['id']}": johny_page(a) for a in ads}
        sm = "<urlset>" + "".join(f"<url><loc>{u}</loc><lastmod>2026-12-09T1{i}:00:00Z</lastmod></url>" for i, u in enumerate(urls)) + "</urlset>"
        fetcher = JohnyFetcher({johny.SITEMAP: sm, **urls})

        class C(FakeClients):
            def ingest(self, payload):
                self.ingested.append(payload["message_id"])
                return {"listing_id": None, "outcome": "queued"}
            def select_candidates(self):
                return {"published": 1, "duplicates": 1, "rejected": 0}

        c = C()
        res = run_parser({"id": 3, "site": "johny", "config": {}, "max_pages": 2, "delay_ms": 1000, "state": {}}, c, fetcher)
        self.assertEqual(res["status"], "ok")
        self.assertEqual((res["queued"], res["published"], res["duplicates"], res["skipped"]), (2, 1, 1, 2))
        self.assertEqual(c.finished["published"], 1)
        self.assertTrue(all(i["outcome"] in ("queued", "skipped") for p in c.progress for i in p["items"]))
