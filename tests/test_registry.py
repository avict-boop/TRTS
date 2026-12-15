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
    # получатель «МОСКВАВИТА» ≠ импортёр; этикетка отличается от утверждённой (подробно — test_label_vs_sgr_proceive)
    assert r[0]["codes"] == ["info:sgr_registry_recipient", "ok:sgr_registry_ok", "warning:sgr_label_composition",
                             "warning:sgr_label_order", "warning:sgr_label_sections"], r[0]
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


DOC = RECORD["elements"][0]["data"]["DOC_LABEL"]
SGR_NO = "\nСвидетельство о государственной регистрации № АМ.01.01.01.003.R.000097.02.24\n"


def rows_by(diff, status):
    return [(r[1], r[2]) for r in diff["composition"]["rows"] if r[0] == status]


def test_label_vs_sgr_proceive():
    """Реальная этикетка «Просеив Ф» против утверждённой при регистрации: что совпало, чего нет, что исправить."""
    d = run_js([{"text": LABEL, "name": "«Просеив Ф»"}])[0]["diff"]
    c = d["composition"]
    assert 0.75 <= d["overall"] < 0.9 and d["level"] == "partial", d["overall"]
    assert 0.75 <= c["score"] < 0.9 and 0.75 <= c["order"] < 0.9
    # нет на этикетке: источник астаксантина, антислеживающий агент, антиокислитель премикса D3
    assert {s for s, _ in rows_by(d, "missing")} == {"водоросли гематококкус", "диоксид кремния аморфный", "альфа-Токоферол"}
    assert rows_by(d, "extra") == []
    spelling = dict(rows_by(d, "spelling"))
    assert spelling["холекальциферол"] == "колекальциферол" and spelling["стевиолгликозиды"] == "стевиогликозиды"
    # «аскорбил пальмитат» — то же, что «аскорбилпальмитат»; «натрия селенит» — «селенит натрия»; «сукроза» — синоним сахарозы
    assert ("аскорбилпальмитат", "аскорбил пальмитат") in rows_by(d, "same")
    assert ("селенит натрия", "натрия селенит") in rows_by(d, "same")
    assert ("сахароза", "сукроза") in rows_by(d, "wording")
    assert ("витамин С", "L-аскорбиновая кислота") in rows_by(d, "wording")
    assert ("витамин Е", None) in rows_by(d, "covered")                  # назван не «витамин Е», а его составляющие
    fn = [r for r in c["rows"] if r[3]]
    assert fn == [["same", "модифицированный крахмал", "крахмал модифицированный", {"sgr": "стабилизатор", "label": "носитель"}]]
    assert c["moved"] == ["регулятор кислотности – лимонная кислота", "ароматизатор «Абрикос»", "подсластитель – стевиолгликозиды"]
    assert c["structure"] == ["витамин Е", "астаксантин", "витамин D3"]
    assert d["sections"] == {"form": "same", "area": "differs", "recs": "same", "duration": "same", "contra": "same",
                             "storage": "same", "shelf": "same", "sale": "same", "maker": "same", "claims": "differs"}
    assert d["phrases"] == [["Содержит сахар и подсластитель.", False]]
    fixes = "\n".join(d["fixes"])
    for want in ["Добавить в состав «агент антислеживающий – диоксид кремния аморфный» — по СГР входит в «астаксантин»",
                 "Исправить написание: «колекальциферол» → «холекальциферол»",
                 "Указать полное название, как в СГР: «кальция фосфат» → «орто-Фосфат кальция 3-замещенный»",
                 "функциональный класс по СГР — «стабилизатор», на этикетке — «носитель»",
                 "«регулятор кислотности – лимонная кислота» — 2-й по СГР, на этикетке 14-й",
                 "нет «фолиевой кислоты, магния, цинка, селена, содержащей глутатион»",
                 "Добавить фразу, как в СГР: «Содержит сахар и подсластитель.»",
                 "в СГР — «МОСКВАВИТА», на этикетке — «Биоглобус»"]:
        assert want in fixes, want
    assert "«Донской»" not in fixes and "и?" not in fixes                # «Донскои?» в реестре → «Донской»


def test_label_vs_sgr_variants():
    exact = DOC.replace("и?", "й") + SGR_NO
    ecodes = (exact.replace("регулятор кислотности – лимонная кислота", "регулятор кислотности E330")
              .replace("подсластитель – стевиолгликозиды", "подсластитель Е960").replace("эмульгатор – лецитин", "эмульгатор E322"))
    two_years = LABEL.replace("Годен до: 01.02.2029", "Годен до: 01.02.2028")
    no_contra = LABEL.replace("Противопоказания: индивидуальная непереносимость компонентов, беременность, кормление грудью. "
                              "Перед применением рекомендуется проконсультироваться с врачом.\n", "")
    no_comp = "\n".join(x for x in LABEL.split("\n") if not x.startswith("Состав:"))
    extra = LABEL.replace("метилкобаламин;", "метилкобаламин; L-карнитин;")
    ocr = (FIX / "proceive_ocr.txt").read_text(encoding="utf-8")
    r = run_js([{"text": exact}, {"text": ecodes}, {"text": two_years}, {"text": no_contra}, {"text": no_comp},
                {"text": extra}, {"text": ocr}])
    # 0: утверждённый текст как есть — полное соответствие, без замечаний по этикетке
    assert r[0]["diff"]["overall"] > 0.995 and r[0]["diff"]["level"] == "full"
    assert "ok:sgr_label_match" in r[0]["codes"] and not [x for x in r[0]["codes"] if x.startswith("warning:sgr_label")]
    # 1: индексы E вместо названий — то же вещество, записанное иначе
    assert {s for s, _ in rows_by(r[1]["diff"], "wording")} >= {"лимонная кислота", "стевиолгликозиды", "лецитин"}
    assert not rows_by(r[1]["diff"], "missing") and not rows_by(r[1]["diff"], "extra")
    assert r[1]["diff"]["level"] == "full"
    # 2: срок годности по датам — 2 года вместо 3
    assert r[2]["diff"]["sections"]["shelf"] == "differs" and any("Срок годности по СГР" in f for f in r[2]["diff"]["fixes"])
    # 3: нет раздела «Противопоказания»
    assert r[3]["diff"]["sections"]["contra"] == "missing" and any("нет раздела «Противопоказания»" in m for m in r[3]["messages"])
    # 4: нет перечня «Состав:» — сверить нельзя, но об этом сказано
    assert r[4]["diff"]["composition"] is None and r[4]["diff"]["compositionMissing"]
    assert any("не найден перечень «Состав:»" in m for m in r[4]["messages"])
    # 5: лишний компонент
    assert rows_by(r[5]["diff"], "extra") == [(None, "L-карнитин")]
    # о веществе уже сказано в замечании «есть на этикетке, но не указан в составе по СГР» — второй раз не повторяется
    assert any("«L-карнитин» есть на этикетке, но не указан в составе по СГР" in m for m in r[5]["messages"])
    assert not any("нет в СГР — «L-карнитин»" in m for m in r[5]["messages"])
    # 6: распознанный OCR текст с ошибками: состав найден, опечатки — «написано иначе», а не «нет»
    d6 = r[6]["diff"]
    assert d6["composition"]["counts"]["missing"] <= 5 and 0.6 < d6["overall"] < 0.9, d6["composition"]["counts"]
    assert ("инозит", "инозиг") in rows_by(d6, "spelling")


def test_sgr_label_parsing():
    """Разбор перечня: функция до и после названия, группы «(носители)», «антиокислители: А и Б», скобки, E-коды."""
    if not shutil.which("node"):
        pytest.skip("нет Node.js")
    script = """
const S = require(process.argv[1]);
const items = (t) => S.parseList(t).map(function f(i) { return [i.names, i.fn, i.children.map(f)]; });
process.stdout.write(JSON.stringify({
  a: items("регулятор кислотности – лимонная кислота, витамин С (L-аскорбиновая кислота), астаксантин (водоросли, " +
           "эмульгатор – лецитин, антиокислители: смесь токоферолов и аскорбилпальмитат)"),
  b: items("инозит; крахмал кукурузный, вода (носители); лецитин (эмульгатор); цинк 10 мг"),
  c: S.compositionText("Форма: таблетки\\nСостав: А, Б,\\nВ (носитель).\\nПри употреблении: 1 таблетка\\nРекомендации: по 1"),
}));
"""
    res = subprocess.run(["node", "-e", script, str(ROOT / "site" / "js" / "sgrlabel.js")], capture_output=True, text=True,
                         timeout=60, check=True)
    out = json.loads(res.stdout)
    assert out["a"] == [[["лимонная кислота"], "регулятор кислотности", []],
                        [["витамин С", "L-аскорбиновая кислота"], None, []],
                        [["астаксантин"], None, [[["водоросли"], None, []], [["лецитин"], "эмульгатор", []],
                                                 [["смесь токоферолов"], "антиокислители", []], [["аскорбилпальмитат"], "антиокислители", []]]]]
    assert out["b"] == [[["инозит"], None, []], [["крахмал кукурузный"], "носители", []], [["вода"], "носители", []],
                        [["лецитин"], "эмульгатор", []], [["цинк"], None, []]]
    assert out["c"] == "А, Б,\nВ (носитель)"
