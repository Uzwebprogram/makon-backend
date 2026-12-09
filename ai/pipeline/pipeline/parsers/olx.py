"""OLX.uz: long-term flat rentals in Tashkent.

Reads OLX's public listing API (the same JSON the site's own pages use; /api/v1/offers/ is allowed by
https://www.olx.uz/robots.txt). One request gives 50 ads with all fields we need (rooms, total area,
floor, price, district, photos), so no ad page has to be opened. Newest first (sort_by=created_at:desc);
OLX serves at most 1000 results (offset < 1000). Promoted (TOP) ads are mixed in out of order.

OLX shows the phone only after a click (contact endpoint, disallowed by robots), so the phone is taken
from the ad text when the author wrote it there.
"""
from __future__ import annotations

from urllib.parse import urlencode

from .common import Found, check, clean_html, district_id, landmark_from_text, phone_from_text, rooms_from_text, to_float, to_int, usd  # noqa: F401

SITE = "olx"
HOST = "olx.uz"
API = "https://www.olx.uz/api/v1/offers/"
PAGE_SIZE = 50
MAX_OFFSET = 1000


def page_url(cfg: dict, page: int) -> str | None:
    offset = page * PAGE_SIZE
    if offset >= MAX_OFFSET:
        return None
    q = {"offset": offset, "limit": PAGE_SIZE, "category_id": cfg.get("category_id", 1147), "region_id": cfg.get("region_id", 5),
         "city_id": cfg.get("city_id", 4), "sort_by": "created_at:desc"}
    return API + "?" + urlencode(q)


def _params(ad: dict) -> dict:
    out = {}
    for p in ad.get("params") or []:
        v = p.get("value")
        out[p.get("key")] = v if p.get("key") == "price" else (v.get("key") if isinstance(v, dict) else v)
    return out


def rate_from(ads: list[dict]) -> float | None:
    """Sums per dollar as OLX itself converts them (UYE ads carry converted_value in UZS)."""
    for ad in ads:
        price = _params(ad).get("price") or {}
        if price.get("currency") in ("UYE", "USD") and price.get("converted_value") and price.get("value"):
            r = price["converted_value"] / price["value"]
            if 5000 < r < 30000:
                return r
    return None


def parse_page(data: dict, districts: list[dict], uzs_per_usd: float | None = None, deal: str = "rent") -> list[Found]:
    ads = data.get("data") or []
    promoted = set((data.get("metadata") or {}).get("promoted") or [])
    rate = rate_from(ads) or uzs_per_usd
    return [to_found(ad, districts, rate, i in promoted, deal) for i, ad in enumerate(ads)]


def rooms(value, title: str) -> int | None:
    """Rooms from the form, or from the title when the author typed nonsense (e.g. 280)."""
    n = to_int(value)
    return n if n is not None and 0 <= n <= 10 else rooms_from_text(title)


def to_found(ad: dict, districts: list[dict], rate: float | None, promoted: bool = False, deal: str = "rent") -> Found:
    prm = _params(ad)
    title = (ad.get("title") or "").strip()
    desc = clean_html(ad.get("description"))
    text = f"{title}\n\n{desc}".strip()
    promo = ad.get("promotion") or {}
    f = Found(external_id=str(ad.get("id")), url=ad.get("url") or "", title=title, posted_at=ad.get("created_time") or ad.get("last_refresh_time") or "",
              promoted=promoted or bool(promo.get("top_ad")), raw=ad)
    if ad.get("status") not in (None, "active"):
        f.skip = "объявление снято"
        return f
    price = prm.get("price") or {}
    # "arranged" only marks the price as negotiable (договорная); the amount is still the asking price
    price_usd = usd(price.get("value"), str(price.get("currency") or ""), rate)
    loc = ad.get("location") or {}
    mp = ad.get("map") or {}
    realtor = bool(ad.get("business")) or prm.get("comission") == "yes"
    payload = {
        "source": SITE, "channel": HOST, "message_id": int(ad["id"]), "url": f.url, "posted_at": f.posted_at, "deal": deal,
        "text": text[:8000], "description": desc[:4000],
        "photos": [p["link"].replace(":443", "").replace("{width}x{height}", "1000x700") for p in (ad.get("photos") or []) if p.get("link")][:15],
        "rooms": rooms(prm.get("number_of_rooms"), title),
        # exactly "Общая площадь": living and kitchen area are separate params and never overwrite it
        "area": to_float(prm.get("total_area")),
        "floor": to_int(prm.get("floor")), "floors": to_int(prm.get("total_floors")),
        "price_usd": price_usd,
        "district_id": district_id([(loc.get("district") or {}).get("name"), title], districts),
        "landmark": landmark_from_text(desc),
        "owner_kind": "realtor" if realtor else "owner",
        "phone": phone_from_text(desc),
    }
    if mp.get("show_detailed") and mp.get("lat") and mp.get("lon"):  # otherwise OLX blurs the point by several km
        payload.update(lat=mp["lat"], lng=mp["lon"])
    f.payload = {k: v for k, v in payload.items() if v is not None}
    f.skip = check(f.payload, text)
    return f


def fetch_page(fetcher, cfg: dict, page: int, districts: list[dict], state: dict) -> list[Found] | None:
    """Ads of one listing page; None when there are no more pages."""
    url = page_url(cfg, page)
    if not url:
        return None
    data = fetcher.get_json(url, headers={"Referer": "https://www.olx.uz/"})
    found = parse_page(data, districts, state.get("uzs_per_usd"), cfg.get("deal", "rent"))
    rate = rate_from(data.get("data") or [])
    if rate:
        state["uzs_per_usd"] = round(rate, 2)
    return found or None


def needs_detail(f: Found) -> bool:  # everything comes with the list
    return False
