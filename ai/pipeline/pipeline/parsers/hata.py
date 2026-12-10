"""hata.uz: flat rentals in Tashkent city.

robots.txt forbids /api/, the search page, *.json and /_next/, and allows the catalogue
(/listings/rent/flats/tashkent, ?page=N) and the ad pages. The catalogue is a Next.js (app router) page
whose flight data carries the ads in full ("initialListings"): description, price in dollars, rooms, area,
floor, district, photos, agent. Hata is itself an aggregator: most ads are copies of OLX ads
(source "olx" / "cloned"). Those are skipped: we take only the ads posted on Hata itself. The order is
not strictly by date, so a run walks its pages without stopping early (ORDERED = False).
"""
from __future__ import annotations

import datetime as dt
import json
import re

from .common import Found, district_id, finish, payload_base, to_float, to_int, usd

SITE = "hata"
HOST = "hata.uz"
BASE = "https://hata.uz"
ORDERED = False
COPIES = {"olx", "cloned"}  # ads Hata copied from other sites
_FLIGHT = re.compile(r'self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)')
TASHKENT = dt.timezone(dt.timedelta(hours=5))


def page_url(cfg: dict, page: int) -> str:
    path = cfg.get("path", "/listings/rent/flats/tashkent")
    return BASE + path + (f"?page={page + 1}" if page else "")


def flight_text(page_html: str) -> str:
    """The React flight payload of an app-router page, joined back into one string."""
    out = []
    for chunk in _FLIGHT.findall(page_html):
        try:
            out.append(json.loads(f'"{chunk}"'))
        except ValueError:
            continue
    return "".join(out)


def ads_from_page(page_html: str) -> list[dict]:
    s = flight_text(page_html)
    start = s.find('"initialListings":')
    if start < 0:
        return []
    try:
        ads, _ = json.JSONDecoder().raw_decode(s, start + len('"initialListings":'))
    except ValueError:
        return []
    return [a for a in ads if isinstance(a, dict) and a.get("id")] if isinstance(ads, list) else []


def _photos(images) -> list[str]:
    out = []
    for im in images or []:
        if isinstance(im, str):
            try:
                im = json.loads(im)
            except ValueError:
                im = {"original": im} if im.startswith("https://") else {}
        if isinstance(im, dict) and (im.get("original") or "").startswith("https://"):
            out.append(im["original"])
    return out


def _posted(s: str | None) -> str:
    if not s:
        return ""
    try:
        t = dt.datetime.fromisoformat(s)
    except ValueError:
        return ""
    return (t if t.tzinfo else t.replace(tzinfo=TASHKENT)).isoformat()


def to_found(ad: dict, districts: list[dict], deal: str = "rent", rate: float | None = None) -> Found:
    code = ad.get("code") or f"object-{ad['id']}"
    title = (ad.get("localized_title") or ad.get("title") or "").strip()
    desc = (ad.get("localized_description") or ad.get("description") or "").strip()
    props = ad.get("properties") or {}
    area = ad.get("area") or {}
    city = ad.get("city") or {}
    f = Found(external_id=str(ad["id"]), url=f"{BASE}/listings/object/{code}", title=title or code, posted_at=_posted(ad.get("created_at")),
              promoted=bool((ad.get("promotion") or {}).get("is_topped")), raw=ad)
    if (ad.get("source") or "") in COPIES or props.get("olx_id"):
        f.skip = "копия объявления с другого сайта"
        return f
    if (ad.get("status") or {}).get("code") not in (None, "active") or ad.get("is_expired"):
        f.skip = "объявление снято"
        return f
    if (ad.get("type_deal") or {}).get("code") not in (None, "rent"):
        f.skip = "не аренда"
        return f
    if city.get("alias") not in (None, "tashkent"):
        f.skip = "не город Ташкент"
        return f
    currency = "USD" if (ad.get("currency") or "$$") in ("$$", "$", "USD", "у.е.") else "UZS"
    metro = (ad.get("nearest_metro") or {}).get("name")
    payload = payload_base(SITE, HOST, ad["id"], f.url, f.posted_at, title, desc, deal)
    payload.update({
        "photos": _photos(props.get("images")),
        "rooms": to_int(props.get("rooms")), "area": to_float(props.get("area")),
        "floor": to_int(props.get("floor")), "floors": to_int(props.get("floors_total")),
        "price_usd": usd(to_float(ad.get("price")), currency, rate),
        "district_id": district_id([area.get("full_title"), area.get("title"), ad.get("address"), desc], districts),
        "owner_kind": "realtor" if ad.get("agent") else "unknown",
        "lat": to_float(ad.get("latitude")), "lng": to_float(ad.get("longitude")),
        "views": to_int((ad.get("view_stats") or {}).get("total_views")),
    })
    if not payload.get("landmark") and metro and (ad.get("nearest_metro") or {}).get("distance_source") != "district":
        payload["landmark"] = f"м. {metro}"
    return finish(f, payload, f"{title}\n{desc}")


def fetch_page(fetcher, cfg: dict, page: int, districts: list[dict], state: dict) -> list[Found] | None:
    ads = ads_from_page(fetcher.get_text(page_url(cfg, page)))
    return [to_found(a, districts, cfg.get("deal", "rent"), state.get("uzs_per_usd")) for a in ads] or None


def needs_detail(f: Found) -> bool:
    return False


def fetch_detail(fetcher, f: Found, cfg: dict, districts: list[dict], state: dict) -> Found:
    return f
