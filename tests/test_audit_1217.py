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


def _py_report(prod):
    from bad_checker.analyzer import analyze
    from bad_checker.models import Ingredient, Product
    from bad_checker.report import to_dict
    ings = [Ingredient(name=i["name"], amount=i.get("amount"), unit=i.get("unit"), raw=i.get("raw"), label_pct=i.get("label_pct"))
            for i in prod["ingredients"]]
    return to_dict(analyze(Product(name=prod["name"], ingredients=ings, units_per_day=prod["units_per_day"],
                                   label_text=prod["label_text"], regimens=prod.get("regimens"))))


def test_d05_child_dose_from_child_regimen(js):
    d = js["groups"]["iron"]
    assert [(g["kind"], g["units_per_day"]) for g in d["groups"]] == [("adult", 2), ("child", 1)]
    by = {n["group"]: n["daily"] for n in d["nutrients"] if n["id"] == "iron"}
    assert by == {"Взрослые (2 в сутки)": 17, "Дети с 4 лет (1 в сутки)": 8.5}
    assert not any(f["code"].startswith("child_over") for f in d["findings"])          # 8,5 мг детям — не 17 мг
    assert "Дети с 4 лет (1 в сутки)" in d["md"]


def test_d06_adult_dose_not_compared_with_child_norm(js):
    d = js["groups"]["hepalex"]
    by = {n["group"]: n["daily"] for n in d["nutrients"] if n["id"] == "vit_e"}
    assert by == {"Взрослые (2 в сутки)": 50, "Дети с 14 лет (1 в сутки)": 25}
    child = [f for f in d["findings"] if f["code"].startswith("child_over")]
    assert all(f["group"] == "Дети с 14 лет (1 в сутки)" for f in child)


def test_adults_and_teens_together_is_one_group(js):
    assert js["groups"]["adults14"]["groups"] is None


@pytest.mark.parametrize("case", ["iron", "hepalex"])
def test_groups_python_parity(js, case):
    d = js["groups"][case]
    r = _py_report(d["product"])
    assert r["verdict"] == d["verdict"]
    assert [{"level": f["level"], "code": f["code"], "group": f.get("group")} for f in r["findings"]] == d["findings"]
    assert [{"id": n["nutrient_id"], "daily": n["daily_amount"], "group": n.get("group")} for n in r["nutrients"]] == d["nutrients"]
    assert r["regimens"] == d["regimens"]


HEPALEX_TABLE = """Рекомендации по применению: детям старше 14 лет, беременным и кормящим грудью женщинам
по 1 капсуле в день во время еды, взрослым по 2 капсулы в день во время еды.
При употреблении БАД в рекомендуемой дозировке в организм будет поступать:
 Холин                82,5 мг 165 мг      333                        173
 Флаволигнаны
 (в пересчете      50 мг          100 мг         3331                              1671
 на силибин)
 Липоевая кислота 20 мг           40 мг          1331
"""


def test_d07_wrapped_name_kept_python():
    from bad_checker.parser import product_from_text
    names = {i.name: i.amount for i in product_from_text(HEPALEX_TABLE).ingredients if i.amount is not None}
    assert names.get("Флаволигнаны (в пересчете на силибин)") == 50


def test_d07_wrapped_name_and_groups_js(tmp_path):
    src = tmp_path / "t.txt"
    src.write_text(HEPALEX_TABLE)
    code = """const fs=require("fs"),R=process.argv[1];const E=require(R+"/site/js/engine.js"),T=require(R+"/site/js/textprep.js");
const db=n=>JSON.parse(fs.readFileSync(R+"/bad_checker/data/"+n+".json"));
const e=E.createEngine(Object.fromEntries(["rules","special","nutrients","additives","prohibited"].map(n=>[n,db(n)])));
const t=fs.readFileSync(process.argv[2],"utf8"),d=T.dosing(t),r=e.analyze({...e.productFromText(t),units_per_day:d.perDay,label_text:t,regimens:d.groups});
console.log(JSON.stringify({groups:d.groups,n:r.nutrients.filter(n=>n.nutrient_id==="flavolignans").map(n=>[n.daily_amount,n.group])}));"""
    out = json.loads(subprocess.run(["node", "-e", code, str(ROOT), str(src)], capture_output=True, text=True, check=True).stdout)
    assert sorted((g["kind"], g["units_per_day"]) for g in out["groups"]) == [("adult", 2), ("child", 1)]
    assert sorted(out["n"]) == [[50, "Дети с 14 лет (1 в сутки)"], [100, "Взрослые (2 в сутки)"]]
