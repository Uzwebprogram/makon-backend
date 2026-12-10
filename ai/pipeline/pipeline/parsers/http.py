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
import re
import time
import urllib.error
import urllib.request
from urllib.parse import urlsplit

USER_AGENT = os.environ.get("PARSER_USER_AGENT", "Mozilla/5.0 (compatible; MakonBot/1.0; +https://makon-arm.vercel.app)")
TIMEOUT = float(os.environ.get("PARSER_TIMEOUT_SECONDS", "25"))
RETRIES = 3


class FetchError(Exception):
    """A page could not be fetched; message is shown to staff."""

    def __init__(self, url: str, reason: str, status: int | None = None):
        super().__init__(f"{reason} ({url})")
        self.url, self.reason, self.status = url, reason, status


class Robots:
    """robots.txt with the rules big search engines use: the group for our agent (or `*`), `*` and `$` in paths,
    and the LONGEST matching rule wins (Allow wins a tie). The stdlib parser takes the first match and ignores
    wildcards, so it can let through what a site forbids (e.g. `Disallow: /*?8` after `Allow: /`)."""

    def __init__(self, text: str, agent: str = "makonbot"):
        groups: list[tuple[list[str], list[tuple[bool, str]]]] = []
        agents: list[str] = []
        rules: list[tuple[bool, str]] = []
        for line in text.splitlines():
            line = line.split("#", 1)[0].strip()
            if ":" not in line:
                continue
            key, val = (x.strip() for x in line.split(":", 1))
            key = key.lower()
            if key == "user-agent":
                if rules:
                    groups.append((agents, rules))
                    agents, rules = [], []
                agents.append(val.lower())
            elif key in ("allow", "disallow") and agents:
                if val:
                    rules.append((key == "allow", val))
                elif not rules:
                    rules.append((True, "/"))  # empty Disallow: everything allowed
        if agents:
            groups.append((agents, rules))
        mine = [r for a, r in groups if any(x != "*" and x in agent for x in a)]
        self.rules = [x for r in (mine or [r for a, r in groups if "*" in a]) for x in r]

    @staticmethod
    def _regex(path: str) -> re.Pattern:
        end = path.endswith("$")
        body = re.escape(path[:-1] if end else path).replace(r"\*", ".*")
        return re.compile(body + ("$" if end else ""))

    def allowed(self, url: str) -> bool:
        parts = urlsplit(url)
        target = (parts.path or "/") + (f"?{parts.query}" if parts.query else "")
        best: tuple[int, bool] | None = None
        for allow, path in self.rules:
            if self._regex(path).match(target):
                key = (len(path), allow)
                if best is None or key > best:
                    best = key
        return True if best is None else best[1]


_robots: dict[str, tuple[float, Robots | None]] = {}


def _robots_for(url: str, opener) -> Robots | None:
    parts = urlsplit(url)
    root = f"{parts.scheme}://{parts.netloc}"
    cached = _robots.get(root)
    if cached and time.time() - cached[0] < 86400:
        return cached[1]
    try:
        raw = opener(urllib.request.Request(root + "/robots.txt", headers={"User-Agent": USER_AGENT}), timeout=TIMEOUT).read().decode("utf-8", "replace")
        rp: Robots | None = Robots(raw)
    except urllib.error.HTTPError as err:
        if err.code < 400 or err.code >= 500:
            raise FetchError(root + "/robots.txt", f"robots.txt недоступен (HTTP {err.code})", err.code) from err
        rp = None  # no robots.txt (4xx): everything allowed
    except (urllib.error.URLError, TimeoutError, OSError) as err:
        raise FetchError(root + "/robots.txt", f"robots.txt недоступен: {getattr(err, 'reason', err)}") from err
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
        return rp is None or rp.allowed(url)

    def get_json(self, url: str, headers: dict | None = None) -> dict:
        body = self._get(url, {"Accept": "application/json", **(headers or {})})
        try:
            return json.loads(body)
        except json.JSONDecodeError as err:
            raise FetchError(url, "ответ не JSON: сайт поменял формат?") from err

    def get_text(self, url: str, headers: dict | None = None) -> str:
        return self._get(url, {"Accept": "text/html,application/xml;q=0.9,*/*;q=0.8", **(headers or {})})

    def get_page(self, url: str) -> tuple[str, str]:
        """(final URL after redirects, body): a removed ad often redirects to its category."""
        return self._get(url, {"Accept": "text/html,application/xml;q=0.9,*/*;q=0.8"}, with_url=True)

    def _get(self, url: str, headers: dict, with_url: bool = False):
        if not self.allowed(url):
            raise FetchError(url, "запрещено robots.txt")
        last_err = "нет ответа"
        status = None
        for attempt in range(RETRIES + 1):
            self._wait()
            self._last = time.time()
            self.requests += 1
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept-Language": "ru,uz;q=0.8", **headers})
            try:
                with self.open(req, timeout=TIMEOUT) as resp:
                    body = resp.read().decode("utf-8", "replace")
                    return ((resp.geturl() if hasattr(resp, "geturl") else url) or url, body) if with_url else body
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
            except (urllib.error.URLError, TimeoutError, OSError) as err:
                last_err = f"сеть: {getattr(err, 'reason', err)}"
                if attempt < RETRIES:
                    self.sleep(3 * (2 ** attempt) + random.uniform(0, 1))
        raise FetchError(url, f"{last_err}, {RETRIES + 1} попытки", status)
