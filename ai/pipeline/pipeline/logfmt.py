"""One JSON object per log line for the Python services (pipeline, collector, parsers).

The old `format='{"level":..., "msg":"%(message)s"}'` did not escape the message: a quote in it (httpx writes
`"HTTP/1.1 200 OK"`) broke the JSON, Railway could not read the level and showed the line as an error.
A traceback also went out as extra plain lines. Here the message and any traceback are escaped by json.dumps.
"""
import json
import logging


class JsonFormatter(logging.Formatter):
    def __init__(self, service: str):
        super().__init__()
        self.service = service

    def format(self, record: logging.LogRecord) -> str:
        out = {"level": record.levelname, "service": self.service, "msg": record.getMessage()}
        if record.exc_info:
            out["error"] = self.formatException(record.exc_info)
        return json.dumps(out, ensure_ascii=False)


def setup(service: str) -> None:
    handler = logging.StreamHandler()
    handler.setFormatter(JsonFormatter(service))
    root = logging.getLogger()
    root.handlers[:] = [handler]
    root.setLevel(logging.INFO)
    # one INFO line per Claude call ("HTTP Request: POST ...") is noise; their warnings and errors still show
    for name in ("httpx", "httpcore", "anthropic"):
        logging.getLogger(name).setLevel(logging.WARNING)
