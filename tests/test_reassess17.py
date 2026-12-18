"""Реоценка .17 и ТЗ 18.12: режим приёма, часть > целого, Е-код с функцией в скобках, диапазон приёма, экстракт ≠ маркер,
неподтверждённые числа, пробелы и дубли сторон. Синтетические этикетки; сверка JS и Python; без сети."""
import json
import shutil
import subprocess
from pathlib import Path

import pytest

from bad_checker import analyze
from bad_checker.parser import InputError, norm_text, product_from_dict, product_from_text

ROOT = Path(__file__).resolve().parent.parent
NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(NODE is None, reason="нужен node")

BASE = """Биологически активная добавка к пище «Пример».
Не является лекарственным средством.
Область применения: дополнительный источник цинка.
Состав: цинк, желатин.
Содержание в 1 капсуле: Цинк 15 мг (100% от РУСП).
Рекомендации по применению: взрослым {use}.
Противопоказания: индивидуальная непереносимость компонентов.
Форма выпуска: 30 капсул. Масса нетто: 30 г.
Годен до 01.08.2028.
Изготовитель: ООО «Тест», Россия, г. Москва, ул. Примерная, д. 1."""

# фраза приёма → сколько капсул в сутки (цинк 15 мг на капсулу)
SCHEDULE = [
    ("по 1 капсуле утром и вечером", 2),
    ("по 1 капсуле 3 р/сут", 3),
    ("по 1 капсуле ×2 в день", 2),
    ("по одной капсуле два раза в день", 2),
    ("по 1 капсуле каждые 8 часов", 3),
    ("по 1 капсуле утром. По 1 капсуле вечером", 2),
    ("по 1 капсуле утром и дополнительно по 1 капсуле перед сном", 2),
    ("по 1-2 капсулы в день", 2),
]

D3_RANGE = "Состав: витамин D3 (холекальциферол) 10 мкг. Взрослым по 1-2 капсулы в день."
CASES = [
    {"text": D3_RANGE, "units_per_day": 2, "units_per_day_min": 1},
    {"text": "Состав: витамин D3 (холекальциферол) 50 мкг. Взрослым по 1-2 капсулы в день.", "units_per_day": 2, "units_per_day_min": 1},
    {"text": "Состав: экстракт плодов горького апельсина (биофлавоноиды цитрусовых) 50 мг, витамин C 80 мг.", "units_per_day": 2},
    {"text": "Состав: экстракт плодов горького апельсина (биофлавоноиды цитрусовых) 400 мг.", "units_per_day": 2},
    {"text": "Состав 1 капсулы: | Масса | % от АУП*; Общая Омега-3 | 780 мг | 39%.\nПищевая ценность на 1 капсулу: жиры – 0,01 г.", "units_per_day": 1},
    {"text": "Состав 1 капсулы: | Масса | % от АУП*; Общая Омега-3 | 780 мг | 39%.\nПищевая ценность на 1 капсулу: жиры – 1 г.", "units_per_day": 1},
    {"text": "Состав 1 капсулы: | Масса | % от АУП*; Общая Омега-3 | 780 мг | 39%.\nПищевая ценность на 100 г: жиры – 0,01 г.", "units_per_day": 1},
    {"text": "Состав: желатин, глицерин (Е422, загуститель), вода. Витамин D3 10 мкг.", "units_per_day": 1},
    {"text": "Состав: глицерин (Е422), лецитин (эмульгатор). Витамин D3 10 мкг.", "units_per_day": 1},
    {"text": "Состав: цинк 15 мг.", "units_per_day": 1, "dose_min_only": "сколько раз в сутки принимать, не сказано"},
]


@pytest.fixture(scope="module")
def js():
    data = {"engine": CASES, "dosing": [BASE.format(use=u) for u, _ in SCHEDULE] + [BASE.format(use="по 1 капсуле во время еды")],
            "app": [BASE.format(use=u) for u, _ in SCHEDULE] + [
                BASE.format(use="по 1 капсуле в день").replace(" ", "  "),
                "[Лицевая сторона]\n" + BASE.format(use="по 1 капсуле в день") + "\n[Оборотная сторона]\n" + BASE.format(use="по 1 капсуле в день"),
                BASE.format(use="по 1 капсуле в день"),
                BASE.format(use="по 1-2 капсулы в день"),
                BASE.format(use="по 1 капсуле во время еды"),
            ]}
    out = subprocess.run([NODE, str(ROOT / "tests" / "reassess17_runner.js")], input=json.dumps(data), capture_output=True,
                         text=True, check=True, cwd=ROOT)
    return json.loads(out.stdout)


def py(case):
    p = product_from_text(case["text"], units_per_day=case.get("units_per_day", 1))
    for key in ("units_per_day_min", "dose_unverified", "dose_min_only"):
        if case.get(key) is not None:
            setattr(p, key, case[key])
    r = analyze(p)
    return {"verdict": r.verdict, "codes": sorted(f.code for f in r.findings), "messages": sorted(f.message for f in r.findings),
            "nutrients": [[n.nutrient_id, round(n.daily_amount, 6), None if n.regimen_min is None else round(n.regimen_min, 6), n.unconfirmed]
                          for n in r.nutrients]}


@pytest.mark.parametrize("k", range(len(CASES)))
def test_engines_agree(js, k):
    assert py(CASES[k]) == js["engine"][k]


@pytest.mark.parametrize("k", range(len(SCHEDULE)))
def test_schedule_phrases(js, k):
    d = js["dosing"][k]
    assert d["found"] and not d["unverified"] and d["perDay"] == SCHEDULE[k][1], (SCHEDULE[k][0], d)
    assert js["app"][k]["perDay"] == SCHEDULE[k][1]


def test_frequency_missing_is_min_only(js):
    d = js["dosing"][len(SCHEDULE)]
    assert d["minOnly"] and d["perDay"] == 1
    a = js["app"][len(SCHEDULE) + 4]
    assert a["dose_min_only"] and "dose_frequency" in a["codes"] and not any(c.startswith("within:") for c in a["codes"])


def test_regimen_range(js):
    r = js["engine"][0]
    assert r["nutrients"] == [["vit_d", 20.0, 10.0, False]] and "dose_range" in r["codes"] and "over_upper:vit_d" in r["codes"]
    over = next(m for m in r["messages"] if m.startswith("Витамин D: 20 мкг/сут"))
    assert "При наименьшем приёме (1 в сутки) — 10 мкг/сут: в пределах нормы" in over
    assert "предел превышен и при наименьшем приёме" in next(m for m in js["engine"][1]["messages"] if m.startswith("Витамин D: 100"))
    a = js["app"][len(SCHEDULE) + 3]
    assert a["perDay"] == 2 and a["units_per_day_min"] == 1


def test_extract_is_not_marker(js):
    small, big = js["engine"][2], js["engine"][3]
    assert "extract_marker:flavonoids" in small["codes"] and not any(n[0] == "flavonoids" for n in small["nutrients"])
    assert not any(c.startswith("within:flavonoids") for c in small["codes"])
    assert "extract_marker:flavonoids" in big["codes"]


def test_part_bigger_than_whole(js):
    mass, ok, other_basis = js["engine"][4], js["engine"][5], js["engine"][6]
    assert "evidence_mass" in mass["codes"] and "dose_unconfirmed:omega3" in mass["codes"]
    assert [n for n in mass["nutrients"] if n[0] == "omega3"][0][3] is True       # в таблице доз — «не подтверждено»
    assert "evidence_mass" not in ok["codes"] and "evidence_mass" not in other_basis["codes"]


def test_e_code_function_in_same_parens(js):
    assert "tech_function" not in js["engine"][7]["codes"]
    assert "tech_function" in js["engine"][8]["codes"]       # функция соседнего компонента к Е422 не относится


def test_min_only_flag(js):
    r = js["engine"][9]
    assert "dose_frequency" in r["codes"] and any(c.startswith("dose_unconfirmed:") for c in r["codes"])


def test_metamorphic_spaces_and_sides(js):
    """Двойные пробелы и дословно повторённая сторона не меняют строки состава, дозы и итог."""
    base = js["app"][len(SCHEDULE) + 2]
    for k in (len(SCHEDULE), len(SCHEDULE) + 1):
        a = js["app"][k]
        assert (a["rows"], a["nutrients"], a["verdict"], a["perDay"]) == (base["rows"], base["nutrients"], base["verdict"], base["perDay"])


def test_norm_text_python_like_js():
    t = "Состав: цинк  15\u00a0мг."
    assert norm_text("[Лицевая сторона]\n" + t + "\n[Оборотная сторона]\n" + t) == "[Лицевая сторона]\nСостав: цинк 15 мг.\n[Оборотная сторона]\n"
    assert norm_text("[А]\nцинк 15 мг\n[Б]\nмедь 1 мг") == "[А]\nцинк 15 мг\n[Б]\nмедь 1 мг"


def test_product_from_dict_keeps_fields():
    p = product_from_dict({"ingredients": [{"name": "витамин D3", "amount": 10, "unit": "мкг", "amount_min": 8, "label_pct": 200, "negative": False}],
                           "daily_dose": {"units_per_day": 2, "units_per_day_min": 1, "dose_unverified": "капли без соотношения"},
                           "regimens": [{"kind": "adult", "units_per_day": 2}], "audience": {"kind": "adult"}, "facts": {"eac": "есть"}})
    assert (p.units_per_day_min, p.dose_unverified, p.regimens, p.audience, p.facts) == (1, "капли без соотношения", [{"kind": "adult", "units_per_day": 2}], {"kind": "adult"}, {"eac": "есть"})
    assert (p.ingredients[0].amount_min, p.ingredients[0].label_pct) == (8, 200)
    with pytest.raises(InputError):
        product_from_dict({"ingredients": [], "daily_dose": {"units_per_day": 1, "units_per_day_min": 2}})
    with pytest.raises(InputError):
        product_from_dict({"ingredients": [], "regimens": "взрослым"})
