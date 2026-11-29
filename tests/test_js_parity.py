"""JS-движок (site/js/engine.js) должен давать те же результаты, что и Python-версия."""
import json
import shutil
import subprocess
from pathlib import Path

import pytest

from bad_checker import analyze
from bad_checker.parser import fix_ocr_text, product_from_text

ROOT = Path(__file__).parent.parent
NODE = shutil.which("node")

CASES = [
    {"text": (ROOT / "examples" / "fatburner_bad.txt").read_text(encoding="utf-8"), "units_per_day": 2},
    {"text": (ROOT / "examples" / "us_label.txt").read_text(encoding="utf-8")},
    {"text": "Состав:\nВитамин C (аскорбиновая кислота) – 80 мг\nВитамин D3 – 400 МЕ\nЦинк 10 мг\nСелен 55 мкг\n"
             "Биологически активная добавка к пище. Не является лекарственным средством. Рекомендации по применению: "
             "1 таблетка. Противопоказания: беременность. Хранить в сухом месте. Срок годности 2 года. "
             "Изготовитель: ООО «Пример». СГР RU.77.99.11.003.R.000123.01.24"},
    {"text": "Zutaten: Magnesiumcitrat 400 mg; Vitamin B6 (Pyridoxinhydrochlorid) 1,4 mg; Folsäure 200 µg; "
             "Koffein 200 mg. Heilt Müdigkeit. Verzehrempfehlung: 2 Kapseln täglich", "units_per_day": 2},
    {"text": "Ingrédients : vitamine C 1 000 mg ; fer 14 mg ; sélénium 55 µg ; E123"},
    {"text": "Пантотенат кальция 5 мг\nКальция карбонат 500 мг\nВитамин E 1000 МЕ\nМагний 100 мг (в пересчете на магний)\n"
             "Помогает в лечении усталости. СГР RU.77.99.32.003.Е.001234.13.15"},
    {"text": "Ephedra sinica 10 mg; Sibutramine 5 mg; Yohimbine HCl 2 mg; Senna leaf 300 mg; DMAA 50 mg"},
    {"text": "Цинк 25,5 мг; Хром 0,15 мг; Йод 0.3 мг; Витамин A 10000 МЕ", "units_per_day": 1.5},
    {"text": "配料: 维生素C 1000毫克\n锌 30毫克\n麻黄提取物 50毫克\n维生素D3 2000国际单位\n本品可以治疗疲劳。"
             "每日一次，每次两粒。生产商：示例有限公司。保质期：两年。储存于阴凉干燥处。适用人群：成人。"},
    {"text": (ROOT / "examples" / "tr_label.txt").read_text(encoding="utf-8"), "units_per_day": 2},
    {"text": "BİLEŞENLER: Demir (demir bisglisinat) 14 mg; Bakır 1 mg; İyot 150 mcg; Kenevir yağı 100 mg; Sinameki 50 mg\n"
             "Bu ürün hastalıkları tedavi eder ve şifa verir."},
    {"text": (ROOT / "tests" / "fixtures" / "proceive_ocr.txt").read_text(encoding="utf-8"), "ocr": True},
    {"text": "Магний 196 м! 25% *|| Витамин BE 5мг | 250% * **\nКоэнзим 010 100 Mr 333%\nВитамин 03 15 мкr (600 МЕ) 150%",
     "ocr": True},
    {"text": (ROOT / "tests" / "fixtures" / "proceive_ai.txt").read_text(encoding="utf-8")},
    {"text": (ROOT / "tests" / "fixtures" / "orzax_d3_ai.txt").read_text(encoding="utf-8")},
    {"text": "Состав: инулин, магния цитрат (Mg), экстракт (листьев (мяты)), сахар.\nРекомендации по применению: по 1 таблетке в день.\n"
             "Содержание в 1 таблетке:\nМагний | 50 мг | 13%\n* % от АУП — адекватный уровень\nУсловия хранения: в сухом месте."},
    # пищевые добавки: исключённая (E201), разрешённая (E202), «семейство» с буквой (E161g исключена, E161b разрешена)
    {"text": "Состав: инулин, сорбат натрия (E201), сорбат калия (E202), кантаксантин E161g, лютеин E161b"},
    # % АУП после «ТЭ» и «(600 МЕ) |», устаревший АУП на этикетке, технологическая добавка без количества
    {"text": "Состав: инулин; кальция фосфат (агент антислеживающий); магния цитрат.\nВитамин E | 12 мг ТЭ | 80% *\n"
             "Витамин D3 | 15 мкг (600 МЕ) | 150%\nВитамин C | 180 мг | 225%\nСелен | 50 мкг | 67%"},
    {"text": "Экстракт женьшеня 200 мг\nБарбарис корень 100 мг\nБарбарис плоды 50 мг\nМак 1 г\nГуммиарабик\nTribulus terrestris 500 mg"},
    {"text": "Экстракт женьшеня 200 мг"},
    {"text": "Железо 30 мг; Витамин C 10 мг; Креатин 3 г; Сахароза 1 г; Bifidobacterium lactis 5×10⁹ КОЕ; Лактобактерии 2 млрд КОЕ; Селен 50 мкг 67% *"},
    {"text": "Состав:\nВитамин C 90 мг", "label_text": "Настоящий борец с усталостью. Маковое поле. Содержит экстракт эфедры."},
    {"text": "Краситель E123; Е 330 лимонная кислота; E160a; E905c(i); Витамин E 150 мг; E171; Пропилпарабен; E952",
     "label_text": "Биологически активная добавка к пище. Не является лекарством. Витамин E 150 мг (1000% от АУП)."},
    {"text": "Витамин D3 10 мкг\nЖелезо 12 мг\nКофеин 20 мг\nЭкстракт эхинацеи 50 мг\nШиповник плоды 100 мг\nЦинк 8 мг",
     "label_text": "Рекомендации по применению: детям от 3 до 7 лет по 1 таблетке в день. Хранить в недоступном для детей месте."},
    {"text": "Витамин C 30 мг\nЭкстракт ромашки 10 мг\nМята 5 мг\nЖелеза фумарат 3 мг", "label_text": "Детям с 1,5 лет по 1 саше в день."},
    {"text": "Кофеин 180 мг\nКреатин моногидрат 5 г\nD-рибоза 3 г", "label_text": "Специализированная пищевая продукция для питания спортсменов. Принимать по 1 порции."},
    {"text": "тримагния цитрат; Магния оксид 100 мг; Магния таурат 100 мг; Цинка пиколинат 10 мг; Железа сахарат 14 мг; Хрома трикарбонат 50 мкг"},
    {"text": "Витамин C 100 мг", "label_text": "Противопоказания: детский возраст до 14 лет. Принимать взрослым по 1 таблетке."},
    {"text": "Состав:\nВитамин D3 10 мкг\nЖелезо 12 мг\nХрома трикарбонат 50 мкг\nРекомендации по применению: детям от 3 до 7 лет по 1 таблетке в день."},
    {"text": "Цинк 3 мг", "label_text": "Детям с 6 месяцев по 1 саше"},
    {"text": ""},
    # проверка этикетки: подсластители, аспартам, красители, импортёр, наименование, основа дозировки, функции добавок
    {"text": "Состав: ксилит, аспартам (E951), краситель тартразин E102, E551, магния стеарат (агент антислеживающий), витамин C 100 мг",
     "name": "Магний B6 Форте", "label_text": "Состав: ксилит, аспартам (E951), краситель тартразин E102, E551, витамин C 100 мг. "
     "Содержание в 2 таблетках: витамин C 100 мг. Принимать по 1 таблетке 1 раз в день. Изготовитель: Nutra Ltd, Istanbul, Turkey. "
     "Срок годности. Хранить в недоступном для детей месте. Клинически доказано, рекомендовано врачами. БАД."},
    {"text": "Состав: мальтит, сукралоза, стевиол гликозиды, E129, лактоза, соевый лецитин (эмульгатор), Витамин D3 10 мкг",
     "name": "Vitamin D3 Kids", "facts": {"eac": "нет", "datamatrix": "есть"},
     "label_text": "Состав: мальтит, сукралоза, стевиол гликозиды, E129, лактоза, соевый лецитин (эмульгатор). Содержит подсластители. "
     "При чрезмерном употреблении может оказывать слабительное действие. Содержит краситель, который может оказывать отрицательное "
     "влияние на активность и внимание детей. Изготовитель: Хелс Лаб ГмбХ, Германия. Импортёр: ООО «Ромашка», Россия. "
     "Дата изготовления: 01.2026. Годен до: см. на дне упаковки. Хранить при температуре не выше 25 °C. Содержание в 2 капсулах; по 2 капсулы в день."},
    # единицы величин, добровольные заявления, маркировка упаковки, иностранный текст, запреты ст. 25 38-ФЗ
    {"text": "Состав: Витамин D3 1000 МЕ; Цинк 10мг; Магний 50 мг. в таблетке",
     "label_text": "Состав: Витамин D3 1000 МЕ; Цинк 10мг; Магний 50 мг. в таблетке. Без ГМО, натуральный продукт. PP 05. "
     "Ingredients: vitamin D3, zinc citrate, magnesium oxide, microcrystalline cellulose. Мне помогло избавиться от усталости, "
     "исследования доказали эффект. Не является лекарством."},
    # слитное написание вместо дефиса; строки таблицы, распознанные не полностью
    {"text": "Миоинозит 2000 мг\nАльфатокоферол 10 мг\nОмега3 500 мг\nи 2000 мг 400%\nагний 100 мг 25%\nГлутатион 50 мг\nБетакаротин 3 мг"},
    # проверка упаковки: факты по фото всех сторон
    {"text": "Состав: аскорбиновая кислота, ароматизатор «Апельсин», витамин C 100 мг", "name": "Витамин C",
     "facts": {"mode": "package", "eac": "есть", "datamatrix": "нет", "pack": "есть", "date_printed": "нет",
               "images": ["апельсин", "листья мяты"], "legibility": ["состав напечатан очень мелко на сгибе"],
               "names": ["Витамин С", "«Витамин С Форте»", "Vitamin C"]},
     "label_text": "Биологически активная добавка к пище. Состав: аскорбиновая кислота, ароматизатор «Апельсин». Дата изготовления: см. на дне."},
]


def python_result(c):
    text = fix_ocr_text(c["text"]) if c.get("ocr") else c["text"]
    p = product_from_text(text, units_per_day=c.get("units_per_day", 1), label_text=c.get("label_text"))
    if c.get("name"):
        p.name = c["name"]
    p.facts = c.get("facts")
    r = analyze(p)
    return {"verdict": r.verdict, "codes": sorted(f.code for f in r.findings), "fixed": text,
            "ingredients": [[i.name, i.amount, i.unit, i.label_pct] for i in p.ingredients],
            "nutrients": [[n.nutrient_id, round(n.daily_amount, 6)] for n in r.nutrients],
            "messages": sorted(f.message for f in r.findings),
            "label": [[i["id"], i["status"], i["message"], i["fix"], i["missing"], i["liability"]] for i in r.label_checks]}


@pytest.mark.skipif(NODE is None, reason="Node.js не установлен")
def test_js_engine_matches_python():
    out = subprocess.run([NODE, str(ROOT / "tests" / "js_runner.js")], input=json.dumps(CASES),
                         capture_output=True, text=True, check=True)
    js = json.loads(out.stdout)
    for case, js_r in zip(CASES, js):
        py_r = python_result(case)
        assert js_r["fixed"] == py_r["fixed"], case["text"][:60]
        assert js_r["ingredients"] == py_r["ingredients"], case["text"][:60]
        assert js_r["codes"] == py_r["codes"], case["text"][:60]
        assert js_r["nutrients"] == py_r["nutrients"], case["text"][:60]
        assert js_r["verdict"] == py_r["verdict"]
        assert js_r["messages"] == py_r["messages"], case["text"][:60]
        assert js_r["label"] == py_r["label"], case["text"][:60]
