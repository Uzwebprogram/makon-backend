"""Claude extraction for posts the rules cannot parse fully.

Called only when the rules give up on a post that looks like a rental (no rooms or no price found) or parse it
without a district. Cheap model, low effort, a daily call limit; any failure returns None and the rule result stands.

Env: ANTHROPIC_API_KEY (no key: AI off), AI_EXTRACT=off to switch it off, AI_EXTRACT_MODEL (default claude-haiku-5-5),
AI_DAILY_LIMIT (calls per UTC day and process, default 2000).

Cost controls: the answer for a post is cached in Operations by normalised text (a post reposted in ten channels is
paid for once), every call is written to the shared AI ledger (admin page «AI»: tokens and $ per day), the daily
dollar budget from the «ai» settings is respected, and the static instructions + district list are prompt-cached.
If Operations does not answer, extraction still works with the local daily limit.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import re
import logging
import os
import threading

from .extract import Extracted, Skipped, UZS_PER_USD, contacts, mask_phones, normalize

log = logging.getLogger("pipeline.ai")

MODEL = os.environ.get("AI_EXTRACT_MODEL", "claude-haiku-5-5")
DAILY_LIMIT = int(os.environ.get("AI_DAILY_LIMIT", "2000"))
PROMPT_VERSION = "v1"

SYSTEM = """You read Telegram posts about flats in Tashkent, written in Uzbek (latin or cyrillic) or Russian, often in realtor shorthand.
Return the listing facts as JSON. Rules:
- is_rental: true only if a flat (or room/house) is offered for long-term rent. Sale posts, requests ("ищу квартиру", "kvartira kerak"), ads and greetings are false.
- rooms: number of rooms (studio = 1). "3/2/9" shorthand means rooms/floor/floors.
- price and currency: the monthly rent the tenant pays. If two prices are given ("1000$ _ 800$ ga beriladi"), take the final one. Currency USD or UZS; "4.5 mln" = 4500000 UZS, "500 ming" = 500000 UZS. A bare 3-4 digit amount after "Цена"/"Narxi" is USD.
- area in m², floor, floors (building height).
- district_id: pick from the district list by id when the post names that district or a place clearly inside it; otherwise null. Never guess.
- owner_kind: "owner" if the owner posts it ("egasidan", "хозяин", "без риелтора"), "realtor" if an agent posts it (commission, "xizmat haqi", "услуга"), else "unknown".
- commission_pct: the realtor's commission in percent of one month's rent, if stated.
- landmark: nearest metro station or named landmark, short, as written.
Use null for anything the post does not say."""

SCHEMA = {
    "type": "object",
    "properties": {
        "is_rental": {"type": "boolean"},
        "rooms": {"type": ["integer", "null"]},
        "price": {"type": ["number", "null"]},
        "currency": {"type": "string", "enum": ["USD", "UZS", "unknown"]},
        "area": {"type": ["number", "null"]},
        "floor": {"type": ["integer", "null"]},
        "floors": {"type": ["integer", "null"]},
        "district_id": {"type": ["integer", "null"]},
        "owner_kind": {"type": "string", "enum": ["owner", "realtor", "unknown"]},
        "commission_pct": {"type": ["integer", "null"]},
        "landmark": {"type": ["string", "null"]},
    },
    "required": ["is_rental", "rooms", "price", "currency", "area", "floor", "floors", "district_id", "owner_kind", "commission_pct", "landmark"],
    "additionalProperties": False,
}

_client = None
_lock = threading.Lock()
_day = ""
_calls = 0
_disabled_reason: str | None = None  # set after an auth or billing error: no more calls until restart


def enabled() -> bool:
    return bool(os.environ.get("ANTHROPIC_API_KEY")) and os.environ.get("AI_EXTRACT", "on").lower() != "off" and _disabled_reason is None


def status() -> dict:
    return {"enabled": enabled(), "model": MODEL, "calls_today": _calls if _day == dt.datetime.now(dt.timezone.utc).date().isoformat() else 0,
            "daily_limit": DAILY_LIMIT, "disabled_reason": _disabled_reason}


def log_status() -> None:
    if enabled():
        log.info("AI extraction on, model=%s, daily limit=%s", MODEL, DAILY_LIMIT)
    else:
        log.info("AI extraction off (no ANTHROPIC_API_KEY or AI_EXTRACT=off)")


def _take_call() -> bool:
    global _day, _calls
    today = dt.datetime.now(dt.timezone.utc).date().isoformat()
    with _lock:
        if today != _day:
            _day, _calls = today, 0
        if _calls >= DAILY_LIMIT:
            return False
        _calls += 1
        return True


def _get_client():
    global _client
    if _client is None:
        import anthropic  # imported lazily: the rules run without the SDK installed

        _client = anthropic.Anthropic(timeout=30.0, max_retries=2)
    return _client


def _district_list(districts: list[dict]) -> str:
    lines = []
    for d in districts:
        names = [str(n) for n in (d.get("name_ru"), d.get("name_uz")) if n] + [str(a) for a in d.get("aliases", [])]
        lines.append(f"{int(d['id'])}: {', '.join(dict.fromkeys(names))}")
    return "\n".join(lines)


def cache_key(text: str) -> str:
    """Same post text = same key: case, spacing, punctuation and phone numbers do not matter."""
    t = text.lower().replace("ё", "е")
    t = re.sub(r"\+?\d[\d\s()-]{7,}\d", "#", t)
    t = re.sub(r"[^\w$#]+", " ", t).strip()
    return hashlib.sha256(f"{PROMPT_VERSION}\x01{t}".encode()).hexdigest()[:40]


def _gate(key: str) -> tuple[dict | None, bool]:
    """(cached answer, allowed). Operations down: no cache, allowed (the local daily limit still applies)."""
    from . import clients

    try:
        res = clients.call(clients.OPERATIONS_URL, "/internal/v1/ai/gate", {"feature": "extract", "key": key}, timeout=3)
        hit = res.get("hit")
        return (hit if isinstance(hit, dict) else None), bool(res.get("allowed", True))
    except Exception:  # noqa: BLE001 - the ledger must never stop extraction
        return None, True


def _record(key: str, usage, data: dict | None) -> None:
    from . import clients

    body = {
        "feature": "extract", "model": MODEL,
        "usage": {k: getattr(usage, k, 0) or 0 for k in ("input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")},
    }
    if data is not None:
        body.update({"key": key, "value": data, "ttl_seconds": 30 * 86400})
    try:
        clients.call(clients.OPERATIONS_URL, "/internal/v1/ai/record", body, timeout=3)
    except Exception:  # noqa: BLE001
        log.debug("AI usage not recorded")


def ask_claude(text: str, districts: list[dict]) -> dict | None:
    """One Messages API call (or a cached answer for the same text); the parsed JSON, or None on any failure."""
    global _disabled_reason
    if not enabled():
        return None
    key = cache_key(text)
    hit, allowed = _gate(key)
    if hit is not None:
        log.info("claude extract: cached answer reused")
        return hit
    if not allowed:
        log.info("claude extract: daily AI budget reached, using rules")
        return None
    if not _take_call():
        return None
    try:
        import anthropic

        client = _get_client()
        # the instructions and the district list are the same for every post: prompt-cached (cache reads cost 0.1x)
        resp = client.messages.create(
            model=MODEL,
            max_tokens=1024,
            system=[{"type": "text", "text": f"{SYSTEM}\n\nDistricts (id: names):\n{_district_list(districts)}", "cache_control": {"type": "ephemeral"}}],
            output_config={"effort": "low", "format": {"type": "json_schema", "schema": SCHEMA}},
            messages=[{"role": "user", "content": f"Post:\n{text[:4000]}"}],
        )
    except anthropic.AuthenticationError:
        _disabled_reason = "auth"
        log.error("Claude API: invalid ANTHROPIC_API_KEY, AI extraction off until restart")
        return None
    except anthropic.PermissionDeniedError as err:
        _disabled_reason = "permission"
        log.error("Claude API: key not allowed (%s), AI extraction off until restart", err.message)
        return None
    except anthropic.BadRequestError as err:
        if "credit" in err.message.lower() or "billing" in err.message.lower():
            _disabled_reason = "billing"
            log.error("Claude API: out of credit (%s), AI extraction off until restart", err.message)
        else:
            log.warning("Claude API bad request: %s", err.message)
        return None
    except anthropic.RateLimitError:
        log.warning("Claude API rate limited, using rules")
        return None
    except anthropic.APIStatusError as err:
        log.warning("Claude API error %s: %s", err.status_code, err.message)
        return None
    except anthropic.APIConnectionError as err:
        log.warning("Claude API connection error: %s", err)
        return None
    except ImportError:
        _disabled_reason = "no_sdk"
        log.error("anthropic package not installed, AI extraction off")
        return None
    if resp.stop_reason != "end_turn":
        _record(key, resp.usage, None)
        log.warning("Claude API stop_reason=%s, using rules", resp.stop_reason)
        return None
    raw = next((b.text for b in resp.content if b.type == "text"), "")
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        _record(key, resp.usage, None)
        log.warning("Claude API returned invalid JSON")
        return None
    data = data if isinstance(data, dict) else None
    _record(key, resp.usage, data)
    log.info("claude extract ok model=%s in=%s cached_in=%s out=%s", MODEL, resp.usage.input_tokens,
             getattr(resp.usage, "cache_read_input_tokens", 0), resp.usage.output_tokens)
    return data


def _int(v, lo: int, hi: int) -> int | None:
    try:
        n = int(v)
    except (TypeError, ValueError):
        return None
    return n if lo <= n <= hi else None


def to_extracted(data: dict, text: str, districts: list[dict], channel: str | None, rule: Extracted | None = None) -> Extracted | Skipped:
    """Validate Claude's answer into an Extracted. With `rule`, only fill the fields the rules left empty."""
    if rule is not None:
        if rule.district_id is None:
            ids = {int(d["id"]) for d in districts}
            did = _int(data.get("district_id"), 1, 10**6)
            rule.district_id = did if did in ids else None
        if rule.area is None and data.get("area") is not None:
            try:
                a = float(data["area"])
                rule.area = a if 10 <= a <= 1000 else None
            except (TypeError, ValueError):
                pass
        rule.floor = rule.floor if rule.floor is not None else _int(data.get("floor"), 0, 60)
        rule.floors = rule.floors if rule.floors is not None else _int(data.get("floors"), 1, 60)
        if rule.district_id is not None or rule.area is not None:
            rule.signals.append(f"ai_fill_{PROMPT_VERSION}")
        return rule

    if not data.get("is_rental"):
        return Skipped("not_a_rental")
    rooms = _int(data.get("rooms"), 1, 8)
    if rooms is None:
        return Skipped("no_rooms")
    signals = [f"ai_{PROMPT_VERSION}"]
    try:
        price = float(data.get("price"))
    except (TypeError, ValueError):
        return Skipped("no_price")
    if data.get("currency") == "UZS":
        price /= UZS_PER_USD
        signals.append("price_from_uzs")
    if not 50 <= price <= 20000:
        return Skipped("no_price")
    area = None
    try:
        area = float(data["area"]) if data.get("area") is not None else None
    except (TypeError, ValueError):
        area = None
    if area is not None and not 10 <= area <= 1000:
        area = None
    floor, floors = _int(data.get("floor"), 0, 60), _int(data.get("floors"), 1, 60)
    if floor is not None and floors is not None and floor > floors:
        floor = floors = None
    ids = {int(d["id"]) for d in districts}
    did = _int(data.get("district_id"), 1, 10**6)
    owner_kind = data.get("owner_kind") if data.get("owner_kind") in ("owner", "realtor") else "unknown"
    commission = None
    if owner_kind == "realtor":
        commission = _int(data.get("commission_pct"), 0, 100)
        commission = 50 if commission is None else commission
    phone, tg, landmark = contacts(normalize(text), channel)
    lm = data.get("landmark")
    landmark = landmark or (str(lm).strip()[:60] if isinstance(lm, str) and lm.strip() else None)
    return Extracted(
        rooms=rooms, price_usd=int(round(price / 5) * 5), area=area, floor=floor, floors=floors,
        district_id=did if did in ids else None, landmark=landmark, owner_kind=owner_kind, commission_pct=commission,
        phone=phone, telegram=tg, description=mask_phones(text.strip())[:4000], signals=signals,
    )


# rule skip reasons where the post may still be a rental the rules failed to read
RESCUE = {"no_rooms", "no_price"}


def improve(rule: Extracted | Skipped, text: str, districts: list[dict], channel: str | None = None) -> Extracted | Skipped:
    """The rule result, improved by Claude where the rules fell short. Never raises."""
    try:
        if isinstance(rule, Skipped):
            if rule.reason not in RESCUE or not enabled():
                return rule
            data = ask_claude(text, districts)
            if data is None:
                return rule
            x = to_extracted(data, text, districts, channel)
            # the rules' reason is kept when Claude can't do better either
            return x if isinstance(x, Extracted) else (x if x.reason == "not_a_rental" else rule)
        if rule.district_id is None and enabled():
            data = ask_claude(text, districts)
            if data is not None:
                return to_extracted(data, text, districts, channel, rule)
        return rule
    except Exception as err:  # noqa: BLE001 - AI must never break the pipeline
        log.warning("AI extraction failed, using rules: %s", err)
        return rule
