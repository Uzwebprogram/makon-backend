"""Nightly check of collected listings against their sources."""
import datetime as dt
import unittest

from pipeline.parsers import recheck
from pipeline.parsers.http import FetchError

NOW = dt.datetime(2026, 12, 10, 22, 5, tzinfo=dt.timezone.utc)  # 03:05 in Tashkent
OLD = "2026-12-01T10:00:00+00:00"
TG_LIVE = '<div class="tgme_widget_message text_not_supported_wrap" data-post="ch/5"><div class="tgme_widget_message_text">2 xonali</div></div>'
TG_GONE = '<div class="tgme_widget_message_error">Post not found</div>'


class Fetcher:
    """pages: url -> body, or url -> int (HTTP error), or url -> (final_url, body) for a redirect."""

    def __init__(self, pages, forbidden=()):
        self.pages, self.forbidden, self.requests, self.urls = pages, forbidden, 0, []

    def allowed(self, url):
        return url not in self.forbidden

    def _hit(self, url):
        self.requests += 1
        self.urls.append(url)
        v = self.pages.get(url, 404)
        if isinstance(v, int):
            raise FetchError(url, f"HTTP {v}", v)
        return v

    def get_page(self, url):
        v = self._hit(url)
        return v if isinstance(v, tuple) else (url, v)

    def get_json(self, url, headers=None):
        return self._hit(url)


class Clients:
    def __init__(self, listings):
        self.listings, self.gone, self.progress, self.finished = listings, [], [], None

    def start_parser_run(self, pid):
        return {"id": 9}

    def recheck_listings(self, after, limit):
        return [x for x in self.listings if x["id"] > after][:limit]

    def recheck_gone(self, listing_id, posts):
        self.gone.append((listing_id, posts))
        listing = next(x for x in self.listings if x["id"] == listing_id)
        return {"archived": len(posts) == len(listing["posts"])}

    def parser_progress(self, run_id, body):
        self.progress.append(body)
        return {"stop": False}

    def finish_parser_run(self, run_id, body):
        self.finished = body

    def error_text(self, err):
        return "ERR"


def tg(ch, mid):
    return {"source": "telegram", "channel": "@" + ch, "message_id": mid, "url": None}


def site(src, mid, url):
    return {"source": src, "channel": src + ".uz", "message_id": mid, "url": url}


class RecheckTest(unittest.TestCase):
    def test_due_at_night_in_tashkent_once(self):
        p = {"status": "active", "config": {"hour": 3}, "last_run_at": None}
        self.assertTrue(recheck.due(p, NOW))
        self.assertFalse(recheck.due(p, NOW - dt.timedelta(hours=2)), "01:05 Tashkent is not the hour")
        self.assertFalse(recheck.due({**p, "last_run_at": (NOW - dt.timedelta(minutes=30)).isoformat()}, NOW), "already ran tonight")
        self.assertTrue(recheck.due({**p, "last_run_at": (NOW - dt.timedelta(hours=23)).isoformat()}, NOW))
        self.assertTrue(recheck.due({**p, "run_requested_at": "x"}, NOW - dt.timedelta(hours=9)), "«Запустить сейчас» works any time")
        self.assertFalse(recheck.due({**p, "status": "paused"}, NOW))

    def test_check_post(self):
        f = Fetcher({"https://t.me/ch/5?embed=1": TG_LIVE, "https://t.me/ch/6?embed=1": TG_GONE,
                     "https://api.uybor.uz/api/v1/listings/7": {"id": 7, "isActive": False},
                     "https://api.uybor.uz/api/v1/listings/8": {"id": 8, "isActive": True, "moderationStatus": "approved"},
                     "https://hata.uz/listings/object/arenda-9": ("https://hata.uz/listings/rent/flats/tashkent", "<html>catalogue</html>"),
                     "https://realt24.uz/listing/10/": ("https://realt24.uz/listing/10", "<html>ad</html>"),
                     "https://top.johny.uz/ad-details/x-11": 403})
        self.assertEqual(recheck.check_post(f, tg("ch", 5))[0], "alive")
        self.assertEqual(recheck.check_post(f, tg("ch", 6)), ("gone", "пост удалён в канале"))
        self.assertEqual(recheck.check_post(f, site("uybor", 7, "https://uybor.uz/listings/7"))[0], "gone")
        self.assertEqual(recheck.check_post(f, site("uybor", 8, "https://uybor.uz/listings/8"))[0], "alive")
        self.assertEqual(recheck.check_post(f, site("hata", 9, "https://hata.uz/listings/object/arenda-9"))[0], "gone", "redirect to the category")
        self.assertEqual(recheck.check_post(f, site("realt24", 10, "https://realt24.uz/listing/10/"))[0], "alive", "trailing slash only")
        self.assertEqual(recheck.check_post(f, site("myijara", 12, "https://myijara.uz/elon/x-12")), ("gone", "страница удалена (HTTP 404)"))
        with self.assertRaises(FetchError):
            recheck.check_post(f, site("johny", 11, "https://top.johny.uz/ad-details/x-11"))
        forbidden = Fetcher({}, forbidden={"https://realting.uz/a-1"})
        self.assertEqual(recheck.check_post(forbidden, site("realting", 1, "https://realting.uz/a-1"))[0], "unknown")
        self.assertEqual(forbidden.requests, 0, "robots.txt: nothing opened")

    def test_run(self):
        listings = [
            {"id": 1, "last_seen_at": OLD, "posts": [tg("ch", 6)]},                                      # deleted post: removed
            {"id": 2, "last_seen_at": OLD, "posts": [tg("ch", 6), tg("ch", 5)]},                         # still in another post
            {"id": 3, "last_seen_at": NOW.isoformat(), "posts": [site("hata", 9, "https://hata.uz/listings/object/arenda-9")]},  # seen today
        ] + [{"id": 10 + i, "last_seen_at": OLD, "posts": [site("olx", 100 + i, f"https://www.olx.uz/d/obyavlenie/x-{100 + i}.html")]} for i in range(5)]
        pages = {"https://t.me/ch/5?embed=1": TG_LIVE, "https://t.me/ch/6?embed=1": TG_GONE}
        pages.update({f"https://www.olx.uz/d/obyavlenie/x-{100 + i}.html": 403 for i in range(5)})
        c, f = Clients(listings), Fetcher(pages)
        res = recheck.run_recheck({"id": 5, "max_pages": 20, "state": {}}, c, f, now=NOW)
        self.assertEqual((res["found"], res["removed"], res["updated"], res["skipped"]), (8, 1, 2, 5))
        self.assertEqual(c.gone[0], (1, [{"channel": "@ch", "message_id": 6}]))
        self.assertEqual(c.gone[1], (2, [{"channel": "@ch", "message_id": 6}]), "listing 2 keeps its live post")
        self.assertNotIn("https://hata.uz/listings/object/arenda-9", f.urls, "seen by the parser today: not opened")
        self.assertEqual(sum("olx.uz" in u for u in f.urls), 3, "a host that answers 403 three times is left alone")
        items = [i for b in c.progress for i in b["items"]] + c.finished["items"]
        removed = next(i for i in items if i["outcome"] == "removed")
        self.assertEqual((removed["listing_id"], removed["reason"]), (1, "пост удалён в канале"))
        self.assertEqual(c.finished["status"], "ok")
