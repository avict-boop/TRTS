"""Единицы приёма для всех форм БАД (textprep.js, aiextract.js, labelcheck.py, engine.js).

Основа таблицы («Содержание в 1 нажатии», «в 100 г», «в суточной порции (10 г)») и приём («по 1 мармеладке
2 раза в день») сравниваются по ключу единицы. Разные единицы — только через соотношение, напечатанное на
этикетке; без него доза не подтверждена. Тексты синтетические, по образцу разных макетов."""
import json
import shutil
import subprocess
from pathlib import Path

import pytest

from bad_checker import analyze
from bad_checker.parser import product_from_text

ROOT = Path(__file__).parent.parent
NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(NODE is None, reason="Node.js не установлен")


def node(js, data):
    res = subprocess.run([NODE, "-e", js, str(ROOT)], input=json.dumps(data, ensure_ascii=False),
                         capture_output=True, text=True, timeout=60)
    assert res.returncode == 0, res.stderr
    return json.loads(res.stdout)


DOSING = r"""
const T = require(process.argv[1] + "/site/js/textprep.js");
const cases = JSON.parse(require("fs").readFileSync(0, "utf8"));
process.stdout.write(JSON.stringify(cases.map((t) => T.dosing(t))));
"""


def dosing(texts):
    return node(DOSING, texts)


def mult(d):
    return d["perDay"] if d["perUnit"] else 1


# 17 форм × 3 основы: на 1 единицу, на 2 единицы, на суточную дозу (жидкость и порошок — 5 и 100 мл/г)
FORMS = [("Капсула", "капсуле", "капсулах"), ("Таблетка", "таблетке", "таблетках"), ("Пастилка", "пастилке", "пастилках"),
         ("Саше", "саше", "саше"), ("Стик", "стике", "стиках"), ("Драже", "драже", "драже"),
         ("Мерная ложка", "мерной ложке", "мерных ложках"), ("Ампула", "ампуле", "ампулах"), ("Флакон", "флаконе", "флаконах"),
         ("Мармелад", "мармеладке", "мармеладках"), ("Жевательная резинка", "жевательной резинке", "жевательных резинках"),
         ("Леденец", "леденце", "леденцах"), ("Спрей", "нажатию", "нажатиях"), ("Полоска", "полоске", "полосках"),
         ("Капли", "капле", "каплях")]


def matrix():
    out = []
    for form, one, many in FORMS:
        use = f"1 {one} 2 раза в день"
        out += [(form, "1 " + ("нажатии" if form == "Спрей" else one), use, 2), (form, "2 " + many, use, 1), (form, "суточной дозе", use, 1)]
    for form, u in [("Жидкость", "мл"), ("Порошок", "г")]:
        use = f"5 {u} 2 раза в день"
        out += [(form, f"5 {u}", use, 2), (form, f"100 {u}", use, 0.1), (form, "суточной дозе", use, 1)]
    return out


def test_forms_matrix_all_calculated():
    cases = matrix()
    res = dosing([f"БАД к пище. Содержание в {b}: витамин С 10 мг. Рекомендации по применению: взрослым по {u}." for _, b, u, _ in cases])
    bad = [(f, b, want, mult(d), d.get("unverified")) for (f, b, _, want), d in zip(cases, res)
           if not d["found"] or d.get("unverified") or abs(mult(d) - want) > 1e-9]
    assert len(cases) == 51 and not bad


# неоднозначно → доза не подтверждена (unverified); однозначно → рассчитано
SAFEGUARDS = [
    ("100 г", "по 1 мерной ложке 2 раза в день", None),               # ложка и граммы — соотношения нет
    ("5 г", "по 5 мл 2 раза в день", None),                           # мл и г не взаимозаменяемы
    ("0 г", "по 5 г 2 раза в день", None),                            # основа 0
    ("1 полоске", "по 1 нажатию 2 раза в день", None),                # разные единицы
    ("1 нажатии", "по 1 нажатию 2 раза в день", 2),
    ("100 г", "по 1 мерной ложке (5 г) 2 раза в день", 0.1),          # соотношение напечатано
    ("5 г", "по 5 г 2 раза в день через день", 2),                    # на день приёма — с пометкой
]


def test_safeguards():
    res = dosing([f"Содержание в {b}: витамин С 10 мг. Рекомендации {u}." for b, u, _ in SAFEGUARDS])
    for (b, u, want), d in zip(SAFEGUARDS, res):
        if want is None:
            assert d.get("unverified"), (b, u, d)
        else:
            assert d["found"] and not d.get("unverified") and abs(mult(d) - want) < 1e-9, (b, u, d)
    assert "не ежедневный" in res[-1]["note"]


def test_plain_regimen_with_child_group_is_adult_group():
    d = dosing(["Содержание в 1 леденце: витамин С 10 мг. Рекомендации по 1 леденцу 2 раза в день. Детям по 1 леденцу 1 раз в день."])[0]
    assert d["perDay"] == 2 and not d.get("unverified")
    assert sorted((g["kind"], g["units_per_day"]) for g in d["groups"]) == [("adult", 2), ("child", 1)]


# по образцу реальных макетов (без названий)
LAYOUTS = [
    ("спрей: нажатие, объём в скобках — пояснение",
     "Рекомендации по применению: взрослым по 1 нажатию на дозатор-распылитель (0,15 мл) непосредственно в рот 1 раз в день во время еды.\n"
     "Биологически активное вещество | Содержание в 1 нажатии на дозатор (0,15 мл) | % от РУСП\nВитамин D3 | 25 мкг | 500", 1),
    ("спрей: приём в мл, основа — нажатие с объёмом",
     "Рекомендации по применению: взрослым по 0,15 мл (одно нажатие дозатора) в день во время еды.\n"
     "Биологически активное вещество | Содержание в 1 нажатии дозатора (0,15 мл) (суточной дозировке) | % от РУСП\nВитамин D3 | 10 мкг | 200", 1),
    ("порошок: вода для растворения — не приём",
     "Рекомендации по применению: взрослым 10 г порошка (деление «20 мл» в мерной ложке) растворить в стакане (200 мл) воды, "
     "тщательно перемешать, принимать 1 раз в день.\nБиологически активные вещества | Содержание в суточной порции (10 г) | % от РУСП\nЦинк | 10 мг | 67", 1),
    ("капли: «развести в 200 мл воды» — не основа",
     "Рекомендации по применению: взрослым по 1 капле (0,05 мл) в день во время еды, предварительно развести в 200 мл воды.\n"
     "Биологически активные вещества | Содержание в 1 капле 0,05 мл (суточной дозировке) | %\nЙод | 0,15 мг | 100", 1),
    ("жевательная пастилка — прилагательное перед единицей",
     "Состав 1 жевательной пастилки | Железо | 8,5 мг.\nРекомендации по применению: взрослым по 2 жевательные пастилки в день.", 2),
    ("пищевая ценность на 100 г — не основа",
     "Пищевая ценность в 100 г: белки 0 г, жиры 50 г.\nСодержание в 1 капсуле: витамин Е 10 мг.\nРекомендации: по 1 капсуле 2 раза в день.", 2),
    ("форма выпуска во флаконе — не основа",
     "Форма выпуска: капли в 30 мл флаконе.\nСостав 1 мл: витамин D3 10 мкг.\nРекомендации: по 20 капель (1 мл) в день.", 1),
    ("саше и стик — одна единица; вода — не приём",
     "Содержание в 1 саше: витамин С 100 мг.\nРекомендации: по 1 стику в день, растворив в 200 мл воды.", 1),
    ("gummies", "Serving size: 2 gummies. Vitamin C 20 mg. Take 2 gummies daily.", 1),
    ("штуки и таблетка", "Содержание в 1 таблетке: витамин С 10 мг. Рекомендации: по 2 шт. 2 раза в день.", 4),
    ("впрыскивание", "Содержание в 2 впрыскиваниях: витамин В12 5 мкг. Рекомендации: по 1 впрыскиванию 2 раза в день.", 1),
    ("«состав на 1 капсулу»", "Состав на 1 капсулу: витамин С 10 мг. Рекомендации: по 1 капсуле 3 раза в день.", 3),
    ("ампула с объёмом", "Содержание в 1 мл: витамин С 10 мг. Рекомендации: по 1 ампуле (10 мл) в день.", 10),
    ("порция из 2 капсул", "Содержание в 1 порции (2 капсулы): витамин С 10 мг. Рекомендации: по 2 капсулы 2 раза в день.", 2),
]


@pytest.mark.parametrize("name,text,want", LAYOUTS, ids=[c[0] for c in LAYOUTS])
def test_layouts(name, text, want):
    d = dosing([text])[0]
    assert d["found"] and not d.get("unverified") and abs(mult(d) - want) < 1e-9, d


def test_two_column_daily_portion_keeps_groups():
    d = dosing(["Рекомендации по применению: детям старше 14 лет по 1 капсуле в день во время еды, взрослым по 2 капсулы в день во время еды.\n"
                "Биологически активные вещества | Содержание в суточной порции 1 капсула | 2 капсулы | % от АУП\nВитамин Е | 25 мг | 50 мг | 100"])[0]
    assert d["perDay"] == 2 and d["perUnit"]
    assert sorted((g["kind"], g["units_per_day"]) for g in d["groups"]) == [("adult", 2), ("child", 1)]


def test_teaspoon_and_measuring_spoon_differ():
    d = dosing(["Содержание в 1 чайной ложке: витамин С 10 мг. Рекомендации: по 1 мерной ложке 2 раза в день."])[0]
    assert d.get("unverified")


PARITY = r"""
const T = require(process.argv[1] + "/site/js/textprep.js");
const du = JSON.parse(require("fs").readFileSync(process.argv[1] + "/bad_checker/data/rules.json", "utf8")).dose_units;
const words = JSON.parse(require("fs").readFileSync(0, "utf8"));
process.stdout.write(JSON.stringify({
  stems: du.units.flatMap(([key, stems]) => stems.map((s) => [key, s, T.unitKey(s)])),
  keys: T.UNITS.filter((u) => u.kind === "шт").map((u) => u.key),
  words: words.map((w) => T.unitKey(w)),
}));
"""
WORDS = ["капсуле", "жевательной пастилке", "мерных ложках", "чайной ложке", "нажатиях", "впрыскиванию", "полоске",
         "мармеладках", "жевательной резинке", "леденцу", "стику", "саше-пакету", "порции", "ампуле", "гранулы"]


def test_unit_vocabulary_parity_textprep_rules_python():
    r = node(PARITY, WORDS)
    assert [s for s in r["stems"] if s[0] != s[2]] == []
    rules_keys = {k for k, _, _ in r["stems"]}
    assert set(r["keys"]) - rules_keys <= {"шт", "шот"}            # «шт» и «шот» — только с границей слова (JS)
    from bad_checker.analyzer import _label_checker
    lc = _label_checker()
    assert [lc._unit_key(w) for w in WORDS] == r["words"]


BASIS_LABELS = [
    ("Содержание в 2 мерных ложках: витамин С 10 мг. Рекомендации: по 1 саше в день.", "na"),
    ("Содержание в 4 жевательных пастилках: витамин С 10 мг. Рекомендации: по 1 жевательной пастилке 2 раза в день.", "advice"),
    ("Содержание в 2 нажатиях: витамин D3 10 мкг. Рекомендации: по 1 нажатию 2 раза в день.", "ok"),
]
ENGINE = r"""
const fs = require('fs'), path = require('path'), root = process.argv[1];
const load = (n) => JSON.parse(fs.readFileSync(path.join(root, 'bad_checker/data', n + '.json'), 'utf8'));
const e = require(path.join(root, 'site/js/engine.js')).createEngine(Object.fromEntries(['rules', 'special', 'prohibited', 'additives', 'nutrients'].map((n) => [n, load(n)])));
process.stdout.write(JSON.stringify(JSON.parse(fs.readFileSync(0, 'utf8')).map((t) => {
  const c = e.analyze(e.productFromText(t, { label_text: t })).label_checks.find((x) => x.id === 'basis_dosing');
  return c ? c.status : 'na';
})));
"""


def test_basis_label_check_units_python_and_js():
    js = node(ENGINE, [t for t, _ in BASIS_LABELS])
    for (text, want), got_js in zip(BASIS_LABELS, js):
        p = product_from_text(text, label_text=text)
        c = [x for x in analyze(p).label_checks if x["id"] == "basis_dosing"]
        assert (c[0]["status"] if c else "na") == want == got_js, text


AI = r"""
const X = require(process.argv[1] + "/site/js/aiextract.js");
process.stdout.write(JSON.stringify(JSON.parse(require("fs").readFileSync(0, "utf8")).map(([unit, upi, ipd, units, ev, tr]) =>
  X.doseBasis({ dosing: { unit_name: unit, units_per_intake: upi, intakes_per_day: ipd, evidence: "" },
    amount_basis: { kind: "per_serving", units, evidence: ev }, transcript: tr || "" }))));
"""
AI_CASES = [
    (["нажатие", 1, 2, 1, "Содержание в 1 нажатии"], 2),
    (["нажатие", 1, 2, 1, "Содержание в 1 полоске"], None),
    (["мл", 0.15, 1, 1, "Содержание в 1 нажатии дозатора (0,15 мл)"], 1),
    (["мерная ложка", 1, 2, None, "Содержание в 100 г", "по 1 мерной ложке (5 г)"], 0.1),
    (["мерная ложка", 1, 2, None, "Содержание в 100 г"], None),
    (["мармеладка", 1, 2, 2, "Содержание в 2 мармеладках"], 1),
    (["шт", 2, 1, 2, "Содержание в 2 капсулах"], 1),
    (["жевательная пастилка", 1, 2, 1, "Содержание в 1 жевательной пастилке"], 2),
]


def test_ai_dose_basis_units():
    res = node(AI, [c for c, _ in AI_CASES])
    for (c, want), r in zip(AI_CASES, res):
        if want is None:
            assert r.get("unresolved"), (c, r)
        else:
            assert not r.get("unresolved") and abs(r["perDay"] - want) < 1e-9, (c, r)


UNVERIFIED = r"""
const fs = require('fs'), path = require('path'), root = process.argv[1];
const load = (n) => JSON.parse(fs.readFileSync(path.join(root, 'bad_checker/data', n + '.json'), 'utf8'));
const e = require(path.join(root, 'site/js/engine.js')).createEngine(Object.fromEntries(['rules', 'special', 'prohibited', 'additives', 'nutrients'].map((n) => [n, load(n)])));
const [text, why] = JSON.parse(fs.readFileSync(0, 'utf8'));
const p = e.productFromText(text, { units_per_day: 2, amounts_per_unit: true });
p.dose_unverified = why;
const r = e.analyze(p);
process.stdout.write(JSON.stringify({ verdict: r.verdict, codes: r.findings.map((f) => [f.level, f.code]) }));
"""


def test_unverified_dose_blocks_positive_conclusion_python_and_js():
    """Доза не подтверждена: ни «в норме», ни «соответствует»; превышение — только «возможно» (TRTS_BAD, п. 4)."""
    text, why = "Состав: витамин С 10 мг, витамин D3 100 мкг.", "приём в единицах «нажатие», а количества — на 1 «полоска»"
    js = node(UNVERIFIED, [text, why])
    p = product_from_text(text, label_text=text)
    p.units_per_day, p.amounts_per_unit, p.dose_unverified = 2, True, why
    r = analyze(p)
    py = {"verdict": r.verdict, "codes": [[f.level.value, f.code] for f in r.findings]}
    for res in (js, py):
        codes = {c for _, c in res["codes"]}
        assert "dose_unverified" in codes and "dose_unconfirmed:vit_c" in codes
        assert not any(c.startswith(("within:", "over_upper:", "child_over:")) for c in codes)
        assert "СООТВЕТСТВУЕТ (" not in res["verdict"]
        assert not any(lvl in ("ok", "critical") and c.split(":")[0] in ("within", "over_upper") for lvl, c in res["codes"])
    dose = lambda res: sorted(x for x in res["codes"] if x[1].startswith(("dose_", "over_", "within", "child_")))
    assert dose(js) == dose(py)
