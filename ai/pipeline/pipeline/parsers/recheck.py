"""Nightly check: is each collected listing still on its source?

Once a night (config "hour", Tashkent time; any time when staff press «Запустить сейчас») the worker lists the
listings still in the catalogue with every post they came from, and opens each post where the source allows it:

- a Telegram post: https://t.me/<channel>/<id>?embed=1 shows "Post not found" once the post is deleted;
- uybor.uz: its public API answers 404 (or isActive false) for a removed ad;
- joymee.uz: its public API answers 404;
- any other site: the ad page itself; 404/410, or a redirect away from the ad (to the category), means removed.

A site ad that a parser saw again in the last day is on the site: it is not opened. Pages robots.txt forbids are
not opened (the listing stays). A site that answers 403 three times in a row (it blocks the server's IP, like
OLX) is left alone for the rest of the run. A listing leaves the catalogue (archived, 'source_removed') only when
every post it came from is gone; when the ad shows up on its site again, ingest brings it back.
"""
from __future__ import annotations

import datetime as dt
import logging
import re
from urllib.parse import urlsplit

from .http import Fetcher, FetchError

log = logging.getLogger("parsers")
KIND = "recheck"
TASHKENT = dt.timezone(dt.timedelta(hours=5))
FRESH = dt.timedelta(hours=24)  # a site ad a parser saw this recently is still online
BLOCKED_AFTER = 3               # 403s in a row before a host is skipped for the rest of the run
PAGE = 200
FLUSH_EVERY = 25
GONE_STATUS = (404, 410)
_TG_ERROR = re.compile(r"tgme_widget_message_error")
_TG_POST = re.compile(r"tgme_widget_message[\s\"]")


def due(p: dict, now: dt.datetime | None = None) -> bool:
    """Staff asked for a run, or it is the configured night hour in Tashkent and no run happened in the last 20 hours."""
    if p.get("run_requested_at"):
        return True
    if p.get("status") != "active":
        return False
    now = now or dt.datetime.now(dt.timezone.utc)
    hour = int((p.get("config") or {}).get("hour", 3))
    if now.astimezone(TASHKENT).hour != hour:
        return False
    last = p.get("last_run_at")
    if not last:
        return True
    try:
        t = dt.datetime.fromisoformat(str(last).replace("Z", "+00:00"))
    except ValueError:
        return True
    return now - t >= dt.timedelta(hours=20)


def check_url(post: dict) -> str | None:
    """The URL that tells whether this post is still up, or None when there is nothing to open."""
    src, mid = post.get("source"), post.get("message_id")
    if src == "telegram":
        ch = (post.get("channel") or "").lstrip("@")
        return f"https://t.me/{ch}/{mid}?embed=1" if ch and mid else None
    if src == "uybor":
        return f"https://api.uybor.uz/api/v1/listings/{mid}"
    if src == "joymee":
        return f"https://api.joymee.uz/api/v1/announcement/{mid}/"
    url = post.get("url") or ""
    return url if url.startswith("https://") else None


def _moved_away(asked: str, final: str, mid) -> bool:
    a, f = urlsplit(asked), urlsplit(final)
    if (a.netloc, a.path.rstrip("/")) == (f.netloc, f.path.rstrip("/")):
        return False
    return str(mid) not in final  # still the same ad when the new address keeps its id (slug change, trailing slash)


def check_post(fetcher, post: dict) -> tuple[str, str | None]:
    """('alive'|'gone'|'unknown', reason). Raises FetchError only for errors that say nothing about the ad."""
    url = check_url(post)
    if not url:
        return "unknown", "нет ссылки на источник"
    if not fetcher.allowed(url):
        return "unknown", "robots.txt запрещает открывать объявление"
    try:
        if post.get("source") == "uybor":
            ad = fetcher.get_json(url)
            if ad.get("isActive") is False or ad.get("moderationStatus") in ("rejected", "archived", "deleted", "blocked"):
                return "gone", "снято на сайте"
            return "alive", None
        final, body = fetcher.get_page(url)
    except FetchError as err:
        if err.status in GONE_STATUS:
            return "gone", f"страница удалена (HTTP {err.status})"
        raise
    if post.get("source") == "telegram":
        if _TG_ERROR.search(body):
            return "gone", "пост удалён в канале"
        return ("alive", None) if _TG_POST.search(body) else ("unknown", "непонятный ответ Telegram")
    if _moved_away(url, final, post.get("message_id")):
        return "gone", "объявление снято (перенаправление)"
    return "alive", None


def _fresh(last_seen: str | None, now: dt.datetime) -> bool:
    try:
        return bool(last_seen) and now - dt.datetime.fromisoformat(str(last_seen).replace("Z", "+00:00")) < FRESH
    except ValueError:
        return False


def run_recheck(p: dict, clients, fetcher: Fetcher | None = None, now: dt.datetime | None = None) -> dict:
    run_id = clients.start_parser_run(p["id"])["id"]
    fetcher = fetcher or Fetcher(int(p.get("delay_ms") or 2000))
    now = now or dt.datetime.now(dt.timezone.utc)
    c = {k: 0 for k in ("pages", "requests", "found", "updated", "skipped", "failed", "removed")}
    buf: dict[str, list] = {"items": [], "errors": []}
    blocked: dict[str, int] = {}
    stopped = False
    fatal: str | None = None
    max_listings = int(p.get("max_pages") or 20) * PAGE

    def flush() -> bool:
        c["requests"] = fetcher.requests
        body = {**c, "items": buf["items"], "errors": buf["errors"]}
        buf["items"], buf["errors"] = [], []
        try:
            return bool(clients.parser_progress(run_id, body).get("stop"))
        except Exception as err:  # noqa: BLE001 - losing one progress report must not kill the run
            log.warning("progress report failed: %s", err)
            return False

    def item(listing: dict, outcome: str, reason: str | None = None, url: str | None = None) -> dict:
        posts = listing.get("posts") or []
        row = {"external_id": str(listing["id"]), "listing_id": listing["id"], "outcome": outcome, "reason": reason,
               "url": url or next((x.get("url") for x in posts if x.get("url")), None),
               "title": ", ".join(sorted({x.get("channel") or "" for x in posts}))[:200]}
        return {k: v for k, v in row.items() if v is not None}

    after = 0
    try:
        while not stopped and c["found"] < max_listings:
            listings = clients.recheck_listings(after, PAGE)
            if not listings:
                break
            c["pages"] += 1
            for listing in listings:
                after = max(after, int(listing["id"]))
                c["found"] += 1
                verdicts: list[tuple[dict, str, str | None]] = []
                for post in listing.get("posts") or []:
                    host = urlsplit(check_url(post) or "").netloc
                    if post.get("source") != "telegram" and _fresh(listing.get("last_seen_at"), now):
                        verdicts.append((post, "alive", None))
                    elif host and blocked.get(host, 0) >= BLOCKED_AFTER:
                        verdicts.append((post, "unknown", "сайт закрыл доступ серверу (HTTP 403)"))
                    else:
                        try:
                            v, why = check_post(fetcher, post)
                            blocked[host] = 0
                        except FetchError as err:
                            if err.status == 403:
                                blocked[host] = blocked.get(host, 0) + 1
                            v, why = "unknown", err.reason[:200]
                        verdicts.append((post, v, why))
                    if verdicts[-1][1] == "alive":
                        break  # one live post keeps the listing
                gone = [(post, why) for post, v, why in verdicts if v == "gone"]
                if any(v == "alive" for _, v, _ in verdicts):
                    c["updated"] += 1
                    if gone:  # the flat is still posted elsewhere; note the deleted copy so it is not opened again
                        try:
                            clients.recheck_gone(listing["id"], [{"channel": x["channel"], "message_id": x["message_id"]} for x, _ in gone])
                        except Exception as err:  # noqa: BLE001
                            log.warning("recheck_gone %s: %s", listing["id"], err)
                    continue
                unknown = [why for _, v, why in verdicts if v == "unknown"]
                if gone:
                    try:
                        res = clients.recheck_gone(listing["id"], [{"channel": x["channel"], "message_id": x["message_id"]} for x, _ in gone])
                    except Exception as err:  # noqa: BLE001 - one bad call must not stop the run
                        c["failed"] += 1
                        buf["items"].append(item(listing, "failed", "listings: " + clients.error_text(err)))
                        continue
                    if res.get("archived"):
                        c["removed"] += 1
                        buf["items"].append(item(listing, "removed", gone[0][1], gone[0][0].get("url") or check_url(gone[0][0])))
                        continue
                c["skipped"] += 1
                buf["items"].append(item(listing, "skipped", unknown[0] if unknown else "нет ссылки на источник"))
                if len(buf["items"]) >= FLUSH_EVERY and flush():
                    stopped = True
                    break
            if not stopped and flush():
                stopped = True
    except Exception as err:  # noqa: BLE001
        log.exception("recheck crashed")
        fatal = f"сбой проверки: {err}"[:900]

    status = "failed" if fatal and not c["found"] else "stopped" if stopped else "partial" if fatal or c["failed"] else "ok"
    c["requests"] = fetcher.requests
    body = {**c, "items": buf["items"], "errors": buf["errors"], "status": status, "state": p.get("state") or {}}
    if fatal:
        body["error_sample"] = fatal[:1000]
    clients.finish_parser_run(run_id, body)
    log.info("recheck run %s: %s, %s%s", run_id, status, c, f" | {fatal}" if fatal else "")
    return {"id": run_id, "status": status, **c}
