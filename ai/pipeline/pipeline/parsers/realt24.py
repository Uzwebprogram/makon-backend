"""realt24.uz: flat rentals in Tashkent city.

The site's robots.txt allows the catalogue pages with `?page=N` only (every other query is forbidden), and
those pages are rendered on the server (Next.js) with the ads in __NEXT_DATA__ (react-query state): name
("2 xonali kvartira − 46 m², 4/9 qavat"), price in dollars, description, phone, exact point, photos, views
and who posted (owner / realtor). The catalogue is ordered by "recommended", not by date, so a run walks
its pages without stopping early (ORDERED = False).
"""
from __future__ import annotations

import re

from .common import Found, clean_html, district_id, finish, next_data, norm_phone, payload_base, to_float, to_int

SITE = "realt24"
HOST = "realt24.uz"
BASE = "https://realt24.uz"
ORDERED = False
NAME = re.compile(r"(\d+)\s*xonali.*?(\d+(?:[.,]\d+)?)\s*m²(?:.*?(\d+)\s*/\s*(\d+)\s*qavat)?", re.I | re.S)
OWNER = {"owner": "owner", "realtor": "realtor", "agency": "realtor", "developer": "realtor"}


def page_url(cfg: dict, page: int) -> str:
    path = cfg.get("path", "/toshkent/ijaraga-olmoq/kvartiralar/")
    return BASE + path + (f"?page={page + 1}" if page else "")


def ads_from_page(page_html: str) -> list[dict]:
    data = next_data(page_html) or {}
    for q in (((data.get("props") or {}).get("pageProps") or {}).get("dehydratedState") or {}).get("queries") or []:
        key = q.get("queryKey") or []
        if key and key[0] == "/properties" and "categoryType=rent" in str(key[1:]):
            return ((q.get("state") or {}).get("data") or {}).get("data") or []
    return []


def to_found(ad: dict, districts: list[dict], deal: str = "rent") -> Found:
    name = (ad.get("name") or "").strip()
    desc = clean_html(ad.get("description"))
    addr = ad.get("address") or {}
    geo = addr.get("geoLocation") or {}
    f = Found(external_id=str(ad["id"]), url=f"{BASE}/listing/{ad['id']}/", title=name, posted_at=ad.get("publishedAt") or ad.get("createdAt") or "",
              promoted=(ad.get("tariffKey") or "free") != "free", raw=ad)
    if ad.get("statusKey") not in (None, "active") or ad.get("isHidden"):
        f.skip = "объявление снято"
        return f
    if (ad.get("subCategory") or {}).get("key") not in (None, "flatrent"):
        f.skip = "не квартира в аренду"
        return f
    m = NAME.search(name)
    payload = payload_base(SITE, HOST, ad["id"], f.url, f.posted_at, name, desc, deal)
    payload.update({
        "photos": [i.get("w900") or i.get("original") for i in ad.get("imageSets") or []],
        "rooms": int(m.group(1)) if m else None, "area": to_float(m.group(2).replace(",", ".")) if m else None,
        "floor": to_int(m.group(3)) if m and m.group(3) else None, "floors": to_int(m.group(4)) if m and m.group(4) else None,
        "price_usd": to_int((ad.get("price") or {}).get("usd")),
        "district_id": district_id([addr.get("fullAddress"), name, desc], districts),
        "owner_kind": OWNER.get(((((ad.get("propertyUser") or {}).get("role")) or {}).get("key") or ""), "unknown"),
        "phone": norm_phone(ad.get("phone")) or payload["phone"],
        "views": to_int(ad.get("viewCount")), "lat": to_float(geo.get("latitude")), "lng": to_float(geo.get("longitude")),
    })
    return finish(f, payload, f"{name}\n{desc}")


def fetch_page(fetcher, cfg: dict, page: int, districts: list[dict], state: dict) -> list[Found] | None:
    ads = ads_from_page(fetcher.get_text(page_url(cfg, page)))
    return [to_found(a, districts, cfg.get("deal", "rent")) for a in ads] or None


def needs_detail(f: Found) -> bool:
    return False


def fetch_detail(fetcher, f: Found, cfg: dict, districts: list[dict], state: dict) -> Found:
    return f
