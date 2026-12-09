"""uysot.uz: new-build residential complexes (ЖК) for the «Новостройки и ЖК» directory.

The site loads its catalogue from https://marketplace.uysot.uz/main/complex/view?city_url_name=<city>&page=N
(10 complexes a page, `total` = number of pages). Each complex gives its name, developer (brand), district,
point, photos and per-room statistics (smallest area and its total price in sums), from which the price per m²
is taken. Complexes are not listings: they go to Listings' complex import, matched by name.
"""
from __future__ import annotations

from urllib.parse import urlencode

from ..extract import UZS_PER_USD
from .common import district_id

SITE = "uysot"
KIND = "complexes"
API = "https://marketplace.uysot.uz/main/complex/view"
HEADERS = {"Referer": "https://uysot.uz/", "Origin": "https://uysot.uz", "Accept-Language": "ru"}


def page_url(cfg: dict, page: int) -> str:
    return API + "?" + urlencode({"city_url_name": cfg.get("city", "gorod-tashkent"), "page": page + 1})


def _name(v) -> str | None:
    if isinstance(v, dict):
        return v.get("ru") or v.get("uz") or v.get("en")
    return v


def price_m2_usd(stats: list[dict], rate: float | None = None) -> int | None:
    """Lowest price per m² among the room types, in dollars (prices on the site are in sums)."""
    best = None
    for s in stats or []:
        area, total = s.get("min_area"), s.get("min_total_price")
        if area and total and area > 0:
            v = total / area / (rate or UZS_PER_USD)
            best = v if best is None or v < best else best
    return round(best) if best and best > 0 else None


def to_item(c: dict, districts: list[dict], cfg: dict, rate: float | None = None) -> dict | None:
    name = (c.get("name") or c.get("name_ru") or "").strip()
    if not name:
        return None
    d = c.get("district") or {}
    brand = (c.get("brand") or {}).get("name") or (c.get("company") or {}).get("brand_name") or (c.get("builder") or {}).get("name") or ""
    photos = [i.get("medium") or i.get("central") for i in c.get("image") or [] if isinstance(i, dict)]
    city = (d.get("city") or {}).get("url") or cfg.get("city", "gorod-tashkent")
    item = {
        "name": name[:120],
        "developer": brand.strip()[:120] or None,
        "district_id": district_id([_name(d.get("name")), (d.get("name") or {}).get("uz") if isinstance(d.get("name"), dict) else None], districts),
        "address": (_name((c.get("nearest_place") or {}).get("name")) or _name(d.get("name")) or None),
        "lat": c.get("latitude"), "lng": c.get("longitude"),
        "price_m2_usd": price_m2_usd(c.get("apartment_statistics") or [], rate),
        "photo": photos[0] if photos else None,
        "website": f"https://uysot.uz/{city}/novostroyki/{c.get('slug')}-{c.get('id')}" if c.get("slug") else None,
        "aliases": [a for a in {(c.get("name_ru") or "").strip()} if a and a.lower() != name.lower()],
        "note": "uysot.uz",
    }
    if item["address"]:
        item["address"] = item["address"][:200]
    return {k: v for k, v in item.items() if v not in (None, [], "")}


def fetch_page(fetcher, cfg: dict, page: int, districts: list[dict], state: dict) -> tuple[list[dict], int]:
    """Complex items of one page and the number of pages."""
    data = (fetcher.get_json(page_url(cfg, page), headers=HEADERS) or {}).get("data") or {}
    items = [to_item(c, districts, cfg, state.get("uzs_per_usd")) for c in data.get("data") or []]
    return [i for i in items if i], int(data.get("total") or 0)
