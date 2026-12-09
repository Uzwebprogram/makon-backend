"""Site parser worker: runs OLX.uz / joymee.uz parsers on their schedule and on staff request.

Every TICK seconds it asks Operations which parsers are due (interval passed, or "Запустить сейчас"
pressed in the admin panel). A run walks the newest-first listing pages up to max_pages, stops early once
a whole page is older than what the previous run already saw, sends each ad to Listings ingest (one ad
failing never stops the run) and reports progress every few ads. Progress answers whether staff pressed
"Остановить"; the run then ends with status "stopped". Parsers run one at a time, politely (see http.py).

    python -m pipeline.parsers.runner           # loop (all-in-one image starts it)
    python -m pipeline.parsers.runner --once olx  # one run now, for local checks
"""
from __future__ import annotations

import datetime as dt
import logging
import os
import sys
import time
import urllib.error

from .. import clients as default_clients
from . import joymee, olx
from .common import parse_time
from .http import Fetcher, FetchError

log = logging.getLogger("parsers")
SITES = {"olx": olx, "joymee": joymee}
TICK_SECONDS = int(os.environ.get("PARSER_TICK_SECONDS", "20"))
FLUSH_EVERY = 20
OVERLAP = dt.timedelta(minutes=30)  # re-check a little before the cursor: ads may appear with a delay
OUTCOME = {"created": "created", "repost": "repost", "updated_post": "updated"}


def run_parser(p: dict, clients=default_clients, fetcher: Fetcher | None = None) -> dict:
    site = SITES[p["site"]]
    cfg = p.get("config") or {}
    run_id = clients.start_parser_run(p["id"])["id"]
    state = dict(p.get("state") or {})
    cursor = parse_time(state.get("newest"))
    cutoff = cursor - OVERLAP if cursor else None
    newest = cursor
    fetcher = fetcher or Fetcher(int(p.get("delay_ms") or 2500))
    c = {k: 0 for k in ("pages", "requests", "found", "created", "reposts", "updated", "skipped", "failed")}
    buf: dict[str, list] = {"items": [], "errors": []}
    stopped = False
    fatal: str | None = None

    def flush() -> bool:
        c["requests"] = fetcher.requests
        body = {**c, "items": buf["items"], "errors": buf["errors"]}
        buf["items"], buf["errors"] = [], []
        try:
            return bool(clients.parser_progress(run_id, body).get("stop"))
        except Exception as err:  # noqa: BLE001 - losing one progress report must not kill the run
            log.warning("progress report failed: %s", err)
            return False

    def fail(f, reason: str) -> None:
        c["failed"] += 1
        buf["items"].append(f.item("failed", reason=reason[:300]))
        buf["errors"].append(f"{f.external_id}: {reason}"[:500])

    try:
        districts = clients.districts()
        for page in range(int(p.get("max_pages") or 5)):
            try:
                found = site.fetch_page(fetcher, cfg, page, districts, state)
            except FetchError as err:
                buf["errors"].append(f"стр. {page + 1}: {err}"[:500])
                if page == 0:
                    fatal = str(err)
                break
            if not found:
                break
            c["pages"] += 1
            fresh = 0
            for f in found:
                t = parse_time(f.posted_at)
                old = bool(cutoff and t and t <= cutoff)
                if old and site.needs_detail(f):
                    continue  # handled by an earlier run, opening it again costs a request
                if not old and not f.promoted:
                    fresh += 1
                if t and (newest is None or t > newest):
                    newest = t
                c["found"] += 1
                if site.needs_detail(f):
                    try:
                        site.fetch_detail(fetcher, f, cfg, districts, state)
                    except FetchError as err:
                        fail(f, str(err))
                        continue
                if f.skip:
                    c["skipped"] += 1
                    buf["items"].append(f.item("skipped", reason=f.skip))
                else:
                    try:
                        res = clients.ingest(f.payload)
                        outcome = OUTCOME.get(res.get("outcome"), "updated")
                        c[{"created": "created", "repost": "reposts", "updated": "updated"}[outcome]] += 1
                        buf["items"].append(f.item(outcome, listing_id=res.get("listing_id")))
                    except Exception as err:  # noqa: BLE001 - one bad ad must not stop the run
                        fail(f, "ingest: " + clients.error_text(err))
                if len(buf["items"]) >= FLUSH_EVERY and flush():
                    stopped = True
                    break
            if stopped or flush():
                stopped = True
                break
            if cutoff and fresh == 0:
                break  # the whole page was seen by the previous run
    except Exception as err:  # noqa: BLE001
        log.exception("parser %s crashed", p["site"])
        fatal = fatal or f"сбой обработчика: {err}"[:900]

    if fatal and not (c["created"] or c["updated"] or c["reposts"]):
        status = "failed"
    elif stopped:
        status = "stopped"
    elif c["found"] and c["failed"] == c["found"]:
        status, fatal = "failed", fatal or "все объявления с ошибкой"
    elif c["failed"] or fatal:
        status = "partial"
    else:
        status = "ok"
    if newest and status != "failed":
        state["newest"] = newest.isoformat()
    c["requests"] = fetcher.requests
    body = {**c, "items": buf["items"], "errors": buf["errors"], "status": status, "state": state}
    if fatal:
        body["error_sample"] = fatal[:1000]
    clients.finish_parser_run(run_id, body)
    log.info("%s run %s: %s, %s%s", p["site"], run_id, status, c, f" | {fatal}" if fatal else "")
    return {"id": run_id, "status": status, **c}


def tick(clients=default_clients) -> None:
    try:
        items = clients.parsers()
    except Exception as err:  # noqa: BLE001
        log.warning("cannot list parsers: %s", err)
        return
    for p in items:
        if p["site"] not in SITES or not p.get("due") or p.get("running"):
            continue
        try:
            run_parser(p, clients)
        except urllib.error.HTTPError as err:
            if err.code != 409:  # 409: someone else's run is still going
                log.warning("cannot start %s: %s", p["site"], clients.error_text(err))
        except Exception as err:  # noqa: BLE001
            log.warning("parser %s failed to start: %s", p["site"], err)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format='{"level":"%(levelname)s","service":"parsers","msg":"%(message)s"}')
    if len(sys.argv) == 3 and sys.argv[1] == "--once":
        p = next(x for x in default_clients.parsers() if x["site"] == sys.argv[2])
        print(run_parser(p))
        return
    log.info("parser worker started, tick %ss", TICK_SECONDS)
    time.sleep(15)  # let the Node services come up
    while True:
        tick()
        time.sleep(TICK_SECONDS)


if __name__ == "__main__":
    main()
