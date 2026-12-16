"""Сверка этикетки с СГР с помощью ИИ (site/js/sgrai.js, rules.json → ai_sgrcheck) — без обращения к OpenRouter:
запрос к модели, строгая схема ответа, проверка ответа (образец — tests/fixtures/ai_sgr_compare_proceive.json, написан вручную)."""
import copy
import json
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).parent.parent
RULES = json.loads((ROOT / "bad_checker" / "data" / "rules.json").read_text(encoding="utf-8"))
CFG = RULES["ai_sgrcheck"]
REPLY = json.loads((ROOT / "tests" / "fixtures" / "ai_sgr_compare_proceive.json").read_text(encoding="utf-8"))


def run(cases):
    if not shutil.which("node"):
        pytest.skip("нет Node.js")
    res = subprocess.run(["node", str(ROOT / "tests" / "sgrai_runner.js")], input=json.dumps(cases),
                         capture_output=True, text=True, timeout=60, check=True)
    *out, consts = json.loads(res.stdout)
    return out, consts["consts"]


def walk(node, path="schema"):
    """Все объекты схемы: строгий режим OpenAI/OpenRouter требует additionalProperties: false и все свойства в required."""
    if node.get("type") == "object":
        yield path, node
        for k, v in node["properties"].items():
            yield from walk(v, f"{path}.{k}")
    elif node.get("type") == "array":
        yield from walk(node["items"], path + "[]")


def test_config_and_strict_schema():
    # своего лимита длины ответа нет: длинный ответ на русском обрывался на 6000 токенах — «ответ не в формате JSON»
    assert CFG["version"] and "max_tokens" not in CFG and len(CFG["prompt"]) > 1000
    objs = list(walk(CFG["schema"]))
    assert len(objs) == 6
    for path, o in objs:
        assert o["additionalProperties"] is False, path
        assert sorted(o["required"]) == sorted(o["properties"]), path
    # в строгом режиме ограничения minimum/maximum/minLength поддерживаются не везде — их нет
    text = json.dumps(CFG["schema"])
    assert not any(k in text for k in ['"minimum"', '"maximum"', '"minLength"', '"pattern"'])
    # образец ответа — по схеме (обязательные поля, значения перечислений)
    props = CFG["schema"]["properties"]
    assert set(REPLY) - {"_comment"} == set(CFG["schema"]["required"])
    sec_enum = props["sections"]["items"]["properties"]["status"]["enum"]
    assert all(s["status"] in sec_enum for s in REPLY["sections"])


def test_request():
    (strict, loose), consts = run([{}, {"strict": False}])
    # перечисления схемы и модуля совпадают
    props = CFG["schema"]["properties"]
    assert props["sections"]["items"]["properties"]["status"]["enum"] == consts["SECTION_STATUS"]
    assert props["composition"]["properties"]["status"]["enum"] == consts["SECTION_STATUS"]
    assert props["program_findings"]["items"]["properties"]["verdict"]["enum"] == consts["VERDICT"]
    r = strict["request"]
    assert r["model"] == "test/model" and r["temperature"] == 0 and "max_tokens" not in r
    assert r["response_format"]["json_schema"]["name"] == "sgr_label_compare" and r["response_format"]["json_schema"]["strict"] is True
    text = r["messages"][0]["content"]
    assert text.startswith(CFG["prompt"])
    assert "=== ЗАПИСЬ РЕЕСТРА: СГР AM.01.01.01.003.R.000097.02.24 ===" in text
    assert "Получатель СГР (поле записи): ООО \"МОСКВАВИТА\"" in text
    # утверждённая этикетка — после очистки (как у программы): «Донскои?» → «Донской»
    assert "Муниципальный округ Донской" in text and "Донскои?" not in text
    assert "=== ЭТИКЕТКА ПРОДУКТА" in text and "ООО «Биоглобус»" in text
    # замечания программы — пронумерованы, с важностью; номера совпадают с порядком в сверке программы
    fixes = strict["fixes"]
    assert len(fixes) == 18
    assert f"1. [обязательно] {fixes[0]}" in text
    assert f"17. [по желанию] {fixes[16]}" in text
    assert "ВНИМАНИЕ: в реестре опубликована только часть" not in text
    # без строгой схемы — схема в тексте запроса
    lr = loose["request"]
    assert "response_format" not in lr
    assert "Ответь ТОЛЬКО JSON-объектом по схеме" in lr["messages"][0]["content"] and '"program_findings"' in lr["messages"][0]["content"]


def test_request_partial_record():
    """Российская запись: в реестре только часть этикетки — модель предупреждена, разделы без текста не снижают оценку."""
    (c,), _ = run([{"num": "RU.77.99.88.003.R.004887.12.26", "label": "Состав: витамин С. Рекомендации по применению: по 1 капсуле в день."}])
    assert c["partial"]
    assert "ВНИМАНИЕ: в реестре опубликована только часть утверждённой этикетки" in c["request"]["messages"][0]["content"]
    assert "[_" not in c["request"]["messages"][0]["content"]            # служебная разметка реестра убрана из полей организаций


def test_normalize_sample():
    (c,), _ = run([{}])
    n = c["normalized"]
    assert n["overall"] == 82 and n["level"] == "partial" and n["levelText"] == "частично соответствует"
    assert n["summary"].startswith("По смыслу этикетка в основном совпадает")
    assert len(n["sections"]) == 12
    by = {s["title"]: s for s in n["sections"]}
    assert by["Область применения"]["status"] == "differs" and by["Область применения"]["sgrFound"] and by["Область применения"]["labelFound"]
    assert by["Условия хранения"]["labelFound"]                                   # «+25°C» — знаки не учитываются
    assert by["Срок годности"]["labelFound"]
    # выдуманная цитата этикетки замечена
    assert by["Название"]["sgrFound"] is True and by["Название"]["labelFound"] is False
    assert n["unverifiedQuotes"] == 1
    assert by["Фраза «Содержит сахар и подсластитель»"]["labelFound"] is None   # пустая цитата — нечего проверять
    assert n["agreement"] == {"total": 18, "confirmed": 12, "falseAlarm": 5, "unsure": 1, "unrated": 0}
    fa = [f for f in n["findings"] if f["verdict"] == "false_alarm"]
    assert [f["id"] for f in fa] == [4, 6, 7, 14, 15]
    assert fa[1]["text"] == c["fixes"][5] and "колекальциферол" in fa[1]["text"]
    assert n["composition"]["order"] == "differs" and len(n["composition"]["missing"]) == 3 and len(n["composition"]["different"]) == 2
    assert [f["priority"] for f in n["fixes"]].count("must") == 5 and len(n["fixes"]) == 7
    assert len(n["missed"]) == 1


def test_normalize_untrusted_reply():
    """Ответ модели не доверяется: неизвестные значения, лишние номера, повторы, мусор — отбрасываются или приводятся."""
    bad = copy.deepcopy(REPLY)
    bad["overall"] = 140
    bad["sections"][0]["status"] = "почти"                         # неизвестный статус → «отличается»
    bad["sections"].append({"title": "", "status": "same"})        # без названия — отброшен
    bad["program_findings"] = [{"id": 99, "verdict": "confirmed", "comment": ""},   # нет такого замечания
                               {"id": 2, "verdict": "maybe", "comment": "?"},       # неизвестный вердикт → «не уверен»
                               {"id": 2, "verdict": "false_alarm", "comment": ""},  # повтор номера — первый ответ
                               {"id": "1", "verdict": "false_alarm", "comment": ""}, # номер строкой — принимается
                               {"id": 1.5, "verdict": "confirmed", "comment": ""}, None]
    bad["fixes"] = [{"text": "  ", "priority": "must"}, {"text": "Сделать так", "priority": "срочно"}, "мусор"]
    bad["missed"] = ["", "  что-то ", 5]
    bad["composition"] = None
    empty = {}
    (c, e, s), _ = run([{"reply": bad}, {"reply": empty}, {"reply": {"overall": "73.6"}}])
    n = c["normalized"]
    # 140 — вне 0–100: не «100%», а «не оценено» с причиной (аудит v6); 16 замечаний программы без ответа — тоже причина
    assert n["overall"] is None and n["level"] is None and n["scoreNote"] == "оценка ИИ вне диапазона 0–100 (140)"
    assert "ИИ не ответил по замечаниям программы № 3, 4" in "; ".join(n["capReasons"])
    # повтор номера с другим ответом — противоречие (не «первый ответ»)
    assert "противоречивые ответы ИИ по замечаниям № 2" in n["capReasons"]
    assert n["sections"][0]["status"] == "differs" and len(n["sections"]) == 12
    assert [(f["id"], f["verdict"]) for f in n["findings"]] == [(1, "false_alarm"), (2, "unsure")]
    assert n["agreement"] == {"total": 18, "confirmed": 0, "falseAlarm": 1, "unsure": 1, "unrated": 16}
    assert n["fixes"] == [{"text": "Сделать так", "priority": "must"}]
    assert n["missed"] == ["что-то", "5"]
    assert n["composition"]["status"] == "differs" and n["composition"]["order"] == "unknown" and n["composition"]["missing"] == []
    m = e["normalized"]
    assert m["overall"] is None and m["level"] is None and m["sections"] == [] and m["findings"] == [] and m["agreement"]["unrated"] == 18
    assert s["normalized"]["overall"] == 74 and s["normalized"]["level"] == "partial"


def test_parse_truncated_reply():
    """Ответ, оборванный по длине: показывается полученная часть — только целые значения; ответ целиком — как есть."""
    full = json.dumps({k: v for k, v in REPLY.items() if k != "_comment"}, ensure_ascii=False, indent=1)
    cuts = list(range(20, len(full), 37))
    cases = [{"parse": full}, {"parse": "```json\n" + full + "\n```"}, {"parse": "Вот ответ: " + full + " Готово."},
             {"parse": "не JSON вовсе"}, {"parse": '{"overall": 7'}]
    cases += [{"parse": full[:n], "finish": "length"} for n in cuts]
    (whole, fenced, wrapped, junk, tiny, *parts), _ = run(cases)
    assert whole["truncated"] is False and whole["data"]["overall"] == 82
    assert fenced["data"]["overall"] == 82 and wrapped["data"]["overall"] == 82 and not wrapped["truncated"]
    assert "error" in junk and "error" in tiny
    ok = [p for p in parts if "data" in p]
    assert len(ok) >= len(parts) - 3                                   # почти любой обрыв даёт часть ответа
    for p in ok:
        d = p["data"]
        assert p["truncated"] is True and d["overall"] == 82
        for s in d.get("sections", []):                              # элементы — только целые
            assert set(s) == {"title", "status", "sgr", "label", "comment"}
        for f in d.get("program_findings", []):
            assert set(f) == {"id", "verdict", "comment"}
        if "composition" in d:                                        # «состав» — только целиком
            assert set(d["composition"]) == {"status", "missing", "extra", "different", "order", "comment"}
    # обрыв в конце: всё, кроме последних исправлений
    last = parts[-1]["data"]
    assert len(last["program_findings"]) == 18 and 0 < len(last["fixes"]) <= 7
    # после разбора — пометка «оборвался» в итоге
    (c,), _ = run([{"reply": last}])
    assert c["normalized"]["truncated"] is False                       # normalize помечает, только если передано truncated
