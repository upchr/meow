"""Shared troubleshooting FAQ cards.

Reads the same JSON shipped with the web app
(`client/apps/web/src/help/faqCards.json`), so App AI panel (`meow_docs`,
`/指南`) and QQ bot answer deployment/update/plugin questions from one source.
Pure standard library, no bot config needed.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any


def _cards_path() -> Path:
    override = os.environ.get("MEOW_FAQ_CARDS", "").strip()
    if override:
        return Path(override)
    # server/qqbot/meowbot/faq_cards.py -> repo root is parents[3]
    return Path(__file__).resolve().parents[3] / "client" / "apps" / "web" / "src" / "help" / "faqCards.json"


_CACHE: list[dict[str, Any]] | None = None
_CACHE_PATH: str = ""


def load_cards() -> list[dict[str, Any]]:
    global _CACHE, _CACHE_PATH
    path = _cards_path()
    key = str(path)
    if _CACHE is not None and _CACHE_PATH == key:
        return _CACHE
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        _CACHE = [c for c in data if isinstance(c, dict) and c.get("id") and c.get("title")]
    except Exception:
        _CACHE = []
    _CACHE_PATH = key
    return _CACHE


def search_cards(query: str, limit: int = 3) -> list[dict[str, Any]]:
    q = str(query or "").strip().lower()
    if not q:
        return []
    tokens = [t for t in q.split() if t]
    scored: list[tuple[int, dict[str, Any]]] = []
    for card in load_cards():
        title = str(card.get("title") or "").lower()
        keys = [str(k).lower() for k in card.get("keywords") or []]
        symptom = str(card.get("symptom") or "").lower()
        steps = " ".join(str(s) for s in card.get("steps") or []).lower()
        hay = f"{title} {' '.join(keys)} {symptom} {steps}"
        score = 0
        if q in title:
            score += 8
        if q in keys:
            score += 6
        if q in hay:
            score += 4
        for tok in tokens:
            if tok in title:
                score += 3
            if any(tok in k or k in tok for k in keys):
                score += 3
            if tok in symptom:
                score += 2
            if tok in steps:
                score += 1
        if score > 0:
            scored.append((score, card))
    scored.sort(key=lambda x: x[0], reverse=True)
    return [c for _, c in scored[: max(1, limit)]]


def format_card(card: dict[str, Any]) -> tuple[str, str]:
    steps = card.get("steps") or []
    lines = [str(card.get("symptom") or "")]
    for i, s in enumerate(steps, 1):
        lines.append(f"{i}. {s}")
    tools = "、".join(str(t) for t in card.get("tools") or [])
    if tools:
        lines.append(f"涉及工具：{tools}")
    doc = str(card.get("docPath") or "")
    if doc:
        lines.append(f"文档：{doc}")
    body = "\n".join(x for x in lines if x)
    return body, str(card.get("title") or card.get("id"))