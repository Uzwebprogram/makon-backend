"""Rule-based extraction of a flat-rental listing from a Telegram post (uz latin/cyrillic, ru).

The rules are the cheap first pass. Posts they cannot parse fully go to the Claude extractor (ai_extract.py),
and the rules stay the fallback whenever the AI is off, over its daily limit or unavailable.
"""
from __future__ import annotations

import os
import re
from dataclasses import dataclass, field, asdict

UZS_PER_USD = float(os.environ.get("UZS_PER_USD", "12700"))

RENT = re.compile(r"(ijara|ижара|ижарага|аренд|сда[её]т|берил|обер|arenda|сда[её]тся|сдаю|сдам|o?beril|oberl|kimlarga|kimlar uchun|oilaga|qizlarga|\d\s*ta\s*qiz|ойла|кизла|for rent|\brent\b)", re.I)
SALE = re.compile(r"(sotiladi|sotaman|прода[её]тся|продам|продаю|for sale)", re.I)
OWNER = re.compile(r"(egasidan|uy egasi|o'zim beraman|хозяин|собственник|без посредник|без риелтор|rieltorlar bezovta|rieltorsiz|от хозяина)", re.I)
REALTOR = re.compile(r"(komissiya|комисси|услуг[аи]|xizmat haqi|rieltor|агентств|agentlik|realty|ри[еэ]л?тор|рел?тор|makler|маклер)", re.I)
NO_REALTOR = re.compile(r"rieltorlar bezovta|без ри[еэ]лтор|rieltorsiz|maklersiz|без[\s_-]*маклер|bez[\s_-]*makler", re.I)
ROOM_WORDS = [
    (re.compile(r"(однушк|однокомнат|bir\s*xonali|студи)", re.I), 1),
    (re.compile(r"(двушк|двухкомнат|ikki\s*xonali)", re.I), 2),
    (re.compile(r"(тр[её]шк|тр[её]хкомнат|uch\s*xonali)", re.I), 3),
    (re.compile(r"(четыр[её]хкомнат|to'?rt\s*xonali)", re.I), 4),
]
ROOMS_NUM = re.compile(r"(?<!\d)(\d)\s*(?:-|–)?\s*(?:х\s*)?(?:комн|к\b|xonali|xona|хонали|хона|room)", re.I)
# "Количество комнат: евро 2", "Xonalar soni: 3"
ROOMS_LABEL = re.compile(r"(?:количество комнат|xonalar soni|хоналар сони)\s*[:\-]?\s*(?:евро|euro|yevro)?\s*(\d)(?!\d)", re.I)
AREA = re.compile(r"(\d{2,3}(?:[.,]\d)?)\s*(?:m²|м²|m2|м2|кв\.?\s?м|kv\.?\s?m|kvm)", re.I)
# realtor shorthand "3/2/9": rooms / floor / floors
ROOM_FLOOR = re.compile(r"(?<![\d/])([1-8])\s*/\s*(\d{1,2})\s*/\s*(\d{1,2})(?![\d/])")
FLOOR_PAIR = re.compile(r"\b(\d{1,2})\s*/\s*(\d{1,2})\b")
FLOOR_WORD = re.compile(r"(\d{1,2})\s*-?\s*(?:й\s+)?(?:qavat|қават|этаж|эт\.)", re.I)
FLOORS_WORD = re.compile(r"(\d{1,2})\s*-?\s*(?:х\s+)?(?:qavatli|қаватли|этажн)", re.I)
FLOOR_LABEL = re.compile(r"этаж\s*:\s*(\d{1,2})(?!\d)", re.I)
FLOORS_LABEL = re.compile(r"этажность\s*:\s*(\d{1,2})(?!\d)", re.I)
NUM = r"(?<![\d.,/])(\d{1,3}(?:[ \u00a0]\d{3})+|\d{2,6})"
USD = re.compile(r"(?:\$\s*" + NUM + r"|" + NUM + r"\.?\s*(?:\$|💲|usd|у\.?е\.?|y\.?e\.?|dollar|доллар))", re.I)
# "1000$ _ 800$ ga beriladi": the asked price, then what the owner agrees to; the client pays the second
USD_FINAL = re.compile(NUM + r"\s*(?:\$|usd|у\.?е\.?|y\.?e\.?)\s*(?:ga|га)\s+o?ber", re.I)
UZS_MLN = re.compile(r"(\d+(?:[.,]\d+)?)\s*(?:mln|млн|mill?i?on|миллион)", re.I)
UZS_MING = re.compile(r"(\d{3})\s*(?:ming|минг|тыс)", re.I)
UZS = re.compile(r"(\d[\d\s.]{4,12}\d)\s*(?:so'?m|сум|sum|сўм|сом)", re.I)
# "Цена: 550 + коммунальные": a bare amount after the price label is dollars
PRICE_LABEL = re.compile(r"(?:цена|narxi|нархи)\s*[:\-]?\s*(\d{3,4})\b(?![.,\s]*\d)(?!\s*(?:ming|минг|тыс|mln|млн))", re.I)
PHONE = re.compile(r"(?:\+?998)[\s\-()]*(\d{2})[\s\-()]*(\d{3})[\s\-]*(\d{2})[\s\-]*(\d{2})")
# a local number without +998 ("TEL. 947000005"): a known operator code and exactly 9 digits
LOCAL_PHONE = re.compile(r"(?<![\d+$])(9[0-9]|33|50|55|77|88|20|71|78)[\s\-]?(\d{3})[\s\-]?(\d{2})[\s\-]?(\d{2})(?![\d$])")
TG_HANDLE = re.compile(r"(?<![\w@])@([A-Za-z][A-Za-z0-9_]{4,31})")
COMMISSION = re.compile(r"(\d{1,3})\s*%")
POSTPOSITION = re.compile(r"(yonida|yaqin|tepasida|oldida|orqasida|dan\b|ga\b|рядом|возле)", re.I)
LANDMARK = re.compile(r"(?:(?<![^\W\d_])м\.|метро|metro|mo'ljal|ориентир)\s*[:\-]?\s*([^\n,.;]{3,40})", re.I)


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
    text = PHONE.sub(lambda m: f"+998 {m.group(1)} *** {m.group(3)} {m.group(4)}", text)
    return LOCAL_PHONE.sub(lambda m: f"{m.group(1)} *** {m.group(3)} {m.group(4)}", text)


def contacts(t: str, channel: str | None = None) -> tuple[str | None, str | None, str | None]:
    """Phone, Telegram handle and landmark from a normalized post (shared by the rules and the AI extractor)."""
    phone = None
    m = PHONE.search(t)
    if not m:
        m = LOCAL_PHONE.search(t)
    if m:
        phone = "+998" + "".join(m.groups())
    tg = None
    own = (channel or "").lstrip("@").lower()
    for h in TG_HANDLE.findall(t):
        if h.lower() != own:
            tg = "@" + h
            break
    lm = LANDMARK.search(t)
    landmark = lm.group(1).strip() if lm else None
    if landmark and POSTPOSITION.match(landmark):  # "Tolariq Metro Yonida": the name comes before the word
        w = r"[A-Za-zА-Яа-яЎўҚқҒғҲҳ'-]"
        before = re.search(rf"((?:[A-ZА-Я]{w}+\s+){{0,2}}{w}{{3,25}})\s+(?:metro|метро)", t, re.I)
        landmark = f"{before.group(1)} metro" if before else None

    return phone, tg, landmark


def extract(text: str, districts: list[dict], channel: str | None = None, source_title: str | None = None) -> Extracted | Skipped:
    """`source_title` is the channel's name: a channel called "... makler" or "... РЕЛТОР" posts realtors' flats."""
    t = normalize(text)
    if len(t) < 20:
        return Skipped("too_short")
    if SALE.search(t) and not RENT.search(t):
        return Skipped("sale_not_in_mvp")
    rf = ROOM_FLOOR.search(t)
    if not RENT.search(t) and not re.search(r"(xona|хона|комн)", t, re.I) and not rf:
        return Skipped("not_a_rental")

    rooms = None
    for rx, n in ROOM_WORDS:
        if rx.search(t):
            rooms = n
            break
    if rooms is None:
        m = ROOMS_LABEL.search(t) or ROOMS_NUM.search(t)
        rooms = int(m.group(1)) if m else None
    if rooms is None and rf and int(rf.group(2)) <= int(rf.group(3)):
        rooms = int(rf.group(1))
    if rooms is None or not 1 <= rooms <= 8:
        return Skipped("no_rooms")

    price = None
    signals: list[str] = []
    m = USD_FINAL.search(t) or USD.search(t)
    if m:
        price = _num(next(g for g in m.groups() if g))
    else:
        mm = UZS_MLN.search(t)
        if mm:
            price = _num(mm.group(1)) * 1_000_000 / UZS_PER_USD
            signals.append("price_from_uzs")
        else:
            mu = UZS.search(t)
            mk = UZS_MING.search(t)
            mp = PRICE_LABEL.search(t)
            if mu:
                price = _num(mu.group(1).replace(".", "")) / UZS_PER_USD
                signals.append("price_from_uzs")
            elif mk:
                price = int(mk.group(1)) * 1000 / UZS_PER_USD
                signals.append("price_from_uzs")
            elif mp:
                price = float(mp.group(1))
    if price is None or not 50 <= price <= 20000:
        return Skipped("no_price")

    area = None
    m = AREA.search(t)
    if m:
        area = _num(m.group(1).replace(",", "."))
        if not 10 <= area <= 1000:
            area = None
    floor = floors = None
    m = FLOOR_PAIR.search(ROOM_FLOOR.sub(" ", t))
    if rf and int(rf.group(2)) <= int(rf.group(3)) <= 60:
        floor, floors = int(rf.group(2)), int(rf.group(3))
    elif m and int(m.group(1)) <= int(m.group(2)) <= 60:
        floor, floors = int(m.group(1)), int(m.group(2))
    else:
        mf = FLOOR_LABEL.search(t) or FLOOR_WORD.search(t)
        floor = int(mf.group(1)) if mf else None
        mfs = FLOORS_LABEL.search(t) or FLOORS_WORD.search(t)
        floors = int(mfs.group(1)) if mfs else None

    owner_kind = "unknown"
    commission = None
    if OWNER.search(t):
        owner_kind = "owner"
        signals.append("owner_words")
    source_name = normalize(f"{source_title or ''} {channel or ''}")
    # "Bez makler", "Maklersiz TOP" are owners' channels: the word makler there says the opposite
    realtor_source = bool(REALTOR.search(source_name)) and not NO_REALTOR.search(source_name)
    if (REALTOR.search(t) or (realtor_source and owner_kind == "unknown")) and not NO_REALTOR.search(t):
        owner_kind = "realtor"
        signals.append("realtor_words" if REALTOR.search(t) else "realtor_channel")
        c = COMMISSION.search(t)
        commission = int(c.group(1)) if c and int(c.group(1)) <= 100 else 50

    phone, tg, landmark = contacts(t, channel)

    return Extracted(
        rooms=rooms, price_usd=int(round(price / 5) * 5), area=area, floor=floor, floors=floors,
        district_id=find_district(t, districts), landmark=landmark,
        owner_kind=owner_kind, commission_pct=commission, phone=phone, telegram=tg,
        description=mask_phones(text.strip())[:4000], signals=signals,
    )
