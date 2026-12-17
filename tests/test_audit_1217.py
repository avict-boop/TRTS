"""Аудит 17.12.2026 (D01–D19): регрессии по найденным дефектам. Без сети и без OpenRouter."""
import json
import subprocess
import xml.dom.minidom
import zipfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture(scope="module")
def js(tmp_path_factory):
    out = tmp_path_factory.mktemp("a1217")
    r = subprocess.run(["node", str(ROOT / "tests/audit1217_runner.js"), str(out)], capture_output=True, text=True, timeout=300, check=True)
    data = json.loads(r.stdout)
    errors = {k: v["error"] for k, v in data.items() if isinstance(v, dict) and "error" in v}
    assert not errors, errors
    return data


def test_d13_docx_is_valid_xml_with_control_chars(js):
    d = js["docx_xml"]
    assert d["source_has_bell"]                      # исходный отчёт не изменён
    z = zipfile.ZipFile(d["file"])
    for name in z.namelist():
        if name.endswith(".xml"):
            xml.dom.minidom.parseString(z.read(name))   # без исключения: XML корректен
    assert "Контроль номер образец" in z.read("word/document.xml").decode()


def test_d12_stale_file_not_logged_under_new_revision(js):
    d = js["stale_pdf"]
    assert d["firstResult"].startswith("stale")
    # в журнал попал только файл, подготовленный уже для V2, с вердиктом V2
    assert d["logged"] == [{"kind": "pdf", "readiness": "Требует проверки", "revision_id": "V2"}]
    assert d["delivered_verdict"] == "Требует проверки"
    assert d["same_object_race"] == "stale"


@pytest.mark.parametrize("case", ["iron", "iron_unknown_basis"])
def test_d01_drops_converted_by_printed_ratio(js, case):
    d = js["dose_volume"][case]
    for path in ("ai", "rules"):
        assert d[path]["perDay"] == 1, path          # 20 капель = 1 мл; таблица на 1 мл
        assert d[path]["dose"] == 8.5, path          # а не 170 мг
        assert not d[path]["unverified"]
        assert not any(c.startswith("over_upper") for c in d[path]["codes"])
    assert "0,05 мл/капля" in d["ai"]["formula"]


def test_d01_no_ratio_is_not_established_violation(js):
    d = js["dose_volume"]["iron_no_ratio"]
    for path in ("ai", "rules"):
        assert d[path]["unverified"], path
        assert "over_upper:iron" not in d[path]["codes"]          # не «нарушение»
        assert "over_upper_possible:iron" in d[path]["codes"]     # а «возможно — проверьте»
    assert d["ai"]["verdict"] == "ТРЕБУЕТ ПРОВЕРКИ"


def test_d02_fractional_serving_in_ml(js):
    d = js["dose_volume"]["d3"]
    for path in ("ai", "rules"):
        assert d[path]["perDay"] == 1, path
        assert d[path]["dose"] == 15, path            # а не 15 × 0,15 = 2,25 мкг


def test_unverified_dose_python_parity():
    from bad_checker.analyzer import analyze
    from bad_checker.models import Ingredient, Product
    p = Product(name="x", ingredients=[Ingredient(name="железо", amount=8.5, unit="мг", raw="железо 8,5 мг")], units_per_day=20,
                label_text="Состав 1 мл раствора: железо 8,5 мг. По 20 капель в день.", dose_unverified="приём в каплях")
    codes = {f.code: f.level.value for f in analyze(p).findings}
    assert codes.get("over_upper_possible:iron") == "warning" and "over_upper:iron" not in codes
