"""uybor.uz: flat rentals in Tashkent city.

The site (Next.js) loads its catalogue from the public API https://api.uybor.uz (no robots.txt on that
host; the site's own robots.txt allows the listing pages). One list call, newest first, gives everything:
rooms, area, floor, district, exact point, photos, views and who posted (private / agent / company).
Filters: operation "rent", category 7 (квартиры), region 13 (город Ташкент), monthly price only.
"""
from __future__ import annotations

from urllib.parse import urlencode

from .common import Found, clean_html, district_id, finish, payload_base, to_float, to_int, usd

SITE = "uybor"
HOST = "uybor.uz"
API = "https://api.uybor.uz/api/v1/listings"
PAGE_SIZE = 20
HEADERS = {"Referer": "https://uybor.uz/", "Origin": "https://uybor.uz"}
OWNER = {"private": "owner", "agent": "realtor", "company": "realtor"}


def page_url(cfg: dict, page: int) -> str:
    q = {"mode": "search", "limit": PAGE_SIZE, "page": page + 1, "order": "createdAt", "embed": "district,media,user",
         "operationType__eq": cfg.get("operation", "rent"), "category__eq": cfg.get("category", 7), "region__eq": cfg.get("region", 13)}
    return API + "?" + urlencode(q)


def ad_url(ad_id) -> str:
    return f"https://uybor.uz/listings/{ad_id}"


def _name(v) -> str | None:
    return (v or {}).get("name", {}).get("ru") if isinstance(v, dict) else None


def to_found(ad: dict, districts: list[dict], rate: float | None = None, deal: str = "rent") -> Found:
    desc = clean_html(ad.get("description"))
    rooms = to_int(ad.get("room"))
    title = f"{rooms}-комн. квартира" if rooms else "Квартира"
    f = Found(external_id=str(ad["id"]), url=ad_url(ad["id"]), title=title, posted_at=ad.get("createdAt") or "",
              promoted=bool(ad.get("isVip") or ad.get("isPremium")), raw={k: v for k, v in ad.items() if k != "user"})
    if ad.get("moderationStatus") not in (None, "approved") or ad.get("isActive") is False:
        f.skip = "объявление снято"
        return f
    if ad.get("operationType") not in (None, deal):
        f.skip = "не аренда"
        return f
    if deal == "rent" and ad.get("pricePeriodUnit") not in (None, "month"):
        f.skip = "посуточная аренда"
        return f
    prices = ad.get("prices") or {}
    price = to_float(prices.get("usd")) if prices.get("usd") else None
    payload = payload_base(SITE, HOST, ad["id"], f.url, f.posted_at, title, desc, deal)
    payload.update({
        "photos": [original_photo(m.get("url")) for m in ad.get("media") or [] if m.get("url")],
        "rooms": rooms, "area": to_float(ad.get("square")), "floor": to_int(ad.get("floor")), "floors": to_int(ad.get("floorTotal")),
        "price_usd": round(price) if price else usd(to_float(ad.get("price")), (ad.get("priceCurrency") or "").upper(), rate),
        "district_id": district_id([_name(ad.get("district")), ad.get("address"), desc], districts),
        "owner_kind": OWNER.get(((ad.get("user") or {}).get("role") or ""), "unknown"),
        "views": to_int(ad.get("views")), "lat": to_float(ad.get("lat")), "lng": to_float(ad.get("lng")),
    })
    return finish(f, payload, f"{title}\n{desc}")


def fetch_page(fetcher, cfg: dict, page: int, districts: list[dict], state: dict) -> list[Found] | None:
    data = fetcher.get_json(page_url(cfg, page), headers=HEADERS)
    return [to_found(a, districts, state.get("uzs_per_usd"), cfg.get("deal", "rent")) for a in data.get("results") or []] or None


def needs_detail(f: Found) -> bool:
    return False


def fetch_detail(fetcher, f: Found, cfg: dict, districts: list[dict], state: dict) -> Found:
    return f


def original_photo(url: str) -> str:
    """Uybor's media/n/<id> is a ~2.5 KB thumbnail; media/o/<id> is the original photo."""
    return url.replace("/api/v1/media/n/", "/api/v1/media/o/", 1)
