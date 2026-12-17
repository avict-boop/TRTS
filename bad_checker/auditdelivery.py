"""Автоматическая доставка выгрузок для аудита в закрытый репозиторий GitHub (ТЗ «Экспорт для аудита», §12).

Клиент после каждого завершения проверки (и каждой новой ревизии) присылает ZIP профиля «Для внешнего аудита»
(POST /api/audit/deliver). Сервер:
  1. проверяет архив независимым валидатором (auditverify: целостность, ссылки, секреты) и профиль;
  2. кладёт его в устойчивую очередь на диске (каталог BAD_AUDIT_DIR) — очередь переживает перезапуск;
  3. обработчик в фоне перед КАЖДОЙ отправкой проверяет назначение: репозиторий закрыт (аноним получает 404 от GitHub API),
     ключ развёртывания даёт доступ, корневой коммит совпадает с закреплённым (подменённый репозиторий не примет данные);
  4. записывает exports/YYYY/MM/DD/{export_id}/ (archive.zip, delivery.json, manifest.json, сводка, дерево runs/),
     отправляет (git push), читает обратно отдельной копией и сверяет SHA-256 и размеры каждого файла;
  5. только после сверки публикует индекс: index/latest.json, index/YYYY/MM/index.json, index/YYYY/MM/DD/NNNN.jsonl,
     index/YYYY/MM/updates.jsonl (по дате изменения); сверка журнала — reconciliation/YYYY/MM/DD.json.
Состояния доставки: queued, uploading, verifying, verified, retry_wait, blocked, failed.

Ключи и пароли в браузер, журналы, ZIP и сообщения коммитов не попадают. Публичный репозиторий кода
(avict-boop/TRTS) как назначение запрещён. Настройка — переменные окружения BAD_AUDIT_* (см. deploy/server/README.md).

Командная строка (администратор на сервере):
  python -m bad_checker.auditdelivery status | retry | process | reconcile [ДАТА] | export RUN_ID -o файл.zip
                                     | access-check | auditor-access readable|partial_access|denied [--note …]
"""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import io
import json
import logging
import os
import re
import shlex
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

from . import auditverify

log = logging.getLogger("bad_checker.audit")

STATES = ("queued", "uploading", "verifying", "verified", "retry_wait", "blocked", "failed")
AUDITOR_ACCESS = ("untested", "readable", "partial_access", "denied")
FORBIDDEN_REPOS = {"avict-boop/trts"}               # публичный репозиторий кода: материалы проверок туда нельзя
REPO_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})/[A-Za-z0-9._-]{1,100}$")
EXPORT_RE = re.compile(r"^X[0-9a-f]{20}$")
RUN_RE = re.compile(r"^R[a-z0-9]{6,40}$")
NAME_RE = re.compile(r"^TRTS_Audit_[0-9A-Za-z_]{1,80}\.zip$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}")
TEXT_EXT = (".json", ".jsonl", ".md", ".txt", ".csv")
TOP_COPY = ("manifest.json", "00_README_RU.md", "01_SUMMARY_RU.md", "coverage.json", "conflicts.jsonl", "errors.jsonl",
            "redactions.json", "environment.json", "index.csv")
PAGE_RECORDS = 500                                  # записей на страницу индекса
PART_BYTES = 1024 * 1024                            # JSONL длиннее — частями по записям
ACCESS_TTL = 60                                     # приватность и доступ — не реже раза в минуту (аноним: 60 запросов API в час;
                                                    # при исчерпании лимита данные ждут — retry_wait, а не уходят без проверки)
BLOCKED_RECHECK = 900                               # заблокированное — повторная проверка причины раз в 15 минут
OVERDUE_AFTER = 1800                                # запуск без доставленной копии дольше 30 минут — просрочен
INDEX_RECORD_FIELDS = [
    "run_id", "revision_id", "export_id", "batch_id", "item_id", "parent_run_id", "started_at", "finished_at", "updated_at",
    "mode", "source_kind", "app_version", "build", "git_commit", "run_status", "assessment", "print_status", "registry_state",
    "ai_call_count", "conflict_count", "error_count", "completeness", "capture_profile", "delivery_status", "archive_path",
    "archive_sha256", "archive_bytes", "manifest_path", "summary_path", "limitations"]


class DeliveryError(Exception):
    """Ошибка доставки. kind: transient — повторить позже; blocked — ждать устранения причины (права, приватность);
    failed — пакет непригоден (повтор не поможет)."""

    def __init__(self, message: str, kind: str = "transient"):
        super().__init__(message)
        self.kind = kind


def now_iso(t: float | None = None) -> str:
    return datetime.fromtimestamp(time.time() if t is None else t, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def sha256(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def _scrub(s: str) -> str:
    """Сообщения git/ssh — без путей к ключу и адресов с учётными данными."""
    s = re.sub(r"(?i)(https?://)[^/@\s]+@", r"\1***@", str(s))
    s = re.sub(r"-i\s+\S+", "-i ***", s)
    return s.strip()[-400:]


# ---------- настройка ----------
class Config:
    def __init__(self, env: dict | None = None):
        e = os.environ if env is None else env
        self.repo = (e.get("BAD_AUDIT_REPO") or "").strip()
        self.branch = (e.get("BAD_AUDIT_BRANCH") or "main").strip()
        self.remote = (e.get("BAD_AUDIT_REMOTE") or (f"git@github.com:{self.repo}.git" if self.repo else "")).strip()
        self.data_dir = Path(e.get("BAD_AUDIT_DIR") or "audit-data")
        cred = e.get("CREDENTIALS_DIRECTORY")
        key = (e.get("BAD_AUDIT_KEY") or "").strip() or (str(Path(cred) / "audit_deploy_key") if cred else "")
        self.key = Path(key) if key else None
        kh = (e.get("BAD_AUDIT_KNOWN_HOSTS") or "").strip()
        self.known_hosts = Path(kh) if kh else Path(__file__).resolve().parent.parent / "deploy" / "server" / "github_known_hosts"
        # BAD_AUDIT_CAPTURE=full — максимально полная копия: все устройства ведут полный журнал новых проверок (оригиналы,
        # изображения для модели, необработанные ответы ИИ), в хранилище уходит профиль «Полный» (internal) без обезличивания;
        # пакет больше лимита — запасным профилем «Для внешнего аудита». Хранение исходных материалов разрешает владелец.
        self.capture = "full" if (e.get("BAD_AUDIT_CAPTURE") or "").strip().lower() == "full" else "basic"
        self.profiles = tuple(p.strip() for p in (e.get("BAD_AUDIT_PROFILES") or ("internal,external" if self.capture == "full" else "external")).split(",")
                              if p.strip())
        self.api = (e.get("BAD_AUDIT_API") or "https://api.github.com").rstrip("/")
        self.max_zip = int(e.get("BAD_AUDIT_MAX_ZIP") or 100 * 1024 * 1024)
        self.git_max = int(e.get("BAD_AUDIT_GIT_MAX") or 20 * 1024 * 1024)     # больше — архив не кладётся в Git
        self.retention_days = int(e.get("BAD_AUDIT_RETENTION_DAYS") or 90)       # локальные копии архивов на сервере
        self.code_repo = (e.get("BAD_AUDIT_CODE_REPO") or "avict-boop/TRTS").strip()
        self.problem = None
        if self.repo:
            if not REPO_RE.match(self.repo):
                self.problem = "BAD_AUDIT_REPO — нужно «владелец/имя»"
            elif self.repo.lower() in FORBIDDEN_REPOS or self.repo.lower() == self.code_repo.lower():
                self.problem = f"{self.repo} — публичный репозиторий кода: материалы проверок туда отправлять нельзя"
            elif not self.profiles or any(p not in ("internal", "external") for p in self.profiles):
                self.problem = "BAD_AUDIT_PROFILES — допустимы internal и external"
        self.enabled = bool(self.repo) and not self.problem and (e.get("BAD_AUDIT_ENABLED") or "1").strip() != "0"

    def ssh_command(self) -> str | None:
        if not self.key:
            return None
        kh = shlex.quote(str(self.known_hosts))
        return (f"ssh -F /dev/null -i {shlex.quote(str(self.key))} -o IdentitiesOnly=yes -o BatchMode=yes "
                f"-o StrictHostKeyChecking=yes -o UserKnownHostsFile={kh} -o ConnectTimeout=20")


# ---------- хранилище на диске ----------
class Store:
    """Очередь и состояние в каталоге BAD_AUDIT_DIR. Запись — через временный файл и rename (без полуфайлов)."""

    def __init__(self, cfg: Config):
        self.cfg = cfg
        self.dir = cfg.data_dir
        self.lock = threading.RLock()
        self.wake = threading.Event()             # каталоги создаются при первой записи (без настройки — ничего на диске)

    # файлы
    def _write(self, path: Path, data: bytes) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(path.name + ".tmp")
        with open(tmp, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)

    def _wjson(self, path: Path, obj) -> None:
        self._write(path, (json.dumps(obj, ensure_ascii=False, indent=1, sort_keys=True) + "\n").encode())

    def _rjson(self, path: Path, default=None):
        try:
            return json.loads(path.read_text("utf-8"))
        except (OSError, ValueError):
            return default

    # очередь
    def item(self, export_id: str) -> dict | None:
        return self._rjson(self.dir / "queue" / f"{export_id}.json")

    def save_item(self, it: dict) -> None:
        with self.lock:
            it["updated_at"] = now_iso()
            self._wjson(self.dir / "queue" / f"{it['export_id']}.json", it)

    def items(self) -> list[dict]:
        out = []
        if not (self.dir / "queue").is_dir():
            return out
        for p in sorted((self.dir / "queue").glob("X*.json")):
            it = self._rjson(p)
            if it:
                out.append(it)
        return sorted(out, key=lambda x: (x.get("received_at") or "", x["export_id"]))

    def archive_path(self, export_id: str) -> Path:
        return self.dir / "archives" / f"{export_id}.zip"

    # состояние и журнал запусков
    def state(self) -> dict:
        return self._rjson(self.dir / "state.json", {}) or {}

    def update_state(self, **kw) -> dict:
        with self.lock:
            st = self.state()
            st.update(kw)
            self._wjson(self.dir / "state.json", st)
            return st

    def registered(self) -> dict:
        out = {}
        try:
            for line in (self.dir / "runs.jsonl").read_text("utf-8").splitlines():
                with contextlib.suppress(ValueError):
                    r = json.loads(line)
                    out.setdefault(r["run_id"], r)
        except OSError:
            pass
        return out

    def register(self, rec: dict) -> bool:
        with self.lock:
            if rec["run_id"] in self.registered():
                return False
            self.dir.mkdir(parents=True, exist_ok=True)
            with open(self.dir / "runs.jsonl", "a", encoding="utf-8") as fh:
                fh.write(json.dumps(rec, ensure_ascii=False, sort_keys=True) + "\n")
            return True

    def records(self) -> dict:
        return self._rjson(self.dir / "records.json", {}) or {}

    def save_records(self, recs: dict) -> None:
        with self.lock:
            self._wjson(self.dir / "records.json", recs)

    def note_failure(self, what: str, reason: str) -> None:
        """Сбой, который не удалось опубликовать (хранилище недоступно): локальный журнал — для сверки."""
        self.dir.mkdir(parents=True, exist_ok=True)
        with self.lock, open(self.dir / "failures.jsonl", "a", encoding="utf-8") as fh:
            fh.write(json.dumps({"at": now_iso(), "what": what, "reason": reason}, ensure_ascii=False) + "\n")

    @contextlib.contextmanager
    def git_lock(self):
        """Один писатель в рабочую копию: фоновый обработчик службы и команда администратора не мешают друг другу."""
        import fcntl
        self.dir.mkdir(parents=True, exist_ok=True)
        with open(self.dir / ".git.lock", "w") as fh:
            fcntl.flock(fh, fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(fh, fcntl.LOCK_UN)


# ---------- git ----------
class Git:
    def __init__(self, cfg: Config, store: Store):
        self.cfg, self.store = cfg, store
        self.work = store.dir / "work" / "repo"
        self.verify = store.dir / "work" / "verify.git"

    def env(self) -> dict:
        env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "GIT_TERMINAL_PROMPT": "0", "LC_ALL": "C",
               "HOME": str(self.store.dir.resolve()), "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
               "GIT_AUTHOR_NAME": "TRTS audit delivery", "GIT_AUTHOR_EMAIL": "audit-delivery@trts.invalid",
               "GIT_COMMITTER_NAME": "TRTS audit delivery", "GIT_COMMITTER_EMAIL": "audit-delivery@trts.invalid"}
        ssh = self.cfg.ssh_command()
        if ssh:
            env["GIT_SSH_COMMAND"] = ssh
        return env

    def run(self, *args: str, cwd: Path | None = None, check: bool = True, timeout: int = 180, data: bytes | None = None):
        git = shutil.which("git")
        if not git:
            raise DeliveryError("на сервере не установлен git", "blocked")
        cmd = [git] + (["-c", f"safe.directory={cwd}", "-C", str(cwd)] if cwd else []) + list(args)
        try:
            r = subprocess.run(cmd, capture_output=True, timeout=timeout, env=self.env(), input=data, cwd=str(cwd) if cwd else None)
        except subprocess.TimeoutExpired:
            raise DeliveryError(f"git {args[0]}: нет ответа за {timeout} с") from None
        if check and r.returncode:
            err = (r.stderr or r.stdout).decode("utf-8", "replace")
            # сеть (таймаут, DNS, обрыв) — повторить позже; отказ в доступе, нет репозитория, чужой ключ хоста — ждать администратора
            net = re.search(r"(?i)timed out|could not resolve|connection (refused|reset|closed)|network is unreachable|no route to host|"
                            r"temporary failure|broken pipe|early eof", err)
            kind = "transient" if net else "blocked" if re.search(r"(?i)permission denied|access denied|denied to|could not read from remote|"
                                                                 r"repository not found|does not appear to be a git repository|"
                                                                 r"host key verification failed|publickey", err) else "transient"
            raise DeliveryError(f"git {args[0]}: {_scrub(err)}", kind)
        return r

    def out(self, *args, cwd=None, check=True) -> str:
        return self.run(*args, cwd=cwd, check=check).stdout.decode("utf-8", "replace").strip()

    def ls_remote(self) -> str | None:
        """Голова ветки назначения (None — ветки ещё нет). Ошибка доступа — DeliveryError(blocked)."""
        line = self.out("ls-remote", self.cfg.remote, f"refs/heads/{self.cfg.branch}")
        return line.split()[0] if line else None

    def ensure_work(self) -> str | None:
        """Рабочая копия совпадает с удалённой веткой (локальных незавершённых изменений нет)."""
        b = self.cfg.branch
        if not (self.work / ".git").exists():
            self.work.mkdir(parents=True, exist_ok=True)
            self.out("init", "-q", "-b", b, cwd=self.work)
            self.out("remote", "add", "origin", self.cfg.remote, cwd=self.work)
        else:
            self.out("remote", "set-url", "origin", self.cfg.remote, cwd=self.work)
        self.out("config", "core.quotepath", "off", cwd=self.work)
        head = self.ls_remote()
        if head:
            self.out("fetch", "-q", "origin", f"+refs/heads/{b}:refs/remotes/origin/{b}", cwd=self.work)
            self.out("checkout", "-q", "-B", b, f"origin/{b}", cwd=self.work)
            self.out("reset", "-q", "--hard", f"origin/{b}", cwd=self.work)
            self.out("clean", "-qfdx", cwd=self.work)
        return head

    def root_commit(self) -> str | None:
        r = self.run("rev-list", "--max-parents=0", "HEAD", cwd=self.work, check=False)
        roots = r.stdout.decode().split()
        return sorted(roots)[0] if r.returncode == 0 and roots else None

    def commit(self, message: str, paths: list[str]) -> str | None:
        """Закоммитить пути (None — изменений нет)."""
        self.out("add", "-A", "--", *paths, cwd=self.work)
        if self.run("diff", "--cached", "--quiet", cwd=self.work, check=False).returncode == 0:
            return None
        self.out("commit", "-q", "-m", message, cwd=self.work)
        return self.out("rev-parse", "HEAD", cwd=self.work)

    def push(self) -> None:
        self.out("push", "-q", "origin", f"HEAD:refs/heads/{self.cfg.branch}", cwd=self.work)

    def readback(self) -> str:
        """Отдельная копия (свой набор объектов): скачать ветку заново; вернуть её голову."""
        b = self.cfg.branch
        if not (self.verify / "HEAD").exists():
            self.verify.mkdir(parents=True, exist_ok=True)
            self.out("init", "-q", "--bare", cwd=self.verify)
        self.out("fetch", "-q", "--force", self.cfg.remote, f"+refs/heads/{b}:refs/heads/{b}", cwd=self.verify)
        return self.out("rev-parse", f"refs/heads/{b}", cwd=self.verify)

    def read_remote(self, path: str) -> bytes | None:
        r = self.run("cat-file", "blob", f"refs/heads/{self.cfg.branch}:{path}", cwd=self.verify, check=False)
        return r.stdout if r.returncode == 0 else None


# ---------- проверка назначения ----------
def check_destination(cfg: Config, git: Git, store: Store) -> dict:
    """Приватность (GitHub API без авторизации: закрытый репозиторий — 404), доступ ключом, идентичность (корневой коммит).
    ok=False — отправка закрытых данных запрещена до устранения причины."""
    res = {"checked_at": now_iso(), "repo": cfg.repo, "ok": False, "private": None, "key_access": None, "identity": None, "reason": None,
           "transient": False}            # transient — сеть или лимит API: повторить с паузой (retry_wait), а не ждать администратора
    req = urllib.request.Request(f"{cfg.api}/repos/{cfg.repo}", headers={"User-Agent": "trts-audit-delivery", "Accept": "application/vnd.github+json"})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            info = json.loads(r.read().decode("utf-8") or "{}")
        res["private"] = False
        res["reason"] = f"репозиторий {cfg.repo} виден без входа (публичный) — отправка остановлена"
        if info.get("private") is True:          # аноним не видит закрытые; на всякий случай
            res["private"], res["reason"] = True, None
        else:
            return res
    except urllib.error.HTTPError as e:
        if e.code == 404:
            res["private"] = True
        else:
            res["transient"] = e.code in (403, 429) or e.code >= 500        # лимит запросов или сбой GitHub
            res["reason"] = f"проверка приватности невозможна: GitHub API ответил {e.code} — отправка приостановлена"
            return res
    except (urllib.error.URLError, OSError, ValueError) as e:
        res["transient"] = True
        res["reason"] = f"проверка приватности невозможна: GitHub API недоступен ({e.__class__.__name__}) — отправка приостановлена"
        return res
    try:
        head = git.ls_remote()
        res["key_access"] = True
    except DeliveryError as e:
        if e.kind == "transient":                 # нет связи с GitHub — права не проверены, но и не отозваны
            res["transient"] = True
            res["reason"] = f"нет связи с хранилищем {cfg.repo}: {e}"
            return res
        res["key_access"] = False
        res["reason"] = f"ключ развёртывания не даёт доступа к {cfg.repo} (права отозваны, неверное имя или репозиторий удалён): {e}"
        return res
    pinned = store.state().get("root_commit")
    if head and pinned:
        try:
            git.ensure_work()
        except DeliveryError as e:
            res["reason"] = f"не удалось получить содержимое назначения: {e}"
            return res
        root = git.root_commit()
        if root != pinned:
            res["identity"] = False
            res["reason"] = (f"назначение подменено: корневой коммит {root and root[:12]} вместо закреплённого {pinned[:12]} "
                             "(репозиторий пересоздан или указан другой) — отправка остановлена")
            return res
    elif pinned and not head:
        res["identity"] = False
        res["reason"] = "в назначении нет ветки с прежними данными (репозиторий пересоздан?) — отправка остановлена"
        return res
    res["identity"] = True
    res["ok"] = True
    return res


# ---------- разбор пакета ----------
def _entries(data: bytes) -> dict[str, bytes]:
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        return {i.filename: zf.read(i) for i in zf.infolist() if not i.is_dir()}


def _csv_rows(raw: bytes) -> list[dict]:
    import csv
    text = raw.decode("utf-8-sig")
    return list(csv.DictReader(io.StringIO(text), delimiter=";"))


def _unformula(v):
    return v[1:] if isinstance(v, str) and v[:2] in ("'=", "'+", "'-", "'@") else v


def package_records(entries: dict[str, bytes], export_id: str, base: str, archive_in_git: bool, archive_sha: str, archive_bytes: int) -> list[dict]:
    """Записи индекса по пакету: одна на запуск (run_id + revision_id + export_id). Пустое значение — с причиной."""
    m = json.loads(entries["manifest.json"])
    rows = {r.get("run_id"): r for r in _csv_rows(entries.get("index.csv", b"")) if r.get("run_id")}
    scope = m.get("scope") or {}
    primary = set(scope.get("runs") or []) or set(m.get("runs") or [])
    out = []
    for rid in m.get("runs") or []:
        rj = json.loads(entries.get(f"runs/{rid}/run.json", b"{}") or b"{}")
        row = rows.get(rid, {})
        revs = rj.get("revisions") or []
        last = revs[-1] if revs else {}
        rev_doc = json.loads(entries.get(f"runs/{rid}/revisions/{last.get('revision_id')}.json", b"{}") or b"{}") if last else {}
        readiness = rev_doc.get("readiness") or {}
        reg = rev_doc.get("registry") or {}
        counts = rj.get("counts") or {}
        rec = {
            "run_id": rid, "revision_id": rj.get("revision_id"), "export_id": export_id,
            "batch_id": rj.get("batch_id"), "item_id": rj.get("item_id"), "parent_run_id": rj.get("parent_run_id"),
            "started_at": rj.get("created_at"), "finished_at": rj.get("ended_at"), "updated_at": m.get("snapshot_at"),
            "mode": rj.get("requested_mode"), "entry": rj.get("entry"), "source_kind": rj.get("source_kind"),
            "app_version": rj.get("app_version") or m.get("app_version"), "build": rj.get("build") or m.get("build"),
            "git_commit": m.get("git_commit"), "run_status": rj.get("run_status"),
            "assessment": _unformula(row.get("assessment")) or None, "verdict": _unformula(row.get("verdict")) or None,
            "print_status": readiness.get("status") or None, "print_note": _unformula(row.get("print_status")) or None,
            "registry_state": _unformula(row.get("registry")) or (f"{reg.get('network')}/{reg.get('search')}" if reg else None),
            "ai_call_count": int(row.get("ai_calls") or 0), "conflict_count": int(row.get("conflicts") or 0), "error_count": int(row.get("errors") or 0),
            "completeness": rj.get("archive_quality") or m.get("completeness"), "capture_profile": rj.get("capture_profile") or m.get("capture_profile"),
            "export_profile": m.get("export_profile"), "snapshot_mode": m.get("snapshot_mode"), "scope_kind": scope.get("kind"),
            "role": "primary" if rid in primary else "context",
            "delivery_status": "verified",
            "archive_path": f"{base}/archive.zip" if archive_in_git else None, "archive_sha256": archive_sha, "archive_bytes": archive_bytes,
            "manifest_path": f"{base}/manifest.json", "summary_path": f"{base}/01_SUMMARY_RU.md", "delivery_path": f"{base}/delivery.json",
            "run_path": f"{base}/runs/{rid}/run.json", "limitations": m.get("limitations") or [],
            "previous_export_id": m.get("previous_export_id"),
        }
        why = {"batch_id": "одиночная проверка", "item_id": "одиночная проверка", "parent_run_id": "первичная проверка",
               "finished_at": "запуск не завершён на момент снимка", "git_commit": m.get("git_commit_reason") or "ревизия кода не сообщена",
               "print_status": "в ревизии нет готовности к печати", "assessment": "нет строки индекса",
               "archive_path": "архив больше порога для Git — хранится на сервере программы (ручное скачивание по run_id)",
               "mode": "режим не записан", "registry_state": "реестр не запрашивался"}
        rec["null_reasons"] = {k: why.get(k, "нет значения") for k in INDEX_RECORD_FIELDS if rec.get(k) in (None, "")}
        out.append(rec)
    return out


# ---------- служба ----------
class Delivery:
    def __init__(self, cfg: Config | None = None):
        self.cfg = cfg or Config()
        self.store = Store(self.cfg)
        self.git = Git(self.cfg, self.store)
        self._access: dict | None = None
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self._finalizing: str | None = None           # выгрузка, чей индекс публикуется сейчас (в очереди — уже как проверенная)
        self._fresh = False                           # в этом проходе в хранилище записаны новые данные

    # ----- приём -----
    def submit(self, data: bytes, filename: str | None = None) -> tuple[int, dict]:
        """Принять архив от клиента. 202 — в очереди; 200 — уже есть (тот же export_id и хеш); 409 — тот же ID с другим
        содержимым (перезапись запрещена); 422 — архив непригоден (не ставится, причины — в ответе)."""
        if not self.cfg.repo or self.cfg.problem:
            return 503, {"error": self.cfg.problem or "автокопирование для аудита на сервере не настроено"}
        if not data:
            return 400, {"error": "пустой запрос"}
        if len(data) > self.cfg.max_zip:
            return 413, {"error": f"архив больше {self.cfg.max_zip // 1048576} МБ — скачайте его вручную"}
        rep = auditverify.verify(data)
        m = rep.manifest or {}
        export_id = m.get("export_id")
        if not export_id or not EXPORT_RE.match(str(export_id)):
            return 422, {"error": "в архиве нет корректного export_id", "problems": rep.problems[:20]}
        if rep.problems:
            self.store.note_failure(export_id, "архив не прошёл проверку: " + "; ".join(f"{p['path']}: {p['reason']}" for p in rep.problems[:5]))
            return 422, {"error": "архив не прошёл проверку — передача заблокирована", "problems": rep.problems[:20]}
        profile = m.get("export_profile")
        if profile not in self.cfg.profiles:
            return 422, {"error": f"профиль «{profile}» не разрешён для автокопирования (разрешены: {', '.join(self.cfg.profiles)})"}
        h = sha256(data)
        with self.store.lock:
            cur = self.store.item(export_id)
            if cur:
                if cur.get("sha256") != h:
                    return 409, {"error": "этот export_id уже принят с другим содержимым — перезапись запрещена", "export_id": export_id}
                return 200, {"export_id": export_id, "state": cur.get("state"), "duplicate": True}
            self.store._write(self.store.archive_path(export_id), data)
            runs = [r for r in m.get("runs") or [] if RUN_RE.match(str(r))]
            it = {"export_id": export_id, "sha256": h, "bytes": len(data), "received_at": now_iso(), "state": "queued", "attempts": 0,
                  "next_at": 0, "error": None, "run_ids": runs, "profile": profile, "scope_kind": (m.get("scope") or {}).get("kind"),
                  "snapshot_mode": m.get("snapshot_mode"), "snapshot_at": m.get("snapshot_at"), "previous_export_id": m.get("previous_export_id"),
                  "name": filename if filename and NAME_RE.match(filename) else f"TRTS_Audit_{export_id}.zip", "history": []}
            self.store.save_item(it)
            for rid in runs:              # пакет регистрирует свои запуски, даже если регистрация при старте не дошла
                rj = {}
                with contextlib.suppress(Exception):
                    rj = json.loads(_entries(data).get(f"runs/{rid}/run.json", b"{}"))
                self.store.register({"run_id": rid, "started_at": rj.get("created_at"), "entry": rj.get("entry"), "batch_id": rj.get("batch_id"),
                                     "item_id": rj.get("item_id"), "source_kind": rj.get("source_kind"), "registered_at": now_iso(), "via": "package"})
        self.store.wake.set()
        log.info("Аудит: принята выгрузка %s (%d КБ, запусков %d)", export_id, len(data) // 1024, len(runs))
        return 202, {"export_id": export_id, "state": "queued"}

    def register(self, payload: dict) -> tuple[int, dict]:
        rid = str(payload.get("run_id") or "")
        if not RUN_RE.match(rid):
            return 400, {"error": "run_id — R и 6–40 строчных латинских букв и цифр"}
        clean = lambda v, n=64: (str(v)[:n] if v is not None and re.match(r"^[\w.:+-]{0,64}$", str(v)) else None)
        rec = {"run_id": rid, "started_at": clean(payload.get("started_at")), "entry": clean(payload.get("entry")), "batch_id": clean(payload.get("batch_id")),
               "item_id": clean(payload.get("item_id")), "source_kind": clean(payload.get("source_kind")), "app_version": clean(payload.get("app_version")),
               "registered_at": now_iso(), "via": "start"}
        return 200, {"ok": True, "new": self.store.register(rec)}

    # ----- состояние -----
    def status(self) -> dict:
        items = self.store.items()
        st = self.store.state()
        by = {s: 0 for s in STATES}
        for it in items:
            by[it["state"]] = by.get(it["state"], 0) + 1
        pending = [it for it in items if it["state"] in ("queued", "uploading", "verifying", "retry_wait")]
        oldest = min((it["received_at"] for it in pending), default=None)
        problems = [{"export_id": it["export_id"], "state": it["state"], "error": it.get("error"), "attempts": it.get("attempts", 0),
                     "next_at": now_iso(it["next_at"]) if it.get("next_at") else None} for it in items if it["state"] in ("retry_wait", "blocked", "failed")][-20:]
        return {"enabled": self.cfg.enabled, "configured": bool(self.cfg.repo), "problem": self.cfg.problem, "repo": self.cfg.repo or None,
                "branch": self.cfg.branch, "profiles": list(self.cfg.profiles), "capture": self.cfg.capture, "counts": by, "pending": len(pending), "oldest_pending_at": oldest,
                "last_success_at": st.get("last_success_at"), "last_error": st.get("last_error"), "last_error_at": st.get("last_error_at"),
                "last_reconcile_at": st.get("last_reconcile_at"), "destination": st.get("destination"),
                "auditor_access": st.get("auditor_access") or {"status": "untested"}, "problems": problems,
                "worker": bool(self._thread and self._thread.is_alive())}

    def health(self) -> dict:
        s = self.status()
        return {"enabled": s["enabled"], "repo": s["repo"], "pending": s["pending"], "blocked": s["counts"]["blocked"],
                "failed": s["counts"]["failed"], "last_success_at": s["last_success_at"], "problem": s["problem"],
                "capture": self.cfg.capture, "profiles": list(self.cfg.profiles), "max_zip": self.cfg.max_zip}

    def retry(self) -> dict:
        n = 0
        with self.store.lock:
            for it in self.store.items():
                if it["state"] in ("retry_wait", "blocked", "failed", "uploading", "verifying"):
                    it.update(state="queued", next_at=0, error=None)
                    it["history"] = (it.get("history") or [])[-20:] + [{"at": now_iso(), "state": "queued", "note": "повтор по запросу"}]
                    self.store.save_item(it)
                    n += 1
        self._access = None
        self.store.wake.set()
        return {"requeued": n}

    def export_for_run(self, run_id: str) -> tuple[bytes, str] | None:
        """Тот же архив (те же байты), что ушёл в хранилище: последняя окончательная выгрузка с этим запуском как основным."""
        if not RUN_RE.match(run_id or ""):
            return None
        cands = [it for it in self.store.items() if run_id in (it.get("run_ids") or []) and self.store.archive_path(it["export_id"]).exists()]
        if not cands:
            return None
        rank = lambda it: (it.get("snapshot_mode") == "final", it.get("state") == "verified", it.get("snapshot_at") or "", it.get("received_at") or "")
        it = max(cands, key=rank)
        return self.store.archive_path(it["export_id"]).read_bytes(), it.get("name") or f"TRTS_Audit_{it['export_id']}.zip"

    # ----- обработка очереди -----
    def _set(self, it: dict, state: str, error: str | None = None, **kw) -> None:
        it.update(state=state, error=error, **kw)
        it["history"] = (it.get("history") or [])[-30:] + [{"at": now_iso(), "state": state, **({"error": error} if error else {})}]
        self.store.save_item(it)

    def access(self, force: bool = False) -> dict:
        if force or not self._access or time.time() - self._access["_t"] > ACCESS_TTL or not self._access["ok"]:
            res = check_destination(self.cfg, self.git, self.store)
            self._access = {**res, "_t": time.time()}
            st = self.store.state()
            upd = {"destination": res}
            if res["ok"] and st.get("last_error") and st.get("last_error") == (st.get("destination") or {}).get("reason"):
                upd.update(last_error=None, last_error_at=None)     # причина устранена — прежняя ошибка назначения больше не актуальна
            self.store.update_state(**upd)
            if not res["ok"]:
                log.warning("Аудит: назначение не прошло проверку — %s", res["reason"])
        return self._access

    def due(self, t: float | None = None) -> list[dict]:
        t = time.time() if t is None else t
        out = []
        for it in self.store.items():
            if it["state"] in ("queued", "uploading", "verifying") or (it["state"] == "retry_wait" and it.get("next_at", 0) <= t):
                out.append(it)
            elif it["state"] == "blocked" and it.get("next_at", 0) <= t:
                out.append(it)                  # причина могла быть устранена — проверить снова
        return out

    def process_once(self) -> list[dict]:
        """Один проход обработчика: всё, что пора отправить. Возвращает [{export_id, state, error}]."""
        if not self.cfg.enabled:
            return []
        done = []
        with self.store.git_lock():
            items = self.due()
            if not items and not self._reconcile_due():
                return []
            if (not items and self._access and not self._access["ok"]
                    and time.time() - self._access["_t"] < BLOCKED_RECHECK):
                return []          # ждёт только сверка, а назначение недавно не прошло проверку: не опрашивать GitHub каждую минуту
            acc = self.access(force=any(it["state"] == "blocked" for it in items))
            if not acc["ok"]:          # закрытые данные не уходят, пока назначение не подтверждено
                for it in items:
                    if acc.get("transient"):
                        n = it.get("attempts", 0) + 1
                        self._set(it, "retry_wait", acc["reason"], attempts=n, next_at=time.time() + min(30 * 2 ** (n - 1), 3600))
                    else:
                        self._set(it, "blocked", acc["reason"], next_at=time.time() + BLOCKED_RECHECK)
                    done.append({"export_id": it["export_id"], "state": it["state"], "error": acc["reason"]})
                self.store.update_state(last_error=acc["reason"], last_error_at=now_iso())
                return done
            self._fresh = False
            for it in items:
                done.append(self._deliver(it))
            if self._reconcile_due():
                with contextlib.suppress(DeliveryError):
                    self._reconcile(datetime.now(timezone.utc).date() - timedelta(days=1), closed=True)
            if self._fresh:
                # сверка журнала запусков за сегодня — после новой доставки; сверка и индекс одним коммитом:
                # время сверки в индексе не раньше последней доставки
                with contextlib.suppress(DeliveryError):
                    self._reconcile(datetime.now(timezone.utc).date(), publish=False)
                    self._write_index(self.store.records(), extra=("reconciliation",))
        return done

    def _deliver(self, it: dict) -> dict:
        eid = it["export_id"]
        try:
            data = self.store.archive_path(eid).read_bytes()
            if sha256(data) != it["sha256"]:
                raise DeliveryError("локальная копия архива повреждена (SHA-256 не совпадает)", "failed")
            rep = auditverify.verify(data)
            if rep.problems:
                raise DeliveryError("архив не прошёл проверку: " + "; ".join(f"{p['path']}: {p['reason']}" for p in rep.problems[:3]), "failed")
            self._set(it, "uploading", attempts=it.get("attempts", 0) + 1)
            entries = _entries(data)
            files, base, in_git = self._write_export(it, data, entries)
            data_commit = self._publish(f"Аудит: выгрузка {eid} (запусков: {len(it.get('run_ids') or [])})", [base], init=True)
            new_data = data_commit is not None          # новые данные в хранилище (не повторное подтверждение уже записанного)
            self._set(it, "verifying")
            head = self.git.readback()
            bad = []
            for p, h, n in files:
                got = self.git.read_remote(p)
                if got is None:
                    bad.append(f"{p}: нет в хранилище")
                elif sha256(got) != h or len(got) != n:
                    bad.append(f"{p}: SHA-256 или размер не совпадают")
            if in_git:
                back = self.git.read_remote(f"{base}/archive.zip")
                if back is not None and auditverify.verify(back).problems:
                    bad.append(f"{base}/archive.zip: прочитанный архив не проходит проверку")
            if bad:
                raise DeliveryError("контрольное чтение: " + "; ".join(bad[:5]))
            data_commit = data_commit or self.git.out("log", "-1", "--format=%H", "--", base, cwd=self.git.work) or head
            recs = package_records(entries, eid, base, in_git, it["sha256"], it["bytes"])
            for r in recs:
                r.update(delivered_at=now_iso(), data_commit=data_commit, access="readable_by_server" if in_git else "partial_access")
                if not in_git:
                    r["unavailable"] = ["archive.zip (больше порога для Git)"]
            self._finalizing = eid
            try:
                self._index(recs)
            finally:
                self._finalizing = None
            self._set(it, "verified", data_commit=data_commit, delivered_at=now_iso(), base=base, archive_in_git=in_git)
            upd = {"last_success_at": now_iso()}
            if not any(x["state"] in ("blocked", "retry_wait", "failed") for x in self.store.items()):
                upd.update(last_error=None, last_error_at=None)      # нерешённых проблем нет — прежняя ошибка не актуальна
            self.store.update_state(**upd)
            log.info("Аудит: выгрузка %s доставлена и проверена (%s)", eid, base)
            self._fresh = self._fresh or bool(new_data)
            return {"export_id": eid, "state": "verified", "error": None}
        except DeliveryError as e:
            msg = str(e)
            if e.kind == "failed":
                self._set(it, "failed", msg)
                with contextlib.suppress(DeliveryError):
                    self._gap(it, "failed", msg)
            elif e.kind == "blocked":
                self._access = None
                self._set(it, "blocked", msg, next_at=time.time() + BLOCKED_RECHECK)
            else:
                n = it.get("attempts", 1)
                self._set(it, "retry_wait", msg, next_at=time.time() + min(30 * 2 ** max(0, n - 1), 3600))
            self.store.update_state(last_error=msg, last_error_at=now_iso())
            self.store.note_failure(eid, msg)
            log.warning("Аудит: выгрузка %s — %s: %s", eid, it["state"], msg)
            return {"export_id": eid, "state": it["state"], "error": msg}
        except Exception as e:                                   # noqa: BLE001 — обработчик не должен падать
            log.exception("Аудит: сбой доставки %s", eid)
            self._set(it, "retry_wait", f"внутренняя ошибка: {e.__class__.__name__}", next_at=time.time() + 600)
            return {"export_id": eid, "state": "retry_wait", "error": str(e)}

    def _prepare(self) -> None:
        """Рабочая копия = удалённая ветка; пустой репозиторий — первый коммит (README) и закрепление корня."""
        head = self.git.ensure_work()
        st = self.store.state()
        if not head and st.get("root_commit"):
            raise DeliveryError("в назначении нет ветки с прежними данными (репозиторий пересоздан?) — отправка остановлена", "blocked")
        root = self.git.root_commit()
        if root is None:
            (self.git.work / "README.md").write_text(readme(self.cfg), "utf-8")
            self.git.commit("Аудит: хранилище выгрузок TRTS", ["README.md"])
            self.git.push()
            root = self.git.root_commit()
        if not st.get("root_commit"):
            self.store.update_state(root_commit=root, root_pinned_at=now_iso())
        elif st["root_commit"] != root:          # проверяется перед каждой записью, даже если проверка назначения ещё свежая
            raise DeliveryError(f"назначение подменено: корневой коммит {root and root[:12]} вместо закреплённого {st['root_commit'][:12]} "
                                "(репозиторий пересоздан или указан другой) — отправка остановлена", "blocked")

    def _write_export(self, it: dict, data: bytes, entries: dict[str, bytes]) -> tuple[list, str, bool]:
        self._prepare()
        day = (it.get("snapshot_at") or it["received_at"])[:10]
        if not DATE_RE.match(day):
            day = it["received_at"][:10]
        y, m, d = day[:4], day[5:7], day[8:10]
        base = f"exports/{y}/{m}/{d}/{it['export_id']}"
        root = self.git.work / base
        in_git = len(data) <= self.cfg.git_max
        files: list[tuple[str, str, int]] = []

        def put(rel: str, b: bytes) -> None:
            if not auditverify.SAFE_NAME.match(rel) or ".." in rel.split("/"):
                raise DeliveryError(f"недопустимое имя файла в пакете: {rel}", "failed")
            p = root / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            if not p.exists() or p.read_bytes() != b:      # повтор восстанавливает повреждённую копию
                p.write_bytes(b)
            files.append((f"{base}/{rel}", sha256(b), len(b)))

        if in_git:
            put("archive.zip", data)
        for name in TOP_COPY:
            if name in entries:
                put(name, entries[name])
        full = it.get("profile") == "internal"
        if full:                                            # оригиналы фото и файлов, изображения для модели — открываются по отдельности
            for name, b in sorted(entries.items()):
                if name.startswith("blobs/"):
                    put(name, b)
        parts_map = {}
        for name, b in sorted(entries.items()):
            if not name.startswith("runs/") or not name.endswith(TEXT_EXT):
                continue
            if name.endswith(".jsonl") and len(b) > PART_BYTES:
                parts_map[name] = self._split(name, b, put)
            else:
                put(name, b)
        delivery = {"format": "trts-audit-delivery", "version": 1, "export_id": it["export_id"], "previous_export_id": it.get("previous_export_id"),
                    "received_at": it["received_at"], "profile": it.get("profile"), "snapshot_mode": it.get("snapshot_mode"), "snapshot_at": it.get("snapshot_at"),
                    "archive": {"sha256": it["sha256"], "bytes": it["bytes"], "name": it.get("name"), "in_git": in_git,
                                "path": f"{base}/archive.zip" if in_git else None,
                                "note": None if in_git else "архив больше порога для Git: хранится на сервере программы, скачивание по run_id (GET /api/audit/export)"},
                    "run_ids": it.get("run_ids") or [], "files": [{"path": p, "sha256": h, "bytes": n} for p, h, n in files],
                    "parts": parts_map,
                    "excluded": None if full else "оригиналы (blobs/) в профиле «Для внешнего аудита» не выгружаются — см. redactions.json",
                    "code_repository": self.cfg.code_repo}
        put("delivery.json", (json.dumps(delivery, ensure_ascii=False, indent=1, sort_keys=True) + "\n").encode())
        return files, base, in_git

    def _split(self, name: str, b: bytes, put) -> dict:
        """Длинный JSONL — частями по записям: name.partNNN.jsonl + карта (диапазоны seq, хеши) в delivery.json."""
        lines = b.decode("utf-8").splitlines(keepends=True)
        parts, cur, size = [], [], 0
        for ln in lines:
            if cur and size + len(ln.encode()) > PART_BYTES:
                parts.append(cur)
                cur, size = [], 0
            cur.append(ln)
            size += len(ln.encode())
        if cur:
            parts.append(cur)
        out = []
        stem = name[: -len(".jsonl")]
        for i, chunk in enumerate(parts, 1):
            body = "".join(chunk).encode()
            seqs = []
            for ln in chunk:
                with contextlib.suppress(ValueError):
                    s = json.loads(ln).get("seq")
                    if isinstance(s, int):
                        seqs.append(s)
            rel = f"{stem}.part{i:03d}.jsonl"
            put(rel, body)
            out.append({"path": rel, "records": len(chunk), "seq_from": min(seqs) if seqs else None, "seq_to": max(seqs) if seqs else None,
                        "sha256": sha256(body), "bytes": len(body)})
        return {"whole_sha256": sha256(b), "whole_bytes": len(b), "assemble": "склеить части по порядку номеров", "parts": out}

    def _publish(self, message: str, paths: list[str], init: bool = False) -> str | None:
        """Коммит и отправка; при конкурирующей записи — перечитать ветку и повторить (без потерь)."""
        sha = self.git.commit(message, paths)
        if not sha:
            return None
        for attempt in range(3):
            try:
                self.git.push()
                return sha
            except DeliveryError as e:
                if e.kind != "transient" or attempt == 2:
                    raise
                self.git.out("fetch", "-q", "origin", f"+refs/heads/{self.cfg.branch}:refs/remotes/origin/{self.cfg.branch}", cwd=self.git.work)
                self.git.out("rebase", "-q", f"origin/{self.cfg.branch}", cwd=self.git.work)
                sha = self.git.out("rev-parse", "HEAD", cwd=self.git.work)
        return sha

    # ----- индекс -----
    def _index(self, new: list[dict]) -> None:
        recs = self.store.records()
        for r in new:
            recs[f"{r['run_id']}|{r['revision_id']}|{r['export_id']}"] = r
        self._flags(recs)
        self.store.save_records(recs)
        self._write_index(recs)

    def _gap(self, it: dict, status: str, reason: str) -> None:
        """Запись о пробеле: пакет не доставлен — в индексе видны ID и причина (без содержимого)."""
        if not (self._access and self._access.get("ok")):
            return
        recs = self.store.records()
        for rid in it.get("run_ids") or [None]:
            reg = self.store.registered().get(rid, {}) if rid else {}
            key = f"{rid}|-|{it['export_id']}"
            recs[key] = {**{k: None for k in INDEX_RECORD_FIELDS}, "run_id": rid, "export_id": it["export_id"], "started_at": reg.get("started_at") or it["received_at"],
                         "updated_at": now_iso(), "delivery_status": status, "delivery_error": reason, "archive_sha256": it["sha256"], "archive_bytes": it["bytes"],
                         "limitations": ["пакет не доставлен — содержимое недоступно аудитору"], "null_reasons": {"*": f"пакет не доставлен: {reason}"}}
        self.store.save_records(recs)
        self._prepare()
        self._write_index(recs)

    @staticmethod
    def _flags(recs: dict) -> None:
        """Признаки записи (по доставленным записям) — раздельно, чтобы повторы одной ревизии в нескольких выгрузках
        не считались несколько раз:
        • is_latest_revision — старшая ревизия запуска (у всех её копий);
        • process_state — terminal (запуск завершён: succeeded/partial/failed/cancelled/interrupted) или in_progress;
        • is_final_revision — старшая ревизия завершённого запуска, не снимок пакета (у всех её копий);
        • has_conclusion — в ревизии есть итог программы, и запуск не отменён и не сорван;
        • is_canonical — одна копия на запуск: старшая ревизия, основная роль, затем последняя доставка;
        • is_final — окончательная ревизия в канонической копии: ровно одна запись на завершённый запуск."""
        rn = lambda r: int(str(r.get("revision_id") or "V0")[1:].split(".")[0] or 0)
        by: dict[str, list] = {}
        for r in recs.values():
            if r.get("delivery_status") == "verified" and r.get("run_id"):
                by.setdefault(r["run_id"], []).append(r)
        for lst in by.values():
            top = max(rn(r) for r in lst)
            canon = max((r for r in lst if rn(r) == top),
                        key=lambda r: (r.get("snapshot_mode") != "snapshot", r.get("role") == "primary", r.get("delivered_at") or "", r.get("export_id") or ""))
            for r in lst:
                st = r.get("run_status")
                r["is_latest_revision"] = rn(r) == top
                r["process_state"] = "in_progress" if st in ("running", "queued") else "terminal"
                r["is_final_revision"] = r["is_latest_revision"] and r["process_state"] == "terminal" and r.get("snapshot_mode") != "snapshot"
                r["has_conclusion"] = bool(r.get("verdict")) and st not in ("cancelled", "failed", "interrupted")
                r["is_canonical"] = r is canon
                r["is_final"] = r["is_final_revision"] and r["is_canonical"]

    def _write_index(self, recs: dict, extra: tuple = ()) -> None:
        w = self.git.work
        live = [r for r in recs.values() if r.get("started_at")]
        days: dict[str, list] = {}
        for r in live:
            days.setdefault(str(r["started_at"])[:10], []).append(r)
        months: dict[str, dict] = {}
        written = []
        for day, lst in sorted(days.items()):
            if not DATE_RE.match(day):
                continue
            y, m, d = day[:4], day[5:7], day[8:10]
            lst.sort(key=lambda r: (r.get("started_at") or "", r.get("run_id") or "", r.get("revision_id") or "", r.get("export_id") or ""))
            mo = months.setdefault(f"{y}-{m}", {"days": {}, "runs": set(), "revisions": set(), "no_revision": set(), "updates": []})
            pages = []
            for i in range(0, len(lst), PAGE_RECORDS):
                chunk = lst[i:i + PAGE_RECORDS]
                rel = f"index/{y}/{m}/{d}/{i // PAGE_RECORDS + 1:04d}.jsonl"
                body = "".join(json.dumps(r, ensure_ascii=False, sort_keys=True) + "\n" for r in chunk).encode()
                (w / rel).parent.mkdir(parents=True, exist_ok=True)
                (w / rel).write_bytes(body)
                written.append(rel)
                pages.append({"path": rel, "records": len(chunk), "sha256": sha256(body)})
            for r in lst:
                if r.get("delivery_status") == "verified":
                    mo["runs"].add(r["run_id"])
                    # D18: ревизия — только непустой revision_id; запуск без ревизии (без заключения) считается отдельно
                    if r.get("revision_id"):
                        mo["revisions"].add((r["run_id"], r["revision_id"]))
                    else:
                        mo["no_revision"].add(r["run_id"])
                mo["updates"].append({"updated_at": r.get("delivered_at") or r.get("updated_at"), "run_id": r.get("run_id"), "revision_id": r.get("revision_id"),
                                      "export_id": r.get("export_id"), "delivery_status": r.get("delivery_status"), "page": pages[-1]["path"] if pages else None})
            mo["days"][day] = {"pages": pages, "records": len(lst), "runs": len({r.get("run_id") for r in lst})}
        for mo in months.values():                # запуск, у которого есть хотя бы одна ревизия, — не «без ревизии»
            mo["no_revision"] -= {rid for rid, _ in mo["revisions"]}
        for key, mo in sorted(months.items()):
            y, m = key.split("-")
            upd = sorted(mo["updates"], key=lambda u: (u["updated_at"] or "", u["run_id"] or ""))
            ub = "".join(json.dumps(u, ensure_ascii=False, sort_keys=True) + "\n" for u in upd).encode()
            (w / f"index/{y}/{m}").mkdir(parents=True, exist_ok=True)
            (w / f"index/{y}/{m}/updates.jsonl").write_bytes(ub)
            idx = {"month": key, "generated_at": now_iso(), "unique_runs": len(mo["runs"]), "unique_revisions": len(mo["revisions"]),
                   "runs_without_revision": len(mo["no_revision"]),
                   "days": mo["days"], "updates": {"path": f"index/{y}/{m}/updates.jsonl", "records": len(upd), "sha256": sha256(ub)},
                   "note": "уникальные запуски и ревизии — по доставленным записям (повтор одной ревизии в нескольких пакетах считается один раз); "
                           "ревизии — пары run_id + непустой revision_id; запуски без ревизии (без заключения) — runs_without_revision"}
            (w / f"index/{y}/{m}/index.json").write_text(json.dumps(idx, ensure_ascii=False, indent=1, sort_keys=True) + "\n", "utf-8")
            written += [f"index/{y}/{m}/index.json", f"index/{y}/{m}/updates.jsonl"]
        st = self.store.state()
        items = [({**it, "state": "verified"} if it["export_id"] == self._finalizing else it) for it in self.store.items()]
        verified = [r for r in live if r.get("delivery_status") == "verified"]
        latest = {
            "format": "trts-audit-index", "version": 1, "generated_at": now_iso(), "code_repository": self.cfg.code_repo,
            "how_to_read": "README.md: месяц → index/YYYY/MM/index.json → страницы дней (JSONL) → delivery_path/manifest_path/run_path в записи",
            "range": {"from": min((r["started_at"] for r in verified), default=None), "to": max((r["started_at"] for r in verified), default=None)},
            "months": [{"month": k, "path": f"index/{k[:4]}/{k[5:]}/index.json", "unique_runs": len(v["runs"]), "unique_revisions": len(v["revisions"]),
                        "runs_without_revision": len(v["no_revision"])}
                       for k, v in sorted(months.items())],
            "recent": [{k: r.get(k) for k in ("run_id", "revision_id", "export_id", "started_at", "run_status", "verdict", "delivery_status", "delivery_path",
                                               "is_final", "is_final_revision", "is_canonical", "has_conclusion", "process_state")}
                       for r in sorted(live, key=lambda r: r.get("delivered_at") or r.get("updated_at") or "")[-50:]],
            "runs_summary": {
                "unique_runs": len({r["run_id"] for r in verified if r.get("run_id")}),
                "final": sum(1 for r in verified if r.get("is_final")),
                "with_conclusion": sum(1 for r in verified if r.get("is_final") and r.get("has_conclusion")),
                "in_progress": len({r["run_id"] for r in verified if r.get("is_canonical") and r.get("process_state") == "in_progress"}),
                "note": "по одной канонической записи на запуск (is_canonical); повторы ревизии в нескольких выгрузках не считаются",
            },
            "gaps": [{"run_id": r.get("run_id"), "export_id": r.get("export_id"), "delivery_status": r.get("delivery_status"), "reason": r.get("delivery_error")}
                     for r in live if r.get("delivery_status") != "verified"],
            "queue": {s: sum(1 for it in items if it["state"] == s) for s in STATES},
            "oldest_pending_at": min((it["received_at"] for it in items if it["state"] in ("queued", "retry_wait", "uploading", "verifying")), default=None),
            "last_success_at": max([st.get("last_success_at") or ""] + [r.get("delivered_at") or "" for r in verified]) or None,
            "last_reconcile_at": st.get("last_reconcile_at"),
            "last_reconcile_day": st.get("last_reconcile_day"),
            "capture_policy": self.cfg.capture, "export_profiles": list(self.cfg.profiles),
            "auditor_access": st.get("auditor_access") or {"status": "untested", "note": "доступ подключения ChatGPT проверяет владелец (A38)"},
            "freshness_note": "индекс обновляется после каждой проверенной доставки; устаревший индекс не означает отсутствия запусков — см. last_success_at и queue",
        }
        (w / "index").mkdir(parents=True, exist_ok=True)
        (w / "index/latest.json").write_text(json.dumps(latest, ensure_ascii=False, indent=1, sort_keys=True) + "\n", "utf-8")
        if not (w / "README.md").exists() or (w / "README.md").read_text("utf-8") != readme(self.cfg):
            (w / "README.md").write_text(readme(self.cfg), "utf-8")
        written += ["index/latest.json", "README.md"]
        self._publish("Аудит: индекс", ["index", "README.md", *extra])
        self.git.readback()
        for rel in ("index/latest.json",):
            if self.git.read_remote(rel) != (w / rel).read_bytes():
                raise DeliveryError("контрольное чтение индекса: index/latest.json не совпадает")

    # ----- сверка -----
    def _reconcile_due(self) -> bool:
        """Пора окончательно сверить вчерашний день (закрытый день сверяется один раз, после его окончания; сверки за
        сегодня после доставок его не заменяют)."""
        st = self.store.state()
        closed = st.get("last_closed_day")
        if not closed and st.get("last_reconcile_at"):     # прежнее состояние: сверка в день T закрывала день T−1
            closed = (datetime.strptime(st["last_reconcile_at"][:10], "%Y-%m-%d").date() - timedelta(days=1)).isoformat()
        yesterday = (datetime.now(timezone.utc).date() - timedelta(days=1)).isoformat()
        return not closed or closed < yesterday

    def reconcile(self, day=None) -> dict:
        with self.store.git_lock():
            acc = self.access(force=True)
            if not acc["ok"]:
                raise DeliveryError(acc["reason"], "blocked")
            self._prepare()
            today = datetime.now(timezone.utc).date()
            return self._reconcile(day or today, closed=bool(day) and day < today)

    def _reconcile(self, day, closed: bool = False, publish: bool = True) -> dict:
        """Журнал запусков ↔ доставленные копии (прочитанные из хранилища заново). Повреждённая копия — в очередь на восстановление."""
        dstr = day.isoformat() if hasattr(day, "isoformat") else str(day)
        self._prepare()
        self.git.readback()
        reg = {k: v for k, v in self.store.registered().items() if str(v.get("started_at") or v.get("registered_at") or "")[:10] == dstr}
        recs = self.store.records()
        items = {it["export_id"]: it for it in self.store.items()}
        delivered, damaged = {}, []
        for r in recs.values():
            if r.get("delivery_status") != "verified" or str(r.get("started_at") or "")[:10] != dstr:
                continue
            dj = self.git.read_remote(r["delivery_path"])
            ok = dj is not None
            if ok:
                d = json.loads(dj)
                for f in d.get("files", []):
                    got = self.git.read_remote(f["path"])
                    if got is None or sha256(got) != f["sha256"]:
                        ok = False
                        damaged.append({"export_id": r["export_id"], "path": f["path"], "reason": "нет файла" if got is None else "SHA-256 не совпадает"})
                        break
            if ok:
                delivered.setdefault(r["run_id"], set()).add(r.get("revision_id"))
            elif r["export_id"] in items and items[r["export_id"]]["state"] == "verified":
                it = items[r["export_id"]]
                self._set(it, "queued", "сверка: копия в хранилище повреждена — повторная отправка")
        now = time.time()
        rows = []
        for rid in sorted(set(reg) | set(delivered)):
            info = reg.get(rid, {})
            pend = [it for it in items.values() if rid in (it.get("run_ids") or []) and it["state"] not in ("verified",)]
            if rid in delivered:
                cls, why = "delivered", None
            elif info.get("source_kind") in ("synthetic", "fixture"):
                cls, why = "excluded", "синтетический или тестовый запуск — учитывается отдельно"
            elif pend:
                cls, why = ("overdue" if any(p["state"] in ("blocked", "failed", "retry_wait") for p in pend) else "expected"), "; ".join(
                    f"{p['export_id']}: {p['state']}{' — ' + p['error'] if p.get('error') else ''}" for p in pend)[:400]
            else:
                started = info.get("started_at") or info.get("registered_at")
                age = now - datetime.strptime(started[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc).timestamp() if started else 0
                cls, why = ("missing" if age > OVERDUE_AFTER else "expected"), ("пакет не поступал от клиента (страница закрыта до завершения или нет связи с сервером)"
                                                                                  if age > OVERDUE_AFTER else "запуск недавно начат — пакет ожидается")
            rows.append({"run_id": rid, "class": cls, "revisions": sorted(r for r in delivered.get(rid, set()) if r), "reason": why,
                         "impact": None if cls == "delivered" else "аудитор не видит этот запуск в хранилище" if cls in ("missing", "overdue") else None})
        summary = {c: sum(1 for r in rows if r["class"] == c) for c in ("expected", "delivered", "overdue", "excluded", "missing")}
        doc = {"format": "trts-audit-reconciliation", "version": 1, "day": dstr, "generated_at": now_iso(), "summary": summary, "runs": rows,
               "damaged_copies": damaged, "registered": len(reg),
               "note": "сравниваются журнал запусков сервера (регистрация при старте и пакеты) и копии, заново прочитанные из хранилища"}
        rel = f"reconciliation/{dstr[:4]}/{dstr[5:7]}/{dstr[8:10]}.json"
        p = self.git.work / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(doc, ensure_ascii=False, indent=1, sort_keys=True) + "\n", "utf-8")
        if publish:
            self._publish(f"Аудит: сверка за {dstr}", ["reconciliation"])
        self.store.update_state(last_reconcile_at=now_iso(), last_reconcile_day=dstr, **({"last_closed_day": dstr} if closed else {}))
        if damaged:
            self.store.wake.set()
        return doc

    # ----- фон -----
    def start(self) -> bool:
        if not self.cfg.enabled or (self._thread and self._thread.is_alive()):
            return False
        self._thread = threading.Thread(target=self._loop, name="audit-delivery", daemon=True)
        self._thread.start()
        log.info("Аудит: автокопирование в %s включено", self.cfg.repo)
        return True

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                self.process_once()
            except Exception:                                      # noqa: BLE001
                log.exception("Аудит: сбой обработчика очереди")
            self.store.wake.wait(60)
            self.store.wake.clear()

    def reindex(self) -> dict:
        """Пересчитать признаки записей и переписать индекс (после смены правил индекса), без новых доставок."""
        with self.store.git_lock():
            acc = self.access(force=True)
            if not acc["ok"]:
                raise DeliveryError(acc["reason"], "blocked")
            self._prepare()
            recs = self.store.records()
            self._flags(recs)
            self.store.save_records(recs)
            self._write_index(recs)
            return {"records": len(recs), "final": sum(1 for r in recs.values() if r.get("is_final"))}

    def set_auditor_access(self, status: str, note: str | None = None) -> dict:
        if status not in AUDITOR_ACCESS:
            raise ValueError(f"состояние доступа аудитора: {', '.join(AUDITOR_ACCESS)}")
        val = {"status": status, "checked_at": now_iso(), "profile": ",".join(self.cfg.profiles), "note": note}
        self.store.update_state(auditor_access=val)
        return val

    def prune(self) -> int:
        """Локальные копии архивов старше срока хранения (доставленные) — удалить; очередь не трогается."""
        cut = time.time() - self.cfg.retention_days * 86400
        n = 0
        for it in self.store.items():
            p = self.store.archive_path(it["export_id"])
            if it["state"] == "verified" and p.exists() and p.stat().st_mtime < cut:
                p.unlink()
                n += 1
        return n


def readme(cfg: Config) -> str:
    full = cfg.profiles[:1] == ("internal",)
    kind = "полных выгрузок" if full else "обезличенных выгрузок"
    profile_text = ("Профиль данных: «Полный» — максимально полная копия по решению владельца. Каждая новая проверка записывается\n"
                    "полностью: оригиналы фото и файлов и изображения, отправленные модели (`blobs/`, отдельными файлами и в `archive.zip`),\n"
                    "необработанные ответы ИИ, тексты без обезличивания. Ключи, пароли, токены и cookies удаляются всегда.\n"
                    "Пакет больше лимита приёма уходит запасным профилем «Для внешнего аудита» — профиль каждой выгрузки указан\n"
                    "в `delivery.json` (`profile`) и в `manifest.json` (`export_profile`); что исключено и почему — `redactions.json`.\n"
                    "Проверки, сделанные до включения полного журнала, полными быть не могут (`completeness`: `legacy_partial` или `partial`)."
                    if full else
                    "Профиль данных: «Для внешнего аудита» — секреты удалены, телефоны, e-mail, ИНН/ОГРН, ФИО ИП, IP и имена файлов\n"
                    "заменены псевдонимами, оригиналы и необработанные ответы моделей не включаются (`redactions.json` в каждом пакете).")
    return f"""# Материалы проверок TRTS для независимого аудита

Закрытое хранилище {kind} программы проверки БАД (TRTS). Код программы — `{cfg.code_repo}`
(версия каждой проверки — поля `app_version`, `build`, `git_commit` в записи индекса).

## Как читать (без поиска по репозиторию)

1. `index/latest.json` — время последней проверенной доставки (UTC), доступный диапазон дат, ссылки на месяцы,
   последние записи, пробелы (`gaps`) и очередь (`queue`). Устаревший индекс не означает, что проверок не было.
2. `index/YYYY/MM/index.json` — дни месяца, страницы и их SHA-256, число уникальных запусков и ревизий.
3. `index/YYYY/MM/DD/NNNN.jsonl` — записи по дате начала проверки (UTC): одна строка — один запуск в одной ревизии одной выгрузки.
   Поля: run_id, revision_id, export_id, статусы (run_status, assessment, print_status, registry_state), счётчики,
   полнота, `delivery_path`, `manifest_path`, `summary_path`, `run_path`, `archive_path`, `archive_sha256`;
   пустые значения объяснены в `null_reasons`. Признаки раздельно: `is_latest_revision` — старшая ревизия запуска
   (у всех её копий); `process_state` — terminal / in_progress; `is_final_revision` — старшая ревизия завершённого запуска;
   `has_conclusion` — есть итог программы (не отмена и не сбой); `is_canonical` — одна копия на запуск;
   `is_final` — окончательная ревизия в канонической копии (одна запись на запуск). Для подсчётов — `is_canonical`.
4. `index/YYYY/MM/updates.jsonl` — те же записи по дате доставки (поздние ответы реестра, правки).
5. `exports/YYYY/MM/DD/{{export_id}}/` — `delivery.json` (хеш архива, перечень файлов с SHA-256), `archive.zip`
   (тот же архив, что скачивается в программе), `manifest.json`, `01_SUMMARY_RU.md`, `coverage.json`, `conflicts.jsonl`,
   `errors.jsonl` и дерево `runs/{{run_id}}/…`: события (`events.jsonl`), факты, расчёты, проверки, обращения к ИИ
   (`ai/Q*/A*/request.json`, `response.json`), ответы реестра, ревизии.
6. `reconciliation/YYYY/MM/DD.json` — сверка журнала запусков сервера с копиями, прочитанными из хранилища заново:
   доставлено, ожидается, просрочено, исключено политикой, отсутствует — с причиной.

Проверка архива: `python3 tools/verify_audit.py archive.zip` из репозитория кода; повторный прогон без сети:
`node tools/audit_replay.js archive.zip`. Формат — `docs/audit_format.md` в репозитории кода.

{profile_text}
"""


# ---------- единственный экземпляр для сервера ----------
_inst: Delivery | None = None
_inst_lock = threading.Lock()


def get() -> Delivery:
    global _inst
    with _inst_lock:
        if _inst is None:
            _inst = Delivery()
        return _inst


def reset(cfg: Config | None = None) -> Delivery:
    """Для тестов: новый экземпляр с заданной настройкой."""
    global _inst
    with _inst_lock:
        _inst = Delivery(cfg)
        return _inst


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m bad_checker.auditdelivery", description="Доставка выгрузок для аудита в закрытый репозиторий")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("status", help="состояние очереди и назначения")
    sub.add_parser("retry", help="повторить всё заблокированное и ожидающее")
    sub.add_parser("process", help="выполнить один проход очереди сейчас")
    sub.add_parser("access-check", help="проверить назначение (приватность, ключ, корневой коммит)")
    sub.add_parser("reindex", help="пересчитать признаки записей и переписать индекс без новых доставок")
    r = sub.add_parser("reconcile", help="сверка журнала с хранилищем за день (по умолчанию — сегодня, UTC)")
    r.add_argument("day", nargs="?")
    e = sub.add_parser("export", help="архив запуска (те же байты, что в хранилище)")
    e.add_argument("run_id")
    e.add_argument("-o", "--output", required=True)
    a = sub.add_parser("auditor-access", help="записать результат проверки доступа подключения аудитора (A38)")
    a.add_argument("status", choices=AUDITOR_ACCESS)
    a.add_argument("--note")
    args = ap.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    d = get()
    if args.cmd == "status":
        print(json.dumps(d.status(), ensure_ascii=False, indent=1))
    elif args.cmd == "retry":
        print(json.dumps(d.retry(), ensure_ascii=False))
    elif args.cmd == "process":
        print(json.dumps(d.process_once(), ensure_ascii=False, indent=1))
    elif args.cmd == "access-check":
        with d.store.git_lock():
            res = d.access(force=True)
        print(json.dumps({k: v for k, v in res.items() if k != "_t"}, ensure_ascii=False, indent=1))
        return 0 if res["ok"] else 1
    elif args.cmd == "reconcile":
        day = datetime.strptime(args.day, "%Y-%m-%d").date() if args.day else None
        doc = d.reconcile(day)
        print(json.dumps(doc["summary"], ensure_ascii=False))
    elif args.cmd == "export":
        got = d.export_for_run(args.run_id)
        if not got:
            print(f"нет архива с запуском {args.run_id}", file=sys.stderr)
            return 1
        Path(args.output).write_bytes(got[0])
        print(f"{args.output}: {got[1]}, SHA-256 {sha256(got[0])}")
    elif args.cmd == "reindex":
        print(json.dumps(d.reindex(), ensure_ascii=False))
    elif args.cmd == "auditor-access":
        print(json.dumps(d.set_auditor_access(args.status, args.note), ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
