"""Повторный аудит c133d75: основа массы, источник йода, группы, единый предел, формы, гидраты."""
import pytest

from bad_checker import analyze
from bad_checker.models import Ingredient, Product
from bad_checker.parser import product_from_text
from bad_checker.report import pct_text

B = "Биологически активная добавка к пище. "


def nut(text, label=None):
    return {n.nutrient_id: n for n in analyze(product_from_text(text, label_text=label)).nutrients}


def codes(text, label=None):
    return {f.level.value[0] + ":" + f.code for f in analyze(product_from_text(text, label_text=label)).findings}


@pytest.mark.parametrize("text,nid,amount", [
    ("Состав: Магний из цитрата 100 мг, Магний из бисглицината 100 мг", "magnesium", 200),
    ("Состав: Магний (из цитрата) 100 мг, Магний (из бисглицината) 100 мг", "magnesium", 200),
    ("Состав: Йод из йодида калия 301 мкг", "iodine", 301),
    ("Состав: Йод (из йодида калия) 301 мкг", "iodine", 301),
    ("Состав: Цинк из оксида цинка 20 мг", "zinc", 20),
    ("Состав: Йодид калия 100 мкг", "iodine", 76.45),           # масса соли
])
def test_amount_basis_from_salt(text, nid, amount):
    assert round(nut(text)[nid].daily_amount, 2) == amount


@pytest.mark.parametrize("src,want", [
    ("пресноводных водорослей", "c:over_upper:iodine"),           # ВДУ 300
    ("морских водорослей", "o:within:iodine"),                     # ВДУ 1000 (сноска к прил. 5)
    ("ламинарии", "o:within:iodine"),
    ("водорослей", "w:over_upper_possible:iodine"),                # происхождение не установлено
])
def test_iodine_source(src, want):
    assert want in codes(f"Состав: Йод из {src} 500 мкг")


def test_group_total_with_breakdown_and_repeat():
    got = codes("Состав:\nМетионин + цистин 2 г\nв том числе метионин 1 г\nцистин 1 г")
    assert "c:over_upper:x_метионин_цистин" not in got and "o:within:x_метионин_цистин" in got
    p = Product(name="t", ingredients=[Ingredient("L-метионин", 2, "г", block=0), Ingredient("Метионин", 2, "г", block=1)])
    r = analyze(p)
    assert {n.nutrient_id: n.daily_amount for n in r.nutrients} == {"x_метионин_цистин": 2}


def test_phenylalanine_tyrosine_group():
    n = nut("Состав:\nФенилаланин 4 г\nТирозин 3 г")["x_фенилаланин_тирозин"]
    assert (n.daily_amount, n.upper) == (7, 6.9)
    assert "c:over_upper:x_фенилаланин_тирозин" in codes("Состав:\nФенилаланин 4 г\nТирозин 3 г")


def test_child_limit_in_table():
    n = nut("Состав:\nВитамин C 180 мг", B + "Девочкам от 7 до 10 лет.")["vit_c"]
    assert (n.upper, pct_text(n)) == (120, "150") and n.limit_note.startswith("детям 7-10")
    f = nut("Состав:\nФолаты 650 мкг", B + "Детям от 11 до 14 лет.")["folate"]
    assert (f.upper_min, f.upper, pct_text(f)) == (600, 700, "93–108")


def test_vitamin_k_forms_and_infant_age():
    assert "w:form_not_allowed:vit_k" in codes("Состав:\nVitamin K (menadione) 50 mcg", B + "Взрослым.")
    assert "w:form_not_allowed:vit_k" not in codes("Состав:\nВитамин K (фитоменадион) 50 мкг", B + "Взрослым.")
    assert "w:form_not_allowed:vit_k" not in codes("Состав:\nВитамин K (менахинон) 50 мкг", B + "Взрослым.")
    assert "w:form_not_allowed:vit_k" in codes("Состав:\nВитамин K (менахинон) 10 мкг", B + "Детям от 2 до 3 лет.")
    got = codes("Состав:\nВитамин C 30 мг", B + "Детям с 6 месяцев.")
    assert "w:child_age_unsupported" in got and "o:within:vit_c" not in got and "i:child_dose_unchecked:vit_c" in got


def test_hydrate_applies_to_second_target():
    n = nut("Состав:\nКалия оротат моногидрат 100 мг\nКалий 10 мг")
    assert round(n["potassium"].daily_amount, 2) == 28.42 and round(n["orotic_acid"].daily_amount, 2) == 73.56
    assert round(nut("Состав:\nКалия оротат 100 мг\nКалий 10 мг")["potassium"].daily_amount, 2) == 30.13


@pytest.mark.parametrize("comp,label,want", [
    ("Подсластитель E950 501 мг/кг", "Таблетки. ", "w:additive_level:E950"),          # твёрдые — 500 мг/кг
    ("Подсластитель E950 500 мг/кг", "Таблетки. ", None),
    ("Экстракт шиповника, подсластитель E950 450 мг/кг", "Жидкий растительный сироп. ", "w:additive_level:E950"),  # 350; 2 г/кг — только витамины/минералы
    ("Подсластитель E950 400 мг/л", "Жидкость. Плотность 1,20 кг/л. ", None),          # 333,33 мг/кг
    ("Подсластитель E950 300 мг/л", "Жидкость. Плотность 0,80 кг/л. ", "w:additive_level:E950"),   # 375 мг/кг > 350
    ("Подсластитель E950 300 мг/л", "Жидкость. ", "w:additive_unit:E950"),             # нет плотности
    ("E320 250 мг/кг, E321 250 мг/кг", "Капсулы. ", "w:additive_sum"),                 # 0,625 + 0,625 = 1,25
    ("E320 150 мг/кг, E321 150 мг/кг", "Капсулы. ", None),
])
def test_additive_levels(comp, label, want):
    got = {c for c in codes("Состав: " + comp, label + B) if c[0] in "wc" and "additive" in c}
    assert got == ({want} if want else set()), got


def label(text, label_text=None, facts=None):
    p = product_from_text(text, label_text=label_text)
    p.facts = facts
    return {i["id"]: i["status"] for i in analyze(p).label_checks}


@pytest.mark.parametrize("sgr,status", [
    ("СГР ещё не оформлено.", "advice"),
    ("Свидетельство о государственной регистрации не получено.", "advice"),
    ("СГР требуется.", "advice"),
    ("Свидетельство о государственной регистрации № [номер] от [дата].", "advice"),
    ("СГР № RU.77.99.11.003.R.000123.01.24 от 10.01.2024.", "ok"),
    ("Свидетельство о государственной регистрации № АМ.01.01.01.003.R.000097.02.24 от 29.02.2024 г.", "ok"),
])
def test_sgr_requires_number(sgr, status):
    assert label("Состав: Витамин C 50 мг", B + sgr)["label_sgr"] == status


def test_datamatrix_promise_and_sample():
    assert label("Состав: Витамин C 50 мг", B + "Здесь будет Data Matrix после печати.")["rf_datamatrix"] == "manual"
    assert label("Состав: Витамин C 50 мг", B + "Рекламный образец, не для продажи.", {"datamatrix": "нет"})["rf_datamatrix"] == "manual"
    # D16 (аудит 17.12): «нет» — ошибка, только если сняты все стороны упаковки; одно фото этикетки — не доказано
    assert label("Состав: Витамин C 50 мг", B, {"datamatrix": "нет"})["rf_datamatrix"] == "manual"
    full = {"datamatrix": "нет", "mode": "package", "slots": ["front", "back", "side1", "bottom"]}
    assert label("Состав: Витамин C 50 мг", B, full)["rf_datamatrix"] == "fail"


def test_dose_base_is_not_package_quantity_and_pct_required():
    t = "Содержание в 1 капсуле: Магний 500 мг"
    got = label(t, t)
    assert got["label_quantity"] == "fail" and got["bav_amounts"] == "fail"
    t2 = "Содержание в 1 капсуле: Магний 500 мг (125% от АУП). 60 капсул по 0,5 г."
    got = label(t2, t2)
    assert got["label_quantity"] == "ok" and got["bav_amounts"] == "ok"


@pytest.mark.parametrize("dose,err", [
    ({"units_per_day": 2, "amounts_per_unit": "false"}, "daily_dose.amounts_per_unit"),
    ({"units_per_day": "иногда"}, "daily_dose.units_per_day"),
    ({"units_per_day": 0}, "daily_dose.units_per_day"),
    ({"units_per_day": True}, "daily_dose.units_per_day"),
])
def test_json_input_types_strict(dose, err):
    from bad_checker.parser import InputError, product_from_dict
    with pytest.raises(InputError, match=err.replace(".", r"\.")):
        product_from_dict({"ingredients": ["Магний 500 мг"], "daily_dose": dose})


def test_json_input_valid_values():
    from bad_checker.parser import product_from_dict
    mg = lambda d: analyze(product_from_dict({"ingredients": ["Магний 500 мг"], "daily_dose": d})).nutrients[0].daily_amount
    assert mg({"units_per_day": 2, "amounts_per_unit": False}) == 500
    assert mg({"units_per_day": 2, "amounts_per_unit": True}) == 1000
    assert mg({"units_per_day": 1.5}) == 750


def test_no_label_is_not_compliant():
    r = analyze(Product(name="t", ingredients=[Ingredient("Витамин C", 50, "мг")]))
    assert "label_missing" in {f.code for f in r.findings if f.level.value == "warning"} and r.verdict != "СООТВЕТСТВУЕТ"


def test_esters_and_names_from_annex():
    n = nut(("Состав: альфа-токоферила ацетат 30 мг, трихолина цитрат 500 мг, инозитол 500 мг, "
                                       "ПАБК 50 мг, флаволигнаны 50 мг, среднецепочечные жирные кислоты 1 г"))
    assert set(n) >= {"vit_e", "choline", "inositol", "paba", "flavolignans"}
    assert n["vit_e"].daily_amount == pytest.approx(27.33, abs=0.01) and n["vit_e"].low == pytest.approx(13.67, abs=0.01)
    assert n["choline"].daily_amount == pytest.approx(0.3115, abs=0.001)
