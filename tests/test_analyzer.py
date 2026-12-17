from pathlib import Path

import pytest

from bad_checker import analyze, parse_composition_text, product_from_dict
from bad_checker.parser import product_from_text
from bad_checker.analyzer import find_nutrient
from bad_checker.models import Level
from bad_checker.parser import parse_ingredient

EXAMPLES = Path(__file__).parent.parent / "examples"


def codes(report):
    return {f.code for f in report.findings}


def make(ingredients, per_day=1, label=""):
    return product_from_dict({"name": "t", "ingredients": ingredients,
                              "daily_dose": {"units_per_day": per_day}, "label_text": label})


@pytest.mark.parametrize("raw,name,amount,unit", [
    ("Витамин C – 60 мг", "Витамин C", 60, "мг"),
    ("Витамин B2 1,5 mg", "Витамин B2", 1.5, "мг"),
    ("Витамин D3: 1000 МЕ", "Витамин D3", 1000, "МЕ"),
    ("Селен (селенометионин) 50 мкг", "Селен (селенометионин)", 50, "мкг"),
    ("Микрокристаллическая целлюлоза", "Микрокристаллическая целлюлоза", None, None),
])
def test_parse_ingredient(raw, name, amount, unit):
    ing = parse_ingredient(raw)
    assert (ing.name, ing.amount, ing.unit) == (name, amount, unit)


def test_parse_text_splits_lines_and_semicolons():
    ings = parse_composition_text("Состав: Цинк 10 мг; Медь 1 мг\nЖелезо 14 мг")
    assert [i.name for i in ings] == ["Цинк", "Медь", "Железо"]


@pytest.mark.parametrize("name,expected", [
    ("Пантотенат кальция", "pantothenic"),
    ("Аскорбат кальция", "vit_c"),
    ("Кальция карбонат", "calcium"),
    ("Витамин D3 (холекальциферол)", "vit_d"),
    ("Пиридоксина гидрохлорид", "vit_b6"),
    ("Экстракт ромашки", None),
])
def test_find_nutrient(name, expected):
    n = find_nutrient(name)
    assert (n["id"] if n else None) == expected


def test_vitamin_d_iu_conversion_and_upper_limit():
    r = analyze(make([{"name": "Витамин D3", "amount": 5000, "unit": "МЕ"}]))
    assert r.nutrients[0].daily_amount == pytest.approx(125)
    assert "over_upper:vit_d" in codes(r)


def test_daily_multiplier():
    ok = analyze(make([{"name": "Цинк", "amount": 10, "unit": "мг"}], per_day=2))
    bad = analyze(make([{"name": "Цинк", "amount": 10, "unit": "мг"}], per_day=3))
    assert "within:zinc" in codes(ok)
    assert "over_upper:zinc" in codes(bad)


def test_mg_to_mcg_conversion():
    r = analyze(make([{"name": "Селен", "amount": 0.2, "unit": "мг"}]))
    assert r.nutrients[0].daily_amount == pytest.approx(200)
    assert r.verdict == "НЕ СООТВЕТСТВУЕТ"


@pytest.mark.parametrize("ingredient,code,verdict", [
    ("Экстракт травы эфедры", "prohibited:p334", "НЕ СООТВЕТСТВУЕТ"),
    ("Ephedra sinica extract", "prohibited:p334", "НЕ СООТВЕТСТВУЕТ"),
    # йохимбе — п. 1.2: не допускается только в однокомпонентных БАД
    ("Кора йохимбе", "prohibited:s11", "ТРЕБУЕТ ПРОВЕРКИ"),
    ("Сибутрамин", "prohibited:sibutramine", "НЕ СООТВЕТСТВУЕТ"),
    ("Краситель Е123", "additive:E123", "НЕ СООТВЕТСТВУЕТ"),
])
def test_prohibited(ingredient, code, verdict):
    r = analyze(make([ingredient]))
    assert code in codes(r)
    assert r.verdict == verdict


@pytest.mark.parametrize("ingredient", [
    "Пиридоксина гидрохлорид 2 мг",   # не «хлор» E925
    "Экстракт ромашки 100 мг",
    "Магния цитрат 100 мг",
    "Борщевик",                        # не «борец»
])
def test_no_false_prohibited(ingredient):
    r = analyze(make([ingredient]))
    assert not any(c.startswith(("prohibited", "additive")) for c in codes(r))


def test_compound_mass_warning():
    r = analyze(make(["Магния цитрат 300 мг"]))
    assert "compound_mass" in codes(r)
    r2 = analyze(make(["Магния цитрат 300 мг (в пересчете на магний)"]))
    assert "compound_mass" not in codes(r2)


def test_label_checks_and_medical_claims():
    r = analyze(make(["Витамин C 80 мг"], label="Лечит простуду"))
    c = codes(r)
    assert {"label_not_drug", "label_contra", "medical_claim"} <= c


def test_examples():
    from bad_checker import load_product
    good = analyze(load_product(EXAMPLES / "multivitamin_ok.json"))
    assert good.count(Level.CRITICAL) == 0 and good.count(Level.WARNING) == 0
    bad = analyze(load_product(EXAMPLES / "fatburner_bad.txt", units_per_day=2))
    assert {"prohibited:p334", "prohibited:s11", "over_upper:caffeine"} <= codes(bad)


def test_empty_composition():
    assert analyze(make([])).verdict == "НЕ СООТВЕТСТВУЕТ"


# --- соли: масса соли → количество вещества (доля по формуле), пересчёт, сумма источников ---
def _dose(r, nid):
    return next(n.daily_amount for n in r.nutrients if n.nutrient_id == nid)


def test_salt_mass_converted_to_element():
    r = analyze(make(["Магния оксид 500 мг"]))
    assert "compound_mass" in codes(r)
    assert _dose(r, "magnesium") == pytest.approx(301.5, abs=0.5)     # MgO: 60,3% магния


def test_salt_with_stated_element_uses_element_only():
    r = analyze(product_from_text("Состав:\nМагния цитрат 500 мг (в пересчете на магний 80 мг)"))
    assert [n.daily_amount for n in r.nutrients] == [80]
    assert "compound_mass" not in codes(r) and not any(c.startswith("salt_check") for c in codes(r))


def test_salt_and_element_disagree():
    r = analyze(product_from_text("Состав:\nМагния цитрат 500 мг (в пересчете на магний 200 мг)"))
    assert "salt_check:magnesium" in codes(r)


def test_sources_are_summed():
    r = analyze(make(["Магния оксид 700 мг", "Магний (бисглицинат) 450 мг"]))
    assert len(r.nutrients) == 1 and _dose(r, "magnesium") == pytest.approx(422.1 + 450, abs=0.5)
    assert "over_upper:magnesium" in codes(r)          # каждый источник ниже ВДУ 800 мг, сумма — выше


def test_hydrate_range_gives_possible_excess_only():
    r = analyze(make(["Магния хлорид 4000 мг"]))        # 12–25,5% магния: 478–1021 мг при ВДУ 800
    assert "over_upper_possible:magnesium" in codes(r) and "over_upper:magnesium" not in codes(r)


def test_element_first_with_salt_in_brackets_is_element():
    r = analyze(make(["Цинк (оксид цинка) 15 мг", "Витамин B6 (пиридоксина гидрохлорид) 2 мг"]))
    assert "compound_mass" not in codes(r)
    assert _dose(r, "zinc") == 15 and _dose(r, "vit_b6") == 2


def test_vitamin_salts_belong_to_vitamin():
    r = analyze(make(["Кальция пантотенат 5 мг", "Пиридоксина гидрохлорид 2 мг"]))
    assert {n.nutrient_id for n in r.nutrients} == {"pantothenic", "vit_b6"}
    assert _dose(r, "pantothenic") == pytest.approx(4.6, abs=0.01) and _dose(r, "vit_b6") == pytest.approx(1.645, abs=0.01)


def test_label_pct_from_salt_mass():
    r = analyze(product_from_text("Состав:\nМагния цитрат 500 мг 125%"))
    assert "label_pct_salt:magnesium" in codes(r)


def test_same_amount_rows_summed_in_one_section_reconciled_across_sections_and_premix_expanded():
    r = analyze(make(["Витамин C 100 мг", "Витамин C 100 мг"]))      # две строки одного раздела — два источника
    assert _dose(r, "vit_c") == 200
    r = analyze(product_from_text("Состав: витамин C 100 мг\nПри употреблении БАД будет поступать:\nВитамин C 100 мг"))
    assert _dose(r, "vit_c") == 100 and not any(c.startswith("amount_conflict") for c in codes(r))
    r = analyze(make(["витаминный премикс (витамин C, витамин D3, витамин B6)", "магния стеарат"]))
    no_amount = [f.ingredient for f in r.findings if f.code == "no_amount"]
    assert no_amount == ["витамин C", "витамин D3", "витамин B6"]
    assert find_nutrient("магния стеарат") is None


def test_salt_fractions_match_formulas():
    import subprocess, sys
    from pathlib import Path
    root = Path(__file__).resolve().parents[1]
    assert subprocess.run([sys.executable, str(root / "tools" / "import" / "build_salts.py"), "--check"]).returncode == 0


# --- аудит 2026-12-04: сумма по физическим источникам, без ложных связей, интервалы, гидраты, порядок строк ---
def _rng(r, nid):
    n = next(n for n in r.nutrients if n.nutrient_id == nid)
    return round(n.low, 1), round(n.daily_amount, 1)


def _p(rows, units_per_day=1):
    from bad_checker.models import Ingredient, Product
    return analyze(Product(name="t", ingredients=[Ingredient(*r) for r in rows], units_per_day=units_per_day))


@pytest.mark.parametrize("rows, k, dose", [
    ([("Магний (из цитрата)", 100, "мг"), ("Магний (из бисглицината)", 100, "мг")], 1, 200),
    ([("Магний", 500, "мг"), ("Магний", 500, "мг")], 1, 1000),
    ([("Магний", 300, "мг"), ("Магний", 300, "мг")], 2, 1200),
    ([("Магний", 100, "мг"), ("Магний", 100.5, "мг")], 1, 200.5),
    ([("Магний", 0.1, "г"), ("Магний", 100, "мг")], 1, 200),
])
def test_independent_sources_are_added_even_with_equal_amounts(rows, k, dose):
    r = _p(rows, k)
    assert _rng(r, "magnesium") == (dose, dose)
    assert ("over_upper:magnesium" in codes(r)) == (dose > 800)


def test_each_salt_links_only_to_its_own_declaration():
    r = analyze(product_from_text("Состав:\nМагния цитрат 500 мг (в пересчете на магний 80 мг)\n"
                                  "Магния лактат 600 мг (в пересчете на магний 80 мг)"))
    assert _rng(r, "magnesium") == (160, 160)
    # «Магний 70 мг» без пометки пересчёта — самостоятельный источник, а не пересчёт обеих солей
    r = _p([("Магния цитрат", 500, "мг"), ("Магния лактат", 600, "мг"), ("Магний", 70, "мг")])
    lo, hi = _rng(r, "magnesium")
    assert lo > 170 and hi > 210


def test_as_salt_is_a_source_not_a_child_and_order_does_not_matter():
    import itertools
    a = _p([("Magnesium citrate", 500, "мг"), ("Magnesium (as magnesium bisglycinate)", 100, "мг")])
    b = _p([("Magnesium (as magnesium bisglycinate)", 100, "мг"), ("Magnesium citrate", 500, "мг")])
    assert _rng(a, "magnesium") == _rng(b, "magnesium") == (151.8, 180.8)
    rows = [("Магния цитрат", 500, "мг"), ("Магний (бисглицинат)", 100, "мг"), ("Магния оксид", 200, "мг"), ("Магний", 50, "мг")]
    assert len({_rng(_p(list(x)), "magnesium") for x in itertools.permutations(rows)}) == 1


def test_raw_with_two_amounts_does_not_make_salt_elemental():
    from bad_checker.parser import product_from_dict
    p = product_from_dict({"ingredients": [
        {"name": "Магния цитрат", "amount": 500, "unit": "мг", "raw": "Магния цитрат 500 мг, в пересчете на магний 80 мг"},
        {"name": "(в пересчете на магний", "amount": 80, "unit": "мг"}]})
    assert _rng(analyze(p), "magnesium") == (80, 80)


@pytest.mark.parametrize("name, dose", [
    ("Магния хлорид гексагидрат", (119.6, 119.6)), ("Магния хлорид (6-водный)", (119.6, 119.6)),
    ("Магния хлорид MgCl2·6H2O", (119.6, 119.6)), ("Магния хлорид безводный", (255.3, 255.3)),
    ("Магния сульфат гептагидрат", (98.6, 98.6)), ("Магния хлорид", (119.6, 255.3)),
])
def test_named_hydrate_selects_formula(name, dose):
    assert _rng(_p([(name, 1000, "мг")]), "magnesium") == dose


def test_interval_kept_definite_and_possible_excess():
    r = _p([("Магния цитрат", 6000, "мг")])
    n = r.nutrients[0]
    assert "over_upper_possible:magnesium" in codes(r) and "over_upper:magnesium" not in codes(r)
    assert n.ratio_upper > 1 > n.ratio_upper_min and n.to_dict()["daily_min"] == pytest.approx(622.2, abs=0.1)
    r = _p([("Цинка глюконат", 60, "мг")])           # 12,9–14,3% цинка: 7,7–8,6 мг при 15% АУП = 1,8 мг — не «мало»
    assert not any(c.startswith(("low_content", "low_possible")) for c in codes(r))
    r = _p([("Магния хлорид", 400, "мг")])             # 47,8–102 мг магния: 15% АУП = 60 мг — может быть ниже
    assert "low_possible:magnesium" in codes(r) and "low_content:magnesium" not in codes(r)


def test_total_row_reconciles_and_sections_are_not_added():
    assert _rng(_p([("Магний (из цитрата)", 50, "мг"), ("Магний (из оксида)", 30, "мг"), ("Магний всего", 80, "мг")]), "magnesium") == (80, 80)
    r = _p([("Магний (из цитрата)", 50, "мг"), ("Магний (из оксида)", 30, "мг"), ("Итого магний", 100, "мг")])
    assert "amount_conflict:magnesium" in codes(r) and _rng(r, "magnesium") == (80, 100)
    r = analyze(product_from_text("Состав: магния цитрат 500 мг\nСодержание в 1 таблетке:\nМагний 80 мг"))
    assert _rng(r, "magnesium") == (80, 80) and "compound_mass" not in codes(r)
    r = analyze(product_from_text("Состав: магний 100 мг\nСодержание в 1 таблетке:\nМагний 150 мг"))
    assert "amount_conflict:magnesium" in codes(r) and _rng(r, "magnesium") == (100, 150)


def test_part_of_row_is_not_added():
    r = analyze(product_from_text("Состав:\nВитамин E 10 мг (в т.ч. d-альфа-токоферол 5 мг)"))
    assert _rng(r, "vit_e") == (10, 10)


def test_second_nutrient_of_a_salt_counts_only_if_present_on_its_own():
    r = _p([("Кальция аскорбат", 500, "мг")])
    assert [n.nutrient_id for n in r.nutrients] == ["vit_c"]
    r = _p([("Кальция карбонат", 500, "мг"), ("Кальция аскорбат", 500, "мг")])
    assert _rng(r, "calcium") == (247.2, 251.5)       # 200 мг из карбоната + 47–51 мг из аскорбата


@pytest.mark.parametrize("name, amount, unit, nid, dose", [
    ("Витамин E", 100, "МЕ", "vit_e", (45, 67)), ("d-альфа-токоферол", 100, "МЕ", "vit_e", (67, 67)),
    ("dl-альфа-токоферола ацетат", 100, "МЕ", "vit_e", (45, 45)),
    ("Ретинола ацетат", 1, "мг", "vit_a", (872, 872)), ("Ретинола пальмитат", 1, "мг", "vit_a", (545.8, 545.8)),
    ("Ретинола ацетат", 1000, "МЕ", "vit_a", (300, 300)),               # МЕ — уже в ретиноле, доля эфира не применяется
    ("Пиридоксаль-5-фосфат", 10, "мг", "vit_b6", (6.4, 6.8)), ("Кальция L-метилфолат", 400, "мкг", "folate", (354.9, 354.9)),
    ("Тиамина бромид", 2, "мг", "vit_b1", (1.2, 1.5)), ("Марганца сульфат гептагидрат", 10, "мг", "manganese", (2.0, 2.0)),
])
def test_vitamin_forms_and_new_salts(name, amount, unit, nid, dose):
    assert _rng(_p([(name, amount, unit)]), nid) == dose


def test_every_salt_name_finds_its_nutrient_and_formula():
    import json
    from bad_checker.analyzer import salt_info, DATA_DIR
    from bad_checker.models import Ingredient
    for s in json.loads((DATA_DIR / "special.json").read_text(encoding="utf-8"))["salts"]:
        n = find_nutrient(s["name"])
        assert n and n["id"] == s["nutrient"], s["name"]
        assert (salt_info(n, Ingredient(s["name"], 100, "мг", s["name"])) or {}).get("name") == s["name"], s["name"]


# --- аудит маркировки: отрицания, пустые значения, противоречия -----------------------------------------
def _checks(label, comp="Витамин C 100 мг", facts=None):
    from bad_checker.parser import product_from_text
    from bad_checker import Analyzer
    p = product_from_text(comp, label_text=label)
    p.facts = facts
    return {c["id"]: c["status"] for c in Analyzer().analyze(p).label_checks}


def test_label_placeholders_and_empty_values_not_ok():
    c = _checks("Срок годности: [срок]. Изготовитель: Турция. Импортер: нет данных. СГР отсутствует. "
                "Свидетельство о государственной регистрации № [номер] от [дата]. Противопоказания: нет.")
    assert c["label_shelf"] == "fail" and c["label_manufacturer"] == "fail" and c["label_importer"] == "fail"
    assert c["label_sgr"] == "advice"
    assert c["label_contra"] == "ok"          # «нет» — это сведение о противопоказаниях


def test_label_negations():
    c = _checks("Data Matrix отсутствует. Не содержит источника фенилаланина. Не заменяет питание. Знак EAC не нанесен.",
                comp="подсластитель Е951, витамин С 60 мг", facts={"datamatrix": "нет", "mode": "package", "slots": ["front", "back", "side1", "bottom"]})
    assert c["rf_datamatrix"] == "fail" and c["warn_aspartame"] == "fail"
    assert c["rf_misleading"] == "ok" and c["label_eac"] == "manual"


def test_label_photo_text_conflict_is_manual():
    assert _checks("Знак ЕАС на макете.", facts={"eac": "нет"})["label_eac"] == "manual"


def test_label_quantity_not_from_dosing():
    assert _checks("Рекомендации: принимать по 2 капсулы в день.")["label_quantity"] == "fail"
    assert _checks("60 капсул по 500 мг.")["label_quantity"] == "ok"


def test_sugar_and_sweetener_warning():
    c = _checks("Состав: сахар, подсластитель Е955. Содержит подсластитель.", comp="сахар, подсластитель Е955, витамин С 60 мг")
    assert c["warn_sweetener"] == "fail"
    c = _checks("Содержит сахар и подсластитель.", comp="сахар, подсластитель Е955, витамин С 60 мг")
    assert c["warn_sweetener"] == "ok"


def test_polyol_with_other_function_is_manual():
    c = _checks("x", comp="влагоудерживающий агент сорбит Е420 (1%), витамин С 60 мг")
    assert c["warn_sweetener"] == "manual" and c["warn_polyol"] == "manual"


def test_label_pct_for_every_active():
    from bad_checker.parser import product_from_text
    from bad_checker import analyze
    t = "Биологически активная добавка к пище.\nСостав:\nВитамин С — 60 мг (100% от суточной потребности);\nМагний — 100 мг."
    r = analyze(product_from_text(t, label_text=t))
    f = next(f for f in r.findings if f.code == "label_pct")
    assert "Магний" in f.message
    t = "Биологически активная добавка к пище.\nСостав:\nВитамин С — 60 мг (0% от суточной потребности)."
    assert "label_pct_mismatch:vit_c" in {f.code for f in analyze(product_from_text(t, label_text=t)).findings}
