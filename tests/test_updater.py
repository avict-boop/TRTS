"""Обновление программы на своём сервере: проверка версии в репозитории, запрос установки, скрипт установки с откатом."""
import json
import os
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

import pytest

from bad_checker import updater
from bad_checker.web.server import Handler

ROOT = Path(__file__).parent.parent
SCRIPT = ROOT / "deploy" / "server" / "update.sh"
pytestmark = pytest.mark.skipif(not shutil.which("git"), reason="нужен git")

SERVER_OK = "def ok():\n    return 1\n"


def git(cwd, *args):
    env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t",
           "GIT_COMMITTER_EMAIL": "t@t", "GIT_CONFIG_NOSYSTEM": "1", "HOME": str(cwd)}
    return subprocess.run(["git", "-C", str(cwd), *args], check=True, capture_output=True, text=True, env=env).stdout.strip()


def commit(work, files, msg):
    for name, text in files.items():
        p = work / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")
    git(work, "add", "-A")
    git(work, "commit", "-q", "-m", msg)
    git(work, "push", "-q", "origin", "HEAD:main")
    return git(work, "rev-parse", "HEAD")


@pytest.fixture
def repo(tmp_path, monkeypatch):
    """Репозиторий «GitHub» (голый), рабочая копия разработчика и установленная программа (неглубокий клон)."""
    origin, work, app = tmp_path / "origin.git", tmp_path / "work", tmp_path / "app"
    subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(origin)], check=True)
    subprocess.run(["git", "clone", "-q", str(origin), str(work)], check=True, capture_output=True)
    git(work, "checkout", "-q", "-b", "main")
    first = commit(work, {"bad_checker/__init__.py": "", "bad_checker/web/__init__.py": "",
                          "bad_checker/web/server.py": SERVER_OK, "requirements.txt": "pillow\n",
                          "deploy/server/update.sh": "#!/bin/bash\n"}, "Первая версия")
    subprocess.run(["git", "clone", "-q", "--depth", "1", f"file://{origin}", str(app)], check=True, capture_output=True)
    monkeypatch.setenv("BAD_APP_DIR", str(app))
    monkeypatch.delenv("BAD_UPDATE_DIR", raising=False)
    monkeypatch.delenv("BAD_UPDATE_TOKEN", raising=False)
    updater._cache.clear()
    return {"origin": origin, "work": work, "app": app, "first": first, "tmp": tmp_path}


def test_installed_and_check(repo):
    cur = updater.installed()
    assert cur["commit"] == repo["first"] and cur["branch"] == "main" and cur["subject"] == "Первая версия"
    assert updater.health() == {"check": True, "apply": False, "token_required": False}
    res = updater.check()
    assert res["available"] is False and res["error"] is None and res["latest"]["commit"] == repo["first"]
    new = commit(repo["work"], {"a.txt": "1"}, "Новая функция")
    assert updater.check()["available"] is False, "результат проверки хранится CHECK_TTL секунд"
    res = updater.check(force=True)
    assert res["available"] is True and res["latest"]["commit"] == new and res["current"]["commit"] == repo["first"]


def test_check_without_git_checkout(tmp_path, monkeypatch):
    monkeypatch.setenv("BAD_APP_DIR", str(tmp_path))
    assert updater.installed() is None
    assert updater.health()["check"] is False
    res = updater.check()
    assert res["available"] is None and "не из git" in res["error"]


def test_check_unreachable_remote(repo):
    git(repo["app"], "remote", "set-url", "origin", str(repo["tmp"] / "нет-такого.git"))
    res = updater.check(force=True)
    assert res["available"] is None and res["error"].startswith("git ls-remote")


def test_github_repo_names():
    assert updater._github_repo("https://github.com/avict-boop/TRTS.git") == "avict-boop/TRTS"
    assert updater._github_repo("https://github.com/avict-boop/TRTS") == "avict-boop/TRTS"
    assert updater._github_repo("git@github.com:o/r.git") == "o/r"
    assert updater._github_repo("https://gitlab.com/o/r.git") is None


def test_request_and_status(repo, monkeypatch):
    with pytest.raises(updater.UpdateError) as e:
        updater.request()
    assert e.value.status == 501
    state = repo["tmp"] / "state"
    monkeypatch.setenv("BAD_UPDATE_DIR", str(state))
    assert updater.health()["apply"] is True and updater.status() == {"state": "idle"}
    assert updater.request()["state"] == "uptodate"                     # новой версии нет — запрос не пишется
    assert not (state / updater.REQUEST_FILE).exists()
    new = commit(repo["work"], {"a.txt": "1"}, "Новая функция")
    res = updater.request()
    assert res["state"] == "queued" and res["target"] == new and res["from"] == repo["first"]
    assert json.loads((state / updater.REQUEST_FILE).read_text())["target"] == new
    st = updater.status()
    assert st["state"] == "queued" and st["target"] == new
    with pytest.raises(updater.UpdateError) as e:
        updater.request()
    assert e.value.status == 409                                          # уже в очереди
    # служба обновления взяла запрос: статус из файла службы
    (state / updater.STATUS_FILE).write_text(json.dumps({"state": "running", "started_at": time.time() + 1,
                                                         "message": "самопроверка"}))
    assert updater.status()["state"] == "running" and updater.status()["message"] == "самопроверка"
    with pytest.raises(updater.UpdateError) as e:
        updater.request()
    assert e.value.status == 409
    (state / updater.STATUS_FILE).write_text(json.dumps({"state": "done", "started_at": time.time() + 1}))
    with pytest.raises(updater.UpdateError) as e:
        updater.request()
    assert e.value.status == 429                                          # не чаще раза в 30 секунд


@pytest.mark.skipif(os.geteuid() == 0, reason="root пишет в любой файл")
def test_request_replaces_foreign_file(repo, monkeypatch):
    """Файл запроса без права записи (оставлен root) — заменяется: каталог состояния принадлежит веб-серверу."""
    state = repo["tmp"] / "state"
    state.mkdir()
    (state / updater.REQUEST_FILE).write_text(json.dumps({"requested_at": 1}))
    (state / updater.REQUEST_FILE).chmod(0o444)
    monkeypatch.setenv("BAD_UPDATE_DIR", str(state))
    commit(repo["work"], {"a.txt": "1"}, "Новая функция")
    assert updater.request()["state"] == "queued"
    assert json.loads((state / updater.REQUEST_FILE).read_text())["requested_at"] > 1


def test_queue_timeout(repo, monkeypatch):
    state = repo["tmp"] / "state"
    state.mkdir()
    monkeypatch.setenv("BAD_UPDATE_DIR", str(state))
    (state / updater.REQUEST_FILE).write_text(json.dumps({"requested_at": time.time() - updater.QUEUE_TIMEOUT - 5}))
    st = updater.status()
    assert st["state"] == "failed" and "bad-checker-update.path" in st["message"]


def test_request_token(repo, monkeypatch):
    monkeypatch.setenv("BAD_UPDATE_DIR", str(repo["tmp"] / "state"))
    monkeypatch.setenv("BAD_UPDATE_TOKEN", "секрет-1")
    assert updater.health()["token_required"] is True
    commit(repo["work"], {"a.txt": "1"}, "Новая функция")
    for bad in ("", "секрет-2"):
        with pytest.raises(updater.UpdateError) as e:
            updater.request(bad)
        assert e.value.status == 403
    assert updater.request("секрет-1")["state"] == "queued"


def test_http_endpoints(repo, monkeypatch):
    monkeypatch.setenv("BAD_UPDATE_DIR", str(repo["tmp"] / "state"))
    monkeypatch.setenv("BAD_SYNC_DIR", str(repo["tmp"] / "sync"))
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}/api"

    def call(path, method="GET", headers=None):
        req = urllib.request.Request(base + path, method=method, data=b"" if method == "POST" else None, headers=headers or {})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())
    try:
        assert call("/health")[1]["update"] == {"check": True, "apply": True, "token_required": False}
        status, res = call("/update")
        assert status == 200 and res["available"] is False and res["current"]["commit"] == repo["first"]
        new = commit(repo["work"], {"a.txt": "1"}, "Новая функция")
        status, res = call("/update?force=1")
        assert res["available"] is True and res["latest"]["commit"] == new
        status, res = call("/update", "POST")
        assert status == 202 and res["state"] == "queued"
        status, res = call("/update/status")
        assert status == 200 and res["status"]["state"] == "queued" and res["current"]["commit"] == repo["first"]
        assert call("/update", "POST")[0] == 409
        monkeypatch.setenv("BAD_UPDATE_TOKEN", "пароль 100%")
        status, res = call("/update", "POST", {"X-Update-Token": "y"})
        assert status == 403 and "пароль" in res["error"]
        # страница передаёт пароль в кодировке URL (encodeURIComponent): кириллица и «%» — без потерь
        status, res = call("/update", "POST", {"X-Update-Token": urllib.parse.quote("пароль 100%")})
        assert status == 409, res                                          # пароль принят; обновление уже в очереди
    finally:
        srv.shutdown()


# ---------- скрипт установки deploy/server/update.sh -------------------------------------------------
needs_bash = pytest.mark.skipif(not (shutil.which("bash") and shutil.which("flock")), reason="нужны bash и flock")


@pytest.fixture
def run_update(repo):
    """Запуск update.sh над установленной программой: свой «venv», перезапуск и pip — записывают отметки."""
    venv, state = repo["tmp"] / "venv", repo["tmp"] / "state"
    (venv / "bin").mkdir(parents=True)
    (venv / "bin" / "python").symlink_to(sys.executable)
    pip = venv / "bin" / "pip"
    pip.write_text(f"#!/bin/sh\necho \"$@\" >> {repo['tmp'] / 'pip-calls'}\n")
    pip.chmod(0o755)

    def run(**env):
        e = {**os.environ, "BAD_APP_DIR": str(repo["app"]), "BAD_VENV": str(venv), "BAD_UPDATE_DIR": str(state),
             "BAD_RESTART_CMD": f"echo restart >> {repo['tmp'] / 'restarts'}", "BAD_HEALTH_URL": "",
             "BAD_HELPER_DEST": "", "BAD_SELFTEST": "true", "BAD_PYTHON": sys.executable,
             "GIT_CONFIG_NOSYSTEM": "1", **env}
        r = subprocess.run(["bash", str(SCRIPT)], capture_output=True, text=True, env=e, timeout=120)
        st = json.loads((state / "update-status.json").read_text(encoding="utf-8"))
        return r, st
    repo["restarts"] = lambda: (repo["tmp"] / "restarts").read_text().count("restart") if (repo["tmp"] / "restarts").exists() else 0
    repo["pip"] = lambda: (repo["tmp"] / "pip-calls").read_text() if (repo["tmp"] / "pip-calls").exists() else ""
    repo["head"] = lambda: git(repo["app"], "rev-parse", "HEAD")
    return run


@needs_bash
def test_update_script_uptodate(repo, run_update):
    r, st = run_update()
    assert r.returncode == 0, r.stdout + r.stderr
    assert st["state"] == "uptodate" and repo["restarts"]() == 0 and repo["head"]() == repo["first"]


@needs_bash
def test_update_script_installs_and_restarts(repo, run_update, monkeypatch):
    commit(repo["work"], {"a.txt": "1"}, "Вторая")
    new = commit(repo["work"], {"requirements.txt": "pillow\npytesseract\n"}, "Третья: новый пакет")
    r, st = run_update()
    assert r.returncode == 0, r.stdout + r.stderr
    assert st["state"] == "done" and st["from"] == repo["first"] and st["to"] == new and st["finished_at"] >= st["started_at"]
    assert repo["head"]() == new and repo["restarts"]() == 1
    assert "-r" in repo["pip"]() and "requirements.txt" in repo["pip"](), "requirements.txt изменился — pip install"
    assert "Третья: новый пакет" in r.stdout
    monkeypatch.setenv("BAD_UPDATE_DIR", str(repo["tmp"] / "state"))
    assert updater.status()["state"] == "done", "веб-сервер читает итог службы обновления"


@needs_bash
def test_update_script_rolls_back_broken_version(repo, run_update):
    commit(repo["work"], {"bad_checker/web/server.py": "def broken(:\n"}, "Сломанная версия")
    r, st = run_update(BAD_SELFTEST="true")
    assert r.returncode == 1
    assert st["state"] == "failed" and "самопроверку" in st["message"] and st["log"]
    assert repo["head"]() == repo["first"] and repo["restarts"]() == 0
    assert (repo["app"] / "bad_checker" / "web" / "server.py").read_text() == SERVER_OK


@needs_bash
def test_update_script_selftest_failure(repo, run_update):
    commit(repo["work"], {"a.txt": "2"}, "Версия с ошибкой анализа")
    r, st = run_update(BAD_SELFTEST="false")
    assert st["state"] == "failed" and repo["head"]() == repo["first"] and repo["restarts"]() == 0


@needs_bash
def test_update_script_restart_failure(repo, run_update):
    commit(repo["work"], {"a.txt": "3"}, "Не запускается")
    r, st = run_update(BAD_RESTART_CMD=f"echo restart >> {repo['tmp'] / 'restarts'}; test $(git -c safe.directory='*' -C {repo['app']} rev-parse HEAD) = {repo['first']}")
    assert st["state"] == "failed" and "не запустилась" in st["message"]
    assert repo["head"]() == repo["first"] and repo["restarts"]() == 2, "новая версия, затем снова прежняя"


@needs_bash
def test_update_script_refuses_local_changes(repo, run_update):
    commit(repo["work"], {"a.txt": "4"}, "Новая")
    (repo["app"] / "bad_checker" / "web" / "server.py").write_text("# правка на сервере\n")
    r, st = run_update()
    assert st["state"] == "failed" and "изменённые вручную" in st["message"]
    assert repo["head"]() == repo["first"]


@needs_bash
def test_update_script_default_selftest(repo, run_update):
    """Самопроверка по умолчанию: пример с нарушениями — «НЕ СООТВЕТСТВУЕТ» (код 2); в учебном репозитории примера нет."""
    commit(repo["work"], {"a.txt": "5"}, "Новая")
    r, st = run_update(BAD_SELFTEST="")
    assert st["state"] == "failed" and repo["head"]() == repo["first"]
    assert "examples/fatburner_bad.txt" in r.stdout, "по умолчанию — проверка примера с нарушениями"


@needs_bash
def test_update_script_replaces_itself(repo, run_update):
    dest = repo["tmp"] / "bin" / "bad-checker-update"
    dest.parent.mkdir()
    dest.write_text("старый\n")
    new_script = "#!/bin/bash\necho новый\n"
    commit(repo["work"], {"deploy/server/update.sh": new_script}, "Новый скрипт обновления")
    r, st = run_update(BAD_HELPER_DEST=str(dest))
    assert st["state"] == "done" and dest.read_text() == new_script and os.access(dest, os.X_OK)


def test_units_match_script():
    """Юниты systemd и скрипт согласованы: пути, файл запроса, переменные."""
    d = ROOT / "deploy" / "server"
    svc, upd, path = ((d / n).read_text(encoding="utf-8") for n in ("bad-checker.service", "bad-checker-update.service", "bad-checker-update.path"))
    assert "Environment=BAD_UPDATE_DIR=/var/lib/bad-checker" in svc and "StateDirectory=bad-checker" in svc
    assert f"PathChanged=/var/lib/bad-checker/{updater.REQUEST_FILE}" in path and "Unit=bad-checker-update.service" in path
    assert "ExecStart=/usr/local/sbin/bad-checker-update" in upd and "Type=oneshot" in upd
    script = SCRIPT.read_text(encoding="utf-8")
    assert updater.STATUS_FILE in script and os.access(SCRIPT, os.X_OK)
