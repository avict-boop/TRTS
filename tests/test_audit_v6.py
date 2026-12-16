"""Находки внешнего аудита v6 (2026-12-16): сверка ИИ с СГР без ложного «полностью», числа в разделах, оценка без числа,
правки корректора против сверки с СГР, повтор шагов ИИ по архиву (статусы и код выхода 3), имя продукта в сводке.
Без сети и без OpenRouter — ответы моделей взяты из фикстур (tests/auditv6_runner.js)."""
import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).parent.parent


@pytest.fixture(scope="module")
def out(tmp_path_factory):
    if not shutil.which("node"):
        pytest.skip("нет Node.js")
    d = tmp_path_factory.mktemp("auditv6")
    res = subprocess.run(["node", str(ROOT / "tests" / "auditv6_runner.js")], capture_output=True, text=True, timeout=180,
                         env={**os.environ, "AUDIT_OUT": str(d)})
    assert res.returncode == 0, res.stderr
    return json.loads(res.stdout), d


def probe(out, pid):
    return next(p for p in out[0]["probes"] if p["id"] == pid)


def test_only_clean_answer_is_full(out):
    """Пробы аудитора: «полностью» — только при чистом ответе; любая неуверенность или расхождение — ниже, с причиной."""
    assert probe(out, "control-match")["level"] == "full"
    for pid in ("control-diff", "unsure", "duplicate", "reversed", "order", "empty-quotes", "quantity"):
        p = probe(out, pid)
        assert p["level"] != "full", pid
        assert p["capped"] and p["capReasons"], pid
        assert p["conflict"].startswith("оценка ИИ 100% — категория снижена"), pid


def test_contradictory_answers_become_unsure(out):
    # повтор id с разными ответами — «не уверен» при любом порядке, с пометкой противоречия
    for pid in ("duplicate", "reversed"):
        p = probe(out, pid)
        assert p["findings"] == [[1, "unsure", True]]
        assert any("противоречивые ответы ИИ по замечаниям № 1" in r for r in p["capReasons"])


def test_quotes_and_numbers_checked_by_program(out):
    assert probe(out, "empty-quotes")["section"]["noQuote"] is True
    q = probe(out, "quantity")
    assert q["section"]["numbers"] == {"dim": "time", "sgr": "24 месяца", "label": "12 месяцев"}
    # ИИ назвал обязательное замечание ложным — снять его может только специалист
    assert any("снять их может только специалист" in r for r in q["capReasons"])


def test_missing_score_is_not_zero(out):
    for pid in ("null", "blank"):
        p = probe(out, pid)
        assert p["overall"] is None and p["level"] is None and p["scoreNote"] == "ИИ не дал числовую оценку"
    over = probe(out, "over")
    assert over["overall"] is None and over["scoreNote"] == "оценка ИИ вне диапазона 0–100 (140)"
    zero = probe(out, "zero")
    assert zero["overall"] == 0 and zero["level"] == "low"
    assert probe(out, "string")["overall"] == 74


def test_score_parser(out):
    got = {json.dumps(v, ensure_ascii=False): r for v, r in out[0]["score"]}
    assert got["null"]["value"] is None and got['""']["value"] is None
    assert got['"abc"']["note"].startswith("оценка ИИ не число")
    assert got["-5"]["value"] is None and got["140"]["value"] is None
    assert got["0"] == {"value": 0, "note": ""} and got["100"]["value"] == 100
    assert got['"85%"']["value"] == 85 and got["64.4"]["value"] == 64


def test_numbers_same_meaning_not_conflict(out):
    res = {(s, l): d for s, l, d in out[0]["numbers"]}
    for pair in [("24 месяца", "2 года"), ("3 года", "Годен до: 12.2029"), ("+25°С", "25 °C"), ("730 дней", "24 мес"),
                 ("4,2 г", "4200 мг"), ("от 0 до 25 °C", "от 0 °C до +25 °C")]:
        assert res[pair] is False, pair
    for pair in [("24 месяца", "12 месяцев"), ("15 мг", "10 мг"), ("25 мкг", "2,5 мкг")]:
        assert res[pair] is True, pair


def test_corrector_vs_sgr_spelling(out):
    """Корректор предлагает третье написание компонента, которое СГР пишет иначе, — правка не вносится."""
    (w1, _, c1), (_, _, c2), (_, _, c3) = out[0]["sgrConflict"]
    assert c1 == {"sgr": "DL-альфа-токоферила ацетат", "label": "DL-альфатокоферола ацетат"}
    assert c2 is None and c3 is None
    assert out[0]["decisions"] == ["blocked_sgr_conflict", "manual_only", "rejected_not_found", "applied_to_draft"]


def test_replay_ai_steps_full_capture(out):
    r = out[0]["replay_full"]
    assert r["status"] == "match_complete" and r["ok"] and r["net"] == 0
    assert [(s["rev"], s["kind"], s["result"]) for s in r["steps"]] == [
        ("V1", "core", "equal"), ("V2", "registry", "equal"), ("V3", "ai_sgr", "equal"), ("V4", "ai_text", "equal")]
    assert r["steps"][2]["ai"] == [["parse", "equal"], ["normalize", "equal"]]
    assert r["steps"][3]["ai"] == [["parse", "equal"], ["select", "equal"]]


def test_replay_ai_finds_tampering(out):
    s = out[0]["replay_tampered_sgr"]
    assert s["status"] == "mismatch" and s["steps"][2]["first"] == "нормализация ответа ИИ: level"
    t = out[0]["replay_tampered_text"]
    assert t["status"] == "mismatch" and t["steps"][3]["first"] == "отбор правок корректора"


def test_replay_basic_capture_is_incomplete(out):
    """Сбор basic: текста ответа модели нет — выполненное совпало, но это не «полный повтор»."""
    b = out[0]["replay_basic"]
    assert b["match"] is True and b["complete"] is False and b["status"] == "match_incomplete" and b["ok"] is False
    assert b["summary"]["partial"] == 2 and all(s["ai"][0] == ["parse", "skipped"] for s in b["steps"][2:])


def test_replay_cli_exit_codes(out):
    run = lambda name: subprocess.run(["node", str(ROOT / "tools" / "audit_replay.js"), str(out[1] / name)],
                                      capture_output=True, text=True, timeout=60)
    full, basic = run("ai_full.zip"), run("ai_basic.zip")
    assert full.returncode == 0 and "всё совпало, повтор полный" in full.stdout, full.stdout + full.stderr
    assert basic.returncode == 3 and "повтор неполный" in basic.stdout, basic.stdout + basic.stderr


def test_summary_product_name(out):
    """В отчётах движка product — строка: в сводке и index.csv было пустое имя."""
    s = out[0]["summary"]
    assert s["lines"][0].startswith("- Продукт: Просеив Ф ")
    assert s["lines"][1].startswith("- Продукт: название не записано в ревизии ")
    rows = [line.split(";") for line in s["index_csv"].strip().split("\r\n")]
    head = rows[0]
    name, verdict = head.index("name"), head.index("verdict")
    assert rows[1][name] == "Просеив Ф" and rows[1][verdict] == "ТРЕБУЕТ ПРОВЕРКИ"
    # ревизия без отчёта — итог берётся из самой ревизии
    assert rows[2][verdict] == "СООТВЕТСТВУЕТ"


PCT_TEXT = "Биологически активная добавка\nСостав: витамин С 180 мг (225% от суточной потребности)."


def test_pct_mismatch_shows_both_bases():
    """Витамин C: 225% на этикетке против 300% в программе — показаны оба основания (≈80 и 60 мг), источник и причина выбора."""
    from bad_checker.analyzer import analyze
    from bad_checker.parser import product_from_text
    py = [f.message for f in analyze(product_from_text(PCT_TEXT, label_text=PCT_TEXT)).findings if f.code == "label_pct_mismatch:vit_c"]
    assert len(py) == 1
    m = py[0]
    assert "225% — это расчёт от ≈80 мг" in m and "АУП по прил. 5 Решения № 299 — 90 мг" in m
    assert "Программа считает от 60 мг" in m and "ст. 4.9, п. 9–10" in m and "это 300%" in m
    if not shutil.which("node"):
        pytest.skip("нет Node.js")
    js = subprocess.run(["node", "-e", """
const fs=require('fs'),p=require('path'),R=process.argv[1];
const {createEngine}=require(p.join(R,'site/js/engine.js'));
const d=Object.fromEntries(['prohibited','nutrients','additives','rules','special'].map(n=>[n,JSON.parse(fs.readFileSync(p.join(R,'bad_checker/data',n+'.json'),'utf8'))]));
const e=createEngine(d),t=fs.readFileSync(0,'utf8');
process.stdout.write(JSON.stringify(e.analyze(e.productFromText(t,{label_text:t})).findings.filter(f=>f.code==='label_pct_mismatch:vit_c').map(f=>f.message)));
""", str(ROOT)], input=PCT_TEXT, capture_output=True, text=True, timeout=60, check=True)
    assert json.loads(js.stdout) == py     # одинаково в обоих движках
