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


def test_duplicate_row_not_summed_and_premix_expanded():
    r = analyze(make(["Витамин C 100 мг", "Витамин C 100 мг"]))
    assert _dose(r, "vit_c") == 100
    r = analyze(make(["витаминный премикс (витамин C, витамин D3, витамин B6)", "магния стеарат"]))
    no_amount = [f.ingredient for f in r.findings if f.code == "no_amount"]
    assert no_amount == ["витамин C", "витамин D3", "витамин B6"]
    assert find_nutrient("магния стеарат") is None


def test_salt_fractions_match_formulas():
    import subprocess, sys
    from pathlib import Path
    root = Path(__file__).resolve().parents[1]
    assert subprocess.run([sys.executable, str(root / "tools" / "import" / "build_salts.py"), "--check"]).returncode == 0
