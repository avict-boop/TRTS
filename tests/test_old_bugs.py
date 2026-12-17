"""Старые ошибки из прогонов аудита 17.12 (синтетические этикетки): масло тимьяна «АУП не установлен», омега-3
(ПНЖК ω-3 и строка «ЭПК + ДГК»), пищевые добавки без количества (оксид железа, сорбит Е420), мусорные строки
таблицы Hepalex. Одинаковость JS и Python — в test_js_parity.py (те же тексты в OLD_BUG_CASES)."""
from bad_checker import analyze
from bad_checker.parser import parse_composition_text, product_from_text

THYME = ("Состав: масло тимьяна, желатин.\nСодержание в 1 капсуле:\n"
         "Масло тимьяна измира нерафинированное (Origanum Onites L.) | 800 мг | АУП не установлен")
OMEGA = ("Состав: рыбий жир, желатин, глицерин.\nРекомендации по применению: детям с 11 лет и взрослым по 1 капсуле в день.\n"
         "Содержание в 1 капсуле:\nВсего полиненасыщенные жирные кислоты Омега-3 | 320 мг | 16%\n"
         "Эйкозапентаеновая кислота (ЭПК) | 180 мг\nДокозагексаеновая кислота (ДГК) | 120 мг\nЭПК + ДГК | 300 мг")
GUMMY = ("Состав: сахар, сорбитол (Е420 (i) (эмульгатор), желатин, красители: оксид железа красный, оксид железа черный, "
         "цинк (цинка цитрат) 3 мг.\nРекомендации по применению: детям с 4 лет по 1 пастилке в день.")
TABLE = ("Состав: масло подсолнечное, холина битартрат.\nПри употреблении 1 капсулы в организм будет поступать:\n"
         "Витамин Е | 20 мг ТЭ 40 мг ТЭ | 2001 | 1333\nХолин | 80 мг 160 мг | 323 | 162\nФлаволигнаны\n"
         "(в пересчете | 40 мг 80 мг | 2661 | 1331\nна силибин)\nЛипоевая кислота 15 мг | 1 | 1 | НФП3 не\n30 мг | 100 | 50\n"
         "Флавоноиды | 3 мг | 1 | 11 | установлены\n6 мг | 3\nАУП / РУСП / НФП не установлены\nГлутатион | 25 мг | 50 мг\n"
         "1 рекомендуемый уровень суточного потребления\nГлава II\nПриложение 5")
# хвост сноски склеен с названием: «²» перед точкой — не буква (в Python «²» считалось буквой — паритет с JS)
FOOTNOTE = "Состав:\nдля кормящих женщин (1-12 месяцев)²·². Витамин D3 12,5 мкг"
# «детям старше 14 лет»: запрет «только витамины и минеральные вещества…» — для детей от 3 до 14 лет (гл. II, разд. 1, п. 55)
TEEN = ("Состав: масло подсолнечное, экстракт плодов расторопши, витамин Е.\n"
        "Рекомендации по применению: детям старше 14 лет по 1 капсуле в день во время еды.\n"
        "Содержание в 1 капсуле: Флаволигнаны (в пересчете на силибин) 50 мг, Витамин Е 10 мг ТЭ")
KID12 = TEEN.replace("старше 14 лет", "с 12 лет")
OLD_BUG_CASES = [{"text": t} for t in (THYME, OMEGA, GUMMY, TABLE, FOOTNOTE, TEEN, KID12)]


def _run(text):
    p = product_from_text(text, units_per_day=1)
    return p, analyze(p)


def test_thyme_norm_not_set_is_info_not_unknown():
    _, r = _run(THYME)
    codes = {f.code: f for f in r.findings}
    assert "unknown_ingredient" not in codes
    f = codes["norm_not_set"]
    assert f.level.value == "info" and "50% разовой терапевтической дозы" in f.message and "п. 55" in f.basis


def test_omega3_total_and_combo_row():
    _, r = _run(OMEGA)
    got = {n.nutrient_id: n.daily_amount for n in r.nutrients}
    assert got["epa"] == 180 and got["dha"] == 120          # «ЭПК + ДГК 300 мг» не прибавлена к ЭПК
    assert abs(got["omega3"] - 0.32) < 1e-9                 # «Всего ПНЖК Омега-3» — это ω-3, а не все ПНЖК
    codes = {f.code for f in r.findings}
    assert not any("полиненасыщенные_жирные" in c for c in codes) and not [n for n in got if n.startswith("x_")]
    assert "group_conflict:omega3" not in codes
    # детям 11–14 лет омега-3 в БАД не допускается (Единые требования, гл. II, разд. 1, п. 55: от 3 до 14 лет —
    # только витамины, минеральные соли, пищевые волокна, про- и пребиотики, сырьё прил. 10) — это не ошибка
    assert "child_not_allowed:omega3" in codes


def test_food_additives_without_amount_are_not_sources():
    _, r = _run(GUMMY)
    codes = {f.code for f in r.findings}
    assert "form_not_allowed:iron" not in codes and "child_not_allowed:sorbitol" not in codes
    assert not [f for f in r.findings if f.code == "no_amount" and "железа" in (f.ingredient or "")]
    assert any(n.nutrient_id == "zinc" for n in r.nutrients)       # настоящий источник по-прежнему проверяется


def test_table_layout_garbage_rows_dropped():
    rows = [(i.name, i.amount) for i in parse_composition_text(TABLE) if i.block]
    assert rows == [("Витамин Е", 20), ("Холин", 80), ("Флаволигнаны (в пересчете на силибин)", 40),
                    ("Липоевая кислота", 15), ("Флавоноиды", 3), ("Глутатион", 25)]


def test_superscript_before_dot_is_not_a_letter():
    assert [(i.name, i.amount) for i in parse_composition_text(FOOTNOTE)] == [("Витамин D3", 12.5)]


def test_children_over_14_not_limited_to_vitamins():
    _, teen = _run(TEEN)
    _, kid = _run(KID12)
    tc, kc = {f.code for f in teen.findings}, {f.code for f in kid.findings}
    assert not [c for c in tc if c.startswith("child_not_allowed")]          # старше 14 лет — вне «от 3 до 14 лет»
    assert [c for c in kc if c.startswith("child_not_allowed")]              # с 12 лет — запрет действует
    assert any(c.startswith(("child_", "within:", "over_")) for c in tc)     # дозы для детей по-прежнему проверяются
