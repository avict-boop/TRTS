"""Проверка состава и маркировки БАД на соответствие требованиям РФ/ЕАЭС."""
from __future__ import annotations

import dataclasses
import datetime
import json
import logging
import math
import re
from functools import lru_cache
from pathlib import Path

from .models import Finding, Ingredient, Level, NutrientResult, Product, Report, fsum, pct, round_half_up, times
from .parser import AMOUNT_RE, normalize, normalize_amounts, split_top_level, norm_text
from . import sgr
from .labelcheck import LabelChecker, pkg_missing_sides, text_partial

log = logging.getLogger("bad_checker.analyzer")

DATA_DIR = Path(__file__).parent / "data"

MASS_FACTORS = {"г": 1_000_000.0, "мг": 1_000.0, "мкг": 1.0}  # в микрограммах

@lru_cache(maxsize=None)
def load_db(name: str) -> dict:
    return json.loads((DATA_DIR / f"{name}.json").read_text(encoding="utf-8"))


_RULES = load_db("rules")
# Допустимое расхождение распознанного количества с «% от АУП» на этикетке
# (на этикетках встречаются немного другие значения АУП, поэтому допуск широкий)
OCR_CHECK_TOLERANCE = 0.35
# «(агент антислеживающий)», «(носитель)» … — пищевая добавка, а не источник нутриента
_TECH_FUNCTION_RE = re.compile(_RULES["tech_function"]["pattern"], re.I)
# пищевая добавка без количества («красители: оксид железа», «сорбит (Е420, эмульгатор)») — не источник вещества
_ADDITIVE_USE_RE = re.compile(_RULES["additive_use_pattern"], re.I)
# на этикетке у строки «АУП не установлен» — нормы потребления нет по данным самой этикетки
_NORM_NOT_SET_RE = re.compile(r"не\s+установлен")
_COMBO_SPLIT_RE = re.compile(r"\s*\+\s*|\s+и\s+|\s*/\s*")


def _reread_amt(x) -> str:
    a, u = (x.get("amount"), x.get("unit")) if isinstance(x, dict) else (x.amount, x.unit)
    return f"{_fmt(a)} {u}"


_SPECIAL_RE = re.compile(r"(?:беременным|кормящим)[^.;]{0,100}?(?<![а-яёa-z])по\s+(\d+(?:[.,]\d+)?(?:\s*[-–—]\s*\d+(?:[.,]\d+)?)?)\s*[а-яёa-z]*")
_ADULT_COUNT_RE = re.compile(r"взросл[а-яё]*[^.;]{0,120}?(?<![а-яёa-z])по\s+(\d+(?:[.,]\d+)?(?:\s*[-–—]\s*\d+(?:[.,]\d+)?)?)")


def _special_group_regimen(text: str | None) -> str | None:
    """«беременным и кормящим женщинам по 1 капсуле, взрослым по 2» — отдельный приём для групп без норм в программе
    (как specialGroupRegimen). Не отдельный: «взрослым, в т.ч. беременным… по 1» — то же число, что у взрослых."""
    t = re.sub(r"(?<![а-яёa-z])в\s*т\.\s*ч\.", "в том числе", re.sub(r"\s+", " ", text or "").lower())
    adult = {re.sub(r"\s+", "", m.group(1)).replace("–", "-").replace("—", "-").replace(",", ".") for m in _ADULT_COUNT_RE.finditer(t)}
    for m in _SPECIAL_RE.finditer(t):
        if re.search(r"(?:^|\s)не\s", m.group(0)):
            continue
        if not adult or any(n != re.sub(r"\s+", "", m.group(1)).replace("–", "-").replace("—", "-").replace(",", ".") for n in adult):
            return m.group(0)[:120]
    return None


def _reread_where(r: dict) -> str:
    if r.get("full_retry"):     # рамка строки от ИИ мимо строки — перечитано по всему фото
        return "по всему исходному фото"
    return "по фрагменту фото с этой строкой" if r.get("coords") else "по исходному фото"


def _reread_ids(product, status: str) -> set:
    return {(find_nutrient(i.name) or {}).get("id") for i in product.ingredients
            if i.reread and i.reread.get("status") == status and i.amount is not None} - {None}


def _reread_note(ing) -> str:
    """Что дало повторное чтение строки по фрагменту фото (аудит 17.12, D09) — к замечанию amount_check (как rereadNote)."""
    r = ing.reread
    if not r:
        return ""
    if r.get("status") == "confirmed":
        return f". Число подтверждено повторным чтением строки {_reread_where(r)} — вероятно, неверен % на этикетке"
    if r.get("status") == "conflict":
        return f". Повторное чтение строки {_reread_where(r)} дало " + (" / ".join(_reread_amt(x) for x in r.get("second") or []) or "другое число")
    return ""


def _additive_use(ing) -> bool:
    return ing.amount is None and bool(_TECH_FUNCTION_RE.search(ing.name)
                                       or _ADDITIVE_USE_RE.search(normalize(f"{ing.name} {ing.raw or ''}")))


def _is_combo(ing, n: dict) -> bool:
    """«ЭПК + ДГК 300 мг» — сумма нескольких веществ одной строкой: не прибавляется ни к одному из них."""
    parts = [s.strip() for s in _COMBO_SPLIT_RE.split(re.sub(r"\([^()]*\)", " ", normalize(ing.name))) if s.strip()]
    if len(parts) < 2:
        return False
    ids = {(find_nutrient(s) or {}).get("id") for s in parts} - {None}
    return len(ids) >= 2 and n["id"] in ids
# E-код в составе; не «витамин E 150 мг» и не «E 15 мг»
@lru_cache(maxsize=None)
def _group_patterns():
    return [(g, [re.compile(p) for p in g.get("patterns", [])]) for g in load_db("special").get("group_sums", [])]


def _group_member(name: str) -> dict | None:
    """Вещество без собственного норматива, входящее в норматив суммы (метионин, цистин)."""
    t = normalize(name)
    return next((g for g, pats in _group_patterns() if any(p.search(t) for p in pats)), None)


def find_nutrient_by_id(nid: str) -> dict | None:
    return next((n for n in load_db("nutrients")["items"] if n["id"] == nid), None)


_CONC_RE = re.compile(r"(?<!\d)(\d+(?:[.,]\d+)?)\s*(мкг|мг|г)\s*/\s*(кг|л)(?![а-яa-z])")
_DENSITY_RE = re.compile(r"плотност\w*((?:[^0-9]|\d+\s*°\s*[сc]){0,30}?)(\d+(?:[.,]\d+)?)\s*(кг\s*/\s*л|г\s*/\s*мл|г\s*/\s*см3|г\s*/\s*см³|кг\s*/\s*дм3|г\s*/\s*л)")


def _concentration(text: str) -> tuple[float, str] | None:
    """«2000 мг/кг», «0,4 г/кг», «160 мг/л» → (мг, «кг» или «л»)."""
    m = _CONC_RE.search(text)
    if not m:
        return None
    return float(m.group(1).replace(",", ".")) * {"мкг": 0.001, "мг": 1, "г": 1000}[m.group(2)], m.group(3)


_DENSITY_PRODUCT_RE = re.compile(r"продукт|бад|сироп|раствор|эликсир|капел|жидкост|готов|содержим")
_DENSITY_FILLER_RE = re.compile(r"(при|t|°\w*|\d+|составля\w*|равн\w*|около|не|менее|более|примерно|ок|г|кг|мл|л|см3)")


_EACH_RE = re.compile(r"(?<![а-яa-z])(по\s+\d|кажд|each)")


def _share(x: float) -> str:
    """Доля больше 1 — без округления до 1: 401/400 → «1,0025»."""
    d = 2
    while round_half_up(x, d) <= 1 and d < 6:
        d += 1
    return f"{round_half_up(x, d):g}".replace(".", ",")


def density(text: str) -> float | None:
    """Плотность продукта, кг/л: «плотность 1,20 г/мл» → 1.2 (для пересчёта мг/л в мг/кг).

    Плотность другого объекта («глицерин (плотность 1,26 г/мл)», «плотность глицерина 1,26») не берётся:
    сначала — явно названная плотность продукта, затем — плотность без указания объекта."""
    t = normalize(text or "")
    best = None
    for m in _DENSITY_RE.finditer(t):
        gap = m.group(1)
        before = re.split(r"[.;:]", t[max(0, m.start() - 40):m.start()])[-1]
        opened = before.rfind("(") > before.rfind(")")
        named = [w for w in re.findall(r"[а-яa-z°]+\d*", gap) if not _DENSITY_FILLER_RE.fullmatch(w)]
        if named and not _DENSITY_PRODUCT_RE.search(gap) or opened and not _DENSITY_PRODUCT_RE.search(before):
            continue                                   # плотность ингредиента
        score = 2 if _DENSITY_PRODUCT_RE.search(gap + " " + before) else 1
        v = float(m.group(2).replace(",", "."))
        v = v / 1000 if m.group(3).replace(" ", "") == "г/л" else v
        if best is None or score > best[0]:
            best = (score, v)
    return best[1] if best else None


def _level_mg_per_kg(level: str) -> float | None:
    """Предел из приложений ТР ТС 029 («350 мг/кг», «1 г/кг», «2 г/л (кг)») → мг/кг; составные пределы — None."""
    m = re.fullmatch(r"\s*(\d+(?:[.,]\d+)?)\s*(мг|г)\s*/\s*(кг|л)(\s*\(кг\))?(\s*\(?в готовых к употреблению продуктах\)?)?\s*", level, re.I)
    return float(m.group(1).replace(",", ".")) * (1000 if m.group(2).lower() == "г" else 1) if m else None


def _category_forms(category: str) -> set:
    """Формы БАД, к которым относится строка приложения: жидкие / твёрдые / сиропы и жевательные таблетки."""
    c = category.lower()
    out = set()
    if re.search(r"сироп|жевательн\w*\s+таблет", c):     # «жевательная резинка» — другая пищевая продукция
        return {"syrup"}       # «витамины и минеральные вещества в форме сиропов и жевательных таблеток» — отдельная категория
    if re.search(r"жидк", c):
        out.add("liquid")
    if re.search(r"тверд|таблет|капсул|порошк|сух", c):
        out.add("solid")
    return out or {"any"}


_VITMIN_RE = re.compile(r"витамин\w*.{0,40}минерал|минерал\w*.{0,40}витамин")


def product_form(label: str) -> set:
    """Форма продукта по тексту этикетки (для пределов пищевых добавок)."""
    t = normalize(label)
    out = set()
    if re.search(r"сироп|жевательн\w* таблет", t):
        out.add("syrup")
    if re.search(r"жевательн\w* таблет", t):
        out.add("solid")                       # жевательные таблетки — твёрдая форма, не жидкая
    if re.search(r"(?<![а-я])(жидк\w*|раствор\w*|капли|сироп\w*|эликсир\w*|бальзам\w*|напиток)(?![а-я])", t):
        out.add("liquid")
    if not out and re.search(r"(?<![а-я])(таблетк\w*|капсул\w*|порошок|порошк\w*|пастилк\w*|драже|гранул\w*)(?![а-я])", t):
        out.add("solid")
    return out


E_CODE_RE = re.compile(r"(?<!витамин )(?<!vitamin )(?<![a-zа-я0-9])[eе]-?\s?(\d{3,4})([a-z])?(?![0-9])(?!\s*(?:мг|мкг|mg|mcg|ме|iu)\b)")
MIN15_BASIS = "Единые сан.-эпид. требования (Решение Комиссии ТС № 299), гл. II, разд. 1, п. 55 и прил. 5"
MINERALS = set(_RULES["minerals"])
SALT_RE = re.compile(r"(?<![а-я])[а-я]{3,}(ат|ит|ид)(?![а-я])")   # название соли: таурат, пидолат, оротат, селенит, хлорид
MINERALS_ALL = MINERALS | {"potassium", "sodium", "silicon", "cobalt", "fluorine", "vanadium", "boron", "silver"}
COMPOUND_MARKERS = tuple(_RULES["compound_markers"])
ELEMENTAL_MARKERS = tuple(_RULES["elemental_markers"])
# Обязательные элементы маркировки БАД (ТР ТС 022/2011 ст. 4.4, ТР ТС 021/2011 и др.)
# БАД не может позиционироваться как лекарство (ТР ТС 022/2011 ст. 4.4; 38-ФЗ «О рекламе» ст. 25)
MEDICAL_CLAIMS = _RULES["medical_claims"]
SPORT_SKIP = {"label_bad_status", "label_not_drug", "label_scope"}   # для СПП — требования ТР ТС 027/2012


def _stem(word: str) -> str:
    """Отбросить одно окончание (эфедра → эфедр), но не короче 4 букв: «гумай» → «гума», а не «гум»."""
    st = re.sub(r"[аяыиоейьу]$", "", word) if len(word) > 4 else word
    return st if len(st) >= 4 else word


def _ru_pattern(name: str) -> re.Pattern:
    """Шаблон для русского названия с учётом окончаний (эфедра → эфедры)."""
    words = normalize(name).split()
    parts = []
    for w in words:
        st = _stem(w)
        if st == w and len(w) <= 4:
            parts.append(re.escape(w) + r"(?![а-яa-z0-9])")
        else:
            parts.append(re.escape(st) + r"[а-яa-z]*")
    return re.compile(r"(?<![а-яa-z0-9])" + r"[\s-]+".join(parts))


def _plant_word(word: str) -> re.Pattern:
    """Русское название растения в любом падеже: короткое слово тоже («анис» → «аниса», «аниса обыкновенного»)."""
    w = normalize(word)
    st = _stem(w)
    if st != w or len(w) > 4:
        return re.compile(r"(?<![а-яa-z0-9])" + re.escape(st) + r"[а-яa-z]*")
    return re.compile(r"(?<![а-яa-z0-9])" + re.escape(w) + r"(?:а|у|ом|е|ы|и|ов|ей)?(?![а-яa-z0-9])")


def _latin_pattern(name: str) -> re.Pattern:
    return re.compile(r"(?<![a-z0-9])" + re.escape(normalize(name)) + r"(?![a-z0-9])")


@lru_cache(maxsize=None)
def _prohibited_patterns():
    """(запись, все шаблоны, «сильные» шаблоны для поиска по всему тексту этикетки).

    Сильные — длинные однозначные названия (от 6 символов): короткие («борец», «мак», «рута») совпадают с обычными
    словами и ищутся только в строках состава.
    """
    out = []
    for item in load_db("prohibited")["items"]:
        ru = [(n, _ru_pattern(n)) for n in item["names"]]
        lat = [(n, _latin_pattern(n)) for n in item["latin"]]
        pats = [p for _, p in ru + lat]
        strong = [p for n, p in ru + lat if len(normalize(n)) >= 6]
        out.append((item, pats, strong))
    return out


_PARTS = {k: re.compile(r"(?<![а-яa-z])(?:" + "|".join(re.escape(x) for x in v["patterns"]) + ")")
          for k, v in load_db("rules")["plant_parts"].items()}
_PART_LABELS = {k: v["label"] for k, v in load_db("rules")["plant_parts"].items()}
_WHOLE = tuple(load_db("rules")["plant_parts_whole"])
_AERIAL = set(load_db("rules")["plant_parts_aerial"])


def parts_in(text: str) -> set[str]:
    """Какие части растения упомянуты в тексте: {'root', 'leaf', …}."""
    text = normalize(text) + " "
    return {k for k, rx in _PARTS.items() if rx.search(text)}


@lru_cache(maxsize=None)
def _item_parts(item_id: str) -> tuple[bool, frozenset, frozenset]:
    """Графа «Части растений» → (запрещено всё, запрещённые части, разрешённые исключения «кроме …»)."""
    item = next(i for i in load_db("prohibited")["items"] if i["id"] == item_id)
    parts = normalize(item.get("parts") or "")
    before, _, after = parts.partition("кроме")
    banned = parts_in(before)
    if "herb" in banned:
        banned |= _AERIAL
    whole = any(w in before for w in _WHOLE) or not banned
    return whole, frozenset(banned), frozenset(parts_in(after))


@lru_cache(maxsize=None)
def _nutrient_aliases():
    """(alias, nutrient) от длинных к коротким — чтобы «пантотенат кальция» не стал кальцием."""
    pairs, seen = [], set()
    for n in load_db("nutrients")["items"]:
        for a in n["aliases"]:
            a = normalize(a)
            # дефис и слитное (или раздельное) написание — одно и то же: «мио-инозит» = «миоинозит», «омега-3» = «омега3»
            for v in alias_variants(a):
                if (v, n["id"]) not in seen:
                    seen.add((v, n["id"]))
                    pairs.append((v, n))
    return sorted(pairs, key=lambda p: len(p[0]), reverse=True)


def alias_variants(a: str) -> list[str]:
    """Синоним как есть, без дефисов и с пробелом вместо дефиса (только дефис между буквами или буквой и цифрой)."""
    out = [a]
    if re.search(r"[a-zа-я0-9]-[a-zа-я0-9]", a):
        out += [re.sub(r"(?<=[a-zа-я0-9])-(?=[a-zа-я0-9])", "", a), re.sub(r"(?<=[a-zа-я0-9])-(?=[a-zа-я0-9])", " ", a)]
    return list(dict.fromkeys(out))


def partial_row_hint(name: str) -> tuple[str, str | None] | None:
    """Строка с количеством, но название распознано не полностью: «и» (обрывок) или «агний» (≈ «магний»)."""
    t = normalize(name)
    words = re.findall(r"[a-zа-я]+", t)
    if not any(len(w) >= 3 for w in words):
        return "garbage", None
    if len(words) == 1 and len(words[0]) >= 4:
        w = words[0]
        for alias, n in _nutrient_aliases():
            if alias.endswith(w) and 1 <= len(alias) - len(w) <= 2 and re.fullmatch(r"[a-zа-я]+", alias):
                return "cut", n["name"]
    return None


@lru_cache(maxsize=4096)
def match_nutrient(name: str) -> tuple[dict, str] | tuple[None, None]:
    """Найти нормируемое вещество по названию; вернуть (вещество, сработавший синоним)."""
    text = normalize(name)
    if _NOT_SOURCE.search(text):   # «магния стеарат» — агент антислёживающий, а не источник магния
        return None, None
    # краткая запись в таблице: «B6», «D3», «Q10» — без слова «витамин» / «коэнзим»
    short = re.fullmatch(r"([abcdekавсдек])\s?(\d{0,2})", text)
    if short:   # русские «В6», «Д3», «Е», «С», «К2» — как латинские
        text = "витамин " + short.group(1).translate(str.maketrans("авсдек", "abcdek")) + short.group(2)
    elif re.fullmatch(r"q\s?10", text):
        text = "коэнзим q10"
    for alias, rx, nutrient in _nutrient_patterns():
        # сначала быстрая проверка подстроки, затем границы слова по шаблону
        if alias in text and rx.search(text):
            return nutrient, alias
    return None, None


@lru_cache(maxsize=None)
def _nutrient_patterns():
    """Синонимы с заранее скомпилированными шаблонами (≈ 2 000 штук: кэш модуля re их не вмещает)."""
    # после синонима — не больше двух русских букв окончания («лютеина»), но не другое слово («меди» ≠ «медицинский»)
    return [(a, re.compile(r"(?<![а-яa-z])" + re.escape(a) + r"(?![a-z0-9])(?![а-я]{3})"), n) for a, n in _nutrient_aliases()]


def find_nutrient(name: str) -> dict | None:
    return match_nutrient(name)[0]


_EXTRACT_RE = re.compile(r"^([^()]*(?:экстракт|extract)[^()]*)\(([^()]*)\)\s*$", re.I)


def extract_marker(ing: Ingredient) -> dict | None:
    """«Экстракт … (биофлавоноиды цитрусовых) 50 мг» — масса экстракта, а не маркера (как extractMarker в engine.js)."""
    m = _EXTRACT_RE.match(normalize(ing.name)) if ing.amount is not None else None
    if not m or re.search(r"\d|%", m.group(2)) or find_nutrient(m.group(1)):
        return None
    return find_nutrient(m.group(2))


def convert(amount: float, unit: str, nutrient: dict) -> float | None:
    """Перевести количество в единицы, в которых заданы нормы нутриента."""
    target = nutrient["unit"]
    if unit == "КОЕ" or target == "КОЕ":
        return amount if unit == target else None
    if unit == "МЕ":
        k = nutrient.get("iu_to_unit")
        return amount * k if k else None
    if unit in MASS_FACTORS and target in MASS_FACTORS:
        return amount * MASS_FACTORS[unit] / MASS_FACTORS[target]
    return None


def _fmt(x: float) -> str:
    if x >= 1e6:   # КОЕ пробиотиков: 5000000000 → 5×10^9
        e = len(str(int(x))) - 1
        return f"{round_half_up(x / 10 ** e, 1):g}".replace(".", ",") + f"×10^{e}"
    d = 3
    while 0 < x and x * 10 ** (d - 1) < 1 and d < 9:     # 0,0004 мг — не «0»: две значащие цифры
        d += 1
    s = f"{round_half_up(x, d):.{d}f}" if x < 10 else f"{round_half_up(x, 1):.1f}"
    return s.rstrip("0").rstrip(".").replace(".", ",")


_SPECIAL = load_db("special")
_NOT_SOURCE = re.compile(_SPECIAL["salt_not_source"])
_SALTS = [(s, re.compile(s["pattern"])) for s in _SPECIAL["salts"]]
SALT_BASIS = ("Единые сан.-эпид. требования (Решение Комиссии ТС № 299), гл. II, разд. 1, п. 55 и прил. 5 — нормы для самого "
              "вещества; прил. 7 — формы; доля вещества в соли — расчёт по химической формуле")
AMOUNT_TOLERANCE = 0.02   # расхождение разделов этикетки без солей (округление)
AMOUNT_BASIS = ("ТР ТС 022/2011, ст. 4.9 — количество биологически активных веществ в маркировке БАД; "
                "нормы — Единые сан.-эпид. требования (Решение № 299), прил. 5")
SALT_TOLERANCE = 0.15     # расхождение «соль ↔ пересчёт на этикетке» сверх диапазона доли (округление на этикетке)
_FORM_SYN = _SPECIAL["form_synonyms"]
_FORM_STOP = set(_SPECIAL["form_stopwords"])
_PLANT_WORDS = re.compile(r"(?<![а-яa-z])(экстракт|трав|корн|корен|лист|плод|цвет|семен|кора|коры|ягод|extract|herb|root|leaf|fruit|seed|flower|bark)")
_CHILD_WORD = re.compile(r"(?<![а-яa-z])(дет(ям|ей|ский|ская|ское|ских)|ребен|подрост|девоч|мальчик)")
_SEX_M = re.compile(r"(?<![а-яa-z])(мужчин|мальчик|юнош)")
_SEX_F = re.compile(r"(?<![а-яa-z])(женщин|девоч|девуш)")
_CHILD_NEG = re.compile(r"противопоказ|не рекоменд|не предназначен|не применять|не давать|кроме|хран|недоступн|берег|от детей")
_AGE_FROM = re.compile(r"(?<![а-я])(?:с|от|старше)\s*(\d+(?:[.,]\d+)?)\s*(?:до\s*\d+\s*)?(лет|года|год|мес)")
_AGE_TO = re.compile(r"до\s*(\d+)\s*(лет|года|год)")
CHILD_GROUPS = {"1-2": (1, 3), "3-6": (3, 7), "7-10": (7, 11), "11-14m": (11, 15), "11-14f": (11, 15),
                "15-17m": (15, 18), "15-17f": (15, 18)}
SEX_KEY = {"m": "мужчин", "f": "женщин"}


def child_groups(aud: dict) -> list:
    """Возрастные группы МР 2.3.1.0253-21 для продукта (с учётом пола, если он указан на этикетке)."""
    a, b = aud["min_age"], aud["max_age"]
    groups = ["1-2"] if a < 3 else [g for g, (lo, hi) in CHILD_GROUPS.items() if lo < b and hi > a]
    other = {"m": "f", "f": "m"}.get(aud.get("sex"))
    return [g for g in groups if not (other and g.endswith(other))]


def child_norm_range(v, sex=None) -> tuple:
    """Потребность группы: число, диапазон [от, до] или {m, f} → (наименьшая, наибольшая) для этого пола."""
    if isinstance(v, dict):
        vals = [v[sex]] if sex in v else list(v.values())
    elif isinstance(v, list):
        vals = v
    else:
        vals = [v]
    return min(vals), max(vals)
CHILD_BASIS = "Единые сан.-эпид. требования, гл. II, разд. 1, п. 55; МР 2.3.1.0253-21, табл. 21"
# превышение — свойство продукта, а не текста: правка числа на этикетке ничего не исправляет
OVER_FIX = "Исправляется рецептурой: дозу или форму меняет технолог, новое содержание подтверждают испытания; заменить число на этикетке без изменения продукта нельзя"


def _form_tokens(text: str) -> frozenset:
    """«Магний лимоннокислый (магния цитраты)» → {'магни', 'цитрат'} — для сравнения форм веществ."""
    out = set()
    for w in re.findall(r"[а-яa-z0-9]+", normalize(text)):
        if w in _FORM_STOP or len(w) < 3:
            continue
        w = re.sub(r"^(три|ди|моно|тетра)(?=(магни|кальци|кали|натри|желез|цинк))", "", w)   # тримагния → магния
        w = next((v for k, v in _FORM_SYN.items() if w.startswith(k)), w)
        out.add(w[:4])          # «таурат» ~ «тауриновой», «сукцинат» ~ «сукцинат»
    return frozenset(out)


def form_allowed(name: str, forms: list[str]) -> bool | None:
    """Входит ли форма вещества из названия в перечень. None — в названии нет формы (просто «магний»)."""
    tokens = _form_tokens(name)
    for f in forms:
        ft = _form_tokens(re.sub(r"\(.*?\)", "", f))
        # название в скобках — синоним формы: «магния L-пироглутамат (пидолат)» → {магния, пидолат}
        alt = _form_tokens(" ".join(re.findall(r"\((.*?)\)", f)))
        alt = alt | _form_tokens(f.split()[0]) if alt else alt
        if (ft and ft <= tokens) or (len(alt) > 1 and alt <= tokens):
            return True
    return False


def outer_name(name: str) -> str:
    """Название без текста в скобках: «Цинк (оксид цинка)» → «цинк», «(в пересчете на магний» → «в пересчете на магний»."""
    t = re.sub(r"\([^()]*\)", " ", normalize(name))
    return re.sub(r"\s+", " ", re.sub(r"[()]", " ", t)).strip()


def _name_text(ing: Ingredient) -> str:
    """Название строки; исходный текст строки — только если в нём одно количество (иначе в нём и соседние строки:
    «Магния цитрат 500 мг, в пересчете на магний 80 мг» — пометка «в пересчете» не о цитрате)."""
    t = normalize(ing.name)
    raw = normalize(ing.raw or "")
    if raw and raw != t and len(list(AMOUNT_RE.finditer(normalize_amounts(raw)))) <= 1:
        t += " " + raw
    return t


def is_elemental(ing: Ingredient) -> bool:
    """Количество указано для самого вещества: «в пересчете на магний», «элементарный», «as», «в т.ч.»."""
    t = _name_text(ing)
    return any(m in t for m in ELEMENTAL_MARKERS)


# строка — уточнение предыдущей: «(в пересчете на магний 80 мг)», «в т.ч. магний 80 мг», «из них …»
_CHILD_LEAD = re.compile(r"^(?:\(|(?:в т\.?\s?ч\.?|в том числе|в пересчете на|из них|из которых|including|of which|incl\.)(?![а-яa-z]))")
# итоговая строка: сверяется с суммой, а не прибавляется к ней
_TOTAL_RE = re.compile(r"(?<![а-яa-z])(всего|итого|общ(?:ее|ая|ий|ие|их)|суммарно|в сумме|total)(?![а-яa-z])"
                       r"|(?:,|\s)\s*в\s+(?:том\s+числе|т\.\s?ч\.?)\s*:?\s*$")
# «Другие омега-3 жирные кислоты 121 мг» — часть итога группы (ЭПК + ДГК + другие), а не ещё одна омега-3 (аудит 17.12, D08)
_OTHER_RE = re.compile(r"^[\s–—-]*(?:другие|прочие|остальные|иные|other|remaining)(?![а-яa-z])")


def _is_other(ing: Ingredient, n: dict) -> bool:
    return bool(_OTHER_RE.search(normalize(ing.name))) and any(
        g["id"] == n["id"] and g.get("members") for g in load_db("special").get("group_sums", []))
M_H2O = 18.015
_HYDRATE_RE = re.compile(
    r"(?<![а-яa-z])(моно|ди|три|тетра|пента|гекса|гепта|окта|нона|дека|mono|di|tri|tetra|penta|hexa|hepta|octa|nona|deca)-?(?:гидрат|hydrat)"
    r"|(?<![а-яa-z])(одно|двух|дву|трех|четырех|пяти|шести|семи|восьми|девяти|десяти)водн"
    r"|(?<![\d.,])(\d{1,2})\s*-?\s*(?:водн|h2o)"
    r"|[·*×]\s*(h2o)"
    r"|(безводн|anhydr)")
_HYDRATE_N = {"моно": 1, "ди": 2, "три": 3, "тетра": 4, "пента": 5, "гекса": 6, "гепта": 7, "окта": 8, "нона": 9, "дека": 10,
              "mono": 1, "di": 2, "tri": 3, "tetra": 4, "penta": 5, "hexa": 6, "hepta": 7, "octa": 8, "nona": 9, "deca": 10,
              "одно": 1, "двух": 2, "дву": 2, "трех": 3, "четырех": 4, "пяти": 5, "шести": 6, "семи": 7, "восьми": 8,
              "девяти": 9, "десяти": 10}
# витамин E в МЕ: 1 МЕ = 0,67 мг α-токоферола (природный d-) или 0,45 мг (синтетический dl-); форма не названа — диапазон
VIT_E_IU = (0.45, 0.67)
_VIT_E_NATURAL = re.compile(r"(?<![a-zа-я])d-?(?:альфа|alpha|α)|(?<![a-zа-я])rrr|природн|натуральн|natural")
_VIT_E_SYNTH = re.compile(r"(?<![a-zа-я])dl-?(?:альфа|alpha|α)?|all-rac|синтетич|synthetic")


def vit_e_form(ing: Ingredient) -> str | None:
    """Форма витамина E, названная в строке: «dl» — синтетическая (all-rac), «d» — природная (RRR); не названа — None."""
    t = _name_text(ing)
    return "dl" if _VIT_E_SYNTH.search(t) else "d" if _VIT_E_NATURAL.search(t) else None


def hydrate(name: str) -> int | None:
    """Вода, названная в названии соли: «гексагидрат», «6-водный», «·6H2O» → 6; «безводный» → 0; не названа — None."""
    m = _HYDRATE_RE.search(normalize(name))
    if not m:
        return None
    if m.group(1) or m.group(2):
        return _HYDRATE_N[m.group(1) or m.group(2)]
    if m.group(3):
        return int(m.group(3))
    return 1 if m.group(4) else 0


def salt_fraction(s: dict, ing: Ingredient) -> list | None:
    """Доля вещества в соли [от, до]; если на этикетке назван гидрат — доля для него."""
    f = s.get("fraction")
    if f and s.get("stereo"):
        # эфир витамина E: названа форма — её доля (dl- — половина активности), иначе диапазон
        form = vit_e_form(ing)
        return [s["stereo"][0]] * 2 if form == "dl" else [s["stereo"][1]] * 2 if form == "d" else f
    w = hydrate(ing.name) if f else None
    if w is None:
        return f
    forms = [x for wt, x in s.get("forms", []) if wt == w]
    if forms:
        return [min(forms), max(forms)]
    if s.get("base"):
        x = round(s["base"][0] / (s["base"][1] + w * M_H2O), 4)
        return [x, x]
    return f


def _also_fraction(s: dict, a: dict, ing: Ingredient) -> list:
    """Доля второго вещества соли — для той же формы (гидрата), что и первого: «калия оротат моногидрат» —
    вода учитывается и для оротовой кислоты, и для калия. Соль одной формулы (base): отношение долей постоянно."""
    f = salt_fraction(s, ing) if s.get("base") and s.get("fraction") else None
    if not f:
        return a["fraction"]
    r = a["fraction"][1] / s["fraction"][1]
    return [round(f[0] * r, 4), round(f[1] * r, 4)]


_SCOPE_RE = re.compile(r"(?:област\S*\s+применения|в\s+качестве)[^.;]{0,120}?(?<![а-я])источник\S*\s+([^.;:]{3,200})")


def _scope_nutrients(label: str) -> list[tuple[dict, str]]:
    """Нормируемые вещества, названные в области применения: «…источника ментола и лимонена» → ментол, лимонен."""
    m = _SCOPE_RE.search(re.sub(r"\s+", " ", normalize(label)))
    if not m:
        return []
    lst = re.split(r"\s+(?:содержащ|в\s+виде|для\s|при\s|с\s+целью|в\s+составе)", m.group(1))[0]
    out: dict[str, tuple[dict, str]] = {}
    for piece in re.split(r",|\s+и\s+|\s+а\s+также\s+", lst):
        piece = re.sub(r"^\s*(?:дополнительн\S*|натуральн\S*|растительн\S*)\s+", "", piece).strip()
        if not 3 <= len(piece) <= 40:
            continue
        n = find_nutrient(piece)
        if n and n["id"] not in out:
            out[n["id"]] = (n, piece)
    return list(out.values())


# Доля вещества, указанная у носителя (аудит 17.12, D03): «Эвкалиптовое масло (лимонен 12,15%) 269 мг» — 32,68 мг лимонена
_DECLARED_SHARE_RE = re.compile(r"\(\s*([^()%\d][^()%]*?)\s*[-–—:]?\s*(\d{1,2}(?:[.,]\d+)?)\s*%\s*\)")


def _declared_share(n: dict, ing: Ingredient) -> float | None:
    """Доля вещества n в строке-носителе; сама строка — не это вещество (как declaredShare в engine.js)."""
    if ing.unit not in MASS_FACTORS:
        return None
    outer = outer_name(ing.name)
    if not outer or (find_nutrient(outer) or {}).get("id") == n["id"]:
        return None
    for m in _DECLARED_SHARE_RE.finditer(normalize(ing.name)):
        p = float(m.group(2).replace(",", "."))
        if 0 < p < 100 and (find_nutrient(m.group(1)) or {}).get("id") == n["id"]:
            return p / 100
    return None


def salt_info(nutrient: dict, ing: Ingredient) -> dict | None:
    """Указана масса соли, а не вещества? → запись из special.json["salts"] (fraction: [от, до] или None — неизвестна).

    Соль — если её название стоит в самом названии компонента («Магния цитрат», «Magnesium citrate»,
    «Пиридоксина гидрохлорид»). Если название начинается с вещества, а соль в скобках («Цинк (оксид цинка)»,
    «Витамин B6 (пиридоксина гидрохлорид)»), или есть «в пересчете на…», количество — для самого вещества."""
    if is_elemental(ing):
        return None
    # валентность в скобках — часть названия соли: «железа (II) фосфат» ≠ «железа фосфат» (FePO4, железо III)
    outer = outer_name(re.sub(r"\(\s*(i{1,3}|iv)\s*\)", r" \1 ", normalize(ing.name)))
    # «Магний из цитрата 100 мг», «Zinc from zinc oxide» — то же, что «Магний (из цитрата)»: количество — для вещества,
    # если до «из» названо само вещество без соли («Магния цитрат из …», «Порошок из оксида магния» — масса соли)
    head = _FROM_RE.split(outer, 1)[0]
    if head != outer and not _salt_in(nutrient, head) and (find_nutrient(head) or {}).get("id") == nutrient["id"]:
        return None
    return _salt_in(nutrient, outer)


_FROM_RE = re.compile(r"\s+(?:из|from|derived from)\s+")


def _source_hit(src: dict, t: str) -> str:
    """Строка состава — из источника с особым ВДУ? yes / maybe (не установлено) / no."""
    if src.get("pattern_not") and re.search(src["pattern_not"], t):
        return "no"
    if re.search(src["pattern"], t):
        return "yes"
    return "maybe" if src.get("pattern_maybe") and re.search(src["pattern_maybe"], t) else "no"


def _salt_in(nutrient: dict, outer: str) -> dict | None:
    for s, rx in _SALTS:
        if s["nutrient"] == nutrient["id"] and rx.search(outer):
            return s
    if nutrient["id"] in MINERALS_ALL and (any(m in outer for m in COMPOUND_MARKERS) or SALT_RE.search(outer)):
        return {"name": None, "fraction": None}
    return None


def _named_salt(nutrient: dict, ing: Ingredient) -> dict | None:
    """Соль, названная где угодно в строке (и в скобках): «Магний (бисглицинат)» → бисглицинат магния."""
    t = normalize(ing.name)
    return next((s for s, rx in _SALTS if s["nutrient"] == nutrient["id"] and rx.search(t)), None)


def _pct_str(f: float) -> str:
    return f"{round_half_up(f * 100, 1):g}".replace(".", ",") + "%"


def salt_share(s: dict) -> str:
    """«16,2%» или «10,4–16,2%» — доля вещества в соли."""
    lo, hi = s["fraction"]
    return _pct_str(lo) if lo == hi else f"{_pct_str(lo)[:-1]}–{_pct_str(hi)}"


def amount_range(lo: float, hi: float, unit: str, approx: bool = False) -> str:
    """«80 мг», «≈81 мг», «≈57–81 мг», «до 500 мг»."""
    if hi - lo <= 1e-9 * max(hi, 1):
        return f"{'≈' if approx else ''}{_fmt(hi)} {unit}"
    if lo <= 0:
        return f"до {_fmt(hi)} {unit}"
    return f"≈{_fmt(lo)}–{_fmt(hi)} {unit}"


def pct_range(res: NutrientResult, of: str = "adequate") -> str:
    """«25» или «12–25» — % от АУП/ВДУ для количества [от, до]."""
    ref = res.adequate if of == "adequate" else res.upper
    if not ref:
        return "0"
    # потребность диапазоном: наименьший % — от верхней границы потребности, наибольший — от нижней
    a, b = pct(100 * res.low / ((res.adequate_max or ref) if of == "adequate" else ref)), pct(100 * res.daily_amount / ref)
    return str(b) if a == b else f"{a}–{b}"


def detect_audience(label: str) -> dict:
    """Для кого продукт: взрослые, дети (возраст из рекомендаций) или СПП для спортсменов (ТР ТС 027/2012)."""
    text = normalize(label or "")
    sport = re.search(_SPECIAL["sport_phrase"], text)
    bad = re.search(r"биологически активн\w* добавк|(?<![а-яa-z])бад(?![а-яa-z])", text)
    if sport and not bad:
        return {"kind": "sport", "evidence": sport.group(0)}
    conflict = {"category_conflict": f"{bad.group(0)} + {sport.group(0)}"} if sport else {}
    m, f = _SEX_M.search(text), _SEX_F.search(text)
    sex = {"sex": "m" if m else "f"} if bool(m) != bool(f) else {}     # для мужчин / для женщин (оба — не уточнено)
    # делим до нормализации: она убирает переносы; точка между цифрами («1.5 года») — не конец предложения
    for sent in (normalize(x) for x in re.split(r"[;\n]|\.(?!\d)", label or "")):
        if _CHILD_WORD.search(sent) and not _CHILD_NEG.search(sent):
            a, b = _AGE_FROM.search(sent), _AGE_TO.search(sent)
            age = float(a.group(1).replace(",", ".")) / (12 if a and a.group(2).startswith("мес") else 1) if a else None
            if (age is not None and age >= 18) or (age is not None and age >= 14 and "взросл" in sent):
                break       # «взрослым и детям старше 14 лет» — нормы для взрослых
            return {"kind": "child", "min_age": age if age is not None else 3.0, "age_assumed": age is None,
                    "max_age": float(b.group(1)) if b else (18.0 if age is not None and age >= 14 else 14.0),
                    "evidence": sent.strip()[:120], **sex, **conflict}
    return {"kind": "adult", **sex, **conflict}



def _table_pct(text: str, name: str):
    """Таблица «Вещество | Содержание | % от …»: есть ли у вещества число в колонке процентов
    (True — есть, False — строка есть, колонка пустая, None — нет таблицы с процентами или строки), как tablePct в engine.js."""
    lines = [l for l in text.split("\n") if "|" in l]
    head = next((l for l in lines if "%" in l), None)
    if head is None:
        return None
    cols = [k for k, c in enumerate(head.split("|")) if "%" in c]
    nm = normalize(name).strip()
    row = next((l for l in lines if l != head and normalize(l.split("|")[0]).strip() == nm), None) if nm else None
    if not cols or row is None:
        return None
    cells = row.split("|")
    return any(k < len(cells) and re.search(r"\d", cells[k]) for k in cols)

_GROUP_DOSE = re.compile(r"^(?:over_upper|over_upper_possible|over_upper_sex|child_over|child_over_possible|child_dose_unchecked"
                         r"|low_content|low_possible|within|no_upper|amount_conflict|group_conflict|child_under3_excluded):")


def _regimens(product: Product) -> list[dict]:
    """Группы приёма для раздельного расчёта: две и больше, среди них дети, у каждой — приёмов в сутки > 0."""
    out = []
    for r in product.regimens or []:
        try:
            n = float(r.get("units_per_day"))
        except (TypeError, ValueError, AttributeError):
            continue
        if math.isfinite(n) and n > 0 and r.get("kind") in ("adult", "child"):
            out.append({**r, "units_per_day": n})
    return out if len(out) > 1 and any(r["kind"] == "child" for r in out) else []


_PCT_ROW_RE = re.compile(r"(?<![\d.,])\d+(?:[.,]\d+)?\s*(?:мкг|мг|г|МЕ)(?![а-яёa-z])(?:\s*\([^)|]{0,25}\))?\s*(?:\|\s*\d{1,4}(?:[.,]\d+)?\s*[¹²³⁴⁵⁶⁷⁸⁹*%]*\s*){2,}", re.I)
_PCT_SPLIT_RE = re.compile(r"для\s+взросл[а-яё]*[^|\n]{0,40}\|[^|\n]{0,65}для\s+дет|для\s+дет[а-яё]*[^|\n]{0,40}\|[^|\n]{0,65}для\s+взросл", re.I)
_PCT_GROUPS = [re.compile(r"взросл", re.I), re.compile(r"(?<![а-яё])дет(?:ей|ям|и|ск)", re.I), re.compile(r"беремен|кормящ", re.I)]
_ENZYME_ACTIVITY_RE = re.compile(r"(?<![\d.,])(?<!\d\s)\d+(?:[.,\s]\d+)*\s*(?:(?:FCC|LacU|HUT|SKB|FIP)(?![A-Za-z])|(?:ед\.?|единиц[а-яё]*)\s*(?:активност[а-яё]*|акт\.))")
_ENZYME_MESSAGE = ("Активность фермента указана в единицах активности («{match}»): нормы массы к ней не применяются. "
                   "Сверьте массу и активность фермента в суточной дозе отдельно (с рецептурой и СГР), а также возрастные группы и диапазон приёма")


class Analyzer:
    def analyze(self, product: Product) -> Report:
        """Анализ. Разный приём для взрослых и детей — дозы по каждой группе с её нормами (аудит 17.12, D05/D06):
        взрослую дозу не сравнивать с детской нормой и наоборот."""
        regs = _regimens(product) if product.ingredients else []
        base = (product.audience or detect_audience(product.label_text)) if regs else None
        if not regs or base["kind"] == "sport":
            return self._analyze_one(product)
        keep = {k: base[k] for k in ("sex", "category_conflict") if k in base}
        runs = []
        for r in sorted(regs, key=lambda r: (r["kind"] != "adult", -r["units_per_day"])):
            if r["kind"] == "child":
                age = float(r.get("min_age") or 3)
                aud = {"kind": "child", "min_age": age, "age_assumed": bool(r.get("age_assumed")),
                       "max_age": 18.0 if age >= 14 else 14.0, "evidence": str(r.get("from") or "")[:120], **keep}
                label = f"Дети с {_fmt(age)} лет"
            else:
                aud, label = {"kind": "adult", **keep}, "Взрослые"
            # units — сколько единиц (капсул) принимает группа, если основа таблицы — порция из нескольких единиц
            shown = r.get("units") if isinstance(r.get("units"), (int, float)) and r.get("units") > 0 else r["units_per_day"]
            label += f" ({_fmt(shown)} в сутки)"
            log.debug("Группа приёма «%s»", label)
            rep = self._analyze_one(dataclasses.replace(product, regimens=None, audience=aud, units_per_day=r["units_per_day"],
                                                         units_per_day_min=None))
            runs.append((label, r, rep))
        findings, nutrients, seen = [], [], set()
        for label, _, rep in runs:
            for f in rep.findings:
                dose = bool(_GROUP_DOSE.match(f.code))
                key = (f.code, label) if dose else (f.code, f.ingredient or "", f.message)   # разные строки с одним кодом — отдельно (D19)
                if key in seen:
                    continue
                seen.add(key)
                findings.append(dataclasses.replace(f, message=f"{label}: {f.message}", group=label) if dose else f)
            nutrients += [dataclasses.replace(n, group=label) for n in rep.nutrients]
        main = runs[0][2]
        return Report(product=main.product, findings=findings, nutrients=nutrients, label_checks=main.label_checks,
                      regimens=[{"label": label, "kind": r["kind"], "min_age": r.get("min_age"), "units_per_day": r["units_per_day"],
                                 "units": r.get("units"), "from": r.get("from")} for label, r, _ in runs])

    def _analyze_one(self, product: Product) -> Report:
        if product.label_text and norm_text(product.label_text) != product.label_text:
            product = dataclasses.replace(product, label_text=norm_text(product.label_text))
        report = Report(product=product)
        log.debug("Анализ «%s»: %d компонентов, %g приёмов/сут, количества %s; текст этикетки %d символов",
                  product.name, len(product.ingredients), product.units_per_day,
                  "на 1 приём" if product.amounts_per_unit else "на сутки", len(product.label_text or ""))
        act = _ENZYME_ACTIVITY_RE.search(product.label_text or "")
        if act:   # активность фермента — не масса: нормы к ней не применяются
            report.findings.append(Finding(Level.WARNING, "enzyme_activity", _ENZYME_MESSAGE.replace("{match}", act.group(0).strip())))
        if not product.ingredients:
            report.findings.append(Finding(Level.CRITICAL, "no_ingredients",
                                           "Состав не распознан или пуст"))
            return report
        if product.units_per_day <= 0:
            report.findings.append(Finding(Level.CRITICAL, "bad_dose",
                                           "Суточная доза должна быть больше нуля"))
            return report

        # премикс без количеств: «витаминный премикс (витамин C, витамин D3, витамин B6)» → каждое вещество отдельно
        ings = self._expand(product.ingredients)
        if len(ings) != len(product.ingredients):
            product = dataclasses.replace(product, ingredients=ings)
            report.product = product
        # Вещества, для которых где-то в составе есть количество (например, в таблице):
        # их упоминание в списке без количества — не повод для замечания.
        self._with_amount = {n["id"] for i in product.ingredients if i.amount is not None
                             for n in [find_nutrient(i.name)] if n}
        # активные компоненты (для правила «не в однокомпонентных БАД»): с количеством, нормируемые БАВ, растения из перечня
        # носители и наполнители (вода, мальтодекстрин, оболочка капсулы…) — не активные компоненты, даже с количеством
        carrier = re.compile(_RULES["carrier_pattern"])
        self._actives = sum(1 for i in product.ingredients
                            if not (carrier.search(normalize(i.name)) and not find_nutrient(i.name)) and (i.amount is not None
                            or (find_nutrient(i.name) or {}).get("min_15")
                            or any(p.search(t) for t in [normalize(i.raw or i.name)] for _, pats, _ in _prohibited_patterns() for p in pats)))
        log.debug("Активных компонентов: %d", self._actives)
        self._aud = product.audience or detect_audience(product.label_text)
        log.debug("Аудитория: %s", self._aud)
        if self._aud["kind"] == "child":
            a = self._aud
            report.findings.append(Finding(
                Level.INFO, "audience_child",
                f"Продукт для детей ({'с ' + _fmt(a['min_age']) + ' лет' if not a.get('age_assumed') else 'возраст не указан — проверка как для детей с 3 лет'}"
                f"): применены требования к БАД для детей («{a['evidence'][:60]}»)", basis=CHILD_BASIS))
            if a["min_age"] < _SPECIAL["child_limits"]["min_age"]:
                report.findings.append(Finding(
                    Level.WARNING, "child_age_unsupported",
                    f"Продукт для детей с {_fmt(round(a['min_age'] * 12))} мес.: нормативы п. 55 для БАД установлены для детей "
                    f"с 1,5 лет (до 3 лет — не более 50% потребности); на более ранний возраст они не распространяются. "
                    f"Дозы с ВДУ взрослых не сравниваются; запреты для детей до 3 лет (прил. 9) действуют и для этого возраста. "
                    f"Допустимость и дозы — только по документам изготовителя и экспертизе", basis=CHILD_BASIS))
        if self._aud.get("category_conflict"):
            report.findings.append(Finding(
                Level.WARNING, "audience_conflict",
                f"На этикетке заявлены две категории — БАД и специализированная пищевая продукция для питания спортсменов "
                f"(«{self._aud['category_conflict']}»). Применены нормы для БАД (ВДУ для СПП не используются). "
                f"Категорию уточните по СГР", basis="ТР ТС 021/2011, ст. 4; ТР ТС 027/2012, ст. 7"))
        if self._aud["kind"] == "sport":
            report.findings.append(Finding(
                Level.INFO, "audience_sport",
                "Специализированная пищевая продукция для питания спортсменов: применены нормы Прил. 5 для СПП "
                "и требования ТР ТС 027/2012", basis="ТР ТС 027/2012, ст. 7"))
        special = _special_group_regimen(product.label_text)
        if special:
            report.findings.append(Finding(
                Level.WARNING, "special_group_regimen",
                f"Для беременных или кормящих женщин указан отдельный приём («{special}»): "
                "нормы для этих групп программа не проверяет — дозу сверьте вручную"))
        self._form = product_form(product.label_text or "")
        # «витамины и минеральные вещества в форме сиропов и жевательных таблеток» — категория подтверждена текстом
        self._vitmin = bool(_VITMIN_RE.search(normalize(product.label_text or "")))
        self._density = density(" ".join([product.label_text or ""] + [i.raw or i.name for i in product.ingredients]))
        self._src = self._sources(product.ingredients)
        self._pct_basis: dict[tuple, list] = {}
        for k, ing in enumerate(product.ingredients, 1):
            log.debug("Компонент «%s» (%s %s)", ing.name, "—" if ing.amount is None else f"{ing.amount:g}", ing.unit or "")
            self._check_amount_form(k, ing, report)
            self._check_prohibited(ing, report)
            self._check_additives(ing, report)
            if self._aud["kind"] == "child" and self._aud["min_age"] < 14:      # прил. 10 — для детей от 3 до 14 лет
                self._check_child_plant(ing, report)
            self._check_nutrient(ing, product, report)
        for g in self._groups.values():
            self._check_dose(g, product, report)
        self._check_group_sums(product, report)
        self._check_additive_sums(product, report)
        self._limit_unsupported_age(report)
        self._report_pct_basis(report)
        self._pct_group_columns(product, report)

        self._check_full_text(product, report)
        self._check_scope_doses(product, report)
        self._check_part_whole(product, report)
        self._unconfirmed_by_pct(report, product)
        self._reread_outcome(report, product)
        if product.dose_unverified:
            self._unverified_dose(report, product.dose_unverified)
        elif product.dose_min_only:
            self._min_only_dose(report, product.dose_min_only)
        elif product.amounts_per_unit and product.units_per_day_min and 0 < product.units_per_day_min < product.units_per_day:
            self._regimen_range(report, product)
        # строка таблицы доз: число не подтверждено — «в пределах нормы» не пишется (как в engine.js; реоценка .17, №177)
        unconf = {f.code.split(":", 1)[1] for f in report.findings if f.code.startswith("dose_unconfirmed:")}
        for r in report.nutrients:
            if r.nutrient_id in unconf:
                r.unconfirmed = True
        if product.label_text:
            self._check_label(product.label_text, report, product)
        else:
            # итог без маркировки — не «соответствует»: проверен только состав
            report.findings.append(Finding(Level.WARNING, "label_missing",
                                           "Текст этикетки не передан — маркировка не проверялась; итог относится только к составу и дозам"))
        log.debug("Итог: %s (нарушений %d, предупреждений %d, инфо %d, ok %d)", report.verdict,
                  report.count(Level.CRITICAL), report.count(Level.WARNING), report.count(Level.INFO),
                  report.count(Level.OK))
        return report

    @staticmethod
    def _unconfirmed_by_pct(report: Report, product: Product | None = None) -> None:
        """Количество расходится с % на этикетке: «в пределах нормы» по нему не выводится (аудит 17.12, D09; как unconfirmedByPct).
        Число, подтверждённое повторным чтением строки по фрагменту фото, — доза установлена (неверен, вероятно, % на этикетке)."""
        sure = _reread_ids(product, "confirmed") if product else set()
        why: dict[str, str] = {}
        for f in report.findings:
            if f.code.startswith("amount_check:"):
                nid = f.code.split(":", 1)[1]
                if nid not in sure:
                    why[nid] = "прочитанное количество расходится с % на этикетке; сверьте число с фото"
            elif f.code == "evidence_mass":     # часть больше целого: одно из чисел неверно (реоценка .17, №162)
                n = find_nutrient(f.ingredient or "")
                if n and n["id"] not in why:
                    why[n["id"]] = "количество больше, чем жиров в пищевой ценности; сверьте с документами изготовителя"
        if not why:
            return
        for f in report.findings:
            m = re.match(r"^(within|low|low_possible|no_upper):(.+)$", f.code)
            if not m or m.group(2) not in why:
                continue
            f.level = Level.INFO
            f.code = f"dose_unconfirmed:{m.group(2)}"
            f.message = f"Вывод о дозе не сделан — {why[m.group(2)]}. По прочитанному числу: {f.message}"
            log.debug("Доза %s не подтверждена: %s", m.group(2), why[m.group(2)])

    @staticmethod
    def _reread_outcome(report: Report, product: Product) -> None:
        """Повторное чтение строки (аудит 17.12, D09; как rereadOutcome): подтверждено — справка; расхождение двух прочтений —
        превышение «возможно», «в норме» не выводится, пока число не сверено с фото."""
        conflict: dict[str, Ingredient] = {}
        sure: dict[str, Ingredient] = {}
        for ing in product.ingredients:
            r = ing.reread
            n = find_nutrient(ing.name) if r and ing.amount is not None else None
            if not n:
                continue
            if r.get("status") == "conflict" and n["id"] not in conflict:
                conflict[n["id"]] = ing
            elif r.get("status") == "confirmed" and n["id"] not in sure:
                sure[n["id"]] = ing
        for nid, ing in sure.items():
            if nid in conflict:
                continue
            r = ing.reread
            row = f" («{r['row_text'][:80]}»)" if r.get("row_text") else ""
            report.findings.append(Finding(
                Level.INFO, f"reread_confirmed:{nid}",
                f"«{ing.name}»: количество {_reread_amt(r.get('first') or ing)} подтверждено повторным чтением строки {_reread_where(r)}{row}",
                ingredient=ing.name))
        for nid, ing in conflict.items():
            r = ing.reread
            row = f" («{r['row_text'][:80]}»)" if r.get("row_text") else ""
            second = " / ".join(_reread_amt(x) for x in r.get("second") or []) or "без количества"
            report.findings.append(Finding(
                Level.WARNING, f"reread_conflict:{nid}",
                f"«{ing.name}»: при чтении всей этикетки — {_reread_amt(r.get('first') or ing)}, при повторном чтении строки "
                f"{_reread_where(r)} — {second}{row}. Число не подтверждено: сверьте с фото и исправьте количество на шаге «Текст» — "
                "до этого вывод по дозе не окончательный", ingredient=ing.name))
            for f in report.findings:
                m = re.match(r"^(over_upper|child_over|within|low|low_possible|no_upper):(.+)$", f.code)
                if not m or m.group(2) != nid:
                    continue
                if f.level == Level.CRITICAL and m.group(1) in ("over_upper", "child_over"):
                    f.level = Level.WARNING
                    f.code = f"{m.group(1)}_possible:{nid}"
                    # по неподтверждённому числу рецептуру не меняют
                    f.message = f.message.replace(f". {OVER_FIX}", "").replace(OVER_FIX, "").rstrip(". \t\n")
                    f.message += ". Число не подтверждено повторным чтением строки — превышение возможно, но не установлено: сверьте число с фото"
                elif not re.match(r"^over_upper|^child_over", m.group(1)):
                    f.level = Level.INFO
                    f.code = f"dose_unconfirmed:{nid}"
                    f.message = ("Вывод о дозе не сделан — повторное чтение строки по фото дало другое число; сверьте с фото. "
                                 f"По прочитанному числу: {f.message}")
            log.debug("Доза %s не подтверждена: два прочтения строки расходятся", nid)

    @staticmethod
    def _unverified_dose(report: Report, why: str) -> None:
        """Суточная доза не подтверждена (единицы приёма и таблицы не связаны, основа 0, группы не привязаны; как
        unverifiedDose): превышение — «возможно», «в норме» и «ниже нормы» не выводятся, итог не «соответствует»."""
        for f in report.findings:
            m = re.match(r"^(over_upper|child_over):(.+)$", f.code) if f.level == Level.CRITICAL else None
            if m:
                f.level = Level.WARNING
                f.code = f"{m.group(1)}_possible:{m.group(2)}"
                f.message = (f"{f.message.split(' — ')[0]} — суточная доза не подтверждена ({why}): превышение возможно, "
                             "но не установлено; укажите приём в единицах таблицы")
                continue
            pos = re.match(r"^(within|low|low_possible|no_upper):(.+)$", f.code)
            if not pos:
                continue
            f.level = Level.INFO
            f.code = f"dose_unconfirmed:{pos.group(2)}"
            f.message = f"Вывод о дозе не сделан — суточная доза не подтверждена. По предварительному числу: {f.message}"
        report.findings.append(Finding(Level.WARNING, "dose_unverified",
                                       f"Суточная доза не подтверждена: {why}. Выводы о дозах — предварительные; "
                                       "укажите число приёмов в единицах таблицы и проверьте снова"))
        log.debug("Доза не подтверждена: %s", why)

    @staticmethod
    def _min_only_dose(report: Report, why: str) -> None:
        """Частота приёма не указана (как minOnlyDose): доза — на один приём, это нижняя граница. Превышение при одном
        приёме остаётся установленным; «в норме» и «ниже нормы» не выводятся."""
        for f in report.findings:
            if f.level == Level.CRITICAL and re.match(r"^(over_upper|child_over):", f.code):
                f.message += " (уже при одном приёме в сутки)"
                continue
            pos = re.match(r"^(within|low|low_possible|no_upper):(.+)$", f.code)
            if not pos:
                continue
            f.level = Level.INFO
            f.code = f"dose_unconfirmed:{pos.group(2)}"
            f.message = f"Вывод о дозе не сделан — частота приёма не указана. При одном приёме в сутки: {f.message}"
        report.findings.append(Finding(Level.WARNING, "dose_frequency",
                                       f"Частота приёма не указана: {why}. Дозы посчитаны на один приём в сутки — это наименьшая "
                                       "доза; укажите на этикетке, сколько раз в сутки принимать, и проверьте снова"))
        log.debug("Частота приёма не указана: %s", why)

    _FACTS_FAT = re.compile(r"(?:пищев[а-яё]*\s+(?:и\s+энергетическ[а-яё]*\s+)?|энергетическ[а-яё]*\s+)ценност[а-яё]*\s*\(?\s*(?:в|на)\s+"
                            r"(\d+(?:[.,]\d+)?)\s*([а-яёa-z]+)[^\n]{0,200}?(?<![а-яё])жир(?:ы|ов|а)?(?![а-яё])\s*[–—:|-]*\s*"
                            r"(\d+(?:[.,]\d+)?)\s*(мг|г)(?![а-яёa-z])", re.I)
    _MASS_G = {"г": 1.0, "мг": 1e-3, "мкг": 1e-6}

    def _check_part_whole(self, product: Product, report: Report) -> None:
        """Часть больше целого (как checkPartWhole): жирной кислоты на 1 капсулу больше, чем жиров в пищевой ценности."""
        m = self._FACTS_FAT.search(product.label_text or "") if product.amounts_per_unit else None
        if not m or float(m.group(1).replace(",", ".")) != 1 or re.match(r"(?:г|гр|грамм|кг|мл|л|литр|миллилитр)", m.group(2).lower()):
            return
        parts = re.split(r"[.,]", m.group(3))
        dec = len(parts[1]) if len(parts) > 1 else 0
        k = self._MASS_G[m.group(4).lower()]
        fat = float(m.group(3).replace(",", ".")) * k
        tol = 0.5 * 10 ** -dec * k
        for ing in product.ingredients:
            n = find_nutrient(ing.name) if ing.amount is not None and ing.unit in self._MASS_G else None
            if not n or not (n.get("group") == "Жирные кислоты" or n.get("id") == "phospholipids"):
                continue
            if ing.amount * self._MASS_G[ing.unit] > fat + tol + 1e-12:
                report.findings.append(Finding(
                    Level.WARNING, "evidence_mass",
                    f"{n['name']}: {_fmt(ing.amount)} {ing.unit} на 1 {m.group(2)} — больше, чем жиров в пищевой ценности "
                    f"на ту же единицу ({m.group(3)} {m.group(4)}), а жирная кислота — часть жиров. Одно из чисел на этикетке "
                    "неверно; доза не установлена — сверьте с документами изготовителя", ingredient=ing.name))

    @staticmethod
    def _regimen_range(report: Report, product: Product) -> None:
        """Приём «по 1–2 капсулы» (как regimenRange): нормы — по наибольшему приёму, в таблице и выводах — и наименьший."""
        lo, hi = product.units_per_day_min, product.units_per_day
        for r in report.nutrients:
            r.regimen_min = r.daily_amount * lo / hi
        by_id = {r.nutrient_id: r for r in report.nutrients}
        for f in report.findings:
            m = re.match(r"^(over_upper|over_upper_possible|over_upper_sex|child_over|child_over_possible):(.+)$", f.code)
            r = by_id.get(m.group(2)) if m else None
            if r is None or r.regimen_min is None:
                continue
            lim = None if m.group(1).startswith("child") else (r.upper_min if r.upper_min is not None else r.upper)
            f.message += ("" if re.search(r"[.!?]$", f.message) else ".") + (f" При наименьшем приёме ({_fmt(lo)} в сутки) — {_fmt(r.regimen_min)} {r.unit}/сут"
                          + ("" if lim is None else (": предел превышен и при наименьшем приёме" if r.regimen_min > lim
                                                     else ": в пределах нормы — но этикетка допускает и наибольший приём")))
        mins = ", ".join(f"{r.name} — {_fmt(r.regimen_min)} {r.unit}" for r in report.nutrients)
        report.findings.append(Finding(Level.INFO, "dose_range",
                                       f"Приём указан диапазоном: от {_fmt(lo)} до {_fmt(hi)} в сутки. Нормы проверены по "
                                       "наибольшему приёму" + (f"; при наименьшем приёме в сутки: {mins}" if mins else "")))
        log.debug("Приём диапазоном: %s–%s в сутки", lo, hi)

    # --- источники веществ: соли, пересчёт, повторы, сумма ---------------------
    @staticmethod
    def _expand(ings: list[Ingredient]) -> list[Ingredient]:
        out = []
        for ing in ings:
            m = re.fullmatch(r"(.*?)\((.*)\)\s*", ing.name, re.S) if ing.amount is None else None
            parts = split_top_level(m.group(2)) if m else []
            if len(parts) >= 2 and sum(1 for x in parts if find_nutrient(x)) >= 2:
                outer = m.group(1).strip(" ,;:")
                log.debug("  «%s»: %d компонентов в скобках проверяются по отдельности", ing.name[:60], len(parts))
                if outer:
                    out.append(Ingredient(name=outer, raw=outer))
                out += [Ingredient(name=x, raw=x) for x in parts]
            else:
                out.append(ing)
        return out

    @staticmethod
    def _child_row(ing: Ingredient) -> bool:
        """Строка — уточнение предыдущей: «(в пересчете на магний 80 мг)», «(куркуминоиды 475 мг)», «в т.ч. магний 80 мг».
        «Магний (as magnesium bisglycinate) 100 мг» — не уточнение: это сам источник, количество указано для магния."""
        return bool(_CHILD_LEAD.search(normalize(ing.name)))

    @staticmethod
    def _source(i: int, ing: Ingredient, n: dict, v: float) -> dict:
        """Один источник вещества: количество на приём [от, до] с учётом доли в соли и МЕ витамина E."""
        s = salt_info(n, ing) if ing.unit in MASS_FACTORS else None     # доля соли — только для массы, не для МЕ
        f = salt_fraction(s, ing) if s else [1.0, 1.0]
        lo, hi = (v * f[0], v * f[1]) if f else (0.0, v)
        if n["id"] == "vit_e" and ing.unit == "МЕ" and n.get("iu_to_unit"):
            t = _name_text(ing)
            k = ((VIT_E_IU[0], VIT_E_IU[0]) if _VIT_E_SYNTH.search(t) else
                 (VIT_E_IU[1], VIT_E_IU[1]) if _VIT_E_NATURAL.search(t) else VIT_E_IU)
            lo, hi = ing.amount * k[0], ing.amount * k[1]
        share = None if s else _declared_share(n, ing)
        if share is not None:
            lo = hi = v * share
        total = bool(_TOTAL_RE.search(normalize(ing.name)))
        return {"i": i, "ing": ing, "n": n, "v": v, "salt": s, "share": share, "lo": lo, "hi": hi,
                "role": "combo" if _is_combo(ing, n) else "total" if total else "other" if _is_other(ing, n) else "count",
                "pair": None, "parents": [], "label": ing.name.strip(" ("), "block": ing.block, "secondary": False}

    def _sources(self, ings: list[Ingredient]) -> dict:
        """Источники каждого вещества и роли строк (результат не зависит от порядка независимых строк).

        count — самостоятельный источник: строки одного раздела этикетки складываются, даже с одинаковыми числами;
        parent — масса соли, следующей строкой указан её пересчёт на вещество (в сумму идёт пересчёт);
        part — «в т.ч.» к строке того же вещества (уже входит в неё); total — «всего/итого»: сверяется, не прибавляется.
        Разные разделы (перечень «Состав» и таблица содержания) описывают одно и то же — сверяются в _check_dose.
        Соль с двумя нормируемыми веществами (аскорбат кальция) даёт второе (secondary) — оно учитывается,
        только если это вещество есть в составе и само по себе."""
        src, by_i = {}, []
        for i, ing in enumerate(ings):
            n = None if extract_marker(ing) else find_nutrient(ing.name)
            v = convert(ing.amount, ing.unit, n) if n and ing.amount is not None and ing.unit else None
            e = self._source(i, ing, n, v) if v is not None else None
            if e:
                src[id(ing)] = e
            by_i.append(e)
        for k, b in enumerate(by_i):
            if not b or b["salt"] or b["role"] != "count" or not self._child_row(b["ing"]):
                continue
            named = _named_salt(b["n"], b["ing"])
            paren = normalize(b["ing"].name).startswith("(")
            parents, j = [], k - 1
            # к пересчёту относятся соли того же вещества строками выше (в скобках — только соседняя строка)
            while j >= 0 and by_i[j] and by_i[j]["role"] == "count" and by_i[j]["n"]["id"] == b["n"]["id"] and by_i[j]["block"] == b["block"]:
                a = by_i[j]
                if not a["salt"]:
                    if not parents:        # «Витамин E 10 мг (в т.ч. d-альфа-токоферол 5 мг)» — часть строки выше
                        b["role"], b["pair"] = "part", a
                    break
                if named is not None and named is not a["salt"]:
                    break                  # в уточнении названа другая соль — это не пересчёт этой
                parents.append(a)
                if paren:
                    break
                j -= 1
            for a in parents:
                a["role"], a["pair"] = "parent", b
            if parents:
                b["parents"] = parents[::-1]
                b["label"] = " + ".join(a["ing"].name for a in b["parents"])   # в сумме: «Магния цитрат 50 мг»
        by_id = {n["id"]: n for n in load_db("nutrients")["items"]}
        groups: dict[str, dict] = {}
        for e in by_i:
            if not e:
                continue
            extra = []
            for a in (e["salt"] or {}).get("also", []) if e["ing"].unit in MASS_FACTORS and e["role"] in ("count", "parent") else []:
                n2 = by_id.get(a["nutrient"])
                v2 = convert(e["ing"].amount, e["ing"].unit, n2) if n2 else None
                if v2 is not None:
                    fr = _also_fraction(e["salt"], a, e["ing"])
                    extra.append({**self._source(e["i"], e["ing"], n2, v2), "salt": {"name": e["salt"]["name"], "fraction": fr},
                                  "lo": v2 * fr[0], "hi": v2 * fr[1], "role": "count", "secondary": True,
                                  "label": f"{n2['name']} из «{e['ing'].name}»"})
            for x in [e] + extra:
                if x["role"] in ("count", "total"):
                    groups.setdefault(x["n"]["id"], {"n": x["n"], "items": []})["items"].append(x)
        self._groups = groups
        # у экстракта распознано вещество внутри: «Экстракт куркумы 500 мг (куркуминоиды 475 мг)» — экстракт не «неизвестен»
        self._has_child = {id(ings[i]) for i in range(len(ings) - 1)
                           if ings[i].amount is not None and self._child_row(ings[i + 1]) and find_nutrient(ings[i + 1].name)}
        return src

    def _pct_refs(self, nutrient: dict) -> tuple[list, list]:
        """От чего считать «% от суточной потребности» на этикетке БАД (ТР ТС 022, ст. 4.9, п. 9–10).

        legal — основание по регламенту: продукция для детей — потребность этой возрастной группы (п. 9, абз. 2);
        иначе — средняя суточная потребность по прил. 2 ТР ТС 022; вещества нет в прил. 2 — АУП прил. 5 Решения № 299.
        other — другие встречающиеся основания (чтобы объяснить, от чего посчитан % на этикетке)."""
        aud = getattr(self, "_aud", {"kind": "adult"})
        tr = _RULES["label_reference"]["values"].get(nutrient["id"])
        aup = list((nutrient.get("adequate_by_sex") or {}).values()) or ([nutrient["adequate"]] if nutrient.get("adequate") else [])
        child = []
        norms = _SPECIAL["child_norms"].get(nutrient["id"]) if aud["kind"] == "child" else None
        if norms:
            child = [(v, "basis_child") for g in child_groups(aud) if g in norms
                     for v in dict.fromkeys(child_norm_range(norms[g], aud.get("sex")))]
        trs = [(tr, "basis")] if tr else []
        aups = [(v, "basis_aup") for v in aup]
        legal = child or trs or aups
        return legal, [r for r in trs + aups if r not in legal]

    def _check_label_pct(self, nutrient, ing, amount, legal, other, report) -> None:
        """% на этикетке против основания по ТР ТС 022 (количество распознано верно — проверено выше)."""
        mm = _RULES["label_pct_mismatch"]
        p = ing.label_pct
        fits = lambda ref: (lambda real: abs(real - p) < mm["min_points"] or abs(real - p) / real <= mm["min_relative"])(100 * amount / ref)
        if any(fits(a) for a, _ in legal):
            return
        ref, key = min(legal, key=lambda r: abs(100 * amount / r[0] - p))
        real = 100 * amount / ref
        unit = nutrient["unit"]
        what = {"basis": "средней суточной потребности по прил. 2 ТР ТС 022",
                "basis_aup": "АУП по прил. 5 Решения № 299 (в прил. 2 ТР ТС 022 этого вещества нет)",
                "basis_child": "суточной потребности детей этого возраста (продукция для детей)"}[key]
        used = next(((a, k) for a, k in other if fits(a)), None)
        if used:
            # посчитано от другого основания (обычно АУП Решения № 299) — одно замечание на все вещества, см. _report_pct_basis
            self._pct_basis.setdefault((used[1], key), []).append(f"{nutrient['name']} — {_fmt(p)}% → {round_half_up(real):g}%")
            return
        # оба основания рядом: от чего посчитан % на этикетке и от чего считает программа (и почему) — прежде чем предлагать исправление
        names = {"basis": "прил. 2 ТР ТС 022", "basis_aup": "АУП по прил. 5 Решения № 299", "basis_child": "потребность детей этого возраста"}
        why = {"basis": ", для БАД это основание по ТР ТС 022, ст. 4.9, п. 9–10", "basis_aup": "", "basis_child": ", ТР ТС 022, ст. 4.9, п. 9, абз. 2"}
        others = f" (в справочниках есть: {'; '.join(f'{names[k]} — {_fmt(a)} {unit}' for a, k in other)})" if other else ""
        on_label = (f"на этикетке {_fmt(p)}% — это расчёт от ≈{_fmt(math.floor(1000 * amount / p + 0.5) / 10)} {unit}, "
                    f"такого основания в справочниках программы нет{others}") if p > 0 else f"на этикетке {_fmt(p)}% при ненулевом количестве"
        report.findings.append(Finding(
            Level.WARNING, f"label_pct_mismatch:{nutrient['id']}",
            f"{nutrient['name']}: {on_label}. Программа считает от {_fmt(ref)} {unit} — {what}{why[key]}: "
            f"{_fmt(ing.amount)} {ing.unit} — это {round_half_up(real):g}%. % нужно пересчитать или подтвердить документом другое основание",
            ingredient=ing.name, basis=mm[key]))

    @staticmethod
    def _pct_group_columns(product: Product, report: Report) -> None:
        """% суточной потребности для разных групп в разных колонках (как pctGroupColumns): программа сверяет одно число
        на строку — замечания о «неверном %» по первой колонке не доказаны; вместо них — сверка каждой колонки."""
        t = product.label_text or ""
        row = next((m for m in _PCT_ROW_RE.finditer(t)
                    if sum(bool(g.search(t[max(0, m.start() - 500): m.start()])) for g in _PCT_GROUPS) >= 2), None)
        if not row:
            return
        # отдельные колонки «для взрослых» и «для детей»: детская колонка не сверена — «Проверить»; иначе — справка
        split = bool(_PCT_SPLIT_RE.search(t[max(0, row.start() - 500): row.start()]))
        moved = [f for f in report.findings if re.match(r"^label_pct_mismatch:|^label_pct_basis$", f.code)]
        report.findings = [f for f in report.findings if f not in moved]
        report.findings.append(Finding(Level.WARNING if moved or split else Level.INFO, "label_pct_groups",
            f"Проценты суточной потребности указаны в нескольких колонках для разных групп («{re.sub(r'\s+', ' ', row.group(0)).strip()}»): "
            "программа сверяет одно число на строку — сверьте каждую колонку со своим основанием (взрослые — прил. 2 ТР ТС 022, дети, беременные и кормящие — "
            "нормы физиологической потребности своей группы)" + (f"; замечания о % по первой колонке не выводятся ({len(moved)})" if moved else "")))

    def _report_pct_basis(self, report) -> None:
        """% на этикетке посчитаны от другого основания, чем требует ТР ТС 022, ст. 4.9, п. 9–10 — одним замечанием."""
        mm = _RULES["label_pct_mismatch"]
        src = {"basis": "средней суточной потребности по прил. 2 ТР ТС 022", "basis_aup": "АУП по прил. 5 Решения № 299"}
        need = {"basis": "средняя суточная потребность по прил. 2 ТР ТС 022",
                "basis_child": "суточная потребность детей этого возраста (продукция для детей, п. 9, абз. 2)"}
        for (used, key), rows in self._pct_basis.items():
            report.findings.append(Finding(
                Level.WARNING, "label_pct_basis",
                f"% от суточной потребности на этикетке посчитаны от {src[used]}. По ТР ТС 022, ст. 4.9, п. 9–10 основание — "
                f"{need[key]}; правильные значения: {'; '.join(rows)}", basis=mm[key]))

    def _check_salt_pair(self, nutrient, e, report) -> None:
        """Масса соли и рядом её пересчёт на вещество: сверить пересчёт с долей вещества в соли."""
        b = e["pair"]
        if b["parents"][-1] is not e:          # несколько солей с одним пересчётом — сверка один раз
            return
        ps, unit = b["parents"], nutrient["unit"]
        lo, hi = fsum(p["lo"] for p in ps), fsum(p["hi"] for p in ps)
        log.debug("  масса соли; количество вещества указано: «%s» %s %s", b["ing"].name, _fmt(b["v"]), unit)
        if all(p["salt"]["fraction"] for p in ps) and not (lo * (1 - SALT_TOLERANCE) <= b["v"] <= hi * (1 + SALT_TOLERANCE)):
            names = " + ".join(f"«{p['ing'].name}» {_fmt(p['ing'].amount)} {p['ing'].unit}" for p in ps)
            shares = ", ".join(f"{p['salt']['name']} — {salt_share(p['salt'])}" for p in ps)
            report.findings.append(Finding(
                Level.WARNING, f"salt_check:{nutrient['id']}",
                f"{names}: в такой массе соли (доля вещества: {shares}) — "
                f"{amount_range(lo, hi, unit, True)} вещества «{nutrient['name']}», а на этикетке указано {_fmt(b['v'])} {unit}. "
                "Проверьте расчёт на этикетке",
                ingredient=ps[-1]["ing"].name, basis=SALT_BASIS))

    def _check_salt(self, nutrient, e, report) -> None:
        """Масса соли вместо массы вещества: количество вещества посчитано по доле в соли."""
        s, ing, unit, name = e["salt"], e["ing"], nutrient["unit"], nutrient["name"]
        mass = f"{_fmt(ing.amount)} {ing.unit}"
        if s["fraction"]:
            f = [e["lo"] / e["v"], e["hi"] / e["v"]] if e["v"] else salt_fraction(s, ing)   # «0 мг» — доля по формуле
            w = None if s.get("stereo") else hydrate(ing.name)
            share = salt_share({"fraction": f})
            form = vit_e_form(ing) if s.get("stereo") else None
            note = ((", синтетическая форма dl- (all-rac): активна половина" if form == "dl" else
                     ", природная форма d- (RRR)" if form == "d" else
                     ", зависит от формы: природная d- (RRR) или синтетическая dl- (all-rac) — не названа") if s.get("stereo") else
                    f"{f', {w}-водная форма' if w else ', безводная форма' if w == 0 else ''}"
                    f"{', зависит от содержания воды и формы соли — не названы' if f[0] != f[1] else ''}")
            msg = (f"«{ing.name}» {mass} — масса соли, а не вещества «{name}». Вещества в ней "
                   f"{amount_range(e['lo'], e['hi'], unit, True)} (доля {share} по формуле{note}); "
                   "нормы установлены для самого вещества, дозы проверены по расчёту. "
                   f"Укажите на этикетке количество вещества («{name} … {unit}» или «в пересчёте на …»)")
        else:
            msg = (f"«{ing.name}» {mass}: похоже, указана масса соединения, а не вещества «{name}»; доля вещества "
                   "в этой форме не постоянна. Нормы установлены для самого вещества — укажите его количество. "
                   "До уточнения превышение оценено по массе соединения как наибольшему возможному значению")
        report.findings.append(Finding(Level.WARNING, "compound_mass", msg, ingredient=ing.name, basis=SALT_BASIS))

    @staticmethod
    def _statements(items: list[dict]) -> list[dict]:
        """Что этикетка говорит о количестве вещества: сумма строк каждого раздела и каждая строка «всего/итого»."""
        blocks: dict[int, list] = {}
        for e in items:
            if e["role"] == "count":
                blocks.setdefault(e["block"], []).append(e)
        out = [{"rows": rows, "lo": fsum(r["lo"] for r in rows), "hi": fsum(r["hi"] for r in rows),
                "where": "перечень «Состав»" if b == 0 else "таблица содержания"}
               for b, rows in blocks.items() if any(not r["secondary"] for r in rows)]
        out += [{"rows": [e], "lo": e["lo"], "hi": e["hi"], "where": f"«{e['ing'].name}»"} for e in items if e["role"] == "total"]
        return out

    @staticmethod
    def _pct_not_done(items: list, message: str) -> None:
        """«Количество и %» не выполнено, если % от суточной потребности нет (количество есть — это половина требования)."""
        for it in items:
            if it["id"] == "bav_amounts" and it["status"] == "ok":
                it.update(status="fail", message=message, evidence="",
                          fix="Указать % от средней суточной потребности для каждого вещества (прил. 2 ТР ТС 022).")

    def _limit_unsupported_age(self, report: Report) -> None:
        """Детям младше 1,5 лет норм п. 55 нет: «в пределах ВДУ взрослых» — не вывод о соответствии для этого возраста."""
        a = self._aud
        if a["kind"] != "child" or a["min_age"] >= _SPECIAL["child_limits"]["min_age"]:
            return
        names = {n.nutrient_id: n for n in report.nutrients}
        for k, f in enumerate(report.findings):
            # «в пределах ВДУ взрослых» и «меньше 15% АУП взрослых» — не выводы для этого возраста
            nid = f.code.split(":", 1)[1] if f.code.split(":", 1)[0] in ("within", "low_content", "low_possible") else None
            if nid and nid in names:
                n = names[nid]
                report.findings[k] = Finding(
                    Level.INFO, f"child_dose_unchecked:{nid}",
                    f"{n.name}: {amount_range(n.low, n.daily_amount, n.unit, n.low != n.daily_amount)}/сут — для детей до 1,5 лет норм п. 55 нет: соответствие дозы не установлено "
                    f"(с ВДУ и АУП для взрослых не сравнивается)", ingredient=f.ingredient, basis=CHILD_BASIS)
        seen: set = set()
        report.findings[:] = [f for f in report.findings if not f.code.startswith("child_dose_unchecked:")
                              or not (f.code in seen or seen.add(f.code))]
        for n in report.nutrients:
            n.limit_note = n.limit_note or "для детей до 1,5 лет норм нет — ВДУ взрослых только для справки, доза не оценена"

    def _check_group_sums(self, product: Product, report: Report) -> None:
        """Нормативы для суммы веществ (прил. 5): ПНЖК ω-3 = ЭПК + ДГК + альфа-линоленовая; метионин + цистин.
        Указанный на этикетке итог группы не складывается с её частями — берётся большее."""
        k = product.units_per_day if product.amounts_per_unit else 1
        got = {r.nutrient_id: r for r in report.nutrients}
        for g in load_db("special").get("group_sums", []):
            n = self._effective(find_nutrient_by_id(g["id"]))
            if not n or n.get("upper") is None:
                continue
            unit, parts = n["unit"], []
            for mid in g.get("members", []):
                r = got.get(mid)
                if r:
                    f = MASS_FACTORS[r.unit] / MASS_FACTORS[unit]
                    parts.append((r.name, r.daily_min * f, r.daily_amount * f))
            # строки-вещества группы по разделам этикетки: перечень «Состав» и таблица описывают одно и то же —
            # берётся раздел с наибольшей суммой; строка-итог группы («Метионин + цистин 2 г») — это own, не часть
            by_block: dict = {}
            for ing in product.ingredients:
                if ing.amount is not None and ing.unit in MASS_FACTORS and (
                        _group_member(ing.name) is g and not find_nutrient(ing.name)
                        or (find_nutrient(ing.name) or {}).get("id") == g["id"] and _is_other(ing, find_nutrient(ing.name))):
                    v = ing.amount * MASS_FACTORS[ing.unit] / MASS_FACTORS[unit] * k
                    by_block.setdefault(ing.block or "", []).append((ing.name, v, v))
            if by_block:
                parts += max(by_block.values(), key=lambda b: fsum(x[2] for x in b))
            if not parts:
                continue
            lo, hi = fsum(p[1] for p in parts), fsum(p[2] for p in parts)
            own = got.get(g["id"])
            if own and own.daily_min >= lo:      # итог группы на этикетке не меньше суммы частей — он уже проверен
                continue
            if own:                              # итог меньше суммы частей — противоречие: ни одно значение не установлено
                what = " + ".join(f"{name} {amount_range(a, b, unit, a != b)}" for name, a, b in parts)
                report.findings[:] = [f for f in report.findings if f.code != f"within:{g['id']}"]
                over = (f"; если верна сумма частей — верхний допустимый уровень ({_fmt(n['upper'])} {unit}) превышен {times(lo / n['upper'])}"
                        if lo > n["upper"] else "")
                report.findings.append(Finding(
                    Level.WARNING, f"group_conflict:{g['id']}",
                    f"{n['name']}: на этикетке итог {amount_range(own.daily_min, own.daily_amount, unit, own.daily_min != own.daily_amount)}/сут, "
                    f"а сумма частей — {amount_range(lo, hi, unit, lo != hi)}/сут ({what}){over}. Итог и расшифровка противоречат "
                    f"друг другу — сверьте со спецификацией и исправьте одно из значений", ingredient=own.ingredient, basis=g["basis"]))
                own.daily_amount = max(own.daily_amount, hi)     # в таблице — диапазон «итог – сумма частей»
                continue
            if not own:                          # рассчитанная сумма группы — строкой в таблице норм
                report.nutrients.append(NutrientResult(g["id"], n["name"], " + ".join(p[0] for p in parts), hi, unit,
                                                       n["adequate"], n["upper"], daily_min=lo))
            what = " + ".join(f"{name} {amount_range(a, b, unit, a != b)}" for name, a, b in parts)
            log.debug("Сумма «%s»: %s = %s; ВДУ %s", n["name"], what, amount_range(lo, hi, unit), n["upper"])
            upper = f"{_fmt(n['upper'])} {unit}"
            if lo > n["upper"]:
                report.findings.append(Finding(
                    Level.CRITICAL, f"over_upper:{g['id']}",
                    f"{n['name']}: сумма {amount_range(lo, hi, unit, lo != hi)}/сут ({what}) — верхний допустимый уровень "
                    f"для суммы ({upper}) превышен {times(lo / n['upper'])}. {OVER_FIX}", ingredient=" + ".join(p[0] for p in parts), basis=g["basis"]))
            elif hi > n["upper"]:
                report.findings.append(Finding(
                    Level.WARNING, f"over_upper_possible:{g['id']}",
                    f"{n['name']}: сумма до {amount_range(hi, hi, unit)}/сут ({what}) может превышать верхний допустимый уровень "
                    f"для суммы ({upper})", ingredient=" + ".join(p[0] for p in parts), basis=g["basis"]))
            else:
                report.findings.append(Finding(
                    Level.OK, f"within:{g['id']}",
                    f"{n['name']}: сумма {amount_range(lo, hi, unit, lo != hi)}/сут ({what}) — в пределах верхнего допустимого "
                    f"уровня для суммы ({upper})", ingredient=" + ".join(p[0] for p in parts), basis=g["basis"]))

    def _effective(self, nutrient: dict, items: list | None = None) -> dict:
        """Нормы вещества для этого продукта: СПП для спортсменов, пол, источник (йод из водорослей), дети."""
        aud = getattr(self, "_aud", {"kind": "adult"})
        n = nutrient
        if aud["kind"] == "sport" and n.get("upper_sport"):
            log.debug("  СПП для спортсменов: ВДУ %s вместо %s", n["upper_sport"], n["upper"])
            return {**n, "upper": n["upper_sport"], "upper_min": None, "upper_by_sex": None}
        key = SEX_KEY.get(aud.get("sex"))
        if key and aud["kind"] == "adult":
            if (n.get("adequate_by_sex") or {}).get(key):
                log.debug("  для %s: АУП %s", key, n["adequate_by_sex"][key])
                n = {**n, "adequate": n["adequate_by_sex"][key]}
            if (n.get("upper_by_sex") or {}).get(key):
                log.debug("  для %s: ВДУ %s", key, n["upper_by_sex"][key])
                n = {**n, "upper": n["upper_by_sex"][key], "upper_min": None, "upper_by_sex": None}
        src = n.get("upper_by_source")
        prim = [e for e in items or [] if not e["secondary"]]
        if src and prim:
            # ВДУ источника — только при явном указании на него («морские водоросли»); «пресноводные» — нет;
            # просто «водоросли» — происхождение не установлено: ВДУ условный
            hits = [_source_hit(src, normalize(e["ing"].raw or e["ing"].name)) for e in prim]
            if all(h == "yes" for h in hits):
                log.debug("  источник «%s»: ВДУ %s", src["label"], src["upper"])
                n = {**n, "upper": src["upper"]}
            elif any(h != "no" for h in hits):
                log.debug("  источники разные или не установлены: ВДУ %s–%s", n["upper"], src["upper"])
                n = {**n, "upper": src["upper"], "upper_soft": n["upper"], "upper_src_unknown": "maybe" in hits}
        if aud["kind"] == "child" and self._child_norm(n):
            nlo = self._child_norm(n)[0]
            n = {**n, "adequate": nlo}       # «не менее 15%» — от потребности детей этого возраста
        return n

    def _child_norm(self, nutrient: dict):
        """(наименьшая, наибольшая потребность, группа) для детской продукции — или None, если п. 55 к веществу не применяется."""
        aud = getattr(self, "_aud", {"kind": "adult"})
        lim = _SPECIAL["child_limits"]
        norms = _SPECIAL["child_norms"].get(nutrient["id"])
        if aud["kind"] != "child" or not norms or nutrient["id"] in lim["pct_exempt"] or aud["min_age"] < lim["min_age"]:
            return None
        vals = [(*child_norm_range(norms[g], aud.get("sex")), g) for g in child_groups(aud) if g in norms]
        return min(vals) if vals else None

    def _check_dose(self, g: dict, product: Product, report: Report) -> None:
        """Сумма вещества из всех источников за сутки → ВДУ, 15% АУП, нормы для детей."""
        nutrient, all_items = self._effective(g["n"], g["items"]), g["items"]
        if all(e["secondary"] for e in all_items):
            log.debug("%s: только в составе солей других веществ — в состав как самостоятельное вещество не входит", nutrient["name"])
            return
        k = product.units_per_day if product.amounts_per_unit else 1
        unit = nutrient["unit"]
        st = self._statements(all_items)
        conflict = False
        if len(st) == 1:
            chosen = st[0]
        else:
            # разные разделы этикетки об одном и том же: согласуются — берём самый точный; нет — замечание и диапазон
            tol = SALT_TOLERANCE if any(r["lo"] != r["hi"] for x in st for r in x["rows"]) else AMOUNT_TOLERANCE
            conflict = not all(max(a["lo"], b["lo"]) <= min(a["hi"], b["hi"]) * (1 + tol) + 1e-9
                               for i, a in enumerate(st) for b in st[i + 1:])
            chosen = min(st, key=lambda x: x["hi"] - x["lo"])
            if conflict:
                rows = [r for x in st for r in x["rows"]]
                chosen = {"rows": list({id(r): r for r in rows}.values()), "lo": min(x["lo"] for x in st), "hi": max(x["hi"] for x in st)}
                report.findings.append(Finding(
                    Level.WARNING, f"amount_conflict:{nutrient['id']}",
                    f"{nutrient['name']}: разделы этикетки расходятся — " + "; ".join(
                        f"{x['where']}: {amount_range(x['lo'] * k, x['hi'] * k, unit, x['lo'] != x['hi'])}/сут" for x in st) +
                    ". Нормы проверены для всего диапазона; исправьте этикетку",
                    ingredient=" + ".join(r["ing"].name for r in chosen["rows"]), basis=AMOUNT_BASIS))
            else:
                log.debug("%s: разделы этикетки согласуются (%s) — взят самый точный: %s", nutrient["name"],
                          "; ".join(f"{x['where']} {amount_range(x['lo'], x['hi'], unit)}" for x in st), chosen["where"])
        for e in all_items:      # масса соли: указать количество вещества — если его нет в другом разделе
            if e["salt"] and not e["secondary"] and e["role"] == "count":
                if not conflict and e not in chosen["rows"] and chosen["lo"] == chosen["hi"]:
                    log.debug("  «%s» — масса соли; количество вещества указано в разделе «%s»", e["ing"].name, chosen["where"])
                else:
                    self._check_salt(nutrient, e, report)
        items = chosen["rows"]
        lo, hi = chosen["lo"] * k, chosen["hi"] * k
        approx = any(e["salt"] or e["lo"] != e["hi"] for e in items)
        if len(items) == 1:
            ing = items[0]["ing"]
        else:
            ing = Ingredient(name=" + ".join(e["ing"].name for e in items))
        log.debug("%s: %s/сут%s; АУП %s, ВДУ %s", nutrient["name"], amount_range(lo, hi, unit, approx),
                  f" (источников: {len(items)})" if len(items) > 1 else "", nutrient["adequate"], nutrient["upper"])
        res = NutrientResult(nutrient["id"], nutrient["name"], ing.name, hi, unit, nutrient["adequate"], nutrient["upper"],
                             daily_min=lo)
        res_lo = NutrientResult(nutrient["id"], nutrient["name"], ing.name, lo, unit, nutrient["adequate"], nutrient["upper"])
        report.nutrients.append(res)
        basis = load_db("nutrients")["_meta"]["short_source"]
        amount_str = amount_range(lo, hi, unit, approx) + "/сут"
        if conflict:
            amount_str += " (по разным разделам этикетки)"
        elif len(items) > 1:
            amount_str += " (сумма: " + " + ".join(
                f"{e['label']} {amount_range(e['lo'] * k, e['hi'] * k, unit, e['lo'] != e['hi'] or bool(e['salt']))}" for e in items) + ")"
        aud = getattr(self, "_aud", {"kind": "adult"})
        child = aud["kind"] == "child" and self._check_child_dose(nutrient, res, amount_str, ing, report, aud, res_lo)
        if nutrient.get("sport_only") and aud["kind"] == "sport":
            log.debug("  только для СПП для спортсменов — продукт и есть СПП для спортсменов")
        elif nutrient.get("sport_only"):
            report.findings.append(Finding(
                Level.WARNING, f"sport_only:{nutrient['id']}",
                f"{nutrient['name']}: по Приложению 5 допускается только в специализированной пищевой продукции "
                f"для питания спортсменов, а не в БАД общего назначения",
                ingredient=ing.name, basis=basis))
        if child:       # для детей предел — п. 55 (доля потребности возрастной группы), а не ВДУ для взрослых
            if nutrient.get("min_15") and res.pct_adequate < 15:
                self._low_content(nutrient, res, amount_str, ing, report)
            else:
                self._low_possible(nutrient, res, amount_str, ing, report)
            return
        if nutrient["upper"] is None:
            if nutrient.get("adequate") and res.pct_adequate < 15 and nutrient.get("min_15"):
                self._low_content(nutrient, res, amount_str, ing, report)
                return
            self._low_possible(nutrient, res, amount_str, ing, report)
            over_adequate = (f", выше суточной потребности {times(res.ratio_adequate)}"
                             if res.ratio_adequate >= 1.05 else "")
            report.findings.append(Finding(
                Level.INFO, f"no_upper:{nutrient['id']}",
                f"{nutrient['name']}: {amount_str} — {pct_range(res, 'adequate')}% АУП{over_adequate}; "
                f"верхний допустимый уровень в справочнике не установлен — превышение не оценивалось",
                ingredient=ing.name, basis=basis))
            return
        upper = f"{_fmt(nutrient['upper'])} {unit}"
        if lo > nutrient["upper"]:
            extra = (f"; суточная потребность ({_fmt(nutrient['adequate'])} {unit}) "
                     f"превышена {times(res_lo.ratio_adequate)}") if nutrient.get("adequate") else ""
            report.findings.append(Finding(
                Level.CRITICAL, f"over_upper:{nutrient['id']}",
                f"{nutrient['name']}: {amount_str} — верхний допустимый уровень ({upper}) "
                f"превышен {times(res_lo.ratio_upper)}{' даже при наименьшем возможном количестве' if lo < hi else ''}{extra}. {OVER_FIX}",
                ingredient=ing.name, basis=basis))
        elif nutrient.get("upper_soft") and hi > nutrient["upper_soft"]:
            src = nutrient["upper_by_source"]
            report.findings.append(Finding(
                Level.WARNING, f"over_upper_possible:{nutrient['id']}",
                f"{nutrient['name']}: {amount_str} — ВДУ {_fmt(nutrient['upper_soft'])} {unit}, а для источника «{src['label']}» — "
                f"{_fmt(nutrient['upper'])} {unit}. " + (
                    "Не указано, что водоросли морские: повышенный ВДУ применим только к морским. Укажите происхождение сырья"
                    if nutrient.get("upper_src_unknown") else
                    "В составе оба источника, а сколько вещества из каждого — не указано: "
                    "превышение возможно. Укажите количество из каждого источника"),
                ingredient=ing.name, basis=f"{basis}; {src['basis']}"))
        elif hi > nutrient["upper"]:
            report.findings.append(Finding(
                Level.WARNING, f"over_upper_possible:{nutrient['id']}",
                f"{nutrient['name']}: {amount_str} — верхний допустимый уровень ({upper}) может быть превышен "
                f"(наибольшее возможное количество — выше {times(res.ratio_upper)}): количество вещества зависит от формы соли. Уточните форму соли и укажите количество вещества",
                ingredient=ing.name, basis=basis))
        else:
            self._check_dose_within(nutrient, res, amount_str, upper, ing, report, basis)

    # --- состав -------------------------------------------------------------
    @staticmethod
    def _check_amount_form(k: int, ing: Ingredient, report: Report) -> None:
        """Диапазон («100–900 мг») и минус («-100 мг») в количестве: дозы считаются по верхней границе / по модулю,
        но на этикетке нужно одно значение содержания."""
        if ing.amount is None:
            return
        amount = f"{_fmt(ing.amount)} {ing.unit or ''}".strip()
        if ing.amount_min is not None:
            report.findings.append(Finding(
                Level.WARNING, f"amount_range:{k}",
                f"«{ing.name}»: указан диапазон {_fmt(ing.amount_min)}–{amount} — дозы посчитаны по верхней границе ({amount}). "
                f"Укажите одно значение содержания на порцию", ingredient=ing.name, basis="ТР ТС 022/2011, ст. 4.9, пп. 6, 10"))
        if ing.negative:
            report.findings.append(Finding(
                Level.WARNING, f"amount_negative:{k}",
                f"«{ing.name}»: перед количеством стоит минус (−{amount}) — это опечатка или ошибка распознавания; "
                f"дозы посчитаны по {amount}. Исправьте запись", ingredient=ing.name, basis="ТР ТС 022/2011, ст. 4.9, пп. 6, 10"))

    def _check_prohibited(self, ing: Ingredient, report: Report) -> None:
        text = normalize(ing.raw or ing.name)
        for item, pats, _ in _prohibited_patterns():
            hit = next((m for p in pats for m in [p.search(text)] if m), None)
            if not hit:
                continue
            if any(normalize(e) in text for e in item.get("exceptions", [])):
                log.debug("  «%s» похоже на %s, но это исключение (%s)", ing.name, item["id"], item["exceptions"][0])
                continue
            log.debug("  ЗАПРЕЩЁННЫЙ/ОГРАНИЧЕННЫЙ: «%s» → %s, п. %s (совпадение «%s»), части: %s",
                      ing.name, item["id"], item.get("section", "—"), hit.group(0), item.get("parts", "—"))
            level, message = self._prohibited_verdict(item, ing, text)
            report.findings.append(Finding(level, f"prohibited:{item['id']}", message,
                                           ingredient=ing.name, basis=item["basis"]))

    def _prohibited_verdict(self, item: dict, ing: Ingredient, text: str) -> tuple[Level, str]:
        """Уровень и текст замечания с учётом запрещённых частей растения и правила «не в однокомпонентных БАД»."""
        sev = Level(item.get("severity", "critical"))
        name, cat, parts = ing.name, item.get("category", "компонент"), item.get("parts") or "—"
        if sev == Level.INFO:
            return sev, f"«{name}»: {item['note']}"
        via = item.get("viability")
        if via and not re.search(via["live"], text):
            if re.search(via["inactive"], text):
                return Level.INFO, (f"«{name}»: указано, что микроорганизмы нежизнеспособны (инактивированы) — запрет "
                                    f"п. {item.get('section', '—')} относится к жизнеспособным. Подтвердите документами изготовителя")
            return Level.WARNING, (f"Компонент «{name}» ({cat}): в БАД запрещены {item['note'][0].lower() + item['note'][1:]}. "
                                   f"Жизнеспособны ли микроорганизмы, в составе не указано — уточните по документам изготовителя")
        whole, banned, allowed = _item_parts(item["id"])
        mentioned = parts_in(text)
        log.debug("    части: запрещено всё=%s, запрещены %s, кроме %s; в составе указаны %s",
                  whole, sorted(banned), sorted(allowed), sorted(mentioned))
        labels = ", ".join(_PART_LABELS[k] for k in sorted(mentioned)) if mentioned else ""
        species = item.get("except_species")
        if allowed and species and not any(sp in text for sp in species):
            # исключение — только для названного вида («кроме Каладиума съедобного (корневище)»), а здесь другой или не указан
            return Level.CRITICAL, (f"Компонент «{name}» ({cat}) запрещён для использования в БАД: {parts}. "
                                    f"Исключение относится только к указанному в нём виду — вид в составе не тот или не назван. {item['note']}")
        part_ok = False
        if allowed and mentioned & allowed and not (mentioned - allowed):
            part_ok = True
            why = f"запрещены {parts.lower()}; указанная часть ({labels}) допускается"
        elif whole and not allowed:
            why = None
        elif whole and allowed:
            if item.get("rule") != "not_single_component":
                return Level.WARNING, (f"Компонент «{name}» ({cat}): в БАД запрещены {parts.lower()}. "
                                       f"Уточните, что используется именно разрешённая часть. {item['note']}")
            why = None
        elif mentioned & banned:
            why = None
        elif mentioned:
            part_ok = True
            why = f"запрещены только {parts.lower()}; указанная часть ({labels}) не запрещена"
        else:
            if item.get("rule") != "not_single_component":
                return Level.WARNING, (f"Компонент «{name}» ({cat}): в БАД запрещены {parts.lower()} "
                                       f"({item.get('latin_source', '').strip()}). Уточните, какая часть растения используется. "
                                       f"{item['note']}")
            why = None
        if part_ok:
            return Level.INFO, f"«{name}»: {why}"
        if item.get("rule") == "not_single_component":
            n = getattr(self, "_actives", 0)
            if n >= 2:
                return Level.INFO, (f"«{name}» не допускается в однокомпонентных БАД; в продукте {n} активных компонентов — "
                                    f"требование выполнено")
            return Level.WARNING, (f"Компонент «{name}» не допускается в однокомпонентных БАД, а продукт, похоже, "
                                   f"однокомпонентный. Проверьте состав")
        part_txt = "" if whole else f" (запрещённые части: {parts.lower()})"
        return Level.CRITICAL, f"Компонент «{name}» ({cat}) запрещён для использования в БАД{part_txt}. {item['note']}"

    def _check_additives(self, ing: Ingredient, report: Report) -> None:
        """E-коды в составе сверяются с перечнем разрешённых добавок (ТР ТС 029/2012, прил. 2)."""
        db = load_db("additives")
        permitted, basis = db["permitted"], db["_meta"]["short_source"]
        text = normalize(ing.raw or ing.name)
        seen = set()
        for m in E_CODE_RE.finditer(text):
            num, letter = m.group(1), m.group(2) or ""
            code = f"E{num}{letter}"
            if code in seen:
                continue
            seen.add(code)
            excluded = db.get("excluded", {}).get(code)
            if excluded:                      # исключена из перечня разрешённых (Решение Совета ЕЭК № 84)
                log.debug("  пищевая добавка %s: ИСКЛЮЧЕНА (%s)", code, excluded["basis"])
                tr = db["_meta"].get("excluded_transition")
                if tr and "№ 84" in excluded["basis"] and datetime.date.today().isoformat() < tr["until"]:
                    until = ".".join(reversed(tr["until"].split("-")))
                    report.findings.append(Finding(
                        Level.WARNING, f"additive:{code}",
                        f"Пищевая добавка {code} ({excluded['name']}) {tr['message'].replace('{until}', until)}",
                        ingredient=ing.name, basis=tr["basis"]))
                else:
                    report.findings.append(Finding(
                        Level.CRITICAL, f"additive:{code}",
                        f"Пищевая добавка {code} ({excluded['name']}) {excluded['basis']} — применение не допускается",
                        ingredient=ing.name, basis=basis))
                continue
            variants = sorted(k for k in permitted if re.fullmatch(rf"E{num}[a-z]+", k))
            if not letter and code not in permitted and variants:
                # «E150» без буквы: E150a–E150d — разные добавки с разными условиями применения
                log.debug("  пищевая добавка %s: без буквенной части (%s)", code, ", ".join(variants))
                report.findings.append(Finding(
                    Level.WARNING, f"additive:{code}",
                    f"Пищевая добавка «{code}» указана без буквенной части: в перечне это разные добавки — "
                    f"{', '.join(f'{k} ({re.sub(r' *[(].*$', '', permitted[k])[:40]})' for k in variants[:5])}. "
                    "Укажите полный индекс: от него зависят условия применения и максимальный уровень",
                    ingredient=ing.name, basis=basis))
                continue
            ok = code in permitted or (not letter and any(k[1:].rstrip("abcdefghijklmnopqrstuvwxyz") == num for k in permitted)) \
                or (letter and f"E{num}" in permitted)
            log.debug("  пищевая добавка %s: %s", code, f"разрешена ({permitted.get(code) or permitted.get('E' + num, '')[:50]})" if ok else "НЕТ В ПЕРЕЧНЕ")
            if ok:
                if code in db["notes"]:
                    report.findings.append(Finding(Level.INFO, f"additive:{code}", f"Пищевая добавка {code}: {db['notes'][code]}",
                                                   ingredient=ing.name, basis=basis))
                self._check_additive_usage(code, num, ing, report)
                continue
            known = next((b["name"] for b in db["banned_names"] if b["code"] == code), None)
            report.findings.append(Finding(
                Level.CRITICAL, f"additive:{code}",
                f"Пищевая добавка {code}{f' ({known})' if known else ''} не входит в перечень разрешённых — применение не допускается",
                ingredient=ing.name, basis=basis))
        for b in db["banned_names"]:
            if b["code"] not in seen and any(re.search(r"(?<![а-яa-z])" + re.escape(normalize(n)) + r"(?![а-яa-z])", text) for n in b["names"]):
                log.debug("  запрещённая добавка по названию: %s (%s)", b["code"], b["name"])
                report.findings.append(Finding(
                    Level.CRITICAL, f"additive:{b['code']}",
                    f"Пищевая добавка {b['code']} ({b['name']}) не входит в перечень разрешённых — применение не допускается",
                    ingredient=ing.name, basis=basis))

    def _check_additive_usage(self, code: str, num: str, ing: Ingredient, report: Report) -> None:
        """Приложения 3–17 ТР ТС 029/2012: допускается ли добавка в БАД и с каким максимальным уровнем."""
        db = load_db("additives")
        u = db["usage"].get(code) or db["usage"].get(f"E{num}")
        if not u:
            return
        name = db["permitted"].get(code) or db["permitted"].get(f"E{num}", "")
        name = re.sub(r"\s*\(.*$", "", name)[:60]
        if not u["bad"] and not u["general"]:
            log.debug("  %s: в приложениях 3–17 нет строки для БАД (%s)", code, ", ".join(u["functions"]))
            report.findings.append(Finding(
                Level.WARNING, f"additive_not_for_bad:{code}",
                f"Пищевая добавка {code} ({name}) как {', '.join(u['functions'])} разрешена только в определённых видах "
                f"пищевой продукции; биологически активных добавок среди них нет",
                ingredient=ing.name, basis="ТР ТС 029/2012, прил. 3–17"))
            return
        levels = [b for b in u["bad"] if b["level"] and b["level"].lower() != "согласно тд"]
        limits = [(b, v) for b in levels for v in [_level_mg_per_kg(b["level"])] if v is not None]
        grp = next((g for g in load_db("additives").get("sum_groups", []) if code in g["codes"]), None)
        if grp:                                # «БОА - 400 мг/кг, БОТ - 400 мг/кг…» — общий предел группы
            levels = [{"category": "Биологически активные добавки к пище", "level": f"{_fmt(grp['limit'])} мг/кг", "annex": 4}]
            limits = [(levels[0], grp["limit"])]
        conc = self._additive_conc(code, ing, report)
        if conc is not None and limits and self._additive_level(code, name, conc, limits, ing, report):
            return
        if levels:
            text = "; ".join(f"{re.sub(r'^Биологически активные добавки к пище:?\s*', '', b['category'], flags=re.I) or 'БАД'} — "
                             f"{b['level']}" for b in levels[:3])
            report.findings.append(Finding(
                Level.INFO, f"additive_level:{code}",
                f"Пищевая добавка {code} ({name}) в БАД — не более: {text} (сверьте с рецептурой)",
                ingredient=ing.name, basis=f"ТР ТС 029/2012, прил. {levels[0]['annex']}"))

    def _additive_conc(self, code: str, ing: Ingredient, report: Report) -> float | None:
        """Уровень добавки на этикетке в мг/кг; мг/л — через плотность продукта (без неё — запрос плотности)."""
        c = _concentration(normalize(ing.raw or ing.name))
        if c is None:
            return None
        v, per = c
        if per == "кг":
            return v
        if self._density:
            log.debug("  %s: %s мг/л ÷ %s кг/л = %s мг/кг", code, v, self._density, v / self._density)
            return v / self._density
        report.findings.append(Finding(
            Level.WARNING, f"additive_unit:{code}",
            f"Пищевая добавка {code}: уровень указан как {_fmt(v)} мг/л, а предел ТР ТС 029 — в мг/кг. Для пересчёта нужна "
            f"плотность продукта (кг/л) — укажите её; без неё соответствие пределу не установлено",
            ingredient=ing.name, basis="ТР ТС 029/2012, прил. 3–17"))
        return None

    def _additive_level(self, code, name, conc, limits, ing, report) -> bool:
        """Сравнение с пределом своей категории БАД. Строка «витамины и минеральные вещества в форме сиропов и жевательных
        таблеток» — отдельная категория: применима только к такой форме и только при подтверждённом составе. True — замечание дано."""
        cat_of = lambda b: re.sub(r"^Биологически активные добавки к пище:?\s*[-–,]?\s*", "", b["category"], flags=re.I) or "БАД"
        rows = [(b, v, _category_forms(b["category"])) for b, v in limits]
        base = [(b, v) for b, v, f in rows if "syrup" not in f]
        syr = [(b, v) for b, v, f in rows if "syrup" in f and "syrup" in self._form]
        form = self._form - {"syrup"} or ({"liquid"} if "syrup" in self._form else set())
        fit = [(b, v) for b, v in base if form & _category_forms(b["category"])] or \
              [(b, v) for b, v in base if _category_forms(b["category"]) == {"any"}] or ([] if form else base)
        conc_txt = f"{_fmt(conc)} мг/кг"
        basis = lambda b: f"ТР ТС 029/2012, прил. {b['annex']}"
        if not fit and syr or syr and self._vitmin:
            fit = syr
            syr = []
        if not fit:
            return False
        lo_b, lo = min(fit, key=lambda x: x[1])
        hi_b, hi = max(fit, key=lambda x: x[1])
        where = lambda b: "для БАД" if cat_of(b) == "БАД" else f"для БАД ({cat_of(b)})"
        if conc <= lo + 1e-9:
            report.findings.append(Finding(
                Level.INFO, f"additive_level:{code}",
                f"Пищевая добавка {code} ({name}): на этикетке {conc_txt} — в пределах {where(lo_b)}: не более {lo_b['level']}",
                ingredient=ing.name, basis=basis(lo_b)))
            return True
        if conc <= hi + 1e-9:                # форма не определена: жидкие / твёрдые — разные пределы
            report.findings.append(Finding(
                Level.WARNING, f"additive_level:{code}",
                f"Пищевая добавка {code} ({name}): на этикетке {conc_txt}. Предел зависит от формы БАД: {cat_of(lo_b)} — "
                f"{lo_b['level']}, {cat_of(hi_b)} — {hi_b['level']}; форма продукта не определена — укажите её",
                ingredient=ing.name, basis=basis(hi_b)))
            return True
        s = next(((b, v) for b, v in syr if conc <= v + 1e-9), None)
        if s:
            report.findings.append(Finding(
                Level.WARNING, f"additive_level:{code}",
                f"Пищевая добавка {code} ({name}): на этикетке {conc_txt} — больше предела для БАД ({cat_of(hi_b)}: {hi_b['level']}). "
                f"До {s[0]['level']} допускается только в БАД — витаминах и минеральных веществах в форме сиропов и "
                f"жевательных таблеток: подтвердите, что продукт относится к этой категории",
                ingredient=ing.name, basis=basis(s[0])))
            return True
        report.findings.append(Finding(
            Level.WARNING, f"additive_level:{code}",
            f"Пищевая добавка {code} ({name}): на этикетке {conc_txt}, а {where(hi_b)} допускается не более {hi_b['level']}",
            ingredient=ing.name, basis=basis(hi_b)))
        return True

    def _check_additive_sums(self, product: Product, report: Report) -> None:
        """Добавки с общим пределом «по отдельности или в комбинации»: сумма долей от предела каждой — не более 1."""
        for g in load_db("additives").get("sum_groups", []):
            parts: dict[str, float] = {}         # одна добавка, названная в составе и в таблице, — одно поступление
            for ing in product.ingredients:
                t = normalize(ing.raw or ing.name)
                codes = sorted({f"E{m.group(1)}{m.group(2) or ''}" for m in E_CODE_RE.finditer(t)} & set(g["codes"]))
                c = _concentration(t)
                # «E320 и E321 — по 250 мг/кг (каждый)» — количество относится к каждой
                if c and (len(codes) == 1 or codes and _EACH_RE.search(t)):
                    v = c[0] if c[1] == "кг" else (c[0] / self._density if self._density else None)
                    for code in codes if v is not None else []:
                        parts[code] = max(parts.get(code, 0), v)
            if not parts:
                continue
            total = fsum(v / g["limit"] for v in parts.values())
            what = " + ".join(f"{c} {_fmt(v)} мг/кг" for c, v in parts.items())
            log.debug("  сумма долей %s: %s = %s", g["name"], what, round(total, 3))
            if total > 1 + 1e-9 and len(parts) > 1:    # одна добавка — уже сравнена со своим пределом
                report.findings.append(Finding(
                    Level.WARNING, "additive_sum", f"Пищевые добавки ({g['name']}): {what} — сумма долей от предела "
                    f"{_fmt(g['limit'])} мг/кг составляет {_share(total)}, больше 1", basis=g["basis"]))

    def _check_nutrient(self, ing: Ingredient, product: Product, report: Report) -> None:
        marker = extract_marker(ing)
        if marker:
            v = convert(ing.amount, ing.unit, marker) if ing.unit else None
            k = product.units_per_day if product.amounts_per_unit else 1
            top = v * k if v is not None else None
            up = marker.get("upper")
            over = top is not None and up is not None and top > up
            msg = (f"«{ing.name}» {_fmt(ing.amount)} {ing.unit or ''}: это масса экстракта, а не вещества «{marker['name']}» — "
                   "сколько его в экстракте, на этикетке не указано, доза не установлена")
            if top is None or up is None:
                msg += ". Укажите стандартизацию экстракта (содержание вещества), чтобы проверить его по нормам"
            elif over:
                msg += (f". Если экстракт — в основном это вещество, верхний допустимый уровень ({_fmt(up)} {marker['unit']}) может быть "
                        f"превышен: до {_fmt(top)} {marker['unit']}/сут. Укажите стандартизацию экстракта")
            else:
                msg += (f"; даже если весь экстракт — это вещество, {_fmt(top)} {marker['unit']}/сут не превышает верхний допустимый "
                        f"уровень ({_fmt(up)} {marker['unit']})")
            report.findings.append(Finding(Level.WARNING if over else Level.INFO, f"extract_marker:{marker['id']}", msg, ingredient=ing.name))
            return
        nutrient, alias = match_nutrient(ing.name)
        if nutrient is None:
            log.debug("  нет в справочнике нормируемых веществ")
            hint = partial_row_hint(ing.name) if ing.amount is not None else None
            if hint and not any(f.ingredient == ing.name for f in report.findings):
                amt = f"{_fmt(ing.amount)} {ing.unit or ''}".strip()
                report.findings.append(Finding(
                    Level.WARNING, "partial_row",
                    (f"Строка «{ing.name} {amt}» распознана не полностью — возможно, это «{hint[1]}». " if hint[0] == "cut" else
                     f"Строка с количеством {amt} распознана без названия вещества («{ing.name}»). ") +
                    "Сверьте с этикеткой и исправьте название на шаге «Текст»: иначе вещество не проверяется по нормам",
                    ingredient=ing.name))
            elif id(ing) in getattr(self, "_has_child", set()):
                log.debug("  в строке после него указано нормируемое вещество — проверяется оно")
            elif _group_member(ing.name):
                log.debug("  входит в норматив суммы «%s» — проверяется сумма", _group_member(ing.name)["id"])
            elif re.search(_RULES["carrier_pattern"], normalize(ing.name)):
                log.debug("  носитель / наполнитель — не нормируется")
            elif (ing.amount is not None and not any(f.ingredient == ing.name for f in report.findings)
                  and _NORM_NOT_SET_RE.search(normalize(f"{ing.name} {ing.raw or ''}"))):
                report.findings.append(Finding(
                    Level.INFO, "norm_not_set",
                    f"«{ing.name}»: на этикетке указано, что АУП не установлен — сверка с нормами не выполняется, допустимость количества "
                    "подтверждается СГР/экспертизой. Для БАВ растительного сырья без АУП — не более 50% разовой терапевтической дозы",
                    ingredient=ing.name, basis="Единые сан.-эпид. требования, гл. II, разд. 1, п. 55"))
            elif ing.amount is not None and not any(f.ingredient == ing.name for f in report.findings):
                report.findings.append(Finding(
                    Level.WARNING, "unknown_ingredient",
                    f"«{ing.name}» нет в справочнике нормируемых веществ — проверьте допустимость по СГР/экспертизе",
                    ingredient=ing.name))
            return
        log.debug("  нормируемое вещество: %s (синоним «%s»)", nutrient["id"], alias)
        if _additive_use(ing):
            log.debug("  пищевая добавка без количества — не источник «%s»: формы и ограничения не проверяются", nutrient["name"])
            return
        se = getattr(self, "_src", {}).get(id(ing))
        if se and se["role"] == "combo":
            log.debug("  сумма нескольких веществ одной строкой — к «%s» не прибавляется, каждое проверяется своей строкой", nutrient["name"])
            return
        aud = getattr(self, "_aud", {"kind": "adult"})
        self._check_form(nutrient, ing, report, aud)
        if (aud["kind"] == "sport" and nutrient.get("group") in _SPECIAL["sport_listed_groups"]
                and nutrient["id"] not in _SPECIAL["forms_sport"]):
            report.findings.append(Finding(
                Level.WARNING, f"sport_not_listed:{nutrient['id']}",
                f"«{ing.name}»: {nutrient['name']} нет в перечне веществ и их форм для специализированной пищевой продукции "
                f"для питания спортсменов (прил. 11). Основание для внесения уточните по СГР",
                ingredient=ing.name, basis="Единые сан.-эпид. требования, гл. II, разд. 1, прил. 11"))
        if aud["kind"] == "child" and aud["min_age"] < 14:    # «только витамины и минеральные вещества…» — для детей от 3 до 14 лет
            self._check_child_allowed(nutrient, ing, report, aud)
        if ing.amount is None or ing.unit is None:
            if nutrient["id"] in getattr(self, "_with_amount", set()):
                log.debug("  количество указано в другом месте состава — пропускаю")
                return
            if not nutrient.get("min_15", True):
                log.debug("  вспомогательное/пищевое вещество без количества — замечаний нет")
                return
            if _TECH_FUNCTION_RE.search(ing.name):
                log.debug("  указана технологическая функция (пищевая добавка) — не источник нутриента, замечаний нет")
                return
            report.findings.append(Finding(
                Level.INFO, "no_amount",
                f"Для «{ing.name}» ({nutrient['name']}) не указано количество — сверка с ВДУ не выполнялась",
                ingredient=ing.name))
            return
        value = convert(ing.amount, ing.unit, nutrient)
        if value is None:
            report.findings.append(Finding(
                Level.WARNING, "unit_mismatch",
                f"Не удалось перевести {_fmt(ing.amount)} {ing.unit} в {nutrient['unit']} для «{ing.name}»",
                ingredient=ing.name))
            return

        e = getattr(self, "_src", {}).get(id(ing)) or {"v": value, "lo": value, "hi": value, "salt": None, "role": "count", "n": nutrient}
        lo_v, hi_v = e["lo"], e["hi"]
        legal, other = self._pct_refs(nutrient)
        if ing.label_pct and legal:
            # основание для % — см. _pct_refs; для сверки числа с фото годится любое из оснований (и устаревшее)
            near = lambda x: min(max(x, lo_v), hi_v)      # ближайшее к x количество вещества (для соли — диапазон)
            expected = min((ing.label_pct / 100 * a for a, _ in legal + other), key=lambda x: abs(near(x) - x) / x)
            dev = abs(near(expected) - expected) / expected
            log.debug("  сверка с %% на этикетке: %g%% → ≈%g %s, распознано %g–%g (расхождение %.0f%%)",
                      ing.label_pct, expected, nutrient["unit"], lo_v, hi_v, dev * 100)
            if e["salt"] and e["salt"]["fraction"] and dev > OCR_CHECK_TOLERANCE and abs(value - expected) / expected <= 0.05:
                report.findings.append(Finding(
                    Level.WARNING, f"label_pct_salt:{nutrient['id']}",
                    f"«{ing.name}»: {ing.label_pct:g}% на этикетке посчитаны от массы соли ({_fmt(ing.amount)} {ing.unit}), "
                    f"а не от количества вещества «{nutrient['name']}» ({amount_range(lo_v, hi_v, nutrient['unit'], True)}). % нужно пересчитать",
                    ingredient=ing.name, basis=SALT_BASIS))
            elif dev > OCR_CHECK_TOLERANCE:
                # то же число у другой строки раздела — возможно, прочитана соседняя строка (аудит 17.12, D09)
                at = next((j for j, o in enumerate(product.ingredients) if o is ing), -1)
                twins = [(abs(j - at), o) for j, o in enumerate(product.ingredients)
                         if o is not ing and o.amount == ing.amount and o.unit == ing.unit and (o.block or 0) == (ing.block or 0)
                         and (find_nutrient(o.name) or {}).get("id") != nutrient["id"]]
                twin = min(twins, key=lambda x: x[0])[1] if twins else None
                report.findings.append(Finding(
                    Level.WARNING, f"amount_check:{nutrient['id']}",
                    f"«{ing.name}»: распознано {_fmt(ing.amount)} {ing.unit}, но указанные рядом {ing.label_pct:g}% АУП "
                    f"соответствуют ≈{_fmt(expected)} {nutrient['unit']}. Проверьте число на фото и исправьте текст"
                    + (f"; такое же число у строки «{twin.name}» — возможно, прочитана соседняя строка" if twin else "")
                    + _reread_note(ing),
                    ingredient=ing.name))
            elif lo_v == hi_v:
                self._check_label_pct(nutrient, ing, lo_v, legal, other, report)
        elif ing.label_pct == 0 and legal and lo_v == hi_v and lo_v > 0:   # «0%» у ненулевого количества
            self._check_label_pct(nutrient, ing, lo_v, legal, other, report)
        if e["role"] == "parent":
            if e["salt"]:
                self._check_salt_pair(nutrient, e, report)
            log.debug("  масса соли — в сумму идёт указанный пересчёт")
        elif e["role"] == "part":
            log.debug("  часть строки «%s» — уже входит в неё", e["pair"]["ing"].name)
        elif e["role"] == "total":
            log.debug("  итоговая строка — сверяется с суммой, а не прибавляется")
        elif e["role"] == "other":
            log.debug("  «другие» — часть итога группы вместе с её веществами, к самому веществу не прибавляется")

    # --- формы веществ и детские БАД ------------------------------------------
    def _check_form(self, nutrient, ing, report, aud) -> None:
        """Прил. 7 (взрослые) / прил. 9 (дети до 3 лет): соль минерального вещества должна быть из перечня."""
        under3 = aud["kind"] == "child" and aud["min_age"] < 3
        for rule in _SPECIAL["forms_not_allowed"]:
            if rule.get("audience") == "under3" and not under3:
                continue
            if rule["id"] == nutrient["id"] and re.search(rule["pattern"], normalize(ing.raw or ing.name)):
                report.findings.append(Finding(
                    Level.WARNING, f"form_not_allowed:{nutrient['id']}",
                    f"«{ing.name}»: этой формы вещества «{nutrient['name']}» нет в перечне форм для БАД"
                    f"{' для детей от 1,5 до 3 лет' if rule.get('audience') == 'under3' else ''}. "
                    f"Разрешены: {rule['allowed']}", ingredient=ing.name, basis=rule["basis"]))
                return
        if nutrient["id"] not in MINERALS_ALL or not re.search(r"[а-я]", normalize(ing.name)):
            return
        name_n = normalize(ing.name)
        if not (any(m in name_n for m in COMPOUND_MARKERS + ("углекисл", "лимоннокисл", "сернокисл", "хлорист"))
                or SALT_RE.search(name_n)):
            return
        under3 = aud["kind"] == "child" and aud["min_age"] < 3
        sport = aud["kind"] == "sport"
        table = _SPECIAL["forms_child_under3" if under3 else "forms_sport" if sport else "forms_adult"]
        entry = table.get(nutrient["id"])
        annex = "прил. 9" if under3 else "прил. 11" if sport else "прил. 7"
        if not entry:
            return
        ok = form_allowed(ing.name, entry["forms"])
        log.debug("  форма «%s» в %s: %s", ing.name, annex, "есть" if ok else "НЕТ")
        if not ok:
            report.findings.append(Finding(
                Level.WARNING, f"form_not_allowed:{nutrient['id']}",
                f"«{ing.name}»: эта форма вещества «{nutrient['name']}» не входит в перечень форм для БАД "
                f"{'для детей от 1,5 до 3 лет' if under3 else 'для спортсменов (СПП)' if sport else 'для взрослых'}. "
                f"Разрешены: {', '.join(entry['forms'][:6])}…",
                ingredient=ing.name, basis=f"Единые сан.-эпид. требования, гл. II, разд. 1, {annex}"))

    def _check_child_allowed(self, nutrient, ing, report, aud) -> None:
        """П. 55: в БАД для детей — только витамины и минеральные вещества (прил. 7/9), пищевые волокна, пробиотики, пребиотики."""
        excl = _SPECIAL["child_under3_bad_excluded"]
        if aud["min_age"] < 3 and nutrient["id"] in excl["ids"]:
            report.findings.append(Finding(
                Level.CRITICAL, f"child_under3_excluded:{nutrient['id']}",
                f"«{ing.name}»: {nutrient['name']} не допускается вносить в БАД для детей до 3 лет — строка прил. 9 со сноской <1> "
                f"разрешает это вещество только в других продуктах детского питания", ingredient=ing.name, basis=excl["basis"]))
            return
        table = _SPECIAL["forms_child_under3" if aud["min_age"] < 3 else "forms_adult"]
        if (nutrient["id"] in table or nutrient.get("group") in _SPECIAL["child_allowed_groups"]
                or nutrient["id"] in _SPECIAL["child_allowed_ids"]):
            return
        report.findings.append(Finding(
            Level.CRITICAL, f"child_not_allowed:{nutrient['id']}",
            f"«{ing.name}» ({nutrient['name']}): в БАД для детей допускаются только витамины и минеральные вещества "
            f"из перечня, пищевые волокна, пробиотики и пребиотики", ingredient=ing.name, basis=CHILD_BASIS))

    def _check_child_dose(self, nutrient, res, amount_str, ing, report, aud, res_lo=None) -> bool:
        """П. 55: доза для детей — доля потребности возрастной группы (МР 2.3.1.0253-21). True — предел применён."""
        found = self._child_norm(nutrient)
        if not found:
            return False
        nlo, nhi, group = found
        a, b = aud["min_age"], aud["max_age"]
        lim = _SPECIAL["child_limits"]
        pct_lim = lim["under3_pct"] if a < 3 else (100 if nutrient["id"] in lim["pct_100"] else lim["pct_other"])
        lo_lim, hi_lim = nlo * pct_lim / 100, nhi * pct_lim / 100
        log.debug("  дети %s–%s лет: потребность %s–%s %s (группа %s), предел %s%% = %s–%s", _fmt(a), _fmt(b), nlo, nhi,
                  nutrient["unit"], group, pct_lim, lo_lim, hi_lim)
        low = (res_lo or res).daily_amount
        unit = nutrient["unit"]
        ages = group.replace('m', '').replace('f', '')
        who = {"m": " (мальчики)", "f": " (девочки)"}.get(aud.get("sex"), "")
        lim_txt = _fmt(lo_lim) if lo_lim == hi_lim else f"{_fmt(lo_lim)}–{_fmt(hi_lim)}"
        head = f"{nutrient['name']}: {amount_str} — для детей {ages} лет{who} допускается не более {pct_lim}% суточной потребности ({lim_txt} {unit})"
        for r in (res, res_lo):          # таблица норм и выгрузки — с тем же пределом, что и замечание
            if r is not None:
                r.upper, r.upper_min = hi_lim, (lo_lim if lo_lim < hi_lim else None)
                r.adequate_max = nhi if nhi > nlo else None
                r.limit_note = f"детям {ages} лет{who}: {pct_lim}% потребности ({lim_txt} {unit})"
        if low > hi_lim:
            report.findings.append(Finding(
                Level.CRITICAL, f"child_over:{nutrient['id']}", f"{head}; превышено {times(low / hi_lim)}. {OVER_FIX}",
                ingredient=ing.name, basis=CHILD_BASIS))
        elif res.daily_amount > lo_lim:
            why = ("количество зависит от формы соли" if low <= lo_lim < res.daily_amount and lo_lim == hi_lim else
                   "потребность по МР 2.3.1.0253-21 указана диапазоном или различается для мальчиков и девочек — "
                   "уточните целевую группу на этикетке")
            report.findings.append(Finding(
                Level.WARNING, f"child_over_possible:{nutrient['id']}", f"{head}; может быть превышено — {why}",
                ingredient=ing.name, basis=CHILD_BASIS))
        elif not (nutrient.get("min_15") and 100 * res.daily_amount / nlo < 15):     # мало — см. _low_content
            report.findings.append(Finding(
                Level.OK, f"within:{nutrient['id']}",
                f"{nutrient['name']}: {amount_str} — {pct_range(res)}% потребности детей {ages} лет{who}"
                f"{f' ({_fmt(nlo)}–{_fmt(nhi)} {unit})' if nhi > nlo else ''}; "
                f"не превышает {pct_lim}% ({lim_txt} {unit})", ingredient=ing.name, basis=CHILD_BASIS))
        return True

    def _check_child_plant(self, ing, report) -> None:
        """Растительное сырьё в детских БАД: до 3 лет — только укроп, фенхель, ромашка; 3–14 лет — только прил. 10."""
        text = normalize(ing.raw or ing.name)
        listed = [p for p in _SPECIAL["plants_children"] if _plant_word(p["ru"].split()[0]).search(text) or
                  (p["latin"] and re.search(r"(?<![a-z])" + re.escape(normalize(p["latin"]).split()[0]), text))]
        if not (_PLANT_WORDS.search(text) or listed) or find_nutrient(ing.name):
            return
        under3 = self._aud["min_age"] < 3
        if under3:
            ok = any(re.search(r"(?<![а-яa-z])" + re.escape(_stem(w)), text) for w in _SPECIAL["plants_under3"])
        else:
            ok = bool(listed)
            allowed = set().union(*(parts_in(normalize(p["parts"])) for p in listed)) if listed else set()
            mentioned = parts_in(text)
            if ok and allowed and mentioned and not (mentioned & allowed):
                # «Анис (корни)»: в прил. 10 для аниса — только плоды
                log.debug("  растительное сырьё для детей: часть растения не та (%s, а в прил. 10 — %s)", sorted(mentioned), sorted(allowed))
                report.findings.append(Finding(
                    Level.WARNING, "child_plant",
                    f"«{ing.name}»: в БАД для детей от 3 до 14 лет из этого растения допускается только "
                    f"{', '.join(p['parts'] for p in listed)} (прил. 10), а в составе указана другая часть "
                    f"({', '.join(_PART_LABELS[k] for k in sorted(mentioned))})",
                    ingredient=ing.name, basis="Единые сан.-эпид. требования, гл. II, разд. 1, п. 55, прил. 10"))
                return
        log.debug("  растительное сырьё для детей: %s", "разрешено" if ok else "НЕТ в перечне")
        if not ok:
            report.findings.append(Finding(
                Level.WARNING, "child_plant",
                f"«{ing.name}»: в БАД для детей {'до 3 лет из растений допускаются только укроп, фенхель и ромашка' if under3 else 'от 3 до 14 лет допускается только растительное сырьё из прил. 10 (анис, алтей, ромашка, шиповник и др.)'}",
                ingredient=ing.name, basis="Единые сан.-эпид. требования, гл. II, разд. 1, п. 55, прил. 10"))

    def _check_dose_within(self, nutrient, res, amount_str, upper, ing, report, basis) -> None:
        """Доза не выше ВДУ: проверить ВДУ для мужчин/женщин и требование «не менее 15% АУП»."""
        warned = False
        by_sex = nutrient.get("upper_by_sex")
        if by_sex and nutrient.get("upper_min") is not None:     # пол не указан — в таблице оба предела
            low_who, high_who = min(by_sex, key=by_sex.get), max(by_sex, key=by_sex.get)
            res.upper_min = by_sex[low_who]
            res.limit_note = f"ВДУ для {low_who} — {_fmt(by_sex[low_who])} {nutrient['unit']}, для {high_who} — {_fmt(by_sex[high_who])} {nutrient['unit']}"
        if by_sex and nutrient.get("upper_min") is not None and res.daily_amount > nutrient["upper_min"]:
            report.findings.append(Finding(
                Level.WARNING, f"over_upper_sex:{nutrient['id']}",
                f"{nutrient['name']}: {amount_str} — превышает ВДУ для {low_who} ({_fmt(by_sex[low_who])} {nutrient['unit']}) "
                f"{times(res.daily_amount / by_sex[low_who])}; ВДУ для {high_who} ({_fmt(by_sex[high_who])} {nutrient['unit']}) "
                f"не превышен. Продукт допустим только для {high_who}",
                ingredient=ing.name, basis=basis))
            warned = True
        if nutrient.get("adequate") and res.pct_adequate < 15:
            self._low_content(nutrient, res, amount_str, ing, report)
            return
        self._low_possible(nutrient, res, amount_str, ing, report)
        if not warned:
            over_adequate = (f", выше суточной потребности {times(res.ratio_adequate)}"
                             if res.ratio_adequate >= 1.05 else "")
            report.findings.append(Finding(
                Level.OK, f"within:{nutrient['id']}",
                f"{nutrient['name']}: {amount_str} — "
                f"{f'{pct_range(res)}% АУП' if nutrient.get('adequate') else 'АУП не установлен'}{over_adequate}; "
                f"не превышает ВДУ {upper} ({pct_range(res, 'upper')}% ВДУ)",
                ingredient=ing.name, basis=basis))

    def _low_possible(self, nutrient, res, amount_str, ing, report) -> None:
        """Наибольшее возможное количество ≥ 15% АУП, а наименьшее — ниже: требование может быть не выполнено."""
        if nutrient.get("min_15") and nutrient.get("adequate") and 0 <= 100 * res.low / nutrient["adequate"] < 15 <= res.pct_adequate:
            # наименьшее 0 — доля вещества в соли неизвестна (хелат, «аминокислотный комплекс»): содержание тоже может быть мало
            when = "доля вещества в соли неизвестна — содержание может быть" if res.low <= 0 else "при наименьшей доле вещества в соли содержание"
            report.findings.append(Finding(
                Level.INFO, f"low_possible:{nutrient['id']}",
                f"{nutrient['name']}: {amount_str} — {pct_range(res)}% АУП: {when} "
                f"ниже 15% АУП ({_fmt(nutrient['adequate'] * 0.15)} {nutrient['unit']}). Уточните форму соли "
                "и укажите количество вещества",
                ingredient=ing.name, basis=MIN15_BASIS))

    def _low_content(self, nutrient, res, amount_str, ing, report) -> None:
        if nutrient.get("min_15"):
            report.findings.append(Finding(
                Level.WARNING, f"low_content:{nutrient['id']}",
                f"{nutrient['name']}: {amount_str} — {pct_range(res)}% АУП. Содержание биологически активного "
                f"вещества в суточной дозе БАД должно быть не менее 15% АУП ({_fmt(nutrient['adequate'] * 0.15)} {nutrient['unit']})",
                ingredient=ing.name, basis=MIN15_BASIS))
        else:
            report.findings.append(Finding(
                Level.INFO, f"low:{nutrient['id']}",
                f"{nutrient['name']}: {amount_str} — {pct_range(res)}% адекватного уровня (<15%); "
                f"заявлять продукт «источником» этого вещества нельзя",
                ingredient=ing.name, basis="ТР ТС 022/2011, ст. 4.10, п. 3, прил. 5 («источник» — не менее 15% суточной потребности)"))

    def _check_scope_doses(self, product: Product, report: Report) -> None:
        """Вещества из области применения («источника ментола и лимонена») без количества в составе — доза не проверена
        (аудит 17.12, D04; как checkScopeDoses в engine.js)."""
        if not product.label_text:
            return
        have = {n["id"] for ing in product.ingredients if ing.amount is not None for n in [find_nutrient(ing.name)] if n}
        for n, piece in _scope_nutrients(product.label_text):
            if n["id"] in have:
                continue
            log.debug("Область применения называет «%s» (%s), а количества в составе нет", piece, n["id"])
            report.findings.append(Finding(
                Level.WARNING, f"scope_no_dose:{n['id']}",
                f"В области применения указано «источника {piece}», но количество вещества «{n['name']}» в составе не найдено — "
                "доза не проверена. Проверьте, распознана ли таблица содержания, и укажите количество"))

    def _check_full_text(self, product: Product, report: Report) -> None:
        """Ищет запрещённые компоненты в тексте этикетки, если их нет в списке состава."""
        if not product.label_text:
            return
        already = {f.code for f in report.findings}
        text = normalize(product.label_text)
        for item, _, strong in _prohibited_patterns():
            code = f"prohibited:{item['id']}"
            if code in already or item.get("rule") or item.get("severity") == "info":
                continue
            hit = next((m for p in strong for m in [p.search(text)] if m), None)
            if not hit or any(normalize(e) in text for e in item.get("exceptions", [])):
                continue
            log.debug("Запрещённый компонент упомянут в тексте этикетки: %s («%s»)", item["id"], hit.group(0))
            whole = _item_parts(item["id"])[0]
            report.findings.append(Finding(
                Level.CRITICAL if whole else Level.WARNING, code,
                f"В тексте этикетки упомянут «{hit.group(0)}» ({'/'.join(item['names'][:2])}) — {item['note']}",
                basis=item["basis"]))

    # --- маркировка ---------------------------------------------------------
    def _check_label(self, label: str, report: Report, product: Product | None = None) -> None:
        product = product or Product(label_text=label)
        text = normalize(label)
        letters = re.findall(r"[^\W\d_]", text)
        if len(letters) >= 40 and sum("а" <= c <= "я" for c in letters) / len(letters) < 0.3:
            report.findings.append(Finding(
                Level.WARNING, "label_not_russian",
                "Маркировка не на русском языке. Для обращения в РФ информация на этикетке "
                "должна быть на русском языке (допускается наклейка-перевод)",
                basis=_RULES["label_not_russian_basis"]))
        sport = getattr(self, "_aud", {}).get("kind") == "sport"
        # список требований к этикетке (rules.json → label_check): ✓ / ✗ / ? с основанием и исправлением
        items = _label_checker().check(label, product, getattr(self, "_aud", {"kind": "adult"}), skip=SPORT_SKIP if sport else ())
        report.label_checks = items
        for it in items:
            log.debug("Этикетка %s: %s%s", it["id"], it["status"], f" («{it['evidence']}»)" if it["evidence"] else "")
            if it["status"] == "fail":
                report.findings.append(Finding(Level.WARNING, it["id"], it["message"], basis=it["basis"]))
            elif it["status"] == "manual" and it["id"] == "bav_amounts":   # назначение вещества не установлено (E306)
                report.findings.append(Finding(Level.WARNING, "ingredient_role", it["message"], basis=it["basis"]))
            elif it["status"] in ("advice", "info"):
                report.findings.append(Finding(Level.INFO, it["id"], it["message"], basis=it["basis"]))
        unp_text = [it for it in items if it.get("unproven") == "text"]
        unp_sides = [it for it in items if it.get("unproven") == "sides"]
        if unp_text:
            report.findings.append(Finding(Level.INFO, "text_partial",
                f"Текст этикетки прочитан не полностью ({text_partial(product)}): отсутствие надписей не доказано — "
                f"{'; '.join(it['title'] for it in unp_text)}. Переснимите этикетку целиком (весь текст в кадре) и проверьте заново."))
        if unp_sides:
            report.findings.append(Finding(Level.INFO, "pkg_coverage",
                f"Сняты не все стороны упаковки (нет фото: {', '.join(pkg_missing_sides(product))}): отсутствие не доказано — "
                f"{'; '.join(it['title'] for it in unp_sides)}. Сфотографируйте остальные стороны или проверьте упаковку."))
        # БАД: для биологически активных компонентов — % от суточной потребности
        actives = [n for n in report.nutrients if (find_nutrient(n.ingredient) or {}).get("min_15")]
        if actives:
            pct_rule = _RULES["label_pct"]
            hit = re.search(pct_rule["pattern"], text)
            log.debug("Маркировка label_pct: %s", f"есть («{hit.group(0)[:40]}»)" if hit else "НЕ НАЙДЕНО")
            if not hit:
                report.findings.append(Finding(Level.WARNING, "label_pct", pct_rule["message"], basis=pct_rule["basis"]))
                self._pct_not_done(items, pct_rule["message"])
            else:
                # % указан у одних веществ и не указан у других — нужен у каждого (ТР ТС 022, ст. 4.9, п. 10)
                rows = [(i, find_nutrient(i.name)) for i in product.ingredients if i.amount is not None]
                rows = [(i, n) for i, n in rows if n and n.get("min_15")]
                # в таблице «Вещество | Содержание | % от …» процент бывает без знака «%» («83») — он тоже указан
                in_table = [_table_pct(label, i.name) for i, n in rows]
                has = {n["id"] for (i, n), tp in zip(rows, in_table) if i.label_pct is not None or tp is True}
                lack = list(dict.fromkeys(n["name"] for i, n in rows if n["id"] not in has))
                empty_col = any(tp is False for tp in in_table)      # колонка процентов есть, а у вещества пустая
                if lack and (has or empty_col):
                    msg = (f"% от суточной потребности указан не у всех веществ — нет у: {', '.join(lack)}" if has else
                           f"% от суточной потребности: колонка в таблице есть, а значения не указаны — нет у: {', '.join(lack)}")
                    report.findings.append(Finding(Level.WARNING, "label_pct", msg, basis=pct_rule["basis"]))
                    self._pct_not_done(items, msg)
        if sport and not re.search(r"длительн\w* (применения|приема|курса)|продолжительн\w* (применения|приема|курса)|курс", text):
            report.findings.append(Finding(Level.WARNING, "label_sport_duration",
                                           "Не указаны условия и длительность применения", basis="ТР ТС 027/2012, ст. 7, п. 9"))
        self._check_sgr(label, report)
        for p in MEDICAL_CLAIMS:
            m = re.search(p, text)
            if m:
                log.debug("Лечебное заявление: «%s» (шаблон %s)", m.group(0), p)
                report.findings.append(Finding(
                    Level.CRITICAL, "medical_claim",
                    f"Недопустимое заявление лечебных свойств: «{m.group(0)}». "
                    f"БАД не может позиционироваться как лекарственное средство",
                    basis=_RULES["medical_claims_basis"]))

    def _check_sgr(self, label: str, report: Report) -> None:
        numbers = sgr.find_sgr(label)
        log.debug("СГР: найдено номеров %d%s", len(numbers), "".join(f"; {n.raw}" for n in numbers))
        if not numbers:
            bad = sgr.has_malformed_sgr(label)
            if bad:
                report.findings.append(Finding(
                    Level.WARNING, "sgr_malformed",
                    f"Номер СГР «{bad}» не соответствует формату RU.77.99.11.003.R.000000.01.24",
                    basis="ТР ТС 021/2011, ст. 24; форма свидетельства — Решение Коллегии ЕЭК от 30.06.2017 № 80 (с 01.06.2019, вместо формы из Решения Комиссии ТС № 299)"))
            return
        for n in numbers:
            problems = n.problems()
            country = sgr.COUNTRIES.get(n.country, n.country)
            if n.candidate:
                report.findings.append(Finding(
                    Level.WARNING, "sgr_candidate",
                    f"Номер СГР напечатан как «{n.printed}» — без точки перед литерой. Вероятный номер {n.raw} "
                    f"({country}, {n.month:02d}.{n.year}); цифры не изменены. Номер считается найденным только после подтверждения "
                    f"в Едином реестре ЕАЭС: {sgr.REGISTRY_URL}",
                    basis="ТР ТС 021/2011, ст. 24"))
            elif problems:
                report.findings.append(Finding(
                    Level.WARNING, "sgr_suspicious",
                    f"СГР {n.raw} ({country}, {n.month:02d}.{n.year}): " + "; ".join(problems),
                    basis="ТР ТС 021/2011, ст. 24"))
            else:
                report.findings.append(Finding(
                    Level.INFO, "sgr_found",
                    f"СГР {n.raw} ({country}, выдано {n.month:02d}.{n.year}) — формат корректен. "
                    f"Действительность сверьте в Едином реестре ЕАЭС: {sgr.REGISTRY_URL}",
                    basis="ТР ТС 021/2011, ст. 24"))


@lru_cache(maxsize=None)
def _label_checker() -> LabelChecker:
    return LabelChecker(_RULES, match_nutrient, _TECH_FUNCTION_RE)


def analyze(product: Product) -> Report:
    return Analyzer().analyze(product)
