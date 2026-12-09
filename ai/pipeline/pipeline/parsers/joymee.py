"""joymee.uz: flat rentals in Tashkent city.

The site (Next.js) loads its data from https://api.joymee.uz. The list call gives id, title, price and the
time the ad was published or raised (ads_at); rooms, area, floor, phone, exact point and photos come from
the ad's own call /api/v1/announcement/<id>/, so every new ad costs one more request. Ads already handled
in an earlier run (ads_at not newer than the saved cursor) are not opened again.
"""
from __future__ import annotations

from urllib.parse import urlencode

from .common import Found, check, district_id, landmark_from_text, norm_phone, parse_time, phone_from_text, rooms_from_text, to_float, to_int, usd

SITE = "joymee"
HOST = "joymee.uz"
API = "https://api.joymee.uz/api/v1/announcement/"
PAGE_SIZE = 20
CURRENCY = {1: "UZS", 2: "USD"}
HEADERS = {"Referer": "https://joymee.uz/", "Origin": "https://joymee.uz"}


def page_url(cfg: dict, page: int) -> str:
    q = {"deal_type": cfg.get("deal_type", 2), "category": cfg.get("category", 4), "region": cfg.get("region", 59), "ordering": "newest",
         "page": page + 1, "perPagePlain": PAGE_SIZE, "perPageTop": 0, "perPageRaised": 0}
    return API + "?" + urlencode(q)


def ad_url(ad_id) -> str:
    return f"https://joymee.uz/announcements/{ad_id}"


def parse_list(data: dict) -> list[Found]:
    out = []
    for x in data.get("results") or []:
        f = Found(external_id=str(x["id"]), url=ad_url(x["id"]), title=(x.get("title") or "").strip(), posted_at=x.get("ads_at") or "",
                  promoted=bool(x.get("subscription")), raw=x)
        addr = (x.get("address_line") or "").lower()
        if addr and not any(w in addr for w in ("город ташкент", "toshkent shahri", "ташкент шаҳри")):
            f.skip = "не город Ташкент"
        out.append(f)
    return out


def apply_detail(f: Found, d: dict, districts: list[dict], uzs_per_usd: float | None = None, deal: str = "rent") -> Found:
    det = d.get("detail") or {}
    pricing = d.get("pricing") or {}
    desc = (d.get("description") or "").strip()
    title = (d.get("title") or f.title).strip()
    text = f"{title}\n\n{desc}".strip()
    loc = d.get("location") or {}
    media = sorted(d.get("media") or [], key=lambda m: (not m.get("is_cover"), m.get("order") or 0))
    if d.get("status") not in (None, 1):
        f.skip = "объявление снято"
        return f
    if d.get("property_type") not in (None, 1):
        f.skip = "не квартира"
        return f
    payload = {
        "source": SITE, "channel": HOST, "message_id": int(d["id"]), "url": f.url, "posted_at": d.get("ads_at") or f.posted_at, "deal": deal,
        "text": text[:8000], "description": desc[:4000],
        "photos": [m["file"]["url"] for m in media if (m.get("file") or {}).get("url")][:15],
        "rooms": to_int(det.get("room_quantity")) if det.get("room_quantity") is not None else rooms_from_text(title),
        "area": to_float(det.get("area_m2")),
        "floor": to_int(det.get("floor_number")), "floors": to_int(det.get("floors_count")),
        "price_usd": usd(to_float(pricing.get("price")), CURRENCY.get(pricing.get("currency"), ""), uzs_per_usd),
        "district_id": district_id([(d.get("district") or {}).get("name"), d.get("address_line"), title], districts),
        "landmark": landmark_from_text(desc),
        "owner_kind": {1: "owner", 2: "realtor"}.get(d.get("advertiser_type"), "unknown"),
        "phone": norm_phone(d.get("phone_number")) or phone_from_text(desc),
        "lat": loc.get("latitude"), "lng": loc.get("longitude"),
    }
    if not (payload["lat"] and 40.9 <= payload["lat"] <= 41.6 and payload["lng"] and 68.9 <= payload["lng"] <= 69.8):
        payload.pop("lat"), payload.pop("lng")
    f.title = title
    f.payload = {k: v for k, v in payload.items() if v is not None}
    f.skip = check(f.payload, text)
    return f


def fetch_page(fetcher, cfg: dict, page: int, districts: list[dict], state: dict) -> list[Found] | None:
    data = fetcher.get_json(page_url(cfg, page), headers=HEADERS)
    found = parse_list(data)
    return found or None


def needs_detail(f: Found) -> bool:
    return f.payload is None and f.skip is None


def fetch_detail(fetcher, f: Found, cfg: dict, districts: list[dict], state: dict) -> Found:
    d = fetcher.get_json(f"{API}{f.external_id}/", headers=HEADERS)
    return apply_detail(f, d, districts, state.get("uzs_per_usd"), cfg.get("deal", "rent"))


def is_older(f: Found, cursor) -> bool:
    t = parse_time(f.posted_at)
    return bool(cursor and t and t <= cursor)
