"""top.johny.uz: flat rentals in Tashkent city (third listing source).

The site loads its data from the public API https://top-admin.johny.uz/api. One list call gives everything
needed (rooms, area, floor, deal type, who posted, district, approximate point, photos, views as `clicks`),
so no ad is opened separately. Filters: category 624 (квартиры), region 208 (город Ташкент), custom field
877 = "For rent". Newest first, 10 ads per page. The phone is taken from the description: the contact call
needs a signed-in user and is not used. robots.txt allows the listing pages.
"""
from __future__ import annotations

from urllib.parse import urlencode

from . import olx
from .common import Found, check, clean_html, district_id, landmark_from_text, phone_from_text, to_float, to_int, usd

SITE = "johny"
HOST = "top.johny.uz"
API = "https://top-admin.johny.uz/api/get-item"
HEADERS = {"Referer": "https://top.johny.uz/", "Origin": "https://top.johny.uz"}
OWNER = {"Property owner": "owner", "Owner's representative": "owner", "Real estate agent / agency": "realtor", "Property developer": "realtor"}


def page_url(cfg: dict, page: int) -> str:
    q = {"category_id": cfg.get("category_id", 624), "region_id": cfg.get("region_id", 208),
         f"custom_fields[{cfg.get('deal_field', 877)}]": cfg.get("deal_value", "For rent"), "page": page + 1}
    return API + "?" + urlencode(q)


def ad_url(slug: str | None, ad_id) -> str:
    return f"https://top.johny.uz/ad-details/{slug or ad_id}"


def _fields(ad: dict) -> dict:
    out = {}
    for c in ad.get("custom_fields") or []:
        v = c.get("value")
        out[c.get("attribute_key")] = v[0] if isinstance(v, list) and len(v) == 1 else v
    return out


def to_found(ad: dict, districts: list[dict], rate: float | None = None, deal: str = "rent") -> Found:
    cf = _fields(ad)
    title = (ad.get("name") or "").strip()
    desc = clean_html(ad.get("description"))
    text = f"{title}\n\n{desc}".strip()
    f = Found(external_id=str(ad.get("id")), url=ad_url(ad.get("slug"), ad.get("id")), title=title,
              posted_at=ad.get("created_at") or ad.get("updated_at") or "", promoted=bool(ad.get("is_feature")), raw=ad)
    if ad.get("status") not in (None, "approved"):
        f.skip = "объявление снято"
        return f
    if deal == "rent" and cf.get("availability") not in (None, "For rent"):
        f.skip = "не аренда"
        return f
    state = (ad.get("state") or "").lower()
    if state and "toshkent shahri" not in state and "ташкент" not in state:
        f.skip = "не город Ташкент"
        return f
    rooms_raw = cf.get("rooms")
    photos = [ad.get("image")] + [g.get("image") for g in ad.get("gallery_images") or []]
    payload = {
        "source": SITE, "channel": HOST, "message_id": int(ad["id"]), "url": f.url, "posted_at": f.posted_at, "deal": deal,
        "text": text[:8000], "description": desc[:4000],
        "photos": [p for i, p in enumerate(photos) if p and p not in photos[:i]][:15],
        "rooms": olx.rooms(6 if rooms_raw == "6+" else rooms_raw, title),
        "area": to_float(cf.get("area_sqm")),
        "floor": to_int(cf.get("floor")), "floors": to_int(cf.get("floors_total")),
        "price_usd": usd(to_float(ad.get("price")), (ad.get("currency_iso") or "").upper(), rate),
        "district_id": district_id([ad.get("city"), ad.get("address"), title], districts),
        "landmark": landmark_from_text(desc),
        "owner_kind": OWNER.get(cf.get("listed_by"), "unknown"),
        "phone": phone_from_text(desc),
        "views": to_int(ad.get("clicks")),
    }
    lat, lng = ad.get("latitude"), ad.get("longitude")
    # the point is a district centre when precision is "district": still fine for the map, it is marked as approximate
    if lat and lng and 40.9 <= lat <= 41.6 and 68.9 <= lng <= 69.8:
        payload["lat"], payload["lng"] = lat, lng
    if ad.get("is_negotiable") and not payload["price_usd"]:
        payload.pop("price_usd")
    f.payload = {k: v for k, v in payload.items() if v is not None}
    f.skip = check(f.payload, text)
    return f


def fetch_page(fetcher, cfg: dict, page: int, districts: list[dict], state: dict) -> list[Found] | None:
    data = fetcher.get_json(page_url(cfg, page), headers=HEADERS)
    ads = ((data.get("data") or {}).get("data")) or []
    return [to_found(a, districts, state.get("uzs_per_usd"), cfg.get("deal", "rent")) for a in ads] or None


def needs_detail(f: Found) -> bool:
    return False


def fetch_detail(fetcher, f: Found, cfg: dict, districts: list[dict], state: dict) -> Found:
    return f
