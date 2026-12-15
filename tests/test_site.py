import re
import json
import threading
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

import pytest

from bad_checker.web.server import Handler

ROOT = Path(__file__).parent.parent
SITE = ROOT / "site"


@pytest.fixture(scope="module")
def server():
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()


def get(url):
    try:
        with urllib.request.urlopen(url) as r:
            return r.status, r.headers.get("Content-Type"), r.read()
    except urllib.error.HTTPError as e:
        return e.code, None, b""


@pytest.mark.parametrize("path,ctype", [
    ("/", "text/html"), ("/js/engine.js", "text/javascript"), ("/data/rules.json", "application/json"),
    ("/manifest.webmanifest", "application/manifest+json"), ("/icons/icon-192.png", "image/png"),
])
def test_static_files(server, path, ctype):
    status, ct, _ = get(server + path)
    assert status == 200 and ct.startswith(ctype)


@pytest.mark.parametrize("path", ["/../README.md", "/data/../analyzer.py", "/%2e%2e/README.md", "/nope.html"])
def test_no_path_traversal(server, path):
    req = urllib.request.Request(server + path)
    try:
        urllib.request.urlopen(req)
        raise AssertionError("должно быть 404")
    except urllib.error.HTTPError as e:
        assert e.code == 404


def test_api_analyze(server):
    body = json.dumps({"composition_text": "Цинк 10 мг", "units_per_day": 3}).encode()
    req = urllib.request.Request(server + "/api/analyze", data=body, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req) as r:
        res = json.loads(r.read())
    assert res["nutrients"][0]["ratio_upper"] == 1.2


def test_build_site(tmp_path):
    import importlib.util
    spec = importlib.util.spec_from_file_location("build_site", ROOT / "tools" / "build_site.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    out = mod.build(tmp_path / "_site")
    for f in ["index.html", "js/engine.js", "js/app.js", "sw.js", "data/nutrients.json", "data/rules.json", ".nojekyll"]:
        assert (out / f).exists(), f


def test_service_worker_caches_existing_files():
    import re
    sw = (ROOT / "site" / "sw.js").read_text(encoding="utf-8")
    shell = re.search(r"SHELL = \[(.*?)\]", sw, re.S).group(1)
    for f in re.findall(r'"([^"]+)"', shell):
        if f in ("./",):
            continue
        base = ROOT / "bad_checker" if f.startswith("data/") else ROOT / "site"
        assert (base / f).exists(), f


def test_api_debug_log(server):
    body = json.dumps({"composition_text": "Состав:\nЦинк 10 мг\nЭфедра 5 мг", "debug": True}).encode()
    req = urllib.request.Request(server + "/api/analyze", data=body, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req) as r:
        res = json.loads(r.read())
    log = "\n".join(res["debug_log"])
    for expected in ("Блок состава", "компонент: «Цинк»", "нормируемое вещество: zinc", "ЗАПРЕЩЁННЫЙ", "Итог:"):
        assert expected in log, expected


def test_cli_debug_flag(tmp_path, capsys):
    from bad_checker.cli import main
    f = tmp_path / "label.txt"
    f.write_text("Состав:\nВитамин C 1000 мг", encoding="utf-8")
    log_file = tmp_path / "debug.log"
    code = main([str(f), "--debug", "--log-file", str(log_file)])
    assert code == 2
    text = log_file.read_text(encoding="utf-8")
    assert "vit_c" in text and "1000 мг" in text and "Итог: НЕ СООТВЕТСТВУЕТ" in text


def test_app_js_uses_existing_data_fields():
    """app.js обращается к полям справочников (additives.permitted и т. п.) — они должны существовать.

    Регрессия: после перестройки additives.json строка журнала читала additives.items и ломала загрузку.
    """
    import re
    app = (ROOT / "site" / "js" / "app.js").read_text(encoding="utf-8")
    data = {n: json.loads((ROOT / "bad_checker" / "data" / f"{n}.json").read_text(encoding="utf-8"))
            for n in ("prohibited", "nutrients", "additives", "rules", "special")}
    for name, field in set(re.findall(r"(?<![/\w.])(prohibited|nutrients|additives|rules|special)\.(\w+)", app)):
        if field == "json":            # имя файла в комментарии или пути, а не поле
            continue
        assert field in data[name], f"app.js: {name}.{field} — такого поля нет в {name}.json"


def test_report_export_assets():
    """Отчёт в PDF и Word: модуль экспорта подключён, библиотеки лежат локально и кэшируются."""
    index = (SITE / "index.html").read_text(encoding="utf-8")
    assert 'src="js/export.js"' in index and index.index("js/export.js") < index.index("js/app.js")
    exp = (SITE / "js" / "export.js").read_text(encoding="utf-8")
    for f in re.findall(r'load\("(js/vendor/[^"]+)"\)', exp):
        assert (SITE / f).is_file(), f
    assert "js/export.js" in (SITE / "sw.js").read_text(encoding="utf-8")
    app = (SITE / "js" / "app.js").read_text(encoding="utf-8")
    assert 'exportReport("pdf")' in app and 'exportReport("docx")' in app


def test_app_js_built_from_parts():
    """site/js/app.js собран из частей site/js/app/*.js (python tools/build_app.py)."""
    import importlib.util
    spec = importlib.util.spec_from_file_location("build_app", ROOT / "tools" / "build_app.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    assert (ROOT / "site" / "js" / "app.js").read_text(encoding="utf-8") == mod.build(), "запустите python tools/build_app.py"
    assert (ROOT / "site" / "version.json").read_text(encoding="utf-8") == mod.version_json(), "запустите python tools/build_app.py"


def test_version_and_update_check():
    """Сборка в app.js совпадает с version.json; страница сверяет их и умеет заново скачать файлы через service worker."""
    v = json.loads((SITE / "version.json").read_text(encoding="utf-8"))
    app = (SITE / "js" / "app.js").read_text(encoding="utf-8")
    assert re.search(r'const APP_BUILD = "([0-9a-f]{12})";', app).group(1) == v["build"]
    assert f'const APP_VERSION = "{v["version"]}";' in app
    assert 'fetch("version.json", { cache: "no-store" })' in app and 'postMessage({ type: "refresh" }' in app
    sw = (SITE / "sw.js").read_text(encoding="utf-8")
    assert 'e.data.type !== "refresh"' in sw and 'cache: "reload"' in sw and "SHELL.map(fresh)" in sw
    index = (SITE / "index.html").read_text(encoding="utf-8")
    for i in ("upd-check", "upd-apply", "upd-status", "upd-banner-go", "upd-banner-close", "upd-token"):
        assert f'id="{i}"' in index, i


def test_head_requests(server):
    """HEAD — заголовки как у GET, без тела (раньше — 501)."""
    for path, ctype in (("/", "text/html"), ("/version.json", "application/json"), ("/js/app.js", "text/javascript")):
        with urllib.request.urlopen(urllib.request.Request(server + path, method="HEAD")) as r:
            get_len = len(urllib.request.urlopen(server + path).read())
            assert r.status == 200 and r.headers["Content-Type"].startswith(ctype), path
            assert int(r.headers["Content-Length"]) == get_len and r.read() == b"", path
    with pytest.raises(urllib.error.HTTPError) as e:
        urllib.request.urlopen(urllib.request.Request(server + "/no-such-file.js", method="HEAD"))
    assert e.value.code == 404
