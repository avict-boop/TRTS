"""Пакетная проверка: разбор архивов, папок, Word и текстов (site/js/intake.js) и выгрузка в Excel (site/js/xlsx.js)."""
import json
import shutil
import subprocess
import warnings
from pathlib import Path

import pytest

ROOT = Path(__file__).parent.parent


def test_intake_and_xlsx(tmp_path):
    if not shutil.which("node"):
        pytest.skip("нет Node.js")
    docx = pytest.importorskip("docx")
    d = docx.Document()
    d.add_paragraph("Биологически активная добавка к пище «Витамин D3 Макс»")
    t = d.add_table(rows=1, cols=3)
    t.cell(0, 0).text, t.cell(0, 1).text, t.cell(0, 2).text = "Витамин D3", "100 мкг", "1000%"
    d.save(tmp_path / "d3.docx")
    xlsx = tmp_path / "out.xlsx"
    res = subprocess.run(["node", str(ROOT / "tests" / "intake_runner.js"), str(tmp_path / "d3.docx"), str(xlsx)],
                         capture_output=True, text=True, timeout=60)
    assert res.returncode == 0, res.stderr
    r = json.loads(res.stdout)
    items = dict(r["items"])
    # корневая папка архива снята; подпапка — один продукт из трёх файлов; текст с «---» — два продукта
    assert items["Просеив"] == "image+image+text"
    assert items["два — 1"] == "text" and items["два — 2"] == "text"
    assert "D3" in items and "windows" in items
    assert not any("DS_Store" in n or "MACOSX" in n for n in items)
    assert any("прайс.xls" in s for s in r["skipped"]) and any("вложенный.zip" in s for s in r["skipped"])
    assert r["windows"] == "Состав: цинк 10 мг"                       # файл в кодировке Windows-1251
    assert "«Витамин D3 Макс»" in r["docx"] and "Витамин D3 | 100 мкг | 1000%" in r["docx"]   # таблица Word — строкой
    assert r["pasted"] == ["Текст 1", "Текст 2"]
    assert r["groups"] == [["a", 1], ["Папка", 2], ["d", 1]]

    openpyxl = pytest.importorskip("openpyxl")
    with warnings.catch_warnings():
        warnings.simplefilter("error")
        wb = openpyxl.load_workbook(xlsx)
    ws = wb["Сводка"]
    assert [c.value for c in ws[1]] == ["Продукт", "Итог", "Нарушений"]
    assert [c.value for c in ws[3]] == ["Цинк <&>", "Соответствует", 0]
    assert ws["B2"].fill.fgColor.rgb == "FFFBECEB" and ws["A1"].font.b
    assert ws.freeze_panes == "A2" and ws.auto_filter.ref == "A1:C3"
