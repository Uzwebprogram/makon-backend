"""Replays posts from a JSONL file through the pipeline (local testing, backfills).

    python -m pipeline.replay fixtures/posts.jsonl [--dry-run]
"""
from __future__ import annotations

import json
import sys

from . import clients
from .extract import Extracted, extract
from .process import process_batch


def main(argv: list[str]) -> None:
    if not argv:
        raise SystemExit(__doc__)
    with open(argv[0], encoding="utf-8") as fh:
        posts = [json.loads(line) for line in fh if line.strip()]
    if "--dry-run" in argv:
        districts = clients.districts()
        for p in posts:
            x = extract(p["text"], districts, p.get("channel"))
            print(json.dumps({"message_id": p["message_id"], **(x.to_dict() if isinstance(x, Extracted) else {"skipped": x.reason})}, ensure_ascii=False))
        return
    print(json.dumps(process_batch(posts), ensure_ascii=False))


if __name__ == "__main__":
    main(sys.argv[1:])
