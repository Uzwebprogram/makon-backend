"""Rule-based extraction of a flat-rental listing from a Telegram post (uz latin/cyrillic, ru).

The AI extractor (LLM with versioned prompts) will sit behind the same function signature; the rules
stay as the cheap first pass and as the fallback when the AI budget or provider is unavailable.
"""
from __future__ import annotations

import os
import re
from dataclasses import dataclass, field, asdict

UZS_PER_USD = float(os.environ.get("UZS_PER_USD", "12700"))

RENT = re.compile(r"(ijara|ijaraga|аренд|сда[её]тся|сдаю|сдам|kvartira beriladi|uy beriladi|for rent|\brent\b)", re.I)
SALE = re.compile(r"(sotiladi|sotaman|прода[её]тся|продам|продаю|for sale)", re.I)
OWNER = re.compile(r"(egasidan|uy egasi|o'zim beraman|хозяин|собственник|без посредник|без риелтор|rieltorlar bezovta|rieltorsiz|от хозяина)", re.I)
REALTOR = re.compile(r"(komissiya|комисси|услуг[аи]|xizmat haqi|rieltor xizmati|агентств|agentlik|realty|риелтор)", re.I)
ROOM_WORDS = [
    (re.compile(r"(однушк|однокомнат|bir\s*xonali|студи)", re.I), 1),
    (re.compile(r"(двушк|двухкомнат|ikki\s*xonali)", re.I), 2),
    (re.compile(r"(тр[её]шк|тр[её]хкомнат|uch\s*xonali)", re.I), 3),
    (re.compile(r"(четыр[её]хкомнат|to'?rt\s*xonali)", re.I), 4),
]
ROOMS_NUM = re.compile(r"(\d)\s*(?:-|–)?\s*(?:х\s*)?(?:комн|к\b|xonali|xona|room)", re.I)
AREA = re.compile(r"(\d{2,3}(?:[.,]\d)?)\s*(?:m²|м²|m2|м2|кв\.?\s?м|kv\.?\s?m|kvm)", re.I)
FLOOR_PAIR = re.compile(r"\b(\d{1,2})\s*/\s*(\d{1,2})\b")
FLOOR_WORD = re.compile(r"(\d{1,2})\s*-?\s*(?:qavat|этаж|эт\.)", re.I)
FLOORS_WORD = re.compile(r"(\d{1,2})\s*-?\s*(?:qavatli|этажн)", re.I)
NUM = r"(?<![\d.,/])(\d{1,3}(?:[ \u00a0]\d{3})+|\d{2,6})"
USD = re.compile(r"(?:\$\s*" + NUM + r"|" + NUM + r"\s*(?:\$|usd|у\.?е\.?|y\.?e\.?|dollar|доллар))", re.I)
UZS_MLN = re.compile(r"(\d+(?:[.,]\d+)?)\s*(?:mln|млн)\s*(?:so'm|сум|sum|сўм)?", re.I)
UZS = re.compile(r"(\d[\d\s]{4,12}\d)\s*(?:so'm|сум|sum|сўм)", re.I)
PHONE = re.compile(r"(?:\+?998)[\s\-()]*(\d{2})[\s\-()]*(\d{3})[\s\-]*(\d{2})[\s\-]*(\d{2})")
TG_HANDLE = re.compile(r"(?<![\w@])@([A-Za-z][A-Za-z0-9_]{4,31})")
COMMISSION = re.compile(r"(\d{1,3})\s*%")
LANDMARK = re.compile(r"(?:м\.|метро|metro|mo'ljal|ориентир)\s*[:\-]?\s*([^\n,.;]{3,40})", re.I)


@dataclass
class Extracted:
    rooms: int
    price_usd: int
    area: float | None = None
    floor: int | None = None
    floors: int | None = None
    district_id: int | None = None
    landmark: str | None = None
    owner_kind: str = "unknown"
    commission_pct: int | None = None
    phone: str | None = None
    telegram: str | None = None
    description: str = ""
    signals: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass
class Skipped:
    reason: str


def _num(s: str) -> float:
    return float(re.sub(r"[\s,]", "", s).replace(",", "."))


def normalize(text: str) -> str:
    return re.sub(r"[‘’ʻʼ`]", "'", text).replace("ё", "е").replace("Ё", "Е")


def find_district(text: str, districts: list[dict]) -> int | None:
    low = text.lower()
    best: tuple[int, int] | None = None
    for d in districts:
        for alias in d.get("aliases", []):
            stem = alias.lower()[: max(4, len(alias) - 2)]
            pos = low.find(stem)
            if len(alias) >= 4 and pos >= 0 and (best is None or pos < best[0]):
                best = (pos, int(d["id"]))
    return best[1] if best else None


def mask_phones(text: str) -> str:
    return PHONE.sub(lambda m: f"+998 {m.group(1)} *** {m.group(3)} {m.group(4)}", text)


def extract(text: str, districts: list[dict], channel: str | None = None) -> Extracted | Skipped:
    t = normalize(text)
    if len(t) < 20:
        return Skipped("too_short")
    if SALE.search(t) and not RENT.search(t):
        return Skipped("sale_not_in_mvp")
    if not RENT.search(t) and not re.search(r"(xonali|комн)", t, re.I):
        return Skipped("not_a_rental")

    rooms = None
    for rx, n in ROOM_WORDS:
        if rx.search(t):
            rooms = n
            break
    if rooms is None:
        m = ROOMS_NUM.search(t)
        rooms = int(m.group(1)) if m else None
    if rooms is None or not 1 <= rooms <= 8:
        return Skipped("no_rooms")

    price = None
    signals: list[str] = []
    m = USD.search(t)
    if m:
        price = _num(m.group(1) or m.group(2))
    else:
        mm = UZS_MLN.search(t)
        if mm:
            price = _num(mm.group(1)) * 1_000_000 / UZS_PER_USD
            signals.append("price_from_uzs")
        else:
            mu = UZS.search(t)
            if mu:
                price = _num(mu.group(1)) / UZS_PER_USD
                signals.append("price_from_uzs")
    if price is None or not 50 <= price <= 20000:
        return Skipped("no_price")

    area = None
    m = AREA.search(t)
    if m:
        area = _num(m.group(1).replace(",", "."))
        if not 10 <= area <= 1000:
            area = None
    floor = floors = None
    m = FLOOR_PAIR.search(t)
    if m and int(m.group(1)) <= int(m.group(2)) <= 60:
        floor, floors = int(m.group(1)), int(m.group(2))
    else:
        mf = FLOOR_WORD.search(t)
        floor = int(mf.group(1)) if mf else None
        mfs = FLOORS_WORD.search(t)
        floors = int(mfs.group(1)) if mfs else None

    owner_kind = "unknown"
    commission = None
    if OWNER.search(t):
        owner_kind = "owner"
        signals.append("owner_words")
    if REALTOR.search(t) and not re.search(r"rieltorlar bezovta|без риелтор|rieltorsiz", t, re.I):
        owner_kind = "realtor"
        signals.append("realtor_words")
        c = COMMISSION.search(t)
        commission = int(c.group(1)) if c and int(c.group(1)) <= 100 else 50

    phone = None
    m = PHONE.search(t)
    if m:
        phone = "+998" + "".join(m.groups())
    tg = None
    own = (channel or "").lstrip("@").lower()
    for h in TG_HANDLE.findall(t):
        if h.lower() != own:
            tg = "@" + h
            break
    lm = LANDMARK.search(t)

    return Extracted(
        rooms=rooms, price_usd=int(round(price / 5) * 5), area=area, floor=floor, floors=floors,
        district_id=find_district(t, districts), landmark=lm.group(1).strip() if lm else None,
        owner_kind=owner_kind, commission_pct=commission, phone=phone, telegram=tg,
        description=mask_phones(text.strip())[:4000], signals=signals,
    )
