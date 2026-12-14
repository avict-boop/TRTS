"""Политика безопасности сайта (Content-Security-Policy): без встроенных скриптов и eval, адрес своего Worker — в connect-src."""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import build_site  # noqa: E402

HTML = (ROOT / "site" / "index.html").read_text(encoding="utf-8")


def _policy(html=HTML):
    m = re.search(r'<meta http-equiv="Content-Security-Policy" content="([^"]+)"', html)
    assert m, "нет CSP"
    return {d.split()[0]: d.split()[1:] for d in (x.strip() for x in m.group(1).split(";")) if d}


def test_policy_strict():
    p = _policy()
    for d in ("script-src", "style-src", "default-src"):
        assert "'unsafe-inline'" not in p[d] and "'unsafe-eval'" not in p[d], d
    assert p["object-src"] == ["'none'"] and p["base-uri"] == ["'none'"]
    assert "https://openrouter.ai" in p["connect-src"]


def test_no_inline_code():
    assert not re.search(r"<script(?![^>]*\bsrc=)[^>]*>", HTML), "встроенный <script> заблокирует CSP"
    assert not re.search(r"\son[a-z]+=", HTML), "обработчики on…= заблокирует CSP"
    assert not re.search(r'\sstyle="', HTML), "атрибут style= заблокирует CSP"


def test_custom_backend_allowed(tmp_path):
    (tmp_path / "index.html").write_text(HTML, encoding="utf-8")
    build_site.allow_backend(tmp_path, "https://bad.example.org/api")
    assert "https://bad.example.org" in _policy((tmp_path / "index.html").read_text(encoding="utf-8"))["connect-src"]
    (tmp_path / "index.html").write_text(HTML, encoding="utf-8")
    build_site.allow_backend(tmp_path, "https://bad-checker.me.workers.dev")
    build_site.allow_backend(tmp_path, "")
    assert (tmp_path / "index.html").read_text(encoding="utf-8") == HTML
