import base64
from datetime import date
from pathlib import Path

import pytest

from bad_checker import analyze
from bad_checker.parser import extract_composition, product_from_text
from bad_checker.sgr import find_sgr, has_malformed_sgr

EXAMPLES = Path(__file__).parent.parent / "examples"


def codes(report):
    return {f.code for f in report.findings}


# --- СГР -------------------------------------------------------------------
def test_sgr_parse_valid():
    [n] = find_sgr("СГР № RU.77.99.11.003.R.001234.05.24 от ...")
    assert (n.country, n.kind, n.number, n.month, n.year) == ("RU", "11", "001234", 5, 2024)
    assert n.problems(date(2026, 1, 1)) == []


def test_sgr_cyrillic_letter_and_spaces():
    assert find_sgr("RU. 77. 99. 11. 003. Е. 012345. 11. 15")


@pytest.mark.parametrize("raw,problem", [
    ("RU.77.99.11.003.R.001234.13.24", "месяц"),
    ("RU.77.99.11.003.R.001234.05.30", "будущем"),
    ("RU.77.99.32.003.R.001234.05.24", "вида продукции"),
])
def test_sgr_problems(raw, problem):
    [n] = find_sgr(raw)
    assert any(problem in p for p in n.problems(date(2026, 11, 1)))


def test_sgr_malformed_detected():
    assert has_malformed_sgr("СГР RU.77.99.11.003.001234") is not None
    assert has_malformed_sgr("нет номера") is None


def test_sgr_in_report():
    r = analyze(product_from_text("Цинк 10 мг", label_text="СГР RU.77.99.11.003.R.001234.13.24"))
    assert "sgr_suspicious" in codes(r)


# --- разбор этикетки --------------------------------------------------------
def test_extract_composition_stops_at_label_sections():
    text = "БАД «X»\nСостав:\nЦинк 10 мг\nСелен 50 мкг\nРекомендации по применению: 1 таблетка\nСрок годности 2 года"
    block = extract_composition(text)
    assert "Цинк" in block and "Селен" in block and "Рекомендации" not in block
    assert [i.name for i in product_from_text(text).ingredients] == ["Цинк", "Селен"]


@pytest.mark.parametrize("claim", ["Помогает в лечении усталости", "Лечит простуду", "Излечивает от всех болезней"])
def test_medical_claims(claim):
    assert "medical_claim" in codes(analyze(product_from_text("Цинк 10 мг", label_text=claim)))


def test_no_medical_claim_false_positive():
    r = analyze(product_from_text("Цинк 10 мг", label_text="Не является лекарственным средством. Беречь от детей."))
    assert "medical_claim" not in codes(r)


# --- OCR ---------------------------------------------------------------------
def _ocr_available():
    try:
        from bad_checker.ocr import _deps
        _deps()
        return True
    except Exception:
        return False


@pytest.mark.skipif(not _ocr_available(), reason="Tesseract с русским языком не установлен")
def test_ocr_label_photo():
    from bad_checker import load_product
    r = analyze(load_product(EXAMPLES / "label_photo.png"))
    # витамин C 900 мг = ВДУ 900 мг (прил. 5) — не превышение
    assert {"prohibited:p334", "within:vit_c", "sgr_found"} <= codes(r)


# --- веб-API -----------------------------------------------------------------
def test_web_analyze_text():
    from bad_checker.web.server import handle_analyze
    res = handle_analyze({"name": "T", "composition_text": "Цинк 10 мг", "units_per_day": "3"})
    assert res["verdict"] == "НЕ СООТВЕТСТВУЕТ"
    assert res["nutrients"][0]["daily_amount"] == 30
    assert res["markdown"].startswith("# Анализ БАД: T")


@pytest.mark.parametrize("bad", [{"units_per_day": 0}, {"units_per_day": "abc"}, {"units_per_day": -1}, {"units_per_day": True},
                                 {"amounts_per_unit": "false"}, {"amounts_per_unit": 0}])
def test_web_analyze_rejects_bad_dosing(bad):
    """Неверные приёмы в сутки и «на единицу» — ошибка, а не подстановка 1 / True."""
    from bad_checker.web.server import handle_analyze
    with pytest.raises(ValueError):
        handle_analyze({"composition_text": "Цинк 10 мг", **bad})


def test_web_analyze_bool_false():
    from bad_checker.web.server import handle_analyze
    res = handle_analyze({"composition_text": "Цинк 10 мг", "units_per_day": 2, "amounts_per_unit": False})
    assert res["nutrients"][0]["daily_amount"] == 10


@pytest.mark.skipif(not _ocr_available(), reason="Tesseract с русским языком не установлен")
def test_web_analyze_image():
    from bad_checker.web.server import handle_analyze
    img = base64.b64encode((EXAMPLES / "label_photo.png").read_bytes()).decode()
    res = handle_analyze({"image": "data:image/png;base64," + img})
    assert "эфедр" in res["ocr_text"].lower()
    assert res["counts"]["critical"] >= 1


# --- турецкий -----------------------------------------------------------------
def test_turkish_normalization():
    from bad_checker.parser import normalize
    assert normalize("İÇİNDEKİLER Çinko, Bakır, Iyot") == "icindekiler cinko, bakir, iyot"


def test_turkish_label():
    from bad_checker import load_product
    r = analyze(load_product(EXAMPLES / "tr_label.txt", units_per_day=2))
    c = codes(r)
    assert {"prohibited:p334", "over_upper:vit_c", "over_upper:caffeine", "medical_claim", "label_not_russian"} <= c
    names = [i.name for i in r.product.ingredients]
    assert names[0] == "Magnezyum sitrat" and not any("Kullanım" in n for n in names)


def test_turkish_mandatory_disclaimer_is_not_a_claim():
    text = ("Takviye edici gıdalar ilaç değildir. Hastalıkların önlenmesi veya tedavi edilmesi "
            "amacıyla kullanılmaz.")
    assert "medical_claim" not in codes(analyze(product_from_text("Çinko 10 mg", label_text=text)))


# --- реальная этикетка (текст, распознанный с фото «Просеив Ф») -------------------------
def test_real_label_from_photo():
    from bad_checker.parser import fix_ocr_text
    text = fix_ocr_text((Path(__file__).parent / "fixtures" / "proceive_ocr.txt").read_text(encoding="utf-8"))
    r = analyze(product_from_text(text))
    c = codes(r)
    # по прил. 5 Единых требований: инозит ВДУ 1500 мг, B12 ВДУ 9 мкг — у продукта 2000 мг и 25 мкг
    crit = {f.code for f in r.findings if f.level.value == "critical"}
    assert crit == {"over_upper:inositol", "over_upper:vit_b12"}, c
    assert "label_not_drug" not in c          # «Не является лекарством»
    assert "sgr_found" in c and "sgr_suspicious" not in c   # армянский номер AM.01.01.01.003…
    names = [i.name for i in r.product.ingredients]
    assert "тримагния цитрат" in names and "колекальциферол" in names
    assert {"Магний", "Витамин B6", "Селен", "Витамин B12"} <= set(names)


def test_table_two_columns_and_label_pct():
    from bad_checker.parser import split_segment
    got = [(i.name, i.amount, i.unit, i.label_pct) for i in split_segment("Мио-инозитол] 2000 мг 400% *|| Астаксантин | 1 мг | 50% *")]
    assert got == [("Мио-инозитол", 2000, "мг", 400), ("Астаксантин", 1, "мг", 50)]


def test_amount_cross_check_with_label_pct():
    r = analyze(product_from_text("Состав: магний; цинк; селен; кальций\nМагний 196 мг 25% *\nЦинк 15 мг 125% *"))
    c = codes(r)
    assert "amount_check:magnesium" in c and "amount_check:zinc" not in c


def test_ocr_fixes():
    from bad_checker.parser import fix_ocr_text
    assert fix_ocr_text("Сосгав: x\nМагний 100 м! 25%\nКоэнзим 010\nВитамин BE 5мг\nСелен 50 мкr") == \
        "Состав: x\nМагний 100 мг 25%\nКоэнзим Q10\nВитамин B6 5 мг\nСелен 50 мкг"
