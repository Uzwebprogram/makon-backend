"""Pipeline service (stdlib only).

POST /internal/v1/posts   {"source_id": 1, "posts": [{channel, message_id, posted_at, text, photos}]}
POST /internal/v1/extract {"text": "..."}  -> what the rules extract (used by the admin "ИИ-разбор" page later)
GET  /healthz

Collectors push batches here. The Telegram channel collector (MTProto, needs TELEGRAM_API_ID/HASH of a
dedicated account) is a separate worker: see README.md. Batches can also be replayed from a JSONL file:
    python -m pipeline.replay fixtures/posts.jsonl
"""
from __future__ import annotations

import hmac
import json
import logging
import os
import socket
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import ai_extract, clients
from .extract import Extracted, extract
from .process import process_batch

logging.basicConfig(level=logging.INFO, format='{"level":"%(levelname)s","service":"pipeline","msg":"%(message)s"}')
PORT = int(os.environ.get("PORT", "3600"))


class Server(ThreadingHTTPServer):
    address_family = socket.AF_INET6

    def server_bind(self):
        self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
        super().server_bind()


MAX_BODY = 2_000_000


class Handler(BaseHTTPRequestHandler):
    server_version = "makon-pipeline"

    def _send(self, status: int, body: dict) -> None:
        raw = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def log_message(self, *_args) -> None:  # quiet access log
        return

    def do_GET(self) -> None:  # noqa: N802
        if self.path == "/healthz":
            return self._send(200, {"status": "ok"})
        return self._send(404, {"error": {"code": "NOT_FOUND"}})

    def do_POST(self) -> None:  # noqa: N802
        if not hmac.compare_digest(self.headers.get("x-internal-token", ""), clients.INTERNAL_TOKEN or "\0"):
            return self._send(401, {"error": {"code": "AUTH_REQUIRED"}})
        size = int(self.headers.get("content-length") or 0)
        if size > MAX_BODY:
            return self._send(400, {"error": {"code": "VALIDATION_ERROR", "details": {"field": "body"}}})
        try:
            body = json.loads(self.rfile.read(size) or b"{}")
        except json.JSONDecodeError:
            return self._send(400, {"error": {"code": "VALIDATION_ERROR", "details": {"field": "body"}}})
        if self.path == "/internal/v1/posts":
            posts = body.get("posts")
            if not isinstance(posts, list) or not all(isinstance(p, dict) and {"channel", "message_id", "posted_at", "text"} <= p.keys() for p in posts):
                return self._send(400, {"error": {"code": "VALIDATION_ERROR", "details": {"field": "posts"}}})
            return self._send(200, process_batch(posts, body.get("source_id")))
        if self.path in ("/internal/v1/extract", "/v1/admin/ai/extract"):  # the second one comes through the gateway (staff only)
            text, districts = str(body.get("text", "")), clients.districts()
            x = ai_extract.improve(extract(text, districts, body.get("channel")), text, districts, body.get("channel"))
            return self._send(200, {"ok": isinstance(x, Extracted), "result": x.to_dict() if isinstance(x, Extracted) else {"skipped": x.reason},
                                    "ai": ai_extract.status()})
        return self._send(404, {"error": {"code": "NOT_FOUND"}})


def main() -> None:
    if len(clients.INTERNAL_TOKEN) < 32:
        raise SystemExit("INTERNAL_TOKEN must be at least 32 characters")
    logging.info("listening on %s", PORT)
    ai_extract.log_status()
    # "::" accepts IPv6 and IPv4 (dual stack); private networks such as Railway's use IPv6.
    # Hosts without IPv6 fall back to IPv4 only.
    try:
        server: ThreadingHTTPServer = Server(("::", PORT), Handler)
    except OSError:
        server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    server.serve_forever()


if __name__ == "__main__":
    main()
