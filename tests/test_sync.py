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
        sync_store.put(SID, {"rev": 2, "data": {"iv": "x", "ct": "y" * 1_100_000}})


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
