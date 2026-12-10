"""One batch of posts from one source: extract, send to Listings, report the run to Operations."""
from __future__ import annotations

import datetime as dt
import logging

from . import ai_extract, clients
from .extract import Extracted, extract

log = logging.getLogger("pipeline")


def process_batch(posts: list[dict], source_id: int | None = None, districts: list[dict] | None = None, report: bool = True,
                  source_title: str | None = None) -> dict:
    districts = districts or clients.districts()
    started = dt.datetime.now(dt.timezone.utc).isoformat()
    stats = {"posts_in": len(posts), "skipped": 0, "listings_created": 0, "reposts": 0, "errors": 0}
    reasons: dict[str, int] = {}
    error_sample = None
    last_id = 0
    for p in posts:
        last_id = max(last_id, int(p.get("message_id", 0)))
        x = extract(p["text"], districts, p.get("channel"), source_title)
        x = ai_extract.improve(x, p["text"], districts, p.get("channel"))
        if not isinstance(x, Extracted):
            stats["skipped"] += 1
            reasons[x.reason] = reasons.get(x.reason, 0) + 1
            continue
        body = {k: v for k, v in x.to_dict().items() if k != "signals" and v is not None}
        body.update(channel=p["channel"], message_id=int(p["message_id"]), posted_at=p["posted_at"], text=p["text"][:8000], photos=p.get("photos", []))
        try:
            res = clients.ingest(body)
            if res.get("outcome") == "created":
                stats["listings_created"] += 1
            elif res.get("outcome") == "repost":
                stats["reposts"] += 1
        except Exception as err:  # noqa: BLE001 - one bad post must not stop the batch
            stats["errors"] += 1
            error_sample = error_sample or f"{p.get('channel')}/{p.get('message_id')}: {err}"
            log.warning("ingest failed: %s", err)
    status = "ok" if not stats["errors"] else ("partial" if stats["errors"] < len(posts) else "failed")
    run = {**stats, "status": status, "started_at": started, "source_id": source_id, "last_message_id": last_id, "error_sample": error_sample,
           "skip_reasons": reasons or None}
    if report:
        try:
            clients.report_run({k: v for k, v in run.items() if v is not None})
        except Exception as err:  # noqa: BLE001
            log.warning("could not report run: %s", err)
    return run
