"""Собрать site/js/app.js из частей site/js/app/*.js (по порядку имён).

Интерфейс приложения разбит на части по разделам: журнал и общее, распознавание и ИИ, оформление,
история и синхронизация, мастер, шаг «Текст», результат и проверка этикетки, отчёты, API для пакета.
Части — фрагменты одной функции (общие переменные мастера), поэтому в браузер отдаётся собранный app.js.
Править нужно части; tests/test_site.py проверяет, что app.js собран из актуальных частей.

    python tools/build_app.py
"""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PARTS = ROOT / "site" / "js" / "app"
OUT = ROOT / "site" / "js" / "app.js"
HEAD = "/* Сгенерировано tools/build_app.py из site/js/app/*.js — не править вручную: правьте части. */\n"


def build() -> str:
    out = [HEAD]
    for p in sorted(PARTS.glob("*.js")):
        out.append(f"// ===== {p.name} =====\n")
        out.append(p.read_text(encoding="utf-8").rstrip("\n") + "\n")
    return "".join(out)


if __name__ == "__main__":
    OUT.write_text(build(), encoding="utf-8")
    print(f"site/js/app.js: {len(list(PARTS.glob('*.js')))} частей")
