"""Telegram channel collector: reads the public web preview https://t.me/s/<channel> (no account, no API keys).

Runs as a loop next to the pipeline server. Every minute it asks Operations for the active sources and polls
each one whose poll interval has passed: it walks the preview pages back until it reaches the last message
already seen, then hands the new posts to process_batch (extract -> Listings ingest -> run report).
Only public channels with the web preview enabled can be read this way.
"""
from __future__ import annotations

import datetime as dt
import html
import logging
import os
import re
import time
import urllib.error
import urllib.request

from . import ai_extract, clients
from .process import process_batch

log = logging.getLogger("collector")
UA = "Mozilla/5.0 (compatible; MakonCollector/1.0)"
FIRST_POLL_PAGES = int(os.environ.get("COLLECTOR_FIRST_PAGES", "3"))  # ~20 posts per page
MAX_PAGES = int(os.environ.get("COLLECTOR_MAX_PAGES", "10"))
TICK_SECONDS = int(os.environ.get("COLLECTOR_TICK_SECONDS", "60"))

_MSG = re.compile(r'<div class="tgme_widget_message[^"]*"[^>]*data-post="([^"/]+)/(\d+)"')
_TEXT = re.compile(r'<div class="tgme_widget_message_text[^"]*"[^>]*>(.*?)</div>', re.S)
_TIME = re.compile(r'<time[^>]*datetime="([^"]+)"')
_PHOTO = re.compile(r"""tgme_widget_message_(?:photo_wrap|video_thumb)[^>]*background-image:\s*url\(['"]?([^'")]+)['"]?\)""")
ALBUM_GAP = 15  # an album posted right before its text (ids just below the text post) belongs to that post


def _clean(fragment: str) -> str:
    s = re.sub(r"<br\s*/?>", "\n", fragment)
    s = re.sub(r"<[^>]+>", "", s)
    return html.unescape(s).strip()


def parse_page(page: str) -> list[dict]:
    """Posts on one preview page, oldest first. Posts without text (photo only, service messages) are dropped,
    but many realtors post the photos as an album and the description as the next message: such photos are
    given to that next text post."""
    marks = list(_MSG.finditer(page))
    posts = []
    pending: tuple[int, list[str]] | None = None
    for i, m in enumerate(marks):
        chunk = page[m.end(): marks[i + 1].start() if i + 1 < len(marks) else len(page)]
        t = _TEXT.search(chunk)
        text = _clean(t.group(1)) if t else ""
        if not text:
            pics = _PHOTO.findall(chunk)
            pending = (int(m.group(2)), pics) if pics else None
            continue
        photos = _PHOTO.findall(chunk)
        if not photos and pending and 0 < int(m.group(2)) - pending[0] <= ALBUM_GAP:
            photos = pending[1]
        pending = None
        when = _TIME.search(chunk)
        posts.append({
            "channel": "@" + m.group(1).lower(),
            "message_id": int(m.group(2)),
            "posted_at": when.group(1) if when else dt.datetime.now(dt.timezone.utc).isoformat(),
            "text": text,
            "photos": photos[:10],
        })
    return posts


def fetch(handle: str, before: int | None = None) -> str:
    url = f"https://t.me/s/{handle}" + (f"?before={before}" if before else "")
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Language": "ru,uz;q=0.8"})
    with urllib.request.urlopen(req, timeout=20) as resp:  # noqa: S310 (fixed host)
        return resp.read().decode("utf-8", "replace")


def collect(handle: str, last_seen: int) -> list[dict]:
    """New posts of one channel (message_id > last_seen), oldest first."""
    found: dict[int, dict] = {}
    before = None
    pages = FIRST_POLL_PAGES if last_seen == 0 else MAX_PAGES
    for _ in range(pages):
        batch = parse_page(fetch(handle, before))
        ids = [p["message_id"] for p in batch]
        for p in batch:
            if p["message_id"] > last_seen:
                found[p["message_id"]] = p
        if not ids or min(ids) <= last_seen or before == min(ids):
            break
        before = min(ids)
        time.sleep(1.5)
    return [found[k] for k in sorted(found)]


def _due(src: dict, now: float) -> bool:
    polled = src.get("last_polled_at")
    if not polled:
        return True
    ts = dt.datetime.fromisoformat(str(polled).replace("Z", "+00:00")).timestamp()
    return now - ts >= int(src.get("poll_minutes") or 15) * 60


def tick() -> None:
    now = time.time()
    try:
        sources = [s for s in clients.active_sources() if s.get("handle")]
    except Exception as err:  # noqa: BLE001
        log.warning("cannot list sources: %s", err)
        return
    districts = None
    for src in sources:
        if not _due(src, now):
            continue
        handle = str(src["handle"]).lstrip("@").strip()
        started = dt.datetime.now(dt.timezone.utc).isoformat()
        try:
            posts = collect(handle, int(src.get("last_message_id") or 0))
        except (urllib.error.URLError, TimeoutError, ValueError) as err:
            log.warning("fetch failed for %s: %s", handle, err)
            try:
                clients.report_run({"source_id": src["id"], "started_at": started, "posts_in": 0, "errors": 1, "status": "failed",
                                    "error_sample": f"t.me/s/{handle}: {err}"[:900]})
            except Exception:  # noqa: BLE001
                pass
            continue
        districts = districts or clients.districts()
        run = process_batch(posts, source_id=src["id"], districts=districts, source_title=src.get("title"))
        log.info("%s: %s new posts, %s created, %s reposts, %s skipped", handle, len(posts), run["listings_created"], run["reposts"], run["skipped"])
        time.sleep(2)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format='{"level":"%(levelname)s","service":"collector","msg":"%(message)s"}')
    ai_extract.log_status()
    log.info("collector started, tick %ss", TICK_SECONDS)
    while True:
        tick()
        time.sleep(TICK_SECONDS)


if __name__ == "__main__":
    main()
