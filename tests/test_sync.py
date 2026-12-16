"""Синхронизация истории между устройствами: хранилище сервера и клиент site/js/sync.js."""
import json
import shutil
import subprocess
import threading
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

import pytest

from bad_checker import sync_store
from bad_checker.web.server import Handler

ROOT = Path(__file__).parent.parent
SID = "a" * 64


@pytest.fixture
def api(tmp_path, monkeypatch):
    monkeypatch.setenv("BAD_SYNC_DIR", str(tmp_path))
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_address[1]}/api"
    srv.shutdown()


def test_store_versions(tmp_path, monkeypatch):
    monkeypatch.setenv("BAD_SYNC_DIR", str(tmp_path))
    data = {"v": 1, "iv": "x", "ct": "y"}
    assert sync_store.get(SID) is None
    assert sync_store.put(SID, {"rev": 0, "data": data}) == (200, {"rev": 1})
    status, cur = sync_store.put(SID, {"rev": 0, "data": data})          # устаревшая версия
    assert status == 409 and cur["rev"] == 1
    assert sync_store.put(SID, {"rev": 1, "data": data})[0] == 200
    for bad_id in ["../etc/passwd", "A" * 64, "a" * 63]:
        with pytest.raises(sync_store.SyncError):
            sync_store.get(bad_id)
    with pytest.raises(sync_store.SyncError):
        sync_store.put(SID, {"rev": 2, "data": {"plain": "текст"}})
    with pytest.raises(sync_store.SyncError):
        sync_store.put(SID, {"rev": 2, "data": {"iv": "x", "ct": "y" * 4_100_000}})


def test_two_devices_through_server(api):
    if not shutil.which("node"):
        pytest.skip("нет Node.js")
    res = subprocess.run(["node", str(ROOT / "tests" / "sync_runner.js"), api], capture_output=True, text=True, timeout=60)
    assert res.returncode == 0, res.stderr
    r = json.loads(res.stdout)
    assert r["validKey"]
    assert r["B_after_join"] == ["Гамма", "Бета", "Альфа"]
    assert r["A_after_delete"] == ["Гамма", "Альфа"]
    assert r["B_after_recheck"] == ["Бета", "Гамма", "Альфа"]
    assert r["other_key_empty"] == 0
    assert r["server_has_plaintext"] is False
    assert r["rev"] >= 3
    assert r["photo_roundtrip"] and r["photo_encrypted"] and r["photo_deleted"]
    assert r["photo_other_key"] is None                 # с другим ключом фото даже не находится


def test_store_files(tmp_path, monkeypatch):
    monkeypatch.setenv("BAD_SYNC_DIR", str(tmp_path))
    fid = "b" * 32
    assert sync_store.get_file(SID, fid) is None
    sync_store.put_file(SID, fid, b"\x01\x02")
    assert sync_store.get_file(SID, fid) == b"\x01\x02"
    sync_store.delete_file(SID, fid)
    assert sync_store.get_file(SID, fid) is None
    for bad in ["../x", "B" * 32, "b" * 31]:
        with pytest.raises(sync_store.SyncError):
            sync_store.put_file(SID, bad, b"x")
    with pytest.raises(sync_store.SyncError):
        sync_store.put_file("../" + SID, fid, b"x")
    with pytest.raises(sync_store.SyncError):
        sync_store.put_file(SID, fid, b"x" * (sync_store.MAX_FILE + 1))


def test_health_reports_facts_not_constants(api, tmp_path, monkeypatch):
    """/api/health: реестр — итог последнего обращения к порталу (None — не обращались), синхронизация — запись в каталог."""
    from bad_checker import registry
    monkeypatch.setattr(registry, "status", {"reachable": None, "checked_at": None, "error": None})
    h = json.loads(urllib.request.urlopen(api + "/health").read())
    assert h["registry"]["available"] is True and h["registry"]["reachable"] is None
    assert h["sync"] == {"available": True, "error": None}
    registry._mark(False, "timeout")
    h = json.loads(urllib.request.urlopen(api + "/health").read())
    assert h["registry"]["reachable"] is False and h["registry"]["error"] == "timeout"
    blocked = tmp_path / "file"
    blocked.write_text("x")
    monkeypatch.setenv("BAD_SYNC_DIR", str(blocked / "sub"))     # не каталог — хранить негде
    h = json.loads(urllib.request.urlopen(api + "/health").read())
    assert h["sync"]["available"] is False and h["sync"]["error"]


BIG_JS = r"""
// История как у пользователя: проверки «Просеив Ф» с длинным текстом, составом и протоколом (~25 КБ каждая).
const S = require(process.argv[1] + "/site/js/sync.js"), fs = require("fs"), base = process.argv[2];
const text = fs.readFileSync(process.argv[1] + "/tests/fixtures/proceive_ai.txt", "utf8");
const entry = (i) => ({ id: "h" + i, date: new Date(Date.UTC(2026, 11, 16, 0, i)).toISOString(), product: "«Просеив Ф»",
  verdict: "НЕ СООТВЕТСТВУЕТ", text: text + "\n" + i, comp: Array.from({ length: 40 }, (_, k) => ({ name: "Компонент " + k, raw: text.slice(k * 40, k * 40 + 90) })),
  snap: { findings: Array.from({ length: 30 }, (_, k) => ["warning", "code" + k, text.slice(k * 60, k * 60 + 150), "ТР ТС 022/2011, ст. 4.4"]) },
  thumb: "data:image/jpeg;base64," + Buffer.from(Array.from({ length: 4000 }, (_, k) => (k * 37 + i) % 256)).toString("base64") });
(async () => {
  const out = {}, key = S.newKey();
  const local = { entries: Array.from({ length: 50 }, (_, i) => entry(i)), deleted: {} };
  out.plainBytes = Buffer.byteLength(JSON.stringify(local));
  // крупный объект без сжатия (как в браузере без CompressionStream) — раньше падало на String.fromCharCode(...bytes)
  const v1 = await S.encrypt(key, local, { zip: false });
  out.v1 = { v: v1.v, len: v1.ct.length, same: JSON.stringify(await S.decrypt(key, v1)) === JSON.stringify(local) };
  const v2 = await S.encrypt(key, local);
  out.v2 = { v: v2.v, len: v2.ct.length, same: JSON.stringify(await S.decrypt(key, v2)) === JSON.stringify(local) };
  // два устройства через сервер: A записывает 50 проверок, B со своей проверкой получает все
  const A = await S.syncNow({ base, key, local });
  const B = await S.syncNow({ base, key, local: { entries: [entry(99)], deleted: {} } });
  out.A = { pushed: A.pushed, n: A.state.entries.length };
  out.B = { n: B.state.entries.length, first: B.state.entries[0].id, hasText: B.state.entries.every((e) => e.text.startsWith(text.slice(0, 50))) };
  // на сервере лежит сжатая и зашифрованная история
  const raw = JSON.parse(await (await fetch(`${base}/sync/${await S.idFor(key)}`)).text());
  out.stored = { v: raw.data.v, len: JSON.stringify(raw.data).length, plaintext: raw.data.ct.includes("Просеив") };
  process.stdout.write(JSON.stringify(out));
})().catch((e) => { console.error(e); process.exit(1); });
"""


def test_big_history_syncs(api):
    """Большая история (50 длинных проверок): шифруется без переполнения стека, сжимается, проходит через сервер."""
    if not shutil.which("node"):
        pytest.skip("нет Node.js")
    res = subprocess.run(["node", "-e", BIG_JS, str(ROOT), api], capture_output=True, text=True, timeout=120)
    assert res.returncode == 0, res.stderr
    r = json.loads(res.stdout)
    assert r["plainBytes"] > 1_000_000                         # больше прежнего предела сервера
    assert r["v1"]["v"] == 1 and r["v1"]["same"] and r["v1"]["len"] > 1_000_000
    assert r["v2"]["v"] == 2 and r["v2"]["same"] and r["v2"]["len"] < r["v1"]["len"] / 3
    assert r["A"] == {"pushed": True, "n": 50}
    assert r["B"]["n"] == 50 and r["B"]["first"] == "h99" and r["B"]["hasText"]
    assert r["stored"]["v"] == 2 and r["stored"]["len"] < 1_000_000 and not r["stored"]["plaintext"]
