"""Веб-интерфейс анализатора БАД (только стандартная библиотека Python).

Запуск:  python -m bad_checker.web  [--host 127.0.0.1] [--port 8000]
"""
from __future__ import annotations

import argparse
import base64
import json
import math
import logging
import re
import time
import urllib.parse
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from ..analyzer import analyze
from ..debuglog import capture_logs, setup_logging
from ..ocr import OCRUnavailable, image_to_text
from .. import registry, sync_store, updater, vision
from ..parser import product_from_text
from ..report import to_dict, to_markdown

log = logging.getLogger("bad_checker.web")
ROOT = Path(__file__).resolve().parent.parent.parent
SITE = ROOT / "site"                                   # фронтенд (тот же, что на GitHub Pages)
DATA = Path(__file__).resolve().parent.parent / "data"  # справочники
TYPES = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
         ".js": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8",
         ".webmanifest": "application/manifest+json", ".png": "image/png", ".svg": "image/svg+xml",
         ".mjs": "text/javascript; charset=utf-8", ".wasm": "application/wasm", ".icc": "application/vnd.iccprofile"}
MAX_BODY = 15 * 1024 * 1024  # 15 МБ — фото этикетки с запасом


def ocr_status() -> dict:
    try:
        from ..ocr import _deps
        _deps()
        return {"available": True}
    except OCRUnavailable as e:
        return {"available": False, "reason": str(e)}


def handle_analyze(payload: dict) -> dict:
    """Анализ по запросу API. С "debug": true в ответ добавляется журнал всех шагов (debug_log)."""
    if payload.get("debug"):
        with capture_logs() as records:
            result = _handle_analyze(payload)
        result["debug_log"] = records
        return result
    return _handle_analyze(payload)


def _dosing(payload: dict) -> tuple[float, bool]:
    """Приёмов в сутки и «количества на единицу» из запроса — строго: неверное значение — ошибка 400, а не подстановка."""
    raw = payload.get("units_per_day", 1)
    if isinstance(raw, bool) or raw is None:
        raise ValueError("units_per_day — число приёмов (единиц) в сутки, больше нуля")
    try:
        per_day = float(str(raw).replace(",", ".").strip())
    except ValueError:
        raise ValueError(f"units_per_day «{raw}» — не число") from None
    if not math.isfinite(per_day) or per_day <= 0 or per_day > 100:
        raise ValueError(f"units_per_day = {raw}: нужно число больше 0 (единиц в сутки)")
    per_unit = payload.get("amounts_per_unit", True)
    if not isinstance(per_unit, bool):
        raise ValueError("amounts_per_unit — true или false (логическое значение, не строка)")
    return per_day, per_unit


def _text(payload: dict, key: str) -> str:
    """Текстовое поле запроса: строка или отсутствует; другое значение — ошибка 400, а не обрыв соединения."""
    v = payload.get(key)
    if v is None:
        return ""
    if not isinstance(v, str):
        raise ValueError(f"{key} — ожидается строка")
    return v.strip()


def _handle_analyze(payload: dict) -> dict:
    t0 = time.time()
    log.debug("Запрос: %s", {k: (f"<{len(v)} символов>" if isinstance(v, str) and len(v) > 200 else v)
                             for k, v in payload.items()})
    ocr_text = ""
    image = payload.get("image")
    if image and not isinstance(image, str):
        raise ValueError("image — строка base64 или data:image/…;base64,…")
    if image:
        m = re.match(r"data:image/[\w.+-]+;base64,(.*)", image, re.S)
        raw = base64.b64decode(m.group(1) if m else image)
        log.debug("Фото: %d байт, распознавание: %s", len(raw), payload.get("recognizer") or "tesseract")
        if payload.get("recognizer") == "ai":
            if not vision.is_configured():
                raise vision.VisionError("На сервере не настроен ключ OpenRouter (OPENROUTER_API_KEY)")
            ocr_text = vision.image_to_text_ai(raw, model=payload.get("model"))
        else:
            try:
                ocr_text = image_to_text(raw, langs=payload.get("langs"))
            except OSError as e:                     # не изображение (PIL.UnidentifiedImageError) или битый файл
                raise ValueError(f"image — не удалось открыть изображение ({e.__class__.__name__})") from None

    composition = _text(payload, "composition_text")
    label = _text(payload, "label_text")
    if ocr_text:
        composition = f"{composition}\n{ocr_text}".strip()
        label = f"{label}\n{ocr_text}".strip()
    if not composition and not label:
        # пустой запрос — ошибка 400, а не «НЕ СООТВЕТСТВУЕТ» по пустому составу
        raise ValueError("на изображении не распознан текст — переснимите этикетку крупнее и резче" if image
                         else "нет данных для анализа: передайте composition_text, label_text или image")

    per_day, per_unit = _dosing(payload)
    product = product_from_text(composition, name=_text(payload, "name") or "Без названия",
                                units_per_day=per_day, label_text=label)
    product.amounts_per_unit = per_unit
    report = analyze(product)
    result = to_dict(report)
    result["ocr_text"] = ocr_text
    result["markdown"] = to_markdown(report)
    log.info("Анализ «%s»: %s за %.2f с", product.name, report.verdict, time.time() - t0)
    return result


_SYNC_FILE_RE = re.compile(r"^/api/sync/([^/]+)/files/([^/?]+)$")


def _sync_file(path: str) -> tuple[str, str] | None:
    """/api/sync/<хранилище>/files/<файл> → (хранилище, файл)."""
    m = _SYNC_FILE_RE.match(path.split("?", 1)[0])
    return (m.group(1), m.group(2)) if m else None


class Handler(BaseHTTPRequestHandler):
    server_version = "BADChecker/0.2"

    _head = False                                    # запрос HEAD: заголовки как у GET, без тела

    def _send(self, status: int, body: bytes, ctype: str) -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if not self._head:
            self.wfile.write(body)

    def _json(self, status: int, data: dict) -> None:
        self._send(status, json.dumps(data, ensure_ascii=False).encode(), "application/json; charset=utf-8")

    def do_GET(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0]
        if path == "/api/health":
            # каждая возможность — отдельно и по факту: OCR (Tesseract), модель ИИ (ключ), реестр (последнее обращение
            # к порталу ЕАЭС; reachable=None — ещё не обращались), синхронизация (каталог доступен для записи)
            sync_ok, sync_err = sync_store.writable()
            return self._json(200, {"ok": True, "ocr": ocr_status(),
                                     "vision": {"available": vision.is_configured(), "model": vision.default_model()},
                                     "registry": {"available": True, **registry.status},
                                     "sync": {"available": sync_ok, "error": sync_err},
                                     "update": updater.health()})
        if path == "/api/update":                    # есть ли новая версия программы в GitHub (?force=1 — без кэша)
            return self._json(200, updater.check(force="force=1" in self.path.partition("?")[2].split("&")))
        if path == "/api/update/status":             # ход установки обновления (опрашивается во время обновления)
            return self._json(200, {"status": updater.status(), "current": updater.installed()})
        if (f := _sync_file(path)):
            try:
                data = sync_store.get_file(*f)
            except sync_store.SyncError as e:
                return self._json(400, {"error": str(e)})
            return self._send(200, data, "application/octet-stream") if data else self._json(404, {"error": "нет файла"})
        if path.startswith("/api/sync/"):
            try:
                cur = sync_store.get(path[len("/api/sync/"):])
            except sync_store.SyncError as e:
                return self._json(400, {"error": str(e)})
            return self._json(200, cur) if cur else self._json(404, {"error": "нет данных"})
        if path == "/api/registry":
            q = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
            limit = q.get("limit", ["20"])[0]
            if not limit.strip().isdigit():
                return self._json(400, {"error": "limit — целое число от 1 до 50"})
            try:
                return self._json(200, registry.query(q.get("field", ["NUMB_DOC"])[0], q.get("value", [""])[0], int(limit)))
            except ValueError as e:
                return self._json(400, {"error": str(e)})
            except registry.RegistryError as e:
                return self._json(502, {"error": str(e)})
        if path == "/":
            path = "/index.html"
        base, rel = (DATA, path[len("/data/"):]) if path.startswith("/data/") else (SITE, path.lstrip("/"))
        target = (base / rel).resolve()
        if not target.is_file() or base.resolve() not in target.parents:
            return self._json(404, {"error": "Не найдено"})
        ctype = TYPES.get(target.suffix, "application/octet-stream")
        self._send(200, target.read_bytes(), ctype)

    def do_HEAD(self) -> None:  # noqa: N802
        """Как GET, но без тела (проверки доступности сайта, curl -I); раньше сервер отвечал 501."""
        self._head = True
        try:
            self.do_GET()
        finally:
            self._head = False

    def do_PUT(self) -> None:  # noqa: N802
        if not self.path.startswith("/api/sync/"):
            return self._json(404, {"error": "Не найдено"})
        length = int(self.headers.get("Content-Length") or 0)
        if (f := _sync_file(self.path)):
            if length <= 0 or length > sync_store.MAX_FILE:
                return self._json(413 if length else 400, {"error": "файл пустой или больше 4 МБ"})
            try:
                sync_store.put_file(*f, self.rfile.read(length))
                return self._json(200, {"ok": True})
            except sync_store.SyncError as e:
                return self._json(400, {"error": str(e)})
        if length <= 0 or length > sync_store.MAX_BYTES + 1000:
            return self._json(413 if length else 400, {"error": "пустой запрос или больше 1 МБ"})
        try:
            status, body = sync_store.put(self.path[len("/api/sync/"):], json.loads(self.rfile.read(length)))
            self._json(status, body)
        except (sync_store.SyncError, ValueError) as e:
            self._json(400, {"error": str(e)})

    def do_DELETE(self) -> None:  # noqa: N802
        f = _sync_file(self.path)
        if not f:
            return self._json(404, {"error": "Не найдено"})
        try:
            sync_store.delete_file(*f)
            self._json(200, {"ok": True})
        except sync_store.SyncError as e:
            self._json(400, {"error": str(e)})

    def do_POST(self) -> None:  # noqa: N802
        if self.path == "/api/update":
            try:
                # пароль в заголовке — в кодировке URL (в заголовках HTTP допустима только латиница)
                return self._json(202, updater.request(urllib.parse.unquote(self.headers.get("X-Update-Token") or "")))
            except updater.UpdateError as e:
                return self._json(e.status, {"error": str(e)})
        if self.path != "/api/analyze":
            return self._json(404, {"error": "Не найдено"})
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BODY:
            return self._json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE if length else 400,
                              {"error": "Пустой запрос или файл больше 15 МБ"})
        try:
            payload = json.loads(self.rfile.read(length))
            if not isinstance(payload, dict):
                raise ValueError("ожидается JSON-объект")
            self._json(200, handle_analyze(payload))
        except (OCRUnavailable, vision.VisionError) as e:
            self._json(503, {"error": str(e)})
        except (ValueError, KeyError) as e:
            self._json(400, {"error": f"Некорректные данные: {e}"})
        except Exception as e:                       # не обрывать соединение без ответа: ошибка — в журнал, клиенту — 500
            log.exception("Ошибка анализа")
            self._json(500, {"error": f"Внутренняя ошибка анализа ({e.__class__.__name__}). Подробности — в журнале сервера"})

    def log_message(self, fmt, *args):
        log.info("%s %s", self.address_string(), fmt % args)


def main(argv=None) -> None:
    ap = argparse.ArgumentParser(prog="bad_checker.web", description="Веб-интерфейс анализатора БАД")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--debug", action="store_true", help="подробный журнал всех шагов анализа в консоль")
    ap.add_argument("--log-file", help="дополнительно записать журнал в файл")
    args = ap.parse_args(argv)
    setup_logging(logging.DEBUG if args.debug else logging.INFO, args.log_file)
    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"Анализатор БАД: http://{args.host}:{args.port}  (Ctrl+C — остановить)")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass

