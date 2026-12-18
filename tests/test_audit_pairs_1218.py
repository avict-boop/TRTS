"""Аудит 22 пар (18.12): разбор текста и ИИ дают одно заключение. Тексты синтетические, оба движка, без сети.

- копия текста для разбора состава: дата («от 01.08.2023 г.» — не 1,08 г), декларация пищевой ценности, название
  в кавычках («… D3 500 МЕ» — не строка), «E161(b)», плоский текст одной строкой, повтор оборотной стороны;
- компонент без количества: первая фраза или текст после «Состав:»;
- экстракт токоферола (E306) без назначения — «Проверить» (и при роли «вспомогательное» от ИИ);
- «вещество – функция» («фосфат кальция – носитель») — пищевая добавка, не источник нутриента;
- активность фермента (FCC, ед. активности) — «Проверить»; «41 ALU» (код упаковки) — нет;
- % суточной потребности в колонках по группам — «Проверить» (взрослые и дети) или справка;
- колонка таблицы, из которой ИИ взял числа («1 капсула | 2 капсулы»), и «одно нажатие» в соотношении единиц.
"""
import json
import shutil
import subprocess
import time
from pathlib import Path

import pytest

from bad_checker import analyze
from bad_checker.parser import composition_source, product_from_text

ROOT = Path(__file__).parent.parent
NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(NODE is None, reason="Node.js не установлен")

ENGINE = r"""
const fs = require('fs'), path = require('path'), root = process.argv[1];
const load = (n) => JSON.parse(fs.readFileSync(path.join(root, 'bad_checker/data', n + '.json'), 'utf8'));
const e = require(path.join(root, 'site/js/engine.js')).createEngine(Object.fromEntries(['rules', 'special', 'prohibited', 'additives', 'nutrients'].map((n) => [n, load(n)])));
const X = require(path.join(root, 'site/js/aiextract.js'));
const pack = (p) => { const r = e.analyze(p); return { ing: p.ingredients.map((i) => [i.name, i.amount, i.unit]), verdict: r.verdict,
  findings: r.findings.map((f) => [f.level, f.code]), nutrients: Object.fromEntries(r.nutrients.map((n) => [n.nutrient_id, n.daily_amount])) }; };
"""


def node(js, data):
    res = subprocess.run([NODE, "-e", js, str(ROOT)], input=json.dumps(data, ensure_ascii=False),
                         capture_output=True, text=True, timeout=60)
    assert res.returncode == 0, res.stderr
    return json.loads(res.stdout)


def both(texts, **opts):
    """Тексты → [(python, js)]: состав, заключение, замечания (уровень, код), суточные количества."""
    js = node(ENGINE + r"""
const o = JSON.parse(fs.readFileSync(0, 'utf8'));
process.stdout.write(JSON.stringify(o.texts.map((t) => pack({ ...e.productFromText(t), label_text: t, ...o.opts }))));""",
              {"texts": texts, "opts": opts})
    out = []
    for t, j in zip(texts, js):
        p = product_from_text(t, label_text=t)
        for k, v in opts.items():
            setattr(p, k, v)
        r = analyze(p)
        py = {"ing": [[i.name, i.amount, i.unit] for i in p.ingredients], "verdict": r.verdict,
              "findings": [[f.level.value, f.code] for f in r.findings],
              "nutrients": {n.nutrient_id: n.daily_amount for n in r.nutrients}}
        out.append((_norm(py), _norm(j)))
    return out


def _norm(rep):
    """Порядок замечаний в движках может различаться; 200 и 200.0 — одно число."""
    num = lambda v: None if v is None else round(float(v), 6)
    return {**rep, "ing": [[n, num(a), u] for n, a, u in rep["ing"]], "findings": sorted(map(list, rep["findings"])),
            "nutrients": {k: num(v) for k, v in rep["nutrients"].items()}}


def codes(rep, level=None):
    return {c for lv, c in rep["findings"] if level is None or lv == level}


HEAD = "Биологически активная добавка к пище «Тестовит D3 500 МЕ». Не является лекарством. "


def test_composition_source_drops_dates_nutrition_and_title():
    text = (HEAD + "Состав: масло подсолнечное, холекальциферол.\nСодержание в 1 капсуле: витамин D3 — 12,5 мкг.\n"
            "Пищевая ценность на 100 г: белки 0,6 г, жиры 0,9 г, углеводы 33,9 г.\n"
            "Свидетельство о государственной регистрации № RU.77.99.11.003.R.000001.08.23 от 01.08.2023 г.\n"
            "Изготовитель: ООО «Пример», Россия.")
    src = composition_source(text)
    assert "01.08.2023" not in src and "33,9" not in src and "500 МЕ»" not in src
    assert "12,5 мкг" in src and "Изготовитель" in src
    for py, js in both([text]):
        for rep in (py, js):
            assert [[n, a, u] for n, a, u in rep["ing"] if a is not None] == [["витамин D3", 12.5, "мкг"]], rep["ing"]
            assert "unknown_ingredient" not in codes(rep)
        assert py["ing"] == js["ing"] and py["findings"] == js["findings"]


def test_flat_text_composition_block_ends_at_next_section():
    # вся этикетка одной строкой (вставка с сайта): после «Рекомендаций» и «Изготовителя» — не состав
    text = ("Биологически активная добавка к пище «Тестомаг». Не является лекарством. Форма выпуска: таблетки массой 1450 мг. "
            "Область применения: в качестве биологически активной добавки к пище – дополнительного источника магния. "
            "Состав: цитрат магния, фосфат кальция – носитель (Е341), лютеин (E161(b), краситель). "
            "Рекомендации по применению: взрослым по 1 таблетке в день во время еды. "
            "При употреблении БАД в рекомендуемой дозировке в организм будет поступать: Магний | 200 мг | 50. "
            "Противопоказания: индивидуальная непереносимость компонентов, беременность, кормление грудью. "
            "Свидетельство о государственной регистрации № RU.77.99.11.003.R.000001.08.23 от 01.08.2023 г. "
            "Изготовитель: ООО «Пример», Россия, 105082, г. Москва, ул. Примерная, д.1.")
    assert len(text) > 300
    for py, js in both([text]):
        assert py["ing"] == js["ing"] and py["findings"] == js["findings"]
        names = [n for n, _, _ in py["ing"]]
        assert not [n for n in names if n in ("Россия", "105082", "беременность") or "Противопоказания" in n], names
        assert "фосфат кальция – носитель (Е341)" in names and any("E161b" in n for n in names), names
        assert [(n, a) for n, a, _ in py["ing"] if a is not None] == [("Магний", 200)]
        assert py["nutrients"] == {"magnesium": 200}
        # «вещество – функция» и «E161(b)» — пищевые добавки с функцией: ни «количество не указано», ни «E161 без буквы»
        assert not {"bav_amounts", "additive:E161", "no_amount"} & codes(py), py["findings"]


def test_composition_item_after_inline_head_and_first_sentence():
    texts = ["Биологически активная добавка к пище. Состав: мальтит Е965, витамин С — 60 мг. Слабительное средство.",
             "Состав: рыбий жир, глицерин, экстракт токоферола. При употреблении БАД в рекомендуемой дозировке "
             "в организм будет поступать: Омега-3 жирные кислоты | 300 мг"]
    (py1, js1), (py2, js2) = both(texts)
    assert py1["ing"] == js1["ing"] and py2["ing"] == js2["ing"]
    assert [n for n, _, _ in py1["ing"]][0] == "мальтит Е965", py1["ing"]
    assert "экстракт токоферола" in [n for n, _, _ in py2["ing"]], py2["ing"]


SIDES = ("[Лицевая сторона] " + HEAD + "Состав: масло тимьяна, масло мяты.\nПри употреблении БАД в рекомендуемой дозировке "
         "в организм будет поступать:\nМятное масло (ментол 40%) | 72 мг\n"
         "[Оборотная сторона] Текст идентичен тексту лицевой стороны: Состав: масло тимьяна, масло мяты.\n"
         "При употреблении БАД в рекомендуемой дозировке в организм будет поступать:\nМятное масло (ментол 40%) | 72 мг")


def test_identical_side_copy_counted_once():
    for py, js in both([SIDES]):
        assert py["ing"] == js["ing"]
        assert [a for _, a, _ in py["ing"] if a is not None] == [72], py["ing"]


TOCO = HEAD + "Состав: рыбий жир, желатин, глицерин, экстракт токоферола.\nСодержание в 1 капсуле: Омега-3 жирные кислоты — 300 мг."


def test_tocopherol_extract_without_function_needs_review():
    for py, js in both([TOCO]):
        assert py["findings"] == js["findings"]
        assert "ingredient_role" in codes(py, "warning") and "bav_amounts" not in codes(py), py["findings"]
        assert py["verdict"].startswith("ТРЕБУЕТ")
    # роль «вспомогательное», которую назначил ИИ, не заменяет функцию на этикетке
    js = node(ENGINE + r"""
const t = JSON.parse(fs.readFileSync(0, 'utf8'));
const p = e.productFromText(t);
p.ingredients = p.ingredients.map((i) => (/токоферол/.test(i.name) ? { ...i, role: 'excipient' } : i));
process.stdout.write(JSON.stringify(pack({ ...p, label_text: t })));""", TOCO)
    assert "ingredient_role" in codes(js, "warning")
    with_fn = TOCO.replace("экстракт токоферола", "экстракт токоферола (антиокислитель)")
    for py, js in both([with_fn]):
        assert "ingredient_role" not in codes(py) and "ingredient_role" not in codes(js)


def test_enzyme_activity_units_and_packaging_code():
    texts = [HEAD + "Состав: лактаза, мальтодекстрин.\nСодержание в 1 капсуле: лактаза — 4500 FCC.",
             HEAD + "Состав: экстракт пассифлоры, мальтодекстрин. 41 ALU. Содержание в 1 капсуле: экстракт пассифлоры — 100 мг."]
    (py1, js1), (py2, js2) = both(texts)
    assert "enzyme_activity" in codes(py1, "warning") and "enzyme_activity" in codes(js1, "warning")
    assert "enzyme_activity" not in codes(py2) and "enzyme_activity" not in codes(js2)
    t = time.time()
    both(["1" * 20000 + " FCC мг"])                  # без квадратичного перебора: число начинается только с первой цифры
    assert time.time() - t < 15


PCT = ("Биологически активная добавка к пище «Тестовит D3». Состав: масло оливковое, холекальциферол.\n"
       "Рекомендации по применению: взрослым и детям старше 3 лет по 1 капле в день.\n"
       "Биологически активное вещество | Содержание в 1 капле | % от РУСП для взрослых | % от НФП для детей старше 3 лет | "
       "для беременных и кормящих женщин\nВитамин D3 | 12,5 мкг (500 МЕ) | 250 | 83 | 83")


def test_percent_columns_by_group():
    pregnant = PCT.replace("% от НФП для детей старше 3 лет | ", "").replace("взрослым и детям старше 3 лет", "взрослым").replace(
        "| 250 | 83 | 83", "| 250 | 83")
    pregnant = pregnant.replace("для беременных и кормящих женщин", "% от НФП для беременных и кормящих женщин (дети — не принимать)")
    (py1, js1), (py2, js2) = both([PCT, pregnant])
    for rep in (py1, js1):
        assert "label_pct_groups" in codes(rep, "warning"), rep["findings"]
        assert not {c for c in codes(rep) if c.startswith("label_pct_mismatch") or c == "label_pct_basis"}
    assert py1["findings"] == js1["findings"] and py2["findings"] == js2["findings"]
    assert "label_pct_groups" not in codes(py2, "warning")


def test_ai_column_binding_and_word_numeral_ratio():
    js = node(r"""
const fs = require('fs'), path = require('path'), root = process.argv[1];
const src = fs.readFileSync(path.join(root, 'tests/dose_groups_runner.js'), 'utf8').split('const DOSE =')[0];
const { x, engine, X } = new Function('require', '__dirname', src + 'return { x, engine, X };')(
  require('module').createRequire(path.join(root, 'tests/dose_groups_runner.js')), path.join(root, 'tests'));
const T = "Биологически активная добавка к пище «Тестогепа»\nСостав: масло подсолнечное, витамин Е.\n" +
  "Рекомендации по применению: детям старше 14 лет по 1 капсуле в день, взрослым по 2 капсулы в день во время еды.\n" +
  "Вещество | Содержание в суточной порции 1 капсула | 2 капсулы | % от АУП\nВитамин Е | 25 мг ТЭ | 50 мг ТЭ | 333";
const act = (amount) => ({ name: "Витамин Е", name_ru: "витамин е", amount, unit: "мг ТЭ", alt: "", percent: 333, percent_basis: "АУП",
  evidence: "Витамин Е | 25 мг ТЭ | 50 мг ТЭ | 333", image: 1, box: null });
const run = (amount) => {
  const data = { page_type: "label", product: { name: "Тестогепа" }, transcript: T, ingredients: [], sections: [], doubts: [], actives: [act(amount)],
    dosing: { units_per_intake: 2, intakes_per_day: 1, unit_name: "капсула", evidence: "взрослым по 2 капсулы в день" },
    amount_basis: { kind: "per_day", units: null, evidence: "Содержание в суточной порции 1 капсула 2 капсулы" } };
  const f = x.fieldsFromAI({ data, checks: [], run: null, log: {} }), p = x.productFromFields(f), r = engine.analyze(p);
  return { daily: r.nutrients.filter((n) => n.nutrient_id === "vit_e").map((n) => [n.group, n.daily_amount]),
    pct: p.ingredients.filter((i) => i.amount != null).map((i) => i.label_pct ?? null), codes: r.findings.map((f) => f.code) };
};
const eq = (t) => Object.fromEntries(X.unitEquivalences([t]).entries());
process.stdout.write(JSON.stringify({ first: run(25), last: run(50),
  press: eq("взрослым по 0,15 мл (одно нажатие дозатора) в день"), drop: eq("по 0,03 мл (одна капля)") }));""", None)
    for case in ("first", "last"):
        daily = dict((g or "", round(v, 6)) for g, v in js[case]["daily"])
        assert sorted(daily.values()) == [25, 50], (case, js[case])      # взрослым 50 мг, детям с 14 лет 25 мг — какую колонку ни взял ИИ
        assert not [c for c in js[case]["codes"] if c.startswith("amount_check")], js[case]["codes"]
    assert js["first"]["pct"] == [None] and js["last"]["pct"] == [333]   # % — от последней колонки, не от «1 капсулы»
    assert js["press"]["нажатие→мл"] == [0.15] and js["drop"]["капля→мл"] == [0.03]
