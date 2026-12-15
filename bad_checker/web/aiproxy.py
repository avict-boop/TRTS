"""Ключ OpenRouter на сервере: браузер отправляет запросы к ИИ на /api/openrouter/chat/completions, сервер добавляет
ключ (OPENROUTER_API_KEY) и пересылает их в OpenRouter. Ключ не попадает ни в браузер, ни в код сайта.

Работает только вместе со входом по паролю (BAD_PASSWORD_HASH): иначе ключом мог бы пользоваться любой посетитель.
Открыть без пароля можно явно — BAD_OPENROUTER_PUBLIC=1 (например, сервер только в своей сети).
"""
from __future__ import annotations

import json
import logging
import os
import time
import urllib.error
import urllib.request

from . import auth

log = logging.getLogger("bad_checker.aiproxy")
UPSTREAM = "https://openrouter.ai/api/v1"
MAX_BODY = 40 * 1024 * 1024       # несколько фото сторон упаковки в одном запросе
TIMEOUT = 900                     # длинный ответ модели без лимита длины


def _key() -> str:
    return os.environ.get("OPENROUTER_API_KEY", "").strip()


def available() -> bool:
    return bool(_key()) and (auth.enabled() or os.environ.get("BAD_OPENROUTER_PUBLIC", "").strip() == "1")


def _error(status: int, message: str) -> tuple[int, bytes]:
    # в формате ошибок OpenRouter — страница показывает их так же, как ответы самого OpenRouter
    return status, json.dumps({"error": {"code": status, "message": message}}, ensure_ascii=False).encode()


def chat(body: bytes, referer: str = "") -> tuple[int, bytes]:
    """Переслать запрос к модели. → (HTTP-код, тело ответа)."""
    if not available():
        return _error(404, "ключ OpenRouter на сервере не настроен")
    try:
        req = json.loads(body)
    except ValueError:
        return _error(400, "запрос — не JSON")
    if not isinstance(req, dict) or not isinstance(req.get("messages"), list) or not req.get("model"):
        return _error(400, "нужны model и messages")
    if req.get("stream"):
        return _error(400, "потоковые ответы (stream) не поддерживаются")
    upstream = (os.environ.get("OPENROUTER_BASE_URL", "").strip() or UPSTREAM).rstrip("/")   # как в vision.py
    r = urllib.request.Request(f"{upstream}/chat/completions", data=body, method="POST", headers={
        "Authorization": f"Bearer {_key()}", "Content-Type": "application/json",
        "HTTP-Referer": referer or "https://github.com/avict-boop/TRTS", "X-Title": "BAD Checker (TRTS)"})
    t0 = time.time()
    try:
        with urllib.request.urlopen(r, timeout=TIMEOUT) as res:
            status, out = res.status, res.read()
    except urllib.error.HTTPError as e:
        status, out = e.code, e.read()
    except (urllib.error.URLError, OSError) as e:
        log.warning("OpenRouter недоступен: %s", e)
        return _error(502, f"OpenRouter недоступен с сервера: {getattr(e, 'reason', e)}")
    cost = tokens = finish = None
    try:
        data = json.loads(out)
        usage = data.get("usage") or {}
        cost, tokens = usage.get("cost"), usage.get("completion_tokens")
        finish = ((data.get("choices") or [{}])[0] or {}).get("finish_reason")
    except (ValueError, AttributeError, TypeError, IndexError):
        pass
    # ответ, обрезанный по max_tokens (finish_reason «length»), — частая причина «ответ не в формате JSON»
    log.info("ИИ через сервер: модель %s, запрос %d КБ, HTTP %d за %.1f с, стоимость $%s, ответ %s ток. из %s, завершение: %s",
             req.get("model"), len(body) // 1024, status, time.time() - t0, cost if cost is not None else "?",
             tokens if tokens is not None else "?", req.get("max_tokens") or "предела модели", finish or "?")
    return status, out
