"""ТЗ .20 (спецификация 18.12): одна оценка готовности для карточки, истории, отчёта и пакета; неполная запись реестра
не считается сверкой состава; сверка ИИ с текстом не скрывает доказанное нарушение; редакции нормативных документов.
Синтетические данные, без сети и без OpenRouter."""
import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest

from bad_checker import analyze, report
from bad_checker.parser import product_from_text

ROOT = Path(__file__).resolve().parent.parent
NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(NODE is None, reason="нужен node")
RULES = json.loads((ROOT / "bad_checker/data/rules.json").read_text(encoding="utf-8"))


@pytest.fixture(scope="module")
def unit():
    r = subprocess.run([NODE, str(ROOT / "tests/release20_runner.js")], capture_output=True, text=True, timeout=120, cwd=ROOT)
    assert r.returncode == 0, r.stderr
    return json.loads(r.stdout)


def test_composition_missing_is_not_compared(unit):
    """Приёмка ТЗ: запись реестра найдена, в СГР состав есть, на этикетке перечня «Состав:» нет — сверка состава не
    подтверждена: на экране, в истории (recheckDiff) и в XLSX (printReadiness) — «сверить состав»."""
    r = unit["registry"]
    assert r["diffMissing"]
    assert r["missing"]["composition"] is False and r["missing"]["composition_missing"] is True
    assert r["missingOld"]["composition"] is False            # старая запись без подробностей — по тексту замечания
    assert any("перечень «Состав:»" in x for x in r["leftMissing"])
    assert any("сверить состав" in x for x in r["leftMissingOld"])
    assert r["full"]["composition"] is True and r["leftFull"] == []


def test_ai_reconcile_keeps_proven_violation(unit):
    """Приёмка ТЗ: сверка ИИ с текстом может открыть конфликт, но не скрывает подтверждённое нарушение — ни по тому же
    веществу (превышение есть и по числу из текста), ни по другому полю (другое вещество без расхождения)."""
    r = unit["recon"]
    both = r["bothOver"]
    assert both["crit"] == ["over_upper:iron"] and both["possible"] == [] and both["n"] == 0
    assert "и по числу из текста этикетки" in both["msg"]
    assert r["onlyAI"]["crit"] == [] and r["onlyAI"]["possible"] == ["over_upper_possible:iron"]
    other = r["otherField"]
    assert other["crit"] == ["over_upper:zinc"] and other["possible"] == ["over_upper_possible:iron"]
    assert r["legacy"] == "over_upper_possible:iron"


def test_one_dose_guess_rule(unit):
    """Режим приёма — догадка: не найден (кроме «количества на суточную дозу»), не связан с таблицей, без частоты.
    Пакет (analyzeText и ветка ИИ) — тем же правилом: строка XLSX и карточка не расходятся."""
    assert unit["guess"] == [True, False, True, True, True, False, False]
    assert unit["batchUsesRule"]


def test_norm_editions_listed_and_consistent(unit):
    """Редакции норм — из одного справочника: в отчётах JS и Python; дисклеймер и источники справочников не расходятся
    с ним (дата редакции поменялась в одном месте — тест падает)."""
    items = RULES["norm_editions"]["items"]
    ed = {i["id"]: i["edition"] for i in items}
    assert len({i["id"] for i in items}) == len(items)
    assert all(re.fullmatch(r"\d\d\.\d\d\.\d{4}", e) for e in ed.values() if e)
    assert unit["editions"] == report.editions() and len(unit["editions"]) == len(items)
    assert "Единые сан.-эпид. требования (Решение № 299) — ред. от 28.07.2026" in unit["editions"]
    # дисклеймер (JS и Python) называет те же редакции
    for disc in (unit["disclaimer"], report.DISCLAIMER):
        assert f"ТР ТС 021/2011 (ред. {ed['tr_ts_021']})" in disc and f"ред. {ed['eaeu_299']}" in disc
    # источники справочников
    meta = {n: json.loads((ROOT / f"bad_checker/data/{n}.json").read_text(encoding="utf-8"))["_meta"]["source"]
            for n in ("nutrients", "additives", "prohibited", "special")}
    assert f"ред. от {ed['eaeu_299']}" in meta["nutrients"] and f"ред. {ed['eaeu_299']}" in meta["special"]
    assert f"ред. от {ed['tr_ts_029']}" in meta["additives"] and f"ред. от {ed['tr_ts_021']}" in meta["prohibited"]
    # текстовый отчёт и Markdown Python
    p = product_from_text("Состав: цинк 5 мг. Рекомендации: взрослым по 1 капсуле в день.")
    rep = analyze(p)
    for t in (report.to_text(rep), report.to_markdown(rep)):
        assert report.EDITIONS_TITLE in t and "ТР ТС 029/2012 — ред. от 29.08.2023" in t
    assert unit["readinessText"][1] == "Не готово к печати — осталось: a; b."


def _has_playwright():
    r = subprocess.run([NODE, "-e", "require('playwright')"], capture_output=True, cwd=ROOT)
    return r.returncode == 0


@pytest.fixture(scope="module")
def e2e():
    if not _has_playwright():
        pytest.skip("Playwright не установлен")
    r = subprocess.run([NODE, str(ROOT / "tests/release20_e2e.js")], capture_output=True, text=True, timeout=300, cwd=ROOT)
    d = json.loads(r.stdout)
    assert not d["errors"], d["errors"]
    return d


def test_same_readiness_card_history_batch(e2e):
    """Приёмка ТЗ: одна проверка — в карточке, в открытой из истории записи и в пакете (строка XLSX) — одинаковые
    список «осталось до печати», итог и дозы. Открытие из истории не считает режим приёма подтверждённым (раньше
    сбрасывались догадка и диапазон приёма) и вообще работает (раньше падало: «run is not a function»)."""
    cs = e2e["cases"]
    assert set(cs) == {"no_dose", "range", "found"}
    for k, c in cs.items():
        assert c["first"]["status"] == c["reopened"]["status"] == c["batch"]["status"], k
        assert c["first"]["verdict"] == c["reopened"]["verdict"], k
        assert c["first"]["doses"] == c["reopened"]["doses"], k
        assert c["first"]["editions"] and c["first"]["editions"] == c["reopened"]["editions"], k
        assert ("к печати не готово" in c["listLine"]) == ("Не готово" in c["first"]["status"]), k
    assert "указать режим приёма" in cs["no_dose"]["reopened"]["status"] and cs["no_dose"]["batch"]["doseFound"] is False
    assert "указать режим приёма" not in cs["found"]["first"]["status"] and cs["found"]["batch"]["doseFound"] is True
    assert any("при наименьшем приёме: 600 мг/сут" in d for d in cs["range"]["reopened"]["doses"])
