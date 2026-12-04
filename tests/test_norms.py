"""Нормы из документов: Приложение 5 Единых требований, Приложение 7 ТР ТС 021/2011."""
import pytest

from bad_checker import analyze
from bad_checker.analyzer import find_nutrient
from bad_checker.parser import product_from_text


def run(text, per_day=1):
    return analyze(product_from_text(text, units_per_day=per_day, label_text=""))


def levels(r, prefix):
    return {(f.level.value, f.code) for f in r.findings if f.code.startswith(prefix)}


# --- Приложение 5: значения перенесены из документа --------------------------------------
@pytest.mark.parametrize("nid,adequate,upper", [
    ("vit_c", 90, 900), ("vit_d", 10, 15), ("vit_e", 15, 150), ("vit_b12", 3, 9), ("copper", 1, 3),
    ("chromium", 50, 250), ("iodine", 150, 300), ("inositol", 500, 1500), ("astaxanthin", 2, 6),
    ("caffeine", 50, 150), ("synephrine", 5, 30), ("glucosamine", 700, 1500),
])
def test_annex5_values(nid, adequate, upper):
    n = next(i for i in __import__("bad_checker.analyzer", fromlist=["load_db"]).load_db("nutrients")["items"] if i["id"] == nid)
    assert (n["adequate"], n["upper"]) == (adequate, upper)


def test_min_15_percent_rule():
    assert ("warning", "low_content:vit_c") in levels(run("Витамин C 10 мг"), "low")          # 11% < 15%
    assert not levels(run("Витамин C 15 мг"), "low")                                          # 17%
    # для вспомогательных веществ (сахара, волокна) правило не применяется
    assert ("info", "low:sucrose") in levels(run("Сахароза 1 г"), "low")


def test_iron_sex_specific_upper():
    assert ("warning", "over_upper_sex:iron") in levels(run("Железо 30 мг"), "over")     # > 20 (муж), ≤ 40 (жен)
    assert ("critical", "over_upper:iron") in levels(run("Железо 45 мг"), "over")
    assert not levels(run("Железо 15 мг"), "over")


def test_sport_only():
    assert ("warning", "sport_only:creatine") in levels(run("Креатин моногидрат 3 г"), "sport")


@pytest.mark.parametrize("text,amount", [
    ("Bifidobacterium lactis 5×10⁹ КОЕ", 5e9), ("Лактобактерии 2 млрд КОЕ", 2e9), ("L. rhamnosus 1 x 10^9 CFU", 1e9),
])
def test_probiotics_cfu(text, amount):
    r = run(text)
    assert r.nutrients and r.nutrients[0].daily_amount == amount


def test_probiotic_over_upper():
    assert ("critical", "over_upper:lactobacilli") in levels(run("Lactobacillus acidophilus 1 x 10^10 CFU"), "over")


# --- Приложение 7 ТР ТС 021/2011 ----------------------------------------------------------
@pytest.mark.parametrize("text,expected", [
    ("Экстракт травы эфедры 50 мг", {("critical", "prohibited:p334")}),
    ("Tribulus terrestris 500 mg", {("critical", "prohibited:p336")}),           # якорцы
    ("Барбарис корень 100 мг", {("critical", "prohibited:p35")}),                 # запрещены корни и кора
    ("Барбарис плоды 100 мг", {("info", "prohibited:p35")}),                      # плоды — не запрещены
    ("Барбарис экстракт 100 мг", {("warning", "prohibited:p35")}),                # часть не указана
    ("Мак 1 г", {("warning", "prohibited:p182")}),                                # «все части, кроме семян»
    ("Гуммиарабик (эмульгатор)", set()),                                           # E414, не акация
    ("Acacia gum 5 mg", set()),
    ("Bacillus coagulans 1 x 10^9 CFU", {("critical", "prohibited:micro_bacillus")}),
    ("Kava kava root", {("critical", "prohibited:p225")}),
])
def test_annex7(text, expected):
    assert levels(run(text), "prohibited") == expected


def test_single_component_rule():
    assert levels(run("Экстракт женьшеня 200 мг"), "prohibited") == {("warning", "prohibited:s7")}
    multi = run("Экстракт женьшеня 200 мг\nВитамин C 90 мг\nЦинк 10 мг")
    assert levels(multi, "prohibited") == {("info", "prohibited:s7")}


def test_short_names_not_searched_in_label_text():
    # «борец» (аконит) и «мак» — обычные слова: в тексте этикетки вне состава не ищутся
    r = analyze(product_from_text("Состав:\nВитамин C 90 мг", label_text="Настоящий борец с усталостью. Маковое поле."))
    assert not levels(r, "prohibited")


def test_new_aliases():
    for name, nid in [("Мио-инозитол", "inositol"), ("Астаксантин", "astaxanthin"), ("Альфа-липоевая кислота", "lipoic_acid"),
                      ("Ресвератрол", "resveratrol"), ("Куркумин", "curcumin"), ("Gamma-oryzanol", "oryzanol")]:
        assert (find_nutrient(name) or {}).get("id") == nid, name


# --- ТР ТС 029/2012, прил. 2: перечень разрешённых пищевых добавок ------------------------
@pytest.mark.parametrize("text,expected", [
    ("Краситель E123", {("critical", "additive:E123")}),          # амарант — нет в перечне
    ("Е 330 лимонная кислота", set()),
    ("E160a (бета-каротин)", set()),
    ("E905c(i)", {("warning", "additive_not_for_bad:E905c")}),   # глазирователь: в прил. 6 нет строки для БАД
    ("E250 нитрит натрия", {("warning", "additive_not_for_bad:E250")}),
    ("E129", {("info", "additive_level:E129")}),                   # краситель: максимальный уровень для БАД
    ("Витамин E 150 мг", set()),                                  # не добавка E150
    ("E171", {("info", "additive:E171")}),
    ("Пропилпарабен", {("critical", "additive:E216")}),
])
def test_additives(text, expected):
    assert levels(run(text), "additive") == expected
    assert {c for _, c in levels(run(text), "additive")} == {c for _, c in expected}


def test_additives_count():
    from bad_checker.analyzer import load_db
    db = load_db("additives")
    # 360 индексов Приложения 2, из них 17 исключены Решением Совета ЕЭК от 29.08.2023 № 84
    assert len(db["permitted"]) == 343 and len(db["excluded"]) == 17
    assert not set(db["permitted"]) & set(db["excluded"])
    assert not [n for n in db["permitted"].values() if n.lower().startswith("исключено")]


# --- маркировка БАД ---------------------------------------------------------------------
def test_real_label_passes_labeling():
    from pathlib import Path
    text = (Path(__file__).parent / "fixtures" / "proceive_ai.txt").read_text(encoding="utf-8")
    r = analyze(product_from_text(text))
    # маркировка полная; % на этикетке посчитаны от АУП Решения № 299, а по ТР ТС 022, ст. 4.9, п. 9–10 — от прил. 2
    # (одно замечание на все вещества); витамин C (225% от 80 мг) не сходится ни с одним основанием
    assert sorted(f.code for f in r.findings if f.code.startswith("label")) == ["label_pct_basis", "label_pct_mismatch:vit_c"]


def test_label_pct_parsed_after_te_and_parentheses():
    """«12 мг ТЭ | 80%» и «15 мкг (600 МЕ) | 150%» — % АУП с этикетки не теряется."""
    ings = {i.name: i.label_pct for i in product_from_text(
        "Состав:\nВитамин E | 12 мг ТЭ | 80% *\nВитамин D3 | 15 мкг (600 МЕ) | 150% * **\nМагний | 100 мг | 25%").ingredients}
    assert ings == {"Витамин E": 80, "Витамин D3": 150, "Магний": 25}


def test_tech_additive_is_not_nutrient_source():
    """«кальция фосфат (агент антислеживающий)» — пищевая добавка: «не указано количество» не выводится."""
    r = analyze(product_from_text("Состав: инулин; кальция фосфат (агент антислеживающий)."))
    assert "no_amount" not in {f.code for f in r.findings}
    r2 = analyze(product_from_text("Состав: инулин; кальция фосфат."))
    assert "no_amount" in {f.code for f in r2.findings}


def test_label_pct_basis_by_law():
    """% на этикетке БАД — от прил. 2 ТР ТС 022 (ст. 4.9, п. 9–10); вещества нет в прил. 2 — от АУП Решения № 299;
    для детей — от потребности возрастной группы (п. 9, абз. 2)."""
    ok = analyze(product_from_text("Состав:\nВитамин C | 180 мг | 300%\nСелен | 50 мкг | 71%\nКоэнзим Q10 | 100 мг | 333%"))
    assert not [f for f in ok.findings if f.code.startswith("label_pct_")]
    aup = analyze(product_from_text("Состав:\nВитамин C | 180 мг | 200%\nЦинк | 15 мг | 125%"))   # от АУП Решения № 299
    f = [f for f in aup.findings if f.code.startswith("label_pct_")]
    assert [x.code for x in f] == ["label_pct_basis"]
    assert "Витамин C — 200% → 300%" in f[0].message and "Цинк — 125% → 100%" in f[0].message
    bad = analyze(product_from_text("Состав:\nВитамин C | 180 мг | 225%"))                     # ни от одного основания
    assert any(f.code == "label_pct_mismatch:vit_c" and "300%" in f.message for f in bad.findings)
    kid = analyze(product_from_text("Состав:\nВитамин C | 50 мг | 83%", label_text="Детям с 3 до 6 лет по 1 таблетке"))
    assert [f.code for f in kid.findings if f.code.startswith("label_pct_")] == ["label_pct_basis"]   # 50 мг детям 3–6 лет — не 83%


def test_label_pct_required():
    r = analyze(product_from_text("Состав:\nВитамин C 90 мг", label_text="Биологически активная добавка к пище. Витамин C 90 мг."))
    assert "label_pct" in {f.code for f in r.findings}
    r2 = analyze(product_from_text("Состав:\nВитамин C 90 мг", label_text="Витамин C 90 мг (100% от АУП)"))
    assert "label_pct" not in {f.code for f in r2.findings}


# --- формы веществ (прил. 7 и 9 Единых требований) ------------------------------------------
@pytest.mark.parametrize("text,bad", [
    ("Магния оксид 100 мг", False), ("Магния пидолат 100 мг", False), ("Магния таурат 100 мг", False),
    ("тримагния цитрат", False), ("Кальций углекислый 500 мг", False), ("Железа сахарат 14 мг", False),
    ("Цинка пиколинат 10 мг", False), ("Хрома трикарбонат 50 мкг", True),
])
def test_forms(text, bad):
    assert any(f.code.startswith("form_not_allowed") for f in run(text).findings) == bad


def test_alias_boundaries():
    assert find_nutrient("Медицинский уголь") is None
    assert find_nutrient("Железа сахарат")["id"] == "iron"
    assert (find_nutrient("Лютеина") or {}).get("id") == "lutein"


# --- БАД для детей (п. 55, прил. 9, 10; МР 2.3.1.0253-21) ---------------------------------
def child(text, label):
    return analyze(product_from_text(text, label_text=label))


def test_child_detection():
    from bad_checker.analyzer import detect_audience
    assert detect_audience("Рекомендации: детям от 3 до 7 лет по 1 таблетке")["kind"] == "child"
    assert detect_audience("Противопоказания: детский возраст до 14 лет. Хранить в недоступном для детей месте")["kind"] == "adult"
    assert detect_audience("Взрослым и детям старше 14 лет по 1 капсуле")["kind"] == "adult"
    assert detect_audience("Специализированная пищевая продукция для питания спортсменов")["kind"] == "sport"


def test_child_rules():
    r = child("Витамин D3 10 мкг\nЖелезо 12 мг\nКофеин 20 мг\nЭкстракт эхинацеи 50 мг\nШиповник плоды 100 мг",
              "Рекомендации по применению: детям от 3 до 7 лет по 1 таблетке в день.")
    c = {f.code for f in r.findings}
    assert {"audience_child", "child_over:iron", "child_not_allowed:caffeine", "child_plant"} <= c   # железо > 10 мг (100%)
    assert "child_over:vit_d" not in c                                                               # 10 ≤ 15 мкг


def test_child_under_3():
    r = child("Витамин C 30 мг\nМята 5 мг\nРомашка 10 мг", "Детям с 1,5 лет по 1 саше в день.")
    c = {f.code for f in r.findings}
    assert "child_over:vit_c" in c                  # > 50% потребности 1–2 лет (45 мг → 22,5 мг)
    assert sum(f.code == "child_plant" for f in r.findings) == 1   # мята — нельзя, ромашка — можно


# --- СПП для спортсменов (ТР ТС 027/2012) ----------------------------------------------------
def test_sport_product():
    r = child("Кофеин 180 мг\nКреатин моногидрат 5 г", "Специализированная пищевая продукция для питания спортсменов. Курс 1 месяц.")
    c = {f.code for f in r.findings}
    assert "audience_sport" in c and "over_upper:caffeine" not in c and "sport_only:creatine" not in c   # ВДУ кофеина в СПП 200 мг
    assert "label_not_drug" not in c and "label_sport_duration" not in c
    plain = run("Кофеин 180 мг\nКреатин моногидрат 5 г")
    assert {"over_upper:caffeine", "sport_only:creatine"} <= {f.code for f in plain.findings}


def test_excluded_additive_is_violation():
    """E201 (сорбат натрия) исключён из перечня Решением № 84: до конца переходного периода (Решение № 8) —
    предупреждение с условиями перехода, после — нарушение; E202 (сорбат калия) разрешён."""
    import datetime
    from bad_checker.analyzer import load_db
    r = analyze(product_from_text("Состав: инулин, консервант сорбат натрия (E201), регулятор кислотности E330"))
    f = [x for x in r.findings if x.code == "additive:E201"]
    in_transition = datetime.date.today().isoformat() < load_db("additives")["_meta"]["excluded_transition"]["until"]
    assert f and f[0].level.value == ("warning" if in_transition else "critical") and "Сорбат натрия" in f[0].message
    assert "№ 84" in f[0].message
    assert not [x for x in r.findings if x.code == "additive:E330" and x.level.value == "critical"]
    r2 = analyze(product_from_text("Состав: инулин, консервант сорбат калия (E202)"))
    assert not [x for x in r2.findings if x.code == "additive:E202" and x.level.value == "critical"]


def test_reference_names_are_clean():
    """Названия в справочниках — без следов импорта: сносок, обрывков «в том числе», обрезки посреди слова, «то же»."""
    import re
    from bad_checker.analyzer import load_db
    nutr = load_db("nutrients")["items"]
    for n in nutr:
        for v in (n["name"], n.get("group") or ""):
            assert not re.search(r"<\d+>|в том числе|^В т\.ч\.|\s{2,}|[,;:]$", v), v
            assert v[:1].isupper() or v[:1].isdigit() or v.startswith(("L-", "D-")), v
        assert not any("в том числе" in a for a in n["aliases"]), n["id"]
        assert n["name"].count("(") == n["name"].count(")"), n["name"]
    names = {n["id"]: n["name"] for n in nutr}
    assert names["omega3"] == "ПНЖК семейства ω-3" and names["x_гумминовые_кислоты"] == "Гуминовые кислоты"
    assert names["oleuropein"] == "Олеуропеин (иридоиды)" and names["dihydroquercetin"].startswith("Дигидрофлавонолы")
    groups = {n["id"]: n["group"] for n in nutr}
    assert groups["anthraquinones"] != "Фенольные кислоты" and groups["x_пектин_камеди_каррагинаны_агар_агар_гумм"] == "Пищевые волокна"
    for p in load_db("prohibited")["items"]:
        assert (p.get("parts") or "").strip() not in ('- " -', "то же"), p["id"]
        src = p.get("latin_source") or ""
        assert "\n" not in src, p["id"]
        w = src.split()
        if len(w) > 1 and w[1][:1].isalpha() and not re.match(r"^([A-Z][a-z]*\.|L|DC|Nees|Sm|Nutt|Willd|Afzel|Schltdl)", w[1]):
            assert w[1][:1].islower(), src          # вид — со строчной буквы
    for pl in load_db("special")["plants_children"]:
        assert pl["latin"] != "то же" and pl["parts"].lower() != "то же" and pl["parts"] and not pl["latin"].endswith(","), pl


# --- аудит норм (norm-probes): источник йода, пол, возраст, диапазоны МР, прил. 9 -------------------
B = "Биологически активная добавка к пище. "


def codes(text, label):
    return {f.level.value[0] + ":" + f.code for f in analyze(product_from_text("Состав:\n" + text, label_text=B + label)).findings}


@pytest.mark.parametrize("text,label,want,not_want", [
    ("Йод из морских водорослей 500 мкг", "Взрослым.", {"o:within:iodine"}, {"c:over_upper:iodine"}),       # сноска <2>: 1000 мкг
    ("Йод из морских водорослей 1001 мкг", "Взрослым.", {"c:over_upper:iodine"}, set()),
    ("Йод 500 мкг", "Взрослым.", {"c:over_upper:iodine"}, set()),                                          # обычный источник: 300
    ("Йод из морских водорослей 200 мкг\nКалия йодид 200 мкг", "Взрослым.", {"w:over_upper_possible:iodine"}, set()),
    ("Йод (источник — йодид калия) 20 мкг", "Детям от 2 до 3 лет.", {"c:child_under3_excluded:iodine"}, set()),
    ("Калий (цитрат калия) 50 мг", "Детям от 2 до 3 лет.", {"c:child_under3_excluded:potassium"}, set()),
    ("Магний 30 мг", "Детям от 2 до 3 лет.", set(), {"c:child_under3_excluded:magnesium"}),
    ("Витамин K (менадион) 60 мкг", "Взрослым.", {"w:form_not_allowed:vit_k"}, set()),
    ("Фолиевая кислота 650 мкг", "Детям от 11 до 14 лет. Для девочек.", {"w:child_over_possible:folate"},
     {"c:child_over:folate", "c:over_upper:folate"}),                                                      # 300–350 мкг × 200%
    ("Фтор 1,9 мг", "Для детей от 3 до 6 лет. Для девочек.", {"o:within:fluorine"}, {"c:child_over:fluorine"}),
    ("Фтор 1,9 мг", "Для детей от 3 до 6 лет.", {"w:child_over_possible:fluorine"}, set()),                # 0,9 (м) / 1,0 (д)
    ("Магний 100 мг", "Детям с 6 месяцев.", {"w:child_age_unsupported"}, {"c:child_over:magnesium"}),
    ("Витамин C 210 мг", "Детям от 15 до 17 лет.", {"i:audience_child", "c:child_over:vit_c"}, set()),
    ("Пищевые волокна 30 г", "Детям от 3 до 6 лет.", set(), {"c:child_over:x_пищевые_волокна"}),
    ("Магний 50 мг", "Для детей от 1.5 до 3 лет.", {"c:child_over:magnesium"}, set()),                     # «1.5» — не конец фразы
    ("Витамин C 10 мг", "Для детей от 3 до 6 лет.", {"o:within:vit_c"}, {"w:low_content:vit_c"}),          # 20% от 50 мг
    ("Витамин C 180 мг", "Девочкам от 7 до 10 лет.", {"c:child_over:vit_c"}, set()),                       # 200% от 60 мг
    ("Железо 25 мг", "Для мужчин.", {"c:over_upper:iron"}, set()),
    ("Селен 10 мкг", "Рекомендовано мужчинам.", {"w:low_content:selenium"}, set()),
    ("Железо 2 мг", "Рекомендовано женщинам.", {"w:low_content:iron"}, set()),
    ("Селен 20 мкг", "Взрослым.", {"o:within:selenium"}, set()),
])
def test_norm_probes(text, label, want, not_want):
    got = codes(text, label)
    assert want <= got and not (not_want & got), got


@pytest.mark.parametrize("text,label,want,not_want", [
    ("Мельдоний 50 мг", "Взрослым.", {"c:prohibited:meldonium"}, set()),
    ("Инактивированные дрожжи Candida utilis 50 мг", "Взрослым.", {"i:prohibited:micro_candida"}, {"c:prohibited:micro_candida"}),
    ("Аспергиллус 50 мг", "Взрослым.", {"w:prohibited:micro_candida"}, set()),               # жизнеспособность не указана
    ("Живые культуры Candida 10 мг", "Взрослым.", {"c:prohibited:micro_candida"}, set()),
    ("Каладиум двухцветный (корневище) 30 мг", "Взрослым.", {"c:prohibited:p121"}, set()),   # исключение — другой вид
    ("Каладиум съедобный (корневище) 30 мг", "Взрослым.", {"i:prohibited:p121"}, set()),
    ("Анис обыкновенный (корни) 10 мг", "Детям от 4 до 6 лет.", {"w:child_plant"}, set()),    # в прил. 10 — только плоды
    ("Экстракт плодов аниса обыкновенного 10 мг", "Детям от 4 до 6 лет.", set(), {"w:child_plant"}),
    ("Корень женьшеня 50 мг\nВода очищенная (технологический носитель) 100 мг", "Взрослым.", {"w:prohibited:s7"},
     {"i:unknown_ingredient"}),                                                               # вода — не второй компонент
    ("Кофеин 180 мг", "Специализированная пищевая продукция для питания спортсменов.", {"o:within:caffeine"}, set()),
    ("Бор (борная кислота) 2 мг", "Специализированная пищевая продукция для питания спортсменов.", {"w:sport_not_listed:boron"}, set()),
    ("Калия оротат 300 мг", "Взрослым.", {"o:within:orotic_acid"}, {"i:unknown_ingredient"}),
    ("Магния хелат 100 мг", "Взрослым.", {"i:low_possible:magnesium"}, set()),                # доля неизвестна: 0–100 мг
])
def test_norm_probes_composition(text, label, want, not_want):
    lbl = label if label.startswith("Специализ") else B + label
    got = {f.level.value[0] + ":" + f.code for f in analyze(product_from_text("Состав:\n" + text, label_text=lbl)).findings}
    assert want <= got and not (not_want & got), got


def test_category_conflict_and_iron_ii_phosphate():
    r = analyze(product_from_text("Состав:\nКофеин 180 мг", label_text="БАД. Специализированная пищевая продукция для питания спортсменов."))
    got = {f.code for f in r.findings}
    assert "audience_conflict" in got and "audience_sport" not in got and "over_upper:caffeine" in got   # нормы БАД: 150 мг
    fe = analyze(product_from_text("Состав:\nЖелеза (II) фосфат 100 мг", label_text=B + "Взрослым.")).nutrients[0]
    assert (round(fe.daily_min, 1), round(fe.daily_amount, 1)) == (33.4, 46.9)                         # Fe3(PO4)2·8H2O … безводный


@pytest.mark.parametrize("text,mg", [
    ("Состав: Магний 500 мг\nПри употреблении 1 таблетки в сутки поступает: Магний 500 мг", 500),   # два раздела — одно и то же
    ("Состав: Магний 500 мг\nПри употреблении 2 капсул в сутки поступает:\nМагний 500 мг", 500),
    ("Магний 100 мг\nМагний 100 мг", 200),                                                         # две самостоятельные строки
])
def test_content_table_header_variants(text, mg):
    assert {n.nutrient_id: n.daily_amount for n in analyze(product_from_text(text)).nutrients} == {"magnesium": mg}
