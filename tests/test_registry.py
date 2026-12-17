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


# ---------- реальные записи реестра (tests/fixtures/registry_real.json — публичные данные nsi.eaeunion.org) ----------
REAL = {e["data"]["NUMB_DOC"]: e["data"] for e in
        json.loads((FIX / "registry_real.json").read_text(encoding="utf-8"))["elements"]}


def run_real(cases):
    if not shutil.which("node"):
        pytest.skip("нет Node.js")
    res = subprocess.run(["node", str(ROOT / "tests" / "registry_real_runner.js")], input=json.dumps(cases),
                         capture_output=True, text=True, timeout=60, check=True)
    return json.loads(res.stdout)


def self_text(num):
    """Этикетка, напечатанная в точности по записи реестра: название, область применения, утверждённый текст, изготовитель."""
    d = REAL[num]
    area = (d["DOC_USEAREA"] or "").replace("(далее согласно приложению)", "")
    return (f"{d['NAME_PROD']}\nОбласть применения: {area}\n{d['DOC_LABEL']}\n"
            f"Изготовитель: {d['FIRMMADE_NAME']}, {d['FIRMMADE_ADDR']}\nСГР {num}")


def test_real_records_parsing():
    """Разделы утверждённой этикетки определяются по реальным записям: заголовки через тире и без двоеточия,
    один абзац, «Срок годности и условия хранения:», подзаголовки рекомендаций, «ОСОБЫЕ УКАЗАНИЯ», два перечня состава."""
    nums = ["AM.01.07.01.003.R.000407.12.26", "RU.77.99.88.003.R.004887.12.26", "RU.77.99.88.003.R.004864.12.26",
            "RU.77.99.22.003.R.004873.12.26", "AM.01.06.01.003.R.000423.12.26", "AM.01.01.01.003.R.001539.12.26",
            "KG.11.01.09.003.R.006255.12.26", "AM.01.06.01.003.R.000425.12.26", "AM.01.06.01.003.R.000085.03.26"]
    p = dict(zip(nums, run_real([{"parse": n} for n in nums])))
    # «Продолжительность приема - 1 месяц.» — тире вместо двоеточия, всё в одном абзаце
    a = p["AM.01.07.01.003.R.000407.12.26"]
    assert a["byKey"]["duration"] == "1 месяц." and a["byKey"]["shelf"] == "3 года." and not a["partial"]
    assert a["byKey"]["contra"].endswith("проконсультироваться с врачом.")
    # российская запись: «в соответствии с ТР ТС 022/2011.» и заголовки без двоеточия («Противопоказания индивидуальная…»)
    b = p["RU.77.99.88.003.R.004887.12.26"]
    assert b["partial"] and not b["comps"]
    assert b["byKey"]["contra"].startswith("индивидуальная непереносимость компонентов, беременность")
    assert b["byKey"]["shelf"] == "2 года." and b["byKey"]["storage"].startswith("хранить в сухом")
    assert b["byKey"]["duration"] == "1 месяц. При необходимости прием можно повторить."
    # «Принимать: детям от 3 до 14 лет…» — подзаголовок внутри рекомендаций, а не новый раздел
    c = p["RU.77.99.88.003.R.004864.12.26"]
    assert "Принимать: детям от 3 до 14 лет" in c["byKey"]["recs"]
    assert any("in bulk" in x for x in c["phrases"])
    # «Срок годности и условия хранения: 2 года… Хранить…» — два раздела под одним заголовком
    d = p["RU.77.99.22.003.R.004873.12.26"]
    assert d["byKey"]["shelf"].startswith("2 года") and "Хранить в оригинальной упаковке" in d["byKey"]["storage"]
    # «Условия хранения. Хранить…», «Область применения. Повышает…» — заголовок с точкой
    e = p["AM.01.06.01.003.R.000423.12.26"]
    assert e["byKey"]["storage"].startswith("Хранить упаковку плотно закрытой") and e["byKey"]["area"].startswith("Повышает")
    assert len(p["AM.01.01.01.003.R.001539.12.26"]["comps"]) == 2             # «Состав таблетки:» и «Состав капсулы:»
    assert p["KG.11.01.09.003.R.006255.12.26"]["byKey"]["caution"].startswith("индивидуальная повышенная чувствительность")
    f = p["AM.01.06.01.003.R.000425.12.26"]
    assert f["byKey"]["caution"] == "• Не следует превышать рекомендуемую суточную дозу."
    assert any(x.startswith("• Биологически активная добавка к пище не является лекарственным средством") for x in f["phrases"])
    g = p["AM.01.06.01.003.R.000085.03.26"]
    assert "Разведение раствора:" in g["byKey"]["recs"] and "ТУ" not in g["byKey"]["storage"]
    assert any(x.startswith("Согласно ТУ") for x in g["phrases"])


def test_real_records_self_check():
    """Этикетка точно по записи реестра — никаких отличий; только сведения (получатель) и, если в реестре только часть
    этикетки, — предупреждение «сверьте остальное по приложению к СГР» (сверка не полная)."""
    nums = list(REAL)
    res = dict(zip(nums, run_real([{"text": self_text(n)} for n in nums])))
    for num, r in res.items():
        assert r["status"] == "found", num
        assert r["diff"]["overall"] > 0.995, (num, r["diff"])
        bad = [c for c in r["codes"] if c.split(":")[0] in ("warning", "critical") and c != "warning:sgr_label_partial"]
        assert ("warning:sgr_label_partial" in r["codes"]) == bool(r["diff"]["partial"]), (num, r["codes"])
        expect = {"AM.01.48.01.003.R.000351.12.22": ["critical:sgr_registry_status"],       # удалена в связи с переоформлением
                  "RU.78.01.06.008.Е.005271.08.11": ["warning:sgr_registry_type"]}           # не БАД
        assert bad == expect.get(num, []), (num, r["codes"])
    # российские записи: в реестре только часть этикетки — об этом сказано; область применения — из поля записи
    ru = res["RU.77.99.88.003.R.004887.12.26"]
    assert "warning:sgr_label_partial" in ru["codes"] and ru["diff"]["partial"] and ru["diff"]["sources"] == {"area": "record"}
    assert "warning:sgr_label_partial" not in res["AM.01.07.01.003.R.000407.12.26"]["codes"]
    # «Пищевые продукты, в другом месте не поименованные» в поле вида продукции, но по названию — БАД
    assert "warning:sgr_registry_type" not in res["KG.11.01.09.003.R.006255.12.26"]["codes"]
    # переоформленное свидетельство: что случилось и какой номер действует
    old = res["AM.01.48.01.003.R.000351.12.22"]
    assert any("переоформлено" in m for m in old["messages"])
    assert "info:sgr_registry_replacement" in old["codes"] and any("AM.01.48.01.003.R.000419.12.26" in m for m in old["messages"])


def test_real_records_differences():
    """Отличия от реальной записи находятся: дети, название, срок приёма, противопоказания, состав, меры предосторожности."""
    t = self_text
    cases = [
        t("RU.77.99.88.003.R.004864.12.26").replace("Принимать: детям от 3 до 14 лет по 1 порции в день непосредственно после еды; "
                                                    "подросткам от 15 до 17 лет и взрослым", "Принимать: взрослым"),
        t("AM.01.07.01.003.R.000407.12.26") + "\nДетям с 3 лет по 1 таблетке в день.",
        t("RU.77.99.88.003.R.004887.12.26").replace('"АНГИОПРО® (ANGIOPRO)"', '"КАРДИОПЛЮС"'),
        t("AM.01.07.01.003.R.000407.12.26").replace("Продолжительность приема - 1 месяц", "Продолжительность приема - 2 месяца"),
        t("RU.77.99.88.003.R.004887.12.26").replace("Противопоказания индивидуальная непереносимость компонентов, беременность, "
                                                    "кормление грудью, состояния, при которых противопоказаны препараты йода.", ""),
        t("AM.01.01.01.003.R.001539.12.26").replace("цинка цитрат, ", ""),
        t("AM.01.06.01.003.R.000425.12.26").replace("Не следует превышать рекомендуемую суточную дозу.", ""),
        t("RU.77.99.88.003.R.004887.12.26").split("\nИзготовитель:")[0] + "\nСГР RU.77.99.88.003.R.004887.12.26",
    ]
    r = run_real([{"text": x} for x in cases])
    # 0: по СГР — и детям (в рекомендациях), на этикетке — только взрослым
    assert "warning:sgr_registry_scope" in r[0]["codes"] and r[0]["diff"]["sections"]["recs"] == "differs"
    # 1: на этикетке — детям, по СГР — нет
    assert "warning:sgr_registry_scope" in r[1]["codes"] and any("детям продукт не рекомендован" in m for m in r[1]["messages"])
    # 2: название в прямых кавычках
    assert "warning:sgr_registry_name" in r[2]["codes"] and any("«АНГИОПРО® (ANGIOPRO)»" in m for m in r[2]["messages"])
    # 3: «Продолжительность приема - 2 месяца» вместо «- 1 месяц»
    assert r[3]["diff"]["sections"]["duration"] == "differs" and any("продолжительность приёма (нет «1 месяц»)" in m for m in r[3]["messages"])
    assert r[4]["diff"]["sections"]["contra"] in ("differs", "missing") and "warning:sgr_label_sections" in r[4]["codes"]
    assert "warning:sgr_registry_missing:zinc" in r[5]["codes"]
    assert r[6]["diff"]["sections"]["caution"] == "differs"
    # 7: изготовителя и получателя нет на этикетке; служебная разметка реестра «[_НАЧАЛО_][_ОГРН_:_…_]» в текст не попадает
    assert {"warning:sgr_registry_maker", "info:sgr_registry_recipient"} <= set(r[7]["codes"])
    assert any("ГРИТТ ФАРМ" in m and "(ОГРН 1215800005552)" in m for m in r[7]["messages"])
    assert not [m for x in r for m in x["messages"] if "[_" in m or "далее согласно приложению" in m]
    for x in r:
        assert "critical:sgr_registry_status" not in x["codes"] and "warning:sgr_registry_type" not in x["codes"]


def test_registry_name_variants_and_short_i():
    """Живой прогон .15: в СГР «Оушен Иодин / Ocean Iodine», распознавание фото читает то «Иодин», то «Йодин» —
    замечание «название не найдено» не должно зависеть от кратки; варианты через «/» — каждый сам по себе."""
    name = {"NAME_PROD": "Биологически активная добавка к пище «Оушен Иодин / Ocean Iodine»"}
    plain = LABEL.replace("Просеив Ф", "Тест")
    cases = [
        {"text": plain + "\n«Оушен Йодин / Ocean Iodine»", "patch": name},     # 0 «Й» вместо «И»
        {"text": plain + "\n«Оушен Иодин»", "patch": name},                    # 1 только русский вариант
        {"text": plain + "\nOcean Iodine", "patch": name},                     # 2 только латинский вариант
        {"text": plain + "\n«Оушен Магний»", "patch": name},                   # 3 другое название
    ]
    r = run_js(cases)
    for i in (0, 1, 2):
        assert "warning:sgr_registry_name" not in r[i]["codes"], (i, r[i])
    assert "warning:sgr_registry_name" in r[3]["codes"]
