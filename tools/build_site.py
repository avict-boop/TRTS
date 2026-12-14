"""Собрать статический сайт для GitHub Pages (или любого хостинга) в папку _site/.

    python tools/build_site.py [папка_назначения]

Копирует site/ и добавляет справочники из bad_checker/data/ — единственного источника данных.
"""
import json
import shutil
import sys
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent.parent


def build(dest: Path) -> Path:
    if dest.exists():
        shutil.rmtree(dest)
    # части интерфейса (site/js/app/*.js) уже собраны в js/app.js (tools/build_app.py) — на сайт не нужны
    shutil.copytree(ROOT / "site", dest, ignore=lambda d, names: ["app"] if Path(d) == ROOT / "site" / "js" else [])
    (dest / "data").mkdir(exist_ok=True)
    for f in (ROOT / "bad_checker" / "data").glob("*.json"):
        shutil.copy2(f, dest / "data" / f.name)
    allow_backend(dest)
    (dest / ".nojekyll").touch()
    return dest


def allow_backend(dest: Path, url: str | None = None) -> None:
    """Свой адрес Worker (rules.json → backend.url) не на *.workers.dev — добавить в connect-src политики безопасности."""
    if url is None:
        url = (json.loads((ROOT / "bad_checker" / "data" / "rules.json").read_text(encoding="utf-8")).get("backend") or {}).get("url") or ""
    parts = urlsplit(url)
    if parts.scheme != "https" or not parts.hostname or parts.hostname.endswith(".workers.dev"):
        return
    page = dest / "index.html"
    html = page.read_text(encoding="utf-8")
    marker = "connect-src 'self'"
    assert marker in html, "в index.html нет connect-src"
    page.write_text(html.replace(marker, f"{marker} https://{parts.netloc}", 1), encoding="utf-8")


if __name__ == "__main__":
    out = build(Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "_site")
    print(f"Сайт собран: {out}")
