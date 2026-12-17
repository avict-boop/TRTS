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


TABLE_CASES = ["oil", "scope_only", "omega_total", "omega_flat", "omega_incl", "omega_general", "neighbour"]


def _py_text(js_case, text):
    from bad_checker.analyzer import analyze
    from bad_checker.parser import product_from_text
    from bad_checker.report import to_dict
    p = product_from_text(text, units_per_day=js_case["units_per_day"])
    p.amounts_per_unit = js_case["amounts_per_unit"]
    return p, to_dict(analyze(p))


def test_d03_active_share_not_carrier_mass(js):
    d = js["tables"]["oil"]
    assert d["nutrients"]["x_лимонен"] == pytest.approx(32.68 + 10.57, abs=0.05)   # 269 × 12,15% + 134 × 7,89%
    assert d["nutrients"]["menthol"] == pytest.approx(29.7, abs=0.01)                # 72 × 41,25%, не 72
    codes = {f["code"] for f in d["findings"]}
    assert not any(c.startswith(("over_upper", "amount_check")) for c in codes)
    names = [i[0] for i in d["ingredients"]]
    assert not any("АУП" in n or "капель" in n for n in names)                      # D04: ячейка нормы и заголовок порции — не компоненты
    assert {b for n, a, b in d["ingredients"] if "лимонен" in n} == {1}              # таблица — отдельный раздел


def test_d04_scope_substance_without_amount(js):
    codes = {f["code"]: f["level"] for f in js["tables"]["scope_only"]["findings"]}
    assert codes["scope_no_dose:menthol"] == "warning" and codes["scope_no_dose:x_лимонен"] == "warning"
    assert not any(c.startswith("scope_no_dose") for c in (f["code"] for f in js["tables"]["oil"]["findings"]))


@pytest.mark.parametrize("case,omega3", [("omega_total", 0.781), ("omega_flat", 1.05), ("omega_incl", 0.32), ("omega_general", 1.56)])
def test_d08_total_and_other_rows(js, case, omega3):
    d = js["tables"][case]
    assert d["nutrients"]["omega3"] == pytest.approx(omega3)
    codes = {f["code"] for f in d["findings"]}
    assert not any(c.startswith(("amount_conflict:omega3", "group_conflict:omega3")) for c in codes)


def test_d09_neighbour_row_not_ok(js):
    f = {x["code"]: x for x in js["tables"]["neighbour"]["findings"]}
    assert "«Аргинин»" in f["amount_check:taurine"]["message"]
    assert f["dose_unconfirmed:taurine"]["level"] == "info" and "within:taurine" not in f


@pytest.mark.parametrize("case", TABLE_CASES)
def test_tables_python_parity(js, case):
    d = js["tables"][case]
    text = d["text"]
    p, rep = _py_text(d, text)
    assert [[i.name, i.amount, i.block or 0] for i in p.ingredients] == d["ingredients"]
    py_n = {n["nutrient_id"]: n["daily_amount"] for n in rep["nutrients"]}
    assert py_n.keys() == d["nutrients"].keys()
    for k, v in d["nutrients"].items():
        assert py_n[k] == pytest.approx(v), k
    assert sorted((f["level"], f["code"]) for f in rep["findings"]) == sorted((f["level"], f["code"]) for f in d["findings"])


def test_d03_d08_ai_names_keep_share_and_markers(js):
    d = js["ai_names"]
    assert d["names"][:3] == ["эвкалиптовое масло (лимонен 12,15%)", "мятное масло (ментол 41,25%)", "Всего омега-3 ПНЖК"]
    assert d["names"][5].startswith("Другие")
    assert d["nutrients"]["x_лимонен"] == pytest.approx(32.68, abs=0.01) and d["nutrients"]["menthol"] == pytest.approx(29.7)
    assert d["nutrients"]["omega3"] == pytest.approx(0.781)


def test_d10_unchanged_text_is_not_fixed(js):
    r = js["recheck"]["sameText"]
    assert r["fixed"] == [] and "текст этикетки не изменился" in r["unknown"][0]


def test_d10_no_positive_check_is_unknown(js):
    r = js["recheck"]["noProof"]
    assert r["fixed"] == [] and r["items"] == [["unknown_ingredient", None, "unknown", None]]


def test_d19_same_code_kept_per_scope(js):
    r = js["recheck"]["scopes"]
    states = [(c, g and g.split(" (")[0], s, p) for c, g, s, p in r["items"]]
    assert states == [("over_upper:iron", "Взрослые", "fixed", "dose_within_limit"), ("child_over:iron", "Дети с 4 лет", "kept", None),
                      ("unknown_ingredient", None, "kept", None), ("unknown_ingredient", None, "unknown", None)]
    assert r["added"] == []


def test_d11_changed_norm_is_not_fixed(js):
    r = js["recheck"]["normChanged"]
    assert r["fixed"] == [] and "норма изменилась" in r["unknown"][0]


def test_low_fixed_with_positive_check(js):
    assert js["recheck"]["lowFixed"]["items"] == [["low:magnesium", None, "fixed", "dose_above_15"]]


# ---------- D14–D18 ----------
def _py_full(prod):
    from bad_checker.analyzer import analyze
    from bad_checker.models import Ingredient, Product
    from bad_checker.report import to_dict
    ings = [Ingredient(name=i["name"], amount=i.get("amount"), unit=i.get("unit"), raw=i.get("raw"), label_pct=i.get("label_pct"))
            for i in prod["ingredients"]]
    return to_dict(analyze(Product(name=prod.get("name") or "Т", ingredients=ings, units_per_day=prod["units_per_day"],
                                   label_text=prod["label_text"], facts=prod.get("facts"))))


def test_d14_sgr_without_dot_is_candidate(js):
    d = js["sgr_gap"]
    assert d["found"] == [{"raw": "AM.01.01.01.003.R.000235.04.24", "candidate": True, "printed": "AM.01.01.01.003 R.000235.04.24"}]
    assert "sgr_candidate" in d["codes"] and d["label_sgr"] == "manual" and "label_sgr" not in d["codes"]
    from bad_checker.sgr import find_sgr
    py = find_sgr(d["text"])
    assert [(n.raw, n.candidate, n.printed) for n in py] == [("AM.01.01.01.003.R.000235.04.24", True, "AM.01.01.01.003 R.000235.04.24")]
    r = _py_full({"label_text": d["text"], "units_per_day": 1, "ingredients": [{"name": "витамин C", "amount": 60, "unit": "мг"}]})
    assert "sgr_candidate" in {f["code"] for f in r["findings"]} and "label_sgr" not in {f["code"] for f in r["findings"]}
    assert next(x for x in r["label_checks"] if x["id"] == "label_sgr")["status"] == "manual"
    # цифры не меняются: строгий номер с точкой — не кандидат
    assert [(n.raw, n.candidate) for n in find_sgr("СГР AM.01.01.01.003.R.000235.04.24")] == [("AM.01.01.01.003.R.000235.04.24", False)]


@pytest.mark.parametrize("case", ["doubts", "frags"])
def test_d15_truncated_text_absence_not_proven(js, case):
    d = js["partial"][case]
    assert d["product"]["facts"]["partial"]
    for k in ("label_not_drug", "label_manufacturer") + (("label_storage",) if case == "doubts" else ()):
        assert d["label"][k] == ["manual", "text"], k
        assert k not in d["codes"], k                       # не «надписи нет»
    if case == "frags":                                  # «Хранить в сух...» — надпись есть, хоть и оборвана
        assert d["label"]["label_storage"][0] == "ok"
    assert d["levels"]["text_partial"] == "info" and "отсутствие надписей не доказано" in d["messages"]["text_partial"]
    py = _py_full(d["product"])
    lab = {x["id"]: [x["status"], x["unproven"]] for x in py["label_checks"]}
    assert lab == d["label"]
    assert sorted(f["code"] for f in py["findings"]) == sorted(d["codes"])


def test_d15_complete_text_still_reports_absence(js):
    d = js["partial"]["whole"]
    assert d["product"]["facts"] is None
    assert d["label"]["label_not_drug"] == ["fail", ""] and d["levels"]["label_not_drug"] == "warning"
    assert "text_partial" not in d["codes"]


@pytest.mark.parametrize("case,proven", [("two", False), ("label", False), ("all", True)])
def test_d16_datamatrix_absence_needs_all_sides(js, case, proven):
    d = js["sides"][case]
    for k in ("rf_datamatrix", "label_eac"):
        if proven:
            assert d["label"][k] == ["fail", ""] and d["levels"][k] == "warning"
        else:
            assert d["label"][k] == ["manual", "sides"] and k not in d["codes"]
    assert ("pkg_coverage" in d["codes"]) is not proven
    py = _py_full(d["product"])
    assert {x["id"]: [x["status"], x["unproven"]] for x in py["label_checks"]} == d["label"]
    assert sorted(f["code"] for f in py["findings"]) == sorted(d["codes"])
    if not proven:
        assert next(f["message"] for f in py["findings"] if f["code"] == "pkg_coverage") == d["messages"]["pkg_coverage"]


def test_d16_package_photos_record_sides():
    src = (ROOT / "site/js/app/40-wizard.js").read_text("utf-8")
    assert "slots: [...new Set(list.map((x) => x.id))]" in src and "slots: ex.pkg.slots || []" in src


def test_d17_batch_states_check_scope():
    src = (ROOT / "site/js/batch.js").read_text("utf-8")
    assert 'run.set({ check_scope: it.scope })' in src
    assert '{ title: "Состав проверки"' in src and "BATCH_SCOPE_NOTE" in src
    assert "check_scope: it.scope || null" in src                        # манифест пакета
    hint = (ROOT / "site/index.html").read_text("utf-8")
    assert "сверка с СГР с помощью ИИ в пакете не выполняются" in hint
