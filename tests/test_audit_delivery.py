"""Автокопирование выгрузок для аудита в закрытый репозиторий (ТЗ «Экспорт для аудита», §12; приёмка A31–A37).

Назначение — локальный «голый» репозиторий git (file://) вместо GitHub, проверка приватности — поддельный API GitHub
(аноним получает 404 = закрытый; 200 = публичный; 403 = лимит). Архивы собирает настоящий код сайта
(tests/audit_export_runner.js, сценарии 1–10). Сеть наружу не нужна, ключей и денег не тратит.
A38 (чтение хранилища подключением ChatGPT владельца) проверяется вручную — docs/audit_acceptance.md."""
import hashlib
import io
import json
import os
import shutil
import subprocess
import threading
import urllib.error
import urllib.request
import zipfile
from datetime import date, datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from bad_checker import auditdelivery as AD
from bad_checker import auditverify

ROOT = Path(__file__).resolve().parents[1]
DAY = date(2026, 12, 17)                 # часы сценариев раннера
PAGE = "index/2026/12/17/0001.jsonl"
pytestmark = pytest.mark.skipif(not shutil.which("git"), reason="нужен git")


def sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


@pytest.fixture(scope="module")
def zips(tmp_path_factory):
    if not shutil.which("node"):
        pytest.skip("нет Node.js")
    d = tmp_path_factory.mktemp("dlzips")
    res = subprocess.run(["node", str(ROOT / "tests" / "audit_export_runner.js")], capture_output=True, text=True, timeout=180,
                         env={**os.environ, "AUDIT_OUT": str(d)})
    assert res.returncode == 0, res.stderr[-3000:]
    return json.loads(res.stdout), d


class FakeAPI(BaseHTTPRequestHandler):
    mode = "private"
    hits: list = []

    def do_GET(self):  # noqa: N802
        FakeAPI.hits.append((self.path, self.headers.get("Authorization")))
        code, body = {"private": (404, b'{"message":"Not Found"}'), "public": (200, b'{"private":false,"full_name":"o/r"}'),
                      "limit": (403, b'{"message":"API rate limit exceeded"}')}[FakeAPI.mode]
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


@pytest.fixture(scope="module")
def api():
    srv = ThreadingHTTPServer(("127.0.0.1", 0), FakeAPI)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()


def git(*args, cwd=None, check=True):
    r = subprocess.run(["git", *args], cwd=cwd, capture_output=True, env={**os.environ, "GIT_CONFIG_GLOBAL": "/dev/null",
                       "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"})
    if check and r.returncode:
        raise AssertionError(r.stderr.decode())
    return r.stdout.decode().strip()


class Env:
    def __init__(self, tmp: Path, api: str):
        self.tmp, self.api = tmp, api
        self.bare = tmp / "remote.git"
        git("init", "-q", "--bare", "-b", "main", str(self.bare))
        self.data = tmp / "data"
        self.key = tmp / "keys" / "audit_deploy_key"
        self.key.parent.mkdir()
        self.key.write_text("-----BEGIN OPENSSH PRIVATE KEY-----\nKEYMARKER-0f9e8d7c6b5a\n-----END OPENSSH PRIVATE KEY-----\n")

    def cfg(self, **kw) -> AD.Config:
        env = {"BAD_AUDIT_REPO": "owner/TRTS-audit-test", "BAD_AUDIT_REMOTE": f"file://{self.bare}", "BAD_AUDIT_DIR": str(self.data),
               "BAD_AUDIT_API": self.api, "BAD_AUDIT_KEY": str(self.key)}
        env.update({k: str(v) for k, v in kw.items()})
        return AD.Config(env)

    def delivery(self, **kw) -> AD.Delivery:
        return AD.Delivery(self.cfg(**kw))

    # содержимое назначения
    def head(self) -> str:
        return git("--git-dir", str(self.bare), "rev-parse", "--verify", "-q", "refs/heads/main", check=False)

    def files(self) -> dict:
        names = git("--git-dir", str(self.bare), "ls-tree", "-r", "--name-only", "main").splitlines()
        return {n: subprocess.run(["git", "--git-dir", str(self.bare), "cat-file", "blob", f"main:{n}"], capture_output=True, check=True).stdout for n in names}

    def records(self) -> list[dict]:
        return [json.loads(x) for x in self.files()[PAGE].decode().splitlines()]

    def json(self, path: str):
        return json.loads(self.files()[path])

    def history(self) -> tuple[list[bytes], list[str], list[str]]:
        """Все объекты всех коммитов (содержимое, пути) и сообщения/авторы коммитов."""
        objs = git("--git-dir", str(self.bare), "rev-list", "--all", "--objects").splitlines()
        blobs, paths = [], []
        for line in objs:
            oid, _, path = line.partition(" ")
            if git("--git-dir", str(self.bare), "cat-file", "-t", oid) == "blob":
                blobs.append(subprocess.run(["git", "--git-dir", str(self.bare), "cat-file", "blob", oid], capture_output=True, check=True).stdout)
            if path:
                paths.append(path)
        msgs = git("--git-dir", str(self.bare), "log", "--all", "--format=%an <%ae>%n%cn <%ce>%n%B").splitlines()
        return blobs, paths, msgs

    def tamper(self, path: str, data: bytes, message="правка"):
        w = self.tmp / f"clone{len(list(self.tmp.glob('clone*')))}"
        git("clone", "-q", f"file://{self.bare}", str(w))
        (w / path).write_bytes(data)
        git("add", "-A", cwd=w)
        git("commit", "-q", "-m", message, cwd=w)
        git("push", "-q", "origin", "HEAD:main", cwd=w)


@pytest.fixture
def env(tmp_path, api):
    FakeAPI.mode, FakeAPI.hits = "private", []
    yield Env(tmp_path, api)
    FakeAPI.mode = "private"


def submit(d, z, *names):
    out = []
    for n in names:
        st, res = d.submit((z / n).read_bytes(), n)
        out.append((st, res))
    return out


def export_base(env, eid):
    return next(p.rsplit("/", 1)[0] for p in env.files() if p.endswith(f"{eid}/delivery.json"))


# ---------------------------------------------------------------- A31
def test_a31_success_failed_cancelled_indexed_and_readable(zips, env):
    out, z = zips
    R = out["delivery"]["runs"]
    d = env.delivery()
    assert [s for s, _ in submit(d, z, "dl_a_v2.zip", "dl_failed.zip", "dl_cancelled.zip")] == [202, 202, 202]
    assert d.status()["counts"]["queued"] == 3
    res = d.process_once()
    assert [r["state"] for r in res] == ["verified"] * 3, res
    files = env.files()
    recs = {r["run_id"]: r for r in env.records()}
    assert recs[R["ok"]]["run_status"] == "succeeded" and recs[R["failed"]]["run_status"] == "failed" and recs[R["cancelled"]]["run_status"] == "cancelled"
    for r in recs.values():
        assert r["delivery_status"] == "verified" and r["role"] == "primary" and r["is_latest_revision"]
        assert set(AD.INDEX_RECORD_FIELDS) <= set(r), set(AD.INDEX_RECORD_FIELDS) - set(r)
        for k in AD.INDEX_RECORD_FIELDS:                      # пустое значение — всегда с причиной
            if r[k] in (None, ""):
                assert k in r["null_reasons"], k
        # читаемые копии: запуск, манифест, сводка, архив (тот же SHA-256), опись доставки
        assert json.loads(files[r["run_path"]])["run_status"] == r["run_status"]
        assert json.loads(files[r["manifest_path"]])["export_id"] == r["export_id"]
        assert files[r["summary_path"]].decode().startswith("#")
        arc = files[r["archive_path"]]
        assert sha(arc) == r["archive_sha256"] and len(arc) == r["archive_bytes"] and not auditverify.verify(arc).problems
        dj = json.loads(files[r["delivery_path"]])
        for f in dj["files"]:
            assert sha(files[f["path"]]) == f["sha256"], f["path"]
    assert recs[R["failed"]]["error_count"] >= 1 and recs[R["failed"]]["finished_at"]
    latest = env.json("index/latest.json")
    assert latest["queue"]["verified"] == 3 and not latest["gaps"] and latest["last_success_at"]
    assert latest["months"] == [{"month": "2026-12", "path": "index/2026/12/index.json", "unique_runs": 3, "unique_revisions": 1, "runs_without_revision": 2}]   # D18: упавший и отменённый — без ревизии, не «ревизия None»
    assert {x["run_id"] for x in latest["recent"]} == {R["ok"], R["failed"], R["cancelled"]}
    month = env.json("index/2026/12/index.json")
    assert month["days"]["2026-12-17"]["pages"][0]["path"] == PAGE and month["days"]["2026-12-17"]["pages"][0]["sha256"] == sha(files[PAGE])
    upd = [json.loads(x) for x in files["index/2026/12/updates.jsonl"].decode().splitlines()]
    assert len(upd) == 3 and all(u["page"] == PAGE for u in upd)
    assert "index/latest.json" in files["README.md"].decode()
    st = d.status()
    assert st["counts"]["verified"] == 3 and st["pending"] == 0 and st["last_success_at"] and st["destination"]["ok"]
    # аноним (без ключа) спрашивает API — так проверяется закрытость
    assert FakeAPI.hits and all(p == "/repos/owner/TRTS-audit-test" and a is None for p, a in FakeAPI.hits)


# ---------------------------------------------------------------- A32
def test_a32_batch_two_revisions_final_unique(zips, env):
    out, z = zips
    R, E = out["delivery"]["runs"], out["delivery"]["exports"]
    d = env.delivery()
    submit(d, z, "dl_a_v1.zip", "dl_batch_v1.zip")
    assert {r["state"] for r in d.process_once()} == {"verified"}
    submit(d, z, "dl_a_v2.zip", "dl_batch_v2.zip")              # поздний ответ СГР — новая ревизия
    assert {r["state"] for r in d.process_once()} == {"verified"}
    recs = env.records()
    a = [r for r in recs if r["run_id"] == R["ok"]]
    t = [r for r in recs if r["run_id"] == R["text"]]
    assert {(r["revision_id"], r["export_id"]) for r in a} == {("V1", E["a1"]), ("V1", E["p1"]), ("V2", E["a2"]), ("V2", E["p2"])}
    assert {(r["export_id"], r["mode"]) for r in t} == {(E["p1"], "text"), (E["p2"], "text")} and all(r["mode"] == "ai" for r in a)
    for r in a:                                                   # обе ревизии сохранены; последняя и окончательная — V2
        assert r["is_latest_revision"] == (r["revision_id"] == "V2")
        assert r["is_final_revision"] == (r["revision_id"] == "V2")
        assert r["process_state"] == ("terminal" if r["revision_id"] == "V2" else "in_progress")
        assert r["run_status"] == ("succeeded" if r["revision_id"] == "V2" else "running")
    # V2 в двух выгрузках (одиночная и пакет) — окончательная запись одна (каноническая копия), аудит v6
    assert sum(r["is_final"] for r in a) == 1 and sum(r["is_canonical"] for r in a) == 1
    assert all(r["is_final_revision"] for r in a if r["is_final"]) and all(r["has_conclusion"] for r in a if r["revision_id"] == "V2")
    latest = env.json("index/latest.json")
    assert latest["runs_summary"]["unique_runs"] == 2 and latest["runs_summary"]["final"] == 2
    assert latest["last_reconcile_at"] and latest["last_reconcile_at"] >= max(r["delivered_at"] for r in recs if r.get("delivered_at"))
    assert {r["export_id"]: r["is_final"] for r in t} == {E["p1"]: False, E["p2"]: True}      # снимок пакета — не окончательный
    assert all(r["batch_id"] == "B7" for r in a + t) and {r["item_id"] for r in t} == {"I2"}
    assert {r["export_id"]: r["previous_export_id"] for r in a if r["revision_id"] == "V2"} == {E["a2"]: E["a1"], E["p2"]: E["p1"]}
    month = env.json("index/2026/12/index.json")
    assert month["unique_runs"] == 2 and month["unique_revisions"] == 3          # повтор ревизии в нескольких пакетах — один раз
    dj = env.json(export_base(env, E["p2"]) + "/delivery.json")
    assert dj["previous_export_id"] == E["p1"] and dj["snapshot_mode"] == "final"
    assert "batches/B7.json" not in dj["files"]                   # сводка пакета — внутри archive.zip
    with zipfile.ZipFile(__import__("io").BytesIO(env.files()[dj["archive"]["path"]])) as zf:
        bm = json.loads(zf.read("batches/B7.json"))
    assert [i["item_id"] for i in bm["items"]] == ["I1", "I2"]


# ---------------------------------------------------------------- A33
def test_a33_network_loss_restart_no_loss_no_duplicates(zips, env):
    out, z = zips
    R, E = out["delivery"]["runs"], out["delivery"]["exports"]
    d = env.delivery()
    submit(d, z, "dl_failed.zip")
    assert d.process_once()[0]["state"] == "verified"
    head0 = env.head()
    # сеть пропала: API GitHub недоступен — повтор с паузой, в назначение ничего не уходит
    d2 = env.delivery(BAD_AUDIT_API="http://127.0.0.1:9")
    submit(d2, z, "dl_a_v2.zip", "dl_cancelled.zip")
    res = d2.process_once()
    assert {r["state"] for r in res} == {"retry_wait"} and all("недоступен" in r["error"] for r in res)
    # git тоже без связи (HTTP-адрес, соединение отвергнуто) — тоже повтор, а не блокировка
    d3 = env.delivery(BAD_AUDIT_REMOTE="http://127.0.0.1:9/x.git")
    for it in d3.store.items():
        if it["state"] == "retry_wait":
            it["next_at"] = 0
            d3.store.save_item(it)
    res = d3.process_once()
    assert {r["state"] for r in res} == {"retry_wait"}, res
    assert env.head() == head0
    # клиент повторил отправку тех же архивов (его очередь) — дубликат, не новая запись
    st, body = d3.submit((z / "dl_a_v2.zip").read_bytes())
    assert st == 200 and body["duplicate"]
    assert len(d3.store.items()) == 3
    # «перезапуск службы»: новый экземпляр на том же каталоге; пауза истекла
    d4 = env.delivery()
    for it in d4.store.items():
        it["next_at"] = 0
        d4.store.save_item(it)
    res = d4.process_once()
    assert sorted(r["export_id"] for r in res) == sorted([E["a2"], E["cancelled"]]) and {r["state"] for r in res} == {"verified"}
    # сбой после отправки, до подтверждения: запись осталась «uploading» — повтор не создаёт новых копий
    it = d4.store.item(E["a2"])
    it["state"] = "uploading"
    d4.store.save_item(it)
    n_commits = len(git("--git-dir", str(env.bare), "log", "--format=%H", "main").splitlines())
    d5 = env.delivery()
    assert d5.process_once() == [{"export_id": E["a2"], "state": "verified", "error": None}]
    data_commits = git("--git-dir", str(env.bare), "log", "--format=%s", "main").splitlines()
    assert sum(1 for m in data_commits if E["a2"] in m) == 1                  # выгрузка закоммичена один раз
    assert len(data_commits) <= n_commits + 1                               # не больше одного коммита индекса
    recs = env.records()
    keys = [(r["run_id"], r["revision_id"], r["export_id"]) for r in recs]
    assert len(keys) == len(set(keys)) == 3
    assert sorted(p for p in env.files() if p.endswith("/delivery.json")) == sorted(
        f"{export_base(env, e)}/delivery.json" for e in (E["a2"], E["cancelled"], E["failed"]))
    # решение о печати не изменилось: в индексе — то же, что в ревизии архива; архив — те же байты
    rec = next(r for r in recs if r["run_id"] == R["ok"])
    with zipfile.ZipFile(z / "dl_a_v2.zip") as zf:
        rev = json.loads(zf.read(f"runs/{R['ok']}/revisions/V2.json"))
    assert rec["print_status"] == rev["readiness"]["status"] == "not_ready"
    assert rec["archive_sha256"] == sha((z / "dl_a_v2.zip").read_bytes()) == sha(env.files()[rec["archive_path"]])


# ---------------------------------------------------------------- A34
def test_failed_destination_not_polled_every_minute(env, monkeypatch):
    """Ключ ещё не добавлен, очередь пуста: обработчик не дёргает GitHub каждую минуту (лимит API — 60 в час),
    повторная проверка — раз в 15 минут или сразу по «Повторить отправку»; устранённая причина не висит в статусе."""
    calls = []
    real = AD.check_destination
    monkeypatch.setattr(AD, "check_destination", lambda *a, **k: calls.append(1) or real(*a, **k))
    good = env.tmp / "good.git"
    shutil.move(str(env.bare), str(good))                       # репозитория нет / ключ не добавлен
    d = env.delivery()
    clock = [1_000_000.0]
    monkeypatch.setattr(AD.time, "time", lambda: clock[0])
    assert d.process_once() == [] and len(calls) == 1           # сверка за день ждёт — одна проверка, без отправки
    st = d.status()
    assert "ключ развёртывания" in st["last_error"] and st["destination"]["ok"] is False
    for _ in range(10):                                         # десять проходов «раз в минуту»
        clock[0] += 60
        d.process_once()
    assert len(calls) == 1
    clock[0] += AD.BLOCKED_RECHECK                              # через 15 минут — проверить снова
    d.process_once()
    assert len(calls) == 2
    shutil.move(str(good), str(env.bare))                       # ключ добавлен
    d.retry()                                                   # «Повторить отправку» — проверка сразу
    d.process_once()
    st = d.status()
    assert len(calls) == 3 and st["destination"]["ok"] is True and st["last_error"] is None and st["last_reconcile_at"]
    assert "README.md" in env.files()


def test_full_capture_policy_delivers_originals(zips, env):
    """BAD_AUDIT_CAPTURE=full — максимально полная копия: профиль «Полный» (оригиналы и ответы ИИ), оригиналы ещё и отдельными
    файлами (те же байты, что в archive.zip); политика видна клиентам и аудитору; запасной профиль тоже принимается."""
    out, z = zips
    d = env.delivery(BAD_AUDIT_CAPTURE="full")
    h = d.health()
    assert h["capture"] == "full" and h["profiles"] == ["internal", "external"] and h["max_zip"] == 100 * 1024 * 1024
    assert env.delivery().health()["capture"] == "basic" and env.delivery().health()["profiles"] == ["external"]
    assert [s for s, _ in submit(d, z, "full_internal.zip")] == [202]
    assert d.process_once()[0]["state"] == "verified"
    files = env.files()
    latest = env.json("index/latest.json")                      # уже после первой доставки — время проверенной доставки
    assert latest["last_success_at"] and latest["capture_policy"] == "full" and latest["export_profiles"] == ["internal", "external"]
    rec = env.records()[0]
    dj = json.loads(files[rec["delivery_path"]])
    assert dj["profile"] == "internal" and dj["excluded"] is None
    base = rec["delivery_path"].rsplit("/", 1)[0]
    zf = zipfile.ZipFile(io.BytesIO(files[rec["archive_path"]]))
    blobs = [f["path"] for f in dj["files"] if f["path"].startswith(base + "/blobs/")]
    assert len(blobs) == len(out["full"]["blobs_internal"]) == 2
    for p in blobs:
        assert files[p] == zf.read(p[len(base) + 1:])
    assert json.loads(files[rec["manifest_path"]])["export_profile"] == "internal"
    readme = files["README.md"].decode()
    assert "полных выгрузок" in readme and "«Полный»" in readme and "обезличенных выгрузок" not in readme
    assert submit(d, z, "dl_failed.zip")[0][0] == 202 and d.process_once()[0]["state"] == "verified"
    assert AD.Config({"BAD_AUDIT_REPO": "o/r", "BAD_AUDIT_PROFILES": "internal,all"}).problem


def test_a34_public_wrong_id_revoked_block_before_send(zips, env, tmp_path):
    out, z = zips
    E = out["delivery"]["exports"]
    d = env.delivery()
    submit(d, z, "dl_failed.zip")
    # 1) репозиторий виден без входа (публичный) — ничего не отправлено, состояние blocked
    FakeAPI.mode = "public"
    res = d.process_once()
    assert res[0]["state"] == "blocked" and "публичный" in res[0]["error"]
    assert env.head() == "" and not (env.data / "work" / "repo" / "exports").exists()
    st = d.status()
    assert st["counts"]["blocked"] == 1 and st["destination"]["private"] is False and "публичный" in st["last_error"]
    # 2) лимит API — приватность не подтверждена: тоже не отправлять (повтор с паузой)
    FakeAPI.mode = "limit"
    d.retry()
    assert d.process_once()[0]["state"] == "retry_wait" and env.head() == ""
    # закрытый — доставка; корневой коммит закреплён
    FakeAPI.mode = "private"
    d.retry()
    assert d.process_once()[0]["state"] == "verified"
    root = d.store.state()["root_commit"]
    good = tmp_path / "good.git"
    shutil.move(str(env.bare), str(good))
    # 3) неверный ID: на том же адресе другой репозиторий (другой корень) — подмена обнаружена до отправки
    git("init", "-q", "--bare", "-b", "main", str(env.bare))
    env.tamper("README.md", "чужой репозиторий\n".encode(), "чужой")
    submit(d, z, "dl_cancelled.zip")
    res = d.process_once()
    assert res[0]["state"] == "blocked" and "подменено" in res[0]["error"] and root[:12] in res[0]["error"]
    assert not any(p.startswith(("exports/", "index/")) for p in env.files())
    # пересоздан пустым — прежних данных нет, тоже стоп
    shutil.rmtree(env.bare)
    git("init", "-q", "--bare", "-b", "main", str(env.bare))
    d.retry()
    res = d.process_once()
    assert res[0]["state"] == "blocked" and "нет ветки" in res[0]["error"] and env.head() == ""
    # 4) права отозваны / репозиторий удалён: ключ не даёт доступа
    shutil.rmtree(env.bare)
    d.retry()
    res = d.process_once()
    assert res[0]["state"] == "blocked" and "ключ развёртывания" in res[0]["error"]
    assert str(env.key) not in json.dumps(d.status(), ensure_ascii=False)
    # причина устранена — повтор доставляет; прежнее не потеряно
    shutil.move(str(good), str(env.bare))
    d.retry()
    assert d.process_once()[0]["state"] == "verified"
    assert {r["export_id"] for r in env.records()} == {E["failed"], E["cancelled"]}
    assert d.status()["last_error"] is None                     # нерешённых проблем нет — прежняя ошибка не висит
    # публичный репозиторий кода и неверное имя — автокопирование не включается
    for repo in ("avict-boop/TRTS", "Avict-Boop/trts", "нет-слэша"):
        c = AD.Config({"BAD_AUDIT_REPO": repo, "BAD_AUDIT_DIR": str(tmp_path / "x")})
        assert not c.enabled and c.problem
        assert AD.Delivery(c).submit((z / "dl_failed.zip").read_bytes())[0] == 503
    assert AD.Delivery(AD.Config({"BAD_AUDIT_DIR": str(tmp_path / "y")})).submit(b"zip")[0] == 503
    assert not (tmp_path / "x").exists() and not (tmp_path / "y").exists()     # без настройки — ничего на диске


# ---------------------------------------------------------------- A35
MARKERS = ["sk-or-v1-0123", "sk-or-v1-secret", "abcdefabcdef1234567890", "345-67-89", "771234567890", "Иванов", "shop@example.ru",
           "IMG_4889", "b.pdf", "KEYMARKER-0f9e8d7c6b5a", "BEGIN OPENSSH"]


def test_a35_no_secrets_or_personal_data_anywhere(zips, env):
    out, z = zips
    d = env.delivery()
    names = ["single_external.zip", "full_external.zip", "batch.zip", "dl_a_v2.zip", "dl_failed.zip"]
    assert {s for s, _ in submit(d, z, *names)} == {202}
    # «Полный внутренний» (ФИО, оригиналы) и архив с секретом не принимаются вовсе
    for n in ("single_internal.zip", "full_internal.zip", "tamper_secret.zip"):
        assert d.submit((z / n).read_bytes(), n)[0] == 422, n
    assert all(r["state"] == "verified" for r in d.process_once())
    blobs, paths, msgs = env.history()
    allb = b"\n".join(blobs)
    # архивы внутри — сжатые: проверяем и их распакованное содержимое
    for b in blobs:
        if b[:2] == b"PK":
            with zipfile.ZipFile(__import__("io").BytesIO(b)) as zf:
                allb += b"\n".join(zf.read(n) for n in zf.namelist()) + "\n".join(zf.namelist()).encode()
    text = allb.decode("utf-8", "replace") + "\n".join(paths) + "\n".join(msgs)
    for m in MARKERS + [str(env.key), str(env.data)]:
        assert m not in text, m
    assert "Фамилия1 И.О." in text and "+7 (000) 000-00-01" in text         # обезличено, а не вырезано молча
    assert not any(p.startswith("blobs/") or "/blobs/" in p for p in paths)
    assert {m for m in msgs if m and "<" not in m} <= {"Аудит: хранилище выгрузок TRTS", "Аудит: индекс", ""} | {
        m for m in msgs if m.startswith("Аудит: выгрузка X") or m.startswith("Аудит: сверка за ")}
    assert all(m.endswith("<audit-delivery@trts.invalid>") for m in msgs if "<" in m)


# ---------------------------------------------------------------- A36
def test_a36_damaged_copy_with_concurrent_items(zips, env):
    out, z = zips
    E = out["delivery"]["exports"]
    d = env.delivery()
    submit(d, z, "dl_failed.zip", "dl_cancelled.zip")
    d.process_once()
    base = export_base(env, E["failed"])
    good = env.files()[f"{base}/manifest.json"]
    env.tamper(f"{base}/manifest.json", good + b"\n", "порча копии")
    # одновременно: две позиции от двух клиентов и два обработчика (служба и команда администратора)
    other = env.delivery()
    th = [threading.Thread(target=lambda n=n: submit(d if n.endswith("v2.zip") else other, z, n)) for n in ("dl_a_v2.zip", "dl_batch_v1.zip")]
    for t in th:
        t.start()
    for t in th:
        t.join()
    doc = d.reconcile(DAY)
    assert [x["export_id"] for x in doc["damaged_copies"]] == [E["failed"]] and doc["damaged_copies"][0]["reason"] == "SHA-256 не совпадает"
    assert d.store.item(E["failed"])["state"] == "queued"
    results = []
    th = [threading.Thread(target=lambda x=x: results.extend(x.process_once())) for x in (d, other)]
    for t in th:
        t.start()
    for t in th:
        t.join()
    assert sorted(r["export_id"] for r in results) == sorted([E["failed"], E["a2"], E["p1"]]) and {r["state"] for r in results} == {"verified"}
    assert env.files()[f"{base}/manifest.json"] == good                         # копия восстановлена
    doc = d.reconcile(DAY)
    assert doc["damaged_copies"] == [] and doc["summary"]["delivered"] == 4 and doc["summary"]["missing"] == 0
    assert {r["export_id"] for r in env.records()} == {E["failed"], E["cancelled"], E["a2"], E["p1"]}       # исправные не потеряны
    rec = env.json("reconciliation/2026/12/17.json")
    assert rec["summary"] == doc["summary"] and rec["damaged_copies"] == []


def test_reconcile_classes_missing_expected_excluded(zips, env, monkeypatch):
    out, z = zips
    d = env.delivery()
    submit(d, z, "dl_failed.zip")
    d.process_once()
    old = "2026-01-15T08:00:00Z"                                  # давно: пакет так и не пришёл
    assert d.register({"run_id": "Rmissing01", "started_at": old, "entry": "single"})[0] == 200
    assert d.register({"run_id": "Rsynth0001", "started_at": old, "source_kind": "synthetic"})[0] == 200
    assert d.register({"run_id": "Rrecent001", "started_at": "2026-12-17T08:00:00Z"})[0] == 200
    assert d.register({"run_id": "bad id"})[0] == 400
    assert d.register({"run_id": "Rmissing01"})[1]["new"] is False
    doc = d.reconcile(date(2026, 1, 15))
    cls = {r["run_id"]: r["class"] for r in doc["runs"]}
    assert cls == {"Rmissing01": "missing", "Rsynth0001": "excluded"} and doc["summary"]["missing"] == 1
    assert next(r for r in doc["runs"] if r["run_id"] == "Rmissing01")["impact"]
    # «недавно начат» — относительно часа сверки, а не настоящих часов (иначе тест зависит от времени запуска)
    monkeypatch.setattr(AD.time, "time", lambda: datetime(2026, 12, 17, 8, 10, tzinfo=timezone.utc).timestamp())
    doc = d.reconcile(DAY)
    cls = {r["run_id"]: r["class"] for r in doc["runs"]}
    assert cls["Rrecent001"] == "expected" and doc["summary"]["delivered"] == 1
    assert "reconciliation/2026/01/15.json" in env.files()


# ---------------------------------------------------------------- A37
def test_a37_large_zip_partial_access(zips, env, monkeypatch):
    out, z = zips
    monkeypatch.setattr(AD, "PART_BYTES", 3000)                 # длинные JSONL — частями
    d = env.delivery(BAD_AUDIT_GIT_MAX=50_000)
    d.set_auditor_access("partial_access", "проверено владельцем: архивы больше порога не читаются")
    raw = (z / "full_external.zip").read_bytes()
    assert d.submit(raw, "full_external.zip")[0] == 202
    assert d.process_once()[0]["state"] == "verified"
    rec = env.records()[0]
    assert rec["archive_path"] is None and "порога" in rec["null_reasons"]["archive_path"]
    assert rec["access"] == "partial_access" and rec["unavailable"] == ["archive.zip (больше порога для Git)"]
    base = rec["delivery_path"].rsplit("/", 1)[0]
    dj = env.json(rec["delivery_path"])
    assert dj["archive"]["in_git"] is False and dj["archive"]["path"] is None and "run_id" in dj["archive"]["note"]
    assert "blobs/" in dj["excluded"]
    files = env.files()
    assert f"{base}/archive.zip" not in files and f"{base}/runs/{rec['run_id']}/run.json" in files      # читаемо без архива
    # части длинных журналов: склейка даёт исходный файл
    assert dj["parts"]
    with zipfile.ZipFile(z / "full_external.zip") as zf:
        for name, mp in dj["parts"].items():
            whole = b"".join(files[f"{base}/{p['path']}"] for p in mp["parts"])
            assert whole == zf.read(name) and sha(whole) == mp["whole_sha256"] and len(mp["parts"]) > 1
    latest = env.json("index/latest.json")
    assert latest["auditor_access"]["status"] == "partial_access"
    # контрольный архив — те же байты с сервера программы (по run_id)
    got = d.export_for_run(rec["run_id"])
    assert got and sha(got[0]) == sha(raw) == rec["archive_sha256"] and got[1] == f"TRTS_Audit_{rec['export_id']}.zip"
    assert d.export_for_run("Rnope00000") is None and d.export_for_run("../etc") is None
    with pytest.raises(ValueError):
        d.set_auditor_access("всё")
    # больше предела приёма — 413, ничего не сохраняется
    small = env.delivery(BAD_AUDIT_MAX_ZIP=1000)
    assert small.submit(raw)[0] == 413


def test_conflicting_resubmit_and_bad_input(zips, env):
    out, z = zips
    d = env.delivery()
    raw = (z / "dl_failed.zip").read_bytes()
    assert d.submit(raw)[0] == 202 and d.submit(raw)[0] == 200
    # тот же export_id, другое содержимое (подмена) — 409 либо 422 (не проходит проверку); перезаписи нет
    other = (z / "tamper_byte.zip").read_bytes()
    assert d.submit(other)[0] == 422
    assert d.submit(b"")[0] == 400 and d.submit(b"not a zip")[0] == 422
    assert len(d.store.items()) == 1 and d.store.item(out["delivery"]["exports"]["failed"])["sha256"] == sha(raw)


def test_cli(zips, env, capsys, monkeypatch):
    out, z = zips
    cfg_env = {"BAD_AUDIT_REPO": "owner/TRTS-audit-test", "BAD_AUDIT_REMOTE": f"file://{env.bare}", "BAD_AUDIT_DIR": str(env.data),
               "BAD_AUDIT_API": env.api}
    for k, v in cfg_env.items():
        monkeypatch.setenv(k, v)
    AD.reset(AD.Config()).submit((z / "dl_failed.zip").read_bytes())
    assert AD.main(["process"]) == 0
    capsys.readouterr()
    assert AD.main(["status"]) == 0
    assert json.loads(capsys.readouterr().out)["counts"]["verified"] == 1
    assert AD.main(["access-check"]) == 0
    assert AD.main(["auditor-access", "readable", "--note", "A38"]) == 0
    assert AD.Delivery(AD.Config()).status()["auditor_access"]["status"] == "readable"
    dest = env.tmp / "copy.zip"
    assert AD.main(["export", out["delivery"]["runs"]["failed"], "-o", str(dest)]) == 0
    assert dest.read_bytes() == (z / "dl_failed.zip").read_bytes()
    assert AD.main(["reconcile", "2026-12-17"]) == 0
    assert AD.main(["retry"]) == 0
    assert AD.main(["export", "Rnone00000", "-o", str(dest)]) == 1
    AD.reset(AD.Config({}))


# ---------------------------------------------------------------- HTTP
def test_http_endpoints(zips, env, monkeypatch):
    from bad_checker.web import auth
    from bad_checker.web.server import Handler
    out, z = zips
    monkeypatch.delenv("BAD_PASSWORD_HASH", raising=False)
    monkeypatch.delenv("BAD_AUDIT_PUBLIC", raising=False)
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}/api"

    def call(path, method="GET", data=None, headers=None, raw=False):
        req = urllib.request.Request(base + path, method=method, data=data if data is not None else (b"" if method == "POST" else None), headers=headers or {})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                body = r.read()
                return r.status, (body if raw else json.loads(body)), dict(r.headers)
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read()), dict(e.headers)
    try:
        # сайт без пароля: хранилище закрыто для всех посетителей
        AD.reset(env.cfg())
        assert call("/health")[1]["audit_delivery"] == {"enabled": False, "problem": __import__("bad_checker.web.server", fromlist=["x"]).AUDIT_NEEDS_AUTH}
        raw0 = (z / "dl_failed.zip").read_bytes()
        for path, method, data in (("/audit/deliver", "POST", raw0), ("/audit/register", "POST", b'{"run_id": "Rabcdef12"}'), ("/audit/status", "GET", None),
                                   ("/audit/export?run_id=Rabcdef12", "GET", None), ("/audit/retry", "POST", None)):
            assert call(path, method, data)[0] == 403, path
        assert AD.get().store.items() == []
        monkeypatch.setenv("BAD_AUDIT_PUBLIC", "1")                  # сервер только в своей сети — явно
        AD.reset(AD.Config({}))
        st, h, _ = call("/health")
        assert h["audit_delivery"]["enabled"] is False and "version" in h["app"] and "build" in h["app"]
        raw = (z / "dl_failed.zip").read_bytes()
        assert call("/audit/deliver", "POST", raw, {"Content-Type": "application/zip"})[0] == 503
        d = AD.reset(env.cfg())
        st, h, _ = call("/health")
        assert h["audit_delivery"]["enabled"] is True and h["audit_delivery"]["repo"] == "owner/TRTS-audit-test"
        st, body, _ = call("/audit/register", "POST", json.dumps({"run_id": "Rabcdef12", "started_at": "2026-12-17T08:00:00Z"}).encode())
        assert st == 200 and body["new"] is True
        assert call("/audit/register", "POST", b"[1]")[0] == 400 and call("/audit/register", "POST", b"{bad")[0] == 400
        assert call("/audit/register", "POST", b"x" * 5000)[0] == 400
        st, body, _ = call("/audit/deliver", "POST", raw, {"Content-Type": "application/zip", "X-Audit-Filename": "TRTS_Audit_test_1.zip"})
        assert st == 202 and body["state"] == "queued"
        assert call("/audit/deliver", "POST", raw)[0] == 200
        assert call("/audit/deliver", "POST", (z / "single_internal.zip").read_bytes())[0] == 422
        st, s, hd = call("/audit/status")
        assert st == 200 and s["counts"]["queued"] == 1 and hd.get("Cache-Control") == "no-store"
        d.process_once()
        rid = out["delivery"]["runs"]["failed"]
        st, arc, hd = call(f"/audit/export?run_id={rid}", raw=True)
        assert st == 200 and arc == raw and 'filename="TRTS_Audit_test_1.zip"' in hd["Content-Disposition"]
        assert call("/audit/export?run_id=Rnone00000")[0] == 404
        assert call("/audit/retry", "POST")[1] == {"requeued": 0}
        assert call("/audit/reconcile", "POST")[0] == 200
        assert call("/audit/nothing", "POST")[0] == 404
        st, body, _ = call("/audit/auditor-access", "POST", json.dumps({"status": "readable", "note": "A38: index/latest.json прочитан"}).encode())
        assert st == 200 and body["status"] == "readable" and call("/audit/status")[1]["auditor_access"]["status"] == "readable"
        assert call("/audit/auditor-access", "POST", b'{"status": "x"}')[0] == 400 and call("/audit/auditor-access", "POST", b"[]")[0] == 400
        # со входом по паролю: без входа — 401, а здоровье показывает только «включено»
        monkeypatch.setenv("BAD_PASSWORD_HASH", auth.hash_password("пароль-для-теста"))
        assert call("/audit/deliver", "POST", raw)[0] == 401 and call("/audit/status")[0] == 401
        assert call(f"/audit/export?run_id={rid}")[0] == 401
        assert call("/health")[1]["audit_delivery"] == {"enabled": True}
        assert call("/audit/retry", "POST", headers={"Origin": "https://evil.example"})[0] == 403
    finally:
        srv.shutdown()
        AD.reset(AD.Config({}))


def test_deploy_files_match_config(tmp_path):
    """Ключ хоста GitHub (отпечаток), дополнение к службе и Config согласованы."""
    import base64
    d = ROOT / "deploy" / "server"
    kh = [ln for ln in (d / "github_known_hosts").read_text().splitlines() if ln and not ln.startswith("#")]
    assert len(kh) == 1 and kh[0].startswith("github.com ssh-ed25519 ")
    fp = base64.b64encode(hashlib.sha256(base64.b64decode(kh[0].split()[2])).digest()).decode().rstrip("=")
    assert fp == "+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU"
    conf = (d / "bad-checker-audit.conf").read_text(encoding="utf-8")
    assert "LoadCredential=audit_deploy_key:/etc/bad-checker/audit_deploy_key" in conf and "Environment=BAD_AUDIT_DIR=/var/lib/bad-checker/audit" in conf
    c = AD.Config({"BAD_AUDIT_REPO": "owner/TRTS-audit-private", "CREDENTIALS_DIRECTORY": "/run/credentials/bad-checker.service"})
    assert c.enabled and c.remote == "git@github.com:owner/TRTS-audit-private.git"
    assert str(c.key) == "/run/credentials/bad-checker.service/audit_deploy_key" and c.known_hosts == d / "github_known_hosts"
    ssh = c.ssh_command()
    for opt in ("-F /dev/null", "IdentitiesOnly=yes", "BatchMode=yes", "StrictHostKeyChecking=yes", f"UserKnownHostsFile={d / 'github_known_hosts'}"):
        assert opt in ssh
    assert AD.Config({"BAD_AUDIT_REPO": "owner/r", "BAD_AUDIT_ENABLED": "0"}).enabled is False
    # ошибки git: сеть — повтор, отказ в доступе — блокировка; путь к ключу в сообщениях скрыт
    assert "***" in AD._scrub("ssh -i /run/credentials/x/audit_deploy_key failed") and "audit_deploy_key" not in AD._scrub("-i /k/audit_deploy_key")
