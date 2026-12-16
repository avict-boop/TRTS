"""Проверка архива для аудита TRTS (формат 1.x, docs/audit_format.md) без сети и без исполнения содержимого.

Проверяет: безопасность ZIP (пути, дубли, ссылки, размер), manifest (обязательные поля, перечень файлов,
размеры и SHA-256), JSON без NaN/Infinity, JSONL построчно, разрешение ссылок (путь, JSON Pointer, ID записи),
перечни статусов, обязательные поля run/event/conflict, отсутствие секретов, CSV (BOM, «;», защита от формул).
Каждая проблема — конкретный путь и причина.
"""
from __future__ import annotations

import csv
import hashlib
import io
import json
import re
import stat
import sys
import zipfile
from dataclasses import dataclass, field

SCHEMA_MAJOR = "1"
MAX_TOTAL = 2 * 1024 ** 3        # распакованный объём
MAX_RATIO = 400                  # сжатие «бомбы»
REQUIRED_TOP = ["00_README_RU.md", "01_SUMMARY_RU.md", "manifest.json", "index.csv", "environment.json", "coverage.json",
                "conflicts.jsonl", "errors.jsonl", "redactions.json"]
MANIFEST_FIELDS = ["schema_version", "export_id", "created_at", "snapshot_at", "app_version", "build", "git_commit",
                   "capture_profile", "source_kind", "completeness", "limitations", "runs", "files"]
FILE_FIELDS = ["path", "bytes", "sha256", "media_type", "purpose", "sensitivity", "run_ids"]
RUN_FIELDS = ["run_id", "trace_id", "product_id", "product_revision_id", "input_set_hash", "batch_id", "item_id", "parent_run_id",
              "comparison_group_id", "requested_mode", "actual_route", "created_at", "ended_at", "run_status", "revision_id", "config_hash"]
EVENT_FIELDS = ["event_id", "run_id", "seq", "event_type", "stage", "status", "started_at", "ended_at", "duration_ms", "actor",
                "component", "version", "input_refs", "output_refs", "attempt", "parent_event_id", "request_id", "revision_id", "reason_code"]
CONFLICT_FIELDS = ["conflict_id", "type", "run_ids", "revision_ids", "stage_first_seen", "left_ref", "right_ref", "expected_relation",
                   "observed", "impact", "context", "status", "resolution", "evidence_refs"]
RUN_STREAMS = ["facts", "edits", "calculations", "checks"]
PROCESSING = {"queued", "running", "succeeded", "partial", "failed", "cancelled", "interrupted"}
STAGE = {"completed", "failed", "pending", "running", "partial", "skipped_by_user", "not_applicable", "not_requested", "unavailable",
         "fallback", "discarded_stale", "applied", "cancelled", "interrupted"}
CRITERION = {"pass", "fail", "unknown", "not_run", "not_applicable"}
ARCHIVE = {"complete", "partial", "legacy_partial", "invalid"}
CONFLICT_STATUS = {"open", "confirmed", "explained", "suspected", "insufficient_data", "resolved"}
CONFLICT_TYPES = {"INPUT_TRANSCRIPT", "VALUE_BINDING", "GROUP_POLICY", "DUPLICATE_SCOPE", "ENGINE_PARITY", "ROUTE_PARITY",
                  "AI_CONTRADICTION", "COVERAGE_GAP", "REGISTRY_STATE", "REVISION_DRIFT", "RECHECK_PROOF", "UNSAFE_EDIT",
                  "OUTPUT_PARITY", "CONFIG_DRIFT", "TRACE_GAP"}
SOURCE_KIND = {"real", "fixture", "synthetic", "mixed"}
SECRETS = [
    ("ключ OpenRouter", re.compile(r"sk-or-v1-[0-9a-f]{16,}", re.I)),
    ("ключ API", re.compile(r"\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}")),
    ("токен GitHub", re.compile(r"\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}")),
    ("ключ AWS", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("заголовок Bearer", re.compile(r"\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/-]{16,}=*")),
    ("закрытый ключ", re.compile(r"-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----")),
    ("ссылка синхронизации", re.compile(r"#sync=[A-Za-z0-9_-]{8,}")),
    ("пароль в тексте", re.compile(r"(?i)\b(?:password|passwd|пароль)\s*[=:]\s*(?!\[REDACTED\])\S{4,}")),
]
REF_RE = re.compile(r"^(?:runs|blobs|resources|replay|schemas|legacy|batches)/[A-Za-z0-9._/-]+(?:#.*)?$")
SAFE_NAME = re.compile(r"^[A-Za-z0-9._/-]+$")


@dataclass
class Report:
    problems: list = field(default_factory=list)
    warnings: list = field(default_factory=list)
    files: int = 0
    runs: int = 0
    manifest: dict | None = None

    def bad(self, path: str, reason: str):
        self.problems.append({"path": path, "reason": reason})

    def warn(self, path: str, reason: str):
        self.warnings.append({"path": path, "reason": reason})

    @property
    def ok(self) -> bool:
        return not self.problems


def _no_const(x):
    raise ValueError(f"недопустимое число {x}")


def _loads(b: bytes):
    return json.loads(b.decode("utf-8"), parse_constant=_no_const)


def _pointer(doc, ptr: str):
    cur = doc
    for part in ptr[1:].split("/") if ptr != "/" else [""]:
        part = part.replace("~1", "/").replace("~0", "~")
        if isinstance(cur, list):
            if not part.isdigit() or int(part) >= len(cur):
                return False, None
            cur = cur[int(part)]
        elif isinstance(cur, dict):
            if part not in cur:
                return False, None
            cur = cur[part]
        else:
            return False, None
    return True, cur


def _strings(v):
    if isinstance(v, str):
        yield v
    elif isinstance(v, list):
        for x in v:
            yield from _strings(x)
    elif isinstance(v, dict):
        for x in v.values():
            yield from _strings(x)


def verify(data: bytes | str, *, strict_refs: bool = True) -> Report:
    """Проверить архив (байты или путь). Возвращает Report с проблемами (path, reason)."""
    rep = Report()
    if isinstance(data, str):
        with open(data, "rb") as fh:
            data = fh.read()
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as e:
        rep.bad("<archive>", f"не ZIP: {e}")
        return rep
    entries: dict[str, bytes] = {}
    total = 0
    for info in zf.infolist():
        name = info.filename
        if info.is_dir():
            continue
        if name.startswith("/") or "\\" in name or ".." in name.split("/") or not SAFE_NAME.match(name):
            rep.bad(name, "недопустимое имя в архиве (абсолютный путь, «..», обратная косая или служебные символы)")
            continue
        mode = (info.external_attr >> 16) & 0o170000
        if mode and stat.S_ISLNK(mode):
            rep.bad(name, "символическая ссылка внутри архива")
            continue
        if name in entries:
            rep.bad(name, "повторяющееся имя файла")
            continue
        total += info.file_size
        if total > MAX_TOTAL:
            rep.bad(name, "распакованный объём больше 2 ГБ")
            return rep
        if info.compress_size and info.file_size / max(1, info.compress_size) > MAX_RATIO:
            rep.bad(name, "подозрительно высокая степень сжатия")
            continue
        entries[name] = zf.read(info)
    rep.files = len(entries)
    for p in REQUIRED_TOP:
        if p not in entries:
            rep.bad(p, "обязательный файл отсутствует")
    if "manifest.json" not in entries:
        return rep
    try:
        man = _loads(entries["manifest.json"])
    except Exception as e:  # noqa: BLE001 — сообщить причину и закончить
        rep.bad("manifest.json", f"не JSON: {e}")
        return rep
    rep.manifest = man
    for f in MANIFEST_FIELDS:
        if f not in man:
            rep.bad("manifest.json", f"нет обязательного поля {f}")
    if str(man.get("schema_version", "")).split(".")[0] != SCHEMA_MAJOR:
        rep.bad("manifest.json", f"версия формата {man.get('schema_version')} не поддерживается (ожидается {SCHEMA_MAJOR}.x)")
    if man.get("completeness") not in ARCHIVE:
        rep.bad("manifest.json", f"completeness «{man.get('completeness')}» вне перечня {sorted(ARCHIVE)}")
    if man.get("source_kind") not in SOURCE_KIND:
        rep.bad("manifest.json", f"source_kind «{man.get('source_kind')}» вне перечня")
    if man.get("signature", "unsigned") != "unsigned" and "signature.sig" not in entries:
        rep.bad("manifest.json", "указана подпись, но файла подписи нет")
    listed = {}
    for f in man.get("files", []):
        miss = [k for k in FILE_FIELDS if k not in f]
        if miss:
            rep.bad("manifest.json", f"у файла {f.get('path')} нет полей {', '.join(miss)}")
            continue
        listed[f["path"]] = f
        b = entries.get(f["path"])
        if b is None:
            rep.bad(f["path"], "указан в manifest, но отсутствует")
            continue
        if len(b) != f["bytes"]:
            rep.bad(f["path"], f"размер {len(b)} ≠ {f['bytes']} в manifest")
        if hashlib.sha256(b).hexdigest() != f["sha256"]:
            rep.bad(f["path"], "SHA-256 не совпадает с manifest")
    for p in entries:
        if p not in ("manifest.json", "signature.sig") and p not in listed:
            rep.bad(p, "файл не указан в manifest")

    parsed: dict[str, object] = {}
    for p, b in entries.items():
        if p.endswith(".json"):
            try:
                parsed[p] = _loads(b)
            except Exception as e:  # noqa: BLE001
                rep.bad(p, f"не JSON или NaN/Infinity: {e}")
        elif p.endswith(".jsonl"):
            rows = []
            for n, line in enumerate(b.decode("utf-8", "replace").split("\n"), 1):
                if not line.strip():
                    continue
                try:
                    rows.append(_loads(line.encode("utf-8")))
                except Exception as e:  # noqa: BLE001
                    rep.bad(f"{p}:{n}", f"строка JSONL не разбирается: {e}")
            parsed[p] = rows
        if p.endswith((".json", ".jsonl", ".md", ".txt", ".csv")) or "text" in (listed.get(p, {}).get("media_type") or ""):
            text = b.decode("utf-8", "replace")
            for what, rx in SECRETS:
                m = rx.search(text)
                if m:
                    rep.bad(p, f"похоже на секрет ({what}): «{m.group(0)[:12]}…»")

    # redactions: исключённые ссылки разрешены
    red = parsed.get("redactions.json") or {}
    allowed = {x.get("ref") for x in (red.get("items") or []) if isinstance(x, dict)}
    for x in red.get("items") or []:
        for k in ("ref", "kind", "reason", "impact"):
            if k not in x:
                rep.bad("redactions.json", f"у записи нет поля {k}: {json.dumps(x, ensure_ascii=False)[:120]}")

    # ссылки
    for p, doc in parsed.items():
        if p == "manifest.json":
            continue
        seen = set()
        for s in _strings(doc):
            if s in seen or not REF_RE.match(s):
                continue
            seen.add(s)
            path, _, frag = s.partition("#")
            if path not in entries:
                if path in allowed:
                    continue
                (rep.bad if strict_refs else rep.warn)(p, f"ссылка не разрешается: {s}")
                continue
            if not frag or path not in parsed:
                continue
            target = parsed[path]
            if frag.startswith("/"):
                ok, _ = _pointer(target, frag)
                if not ok:
                    rep.bad(p, f"JSON Pointer не разрешается: {s}")
            elif isinstance(target, list):
                if not any(isinstance(o, dict) and any((k == "id" or k.endswith("_id")) and v == frag for k, v in o.items()) for o in target):
                    rep.bad(p, f"запись не найдена: {s}")

    # запуски
    run_ids = man.get("runs") or []
    rep.runs = len(run_ids)
    for rid in run_ids:
        base = f"runs/{rid}"
        rj = parsed.get(f"{base}/run.json")
        if not isinstance(rj, dict):
            rep.bad(f"{base}/run.json", "нет файла запуска")
            continue
        for f in RUN_FIELDS:
            if f not in rj:
                rep.bad(f"{base}/run.json", f"нет обязательного поля {f}")
        if rj.get("run_status") not in PROCESSING:
            rep.bad(f"{base}/run.json", f"run_status «{rj.get('run_status')}» вне перечня")
        if rj.get("archive_quality") not in ARCHIVE:
            rep.bad(f"{base}/run.json", f"archive_quality «{rj.get('archive_quality')}» вне перечня")
        for f in RUN_FIELDS:
            if rj.get(f) is None and f not in ("actual_route",) and not (rj.get("null_reasons") or {}).get(f) and f in ("batch_id", "item_id", "parent_run_id", "comparison_group_id", "ended_at", "revision_id"):
                rep.bad(f"{base}/run.json", f"{f}=null без причины (null_reasons)")
        for s in RUN_STREAMS:
            if f"{base}/{s}.jsonl" not in entries:
                rep.bad(f"{base}/{s}.jsonl", "обязательный поток отсутствует (пустой — пустым файлом)")
        evs = parsed.get(f"{base}/events.jsonl")
        if not isinstance(evs, list):
            rep.bad(f"{base}/events.jsonl", "нет журнала событий")
            continue
        last = 0
        for e in evs:
            for f in EVENT_FIELDS:
                if f not in e:
                    rep.bad(f"{base}/events.jsonl", f"у события {e.get('event_id')} нет поля {f}")
                    break
            if e.get("status") not in STAGE and e.get("status") not in PROCESSING:
                rep.bad(f"{base}/events.jsonl", f"статус «{e.get('status')}» события {e.get('event_id')} вне перечня")
            if isinstance(e.get("seq"), int):
                if e["seq"] <= last:
                    rep.bad(f"{base}/events.jsonl", f"порядок seq нарушен у {e.get('event_id')}")
                last = e["seq"]
            if e.get("status") in ("failed", "cancelled", "interrupted") and not (e.get("reason_code") or e.get("error_ref")):
                rep.bad(f"{base}/events.jsonl", f"у события {e.get('event_id')} со статусом {e.get('status')} нет причины")
        for c in parsed.get(f"{base}/checks.jsonl") or []:
            if c.get("status") not in CRITERION:
                rep.bad(f"{base}/checks.jsonl", f"статус критерия «{c.get('status')}» ({c.get('check_id')}) вне перечня")
    for c in parsed.get("conflicts.jsonl") or []:
        for f in CONFLICT_FIELDS:
            if f not in c:
                rep.bad("conflicts.jsonl", f"у {c.get('conflict_id')} нет поля {f}")
                break
        if c.get("type") not in CONFLICT_TYPES:
            rep.bad("conflicts.jsonl", f"тип «{c.get('type')}» ({c.get('conflict_id')}) вне перечня")
        if c.get("status") not in CONFLICT_STATUS:
            rep.bad("conflicts.jsonl", f"статус «{c.get('status')}» ({c.get('conflict_id')}) вне перечня")

    # CSV
    raw = entries.get("index.csv", b"")
    if raw and not raw.startswith(b"\xef\xbb\xbf"):
        rep.bad("index.csv", "нет BOM UTF-8 (Excel покажет кракозябры)")
    try:
        rows = list(csv.reader(io.StringIO(raw.decode("utf-8-sig")), delimiter=";"))
    except Exception as e:  # noqa: BLE001
        rep.bad("index.csv", f"CSV не разбирается: {e}")
        rows = []
    if rows:
        width = len(rows[0])
        for n, r in enumerate(rows[1:], 2):
            if len(r) != width:
                rep.bad(f"index.csv:{n}", f"столбцов {len(r)} вместо {width}")
            for cell in r:
                if cell[:1] in ("=", "+", "-", "@", "\t", "\r"):
                    rep.bad(f"index.csv:{n}", f"ячейка может исполниться как формула: «{cell[:20]}»")
        ids = {r[0] for r in rows[1:] if r and r[0]}
        for rid in run_ids:
            if rid not in ids:
                rep.bad("index.csv", f"запуск {rid} есть в manifest, но нет в индексе")
    return rep


def main(argv: list[str] | None = None) -> int:
    import argparse
    ap = argparse.ArgumentParser(prog="verify_audit", description="Проверка архива для аудита TRTS")
    ap.add_argument("zip", help="архив TRTS_Audit_*.zip")
    ap.add_argument("--json", action="store_true", help="результат в JSON")
    ap.add_argument("--lenient-refs", action="store_true", help="неразрешённые ссылки — предупреждения, а не ошибки")
    a = ap.parse_args(argv)
    rep = verify(a.zip, strict_refs=not a.lenient_refs)
    if a.json:
        print(json.dumps({"ok": rep.ok, "files": rep.files, "runs": rep.runs, "problems": rep.problems, "warnings": rep.warnings,
                          "export_id": (rep.manifest or {}).get("export_id"), "completeness": (rep.manifest or {}).get("completeness")},
                         ensure_ascii=False, indent=1))
    else:
        m = rep.manifest or {}
        print(f"Архив: {a.zip}\nВыгрузка: {m.get('export_id')} · формат {m.get('schema_version')} · полнота {m.get('completeness')} · "
              f"файлов {rep.files} · запусков {rep.runs}")
        for p in rep.problems:
            print(f"ОШИБКА  {p['path']}: {p['reason']}")
        for p in rep.warnings:
            print(f"ВНИМАНИЕ {p['path']}: {p['reason']}")
        print("Целостность и формат в порядке." if rep.ok else f"Найдено проблем: {len(rep.problems)}.")
    return 0 if rep.ok else 1


if __name__ == "__main__":
    sys.exit(main())
