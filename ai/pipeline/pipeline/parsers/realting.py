"""realting.uz: long-term flat rentals in Tashkent (mostly agencies).

robots.txt forbids query strings and allows the ad pages and the sitemap. The sitemap index lists
sitemap_estate_N.xml files in id order; rentals are /property-to-rent/<id>. A run reads the newest estate
sitemaps, keeps the rentals, newest id first, and opens each new ad page. The page is plain HTML: the
parameters block ("Город", "Район", "Этаж", "Количество комнат", "Общая площадь", "Количество этажей"),
the description (readmore block), the price in the og:title ("..., $1 200 - Ташкент") and the gallery.
"""
from __future__ import annotations

import html
import re

from .common import Found, clean_html, district_id, finish, in_tashkent_city, og, payload_base, sitemap_entries, sitemap_index, to_float, to_int

SITE = "realting"
HOST = "realting.uz"
INDEX = "https://realting.uz/sitemap.xml"
PAGE_SIZE = 10
NEWEST_SITEMAPS = 2
AD = re.compile(r"^https://realting\.uz/property-to-rent/(\d+)$")
PARAM = re.compile(r'<div class="fs-small color-dark">\s*([^<]+?)\s*</div>\s*<div>\s*([^<]*?)\s*</div>')
DESCRIPTION = re.compile(r'<div class="readmore[^"]*"[^>]*>(.*?)</div>', re.S)
PHOTO = re.compile(r"https://static2\.realting\.com/uploads/bigSlider/[^\"' )]+")
PRICE = re.compile(r"\$\s*([\d\s ]+)")
OWNER_WORDS = re.compile(r"(собственник|без комисс|от хозяина|egasidan)", re.I)


def ads_from_sitemaps(fetcher) -> list[tuple[str, str, str]]:
    estate = [u for u in sitemap_index(fetcher.get_text(INDEX)) if "sitemap_estate_" in u]
    estate.sort(key=lambda u: int(re.search(r"_(\d+)\.xml", u).group(1)) if re.search(r"_(\d+)\.xml", u) else -1)
    out: dict[str, tuple[str, str, str]] = {}
    for sm in estate[-NEWEST_SITEMAPS:]:
        for url, mod in sitemap_entries(fetcher.get_text(sm)):
            m = AD.match(url)
            if m:
                out[m.group(1)] = (m.group(1), url, mod)
    return sorted(out.values(), key=lambda x: int(x[0]), reverse=True)


def parse_page(page: str) -> dict:
    params: dict[str, str] = {}
    for k, v in PARAM.findall(page):
        params.setdefault(html.unescape(k), html.unescape(v))  # several "Метро" rows: the first is the nearest
    s = DESCRIPTION.search(page)
    meta = og(page)
    price = PRICE.search(meta.get("title", ""))
    return {"params": params, "description": clean_html(s.group(1)) if s else "", "title": meta.get("title", ""),
            "price_usd": to_int(re.sub(r"\D", "", price.group(1))) if price else None,
            "photos": list(dict.fromkeys(PHOTO.findall(page)))}


def apply_page(f: Found, d: dict, districts: list[dict], deal: str = "rent") -> Found:
    p = d["params"]
    title = re.sub(r"\s*\|\s*#\d+\s*$", "", d["title"]).strip() or f.title
    desc = d["description"]
    f.title = title
    if not in_tashkent_city(p.get("Город")):
        f.skip = "не город Ташкент"
        return f
    if "квартир" not in title.lower():
        f.skip = "не квартира"
        return f
    if "посуточн" in title.lower():
        f.skip = "посуточная аренда"
        return f
    payload = payload_base(SITE, HOST, f.external_id, f.url, f.posted_at, title, desc, deal)
    payload.update({
        "photos": d["photos"], "rooms": to_int(p.get("Количество комнат")),
        "area": to_float(re.sub(r"[^\d.,]", "", p.get("Общая площадь", "")).replace(",", ".") or None),
        "floor": to_int(p.get("Этаж")), "floors": to_int(p.get("Количество этажей")), "price_usd": d["price_usd"],
        "district_id": district_id([p.get("Район"), desc], districts),
        "landmark": (p.get("Метро") or "").split("(")[0].strip() or payload["landmark"],
        "owner_kind": "owner" if OWNER_WORDS.search(desc) else "realtor",
    })
    return finish(f, payload, f"{title}\n{desc}")


def fetch_page(fetcher, cfg: dict, page: int, districts: list[dict], state: dict) -> list[Found] | None:
    cache = getattr(fetcher, "_realting_ads", None)
    if cache is None:
        cache = fetcher._realting_ads = ads_from_sitemaps(fetcher)
    chunk = cache[page * PAGE_SIZE:(page + 1) * PAGE_SIZE]
    return [Found(external_id=i, url=u, title=u, posted_at=mod) for i, u, mod in chunk] or None


def needs_detail(f: Found) -> bool:
    return True


def fetch_detail(fetcher, f: Found, cfg: dict, districts: list[dict], state: dict) -> Found:
    return apply_page(f, parse_page(fetcher.get_text(f.url)), districts, cfg.get("deal", "rent"))
