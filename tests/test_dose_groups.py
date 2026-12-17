"""Дополнение к аудиту 57405a3: приём по группам и колонка таблицы, отдельный приём для беременных и кормящих.
Без сети и без OpenRouter: анкета ИИ синтетическая, движки JS и Python сравниваются на одних данных."""
import json
import shutil
import subprocess
from pathlib import Path

import pytest

from bad_checker.analyzer import Analyzer, _special_group_regimen
from bad_checker.models import Ingredient, Product

ROOT = Path(__file__).resolve().parent.parent
NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(NODE is None, reason="Node.js не установлен")


@pytest.fixture(scope="module")
def r():
    p = subprocess.run([NODE, str(ROOT / "tests/dose_groups_runner.js")], capture_output=True, text=True, check=True, timeout=120, cwd=ROOT)
    return json.loads(p.stdout)


def _codes(fs):
    return {f[1]: f for f in fs}


def test_per_day_column_bound_to_groups(r):
    """«Содержание в суточной порции (2 капсулы)», взрослым по 2, детям 14+ по 1: ребёнку — половина суточной порции."""
    b = r["bound"]
    assert b["perUnit"] is True and b["perDay"] == 1 and b["doseUnverified"] is None
    assert [(g["kind"], g["units_per_day"], g["units"]) for g in b["regimens"]] == [("child", 0.5, 1), ("adult", 1, 2)]
    assert b["amounts"] == [["витамин е", 50, "мг"], ["холин", 165, "мг"]]        # числа таблицы не делятся
    assert b["groups"] == ["Взрослые (2 в сутки)", "Дети с 14 лет (1 в сутки)"]      # в подписи — капсулы, а не доли порции
    child = _codes(b["findings"])["child_over:vit_e"]
    assert child[0] == "critical" and "Дети с 14 лет (1 в сутки): Витамин E: 25 мг/сут" in child[2]   # не 50 мг взрослых
    assert "special_group_regimen" in _codes(b["findings"])
    # правка поля «приёмов в сутки» (1 → 2 порции) — капсулы взрослых в той же пропорции
    assert [(g["kind"], g["units_per_day"], g.get("units")) for g in r["edited"]] == [("child", 0.5, 1), ("adult", 2, 4)]


@pytest.mark.parametrize("case", ["unbound", "unboundBasis"])
def test_unbound_groups_dose_unverified(r, case):
    """Приём из анкеты или основа таблицы не совпали с наибольшей группой — группы не связаны с колонкой:
    доза не подтверждена, детская норма не сравнивается со взрослой дозой как установленное нарушение."""
    u = r[case]
    assert u["regimens"] is None and u["groups"] == []
    assert "разный приём для групп (детям с 14 лет — 1, взрослым — 2)" in u["doseUnverified"]
    assert not [f for f in u["findings"] if f[0] == "critical" and f[1].startswith(("child_over:", "over_upper:"))]


def test_text_rules_groups(r):
    assert "разный приём для групп (детям с 7 лет — 1, взрослым — 2)" in r["textDaily"]["doseUnverified"]   # «в суточной дозе»
    assert r["textTwo"]["doseUnverified"] is None
    assert r["textTwo"]["groups"] == ["Взрослые (2 в сутки)", "Дети с 7 лет (1 в сутки)"]                  # «в 2 таблетках»


SPECIAL = [
    ("Рекомендации: детям старше 14 лет, беременным и кормящим грудью женщинам по 1 капсуле в день, взрослым по 2 капсулы в день.", True),
    ("Рекомендации по применению: взрослым, в т.ч. беременным и кормящим грудью женщинам, детям старше 3 лет по 1 капле в день.", False),
    ("Беременным и кормящим женщинам по 1 таблетке в день.", True),
    ("Взрослым по 2 капсулы в день. Беременным и кормящим — по 2 капсулы в день.", False),
    ("Взрослым по 1 капсуле в день. Беременным и кормящим женщинам не рекомендуется. Противопоказания: беременность.", False),
]
ENGINE_JS = r"""
const fs = require("fs"), path = require("path"), E = require(path.join(process.argv[1], "site/js/engine.js"));
const db = (n) => JSON.parse(fs.readFileSync(path.join(process.argv[1], "bad_checker/data", n + ".json"), "utf8"));
const e = E.createEngine(Object.fromEntries(["rules", "special", "nutrients", "additives", "prohibited"].map((n) => [n, db(n)])));
const cases = JSON.parse(fs.readFileSync(0, "utf8"));
process.stdout.write(JSON.stringify(cases.map((c) => {
  const r = e.analyze(c);
  return { findings: r.findings.map((f) => [f.level, f.code, f.message]).sort(), regimens: (r.regimens || []).map((g) => [g.label, g.units]) };
})));
"""


def _product(text, regimens=None):
    return {"name": "x", "ingredients": [{"name": "Витамин E", "amount": 50, "unit": "мг"}], "units_per_day": 1, "label_text": text,
            **({"regimens": regimens} if regimens else {})}


def _py(c):
    rep = Analyzer().analyze(Product(name=c["name"], ingredients=[Ingredient(**i) for i in c["ingredients"]], units_per_day=c["units_per_day"],
                                     label_text=c["label_text"], regimens=c.get("regimens")))
    return {"findings": sorted([f.level.value, f.code, f.message] for f in rep.findings),
            "regimens": [[g["label"], g.get("units")] for g in rep.regimens or []]}


def test_special_group_regimen_both_engines():
    groups = [{"kind": "child", "min_age": 14, "units_per_day": 0.5, "units": 1}, {"kind": "adult", "units_per_day": 1, "units": 2}]
    cases = [_product(t) for t, _ in SPECIAL] + [_product(SPECIAL[0][0], groups)]
    js = json.loads(subprocess.run([NODE, "-e", ENGINE_JS, str(ROOT)], input=json.dumps(cases), capture_output=True, text=True,
                                   check=True, timeout=120).stdout)
    for c, j in zip(cases, js):
        assert j == _py(c)
    for (text, expected), j in zip(SPECIAL, js):
        assert any(f[1] == "special_group_regimen" for f in j["findings"]) is expected, text
        assert (_special_group_regimen(text) is not None) is expected
    assert js[-1]["regimens"] == [["Взрослые (2 в сутки)", 2], ["Дети с 14 лет (1 в сутки)", 1]]
