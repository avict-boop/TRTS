"""Аудит 18.12.2026 (версия .15) и доработки .17: дозировка (время суток, мг при основе в г, «0.5 мл», отрицание, дробь /0,
этапы курса, две таблицы и две колонки), повтор таблицы на порцию, невозможные даты, неполные предупреждения
(полиолы, аспартам), понижённое замечание сохраняет вещество — в обоих движках, где проверка есть в обоих."""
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
CAPS = "Биологически активная добавка к пище. Состав 1 капсулы: витамин C 100 мг. "


def node(js, data):
    res = subprocess.run([NODE, "-e", js, str(ROOT)], input=json.dumps(data, ensure_ascii=False),
                         capture_output=True, text=True, timeout=60)
    assert res.returncode == 0, res.stderr
    return json.loads(res.stdout)


ENGINE = r"""
const fs = require('fs'), path = require('path'), root = process.argv[1];
const load = (n) => JSON.parse(fs.readFileSync(path.join(root, 'bad_checker/data', n + '.json'), 'utf8'));
const e = require(path.join(root, 'site/js/engine.js')).createEngine(Object.fromEntries(['rules', 'special', 'prohibited', 'additives', 'nutrients'].map((n) => [n, load(n)])));
const T = require(path.join(root, 'site/js/textprep.js')), X = require(path.join(root, 'site/js/aiextract.js'));
"""

DOSING = ENGINE + r"""
process.stdout.write(JSON.stringify(JSON.parse(fs.readFileSync(0, 'utf8')).map((t) => T.dosing(t))));
"""

# (текст, ожидаемое perDay или None — доза не подтверждена, причина содержит …)
DOSE_CASES = [
    ("Взрослым по 1 капсуле утром и по 2 капсулы вечером в день.", 3),
    ("Взрослым по 1 капсуле утром и по 2 капсулы вечером в день. Продолжительность приёма 1 месяц.", 3),
    ("Рекомендации по применению: взрослым по 1 капсуле утром и 2 капсулы вечером во время еды.", 3),
    ("Утром по 1 капсуле, вечером по 2 капсулы во время еды.", 3),
    ("Взрослым по 1 капсуле утром и 1 капсуле вечером ежедневно.", 2),
    ("Взрослым по 1 капсуле 2 раза в день: утром и вечером.", 2),
    ("Взрослым по 1 капсуле в день утром.", 1),
    ("Не принимать по 3 капсулы сразу. Взрослым по 1 капсуле в день.", 1),
    ("Взрослым по 1 капсуле утром и по 5 мл вечером.", "разных единицах"),
    ("Взрослым по 1/0 капсулы в день.", "дробь"),
    ("Взрослым по 2 капсулы в день первую неделю, затем по 1 капсуле в день.", "этапы"),
]


@pytest.mark.parametrize("usage,want", DOSE_CASES, ids=[f"d{i}" for i in range(len(DOSE_CASES))])
def test_dosing_cases(usage, want):
    (d,) = node(DOSING, [CAPS + usage])
    if isinstance(want, str):
        assert d.get("unverified") and want in d["unverified"], d
    else:
        assert d["perDay"] == want and d["perUnit"] and d["found"] and not d.get("unverified"), d


def test_dosing_measures_and_bases():
    texts = [
        "БАД. Состав 100 г: белок 20 г. Взрослым по 500 мг в день во время еды.",
        "БАД. Состав 100 г: белок 20 г. Взрослым по 500 мг 2 раза в день.",
        "БАД. Состав 1 мл: йод 100 мкг. Взрослым по 0.5 мл 2 раза в день.",
        # две таблицы на разные порции — сверка; две колонки одной таблицы — нет
        "БАД. Содержание в 2 капсулах: витамин С 10 мг. Содержание в 1 капсуле: цинк 5 мг. Взрослым по 2 капсулы в день.",
        "БАД. Вещество | Содержание в 1 капсуле, мг | Содержание в 2 капсулах, мг | Экстракт | 300 | 600 | "
        "Взрослым по 2 капсулы в день.",
    ]
    d = node(DOSING, texts)
    assert abs(d[0]["perDay"] - 0.005) < 1e-12 and d[0]["found"]
    assert abs(d[1]["perDay"] - 0.01) < 1e-12
    assert d[2]["perDay"] == 1 and not d[2].get("unverified"), d[2]     # «0.5» — не конец фразы и не «по 0»
    assert "Несколько основ" in (d[3].get("unverified") or "")
    assert not d[4].get("unverified") and d[4]["found"], d[4]


REPEAT = ("Биологически активная добавка к пище. Состав 1 капсулы: | Масса | Омега-3 жирные кислоты | 780 мг | ЭПК | 384 мг | "
          "ДГК | 252 мг | Состав 1 капсулы: | Масса | Омега-3 жирные кислоты | 780 мг | ЭПК | 384 мг | ДГК | 252 мг | "
          "Взрослым по 2 капсулы в день.")


def test_repeated_portion_table_counted_once_python_and_js():
    js = node(ENGINE + r"""
const t = JSON.parse(fs.readFileSync(0, 'utf8'));
const r = e.analyze(e.productFromText(t, { units_per_day: 2, amounts_per_unit: true }));
process.stdout.write(JSON.stringify(Object.fromEntries(r.nutrients.map((n) => [n.nutrient_id, n.daily_amount]))));""", REPEAT)
    p = product_from_text(REPEAT, label_text=REPEAT)
    p.units_per_day, p.amounts_per_unit = 2, True
    py = {n.nutrient_id: n.daily_amount for n in analyze(p).nutrients}
    want = {"omega3": 1.56, "epa": 768, "dha": 504}
    for got in (js, py):
        assert {k: round(got[k], 4) for k in want} == want, got


LABEL = "Биологически активная добавка к пище. Состав: {comp}, витамин С — 60 мг. {tail}"
LABEL_CASES = [
    ("label_date", "", "Дата изготовления: 31.02.2026.", "manual"),
    ("label_date", "", "Дата изготовления: 29.02.2025.", "manual"),
    ("label_date", "", "Дата изготовления: 00.03.2026.", "manual"),
    ("label_date", "", "Дата изготовления: 29.02.2024.", "ok"),
    ("warn_polyol", "мальтит Е965", "Слабительное средство.", "manual"),
    ("warn_polyol", "мальтит Е965", "При чрезмерном употреблении может оказывать слабительное действие.", "ok"),
    ("warn_aspartame", "подсластитель аспартам Е951", "Содержит подсластитель. Источник фенилаланина не выявлен.", "manual"),
    ("warn_aspartame", "подсластитель аспартам Е951", "Содержит подсластитель. Содержит источник фенилаланина.", "ok"),
]


def test_label_dates_and_warnings_python_and_js():
    texts = [LABEL.format(comp=c, tail=t) for _, c, t, _ in LABEL_CASES]
    js = node(ENGINE + r"""
process.stdout.write(JSON.stringify(JSON.parse(fs.readFileSync(0, 'utf8')).map((t) =>
  Object.fromEntries(e.analyze(e.productFromText(t, { label_text: t })).label_checks.map((c) => [c.id, c.status])))));""", texts)
    for (cid, _, tail, want), text, jsc in zip(LABEL_CASES, texts, js):
        py = {c["id"]: c["status"] for c in analyze(product_from_text(text, label_text=text)).label_checks}
        assert py.get(cid) == want and jsc.get(cid) == want, (cid, tail, py.get(cid), jsc.get(cid))


GUMMY = ("Биологически активная добавка к пище «Тест Железо». Форма выпуска: жевательные пастилки. "
         "Состав 1 жевательной пастилки: железо 8,5 мг. "
         "Рекомендации по применению: детям с 4 лет по... взрослым по 2 жевательные пастилки в день во в...")


def test_demoted_over_keeps_substance_python_and_js():
    js = node(ENGINE + r"""
const text = JSON.parse(fs.readFileSync(0, 'utf8'));
const d = T.dosing(text);
const p = e.productFromText(text, { units_per_day: d.perDay, amounts_per_unit: d.perUnit });
p.dose_unverified = d.unverified;
const r = e.analyze(p);
// расхождение числа с текстом (ИИ): критическое превышение → «возможно», с названием вещества
const f = [{ level: "critical", code: "over_upper:iron", message: "Железо: 40 мг/сут — верхний допустимый уровень (20 мг) превышен в 2 раза. Исправляется рецептурой" }];
X.demoteDisputed(f, [{ code: "ai_text_mismatch:iron" }]);
process.stdout.write(JSON.stringify({ d, f: r.findings.filter((x) => /_possible:/.test(x.code)).map((x) => x.message), ai: f[0] }));""", GUMMY)
    assert js["d"]["unverified"]
    p = product_from_text(GUMMY, label_text=GUMMY)
    p.units_per_day, p.amounts_per_unit, p.dose_unverified = 2, True, js["d"]["unverified"]
    py = [f.message for f in analyze(p).findings if "_possible:" in f.code]
    for msgs in (js["f"], py):
        assert msgs and all(m.startswith("Железо") and "превышение возможно" in m and "рецептур" not in m for m in msgs), msgs
    assert js["f"] == py
    ai = js["ai"]
    assert ai["level"] == "warning" and ai["code"] == "over_upper_possible:iron"
    assert ai["message"].startswith("Железо: 40 мг/сут — ") and "превышен в" not in ai["message"] and "рецептур" not in ai["message"]
