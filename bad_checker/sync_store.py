"""Хранилище синхронизации истории между устройствами (сервер /api/sync/<id>).

Сервер хранит только зашифрованные на устройстве данные (AES-GCM, ключ знает пользователь)
и номер версии; расшифровать историю он не может. Номер хранилища — SHA-256 от ключа (64 hex).
Запись — только при совпадении версии (иначе 409 и текущая версия: устройство объединит и повторит).

Каталог — переменная окружения BAD_SYNC_DIR (по умолчанию ./sync-data).
"""
from __future__ import annotations

import json
import os
import re
import threading
import time
from pathlib import Path

ID_RE = re.compile(r"^[0-9a-f]{64}$")
MAX_BYTES = 4_000_000   # 50 проверок без сжатия — около 1,5 МБ; сжатые — в 5–8 раз меньше
_lock = threading.Lock()


class SyncError(ValueError):
    pass


def _dir() -> Path:
    d = Path(os.environ.get("BAD_SYNC_DIR", "sync-data"))
    d.mkdir(parents=True, exist_ok=True)
    return d


def writable() -> tuple[bool, str | None]:
    """Можно ли хранить синхронизацию: каталог создаётся и доступен для записи."""
    try:
        d = _dir()
    except OSError as e:
        return False, str(e)
    return (True, None) if os.access(d, os.W_OK) else (False, f"нет прав на запись в {d}")


def _path(sync_id: str) -> Path:
    if not ID_RE.match(sync_id or ""):
        raise SyncError("некорректный номер хранилища")
    return _dir() / f"{sync_id}.json"


def get(sync_id: str) -> dict | None:
    p = _path(sync_id)
    return json.loads(p.read_text(encoding="utf-8")) if p.is_file() else None


def put(sync_id: str, body: dict) -> tuple[int, dict]:
    """→ (HTTP-статус, ответ). body = {"rev": ожидаемая версия, "data": {"v", "iv", "ct"}}."""
    p = _path(sync_id)
    data = body.get("data")
    if not isinstance(data, dict) or not {"iv", "ct"} <= set(data) or not isinstance(body.get("rev"), int):
        raise SyncError("ожидается {rev, data: {iv, ct}}")
    raw = json.dumps(data, ensure_ascii=False)
    if len(raw) > MAX_BYTES:
        raise SyncError("история больше 4 МБ")
    with _lock:
        cur = json.loads(p.read_text(encoding="utf-8")) if p.is_file() else None
        cur_rev = cur["rev"] if cur else 0
        if body["rev"] != cur_rev:
            return 409, cur or {"rev": 0}
        new = {"rev": cur_rev + 1, "updated": int(time.time()), "data": data}
        tmp = p.with_suffix(".tmp")
        tmp.write_text(json.dumps(new, ensure_ascii=False), encoding="utf-8")
        tmp.replace(p)
    return 200, {"rev": new["rev"]}


# ---------- фото к записям истории: отдельные зашифрованные файлы -----------------------------
FILE_RE = re.compile(r"^[0-9a-f]{32}$")
MAX_FILE = 4_000_000


def _file(sync_id: str, file_id: str) -> Path:
    _path(sync_id)                                   # проверка номера хранилища
    if not FILE_RE.match(file_id or ""):
        raise SyncError("некорректный номер файла")
    d = _dir() / sync_id
    d.mkdir(exist_ok=True)
    return d / f"{file_id}.bin"


def get_file(sync_id: str, file_id: str) -> bytes | None:
    p = _file(sync_id, file_id)
    return p.read_bytes() if p.is_file() else None


def put_file(sync_id: str, file_id: str, data: bytes) -> None:
    if not data or len(data) > MAX_FILE:
        raise SyncError("файл пустой или больше 4 МБ")
    p = _file(sync_id, file_id)
    tmp = p.with_suffix(".tmp")
    tmp.write_bytes(data)
    tmp.replace(p)


def delete_file(sync_id: str, file_id: str) -> None:
    p = _file(sync_id, file_id)
    if p.is_file():
        p.unlink()
