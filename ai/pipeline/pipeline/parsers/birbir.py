"""birbir.uz: flat rentals in Tashkent city.

robots.txt forbids every URL with a query string ("Disallow: *?"), search and "similar" pages, so a run
reads the category page only (/ru/tashkent/cat/nedvizhimost/arenda/kvartiry: the newest 40 ads, no
further pages) and opens the ads it has not seen. Both pages are rendered on the server with the app
state in <script id="__INITIAL_STATE__">: the list gives id, price, photos and publish time; the ad gives
the description, rooms, area, floor, building height, district and an exact point. Prices are kept in
hundredths (tiyin / cents). No phone (shown in the app only): the phone comes from the description when
the author wrote it there.
"""
from __future__ import annotations

import datetime as dt
import html
import json
import re

from .common import Found, district_id, finish, payload_base, to_float, to_int, usd

SITE = "birbir"
HOST = "birbir.uz"
BASE = "https://birbir.uz"
ORDERED = True
PHOTO_SIZE = "800x800-fit"  # a size the site itself serves on the ad page
_STATE = re.compile(r'<script[^>]+id="__INITIAL_STATE__"[^>]*>(.*?)</script>', re.S)
FEATURE = {"Комнаты": "rooms", "Площадь": "area", "Этаж": "floor", "Этажность здания": "floors"}
DISTRICT_KIND = 210


def page_url(cfg: dict) -> str:
    return BASE + cfg.get("path", "/ru/tashkent/cat/nedvizhimost/arenda/kvartiry")


def state(page_html: str) -> dict:
    m = _STATE.search(page_html)
    if not m:
        return {}
    try:
        return json.loads(html.unescape(m.group(1)) if m.group(1).lstrip().startswith("&") else m.group(1))
    except ValueError:
        return {}


def _price(p: dict | None, rate: float | None) -> int | None:
    p = p or {}
    v = to_float(p.get("value"))
    return usd(v / 100 if v else None, (p.get("currency") or "").upper(), rate)


def _photos(items) -> list[str]:
    out = []
    for ph in items or []:
        tpl = ((ph or {}).get("upload") or {}).get("cropUrlTemplate") or ""
        if tpl.startswith("https://") and "%s" in tpl:
            out.append(tpl.replace("%s", PHOTO_SIZE))
    return out


def _posted(ms) -> str:
    try:
        return dt.datetime.fromtimestamp(int(ms) / 1000, dt.timezone.utc).isoformat(timespec="seconds")
    except (TypeError, ValueError, OverflowError):
        return ""


def ads_from_page(page_html: str) -> list[dict]:
    data = ((state(page_html).get("offers") or {}).get("offers") or {}).get("data") or []
    return [a for a in data if isinstance(a, dict) and a.get("id")]


def found_from_list(ad: dict) -> Found:
    path = ((ad.get("webUriInfo") or {}).get("ru") or "").lstrip("/")
    return Found(external_id=str(ad["id"]), url=f"{BASE}/{path}" if path else f"{BASE}/ru/tashkent", title=(ad.get("title") or "").strip(),
                 posted_at=_posted(ad.get("publishedAt")), promoted=bool((ad.get("promotion") or {}).get("enabled")), raw=ad)


def apply_card(f: Found, card: dict, districts: list[dict], rate: float | None = None, deal: str = "rent") -> Found:
    title = (card.get("title") or f.title).strip()
    desc = (card.get("description") or "").strip()
    f.title = title
    if ((card.get("region") or {}).get("key") or "tashkent") != "tashkent":
        f.skip = "не город Ташкент"
        return f
    path = [(c or {}).get("key") for c in card.get("path") or []]
    if path and path[-2:] != ["arenda", "kvartiry"]:
        f.skip = "не квартира в аренду"
        return f
    feats: dict[str, str] = {}
    for ft in card.get("features") or []:
        key = FEATURE.get((ft or {}).get("title") or "")
        vals = ft.get("featureValues") or []
        if key and vals:
            feats[key] = vals[0].get("formattedValue") or ""
    num = lambda s: re.match(r"\s*(\d+(?:[.,]\d+)?)", s or "")  # noqa: E731
    rooms, area, floor, floors = (num(feats.get(k)) for k in ("rooms", "area", "floor", "floors"))
    loc = card.get("location") or {}
    point = ((loc.get("point") or {}).get("coordinates")) or []
    district = next((c.get("title") for c in loc.get("components") or [] if c.get("kind") == DISTRICT_KIND), None)
    payload = payload_base(SITE, HOST, f.external_id, f.url, _posted(card.get("publishedAt")) or f.posted_at, title, desc, deal)
    payload.update({
        "photos": _photos(card.get("photos")) or _photos(f.raw.get("photos")),
        "rooms": to_int(rooms.group(1)) if rooms else None,
        "area": to_float(area.group(1).replace(",", ".")) if area else None,
        "floor": to_int(floor.group(1)) if floor else None, "floors": to_int(floors.group(1)) if floors else None,
        "price_usd": _price(card.get("price"), rate) or _price(f.raw.get("price"), rate),
        "district_id": district_id([district, loc.get("fullAddress"), title, desc], districts),
        "owner_kind": "realtor" if card.get("agency") or card.get("business") else "unknown",
        "lat": to_float(point[1]) if len(point) == 2 else None, "lng": to_float(point[0]) if len(point) == 2 else None,
    })
    if not payload.get("landmark") and loc.get("description"):
        payload["landmark"] = str(loc["description"])[:200]
    return finish(f, payload, f"{title}\n{desc}")


def fetch_page(fetcher, cfg: dict, page: int, districts: list[dict], st: dict) -> list[Found] | None:
    if page:
        return None  # further pages need a query string, which robots.txt forbids
    return [found_from_list(a) for a in ads_from_page(fetcher.get_text(page_url(cfg)))] or None


def needs_detail(f: Found) -> bool:
    return True


def fetch_detail(fetcher, f: Found, cfg: dict, districts: list[dict], st: dict) -> Found:
    card = ((state(fetcher.get_text(f.url)).get("offers") or {}).get("offer") or {}).get("card")
    if not card:
        f.skip = "нет данных объявления на странице"
        return f
    return apply_card(f, card, districts, st.get("uzs_per_usd"), cfg.get("deal", "rent"))
