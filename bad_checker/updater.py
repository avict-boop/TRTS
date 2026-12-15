"""Проверка и установка обновлений программы на своём сервере.

Программа на сервере — клон репозитория git. Проверка: последний коммит ветки в GitHub (git ls-remote) против
установленного; список изменений — из GitHub API (сравнение коммитов), без него проверка тоже работает.

Установка — не из веб-сервера (он работает без прав на запись в каталог программы), а отдельной службой root:
веб-сервер пишет файл запроса <BAD_UPDATE_DIR>/update-request, systemd (bad-checker-update.path) запускает
deploy/server/update.sh, тот пишет ход и итог в <BAD_UPDATE_DIR>/update-status.json. Без BAD_UPDATE_DIR
доступна только проверка. BAD_UPDATE_TOKEN — необязательный пароль на запуск обновления (заголовок X-Update-Token).
"""
from __future__ import annotations

import hmac
import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

log = logging.getLogger("bad_checker.updater")
APP_DIR = Path(__file__).resolve().parent.parent
CHECK_TTL = 300          # результат проверки GitHub хранится 5 минут (лимит GitHub API без ключа — 60 запросов в час)
RATE_LIMIT = 30          # запуск обновления — не чаще раза в 30 секунд
QUEUE_TIMEOUT = 90       # запрос не подхвачен службой обновления за это время — сообщить об ошибке настройки
GIT_TIMEOUT = 20
REQUEST_FILE = "update-request"
STATUS_FILE = "update-status.json"
_SHA = re.compile(r"^[0-9a-f]{40}$")
_cache: dict = {}
_lock = threading.Lock()


class UpdateError(Exception):
    """Ошибка запуска обновления: текст — для пользователя, status — HTTP-код ответа."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def _app_dir() -> Path:
    return Path(os.environ.get("BAD_APP_DIR") or APP_DIR)


def _state_dir() -> Path | None:
    d = os.environ.get("BAD_UPDATE_DIR", "").strip()
    return Path(d) if d else None


def _token() -> str:
    return os.environ.get("BAD_UPDATE_TOKEN", "").strip()


def _git(*args: str, cwd: Path | None = None, timeout: int = GIT_TIMEOUT) -> str:
    """git без вопросов в терминале и без чужих настроек. safe.directory — каталог программы обычно принадлежит root,
    а веб-сервер работает от другого пользователя: без этого git отказывается читать репозиторий."""
    git = shutil.which("git")
    if not git:
        raise UpdateError("на сервере не установлен git", 503)
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "GIT_TERMINAL_PROMPT": "0", "LC_ALL": "C",
           "HOME": tempfile.gettempdir()}
    cmd = [git]
    if cwd is not None:
        cmd += ["-c", f"safe.directory={cwd}", "-C", str(cwd)]
    try:
        r = subprocess.run(cmd + list(args), capture_output=True, text=True, timeout=timeout, env=env,
                           cwd=str(cwd) if cwd else "/")
    except subprocess.TimeoutExpired:
        raise UpdateError(f"git {args[0]}: нет ответа за {timeout} с", 504) from None
    if r.returncode:
        lines = (r.stderr or r.stdout).strip().splitlines()
        raise UpdateError(f"git {args[0]}: {lines[-1] if lines else 'ошибка'}"[:300], 502)
    return r.stdout.strip()


def installed() -> dict | None:
    """Установленная версия: коммит, ветка, дата, заголовок, адрес репозитория. None — не клон git."""
    app = _app_dir()
    if not (app / ".git").exists() or not shutil.which("git"):
        return None
    try:
        sha, date, subject = (_git("log", "-1", "--format=%H%n%cI%n%s", cwd=app).split("\n", 2) + ["", ""])[:3]
        branch = _git("rev-parse", "--abbrev-ref", "HEAD", cwd=app)
        url = _git("config", "--get", "remote.origin.url", cwd=app)
    except UpdateError as e:
        log.warning("Обновления: не удалось прочитать версию программы: %s", e)
        return None
    return {"commit": sha, "short": sha[:7], "date": date, "subject": subject, "branch": branch, "url": url}


def _github_repo(url: str) -> str | None:
    """owner/repo из адреса GitHub (https или ssh), иначе None."""
    m = re.match(r"^(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)([\w.-]+/[\w.-]+?)(?:\.git)?/?$", url)
    return m.group(1) if m else None


def _changes(repo: str, base: str, head: str) -> dict:
    """Список изменений между версиями из GitHub API (до 20 последних). Ошибка — не повод отказывать в проверке."""
    req = urllib.request.Request(f"https://api.github.com/repos/{repo}/compare/{base}...{head}",
                                 headers={"User-Agent": "bad-checker-updater", "Accept": "application/vnd.github+json"})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            data = json.loads(r.read().decode("utf-8"))
    except (urllib.error.URLError, OSError, ValueError) as e:
        log.info("Обновления: список изменений из GitHub недоступен: %s", e)
        return {}
    commits = [{"commit": c["sha"], "short": c["sha"][:7],
                "date": (c.get("commit") or {}).get("committer", {}).get("date"),
                "subject": ((c.get("commit") or {}).get("message") or "").split("\n", 1)[0][:200]}
               for c in data.get("commits") or [] if isinstance(c, dict) and c.get("sha")]
    return {"relation": data.get("status"), "behind": data.get("ahead_by"), "changes": commits[-20:][::-1]}


def _caps(cur: dict | None) -> dict:
    return {"check": cur is not None, "apply": cur is not None and _state_dir() is not None, "token_required": bool(_token())}


def health() -> dict:
    """Что умеет сервер: check — проверять обновления, apply — устанавливать, token_required — нужен пароль."""
    return _caps(installed())


def check(force: bool = False) -> dict:
    """Есть ли новая версия в GitHub. Результат кэшируется на CHECK_TTL секунд (force — проверить заново)."""
    cur = installed()
    out = {**_caps(cur), "current": cur, "status": status()}
    if cur is None:
        return {**out, "available": None, "error": "программа установлена не из git — проверка обновлений недоступна"}
    key = (cur["commit"], cur["url"], cur["branch"])
    with _lock:
        hit = _cache.get(key)
        if hit and not force and time.time() - hit["checked_at"] < CHECK_TTL:
            return {**out, **hit}
    res: dict = {"checked_at": time.time(), "error": None}
    try:
        if cur["branch"] == "HEAD":
            raise UpdateError("программа установлена не с ветки (detached HEAD)")
        line = _git("ls-remote", cur["url"], f"refs/heads/{cur['branch']}")
        latest = line.split()[0] if line else ""
        if not _SHA.match(latest):
            raise UpdateError(f"в репозитории нет ветки {cur['branch']}", 502)
        res.update(latest={"commit": latest, "short": latest[:7]}, available=latest != cur["commit"],
                   behind=0, changes=[], relation="identical")
        if res["available"]:
            res.update(behind=None, relation=None)
            if (repo := _github_repo(cur["url"])):
                res.update(_changes(repo, cur["commit"], latest))
            if res.get("relation") in ("behind", "diverged"):   # на сервере коммиты, которых нет в GitHub
                res["available"] = False
                res["error"] = ("версия на сервере новее GitHub" if res["relation"] == "behind"
                                else "версия на сервере расходится с GitHub — обновите вручную")
    except UpdateError as e:
        res.update(available=None, error=str(e))
    log.info("Обновления: установлено %s, в GitHub %s%s", cur["short"], (res.get("latest") or {}).get("short", "?"),
             f" — {res['error']}" if res["error"] else (" — есть новая версия" if res.get("available") else ""))
    with _lock:
        _cache.clear()
        _cache[key] = res
    return {**out, **res}


def _read_json(p: Path) -> dict | None:
    try:
        v = json.loads(p.read_text(encoding="utf-8"))
        return v if isinstance(v, dict) else None
    except (OSError, ValueError):
        return None


def status() -> dict:
    """Ход последнего обновления: idle | queued | running | done | failed | uptodate (+ сообщение и время)."""
    d = _state_dir()
    if d is None:
        return {"state": "disabled"}
    st = _read_json(d / STATUS_FILE) or {}
    req = _read_json(d / REQUEST_FILE)
    if req and float(req.get("requested_at") or 0) > float(st.get("started_at") or 0):
        waited = time.time() - float(req["requested_at"])
        if waited > QUEUE_TIMEOUT:
            return {"state": "failed", "requested_at": req["requested_at"],
                    "message": "служба обновления не запустилась — проверьте bad-checker-update.path на сервере"}
        return {"state": "queued", "requested_at": req["requested_at"], "target": req.get("target")}
    return {"state": st.get("state") or "idle", **{k: v for k, v in st.items() if k != "state"}}


def request(token: str = "") -> dict:
    """Запустить обновление: проверить пароль и наличие новой версии, записать запрос для службы обновления."""
    d = _state_dir()
    if d is None:
        raise UpdateError("установка обновлений с сервера не настроена (BAD_UPDATE_DIR)", 501)
    if _token() and not hmac.compare_digest(token.encode(), _token().encode()):
        raise UpdateError("неверный пароль обновления", 403)
    st = status()
    if st["state"] in ("queued", "running"):
        raise UpdateError("обновление уже идёт", 409)
    req = _read_json(d / REQUEST_FILE)
    if req and time.time() - float(req.get("requested_at") or 0) < RATE_LIMIT:
        raise UpdateError("обновление запускали только что — подождите полминуты", 429)
    info = check(force=True)
    if info.get("available") is None:
        raise UpdateError(f"не удалось проверить обновления: {info.get('error')}", 502)
    if not info["available"]:
        return {"state": "uptodate", "current": info["current"], "message": info.get("error") or "установлена последняя версия"}
    body = {"requested_at": time.time(), "from": info["current"]["commit"], "target": info["latest"]["commit"]}
    try:
        d.mkdir(parents=True, exist_ok=True)
        # прямая запись (не переименование): systemd .path (PathChanged) срабатывает на закрытие файла после записи
        try:
            (d / REQUEST_FILE).write_text(json.dumps(body), encoding="utf-8")
        except PermissionError:                  # файл оставлен другим пользователем (например, root вручную)
            (d / REQUEST_FILE).unlink()
            (d / REQUEST_FILE).write_text(json.dumps(body), encoding="utf-8")
    except OSError as e:
        raise UpdateError(f"не удалось записать запрос обновления: {e}", 500) from None
    log.info("Обновления: запрошено обновление %s → %s", body["from"][:7], body["target"][:7])
    return {"state": "queued", **body}
