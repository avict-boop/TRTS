"""Проверка состава и маркировки БАД на соответствие требованиям РФ/ЕАЭС."""
from __future__ import annotations

import dataclasses
import json
import logging
import re
from functools import lru_cache
from pathlib import Path

from .models import Finding, Ingredient, Level, NutrientResult, Product, Report, pct, round_half_up, times
from .parser import normalize, split_top_level
from . import sgr
from .labelcheck import LabelChecker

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
# E-код в составе; не «витамин E 150 мг» и не «E 15 мг»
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
        return f"{round_half_up(x / 10 ** e, 1):g}×10^{e}"
    s = f"{round_half_up(x, 3):.3f}" if x < 10 else f"{round_half_up(x, 1):.1f}"
    return s.rstrip("0").rstrip(".")


_SPECIAL = load_db("special")
_NOT_SOURCE = re.compile(_SPECIAL["salt_not_source"])
_SALTS = [(s, re.compile(s["pattern"])) for s in _SPECIAL["salts"]]
SALT_BASIS = ("Единые сан.-эпид. требования (Решение Комиссии ТС № 299), гл. II, разд. 1, п. 55 и прил. 5 — нормы для самого "
              "вещества; прил. 7 — формы; доля вещества в соли — расчёт по химической формуле")
SALT_TOLERANCE = 0.15     # расхождение «соль ↔ пересчёт на этикетке» сверх диапазона доли (округление на этикетке)
_FORM_SYN = _SPECIAL["form_synonyms"]
_FORM_STOP = set(_SPECIAL["form_stopwords"])
_PLANT_WORDS = re.compile(r"(?<![а-яa-z])(экстракт|трав|корн|корен|лист|плод|цвет|семен|кора|коры|ягод|extract|herb|root|leaf|fruit|seed|flower|bark)")
_CHILD_WORD = re.compile(r"(?<![а-яa-z])(дет(ям|ей|ский|ская|ское|ских)|ребен|подрост)")
_CHILD_NEG = re.compile(r"противопоказ|не рекоменд|не предназначен|не применять|не давать|кроме|хран|недоступн|берег|от детей")
_AGE_FROM = re.compile(r"(?<![а-я])(?:с|от|старше)\s*(\d+(?:[.,]\d+)?)\s*(?:до\s*\d+\s*)?(лет|года|год|мес)")
_AGE_TO = re.compile(r"до\s*(\d+)\s*(лет|года|год)")
CHILD_GROUPS = {"1-2": (1, 3), "3-6": (3, 7), "7-10": (7, 11), "11-14m": (11, 15), "11-14f": (11, 15)}
CHILD_BASIS = "Единые сан.-эпид. требования, гл. II, разд. 1, п. 55; МР 2.3.1.0253-21, табл. 21"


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


def is_elemental(ing: Ingredient) -> bool:
    """Количество указано для самого вещества: «в пересчете на магний», «элементарный», «as», «в т.ч.»."""
    t = normalize(ing.raw or ing.name) + " " + normalize(ing.name)
    return any(m in t for m in ELEMENTAL_MARKERS)


def salt_info(nutrient: dict, ing: Ingredient) -> dict | None:
    """Указана масса соли, а не вещества? → запись из special.json["salts"] (fraction: [от, до] или None — неизвестна).

    Соль — если её название стоит в самом названии компонента («Магния цитрат», «Magnesium citrate»,
    «Пиридоксина гидрохлорид»). Если название начинается с вещества, а соль в скобках («Цинк (оксид цинка)»,
    «Витамин B6 (пиридоксина гидрохлорид)»), или есть «в пересчете на…», количество — для самого вещества."""
    if is_elemental(ing):
        return None
    outer = outer_name(ing.name)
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


def detect_audience(label: str) -> dict:
    """Для кого продукт: взрослые, дети (возраст из рекомендаций) или СПП для спортсменов (ТР ТС 027/2012)."""
    text = normalize(label or "")
    if re.search(_SPECIAL["sport_phrase"], text) and not re.search(r"биологически активн\w* добавк", text):
        return {"kind": "sport", "evidence": re.search(_SPECIAL["sport_phrase"], text).group(0)}
    for sent in (normalize(x) for x in re.split(r"[.;\n]", label or "")):   # делим до нормализации: она убирает переносы
        if _CHILD_WORD.search(sent) and not _CHILD_NEG.search(sent):
            a, b = _AGE_FROM.search(sent), _AGE_TO.search(sent)
            age = float(a.group(1).replace(",", ".")) / (12 if a and a.group(2).startswith("мес") else 1) if a else None
            if age is not None and age >= 14:
                break
            return {"kind": "child", "min_age": age if age is not None else 3.0, "age_assumed": age is None,
                    "max_age": float(b.group(1)) if b else 14.0, "evidence": sent.strip()[:120]}
    return {"kind": "adult"}


class Analyzer:
    def analyze(self, product: Product) -> Report:
        report = Report(product=product)
        log.debug("Анализ «%s»: %d компонентов, %g приёмов/сут, количества %s; текст этикетки %d символов",
                  product.name, len(product.ingredients), product.units_per_day,
                  "на 1 приём" if product.amounts_per_unit else "на сутки", len(product.label_text or ""))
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
        self._actives = sum(1 for i in product.ingredients if i.amount is not None
                            or (find_nutrient(i.name) or {}).get("min_15")
                            or any(p.search(t) for t in [normalize(i.raw or i.name)] for _, pats, _ in _prohibited_patterns() for p in pats))
        log.debug("Активных компонентов: %d", self._actives)
        self._aud = product.audience or detect_audience(product.label_text)
        log.debug("Аудитория: %s", self._aud)
        if self._aud["kind"] == "child":
            a = self._aud
            report.findings.append(Finding(
                Level.INFO, "audience_child",
                f"Продукт для детей ({'с ' + _fmt(a['min_age']) + ' лет' if not a.get('age_assumed') else 'возраст не указан — проверка как для детей с 3 лет'}"
                f"): применены требования к БАД для детей («{a['evidence'][:60]}»)", basis=CHILD_BASIS))
        elif self._aud["kind"] == "sport":
            report.findings.append(Finding(
                Level.INFO, "audience_sport",
                "Специализированная пищевая продукция для питания спортсменов: применены нормы Прил. 5 для СПП "
                "и требования ТР ТС 027/2012", basis="ТР ТС 027/2012, ст. 7"))
        self._src = self._sources(product.ingredients)
        self._groups: dict[str, dict] = {}
        self._pct_basis: dict[tuple, list] = {}
        for ing in product.ingredients:
            log.debug("Компонент «%s» (%s %s)", ing.name, "—" if ing.amount is None else f"{ing.amount:g}", ing.unit or "")
            self._check_prohibited(ing, report)
            self._check_additives(ing, report)
            if self._aud["kind"] == "child":
                self._check_child_plant(ing, report)
            self._check_nutrient(ing, product, report)
        for g in self._groups.values():
            self._check_dose(g, product, report)
        self._report_pct_basis(report)

        self._check_full_text(product, report)
        if product.label_text:
            self._check_label(product.label_text, report, product)
        else:
            report.findings.append(Finding(Level.INFO, "label_missing",
                                           "Текст этикетки не передан — проверка маркировки не выполнялась"))
        log.debug("Итог: %s (нарушений %d, предупреждений %d, инфо %d, ok %d)", report.verdict,
                  report.count(Level.CRITICAL), report.count(Level.WARNING), report.count(Level.INFO),
                  report.count(Level.OK))
        return report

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
        """Строка — уточнение предыдущей: «(в пересчете на магний 80 мг)», «(куркуминоиды 475 мг)», «в т.ч. магний 80 мг»."""
        return normalize(ing.name).startswith("(") or is_elemental(ing)

    def _sources(self, ings: list[Ingredient]) -> dict:
        """Количество каждого вещества на приём: [от, до] с учётом доли в соли; роли строк:
        count — входит в сумму; parent — масса соли, рядом указан пересчёт; same — та же соль, что и пересчёт в другом
        месте состава; dup — повтор той же строки (перечень и таблица)."""
        src, by_i = {}, []
        for i, ing in enumerate(ings):
            n = find_nutrient(ing.name)
            v = convert(ing.amount, ing.unit, n) if n and ing.amount is not None and ing.unit else None
            if v is None:
                by_i.append(None)
                continue
            s = salt_info(n, ing)
            f = s["fraction"] if s else [1.0, 1.0]
            e = {"i": i, "ing": ing, "n": n, "v": v, "salt": s, "lo": v * f[0] if f else 0.0, "hi": v * f[1] if f else v,
                 "role": "count", "pair": None, "label": ing.name.strip(" (")}
            src[id(ing)] = e
            by_i.append(e)
        es = [e for e in by_i if e]
        # пересчёт сразу после соли: «Магния цитрат 500 мг (в пересчете на магний 80 мг)»
        for a in es:
            b = by_i[a["i"] + 1] if a["i"] + 1 < len(by_i) else None
            if a["salt"] and b and not b["salt"] and b["n"]["id"] == a["n"]["id"] and self._child_row(b["ing"]):
                a["role"], a["pair"] = "parent", b
                b["label"] = a["ing"].name     # в сумме: «Магния цитрат 50 мг», а не «(в пересчете на магний 50 мг»
        # пересчёт в другом месте (соль в перечне, вещество в таблице): тот же магний, если число в пределах доли
        # (не если у вещества в скобках названа другая соль: «Магний (бисглицинат) 450 мг» — отдельный источник)
        for a in es:
            if a["salt"] and a["role"] == "count":
                for b in es:
                    if (b is not a and not b["salt"] and b["role"] == "count" and b["n"]["id"] == a["n"]["id"]
                            and _named_salt(b["n"], b["ing"]) in (None, a["salt"])
                            and a["lo"] * (1 - SALT_TOLERANCE) <= b["v"] <= a["hi"] * (1 + SALT_TOLERANCE)):
                        a["role"], a["pair"] = "same", b
                        break
        # повтор: то же количество того же вещества (перечень и таблица «Пищевая ценность»)
        for k, a in enumerate(es):
            for b in es[:k]:
                if (a["role"] == "count" and b["role"] == "count" and a["n"]["id"] == b["n"]["id"]
                        and abs(a["lo"] - b["lo"]) <= 0.01 * max(a["hi"], b["hi"]) and abs(a["hi"] - b["hi"]) <= 0.01 * max(a["hi"], b["hi"])):
                    a["role"], a["pair"] = "dup", b
                    break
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
            a, b = aud["min_age"], aud["max_age"]
            groups = ["1-2"] if a < 3 else [g for g, (lo, hi) in CHILD_GROUPS.items() if lo < b and hi > a]
            child = [(norms[g], "basis_child") for g in groups if g in norms]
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
        report.findings.append(Finding(
            Level.WARNING, f"label_pct_mismatch:{nutrient['id']}",
            f"{nutrient['name']}: на этикетке {_fmt(p)}%, а {_fmt(ing.amount)} {ing.unit} — это {round_half_up(real):g}% "
            f"{what} ({_fmt(ref)} {unit}). % нужно пересчитать",
            ingredient=ing.name, basis=mm[key]))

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

    def _check_salt(self, nutrient, ing, e, report) -> None:
        """Масса соли вместо массы вещества: пересчитать по доле; если рядом указан пересчёт — сверить."""
        s, unit, name = e["salt"], nutrient["unit"], nutrient["name"]
        mass = f"{_fmt(ing.amount)} {ing.unit}"
        if e["role"] in ("parent", "same"):
            b = e["pair"]
            log.debug("  масса соли; количество вещества указано: «%s» %s %s", b["ing"].name, _fmt(b["v"]), unit)
            if s["fraction"] and not (e["lo"] * (1 - SALT_TOLERANCE) <= b["v"] <= e["hi"] * (1 + SALT_TOLERANCE)):
                report.findings.append(Finding(
                    Level.WARNING, f"salt_check:{nutrient['id']}",
                    f"«{ing.name}» {mass}: в такой массе соли ({s['name']}, доля вещества {salt_share(s)}) — "
                    f"{amount_range(e['lo'], e['hi'], unit, True)} вещества «{name}», а на этикетке указано {_fmt(b['v'])} {unit}. "
                    "Проверьте расчёт на этикетке",
                    ingredient=ing.name, basis=SALT_BASIS))
            return
        if e["role"] == "dup":
            return
        if s["fraction"]:
            msg = (f"«{ing.name}» {mass} — масса соли, а не вещества «{name}». Вещества в ней "
                   f"{amount_range(e['lo'], e['hi'], unit, True)} (доля {salt_share(s)} по формуле"
                   f"{', зависит от содержания воды в соли' if s['fraction'][0] != s['fraction'][1] else ''}); "
                   "нормы установлены для самого вещества, дозы проверены по расчёту. "
                   f"Укажите на этикетке количество вещества («{name} … {unit}» или «в пересчёте на …»)")
        else:
            msg = (f"«{ing.name}» {mass}: похоже, указана масса соединения, а не вещества «{name}»; доля вещества "
                   "в этой форме не постоянна. Нормы установлены для самого вещества — укажите его количество. "
                   "До уточнения превышение оценено по массе соединения как наибольшему возможному значению")
        report.findings.append(Finding(Level.WARNING, "compound_mass", msg, ingredient=ing.name, basis=SALT_BASIS))

    def _check_dose(self, g: dict, product: Product, report: Report) -> None:
        """Сумма вещества из всех источников за сутки → ВДУ, 15% АУП, нормы для детей."""
        nutrient, items = g["n"], g["items"]
        k = product.units_per_day if product.amounts_per_unit else 1
        lo, hi = sum(e["lo"] for e in items) * k, sum(e["hi"] for e in items) * k
        approx = any(e["salt"] for e in items)
        unit = nutrient["unit"]
        if len(items) == 1:
            ing = items[0]["ing"]
        else:
            ing = Ingredient(name=" + ".join(e["ing"].name for e in items))
        log.debug("%s: %s/сут%s; АУП %s, ВДУ %s", nutrient["name"], amount_range(lo, hi, unit, approx),
                  f" (источников: {len(items)})" if len(items) > 1 else "", nutrient["adequate"], nutrient["upper"])
        res = NutrientResult(nutrient["id"], nutrient["name"], ing.name, hi, unit, nutrient["adequate"], nutrient["upper"])
        res_lo = NutrientResult(nutrient["id"], nutrient["name"], ing.name, lo, unit, nutrient["adequate"], nutrient["upper"])
        report.nutrients.append(res)
        basis = load_db("nutrients")["_meta"]["short_source"]
        amount_str = amount_range(lo, hi, unit, approx) + "/сут"
        if len(items) > 1:
            amount_str += " (сумма: " + " + ".join(
                f"{e['label']} {amount_range(e['lo'] * k, e['hi'] * k, unit, bool(e['salt']))}" for e in items) + ")"
        aud = getattr(self, "_aud", {"kind": "adult"})
        if aud["kind"] == "child":
            self._check_child_dose(nutrient, res, amount_str, ing, report, aud, res_lo)
        if nutrient.get("sport_only") and aud["kind"] == "sport":
            log.debug("  только для СПП для спортсменов — продукт и есть СПП для спортсменов")
        elif nutrient.get("sport_only"):
            report.findings.append(Finding(
                Level.WARNING, f"sport_only:{nutrient['id']}",
                f"{nutrient['name']}: по Приложению 5 допускается только в специализированной пищевой продукции "
                f"для питания спортсменов, а не в БАД общего назначения",
                ingredient=ing.name, basis=basis))
        if nutrient["upper"] is None:
            if nutrient.get("adequate") and res.pct_adequate < 15 and nutrient.get("min_15"):
                self._low_content(nutrient, res, amount_str, ing, report)
                return
            over_adequate = (f", выше суточной потребности {times(res.ratio_adequate)}"
                             if res.ratio_adequate >= 1.05 else "")
            report.findings.append(Finding(
                Level.INFO, f"no_upper:{nutrient['id']}",
                f"{nutrient['name']}: {amount_str} — {pct(res.pct_adequate)}% АУП{over_adequate}; "
                f"верхний допустимый уровень в справочнике не установлен — превышение не оценивалось",
                ingredient=ing.name, basis=basis))
            return
        upper = f"{_fmt(nutrient['upper'])} {unit}"
        if lo > nutrient["upper"]:
            extra = (f"; суточная потребность ({_fmt(nutrient['adequate'])} {unit}) "
                     f"превышена {times(res_lo.ratio_adequate)}")
            report.findings.append(Finding(
                Level.CRITICAL, f"over_upper:{nutrient['id']}",
                f"{nutrient['name']}: {amount_str} — верхний допустимый уровень ({upper}) "
                f"превышен {times(res_lo.ratio_upper)}{extra}",
                ingredient=ing.name, basis=basis))
        elif hi > nutrient["upper"]:
            report.findings.append(Finding(
                Level.WARNING, f"over_upper_possible:{nutrient['id']}",
                f"{nutrient['name']}: {amount_str} — верхний допустимый уровень ({upper}) может быть превышен: "
                f"количество вещества зависит от формы соли. Уточните форму соли и укажите количество вещества",
                ingredient=ing.name, basis=basis))
        else:
            self._check_dose_within(nutrient, res, amount_str, upper, ing, report, basis)

    # --- состав -------------------------------------------------------------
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
        whole, banned, allowed = _item_parts(item["id"])
        mentioned = parts_in(text)
        log.debug("    части: запрещено всё=%s, запрещены %s, кроме %s; в составе указаны %s",
                  whole, sorted(banned), sorted(allowed), sorted(mentioned))
        labels = ", ".join(_PART_LABELS[k] for k in sorted(mentioned)) if mentioned else ""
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
                report.findings.append(Finding(
                    Level.CRITICAL, f"additive:{code}",
                    f"Пищевая добавка {code} ({excluded['name']}) {excluded['basis']} — применение не допускается",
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
        if levels:
            text = "; ".join(f"{re.sub(r'^Биологически активные добавки к пище:?\s*', '', b['category'], flags=re.I) or 'БАД'} — "
                             f"{b['level']}" for b in levels[:3])
            report.findings.append(Finding(
                Level.INFO, f"additive_level:{code}",
                f"Пищевая добавка {code} ({name}) в БАД — не более: {text} (сверьте с рецептурой)",
                ingredient=ing.name, basis=f"ТР ТС 029/2012, прил. {levels[0]['annex']}"))

    def _check_nutrient(self, ing: Ingredient, product: Product, report: Report) -> None:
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
            elif ing.amount is not None and not any(f.ingredient == ing.name for f in report.findings):
                report.findings.append(Finding(
                    Level.INFO, "unknown_ingredient",
                    f"«{ing.name}» нет в справочнике нормируемых веществ — проверьте допустимость по СГР/экспертизе",
                    ingredient=ing.name))
            return
        log.debug("  нормируемое вещество: %s (синоним «%s»)", nutrient["id"], alias)
        aud = getattr(self, "_aud", {"kind": "adult"})
        if aud["kind"] == "sport" and nutrient.get("upper_sport"):
            log.debug("  СПП для спортсменов: ВДУ %s вместо %s", nutrient["upper_sport"], nutrient["upper"])
            nutrient = {**nutrient, "upper": nutrient["upper_sport"], "upper_min": None, "upper_by_sex": None}
        self._check_form(nutrient, ing, report, aud)
        if aud["kind"] == "child":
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
                report.findings.append(Finding(
                    Level.WARNING, f"amount_check:{nutrient['id']}",
                    f"«{ing.name}»: распознано {_fmt(ing.amount)} {ing.unit}, но указанные рядом {ing.label_pct:g}% АУП "
                    f"соответствуют ≈{_fmt(expected)} {nutrient['unit']}. Проверьте число на фото и исправьте текст",
                    ingredient=ing.name))
            elif lo_v == hi_v:
                self._check_label_pct(nutrient, ing, lo_v, legal, other, report)
        if e["salt"]:
            self._check_salt(nutrient, ing, e, report)
        if e["role"] != "count":
            log.debug("  %s", {"parent": "масса соли — в сумму идёт указанный пересчёт",
                               "same": f"та же соль, что и «{e['pair']['ing'].name if e['pair'] else ''}» — не суммируется",
                               "dup": "повтор того же количества — не суммируется"}[e["role"]])
            return
        g = self._groups.setdefault(nutrient["id"], {"n": nutrient, "items": []})
        g["items"].append(e)

    # --- формы веществ и детские БАД ------------------------------------------
    def _check_form(self, nutrient, ing, report, aud) -> None:
        """Прил. 7 (взрослые) / прил. 9 (дети до 3 лет): соль минерального вещества должна быть из перечня."""
        if nutrient["id"] not in MINERALS_ALL or not re.search(r"[а-я]", normalize(ing.name)):
            return
        name_n = normalize(ing.name)
        if not (any(m in name_n for m in COMPOUND_MARKERS + ("углекисл", "лимоннокисл", "сернокисл", "хлорист"))
                or SALT_RE.search(name_n)):
            return
        under3 = aud["kind"] == "child" and aud["min_age"] < 3
        table = _SPECIAL["forms_child_under3" if under3 else "forms_adult"]
        entry = table.get(nutrient["id"])
        annex = "прил. 9" if under3 else "прил. 7"
        if not entry:
            return
        ok = form_allowed(ing.name, entry["forms"])
        log.debug("  форма «%s» в %s: %s", ing.name, annex, "есть" if ok else "НЕТ")
        if not ok:
            report.findings.append(Finding(
                Level.WARNING, f"form_not_allowed:{nutrient['id']}",
                f"«{ing.name}»: эта форма вещества «{nutrient['name']}» не входит в перечень форм для БАД "
                f"{'для детей от 1,5 до 3 лет' if under3 else 'для взрослых'}. Разрешены: {', '.join(entry['forms'][:6])}…",
                ingredient=ing.name, basis=f"Единые сан.-эпид. требования, гл. II, разд. 1, {annex}"))

    def _check_child_allowed(self, nutrient, ing, report, aud) -> None:
        """П. 55: в БАД для детей — только витамины и минеральные вещества (прил. 7/9), пищевые волокна, пробиотики, пребиотики."""
        table = _SPECIAL["forms_child_under3" if aud["min_age"] < 3 else "forms_adult"]
        if (nutrient["id"] in table or nutrient.get("group") in _SPECIAL["child_allowed_groups"]
                or nutrient["id"] in _SPECIAL["child_allowed_ids"]):
            return
        report.findings.append(Finding(
            Level.CRITICAL, f"child_not_allowed:{nutrient['id']}",
            f"«{ing.name}» ({nutrient['name']}): в БАД для детей допускаются только витамины и минеральные вещества "
            f"из перечня, пищевые волокна, пробиотики и пребиотики", ingredient=ing.name, basis=CHILD_BASIS))

    def _check_child_dose(self, nutrient, res, amount_str, ing, report, aud, res_lo=None) -> None:
        norms = _SPECIAL["child_norms"].get(nutrient["id"])
        if not norms:
            return
        a, b = aud["min_age"], aud["max_age"]
        groups = ["1-2"] if a < 3 else [g for g, (lo, hi) in CHILD_GROUPS.items() if lo < b and hi > a]
        vals = [(norms[g], g) for g in groups if g in norms]
        if not vals:
            return
        norm, group = min(vals)
        lim = _SPECIAL["child_limits"]
        pct_lim = lim["under3_pct"] if a < 3 else (100 if nutrient["id"] in lim["pct_100"] else lim["pct_other"])
        limit = norm * pct_lim / 100
        log.debug("  дети %s–%s лет: потребность %s %s (группа %s), предел %s%% = %s", _fmt(a), _fmt(b), norm,
                  nutrient["unit"], group, pct_lim, limit)
        low = (res_lo or res).daily_amount
        ages = group.replace('m', '').replace('f', '')
        if low > limit:
            report.findings.append(Finding(
                Level.CRITICAL, f"child_over:{nutrient['id']}",
                f"{nutrient['name']}: {amount_str} — для детей {ages} лет допускается не более "
                f"{pct_lim}% суточной потребности ({_fmt(limit)} {nutrient['unit']}); превышено {times(low / limit)}",
                ingredient=ing.name, basis=CHILD_BASIS))
        elif res.daily_amount > limit:
            report.findings.append(Finding(
                Level.WARNING, f"child_over_possible:{nutrient['id']}",
                f"{nutrient['name']}: {amount_str} — для детей {ages} лет допускается не более {pct_lim}% суточной "
                f"потребности ({_fmt(limit)} {nutrient['unit']}); может быть превышено — количество зависит от формы соли",
                ingredient=ing.name, basis=CHILD_BASIS))

    def _check_child_plant(self, ing, report) -> None:
        """Растительное сырьё в детских БАД: до 3 лет — только укроп, фенхель, ромашка; 3–14 лет — только прил. 10."""
        text = normalize(ing.raw or ing.name)
        listed = [p for p in _SPECIAL["plants_children"] if _ru_pattern(p["ru"].split()[0]).search(text) or
                  (p["latin"] and re.search(r"(?<![a-z])" + re.escape(normalize(p["latin"]).split()[0]), text))]
        if not (_PLANT_WORDS.search(text) or listed) or find_nutrient(ing.name):
            return
        under3 = self._aud["min_age"] < 3
        if under3:
            ok = any(re.search(r"(?<![а-яa-z])" + re.escape(_stem(w)), text) for w in _SPECIAL["plants_under3"])
        else:
            ok = bool(listed)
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
        if by_sex and nutrient.get("upper_min") is not None and res.daily_amount > nutrient["upper_min"]:
            low_who = min(by_sex, key=by_sex.get)
            high_who = max(by_sex, key=by_sex.get)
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
        if not warned:
            over_adequate = (f", выше суточной потребности {times(res.ratio_adequate)}"
                             if res.ratio_adequate >= 1.05 else "")
            report.findings.append(Finding(
                Level.OK, f"within:{nutrient['id']}",
                f"{nutrient['name']}: {amount_str} — "
                f"{f'{pct(res.pct_adequate)}% АУП' if nutrient.get('adequate') else 'АУП не установлен'}{over_adequate}; "
                f"не превышает ВДУ {upper} ({pct(res.pct_upper)}% ВДУ)",
                ingredient=ing.name, basis=basis))

    def _low_content(self, nutrient, res, amount_str, ing, report) -> None:
        if nutrient.get("min_15"):
            report.findings.append(Finding(
                Level.WARNING, f"low_content:{nutrient['id']}",
                f"{nutrient['name']}: {amount_str} — {pct(res.pct_adequate)}% АУП. Содержание биологически активного "
                f"вещества в суточной дозе БАД должно быть не менее 15% АУП ({_fmt(nutrient['adequate'] * 0.15)} {nutrient['unit']})",
                ingredient=ing.name, basis=MIN15_BASIS))
        else:
            report.findings.append(Finding(
                Level.INFO, f"low:{nutrient['id']}",
                f"{nutrient['name']}: {amount_str} — {pct(res.pct_adequate)}% адекватного уровня (<15%); "
                f"заявлять продукт «источником» этого вещества нельзя",
                ingredient=ing.name, basis="ТР ТС 022/2011, ст. 4.10, п. 3, прил. 5 («источник» — не менее 15% суточной потребности)"))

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
            elif it["status"] in ("advice", "info"):
                report.findings.append(Finding(Level.INFO, it["id"], it["message"], basis=it["basis"]))
        # БАД: для биологически активных компонентов — % от суточной потребности
        actives = [n for n in report.nutrients if (find_nutrient(n.ingredient) or {}).get("min_15")]
        if actives:
            pct_rule = _RULES["label_pct"]
            hit = re.search(pct_rule["pattern"], text)
            log.debug("Маркировка label_pct: %s", f"есть («{hit.group(0)[:40]}»)" if hit else "НЕ НАЙДЕНО")
            if not hit:
                report.findings.append(Finding(Level.WARNING, "label_pct", pct_rule["message"], basis=pct_rule["basis"]))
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
            if problems:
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
