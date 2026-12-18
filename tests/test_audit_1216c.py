"""Регрессии аудита сборки 27309b4fa698 (v2026-12-16.2).

Анкета ИИ: исходный текст — источник истины (а не расшифровка ИИ), количество подтверждается цитатой «число + единица»,
расхождения с разбором того же текста правилами — предупреждение и замечание в итог, приём по наибольшей группе,
ответ не по схеме и оборванный ответ. Сверка СГР ИИ: «100%» не принимается при расхождениях в деталях.
Корректор не меняет смысл. Готовность к печати — по самим данным. Термины и дубль в блоке этикетки, выгрузки."""
import json
import shutil
import subprocess
from pathlib import Path

import pytest

from bad_checker import analyze
from bad_checker.parser import product_from_text
from bad_checker.report import to_markdown

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture(scope="module")
def js():
    if not shutil.which("node"):
        pytest.skip("нет Node.js")
    res = subprocess.run(["node", str(ROOT / "tests" / "audit1216c_runner.js")], capture_output=True, text=True, timeout=120)
    assert res.returncode == 0, res.stderr
    return json.loads(res.stdout)


# ---------- анкета ИИ: число из другой колонки, единица, МЕ, частота, нет цитаты ----------

def test_ai_control_has_no_new_warnings(js):
    v = js["variants"]["normal"]
    assert not v["cross"] and not v["codes"]
    assert all(m.startswith("ИИ сомневается") for m in v["validate"])


@pytest.mark.parametrize("case,quote", [("unit", "стоит мкг, а ИИ указал мг"), ("percent", "число 250 стоит без единицы"),
                                        ("iu", "при числе 500 стоит МЕ")])
def test_ai_amount_must_stand_with_unit_in_quote(js, case, quote):
    v = js["variants"][case]
    assert any(quote in m for m in v["validate"])
    assert any(m.startswith("«Витамин D»: ИИ прочитал") for m in v["cross"])
    assert v["codes"] == ["ai_text_mismatch:vit_d"]


def test_ai_frequency_not_in_quote(js):
    v = js["variants"]["frequency"]
    assert any("приёмов в день — 7" in m for m in v["validate"])
    assert any(m.startswith("приём в сутки: по анкете ИИ — 7") for m in v["cross"])
    assert v["codes"] == ["ai_text_mismatch:dose"]


def test_ai_amount_without_quote_is_warning(js):
    assert any("нет цитаты этикетки (evidence)" in m for m in js["variants"]["noProof"]["validate"])


def test_ai_groups_repeat_percent(js):
    s = js["syn"]
    # взрослый приём при большем детском — расхождение с правилами (они берут наибольший)
    assert s["adults"]["codes"] == ["ai_text_mismatch:dose"]
    assert s["maxGroup"] == {"validate": [], "cross": [], "codes": [], "perDay": 2}
    assert any("10 мг + 5 мг" in m for m in s["repeat"]["cross"]) and s["repeat"]["codes"] == ["ai_text_mismatch:zinc"]
    assert any("число 50 стоит без единицы" in m for m in s["pct"]["validate"]) and s["pct"]["codes"] == ["ai_text_mismatch:zinc"]
    # «2,500 mcg» — английские тысячи: 2500 подтверждено цитатой
    assert s["english"] == {"validate": [], "cross": [], "codes": [], "perDay": 1}


def test_fraction_of_serving_not_rounded(js):
    assert abs(js["syn"]["third"]["perDay"] - 1 / 3) < 1e-12
    assert abs(js["rules"]["third"]["perDay"] - 1 / 3) < 1e-12
    assert abs(js["rules"]["thirdDose"] - 10 / 3) < 1e-9
    assert js["perDay"] == {"text": "1/3", "back": 1 / 3, "half": "0,5", "two": "2", "bad": None}


def test_drops_regimen_found(js):
    d = js["rules"]["drops"]
    assert d["found"] and d["perDay"] == 2 and "наибольший" in d["note"]


def test_prompt_takes_largest_group(js):
    assert js["strings"]["promptMax"]


def test_shape_errors(js):
    sh = js["shape"]
    assert sh["ok"] is None and sh["object"] and sh["itemString"] and sh["notObject"]
    assert js["invalid"]["parse"] is True and "не по схеме" in js["invalid"]["error"]
    assert js["broken"]["parse"] is True


def test_length_is_visible_check(js):
    assert js["length"][0].startswith("ответ ИИ оборвался по пределу длины")


# ---------- 3.1: вставленный текст — источник истины ----------

def test_pasted_text_is_source_of_truth(js):
    c = js["changed"]
    assert c["transcriptIsSource"] and c["kept"]
    assert any(m.startswith("ИИ переписал текст с числами") for m in c["checks"])
    assert any("125 мкг" in m and "12,5 мкг" in m for m in c["checks"])
    # заключение не «соответствует»: доза спорная
    assert c["verdict"] == "ТРЕБУЕТ ПРОВЕРКИ" and c["codes"] == ["ai_text_mismatch:vit_d"]
    assert js["changedFixed"] is False


def test_unchanged_text_no_mismatch(js):
    s = js["same"]
    assert s["codes"] == [] and s["verdict"].startswith("СООТВЕТСТВУЕТ")
    assert not any(m.startswith("ИИ переписал") for m in s["checks"])


def test_rewritten_numbers_ignore_designations(js):
    # «D3 125» — не «3125»: лишнее только 12,5
    assert js["rewritten"] == ["12.5"]


# ---------- сверка СГР через ИИ ----------

@pytest.mark.parametrize("case,level", [("differs", "partial"), ("missing", "partial"), ("notInRegistry", "partial"), ("mustOnly", "mostly")])
def test_sgr_ai_score_cannot_contradict_details(js, case, level):
    x = js["sgrai"][case]
    assert x["level"] == level and x["conflict"].startswith("оценка ИИ 100% — категория снижена")


def test_sgr_ai_clean_stays_full(js):
    assert js["sgrai"]["clean"] == {"level": "full", "conflict": ""}


# ---------- корректор ----------

@pytest.mark.parametrize("case,plain", [("neg", "не рекомендуется"), ("salt", "цитрат"), ("num", "10 мг"), ("sign", "+5 °C"),
                                        ("splitComma", "кислотаглюкозаминовая соль"), ("splitWrong", "кислотаглюкозаминовая соль")])
def test_corrector_keeps_meaning(js, case, plain):
    assert js["fix"][case]["plain"] == plain and js["fix"][case]["meaning"]


@pytest.mark.parametrize("case,plain", [("typo", "витамин"), ("ending", "цинка цитрата"), ("insert", "добавка к пище"),
                                        ("hyphen", "DL-альфа-токоферола ацетат"), ("split", "альфа токоферола ацетат"),
                                        ("join", "альфатокоферола ацетат"), ("splitTypo", "альфа-токоферола")])
def test_corrector_fixes_spelling(js, case, plain):
    assert js["fix"][case] == {"plain": plain, "meaning": ""}


def test_ai_wait_separates_device_pause_from_model_time(js):
    """Живая проверка 16.12 (Rmxqhas7r9bzwic): телефон был свёрнут 7–9 минут, а журнал показывал это как время ответа модели."""
    w = js["aiwait"]
    assert w["status"] == 200 and w["timing"]["server"]["upstream_ms"] == 8000
    assert w["timing"]["client"] == {"polls": 3, "pauses": 1, "paused_ms": 400200}
    assert w["noHeader"] == {"server": None, "client": None}          # 410 после перезапуска — времени сервера нет


def test_revision_carries_stage_summaries(js):
    """Живая проверка 16.12 (Rmxqhas7r9bzwic): в итоговой V4 сверки с СГР и ИИ были пусты, хотя выполнялись в V2 и V3."""
    core, reg, sgr, text, reg_err, text2 = js["carry"]
    assert core == {"sgr_label": None, "ai_sgr": None, "ai_text": None, "recheck": None}
    assert reg["sgr_label"] == {"overall": 0.83, "partial": False, "from_revision": "V2"} and reg["recheck"]["from_revision"] == "V2"
    assert sgr["sgr_label"]["from_revision"] == "V2" and sgr["ai_sgr"] == {"overall": 68, "conflict": None, "call_id": "Q3", "from_revision": "V3"}
    assert text["sgr_label"]["from_revision"] == "V2" and text["ai_sgr"]["from_revision"] == "V3" and text["ai_text"]["from_revision"] == "V4"
    # новый ответ реестра: сверка ИИ устарела, сверка этикетки и повторная проверка — от нового ответа (здесь их нет)
    assert reg_err["ai_sgr"] is None and reg_err["sgr_label"] is None and reg_err["recheck"] is None and reg_err["ai_text"]["from_revision"] == "V4"
    assert text2["ai_text"]["call_id"] == "Q4" and text2["ai_text"]["from_revision"] == "V6"


def test_corrector_split_by_comma_names_the_reason(js):
    """Живая проверка 16.12: причина — не «заменяется слово», а разделение запятой (одно вещество может стать двумя)."""
    why = js["fix"]["splitComma"]["meaning"]
    assert "запят" in why and "заменяется слово" not in why and "«кислотаглюкозаминовая» → «кислота глюкозаминовая»" in why
    assert "заменяется слово" in js["fix"]["splitWrong"]["meaning"]


# ---------- готовность к печати ----------

def test_print_readiness_from_data(js):
    g = js["gate"]
    assert not g["uncompared"] and not g["partial"]
    assert g["ok"] and g["na"] and g["advice"]
    assert not g["fail"] and not g["unknown"] and not g["manual"] and not g["hiddenCritical"]


# ---------- блок этикетки: термины и без дубля ----------

def test_label_block_counts_and_terms(js):
    n = js["nodose"]
    assert n["warnings"] == n["lcFails"] == 10
    assert n["mdPct"] == 1 and n["mdFail"] and not n["mdError"] and n["modelExtra"] == 0 and n["labelSummary"] == "Замечаний"
    assert js["strings"]["lcLabel"]


def test_python_markdown_no_duplicate():
    r = analyze(product_from_text("Состав: цинк 10 мг."))
    md = to_markdown(r)
    pct = next(f.message for f in r.findings if f.code == "label_pct")
    assert md.count(pct) == 1 and "— замечание:" in md and "— ошибка:" not in md


# ---------- история, выгрузки, пакет ----------

def test_recheck_base_requires_same_sgr(js):
    assert js["recheck"] == {"same": True, "other": False, "noNumber": True}


@pytest.mark.parametrize("key", ["mdReadiness", "ailogsBox", "ailogsOptIn", "finalAfterRegistry", "noFinalBeforeFinish", "batchAnalyzeAI",
                                 "xlsxNote", "textcheckLength"])
def test_exports_and_batch(js, key):
    assert js["strings"][key]
