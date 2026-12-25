"""Аудит работоспособности (.21): режимы вместе — проверка по одному, пакет, история, синхронизация, экспорт.
Настоящий сервер программы, ответы ИИ и реестра подменены (tests/audit21_e2e.js), этикетки синтетические."""
import json
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(NODE is None, reason="нужен node")


@pytest.fixture(scope="module")
def e2e():
    if subprocess.run([NODE, "-e", "require('playwright')"], capture_output=True, cwd=ROOT).returncode:
        pytest.skip("Playwright не установлен")
    r = subprocess.run([NODE, str(ROOT / "tests/audit21_e2e.js")], capture_output=True, text=True, timeout=300, cwd=ROOT)
    assert r.returncode == 0, r.stderr
    d = json.loads(r.stdout)
    assert not {k: v["FAIL"] for k, v in d.items() if "FAIL" in v}
    assert not {k: v["errs"] for k, v in d.items() if v.get("errs")}
    return d


def test_paste_outside_check_does_not_recognize(e2e):
    r = e2e["paste"]
    assert all(r[h] == {"calls": 0, "step1": True} for h in ("#batch", "#history", "#settings"))
    assert r["items"] == 1                                    # в пакет картинка добавлена один раз


def test_history_keeps_amount_marks(e2e):
    r = e2e["hist_marks"]
    assert r["range"]["a"] == r["range"]["b"] and any("указан диапазон 300–1200" in f for f in r["range"]["b"]["findings"])
    assert r["minus"]["a"] == r["minus"]["b"] and any("стоит минус" in f for f in r["minus"]["b"]["findings"])


def test_history_repeats_ai_text_check(e2e):
    r = e2e["hist_ai"]
    for k, verdict in (("disputed", "ТРЕБУЕТ ПРОВЕРКИ"), ("proven", "НЕ СООТВЕТСТВУЕТ")):
        assert r[k]["a"] == r[k]["b"] and r[k]["b"]["verdict"] == verdict, k
        assert any("а в тексте этикетки" in f for f in r[k]["b"]["findings"]), k


def test_corrected_text_clears_mismatch(e2e):
    r = e2e["fix_text"]
    assert any("а в тексте этикетки — 20 мг" in f for f in r["a"]["findings"])
    assert not any("а в тексте этикетки" in f for f in r["b"]["findings"])


def test_disputed_dose_is_not_final(e2e):
    """Приём прочитан ИИ иначе, чем в тексте: нарушение — только если оно есть и по приёму из текста или приём указал человек."""
    r = e2e["disputed_dose"]
    assert r["only"]["verdict"] == "ТРЕБУЕТ ПРОВЕРКИ" and any("сверьте режим приёма" in f for f in r["only"]["findings"])
    assert r["replay"]["match"] and r["replay"]["summary"]["equal"] >= 1 and not r["replay"]["summary"]["differs"]
    assert r["confirmed"]["verdict"] == "НЕ СООТВЕТСТВУЕТ" and r["confirmed"] == r["confirmedHist"]
    assert r["proven"]["verdict"] == "НЕ СООТВЕТСТВУЕТ"


def test_report_keeps_dose_until_recheck(e2e):
    r = e2e["stale"]
    assert "указать режим приёма" in r["ready"] and r["ready"].rstrip(".") in r["md"] and "| 100 мг |" in r["md"]
    assert "не указано" in r["empty"]                         # пустое поле — ошибка ввода, а не «нарушение»


def test_batch_row_follows_opened_item(e2e):
    r = e2e["batch_edit"]
    assert r["before"]["doseFound"] is False and r["before"]["registry"] == "not_found"
    a = r["after"]
    assert (a["perDay"], a["doseFound"], a["registry"], a["same"]) == (2, True, "error", True)
    assert "приём не установлен" not in r["row"] and "реестр не ответил" in r["row"]
    assert "указать режим приёма" not in r["card"]["ready"] and a["verdict"] == r["card"]["verdict"]


def test_batch_edit_survives_second_opening(e2e):
    r = e2e["batch_twice"]
    assert r["a"] == r["b"] and "2 500 мг" in r["b"]["doses"][0].replace("\u00a0", " ") and r["calls"] == 1
    assert r["item"]["verdict"] == r["b"]["verdict"]


def test_removed_item_is_not_recognized(e2e):
    assert (e2e["batch_removed"]["items"], e2e["batch_removed"]["rows"], e2e["batch_removed"]["calls"]) == (4, 4, 4)


def test_sync_keeps_check_saved_during_exchange(e2e):
    r = e2e["sync_race"]
    assert sorted(r["products"]) == ["«Два»", "«Раз»"] and r["puts"] >= 2


def test_sync_prefers_later_change_on_same_date():
    js = """const S = require('./site/js/sync.js'), d = '2026-12-01T00:00:00Z';
    const o = { id: 'a', date: d, v: 'old' }, n = { id: 'a', date: d, v: 'new', saved: '2026-12-02T00:00:00Z' };
    const m = (a, b, del) => S.merge({ entries: [a], deleted: del || {} }, { entries: [b] }).entries.map((e) => e.v);
    console.log(JSON.stringify([m(o, n), m(n, o), m(n, n, { a: Date.parse('2026-12-01T12:00:00Z') }), m(n, n, { a: Date.parse('2026-12-03T12:00:00Z') })]));"""
    r = subprocess.run([NODE, "-e", js], capture_output=True, text=True, cwd=ROOT, timeout=60)
    assert json.loads(r.stdout) == [["new"], ["new"], ["new"], []]


def test_same_overage_by_two_records_is_proven_per_group():
    """«100 мг на 2 капсулы, 1 порция» и «50 мг на капсулу, 2 в сутки» — одна доза: группа сравнивается без числа приёмов,
    но разные группы («мужчины» и «женщины») не смешиваются."""
    js = """const X = require('./site/js/aiextract.js');
    const run = (group, proven) => { const f = [{ level: 'critical', code: 'over_upper:iron', group, message: 'Железо: 100 мг/сут — превышен' }];
      X.demoteDisputed(f, [{ code: 'ai_text_mismatch:iron' }], new Set(proven)); return f[0].level; };
    console.log(JSON.stringify([run('Взрослые (1 в сутки)', ['over_upper:iron|Взрослые']), run('Взрослые (женщины)', ['over_upper:iron|Взрослые (мужчины)'])]));"""
    r = subprocess.run([NODE, "-e", js], capture_output=True, text=True, cwd=ROOT, timeout=60)
    assert json.loads(r.stdout) == ["critical", "warning"], r.stderr
