"""top.johny.uz: flat rentals in Tashkent city (third listing source).

Only what the site's robots.txt allows is read. Its JSON API host (top-admin.johny.uz) forbids everything
except images, and the filtered listing URLs (`?877=For+rent`) are forbidden too. Allowed: the public
sitemap (https://top.johny.uz/sitemap.xml, every ad with its last change time) and the public ad pages.

So a run reads the sitemap once, keeps the flat-rental ads (slug "...kvartira...ijaraga..."), newest change
first, and opens each new or changed ad page. The page is server-rendered by Next.js and carries the full
ad object (rooms, area, floor, deal type, district, approximate point, photos, views as `clicks`) in its
flight data; that object is read as JSON. The phone is taken from the description, as before.
"""
from __future__ import annotations

import json
import re

from . import olx
from .common import Found, check, clean_html, district_id, landmark_from_text, phone_from_text, to_float, to_int, usd

SITE = "johny"
HOST = "top.johny.uz"
SITEMAP = "https://top.johny.uz/sitemap.xml"
PAGE_SIZE = 10
OWNER = {"Property owner": "owner", "Owner's representative": "owner", "Real estate agent / agency": "realtor", "Property developer": "realtor"}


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


RENT_SLUG = re.compile(r"kvartira.*ijara|ijara.*kvartira")
_URL = re.compile(r"<url>\s*<loc>(https://top\.johny\.uz/ad-details/([^<?]+))</loc>(.*?)</url>", re.S)
_LASTMOD = re.compile(r"<lastmod>([^<]+)</lastmod>")
_FLIGHT = re.compile(r'self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)')


def sitemap_ads(xml: str, deal: str = "rent") -> list[tuple[str, str, str]]:
    """(ad id, url, lastmod) of flat ads for the deal, newest change first, each ad once."""
    out: dict[str, tuple[str, str, str]] = {}
    for url, slug, rest in _URL.findall(xml):
        m = re.search(r"-id(\d+)$", slug)
        if not m or (deal == "rent" and not RENT_SLUG.search(slug)):
            continue
        mod = _LASTMOD.search(rest)
        out[m.group(1)] = (m.group(1), url, mod.group(1) if mod else "")
    return sorted(out.values(), key=lambda x: x[2], reverse=True)


def ad_from_html(html: str, ad_id: str) -> dict | None:
    """The ad object from the page's Next.js flight data (the same shape the site's own API returns)."""
    flight = "".join(json.loads(f'"{m}"') for m in _FLIGHT.findall(html))
    m = re.search(r'\{"id":\s*%s\s*,' % re.escape(ad_id), flight)
    if not m:
        return None
    i = m.start()
    try:
        ad, _ = json.JSONDecoder().raw_decode(flight, i)
    except ValueError:
        return None
    ad.pop("user", None)  # the poster's personal data is not needed
    return ad


def fetch_page(fetcher, cfg: dict, page: int, districts: list[dict], state: dict) -> list[Found] | None:
    """Page N of the sitemap's flat-rental ads (PAGE_SIZE each); the sitemap is read once per run."""
    cache = getattr(fetcher, "_johny_ads", None)
    if cache is None:
        cache = sitemap_ads(fetcher.get_text(SITEMAP), cfg.get("deal", "rent"))
        fetcher._johny_ads = cache
    chunk = cache[page * PAGE_SIZE:(page + 1) * PAGE_SIZE]
    return [Found(external_id=i, url=u, title=u.rsplit("/", 1)[-1], posted_at=mod) for i, u, mod in chunk] or None


def needs_detail(f: Found) -> bool:
    return True


def fetch_detail(fetcher, f: Found, cfg: dict, districts: list[dict], state: dict) -> Found:
    ad = ad_from_html(fetcher.get_text(f.url), f.external_id)
    if ad is None:
        f.skip = "нет данных объявления на странице"
        return f
    g = to_found(ad, districts, state.get("uzs_per_usd"), cfg.get("deal", "rent"))
    f.title, f.raw, f.payload, f.skip, f.promoted = g.title, g.raw, g.payload, g.skip, g.promoted
    return f
