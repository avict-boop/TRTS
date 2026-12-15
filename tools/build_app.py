"""Собрать site/js/app.js из частей site/js/app/*.js (по порядку имён) и site/version.json.

Интерфейс приложения разбит на части по разделам: журнал и общее, распознавание и ИИ, оформление,
история и синхронизация, мастер, шаг «Текст», результат и проверка этикетки, отчёты, обновления, API для пакета.
Части — фрагменты одной функции (общие переменные мастера), поэтому в браузер отдаётся собранный app.js.
Править нужно части; tests/test_site.py проверяет, что app.js и version.json собраны из актуальных файлов.

Сборка (APP_BUILD) — отпечаток всех файлов сайта и справочников: он вписывается в app.js и в version.json.
Открытая страница сравнивает свой APP_BUILD с version.json на сервере — так видно, что вышла новая версия.

    python tools/build_app.py
"""
import hashlib
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SITE = ROOT / "site"
PARTS = SITE / "js" / "app"
OUT = SITE / "js" / "app.js"
VERSION = SITE / "version.json"
DATA = ROOT / "bad_checker" / "data"
HEAD = "/* Сгенерировано tools/build_app.py из site/js/app/*.js — не править вручную: правьте части. */\n"
BUILD_RE = re.compile(r'const APP_BUILD = "[^"]*";')
VERSION_RE = re.compile(r'const APP_VERSION = "([^"]+)";')


def _files():
    """Файлы, из которых состоит опубликованное приложение (кроме собираемых app.js и version.json)."""
    skip = {OUT, VERSION}
    site = [p for p in SITE.rglob("*") if p.is_file() and p not in skip
            and not any(part.startswith(".") or part == "__pycache__" for part in p.relative_to(SITE).parts)]
    return sorted(site) + sorted(DATA.glob("*.json"))


def build_id() -> str:
    """Отпечаток сборки: sha256 путей и содержимого (переводы строк приведены к \\n — одинаково на любой ОС)."""
    h = hashlib.sha256()
    for p in _files():
        h.update(p.relative_to(ROOT).as_posix().encode() + b"\0")
        h.update(p.read_bytes().replace(b"\r\n", b"\n") + b"\0")
    return h.hexdigest()[:12]


def app_version() -> str:
    return VERSION_RE.search((PARTS / "00-core.js").read_text(encoding="utf-8")).group(1)


def build() -> str:
    out = [HEAD]
    for p in sorted(PARTS.glob("*.js")):
        out.append(f"// ===== {p.name} =====\n")
        out.append(p.read_text(encoding="utf-8").rstrip("\n") + "\n")
    js = "".join(out)
    assert BUILD_RE.search(js), "в site/js/app/00-core.js нет const APP_BUILD"
    return BUILD_RE.sub(f'const APP_BUILD = "{build_id()}";', js, count=1)


def version_json() -> str:
    return json.dumps({"version": app_version(), "build": build_id()}, ensure_ascii=False) + "\n"


if __name__ == "__main__":
    OUT.write_text(build(), encoding="utf-8")
    VERSION.write_text(version_json(), encoding="utf-8")
    print(f"site/js/app.js: {len(list(PARTS.glob('*.js')))} частей; версия {app_version()}, сборка {build_id()}")
