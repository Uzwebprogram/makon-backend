"""Calls to the Node services over the internal network (X-Internal-Token)."""
from __future__ import annotations

import json
import os
import urllib.error
import urllib.request

INTERNAL_TOKEN = os.environ.get("INTERNAL_TOKEN", "")
LISTINGS_URL = os.environ.get("LISTINGS_URL", "http://listings:3200").rstrip("/")
OPERATIONS_URL = os.environ.get("OPERATIONS_URL", "http://operations:3400").rstrip("/")

FALLBACK_DISTRICTS = [
    {"id": 2, "aliases": ["chilonzor", "chilanzar", "чиланзар", "чилонзор"]},
    {"id": 5, "aliases": ["mirzo ulugbek", "ulugbek", "мирзо-улугбек", "улугбек"]},
    {"id": 7, "aliases": ["shayxontohur", "шайхантахур", "чорсу", "chorsu"]},
    {"id": 10, "aliases": ["yakkasaroy", "яккасарай"]},
    {"id": 11, "aliases": ["yunusobod", "yunusabad", "юнусабад", "юнусобод"]},
]


def call(base: str, path: str, body: dict | None = None, timeout: float = 8.0) -> dict:
    req = urllib.request.Request(
        base + path,
        data=None if body is None else json.dumps(body).encode(),
        method="GET" if body is None else "POST",
        headers={"x-internal-token": INTERNAL_TOKEN, "content-type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310 (internal URL from config)
        return json.loads(resp.read() or b"{}")


def districts() -> list[dict]:
    try:
        return call(LISTINGS_URL, "/internal/v1/districts")["items"]
    except (urllib.error.URLError, KeyError, TimeoutError, json.JSONDecodeError):
        return FALLBACK_DISTRICTS


def ingest(payload: dict) -> dict:
    return call(LISTINGS_URL, "/internal/v1/ingest", payload)


def active_sources() -> list[dict]:
    return call(OPERATIONS_URL, "/internal/v1/sources")["items"]


def report_run(run: dict) -> None:
    call(OPERATIONS_URL, "/internal/v1/pipeline-runs", run)


# ---- site parsers (Operations keeps their schedule and run log) ----
def parsers() -> list[dict]:
    return call(OPERATIONS_URL, "/internal/v1/parsers")["items"]


def start_parser_run(parser_id: int) -> dict:
    return call(OPERATIONS_URL, f"/internal/v1/parsers/{parser_id}/runs", {})


def parser_progress(run_id: int, body: dict) -> dict:
    return call(OPERATIONS_URL, f"/internal/v1/parser-runs/{run_id}/progress", body, timeout=20)


def finish_parser_run(run_id: int, body: dict) -> dict:
    return call(OPERATIONS_URL, f"/internal/v1/parser-runs/{run_id}/finish", body, timeout=20)


def select_candidates() -> dict:
    """Selection pass in Listings: only the best site ads reach the catalogue, duplicates are dropped."""
    return call(LISTINGS_URL, "/internal/v1/candidates/select", {}, timeout=60)


def import_complexes(items: list[dict]) -> dict:
    return call(LISTINGS_URL, "/internal/v1/complexes/import", {"items": items}, timeout=30)


def recheck_listings(after: int, limit: int = 200) -> list[dict]:
    """Collected listings still in the catalogue, with every post they came from (nightly check)."""
    return call(LISTINGS_URL, f"/internal/v1/recheck/listings?after={int(after)}&limit={int(limit)}", timeout=30)["items"]


def recheck_gone(listing_id: int, posts: list[dict]) -> dict:
    return call(LISTINGS_URL, "/internal/v1/recheck/gone", {"listing_id": listing_id, "posts": posts}, timeout=20)


def error_text(err: Exception) -> str:
    """Readable reason from a failed internal call (the service's error code and field)."""
    if isinstance(err, urllib.error.HTTPError):
        try:
            e = json.loads(err.read() or b"{}").get("error", {})
            details = e.get("details") or {}
            return f"{e.get('code', 'HTTP ' + str(err.code))}" + (f": {details.get('field')}" if details.get("field") else "")
        except (ValueError, AttributeError):
            return f"HTTP {err.code}"
    return str(err)[:300]
