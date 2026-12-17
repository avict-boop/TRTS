"""D09 (аудит 17.12): повторное чтение спорной строки по координатам — вырезка из исходного фото, без первого ответа.
Без сети и без OpenRouter: функции aiextract.js — в node, движки — JS и Python одинаково, сквозной прогон — в браузере
с подменой ответов ИИ (пропускается, если нет Playwright)."""
import json
import shutil
import subprocess
from pathlib import Path

import pytest

from bad_checker.analyzer import Analyzer
from bad_checker.models import Ingredient, Product

ROOT = Path(__file__).resolve().parent.parent
NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(NODE is None, reason="Node.js не установлен")

UNIT_JS = r"""
const fs = require("fs"), path = require("path");
const X = require(path.join(process.argv[1], "site/js/aiextract.js")), E = require(path.join(process.argv[1], "site/js/engine.js"));
const db = (n) => JSON.parse(fs.readFileSync(path.join(process.argv[1], "bad_checker/data", n + ".json"), "utf8"));
const D = Object.fromEntries(["rules", "special", "nutrients", "additives", "prohibited"].map((n) => [n, db(n)]));
const engine = E.createEngine(D), cfg = { ...D.rules.ai_reread, units: D.rules.ai_extract.units };
const act = (name, amount, pct, i) => ({ name, name_ru: name.toLowerCase(), amount, unit: "мг", alt: "", percent: pct, percent_basis: "АУП",
  evidence: `${name} | ${amount} мг | ${pct}`, image: 1, box: [0.05, 0.4 + i * 0.1, 0.95, 0.44 + i * 0.1] });
const data = () => ({ product: { name: "Т" }, dosing: { units_per_intake: 1, intakes_per_day: 1, evidence: "по 1 капсуле в день" },
  amount_basis: { kind: "per_unit", units: 1 }, actives: [act("Таурин", 100, 3, 0), act("Аргинин", 100, 2, 1), act("Цинк", 40, 333, 2)],
  ingredients: [], sections: [], doubts: [], transcript: "Таурин | 100 мг | 3" });
const out = {};
const d = data(), p = X.toProduct(d, D.rules.ai_extract, engine);
const targets = X.rereadTargets(d, p, engine.analyze(p), engine, cfg);
out.targets = targets.map((t) => [t.name, t.reason]);
// запрос: только название и вырезка; ни числа, ни цитаты первого ответа
const body = X.buildRereadRequest(cfg, "m", targets.map((t) => ({ name: t.name, url: "data:image/jpeg;base64,AAAA" })));
out.req_texts = body.messages[0].content.filter((c) => c.type === "text").map((c) => c.text);
out.req_images = body.messages[0].content.filter((c) => c.type === "image_url").length;
out.schema = body.response_format.json_schema.name;
// рамка → прямоугольник: доли, пиксели отправленного изображения, нет рамки
const region = { x: 100, y: 50, w: 1000, h: 2000, sentW: 500, sentH: 1000 };
out.rect_frac = X.rereadRect(region, [0.1, 0.5, 0.9, 0.52], cfg);
out.rect_px = X.rereadRect(region, [50, 500, 450, 520], cfg);
out.rect_none = X.rereadRect(region, [], cfg);
out.rect_bad = X.rereadRect(region, [0.5, 0.6, 0.4, 0.5], cfg);
// ответ: таурин — 10 мг (соседняя строка в первом чтении), цинк — 40 мг (подтверждено, 0,04 г тоже совпадает)
const reply = { rows: [{ fragment: 1, found: true, row_text: "Таурин | 10 мг | 3", amounts: [{ amount: 10, unit: "мг" }], legible: true },
  { fragment: 2, found: true, row_text: "Цинк | 0,04 г", amounts: [{ amount: 0.04, unit: "г" }], legible: true }] };
const tg = targets.map((t) => ({ ...t, coords: true }));
out.checks = X.applyReread(d, tg, reply, cfg).map((c) => [c.level, c.message]);
out.status = d.actives.map((a) => a.reread ? a.reread.status : null);
const p2 = X.toProduct(d, D.rules.ai_extract, engine);
out.product_reread = p2.ingredients.slice(0, 3).map((i) => i.reread ? [i.reread.status, i.reread.second.map((x) => x.amount)] : null);
// не найдено / без количества / ошибка — число не подтверждено, но и не «расхождение»
const d3 = data();
out.other = X.applyReread(d3, [{ ...tg[0] }, { ...tg[1], error: "сеть" }], { rows: [{ fragment: 1, found: false, row_text: "", amounts: [], legible: true }] }, cfg)
  .map((c) => c.level);
out.other_status = d3.actives.map((a) => a.reread ? a.reread.status : null);
out.other_product = X.toProduct(d3, D.rules.ai_extract, engine).ingredients.slice(0, 3).map((i) => i.reread || null);
process.stdout.write(JSON.stringify(out));
"""


@pytest.fixture(scope="module")
def unit():
    r = subprocess.run([NODE, "-e", UNIT_JS, str(ROOT)], capture_output=True, text=True, check=True, timeout=120)
    return json.loads(r.stdout)


def test_targets_pct_mismatch_first_then_violation(unit):
    # таурин: 100 мг при 3% АУП — число расходится с процентом; цинк 40 мг — превышение ВДУ; аргинин — не спорный
    assert unit["targets"] == [["Таурин", "pct_mismatch"], ["Цинк", "violation"]]


def test_request_has_no_first_answer(unit):
    texts = "\n".join(unit["req_texts"][1:])
    assert unit["req_texts"][1:] == ["Фрагмент 1: вещество «Таурин»", "Фрагмент 2: вещество «Цинк»"]
    assert "100" not in texts and "40" not in texts and "мг" not in texts and "|" not in texts
    assert unit["req_images"] == 2 and unit["schema"] == "bad_reread"


def test_rect_from_box(unit):
    f = unit["rect_frac"]
    # вся ширина части, по высоте — строка (0,5–0,52 × 2000 = 40 px) и по 2,5 её высоты (100 px) сверху и снизу
    assert (f["x"], f["w"], f["coords"]) == (100, 1000, True)
    assert f["y"] == 50 + 1000 - 100 and f["h"] == 240
    assert unit["rect_px"] == f                                  # пиксели отправленного изображения 500×1000 → те же доли
    assert unit["rect_none"] == {"x": 100, "y": 50, "w": 1000, "h": 2000, "coords": False}
    assert unit["rect_bad"]["coords"] is False


def test_apply_conflict_and_confirmed(unit):
    assert unit["status"] == ["conflict", None, "confirmed"]
    levels = [c[0] for c in unit["checks"]]
    assert levels == ["warning", "info"]
    assert "дало 10 мг" in unit["checks"][0][1] and "100 мг" in unit["checks"][0][1]
    assert unit["product_reread"] == [["conflict", [10]], None, ["confirmed", [0.04]]]


def test_apply_not_found_or_failed_is_not_mark(unit):
    assert unit["other"] == ["info", "info"]
    assert unit["other_status"] == ["not_found", None, "failed"]     # таурин не найден, цинк — ошибка запроса
    assert unit["other_product"] == [None, None, None]       # движку передаются только «подтверждено» и «расхождение»


RR = {"status": "conflict", "first": {"amount": 100, "unit": "мг"}, "second": [{"amount": 10, "unit": "мг"}],
      "row_text": "Таурин | 10 мг | 3", "coords": True}
CASES = [
    ("conflict", [{"name": "Таурин", "amount": 100, "unit": "мг", "label_pct": 3, "block": 1, "reread": RR},
                  {"name": "Аргинин", "amount": 100, "unit": "мг", "block": 1}]),
    ("confirmed", [{"name": "Таурин", "amount": 100, "unit": "мг", "label_pct": 3, "block": 1,
                    "reread": {**RR, "status": "confirmed", "second": [{"amount": 100, "unit": "мг"}], "row_text": "Таурин | 100 мг | 3"}},
                   {"name": "Аргинин", "amount": 100, "unit": "мг", "block": 1}]),
    ("over_conflict", [{"name": "Цинк", "amount": 40, "unit": "мг", "block": 1,
                        "reread": {**RR, "first": {"amount": 40, "unit": "мг"}, "second": [{"amount": 4, "unit": "мг"}], "row_text": "Цинк | 4 мг", "coords": False}}]),
    ("over_confirmed", [{"name": "Цинк", "amount": 40, "unit": "мг", "block": 1,
                         "reread": {**RR, "status": "confirmed", "first": {"amount": 40, "unit": "мг"}, "second": [{"amount": 40, "unit": "мг"}]}}]),    ("full_retry", [{"name": "Таурин", "amount": 100, "unit": "мг", "label_pct": 3, "block": 1, "reread": {**RR, "coords": False, "full_retry": True}}]),
]
ENGINE_JS = r"""
const fs = require("fs"), path = require("path"), E = require(path.join(process.argv[1], "site/js/engine.js"));
const db = (n) => JSON.parse(fs.readFileSync(path.join(process.argv[1], "bad_checker/data", n + ".json"), "utf8"));
const e = E.createEngine(Object.fromEntries(["rules", "special", "nutrients", "additives", "prohibited"].map((n) => [n, db(n)])));
const cases = JSON.parse(fs.readFileSync(0, "utf8"));
process.stdout.write(JSON.stringify(cases.map(([, ings]) => e.analyze({ name: "x", ingredients: ings, units_per_day: 1, label_text: "БАД" })
  .findings.map((f) => [f.level, f.code, f.message]).sort())));
"""


def _py(ings):
    p = Product(name="x", ingredients=[Ingredient(**i) for i in ings], units_per_day=1, label_text="БАД")
    return sorted([f.level.value, f.code, f.message] for f in Analyzer().analyze(p).findings)


@pytest.fixture(scope="module")
def engines():
    r = subprocess.run([NODE, "-e", ENGINE_JS, str(ROOT)], input=json.dumps(CASES), capture_output=True, text=True, check=True, timeout=120)
    return {name: (js, _py(ings)) for (name, ings), js in zip(CASES, json.loads(r.stdout))}


@pytest.mark.parametrize("name", [c[0] for c in CASES])
def test_engines_same(engines, name):
    js, py = engines[name]
    assert js == py


def test_engine_conflict_not_final(engines):
    codes = {c[1]: c for c in engines["conflict"][1]}
    assert codes["reread_conflict:taurine"][0] == "warning" and "10 мг" in codes["reread_conflict:taurine"][2]
    assert "dose_unconfirmed:taurine" in codes and "within:taurine" not in codes
    over = {c[1]: c for c in engines["over_conflict"][1]}
    # превышение по неподтверждённому числу — «возможно», без совета менять рецептуру
    assert "over_upper:zinc" not in over and over["over_upper_possible:zinc"][0] == "warning"
    assert "рецептур" not in over["over_upper_possible:zinc"][2]


def test_engine_full_retry_wording(engines):
    msgs = " ".join(m for _, _, m in engines["full_retry"][1])
    assert "по всему исходному фото" in msgs and "по фрагменту" not in msgs


def test_engine_confirmed_is_established(engines):
    codes = {c[1]: c for c in engines["confirmed"][1]}
    assert "within:taurine" in codes and "dose_unconfirmed:taurine" not in codes        # число подтверждено — доза установлена
    assert "вероятно, неверен % на этикетке" in codes["amount_check:taurine"][2]
    assert codes["reread_confirmed:taurine"][0] == "info"
    assert ("critical", "over_upper:zinc") in {(c[0], c[1]) for c in engines["over_confirmed"][1]}


def _has_playwright():
    return NODE and subprocess.run([NODE, "-e", "require('playwright')"], capture_output=True, cwd=ROOT).returncode == 0


@pytest.fixture(scope="module", params=["conflict", "confirmed", "fixed", "box_miss"])
def e2e(request):
    if not _has_playwright():
        pytest.skip("Playwright не установлен")
    r = subprocess.run([NODE, str(ROOT / "tests/reread_e2e.js"), request.param], capture_output=True, text=True, timeout=300, cwd=ROOT)
    d = json.loads(r.stdout)
    assert not d["errors"], d
    return d


def test_e2e_reread(e2e):
    if e2e["scenario"] == "box_miss":
        # рамка ИИ не попала на строку → второй запрос: то же вещество по всему изображению, без числа первого ответа
        assert e2e["calls"] == ["bad_label", "bad_reread", "bad_reread"]
        first, second = e2e["rereads"]
        assert first["texts"][1:] == second["texts"][1:] == ["Фрагмент 1: вещество «Таурин»"]
        w, h = second["size"]
        assert second["images"] == 1 and abs(w / h - 1000 / 700) < 0.02     # всё изображение, а не полоса строки
        assert not any("100" in t for t in second["texts"][1:])
        taurine = e2e["flag"][0]
        assert taurine["reread"] == "conflict" and taurine["flagged"] and "по всему фото" in taurine["title"]
        assert "по всему исходному фото" in e2e["result"] and "Число не подтверждено: сверьте с фото" in e2e["result"]
        return
    assert e2e["calls"] == ["bad_label", "bad_reread"]
    # в повторный запрос — задание и название вещества; ни числа, ни строки первого ответа
    assert e2e["reread_texts"][1:] == ["Фрагмент 1: вещество «Таурин»"]
    assert e2e["reread_images"] == 1
    w, h = e2e["crop"]
    assert w > h * 3                                     # полоса вокруг строки, а не всё фото 1000×700
    taurine = e2e["flag"][0]
    if e2e["scenario"] == "confirmed":
        assert taurine["reread"] == "confirmed" and not taurine["flagged"]
        assert "вероятно, неверен % на этикетке" in e2e["result"]
        assert "при повторном чтении строки" not in e2e["result"]
    else:
        assert taurine["reread"] == "conflict" and taurine["flagged"] and "10 мг" in taurine["title"]
        if e2e["scenario"] == "conflict":
            assert "Число не подтверждено: сверьте с фото" in e2e["result"]
        else:                                            # пользователь исправил число — отметка снята, расхождения больше нет
            assert e2e["after_fix"] == {"reread": None, "flagged": False}
            assert "Число не подтверждено: сверьте с фото" not in e2e["result"]
