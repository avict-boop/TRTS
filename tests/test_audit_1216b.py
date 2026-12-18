"""Регрессии повторного аудита v2026-12-15.9: количества в сверке с СГР (нет на этикетке, минус, единицы другого рода),
неполная запись реестра, готовность к печати, повторная проверка в истории, ответ ИИ без разделов,
диапазон и минус в количестве (оба движка), пакет при ошибке реестра, ручное обновление файлов."""
import json
import shutil
import subprocess
from pathlib import Path

import pytest

from bad_checker import analyze
from bad_checker.parser import product_from_text

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture(scope="module")
def js():
    if not shutil.which("node"):
        pytest.skip("нет Node.js")
    res = subprocess.run(["node", str(ROOT / "tests" / "audit1216b_runner.js")], capture_output=True, text=True, timeout=120)
    assert res.returncode == 0, res.stderr
    return json.loads(res.stdout)


# ---------- сверка с СГР: количество ----------

@pytest.mark.parametrize("case,label", [("missingAmount", "не указано (в СГР 10 мг)"), ("negative", "−10 мг вместо 10 мг"),
                                        ("incompatible", "10 МЕ вместо 10 мкг"), ("vitdOther", "500 МЕ вместо 10 мкг")])
def test_sgr_amount_differs_not_full(js, case, label):
    s = js["sgr"][case]
    assert s["level"] != "full" and "sgr_label_composition" in s["codes"] and "sgr_label_match" not in s["codes"]
    assert any(label in m for m in s["messages"])


def test_sgr_amount_units_flag(js):
    # 10 МЕ витамина D переводятся в мкг (0,25 мкг) — просто другое количество; МЕ цинка не переводятся — равенство не доказано
    assert js["sgr"]["incompatible"]["amount"][0] == {"sgr": "10 мкг", "label": "10 МЕ"}
    z = js["sgr"]["zincIU"]
    assert z["level"] != "full" and z["amount"][0] == {"sgr": "10 мг", "label": "10 МЕ", "units": True}
    assert any("другая единица" in m for m in z["messages"])
    assert js["sgr"]["missingAmount"]["amount"][0] == {"sgr": "10 мг", "label": None}


@pytest.mark.parametrize("case", ["vitdIU", "mass", "amountInTable"])
def test_sgr_amount_equal_after_conversion(js, case):
    """400 МЕ = 10 мкг витамина D, 0,01 г = 10 мг; количество в таблице содержания — тоже указано."""
    assert js["sgr"][case]["level"] == "full" and js["sgr"][case]["amount"] == [None]


def test_sgr_partial_record_not_full(js):
    s = js["sgr"]["partial"]
    assert s["partial"] and s["level"] != "full" and "sgr_label_partial" in s["codes"]


# ---------- что сверено с СГР ----------

def test_registry_checked_only_on_registry_answer(js):
    a = js["apply"]
    assert a["noNumber"] == {"checked": False, "sgr": None} and a["error"]["checked"] is False and a["notFound"]["checked"] is True


def test_sgr_label_scope(js):
    a = js["apply"]
    for k in ("partial", "partialCodes"):
        assert a[k] == {"compared": True, "partial": True, "composition": False}
    for k in ("none", "noneCodes"):
        assert a[k] == {"compared": False, "partial": False, "composition": False}
    for k in ("sections", "sectionsCodes", "missing"):
        assert a[k]["composition"] is True


# ---------- готовность к печати ----------

def test_print_readiness_requires_checks(js):
    p = js["print"]
    assert p["clean"]["ready"] is True
    assert not p["empty"]["ready"] and not p["noLabel"]["ready"]
    assert any("текст этикетки не проверялся" in x for x in p["noLabel"]["left"])
    assert not p["doseGuess"]["ready"] and any("режим приёма" in x for x in p["doseGuess"]["left"])
    assert not p["partial"]["ready"] and any("только часть этикетки" in x for x in p["partial"]["left"])
    assert not p["noNumber"]["ready"] and any("реестр" in x for x in p["noNumber"]["left"])


# ---------- повторная проверка ----------

def test_recheck_fixed_only_when_rechecked(js):
    r = js["recheck"]
    assert r["noDose"]["fixed"] == [] and "не посчитана" in r["noDose"]["unknown"][0]
    assert r["vanished"]["fixed"] == [] and "не найдено" in r["vanished"]["unknown"][0]
    assert not r["doseUnknown"]["fixed"] and r["doseUnknown"]["unknown"]
    assert r["doseOk"]["fixed"] == ["превышение"]
    assert r["noLabel"]["fixed"] == [] and "заново не проверялся" in r["noLabel"]["unknown"][0]
    assert r["labelOk"]["fixed"] == ["изготовитель"]
    for k in ("compPartial", "compNone"):
        assert r[k]["fixed"] == [] and "не сверялся заново" in r[k]["unknown"][0]
    assert r["compOk"]["fixed"] == ["состав"]


# ---------- ИИ ----------

def test_ai_without_sections_not_full(js):
    a = js["ai"]
    assert a["empty"] == {"level": "mostly", "incomplete": True}
    assert a["noComp"]["level"] != "full" and a["noComp"]["incomplete"]
    assert a["full"] == {"level": "full", "incomplete": False}


# ---------- диапазон и минус в количестве: оба движка ----------

AMOUNTS = {
    "Состав: Магний 100–900 мг": ([("Магний", 900, 100, False)], ["amount_range:1"]),
    "Состав: Магний от 100 до 900 мг": ([("Магний", 900, 100, False)], ["amount_range:1"]),
    "Состав: Магний -100 мг": ([("Магний", 100, None, True)], ["amount_negative:1"]),
    "Состав: Магний - 100 мг": ([("Магний", 100, None, False)], []),
    "Состав: Омега-3 - 500 мг": ([("Омега-3", 500, None, False)], []),
    "Состав: Магний 100 мг, цинк 5-10 мг": ([("Магний", 100, None, False), ("цинк", 10, 5, False)], ["amount_range:2"]),
}


@pytest.mark.parametrize("text", list(AMOUNTS))
def test_amount_range_and_sign_python(text):
    ings, codes = AMOUNTS[text]
    p = product_from_text(text)
    p.label_text = ""
    rep = analyze(p)
    assert [(i.name, i.amount, i.amount_min, i.negative) for i in p.ingredients] == ings
    assert [f.code for f in rep.findings if f.code.startswith("amount_")] == codes
    if codes:
        f = next(f for f in rep.findings if f.code == codes[0])
        assert f.level.value == "warning" and ("верхней границе" in f.message or "минус" in f.message)


@pytest.mark.parametrize("text", list(AMOUNTS))
def test_amount_range_and_sign_js(js, text):
    ings, codes = AMOUNTS[text]
    got = js["amounts"][text]
    assert [tuple(x) for x in got["ings"]] == ings and got["codes"] == codes


def test_range_dose_uses_upper_bound(js):
    assert js["amounts"]["Состав: Магний 100–900 мг"]["doses"] == [["magnesium", 900]]
    rep = analyze(product_from_text("Состав: Магний 100–900 мг"))
    assert [(n.nutrient_id, n.daily_amount) for n in rep.nutrients] == [("magnesium", 900)]
    assert any(f.code == "over_upper:magnesium" for f in rep.findings)


def test_review_keeps_range_flags():
    """Шаг «Текст»: пометки диапазона и минуса проходят через строки состава до движка."""
    src = (ROOT / "site" / "js" / "app" / "50-review.js").read_text(encoding="utf-8")
    assert "amount_min: Number.isFinite(c.amount_min)" in src and "negative: !!c.negative" in src
    assert "amount_min: r.dataset.min ? +r.dataset.min : null" in src and "{ amount_min: r.amount_min }" in src


# ---------- пакет и обновление ----------

def test_registry_error_not_ok(js):
    """Реестр не ответил: замечание и итог «требует проверки» (по одному и в пакете); ответил — замечание снято."""
    e = js["regError"]
    assert e["kind"] == "warning" and e["verdict"] == "ТРЕБУЕТ ПРОВЕРКИ" and e["checked"] is False
    assert e["codes"] == [["warning", "sgr_registry_error"]]
    assert not e["print"]["ready"] and e["print"]["left"] == ["сверить СГР с Единым реестром ЕАЭС (реестр не ответил — повторите проверку)"]
    a = e["after"]
    assert a["kind"] == "ok" and a["checked"] is True and "sgr_registry_error" not in a["codes"]
    assert js["batch"] == {"clean": "ok"}
    src = (ROOT / "site" / "js" / "batch.js").read_text(encoding="utf-8")
    assert "A().applyRegistry(report, A().registryError(e.message))" in src
    assert "реестр не ответил — СГР не проверен" in src and '"ещё не проверено"' in src
    assert "Готовность к печати (не разрешение на печать)" in src
    assert "registryError," in (ROOT / "site" / "js" / "app" / "80-api.js").read_text(encoding="utf-8")


def test_sw_refresh_reports_failure():
    sw = (ROOT / "site" / "sw.js").read_text(encoding="utf-8")
    assert "ok: !shellFailed" in sw and "ok: true" not in sw
    upd = (ROOT / "site" / "js" / "app" / "75-update.js").read_text(encoding="utf-8")
    assert "res.ok === false) throw" in upd
