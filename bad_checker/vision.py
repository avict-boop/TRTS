"""Распознавание фото этикетки моделью ИИ через OpenRouter (https://openrouter.ai).

Модель только переписывает текст этикетки (инструкция — rules.json → ai_ocr.prompt);
проверку по-прежнему делает движок по справочникам, поэтому результат воспроизводим и проверяем.

Настройка (переменные окружения):
  OPENROUTER_API_KEY   ключ OpenRouter (обязательно)
  OPENROUTER_MODEL     модель, по умолчанию rules.json → ai_ocr.default_model
  OPENROUTER_BASE_URL  по умолчанию https://openrouter.ai/api/v1
"""
from __future__ import annotations

import base64
import io
import json
import logging
import os
import re
import time
import urllib.error
import urllib.request
from pathlib import Path

log = logging.getLogger("bad_checker.vision")
_RULES = json.loads((Path(__file__).parent / "data" / "rules.json").read_text(encoding="utf-8"))["ai_ocr"]
TIMEOUT = 900       # без лимита длины ответ модели может быть долгим


class VisionError(RuntimeError):
    pass


def is_configured() -> bool:
    return bool(os.environ.get("OPENROUTER_API_KEY"))


def default_model() -> str:
    return os.environ.get("OPENROUTER_MODEL") or _RULES["default_model"]


def _image_data_url(source: str | Path | bytes) -> str:
    """Цветное фото, обрезанное по этикетке и уменьшенное до max_image_side, в JPEG data URL."""
    from PIL import Image, ImageOps
    from .ocr import find_label_box
    img = Image.open(io.BytesIO(source) if isinstance(source, bytes) else source)
    img = ImageOps.exif_transpose(img).convert("RGB")
    log.debug("Фото для ИИ: %dx%d", img.width, img.height)
    box = find_label_box(img.convert("L"), Image)
    if box:
        img = img.crop(box)
    side = _RULES["max_image_side"]
    img.thumbnail((side, side), Image.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=int(_RULES["jpeg_quality"] * 100))
    log.debug("Отправляется изображение %dx%d, %d КБ JPEG", img.width, img.height, len(buf.getvalue()) // 1024)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()


def clean_ai_text(text: str) -> str:
    """Убрать обёртку ```…```, если модель её всё же добавила."""
    text = text.strip()
    m = re.fullmatch(r"```[\w-]*\n(.*?)\n?```", text, re.S)
    return (m.group(1) if m else text).strip()


def image_to_text_ai(source: str | Path | bytes, model: str | None = None, api_key: str | None = None) -> str:
    key = api_key or os.environ.get("OPENROUTER_API_KEY")
    if not key:
        raise VisionError("Не задан ключ OpenRouter: переменная окружения OPENROUTER_API_KEY")
    model = model or default_model()
    base = os.environ.get("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1").rstrip("/")
    body = {
        "model": model, "temperature": 0,          # max_tokens не задан: своего лимита длины ответа нет
        "messages": [{"role": "user", "content": [
            {"type": "text", "text": _RULES["prompt"]},
            {"type": "image_url", "image_url": {"url": _image_data_url(source)}},
        ]}],
    }
    req = urllib.request.Request(f"{base}/chat/completions", data=json.dumps(body).encode(), headers={
        "Content-Type": "application/json", "Authorization": f"Bearer {key}",
        "HTTP-Referer": "https://github.com/avict-boop/TRTS", "X-Title": "BAD Checker (TRTS)",
    })
    log.debug("Запрос к OpenRouter: модель %s", model)
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
            res = json.loads(r.read())
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:500]
        log.error("OpenRouter HTTP %s: %s", e.code, detail)
        raise VisionError(_http_error_message(e.code, detail)) from e
    except (urllib.error.URLError, TimeoutError) as e:
        log.error("OpenRouter недоступен: %s", e)
        raise VisionError(f"OpenRouter недоступен: {e}") from e
    if "error" in res:
        log.error("OpenRouter вернул ошибку: %s", res["error"])
        raise VisionError(f"OpenRouter: {res['error'].get('message', res['error'])}")
    text = clean_ai_text(res["choices"][0]["message"].get("content") or "")
    usage = res.get("usage") or {}
    log.debug("Ответ за %.1f с: модель %s, токены %s→%s, стоимость %s, %d символов",
              time.time() - t0, res.get("model", model), usage.get("prompt_tokens"), usage.get("completion_tokens"),
              usage.get("cost"), len(text))
    log.debug("Текст от ИИ:\n%s", text)
    if not text:
        raise VisionError("Модель вернула пустой ответ")
    return text


def _http_error_message(code: int, detail: str) -> str:
    return {
        401: "OpenRouter: неверный или отозванный ключ",
        402: "OpenRouter: на счёте недостаточно средств",
        403: "OpenRouter: доступ запрещён (ключ ограничен или модель недоступна)",
        404: "OpenRouter: модель не найдена",
        408: "OpenRouter: превышено время ожидания",
        429: "OpenRouter: слишком много запросов, повторите позже",
    }.get(code, f"OpenRouter: ошибка {code}: {detail[:200]}")
