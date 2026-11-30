"""Исправленный текст этикетки (site/js/labelfix.js) по результатам проверки этикетки движка."""
import json
import shutil
import subprocess
from pathlib import Path

import pytest

from bad_checker import analyze
from bad_checker.parser import product_from_text

ROOT = Path(__file__).parent.parent
NODE = shutil.which("node")

LABEL = ("Магний B6 Форте\nБАД к пище.\nСостав: магния цитрат, ксилит, аспартам (E951), краситель тартразин E102, витамин C.\n"
         "Рекомендации по применению: взрослым по 1 таблетке 1 раз в день.\nХранить в сухом месте при температуре не выше 25 °C.")


def build(text, items, typos=()):
    js = ("const F = require(process.argv[1]); const a = JSON.parse(require('fs').readFileSync(0, 'utf8'));"
          "process.stdout.write(JSON.stringify(F.build(a.text, a.items, { typos: a.typos })));")
    out = subprocess.run([NODE, "-e", js, str(ROOT / "site" / "js" / "labelfix.js")], capture_output=True, text=True, check=True,
                         input=json.dumps({"text": text, "items": items, "typos": list(typos)}))
    return json.loads(out.stdout)


@pytest.mark.skipif(NODE is None, reason="Node.js не установлен")
def test_fixed_label_text():
    p = product_from_text(LABEL, name="Магний B6 Форте")
    r = analyze(p)
    fx = build(LABEL, r.label_checks, [{"wrong": "сухом", "right": "сухом, защищённом от света"}])
    plain = fx["plain"]
    lines = plain.split("\n")
    # «БАД к пище» → полное название без повтора «к пище»; «Не является лекарством» — сразу после
    assert lines[1] == "Биологически активная добавка к пище." and lines[2] == "Не является лекарством.", lines[:4]
    # предупреждения — сразу после состава, каждая фраза один раз
    comp = next(i for i, l in enumerate(lines) if l.startswith("Состав:"))
    after = "\n".join(lines[comp + 1: comp + 6])
    assert "Содержит источник фенилаланина." in after and "активность и внимание детей" in after
    assert plain.count("Содержит подсластитель (подсластители).") == 1
    assert "слабительное действие" in after
    # опечатка от ИИ и недостающие сведения в конце
    assert "в сухом, защищённом от света месте" in plain
    assert "Противопоказания:" in plain and "Свидетельство о государственной регистрации" in plain
    # что вставить нельзя — «исправить вручную»: нет функции у E951, B6 из названия нет в составе
    manual = {m["title"] for m in fx["manual"]}
    assert "Технологическая функция пищевых добавок" in manual and "Компоненты из наименования есть в составе" in manual
    assert any(s["t"] == "del" and s["s"] == "БАД к пище" for s in fx["segments"])
    # исходный текст не теряется
    assert "Состав: магния цитрат, ксилит, аспартам (E951), краситель тартразин E102, витамин C." in plain


@pytest.mark.skipif(NODE is None, reason="Node.js не установлен")
def test_nothing_to_fix():
    assert build("Текст", [])["edits"] == 0


@pytest.mark.skipif(NODE is None, reason="Node.js не установлен")
def test_bad_abbrev_only_at_line_start():
    """«При употреблении БАД…» в середине фразы не заменяется на «биологически активная добавка к пище»."""
    text = "Магний B6\nСостав: магния цитрат 100 мг.\nПри употреблении БАД в рекомендуемой дозировке."
    items = [{"id": "label_bad_status", "status": "advice", "fix": "Биологически активная добавка к пище", "where": "after_name", "missing": False}]
    fx = build(text, items)
    assert "При употреблении БАД в рекомендуемой" in fx["plain"]
    assert fx["plain"].split("\n")[1] == "Биологически активная добавка к пище."   # вид продукции — после наименования
    fx = build("Магний B6\nБАД к пище.\nСостав: магния цитрат.", items)
    assert fx["plain"].split("\n")[1] == "Биологически активная добавка к пище."
