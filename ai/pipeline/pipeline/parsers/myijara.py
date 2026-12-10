"""myijara.uz: flat rentals (monthly) in Tashkent city.

robots.txt forbids /api/ and the search page, and allows the ad pages and the sitemap. The sitemap index
lists sitemap-apartments-N.xml with every ad and its last change; each ad page carries a schema.org
RealEstateListing (JSON-LD): rooms, area, floor, address with district, exact point, photos and the offer
(price, currency, per month or per day). A run reads the index and the apartment sitemaps once, then opens
new or changed ads, newest change first.
"""
from __future__ import annotations

import re

from .common import Found, district_id, finish, in_tashkent_city, json_ld, payload_base, sitemap_entries, sitemap_index, to_float, to_int, usd

SITE = "myijara"
HOST = "myijara.uz"
INDEX = "https://myijara.uz/sitemap.xml"
PAGE_SIZE = 10
AD = re.compile(r"^https://myijara\.uz/elon/[a-z0-9-]+-(\d+)$")
FLOORS = re.compile(r"(\d{1,2})\s*/\s*(\d{1,2})\s*-?\s*qavat", re.I)


def ads_from_sitemaps(fetcher) -> list[tuple[str, str, str]]:
    """(ad id, url, lastmod), newest change first, each ad once."""
    out: dict[str, tuple[str, str, str]] = {}
    for sm in [u for u in sitemap_index(fetcher.get_text(INDEX)) if "apartments" in u]:
        for url, mod in sitemap_entries(fetcher.get_text(sm)):
            m = AD.match(url)
            if m:
                out[m.group(1)] = (m.group(1), url, mod)
    return sorted(out.values(), key=lambda x: x[2], reverse=True)


def listing_from_html(page: str) -> dict | None:
    return next((x for x in json_ld(page) if x.get("@type") == "RealEstateListing"), None)


def apply_listing(f: Found, ld: dict, districts: list[dict], rate: float | None = None, deal: str = "rent") -> Found:
    about = ld.get("about") or {}
    addr = about.get("address") or {}
    offer = ld.get("offers") or {}
    spec = offer.get("priceSpecification") or {}
    unit = (spec.get("unitText") or (spec.get("referenceQuantity") or {}).get("unitText") or "").upper()
    desc = (ld.get("description") or "").strip()
    title = (ld.get("name") or f.title).strip()
    f.title = title
    if "LeaseOut" not in (offer.get("businessFunction") or "LeaseOut"):
        f.skip = "не аренда"
        return f
    if unit and unit != "MON":
        f.skip = "посуточная аренда"
        return f
    if not in_tashkent_city(addr.get("addressRegion")):
        f.skip = "не город Ташкент"
        return f
    fl = FLOORS.search(desc)
    geo = about.get("geo") or {}
    images = ld.get("image") or []
    payload = payload_base(SITE, HOST, f.external_id, f.url, ld.get("datePosted") or f.posted_at, title, desc, deal)
    payload.update({
        "photos": images if isinstance(images, list) else [images],
        "rooms": to_int(about.get("numberOfRooms")), "area": to_float((about.get("floorSize") or {}).get("value")),
        "floor": to_int(about.get("floorLevel")) or (to_int(fl.group(1)) if fl else None), "floors": to_int(fl.group(2)) if fl else None,
        "price_usd": usd(to_float(offer.get("price")), (offer.get("priceCurrency") or "").upper(), rate),
        "district_id": district_id([addr.get("addressLocality"), addr.get("streetAddress"), title], districts),
        "owner_kind": "unknown", "lat": to_float(geo.get("latitude")), "lng": to_float(geo.get("longitude")),
    })
    return finish(f, payload, f"{title}\n{desc}")


def fetch_page(fetcher, cfg: dict, page: int, districts: list[dict], state: dict) -> list[Found] | None:
    cache = getattr(fetcher, "_myijara_ads", None)
    if cache is None:
        cache = fetcher._myijara_ads = ads_from_sitemaps(fetcher)
    chunk = cache[page * PAGE_SIZE:(page + 1) * PAGE_SIZE]
    return [Found(external_id=i, url=u, title=u.rsplit("/", 1)[-1], posted_at=mod) for i, u, mod in chunk] or None


def needs_detail(f: Found) -> bool:
    return True


def fetch_detail(fetcher, f: Found, cfg: dict, districts: list[dict], state: dict) -> Found:
    ld = listing_from_html(fetcher.get_text(f.url))
    if ld is None:
        f.skip = "нет данных объявления на странице"
        return f
    return apply_listing(f, ld, districts, state.get("uzs_per_usd"), cfg.get("deal", "rent"))
