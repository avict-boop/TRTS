"""Подготовка текста (site/js/textprep.js): скриншоты маркетплейсов и основа дозировки."""
import json
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).parent.parent
CARD = (ROOT / "tests" / "fixtures" / "marketplace_card.txt").read_text(encoding="utf-8")

JS = r"""
const T = require(process.argv[1] + "/site/js/textprep.js"), E = require(process.argv[1] + "/site/js/engine.js"), fs = require("fs");
const load = (n) => JSON.parse(fs.readFileSync(process.argv[1] + "/bad_checker/data/" + n + ".json", "utf8"));
const e = E.createEngine({ prohibited: load("prohibited"), nutrients: load("nutrients"), additives: load("additives"), rules: load("rules"), special: load("special") });
const cases = JSON.parse(fs.readFileSync(0, "utf8"));
process.stdout.write(JSON.stringify(cases.map((t) => {
  const s = T.stripWebNoise(t), d = T.dosing(s.text);
  const p = e.productFromText(s.text, { units_per_day: d.perDay, amounts_per_unit: d.perUnit, label_text: s.text });
  const r = e.analyze(p);
  return { removed: s.removed, perDay: d.perDay, perUnit: d.perUnit, nutrients: Object.fromEntries(r.nutrients.map((n) => [n.nutrient_id, n.daily_amount])),
    critical: r.findings.filter((f) => f.level === "critical").map((f) => f.code) };
})));
"""


def run(cases):
    if not shutil.which("node"):
        pytest.skip("нет Node.js")
    res = subprocess.run(["node", "-e", JS, str(ROOT)], input=json.dumps(cases), capture_output=True, text=True, timeout=60)
    assert res.returncode == 0, res.stderr
    return json.loads(res.stdout)


def test_marketplace_screenshot():
    """Карточка товара: составы «Похожих товаров» и «Вы смотрели» не попадают в проверку; «содержание в 2 капсулах»
    при «по 2 капсулы в день» — одна суточная доза, без повторного умножения."""
    r = run([CARD])[0]
    assert r["removed"] == ["Похожие товары", "Отзывы", "Вы смотрели"]
    assert r["perDay"] == 1 and r["perUnit"] is True
    assert r["nutrients"] == {"inositol": 1000, "magnesium": 120, "vit_c": 120, "zinc": 15, "folate": 400}
    assert r["critical"] == []          # раньше: витамин C 500 мг и цинк 25 мг «похожего товара» → ложное превышение


def test_dose_basis():
    r = run([
        "Состав суточной дозы (2 таблетки): цинк 10 мг.\nПо 1 таблетке 2 раза в день.",            # на суточную дозу
        "Состав: цинк 10 мг.\nПо 1 таблетке 2 раза в день. Не превышать рекомендуемую суточную дозу.",  # предупреждение — не основа
        "Supplement Facts\nServing Size: 2 Capsules\nZinc 20 mg\nTake 2 capsules daily.",           # порция из 2 капсул
        "Содержание в 3 капсулах: магний 150 мг.\nПринимать по 3 капсулы 2 раза в день.",            # 2 порции по 3
    ])
    assert [x["nutrients"] for x in r] == [{"zinc": 10}, {"zinc": 20}, {"zinc": 20}, {"magnesium": 300}]


def test_no_noise_label_unchanged():
    """Обычная этикетка не меняется: «Рекомендации по применению» — не блок сайта."""
    text = (ROOT / "tests" / "fixtures" / "proceive_ai.txt").read_text(encoding="utf-8")
    r = run([text])[0]
    assert r["removed"] == [] and r["perDay"] == 1
    assert set(r["critical"]) == {"over_upper:inositol", "over_upper:vit_b12"}
