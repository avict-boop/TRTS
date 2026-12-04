"""Проверка СГР по Единому реестру ЕАЭС: серверный запрос (bad_checker/registry.py) и сверка (site/js/registry.js)."""
import io
import json
import shutil
import subprocess
from pathlib import Path

import pytest

from bad_checker import registry

ROOT = Path(__file__).parent.parent
FIX = ROOT / "tests" / "fixtures"
LABEL = (FIX / "proceive_ai.txt").read_text(encoding="utf-8")
RECORD = json.loads((FIX / "registry_proceive.json").read_text(encoding="utf-8"))


def run_js(cases):
    if not shutil.which("node"):
        pytest.skip("нет Node.js")
    res = subprocess.run(["node", str(ROOT / "tests" / "registry_runner.js")], input=json.dumps(cases),
                         capture_output=True, text=True, timeout=60, check=True)
    return json.loads(res.stdout)


def test_registry_compare_cases():
    cases = [
        {"text": LABEL, "name": "«Просеив Ф»"},                                                     # 0 совпадает
        {"text": LABEL, "patch": {"STATUS": {"name": "аннулирован / отозван"}}},                    # 1 аннулирован
        {"text": LABEL, "empty": True},                                                             # 2 нет в реестре
        {"text": LABEL.replace("Витамин B12 | 25 мкг | 833% *\n", "Витамин B12 | 25 мкг | 833% *\nЖелезо | 14 мг | 100% *\n")},  # 3 лишнее
        {"text": LABEL.replace("Цинк | 15 мг | 125% * **\n", "").replace("цинка сульфат моногидрат; ", "")},  # 4 нет цинка
        {"text": LABEL, "patch": {"DOC_LABEL": RECORD["elements"][0]["data"]["DOC_LABEL"].replace(
            "\nСодержит сахар", "\nСодержание в 1 саше-пакете: витамин B12 – 9 мкг.\nСодержит сахар")}},           # 5 доза
        {"text": LABEL, "patch": {"FIRMMADE_NAME": "Solgar Vitamin and Herb", "NAME_PROD": "БАД «Другой продукт»"}},   # 6
        {"text": "Состав: цинк 10 мг", "name": "«Просеив Ф»"},                                    # 7 без номера, поиск по названию
        {"text": LABEL + "\nДетям с 3 лет по 1/2 саше-пакета в день."},                          # 8 дети — не по СГР
        {"text": LABEL, "patch": {"DOC_USEAREA": "Для реализации населению в качестве БАД для детей с 3 лет"}},  # 9 по СГР — детям
        {"text": LABEL + "\nНе рекомендуется детям до 14 лет."},                                  # 10 противопоказание — не рекомендация
    ]
    r = run_js(cases)
    assert r[0]["status"] == "found"
    assert r[0]["codes"] == ["info:sgr_registry_recipient", "ok:sgr_registry_ok"], r[0]    # получатель «МОСКВАВИТА» ≠ импортёр
    assert "critical:sgr_registry_status" in r[1]["codes"]
    assert r[2]["status"] == "not_found" and r[2]["codes"] == ["warning:sgr_registry_not_found"]
    assert "warning:sgr_registry_extra:iron" in r[3]["codes"]
    assert "warning:sgr_registry_missing:zinc" in r[4]["codes"]
    assert "warning:sgr_registry_dose:vit_b12" in r[5]["codes"], r[5]
    assert {"warning:sgr_registry_maker", "warning:sgr_registry_name"} <= set(r[6]["codes"])
    assert r[7]["status"] == "no_number" and r[7]["codes"] == ["info:sgr_registry_by_name"]
    assert "warning:sgr_registry_scope" in r[8]["codes"], r[8]
    assert "warning:sgr_registry_scope" in r[9]["codes"], r[9]
    assert "warning:sgr_registry_scope" not in r[0]["codes"]
    assert "warning:sgr_registry_scope" not in r[10]["codes"], r[10]
    # сахар и технологические добавки (носители, эмульгаторы) — не повод для расхождения
    assert not [c for c in r[0]["codes"] if "sucrose" in c or "calcium" in c]


def test_query_trims_and_caches(monkeypatch):
    calls = []

    class Resp(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def fake_urlopen(req, timeout):
        calls.append(req.full_url)
        el = dict(RECORD["elements"][0])
        el["data"] = {**el["data"], "SECRET_FIELD": "x"}
        return Resp(json.dumps({"elements": [el]}).encode())

    registry._cache.clear()
    monkeypatch.setattr(registry.urllib.request, "urlopen", fake_urlopen)
    out = registry.query("NUMB_DOC", "000097.02.24", 50)
    assert out["elements"][0]["data"]["NUMB_DOC"] == "AM.01.01.01.003.R.000097.02.24"
    assert "SECRET_FIELD" not in out["elements"][0]["data"]
    assert out["elements"][0]["card_url"].startswith("https://nsi.eaeunion.org/portal/1995/card/")
    assert "dictionaries/1995/elements" in calls[0] and "NUMB_DOC" in calls[0]
    registry.query("NUMB_DOC", "000097.02.24", 50)
    assert len(calls) == 1                                       # второй раз — из кэша


@pytest.mark.parametrize("field,value", [("FIRMGET_INN", "123"), ("NUMB_DOC", "1"), ("NAME_PROD", "x" * 200)])
def test_query_rejects_bad_input(field, value):
    with pytest.raises(ValueError):
        registry.query(field, value)


def test_registry_status_dictionary_and_number_limit():
    nums = " ".join(f"RU.77.99.11.003.R.00012{k}.01.24" for k in range(5))
    r = run_js([
        {"text": LABEL, "patch": {"STATUS": {"name": "Статус действия уточняется"}}},
        {"text": LABEL, "patch": {"STATUS": {"name": "Срок действия истёк"}}},
        {"text": "Состав: цинк 10 мг. СГР " + nums},
    ])
    assert "warning:sgr_registry_status_unknown" in r[0]["codes"] and "ok:sgr_registry_ok" not in r[0]["codes"]
    assert "critical:sgr_registry_status" in r[1]["codes"] and "ok:sgr_registry_ok" not in r[1]["codes"]
    assert "warning:sgr_registry_skipped" in r[2]["codes"]
    assert any("RU.77.99.11.003.R.000124.01.24" in m for m in r[2]["messages"])
