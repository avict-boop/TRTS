"""Цветовые схемы: контраст по WCAG в светлой и тёмной теме, собранный CSS совпадает с источником."""
import importlib.util
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("palettes", ROOT / "tools" / "palettes.py")
pal = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pal)


def lum(h):
    c = [int(h.lstrip("#")[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    c = [x / 12.92 if x <= 0.03928 else ((x + 0.055) / 1.055) ** 2.4 for x in c]
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]


def contrast(a, b):
    a, b = lum(a), lum(b)
    return (max(a, b) + 0.05) / (min(a, b) + 0.05)


# (цвет, фон, минимум): текст — 4.5 (AA), основной текст — 7 (AAA), границы полей — 3
PAIRS = [("text", "bg", 7), ("text", "surface", 7), ("muted", "surface", 4.5), ("muted", "bg", 4.5), ("muted", "surface_2", 4.5),
         ("accent", "surface", 4.5), ("accent", "bg", 4.5), ("accent_ink", "accent", 4.5), ("accent", "accent_soft", 4.5),
         ("crit", "crit_bg", 4.5), ("warn", "warn_bg", 4.5), ("ok", "ok_bg", 4.5), ("info", "info_bg", 4.5),
         ("crit", "surface", 4.5), ("warn", "surface", 4.5), ("ok", "surface", 4.5), ("info", "surface", 4.5), ("surface", "crit", 4.5),
         ("ctl_line", "surface", 3), ("ctl_line", "surface_2", 3)]


@pytest.mark.parametrize("key", list(pal.PALETTES))
@pytest.mark.parametrize("mode", ["light", "dark"])
def test_contrast(key, mode):
    t = pal.tokens(key, mode)
    bad = [f"{a} на {b}: {contrast(t[a], t[b]):.2f} < {need}" for a, b, need in PAIRS if contrast(t[a], t[b]) < need]
    assert not bad, f"{key}/{mode}: " + "; ".join(bad)


def test_css_up_to_date():
    assert (ROOT / "site" / "css" / "palettes.css").read_text(encoding="utf-8") == pal.build(), "запустите python tools/palettes.py"


def test_settings_lists_all_palettes():
    html = (ROOT / "site" / "index.html").read_text(encoding="utf-8")
    for key in pal.PALETTES:
        assert f'value="{key}"' in html, key
