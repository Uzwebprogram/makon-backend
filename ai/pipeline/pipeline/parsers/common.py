"""Shared pieces of the site parsers: one ad found on a site, normalisation helpers."""
from __future__ import annotations

import datetime as dt
import html
import re
from dataclasses import dataclass, field

from ..extract import LANDMARK, PHONE, ROOMS_NUM, UZS_PER_USD, find_district, normalize

# Uzbek mobile operator codes: a bare 9-digit number counts as a phone only with one of these.
_OPERATORS = "20|33|50|55|61|62|65|66|67|69|70|71|72|73|74|75|76|77|78|79|88|90|91|93|94|95|97|98|99"
BARE_PHONE = re.compile(r"(?<![\d+])(?:" + _OPERATORS + r")[\s\-]?\d{3}[\s\-]?\d{2}[\s\-]?\d{2}(?!\d)")
ROOM_SHARE = re.compile(r"(sherik|подсел|койко|kойко|yotoqxona|общежит|хостел|hostel)", re.I)

MIN_RENT_USD, MAX_RENT_USD = 50, 20000


@dataclass
class Found:
    """One ad on a site page, before or after it is turned into an ingest payload."""
    external_id: str
    url: str
    title: str
    posted_at: str
    promoted: bool = False
    raw: dict = field(default_factory=dict)
    payload: dict | None = None  # ready for /internal/v1/ingest
    skip: str | None = None      # why it is not ingested

    def item(self, outcome: str, **extra) -> dict:
        p = self.payload or {}
        row = {"external_id": self.external_id, "url": self.url, "title": self.title[:200], "outcome": outcome,
               "price_usd": p.get("price_usd"), "rooms": p.get("rooms"), "district_id": p.get("district_id")}
        row.update(extra)
        return {k: v for k, v in row.items() if v is not None}


def clean_html(s: str | None) -> str:
    s = re.sub(r"<br\s*/?>", "\n", s or "", flags=re.I)
    s = re.sub(r"<[^>]+>", "", s)
    s = html.unescape(s)
    s = re.sub(r"[ \t ]+", " ", s)
    return re.sub(r"\n{3,}", "\n\n", s).strip()


def norm_phone(raw: str | None) -> str | None:
    """+998XXXXXXXXX or None."""
    digits = re.sub(r"\D", "", raw or "")
    if len(digits) > 12 and "998" in digits:
        digits = digits[digits.index("998"):][:12]
    if len(digits) == 9:
        digits = "998" + digits
    return "+" + digits if len(digits) == 12 and digits.startswith("998") else None


def phone_from_text(text: str) -> str | None:
    m = PHONE.search(text)
    if m:
        return "+998" + "".join(m.groups())
    m = BARE_PHONE.search(text)
    return norm_phone(m.group(0)) if m else None


def landmark_from_text(text: str) -> str | None:
    m = LANDMARK.search(normalize(text))
    return m.group(1).strip()[:200] if m else None


def rooms_from_text(text: str) -> int | None:
    m = ROOMS_NUM.search(normalize(text))
    return int(m.group(1)) if m else None


def to_int(v) -> int | None:
    try:
        return int(float(str(v).strip().replace(",", ".")))
    except (TypeError, ValueError):
        return None


def to_float(v) -> float | None:
    try:
        return round(float(str(v).strip().replace(",", ".")), 1)
    except (TypeError, ValueError):
        return None


def usd(amount: float | None, currency: str, uzs_per_usd: float | None = None) -> int | None:
    """Price in dollars. Sites write dollars as у.е./UYE/USD and sums as UZS/so'm."""
    if amount is None or amount <= 0:
        return None
    if currency in ("USD", "UYE", "YE", "y.e"):
        return round(amount)
    if currency in ("UZS", "so'm", "SUM"):
        return round(amount / (uzs_per_usd or UZS_PER_USD))
    return None


def check(payload: dict, text: str) -> str | None:
    """Reason to skip an ad, or None when it can be ingested. Drops impossible area/floor values."""
    if payload.get("area") is not None and not 5 <= payload["area"] <= 2000:
        payload["area"] = None
    for k in ("floor", "floors"):
        if payload.get(k) is not None and not (-2 if k == "floor" else 1) <= payload[k] <= 100:
            payload[k] = None
    if ROOM_SHARE.search(text):
        return "койко-место / подселение"
    if payload.get("rooms") is None:
        return "нет числа комнат"
    if not 0 <= payload["rooms"] <= 10:
        return "комнат больше 10"
    p = payload.get("price_usd")
    if not p:
        return "нет цены"
    if payload.get("deal", "rent") == "rent" and not MIN_RENT_USD <= p <= MAX_RENT_USD:
        return f"цена вне диапазона аренды (${p})"
    return None


def district_id(names: list[str | None], districts: list[dict]) -> int | None:
    for n in names:
        if n:
            d = find_district(n, districts)
            if d:
                return d
    return None


def parse_time(s: str | None) -> dt.datetime | None:
    if not s:
        return None
    try:
        return dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None
