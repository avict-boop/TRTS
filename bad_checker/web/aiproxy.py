"""Ключ OpenRouter на сервере: браузер отправляет запросы к ИИ на /api/openrouter/…, сервер добавляет
ключ (OPENROUTER_API_KEY) и пересылает их в OpenRouter. Ключ не попадает ни в браузер, ни в код сайта.

Работает только вместе со входом по паролю (BAD_PASSWORD_HASH): иначе ключом мог бы пользоваться любой посетитель.
Открыть без пароля можно явно — BAD_OPENROUTER_PUBLIC=1 (например, сервер только в своей сети).

Запрос к модели идёт до нескольких минут. Телефон за это время может оборвать соединение (свернули приложение,
сменилась сеть, браузер не ждёт так долго) — а ответ уже оплачен. Поэтому запрос выполняется как задача:
POST /api/openrouter/jobs → {job}; GET /api/openrouter/jobs/<job> → 202, пока модель отвечает, затем ответ OpenRouter.
Готовый ответ хранится JOB_TTL; такой же запрос, пока его ответ не забран (или ещё выполняется), не оплачивается
второй раз — получает тот же ответ. Прежний адрес /api/openrouter/chat/completions работает так же, но ждёт ответа сам.

Из OpenRouter ответ берётся потоком (stream): пока модель думает, OpenRouter присылает отметки «идёт обработка»,
поэтому зависшее соединение видно за STALL секунд, а не через 15 минут. Обрыв или тишина — запрос повторяется
(до RETRIES раз). Браузер получает обычный цельный ответ, как без потока.
"""
from __future__ import annotations

import hashlib
import http.client
import json
import logging
import os
import re
import secrets
import threading
import time
import urllib.error
import urllib.request

from . import auth

log = logging.getLogger("bad_checker.aiproxy")
UPSTREAM = "https://openrouter.ai/api/v1"
MAX_BODY = 40 * 1024 * 1024       # несколько фото сторон упаковки в одном запросе
TIMEOUT = 900                     # длинный ответ модели без лимита длины
STALL = 120                       # тишина в потоке дольше — соединение зависло (отметки обработки идут каждые секунды)
RETRIES = 2                       # повторов после обрыва или зависания соединения с OpenRouter
RETRY_PAUSE = 3
JOB_TTL = 15 * 60                 # сколько хранится готовый ответ: телефон заберёт его и после обрыва связи
MAX_RUNNING = 8                   # одновременных запросов к модели
JOB_ID = re.compile(r"[0-9a-f]{32}")


def _key() -> str:
    return os.environ.get("OPENROUTER_API_KEY", "").strip()


def available() -> bool:
    return bool(_key()) and (auth.enabled() or os.environ.get("BAD_OPENROUTER_PUBLIC", "").strip() == "1")


def _error(status: int, message: str) -> tuple[int, bytes]:
    # в формате ошибок OpenRouter — страница показывает их так же, как ответы самого OpenRouter
    return status, json.dumps({"error": {"code": status, "message": message}}, ensure_ascii=False).encode()


def _parse(body: bytes) -> tuple[dict | None, tuple[int, bytes] | None]:
    """Проверить запрос до отправки в OpenRouter → (запрос, None) или (None, ошибка)."""
    if not available():
        return None, _error(404, "ключ OpenRouter на сервере не настроен")
    try:
        req = json.loads(body)
    except ValueError:
        return None, _error(400, "запрос — не JSON")
    if not isinstance(req, dict) or not isinstance(req.get("messages"), list) or not req.get("model"):
        return None, _error(400, "нужны model и messages")
    if req.get("stream"):
        return None, _error(400, "потоковые ответы (stream) не поддерживаются")
    return req, None


class _Broken(Exception):
    """Соединение с OpenRouter оборвалось или зависло — запрос можно повторить."""


def _assemble(res) -> tuple[int, bytes]:
    """Поток OpenRouter (SSE) → (HTTP-код, цельный ответ в формате без потока)."""
    content, reasoning = [], []
    meta: dict = {}
    finish = native = usage = None
    got = False                                   # пришла хотя бы одна порция ответа
    for raw in res:
        line = raw.decode("utf-8", "replace").strip()
        if not line or line.startswith(":"):      # «: OPENROUTER PROCESSING» — отметка, что модель работает
            continue
        if not line.startswith("data:"):
            continue
        data = line[5:].strip()
        if data == "[DONE]":
            break
        try:
            chunk = json.loads(data)
        except ValueError:
            continue
        if chunk.get("error"):                    # ошибка посреди ответа: отдать как ошибку OpenRouter
            err = chunk["error"]
            code = err.get("code") if isinstance(err.get("code"), int) and 400 <= err.get("code") < 600 else 502
            return code, json.dumps({"error": err}, ensure_ascii=False).encode()
        got = True
        for k in ("id", "model", "provider", "created", "system_fingerprint"):
            if chunk.get(k) is not None:
                meta.setdefault(k, chunk[k])
        if chunk.get("usage"):
            usage = chunk["usage"]
        ch = (chunk.get("choices") or [{}])[0] or {}
        delta = ch.get("delta") or {}
        if isinstance(delta.get("content"), str):
            content.append(delta["content"])
        if isinstance(delta.get("reasoning"), str):
            reasoning.append(delta["reasoning"])
        finish = ch.get("finish_reason") or finish
        native = ch.get("native_finish_reason") or native
    else:
        raise _Broken("поток оборвался без завершения ответа")
    if not got:
        raise _Broken("пустой ответ")
    msg = {"role": "assistant", "content": "".join(content)}
    if reasoning:
        msg["reasoning"] = "".join(reasoning)
    choice = {"index": 0, "message": msg, "finish_reason": finish}
    if native:
        choice["native_finish_reason"] = native
    out = {**meta, "object": "chat.completion", "choices": [choice]}
    if usage is not None:
        out["usage"] = usage
    return 200, json.dumps(out, ensure_ascii=False).encode()


def _once(upstream: str, payload: bytes, referer: str) -> tuple[int, bytes]:
    r = urllib.request.Request(f"{upstream}/chat/completions", data=payload, method="POST", headers={
        "Authorization": f"Bearer {_key()}", "Content-Type": "application/json", "Accept": "text/event-stream",
        "HTTP-Referer": referer or "https://github.com/avict-boop/TRTS", "X-Title": "BAD Checker (TRTS)"})
    try:
        with urllib.request.urlopen(r, timeout=STALL) as res:
            if "text/event-stream" not in (res.headers.get("Content-Type") or ""):
                return res.status, res.read()     # ответ без потока (так отвечают и на ошибки) — как есть
            return _assemble(res)
    except urllib.error.HTTPError as e:
        return e.code, e.read()
    except (TimeoutError, ConnectionError, http.client.HTTPException) as e:
        raise _Broken(str(e) or e.__class__.__name__) from e
    except urllib.error.URLError as e:
        if isinstance(e.reason, (TimeoutError, ConnectionError)):
            raise _Broken(str(e.reason) or e.reason.__class__.__name__) from e
        raise


def _forward(req: dict, body: bytes, referer: str) -> tuple[int, bytes]:
    """Отправить проверенный запрос в OpenRouter с ключом сервера → (HTTP-код, тело ответа без потока)."""
    upstream = (os.environ.get("OPENROUTER_BASE_URL", "").strip() or UPSTREAM).rstrip("/")   # как в vision.py
    payload = json.dumps({**req, "stream": True}, ensure_ascii=False).encode()
    t0 = time.time()
    attempt = 0
    while True:
        try:
            status, out = _once(upstream, payload, referer)
            break
        except _Broken as e:
            attempt += 1
            if attempt > RETRIES or time.time() - t0 > TIMEOUT:
                log.warning("OpenRouter недоступен: %s (попыток: %d)", e, attempt)
                return _error(502, f"OpenRouter недоступен с сервера: {e} (попыток: {attempt})")
            log.warning("OpenRouter: %s — повтор %d из %d", e, attempt, RETRIES)
            time.sleep(RETRY_PAUSE)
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
    log.info("ИИ через сервер: модель %s, запрос %d КБ, HTTP %d за %.1f с, стоимость $%s, ответ %s ток. из %s, завершение: %s%s",
             req.get("model"), len(body) // 1024, status, time.time() - t0, cost if cost is not None else "?",
             tokens if tokens is not None else "?", req.get("max_tokens") or "предела модели", finish or "?",
             f", повторов после обрыва: {attempt}" if attempt else "")
    return status, out


class Job:
    """Запрос к модели, выполняемый в фоне. Тело запроса не хранится — только его хеш (для повторов)."""

    def __init__(self, digest: str):
        self.id = secrets.token_hex(16)
        self.digest = digest
        self.started = time.time()
        self.finished: float | None = None
        self.status, self.out = 0, b""
        self.delivered = False                        # ответ отдан браузеру целиком
        self.done = threading.Event()


_jobs: dict[str, Job] = {}
_lock = threading.Lock()


def _prune(now: float) -> None:
    for jid in [jid for jid, j in _jobs.items() if j.finished and now - j.finished > JOB_TTL]:
        del _jobs[jid]


def _run(job: Job, req: dict, body: bytes, referer: str) -> None:
    try:
        status, out = _forward(req, body, referer)
    except Exception as e:                            # задача не должна зависнуть навсегда
        log.exception("Ошибка запроса к ИИ")
        status, out = _error(502, f"ошибка сервера при запросе к ИИ ({e.__class__.__name__})")
    job.status, job.out, job.finished = status, out, time.time()
    job.done.set()


def submit(body: bytes, referer: str = "") -> tuple[int, bytes, Job | None]:
    """Начать запрос к модели → (202, {"job": id}, задача) или (код, ошибка, None).
    Такой же запрос, который ещё выполняется или чей удачный ответ не забран, не отправляется второй раз."""
    req, err = _parse(body)
    if err:
        return (*err, None)
    digest = hashlib.sha256(body).hexdigest()
    with _lock:
        now = time.time()
        _prune(now)
        for j in _jobs.values():
            if j.digest == digest and not j.delivered and (not j.done.is_set() or j.status == 200):
                log.info("ИИ через сервер: такой же запрос %s — повторно не оплачивается",
                         "уже выполняется" if not j.done.is_set() else "уже выполнен, ответ ещё не был получен")
                return 202, json.dumps({"job": j.id, "reused": True}).encode(), j
        if sum(not j.done.is_set() for j in _jobs.values()) >= MAX_RUNNING:
            return (*_error(429, "слишком много одновременных запросов к ИИ — дождитесь ответа на предыдущие"), None)
        job = Job(digest)
        _jobs[job.id] = job
    threading.Thread(target=_run, args=(job, req, body, referer), daemon=True, name=f"ai-{job.id[:8]}").start()
    return 202, json.dumps({"job": job.id, "reused": False}).encode(), job


def result(job_id: str) -> tuple[int, bytes]:
    """Ответ задачи: 202 {pending, elapsed}, пока модель отвечает; затем ответ OpenRouter (код и тело как есть)."""
    with _lock:
        _prune(time.time())
        job = _jobs.get(job_id) if JOB_ID.fullmatch(job_id or "") else None
    if job is None:
        return _error(410, "запрос к ИИ не найден на сервере: сервер перезапускался или ответ хранился дольше "
                           f"{JOB_TTL // 60} минут — запустите ещё раз")
    if not job.done.is_set():
        return 202, json.dumps({"pending": True, "elapsed": round(time.time() - job.started)}).encode()
    return job.status, job.out


def delivered(job_id: str) -> None:
    """Браузер получил ответ: следующий такой же запрос — новый (например, «повторить» ради другого ответа)."""
    job = _jobs.get(job_id)
    if job is not None and job.done.is_set():
        job.delivered = True


def _iso(t: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(t)) + f".{int(t % 1 * 1000):03d}Z"


def timing(job_id: str) -> dict | None:
    """Время задачи на сервере — для журнала аудита: когда принята, когда пришёл ответ модели и сколько она отвечала.
    Ожидание на телефоне бывает длиннее: свёрнутое приложение не опрашивает сервер, а ответ ждёт его здесь."""
    job = _jobs.get(job_id) if JOB_ID.fullmatch(job_id or "") else None
    if job is None or job.finished is None:
        return None
    return {"job_started_at": _iso(job.started), "job_finished_at": _iso(job.finished),
            "upstream_ms": round((job.finished - job.started) * 1000)}


def chat_job(body: bytes, referer: str = "") -> tuple[int, bytes, str | None]:
    """Переслать запрос к модели и дождаться ответа → (HTTP-код, тело ответа, номер задачи или None).
    Ответ, который не удалось отдать, остаётся у задачи: повтор такого же запроса получит его без новой оплаты."""
    status, out, job = submit(body, referer)
    if job is None:
        return status, out, None
    job.done.wait()
    return job.status, job.out, job.id


def chat(body: bytes, referer: str = "") -> tuple[int, bytes]:
    return chat_job(body, referer)[:2]
