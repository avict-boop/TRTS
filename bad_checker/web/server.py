"""Веб-интерфейс анализатора БАД (только стандартная библиотека Python).

Запуск:  python -m bad_checker.web  [--host 127.0.0.1] [--port 8000]
"""
from __future__ import annotations

import argparse
import base64
import os
import json
import math
import logging
import posixpath
import re
import time
import urllib.parse
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from ..analyzer import analyze
from ..debuglog import capture_logs, setup_logging
from ..ocr import OCRUnavailable, image_to_text
from .. import auditdelivery, registry, sync_store, updater, vision
from . import aiproxy, auth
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


def app_info() -> dict:
    """Версия сайта (version.json сборки) и ревизия кода (git), если сервер установлен из git."""
    info = {"version": None, "build": None, "commit": None}
    try:
        v = json.loads((SITE / "version.json").read_text("utf-8"))
        info.update(version=v.get("version"), build=v.get("build"))
    except (OSError, ValueError):
        pass
    cur = updater.installed()
    if cur:
        info["commit"] = cur.get("commit")
    return info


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
    # только текст этикетки — состав берётся из него (как на сайте: разбор всего текста), а не «нет состава»
    if not composition:
        composition = label
    product = product_from_text(composition, name=_text(payload, "name") or "Без названия",
                                units_per_day=per_day, label_text=label)
    product.amounts_per_unit = per_unit
    # приём в единицах, не связанных с таблицей (капли и мл без соотношения): превышение — «возможно»
    product.dose_unverified = _text(payload, "dose_unverified") or None
    # частота приёма не указана: превышение при одном приёме установлено, «в норме» — нет
    product.dose_min_only = _text(payload, "dose_min_only") or None
    # приём «по 1–2 капсулы»: наименьшее число единиц в сутки — только показ, нормы по units_per_day
    lo = payload.get("units_per_day_min")
    if lo is not None:
        if isinstance(lo, bool) or not isinstance(lo, (int, float)) or not math.isfinite(lo) or not 0 < lo <= per_day:
            raise ValueError("units_per_day_min — число больше 0 и не больше units_per_day")
        product.units_per_day_min = float(lo)
    regs = payload.get("regimens")
    if regs is not None and not (isinstance(regs, list) and all(isinstance(r, dict) for r in regs)):
        raise ValueError("regimens — список объектов {kind, min_age, units_per_day}")
    product.regimens = regs or None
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


# без входа (когда он включён) доступны только страница входа и то, что ей нужно: оформление, значки, манифест
# (по манифесту и значкам сайт ставится на экран «Домой» и со страницы входа)
# sw.js — тоже: браузер проверяет новую версию обработчика офлайн-режима не всегда с кукой (файл тот же, что на GitHub)
PUBLIC = {"/login", "/api/health", "/api/logout", "/manifest.webmanifest", "/sw.js",
          "/css/palettes.css", "/css/login.css", "/js/theme.js"}
PUBLIC_PREFIXES = ("/icons/",)
LOCAL = ("127.0.0.1", "::1")
SAFE_NEXT = re.compile(r"/[A-Za-z0-9._~/?#=&%+-]{0,500}")


class Handler(BaseHTTPRequestHandler):
    server_version = "BADChecker/0.2"

    _head = False                                    # запрос HEAD: заголовки как у GET, без тела
    _extra: list | tuple = ()                        # дополнительные заголовки ответа (вход: Set-Cookie, Location)
    _logged_in = False

    def _send(self, status: int, body: bytes, ctype: str) -> bool:
        """Отправить ответ. False — посетитель уже отключился (закрыл страницу, пропала связь): это не ошибка сервера."""
        try:
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("X-Content-Type-Options", "nosniff")
            for k, v in self._extra:
                self.send_header(k, v)
            self.end_headers()
            if not self._head:
                self.wfile.write(body)
            return True
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True
            log.info("Посетитель отключился, не дождавшись ответа на %s %s", self.command, self.path.split("?", 1)[0])
            return False

    def _json(self, status: int, data: dict) -> None:
        self._send(status, json.dumps(data, ensure_ascii=False).encode(), "application/json; charset=utf-8")

    # ---------- вход по паролю ----------
    def _client_ip(self) -> str:
        """Адрес посетителя; за обратным прокси на этом же сервере (Caddy) — последний в X-Forwarded-For."""
        ip = self.client_address[0]
        fwd = self.headers.get("X-Forwarded-For")
        if fwd and ip in LOCAL:
            ip = fwd.split(",")[-1].strip() or ip
        return ip

    def _https(self) -> bool:
        return self.client_address[0] in LOCAL and self.headers.get("X-Forwarded-Proto", "").lower() == "https"

    def _same_origin(self) -> bool:
        """Изменяющий запрос пришёл со страницы этого же сайта (заголовок Origin) — защита от подделки запросов."""
        origin = self.headers.get("Origin")
        if not origin:
            return True                              # не браузер (curl, скрипт) — кука сама по себе не уйдёт
        return urllib.parse.urlsplit(origin).netloc.lower() == (self.headers.get("Host") or "").lower()

    def _allowed(self, method: str) -> bool:
        """Можно ли выполнять запрос. Если нет — ответ (страница входа или 401/403) уже отправлен."""
        self._extra = []
        self._logged_in = False
        if not auth.enabled():
            return True
        path = self.path.split("?", 1)[0]
        if method in ("POST", "PUT", "DELETE") and not self._same_origin():
            self._json(403, {"error": "запрос с чужого сайта"})
            return False
        issued = auth.check_token(auth.token_from_cookies(self.headers.get("Cookie")))
        if issued is not None:
            self._logged_in = True
            if time.time() - issued > auth.RENEW_AFTER:      # вход продлевается при каждом заходе — пароль не спросят снова
                self._extra.append(("Set-Cookie", auth.cookie_header(auth.make_token(), self._https())))
            return True
        # открытые пути — только в каноническом виде: /icons/../index.html не должен открыть программу без пароля
        if (path in PUBLIC or path.startswith(PUBLIC_PREFIXES)) and posixpath.normpath(path) == path and "\\" not in path:
            return True
        if method in ("GET", "HEAD") and path in ("/", "/index.html"):
            self._login_page("", path)
            return False
        self._json(401, {"error": "нужен вход по паролю — откройте сайт заново", "login": True})
        return False

    def _login_page(self, message: str, next_path: str = "/", status: int = 401) -> None:
        # чужой сайт не может показать страницу входа у себя во фрейме (frame-ancestors работает только в заголовке)
        self._extra += [("Cache-Control", "no-store"), ("X-Frame-Options", "DENY"), ("Referrer-Policy", "same-origin"),
                        ("Content-Security-Policy", "frame-ancestors 'none'")]
        self._send(status, auth.login_page(message, next_path), "text/html; charset=utf-8")

    def _login(self) -> None:
        """POST /login (форма): верный пароль — кука входа и переход в программу; неверный — задержка и счётчик попыток."""
        ip = self._client_ip()
        if not auth.enabled():
            self._extra.append(("Location", "/"))
            return self._send(303, b"", "text/plain")
        wait = auth.throttle.wait(ip)
        if wait:
            self._extra.append(("Retry-After", str(int(wait) + 1)))
            return self._login_page(f"Слишком много неверных попыток. Попробуйте через {auth.minutes(wait)}.", "/", 429)
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if not 0 <= length <= 4096:
            return self._login_page("Неверный запрос.", "/", 400)
        form = urllib.parse.parse_qs(self.rfile.read(length).decode("utf-8", "replace") if length > 0 else "")
        password = form.get("password", [""])[0]
        nxt = form.get("next", ["/"])[0]
        # только свой сайт (без перехода на чужой) и только безопасные символы: адрес попадает в заголовок Location
        if not SAFE_NEXT.fullmatch(nxt) or nxt.startswith("//"):
            nxt = "/"
        if password and auth.verify_password(password, auth.password_hash()):
            auth.throttle.success(ip)
            log.info("Вход: верный пароль с %s", ip)
            self._extra += [("Set-Cookie", auth.cookie_header(auth.make_token(), self._https())), ("Location", nxt),
                            ("Cache-Control", "no-store")]
            return self._send(303, b"", "text/plain")
        time.sleep(auth.FAIL_DELAY)
        locked = auth.throttle.failure(ip)
        log.warning("Вход: неверный пароль с %s%s", ip, f" — адрес заблокирован на {auth.minutes(locked)}" if locked else "")
        if locked:
            self._extra.append(("Retry-After", str(int(locked) + 1)))
            return self._login_page(f"Неверный пароль. Слишком много попыток — вход закрыт на {auth.minutes(locked)}.", nxt, 429)
        self._login_page("Неверный пароль.", nxt)

    def do_GET(self) -> None:  # noqa: N802
        if self._allowed("GET"):
            self._get()

    def _get(self) -> None:
        path = self.path.split("?", 1)[0]
        if path == "/login":
            if self._logged_in or not auth.enabled():
                self._extra.append(("Location", "/"))
                return self._send(303, b"", "text/plain")
            return self._login_page("", "/", 200)
        if path == "/api/health":
            # каждая возможность — отдельно и по факту: OCR (Tesseract), модель ИИ (ключ), реестр (последнее обращение
            # к порталу ЕАЭС; reachable=None — ещё не обращались), синхронизация (каталог доступен для записи)
            sync_ok, sync_err = sync_store.writable()
            return self._json(200, {"ok": True, "ocr": ocr_status(),
                                     "vision": {"available": vision.is_configured(), "model": vision.default_model()},
                                     "registry": {"available": True, **registry.status},
                                     "sync": {"available": sync_ok, "error": sync_err},
                                     "update": updater.health(),
                                     "auth": {"enabled": auth.enabled(), "logged_in": self._logged_in},
                                     "openrouter": {"available": aiproxy.available(), "jobs": True},
                                     "app": app_info(),
                                     # без входа — только «включено/нет»: имя хранилища и очередь видны после входа
                                     "audit_delivery": audit_health(self._logged_in)})
        if path.startswith("/api/openrouter/jobs/"):     # ответ модели на запрос-задачу (202 — ещё отвечает)
            job = path[len("/api/openrouter/jobs/"):]
            status, out = aiproxy.result(job)
            self._extra.append(("Cache-Control", "no-store"))
            if status != 202 and (t := aiproxy.timing(job)):   # сколько отвечала модель — для журнала аудита
                self._extra.append(("X-AI-Job-Timing", json.dumps(t, separators=(",", ":"))))
            if self._send(status, out, "application/json; charset=utf-8") and status != 202 and not self._head:
                aiproxy.delivered(job)
            return None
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
        if path.startswith("/api/audit/") and not audit_allowed():
            return self._json(403, {"error": AUDIT_NEEDS_AUTH})
        if path == "/api/audit/status":
            self._extra.append(("Cache-Control", "no-store"))
            return self._json(200, auditdelivery.get().status())
        if path == "/api/audit/export":               # тот же архив, что ушёл в хранилище для аудита (по run_id)
            q = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
            got = auditdelivery.get().export_for_run(q.get("run_id", [""])[0])
            if not got:
                return self._json(404, {"error": "архива с этим запуском на сервере нет"})
            self._extra += [("Content-Disposition", f'attachment; filename="{got[1]}"'), ("Cache-Control", "no-store")]
            return self._send(200, got[0], "application/zip")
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
            if self._allowed("HEAD"):
                self._get()
        finally:
            self._head = False

    def do_PUT(self) -> None:  # noqa: N802
        if self._allowed("PUT"):
            self._put()

    def _put(self) -> None:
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
        if self._allowed("DELETE"):
            self._delete()

    def _delete(self) -> None:
        f = _sync_file(self.path)
        if not f:
            return self._json(404, {"error": "Не найдено"})
        try:
            sync_store.delete_file(*f)
            self._json(200, {"ok": True})
        except sync_store.SyncError as e:
            self._json(400, {"error": str(e)})

    def do_POST(self) -> None:  # noqa: N802
        if self._allowed("POST"):
            self._post()

    def _post(self) -> None:
        if self.path == "/login":
            return self._login()
        if self.path == "/api/logout":
            self._extra.append(("Set-Cookie", auth.clear_cookie_header(self._https())))
            return self._json(200, {"ok": True})
        if self.path in ("/api/openrouter/jobs", "/api/openrouter/chat/completions"):
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > aiproxy.MAX_BODY:
                return self._json(413 if length else 400, {"error": {"message": "пустой запрос или больше 40 МБ"}})
            body, referer = self.rfile.read(length), self.headers.get("HTTP-Referer") or self.headers.get("Referer") or ""
            self._extra.append(("Cache-Control", "no-store"))
            if self.path == "/api/openrouter/jobs":   # задача: ответ сразу, модель отвечает в фоне
                status, out, _ = aiproxy.submit(body, referer)
                return self._send(status, out, "application/json; charset=utf-8")
            status, out, job = aiproxy.chat_job(body, referer)
            if job and (t := aiproxy.timing(job)):
                self._extra.append(("X-AI-Job-Timing", json.dumps(t, separators=(",", ":"))))
            if self._send(status, out, "application/json; charset=utf-8") and job:
                aiproxy.delivered(job)
            return None
        if self.path.startswith("/api/audit/"):
            return self._audit_post(self.path.split("?", 1)[0])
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

    def _audit_post(self, path: str) -> None:
        """Доставка для аудита: приём архива, регистрация запуска, повтор, сверка (ТЗ §12)."""
        d = auditdelivery.get()
        self._extra.append(("Cache-Control", "no-store"))
        if not audit_allowed():
            return self._json(403, {"error": AUDIT_NEEDS_AUTH})
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if path == "/api/audit/deliver":
            if not 0 < length <= d.cfg.max_zip:
                return self._json(413 if length > 0 else 400, {"error": f"пустой запрос или архив больше {d.cfg.max_zip // 1048576} МБ"})
            status, out = d.submit(self.rfile.read(length), self.headers.get("X-Audit-Filename"))
            return self._json(status, out)
        if path == "/api/audit/register":
            if not 0 < length <= 4096:
                return self._json(400, {"error": "пустой запрос или больше 4 КБ"})
            try:
                payload = json.loads(self.rfile.read(length))
            except ValueError:
                return self._json(400, {"error": "ожидается JSON"})
            if not isinstance(payload, dict):
                return self._json(400, {"error": "ожидается JSON-объект"})
            status, out = d.register(payload)
            return self._json(status, out)
        if path == "/api/audit/auditor-access":         # итог проверки чтения подключением аудитора (A38) — записывает владелец
            if not 0 < length <= 4096:
                return self._json(400, {"error": "пустой запрос или больше 4 КБ"})
            try:
                payload = json.loads(self.rfile.read(length))
                return self._json(200, d.set_auditor_access(str(payload.get("status")), (str(payload["note"])[:300] if payload.get("note") else None)))
            except (ValueError, AttributeError) as e:
                return self._json(400, {"error": str(e)})
        if length > 0:
            self.rfile.read(min(length, 4096))
        if path == "/api/audit/retry":
            return self._json(200, d.retry())
        if path == "/api/audit/reconcile":
            if not d.cfg.enabled:
                return self._json(503, {"error": d.cfg.problem or "автокопирование не настроено"})
            try:
                return self._json(200, d.reconcile()["summary"])
            except auditdelivery.DeliveryError as e:
                return self._json(502, {"error": str(e)})
        return self._json(404, {"error": "Не найдено"})

    def log_message(self, fmt, *args):
        log.info("%s %s", self.address_string(), fmt % args)


AUDIT_NEEDS_AUTH = "автокопирование для аудита работает только со входом по паролю (иначе писать в хранилище и читать архивы мог бы любой посетитель)"


def audit_allowed() -> bool:
    """Приём и выдача архивов аудита — только со входом по паролю; сервер в своей сети — явно, BAD_AUDIT_PUBLIC=1."""
    return auth.enabled() or os.environ.get("BAD_AUDIT_PUBLIC", "").strip() == "1"


def audit_health(logged_in: bool) -> dict:
    d = auditdelivery.get()
    if not audit_allowed():
        return {"enabled": False, "problem": AUDIT_NEEDS_AUTH if d.cfg.enabled else None}
    return d.health() if logged_in or not auth.enabled() else {"enabled": d.cfg.enabled}


def main(argv=None) -> None:
    ap = argparse.ArgumentParser(prog="bad_checker.web", description="Веб-интерфейс анализатора БАД")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--debug", action="store_true", help="подробный журнал всех шагов анализа в консоль")
    ap.add_argument("--log-file", help="дополнительно записать журнал в файл")
    args = ap.parse_args(argv)
    setup_logging(logging.DEBUG if args.debug else logging.INFO, args.log_file)
    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    auditdelivery.get().start()          # фоновая доставка выгрузок для аудита (если настроена: BAD_AUDIT_REPO)
    print(f"Анализатор БАД: http://{args.host}:{args.port}  (Ctrl+C — остановить)")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass

