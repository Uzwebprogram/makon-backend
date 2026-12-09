"""Polite HTTP for the site parsers (stdlib only).

- one request at a time, with a pause between requests (parser.delay_ms, +-30% jitter);
- robots.txt of every host is read once a day and respected;
- 429 / 5xx / network errors are retried 3 times with growing back-off (Retry-After honoured);
- any other 4xx fails at once (403 usually means the site blocks the server's IP).
"""
from __future__ import annotations

import json
import os
import random
import time
import urllib.error
import urllib.request
import urllib.robotparser
from urllib.parse import urlsplit

USER_AGENT = os.environ.get("PARSER_USER_AGENT", "Mozilla/5.0 (compatible; MakonBot/1.0; +https://makon-arm.vercel.app)")
TIMEOUT = float(os.environ.get("PARSER_TIMEOUT_SECONDS", "25"))
RETRIES = 3


class FetchError(Exception):
    """A page could not be fetched; message is shown to staff."""

    def __init__(self, url: str, reason: str, status: int | None = None):
        super().__init__(f"{reason} ({url})")
        self.url, self.reason, self.status = url, reason, status


_robots: dict[str, tuple[float, urllib.robotparser.RobotFileParser | None]] = {}


def _robots_for(url: str, opener) -> urllib.robotparser.RobotFileParser | None:
    parts = urlsplit(url)
    root = f"{parts.scheme}://{parts.netloc}"
    cached = _robots.get(root)
    if cached and time.time() - cached[0] < 86400:
        return cached[1]
    rp = urllib.robotparser.RobotFileParser()
    try:
        raw = opener(urllib.request.Request(root + "/robots.txt", headers={"User-Agent": USER_AGENT}), timeout=TIMEOUT).read().decode("utf-8", "replace")
        rp.parse(raw.splitlines())
    except urllib.error.HTTPError as err:
        rp = None if err.code >= 400 else rp  # no robots.txt: everything allowed
    except (urllib.error.URLError, TimeoutError, OSError):
        rp = None
    _robots[root] = (time.time(), rp)
    return rp


class Fetcher:
    def __init__(self, delay_ms: int = 2500, opener=None, sleep=time.sleep):
        self.delay = max(1.0, delay_ms / 1000)
        self.open = opener or urllib.request.urlopen
        self.sleep = sleep
        self.requests = 0
        self._last = 0.0

    def _wait(self) -> None:
        pause = self.delay * random.uniform(0.7, 1.3)
        left = self._last + pause - time.time()
        if self._last and left > 0:
            self.sleep(left)

    def allowed(self, url: str) -> bool:
        rp = _robots_for(url, self.open)
        return rp is None or rp.can_fetch(USER_AGENT, url)

    def get_json(self, url: str, headers: dict | None = None) -> dict:
        if not self.allowed(url):
            raise FetchError(url, "запрещено robots.txt")
        last_err = "нет ответа"
        status = None
        for attempt in range(RETRIES + 1):
            self._wait()
            self._last = time.time()
            self.requests += 1
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json", "Accept-Language": "ru,uz;q=0.8", **(headers or {})})
            try:
                with self.open(req, timeout=TIMEOUT) as resp:
                    return json.loads(resp.read().decode("utf-8", "replace"))
            except urllib.error.HTTPError as err:
                status = err.code
                if err.code == 429 or err.code >= 500:
                    last_err = f"HTTP {err.code}"
                    retry_after = err.headers.get("Retry-After") if err.headers else None
                    wait = float(retry_after) if retry_after and retry_after.isdigit() else 3 * (2 ** attempt)
                    if attempt < RETRIES:
                        self.sleep(min(wait, 60) + random.uniform(0, 1))
                    continue
                reason = "сайт закрыл доступ (HTTP 403): возможно, блокирует IP сервера" if err.code == 403 else f"HTTP {err.code}"
                raise FetchError(url, reason, err.code) from err
            except json.JSONDecodeError as err:
                raise FetchError(url, "ответ не JSON: сайт поменял формат?") from err
            except (urllib.error.URLError, TimeoutError, OSError) as err:
                last_err = f"сеть: {getattr(err, 'reason', err)}"
                if attempt < RETRIES:
                    self.sleep(3 * (2 ** attempt) + random.uniform(0, 1))
        raise FetchError(url, f"{last_err}, {RETRIES + 1} попытки", status)
