"""Аудит db420b5: регрессии основы массы, заголовков таблиц, источника йода, плотности, сумм добавок, групп и упаковки."""
import pytest

from bad_checker import analyze
from bad_checker.analyzer import _fmt, density
from bad_checker.parser import product_from_text


def run(text, label=None, facts=None):
    p = product_from_text(text, label_text=label if label is not None else text)
    p.facts = facts
    return analyze(p)


def nut(text, label=None):
    return {n.nutrient_id: n for n in run(text, label).nutrients}


def msgs(r, prefix):
    return [f for f in r.findings if f.code.startswith(prefix)]


def check(r, cid):
    return next(c for c in r.label_checks if c["id"] == cid)


def test_powder_of_salt_is_salt_mass():
    assert nut("Состав: Порошок из оксида магния 850 мг")["magnesium"].daily_amount == pytest.approx(512.55, abs=0.01)
    assert nut("Состав: Магний из цитрата 100 мг, Магний из бисглицината 100 мг")["magnesium"].daily_amount == 200


@pytest.mark.parametrize("head", ["Содержание в 1 капсуле", "Содержание в одной капсуле", "Содержание в капсуле"])
def test_equivalent_table_headings_are_one_declaration(head):
    assert nut(f"Состав: магния цитрат, магний 500 мг.\n{head}: Магний 500 мг")["magnesium"].daily_amount == 500


def test_iodine_not_marine_is_general_limit():
    n = nut("Состав: Йод из йодида калия (без морских водорослей) 500 мкг")["iodine"]
    assert n.upper == 300
    assert nut("Состав: Йод из ламинарии 500 мкг")["iodine"].upper == 1000


@pytest.mark.parametrize("text,v", [
    ("Сироп. Состав: глицерин (плотность 1,26 г/мл), E950 300 мг/л. Плотность продукта 0,80 кг/л", 0.8),
    ("Сироп. Плотность продукта 0,80 кг/л. Состав: глицерин (плотность 1,26 г/мл)", 0.8),
    ("Плотность глицерина 1,26 г/мл. Плотность 0,80 кг/л.", 0.8),
    ("Плотность глицерина 1,26 г/мл.", None),
    ("плотность при 20 °С 1,1 г/мл", 1.1),
])
def test_density_belongs_to_product(text, v):
    assert density(text) == v


def test_e950_density_order_independent():
    for label in ("Сироп. Состав: глицерин (плотность 1,26 г/мл), E950 300 мг/л. Плотность продукта 0,80 кг/л.",
                  "Сироп. Плотность продукта 0,80 кг/л. Состав: глицерин (плотность 1,26 г/мл), E950 300 мг/л."):
        r = run("Состав: глицерин, E950 300 мг/л", label)
        assert any("375 мг/кг" in f.message for f in msgs(r, "additive_level:E950"))


def test_antioxidant_sum_counts_each_additive_once():
    r = run("Состав: E320 200 мг/кг, E321 200 мг/кг.\nСодержание в 1 капсуле: E320 200 мг/кг, E321 200 мг/кг", "Капсулы.")
    assert not msgs(r, "additive_sum")
    r = run("Состав: E320 и E321 — по 250 мг/кг каждый", "Капсулы.")
    assert "1,25" in msgs(r, "additive_sum")[0].message
    r = run("Состав: E320 201 мг/кг, E321 200 мг/кг", "Капсулы.")
    assert "1,003" in msgs(r, "additive_sum")[0].message


def test_antioxidant_single_limit_is_group_limit():
    r = run("Состав: E320 250 мг/кг", "Капсулы.")
    assert msgs(r, "additive_level:E320")[0].level.value == "info" and "в пределах" in msgs(r, "additive_level:E320")[0].message


def test_chewable_vitamin_tablets_category():
    lab = "Жевательные таблетки из витаминов и минеральных веществ. Состав: E950 {} мг/кг."
    ok = msgs(run("Состав: E950 2000 мг/кг", lab.format(2000)), "additive_level:E950")
    assert ok[0].level.value == "info" and "в пределах" in ok[0].message
    over = msgs(run("Состав: E950 2001 мг/кг", lab.format(2001)), "additive_level:E950")
    assert over[0].level.value == "warning" and "2 г/кг" in over[0].message and "жидкие" not in over[0].message


def test_group_total_conflicts_with_parts():
    r = run("Состав: Метионин + цистин 2 г\nМетионин 2 г\nЦистин 2 г")
    assert [f.level.value for f in msgs(r, "group_conflict")] == ["warning"]
    assert not msgs(r, "within:x_метионин") and not msgs(r, "over_upper:x_метионин")
    n = {x.nutrient_id: x for x in r.nutrients}["x_метионин_цистин"]
    assert (n.low, n.daily_amount) == (2, 4)


def test_sport_unknown_sex_limit_matches_text():
    n = nut("Состав: Железо 25 мг", "БАД для спортсменов. Капсулы.")["iron"]
    assert n.upper_min == 20 and n.ratio_upper == 1.25 and "мужчин" in n.limit_note


def test_infant_no_adult_basis():
    r = run("Состав: Витамин C 2 мг, Селен 20 мкг", "БАД для детей с 6 месяцев.")
    codes = {f.code for f in r.findings}
    assert "low_content:vit_c" not in codes and "child_dose_unchecked:vit_c" in codes
    assert sum(c.startswith("child_dose_unchecked:selenium") for c in [f.code for f in r.findings]) == 1


def test_small_amounts_not_zero():
    assert (_fmt(0.0004), _fmt(0.012), _fmt(1.25)) == ("0,0004", "0,012", "1,25")


@pytest.mark.parametrize("label,facts,status", [
    ("Материал: PET 01.", {}, "manual"),
    ("Материал: PET 99.", {}, "fail"),
    ("Материал: PET 99.", {"mode": "package"}, "fail"),
    ("Материал: PET 01.", {"mode": "package", "pack": "нет"}, "manual"),
    ("Материал: PET 01.", {"pack": "есть"}, "ok"),
    ("01 PET\n21 PAP\n70 GL\n72 GL", {}, "manual"),
    ("Материал: ПП 5.", {}, "manual"),
    ("Материал: PP 06.", {}, "fail"),
])
def test_package_material_code_pairs(label, facts, status):
    r = run("Состав: витамин C 50 мг", "БАД. Состав: витамин C 50 мг. " + label, facts)
    assert check(r, "package_marks")["status"] == status


def test_legibility_not_assessed_without_facts():
    r = run("Состав: витамин C 50 мг", "БАД. Состав: витамин C 50 мг.", {"mode": "package"})
    assert check(r, "pkg_legibility")["status"] == "manual"
    r = run("Состав: витамин C 50 мг", "БАД. Состав: витамин C 50 мг.", {"mode": "package", "legibility": []})
    assert check(r, "pkg_legibility")["status"] == "ok"
