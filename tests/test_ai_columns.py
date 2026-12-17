"""Живой прогон 17.12 (фото Hepalex): ИИ взял столбец «2 капсулы» (суточная доза), разбор правилами — «1 капсула».
Это разные столбцы ОДНОЙ строки, а не ошибка чтения: пометки «ИИ прочитал 50 мг, а в тексте — 25 мг» быть не должно.
Число из соседней строки (таурин 10 мг / аргинин 100 мг) и повтор вещества по-прежнему — расхождение."""
import json
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(NODE is None, reason="Node.js не установлен")

JS = r"""
const fs = require("fs"), path = require("path");
const X = require(path.join(process.argv[1], "site/js/aiextract.js")), E = require(path.join(process.argv[1], "site/js/engine.js"));
const db = (n) => JSON.parse(fs.readFileSync(path.join(process.argv[1], "bad_checker/data", n + ".json"), "utf8"));
const D = Object.fromEntries(["rules", "special", "nutrients", "additives", "prohibited"].map((n) => [n, db(n)]));
const engine = E.createEngine(D);
const a = (name, amount, unit) => ({ name, amount, unit, quote: null, evidence: "" });
const run = (transcript, actives, basis) => {
  const d = { product: { name: "Т" }, dosing: { units_per_intake: 2, intakes_per_day: 1, evidence: "взрослым по 2 капсулы в день" },
    amount_basis: basis || { kind: "per_day", units: null }, actives, ingredients: [], sections: [], doubts: [], transcript };
  const p = X.toProduct(d, D.rules.ai_extract, engine);
  return X.mismatches(p, engine.productFromText(transcript), engine, null).filter((m) => m.kind === "amount").map((m) => [m.id, m.ai, m.text]);
};
const TABLE = "Состав: масло. При употреблении БАД в рекомендуемой дозировке в организм будет поступать: " +
  "Биологически активные вещества | Содержание в суточной порции 1 капсула | 2 капсулы | % от АУП (2 капсулы). " +
  "Витамин Е | 25 мг ТЭ | 50 мг ТЭ | 500 | 167. Холин | 82,5 мг | 165 мг | 33 | 17. " +
  "Флаволигнаны (в пересчете на силибин) | 50 мг | 100 мг | 333. Липоевая кислота | 20 мг | 40 мг | 133.";
const out = {
  columns: run(TABLE, [a("Витамин Е", 50, "мг ТЭ"), a("Холин", 165, "мг"), a("Флаволигнаны (в пересчете на силибин)", 100, "мг"), a("Липоевая кислота", 40, "мг")]),
  lines: run(TABLE.replace(/\. (?=[А-Я])/g, ".\n"), [a("Витамин Е", 50, "мг ТЭ"), a("Холин", 165, "мг")]),
  neighbour: run("Состав: таурин, аргинин. Содержание в 1 капсуле: Таурин | 10 мг | 3. Аргинин | 100 мг | 2.",
    [a("Таурин", 100, "мг"), a("Аргинин", 100, "мг")], { kind: "per_unit", units: 1 }),
  same_line: run("Состав: Таурин 10 мг Аргинин 100 мг", [a("Таурин", 100, "мг"), a("Аргинин", 100, "мг")], { kind: "per_unit", units: 1 }),
  repeat: run("Состав: цинк 10 мг, цинк 5 мг.", [a("Цинк", 10, "мг")], { kind: "per_unit", units: 1 }),
  misread: run(TABLE, [a("Витамин Е", 52, "мг ТЭ")]),
};
console.log(JSON.stringify(out));
"""


@pytest.fixture(scope="module")
def r():
    res = subprocess.run([NODE, "-e", JS, str(ROOT)], capture_output=True, text=True, timeout=60)
    assert res.returncode == 0, res.stderr
    return json.loads(res.stdout)


def test_other_column_of_same_row_is_not_a_misread(r):
    assert r["columns"] == [] and r["lines"] == []


def test_neighbour_row_repeat_and_misread_still_flagged(r):
    assert r["neighbour"] == [["taurine", "100 мг", "10 мг"]]
    assert r["same_line"] == [["taurine", "100 мг", "10 мг"]]       # без разделителя строк — до названия другого вещества
    assert r["repeat"] == [["zinc", "10 мг", "10 мг + 5 мг"]]
    assert r["misread"] == [["vit_e", "52 мг", "25 мг"]]
