"""Регрессии внешнего аудита 16.12 (TRTS_Audit_2026-12-16): сверка с СГР, режим приёма, правки текста, ИИ, реестр,
повторная проверка, офлайн, маркировка в обоих движках, API только с label_text, статус готовности к печати."""
import json
import shutil
import subprocess
from pathlib import Path

import pytest

from bad_checker import analyze
from bad_checker.parser import product_from_text

ROOT = Path(__file__).resolve().parents[1]
BASE = (ROOT / "tests" / "fixtures" / "orzax_d3_ai.txt").read_text(encoding="utf-8")


@pytest.fixture(scope="module")
def js():
    if not shutil.which("node"):
        pytest.skip("нет Node.js")
    res = subprocess.run(["node", str(ROOT / "tests" / "audit1216_runner.js")], capture_output=True, text=True, timeout=120)
    assert res.returncode == 0, res.stderr
    return json.loads(res.stdout)


# ---------- сверка этикетки с СГР ----------

def test_sgr_identical_is_full(js):
    assert js["sgr"]["same"]["level"] == "full" and js["sgr"]["same"]["overall"] == 1


def test_sgr_sign_of_temperature(js):
    s = js["sgr"]["sign"]
    assert s["level"] != "full" and any(f[1] == "section" and f[0] == "warning" for f in s["fixes"])


def test_sgr_negation(js):
    s = js["sgr"]["negation"]
    assert s["level"] != "full" and s["sections"][0][3] is True and "лишнее «не»" in s["fixes"][0][2]


def test_sgr_shelf_life(js):
    assert js["sgr"]["shelf"]["level"] != "full" and "25 месяцев" in js["sgr"]["shelf"]["fixes"][0][2]
    assert js["sgr"]["shelfManual"]["level"] != "full"


def test_sgr_amount_and_unit(js):
    for k, lab in (("amount", "20 мг"), ("unit", "10 мкг")):
        s = js["sgr"][k]
        assert s["level"] != "full" and s["rows"][0][3] == {"sgr": "10 мг", "label": lab}
        assert any(f[0] == "warning" and "Количество «цинк»" in f[2] for f in s["fixes"])
    assert js["sgr"]["sameMass"]["level"] == "full"  # 10 мг = 10000 мкг


def test_sgr_salt_form(js):
    s = js["sgr"]["salt"]
    assert s["rows"][0][2] == "form" and any(f[0] == "warning" and "другая форма вещества" in f[2] for f in s["fixes"])


def test_sgr_manufacturer(js):
    assert any(f[0] == "warning" and "Изготовитель" in f[2] for f in js["sgr"]["maker"]["fixes"])
    # та же организация, записанная иначе, — не ошибка
    assert not any(f[0] == "warning" for f in js["sgr"]["makerSame"]["fixes"])


def test_sgr_missing_composition(js):
    for k in ("noComposition", "onlyShelf"):
        s = js["sgr"][k]
        assert s["compositionMissing"] and s["level"] == "low" and s["fixes"][0][0] == "warning"


def test_registry_findings(js):
    reg = js["registry"]
    assert any(f[0] == "warning" and "другое количество" in f[2] for f in reg["unit"])
    assert not any(f[0] in ("warning", "critical") for f in reg["sameMass"])
    assert any(f[0] == "warning" and "другая форма вещества" in f[2] for f in reg["salt"])
    assert any(f[1] == "sgr_label_none" for f in reg["noLabelDoc"])


# ---------- режим приёма ----------

@pytest.mark.parametrize("case,per_day,note", [
    ("regular", 4, ""), ("range", 3, "наибольший"), ("half", 0.5, "0,5 ×"), ("fraction", 1, ""), ("decimal", 0.5, ""),
    ("noPo", 4, ""), ("en", 4, ""), ("groups", 2, "наибольший"), ("cap", 3, "не более 3"), ("capWithRegimen", 2, ""),
])
def test_dosing(js, case, per_day, note):
    d = js["dosing"][case]
    assert d["perDay"] == per_day and d["found"] is True and note in d["note"]


def test_dosing_daily_and_missing(js):
    assert js["dosing"]["daily"]["perUnit"] is False
    m = js["dosing"]["missing"]
    assert m["found"] is False and m["perDay"] == 1 and "не найден" in m["note"]


# ---------- правки текста ----------

def test_numeric_typo_is_manual(js):
    f = js["labelfix"]
    assert "100 мкг" in f["plain"] and "витамин C" in f["plain"]       # опечатка в слове исправлена, число — нет
    assert "Исправление числа или единицы" in f["manual"]
    assert f["changes"] == [True, True, False, False]


# ---------- ИИ: сверка с СГР, анкета, проверка текста ----------

def test_sgrai_truncated_and_quotes(js):
    a = js["sgrai"]
    assert a["truncated"] and a["truncatedLevel"] != "full" and a["emptyLevel"] != "full"
    assert a["quoteSign"] is False and a["quoteNegation"] is False
    assert a["quoteExact"] is True and a["quoteSpacing"] is True
    assert a["quoteHomoglyph"] is True and a["quoteHomoglyphNum"] is False and a["quoteEnglishHe"] is False


def test_aiextract_checks(js):
    x = js["aiextract"]
    assert not any(f.startswith("actives") or f == "dosing" for f in x["normal"])
    assert any(f.startswith("actives[0]") for f in x["amount"])
    assert "actives" in x["empty"] and "dosing" in x["zero"]
    assert [m["name"] for m in x["missed"]] == ["Витамин D"] and x["missedNone"] == []


def test_text_check_race(js):
    assert js["textRace"]["raced"] == {"aiText": None, "typos": 0}
    applied = js["textRace"]["applied"]
    assert applied["typos"] == [["100 мкг", True, True], ["Продукт", True, False]]
    assert applied["labelTypos"] == ["Продукт"]


# ---------- реестр, повторная проверка, офлайн ----------

def test_recheck_waits_for_registry(js):
    p, c = js["recheck"]["pending"], js["recheck"]["checked"]
    assert p["fixed"] == [] and any("реестр СГР ещё не перепроверен" in u for u in p["unknown"])
    assert "возможно превышение" in p["kept"]          # «возможно превышение» не считается устранённым
    assert c["fixed"] == ["название другое"]
    v, n = js["recheck"]["vanished"], js["recheck"]["normal"]
    assert v["fixed"] == ["название другое"] and any("вещество не найдено в новом тексте" in u for u in v["unknown"])
    assert sorted(n["fixed"]) == ["название другое", "превышение"] and n["unknown"] == []


def test_apply_registry_idempotent(js):
    a = js["applyRegistry"]
    assert a["codes"] == ["label_x", "sgr_registry_name", "sgr_label_none"]
    assert a["counts"]["warning"] == 2 and a["checked"]


def test_sw_api_network_only(js):
    assert js["sw"] == {"api": False, "sub": False, "version": False, "page": True}


# ---------- статус готовности к печати ----------

def test_print_readiness(js):
    p = js["print"]
    assert p["ready"]["ready"] and "не является разрешением на печать" in p["ready"]["note"]
    for k, part in (("notChecked", "реестром"), ("manual", "вручную (1)"), ("doubts", "ИИ сомневается (1)"),
                    ("warnings", "нарушения (1)"), ("noLabelDoc", "нет её текста")):
        assert not p[k]["ready"] and part in p[k]["status"], k


def test_print_note_in_ui_and_exports():
    exp = (ROOT / "site" / "js" / "export.js").read_text(encoding="utf-8")
    assert exp.count("m.print.status") == 2 and exp.count("m.print.note") == 2        # PDF и Word
    app = (ROOT / "site" / "js" / "app.js").read_text(encoding="utf-8")
    assert "BadExport.printReadiness(r, { doubts: aiDoubts(), doseGuess: reportGuess })" in app and "print-note" in app


# ---------- маркировка: оба движка ----------

JS_LABEL = r"""
const E = require(process.argv[1] + "/site/js/engine.js"), fs = require("fs");
const load = (n) => JSON.parse(fs.readFileSync(process.argv[1] + "/bad_checker/data/" + n + ".json", "utf8"));
const e = E.createEngine({ prohibited: load("prohibited"), nutrients: load("nutrients"), additives: load("additives"), rules: load("rules"), special: load("special") });
process.stdout.write(JSON.stringify(JSON.parse(fs.readFileSync(0, "utf8")).map((t) => {
  const r = e.analyze(e.productFromText(t, { label_text: t }));
  return { findings: r.findings.filter((f) => f.level !== "ok").map((f) => [f.level, f.code, f.message]).sort(),
    checks: r.label_checks.map((c) => [c.id, c.status, c.message || ""]) };
})));
"""

LABEL_CASES = {
    "date_order": BASE.replace("01.07.2029", "01.07.2025"),
    "placeholder_maker": "\n".join("Изготовитель: см. упаковку." if s.startswith("Изготовитель:") else s for s in BASE.split("\n")),
    "pct_column_empty": BASE.replace("Витамин D3 | 12,5 мкг (500 МЕ) | 250³ | 83 | 83", "Витамин D3 | 12,5 мкг (500 МЕ)"),
    "unknown_active": BASE.replace("Состав:", "Состав: Искусственно вымышленное вещество QZ 100 мг,", 1),
}


def py_label(text):
    r = analyze(product_from_text(text, label_text=text))
    return {"findings": sorted([f.level.value, f.code, f.message] for f in r.findings if f.level.value != "ok"),
            "checks": [[c["id"], c["status"], c.get("message") or ""] for c in r.label_checks]}


@pytest.fixture(scope="module")
def js_label():
    if not shutil.which("node"):
        pytest.skip("нет Node.js")
    res = subprocess.run(["node", "-e", JS_LABEL, str(ROOT)], input=json.dumps(list(LABEL_CASES.values())),
                         capture_output=True, text=True, timeout=60)
    assert res.returncode == 0, res.stderr
    return dict(zip(LABEL_CASES, json.loads(res.stdout)))


@pytest.mark.parametrize("case", list(LABEL_CASES))
def test_label_cases_parity(js_label, case):
    py = py_label(LABEL_CASES[case])
    assert py == js_label[case]


def test_label_cases_raise_warnings():
    base = py_label(BASE)
    chk = lambda r, i: next(c for c in r["checks"] if c[0] == i)
    r = py_label(LABEL_CASES["date_order"])
    assert chk(r, "label_date")[1] != chk(base, "label_date")[1] and "не позже даты изготовления" in chk(r, "label_date")[2]
    r = py_label(LABEL_CASES["placeholder_maker"])
    assert chk(r, "label_manufacturer")[1] != "ok"
    r = py_label(LABEL_CASES["pct_column_empty"])
    assert any(f[0] == "warning" and "колонка в таблице есть, а значения не указаны" in f[2] for f in r["findings"])
    r = py_label(LABEL_CASES["unknown_active"])
    assert any(f[0] == "warning" and f[1].startswith("unknown_ingredient") for f in r["findings"])


# ---------- API: только label_text ----------

def test_api_label_text_only():
    from bad_checker.web.server import handle_analyze
    r = handle_analyze({"label_text": "Состав: Магний 100 мг"})
    assert any(n["nutrient_id"] == "magnesium" for n in r["nutrients"])
