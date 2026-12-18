"""Разбор состава БАД из текста или JSON."""
from __future__ import annotations

import json
import logging
import re
import unicodedata
from pathlib import Path

from .models import Ingredient, Product

log = logging.getLogger("bad_checker.parser")

# Единицы → каноническое обозначение
UNIT_ALIASES = {
    "мг": "мг", "mg": "мг", "㎎": "мг",
    "мкг": "мкг", "mcg": "мкг", "µg": "мкг", "μg": "мкг", "ug": "мкг", "㎍": "мкг",
    "г": "г", "гр": "г", "g": "г",
    "ме": "МЕ", "iu": "МЕ", "me": "МЕ", "ui": "МЕ", "i.e.": "МЕ", "ie": "МЕ",
    "кое": "КОЕ", "cfu": "КОЕ",
    "毫克": "мг", "微克": "мкг", "克": "г", "国际单位": "МЕ",
}

_UNIT_RE = "|".join(sorted((re.escape(u) for u in UNIT_ALIASES), key=len, reverse=True))
AMOUNT_RE = re.compile(
    rf"(?P<num>(?<![^\W\d_])(?<![\d.,])\d{{1,3}}(?:[ \u00a0\u202f]\d{{3}})+(?:[.,]\d+)?|(?<!\d)\d+(?:[.,]\d+)*(?:\s*[x×х]\s*10\^?\d+)?)\s*(?P<unit>{_UNIT_RE})\.?(?![а-яa-z])"
    r"(?!\s*/\s*(?:кг|л|дм|kg|l)(?![а-яa-z])|\s*/\s*100\s*(?:г|мл|g|ml)(?![а-яa-z]))",   # «2000 мг/кг», «160 мг/л» — концентрация, а не количество
    re.IGNORECASE,
)


_LATIN_ACCENTED_RE = re.compile(r"[\u00c0-\u024f\u1e00-\u1eff]")
# дроби и лигатуры: «½» не должно превращаться в «1», «ﬁ» — в «f»; «…» и «№» остаются как есть
_COMPAT = {"½": "1/2", "¼": "1/4", "¾": "3/4", "⅓": "1/3", "⅔": "2/3", "ﬀ": "ff", "ﬁ": "fi", "ﬂ": "fl", "ﬃ": "ffi", "ﬄ": "ffl", "ß": "ss"}
_COMPAT_RE = re.compile("[" + "".join(_COMPAT) + "]")


def _strip_latin_accents(text: str) -> str:
    """é → e, ä → a, ß → ss, ½ → 1/2; кириллицу (й) и прочие символы не трогает."""
    def one(m):
        d = unicodedata.normalize("NFKD", m.group(0))
        return d[0] if len(d) > 1 and d[0].isascii() else m.group(0)
    return _COMPAT_RE.sub(lambda m: _COMPAT[m.group(0)], _LATIN_ACCENTED_RE.sub(one, text))


def normalize(text: str) -> str:
    # Турецкие İ/ı приводим к обычной i (OCR их тоже часто путает)
    text = text.replace("İ", "i").replace("I\u0307", "i").lower().replace("ı", "i").replace("\u0307", "")
    text = _strip_latin_accents(text.replace("ё", "е"))
    text = text.replace("–", "-").replace("—", "-")
    return re.sub(r"\s+", " ", text).strip()


LATIN_UNITS = {"mg", "mcg", "µg", "μg", "ug", "g", "iu", "ui", "ie", "i.e.", "cfu", "㎎", "㎍"}


def _to_float(num: str, unit: str = "") -> float:
    num = re.sub(r"[ \u00a0\u202f]", "", num)
    # «1,000 IU» на иностранных этикетках — разделитель тысяч, а не десятичная запятая
    if unit.lower() in LATIN_UNITS and re.fullmatch(r"\d{1,3}(,\d{3})+", num):
        num = num.replace(",", "")
    num = num.replace(",", ".")
    m = re.match(r"([\d.]+)[x×х]10\^?(\d+)", num)
    if m:
        return float(m.group(1)) * 10 ** int(m.group(2))
    m = re.match(r"\d*\.?\d*", num)       # как parseFloat в engine.js: «02.05.2024» → 2.05
    return float(m.group(0)) if m and m.group(0) not in ("", ".") else float("nan")


_SUPERSCRIPT = str.maketrans("⁰¹²³⁴⁵⁶⁷⁸⁹", "0123456789")
_BIG_NUMBER_RE = re.compile(r"(?<!\d)(\d+(?:[.,]\d+)?)\s*(млрд|миллиард\w*|billion|bn|млн|миллион\w*|million)\.?\s*(?=(?:кое|cfu)\b)",
                            re.IGNORECASE)


def normalize_amounts(text: str) -> str:
    """«5×10⁹ КОЕ» и «5 млрд КОЕ» → «5×10^9 КОЕ» (для пробиотиков)."""
    text = re.sub(r"10([⁰¹²³⁴⁵⁶⁷⁸⁹]+)", lambda m: "10^" + m.group(1).translate(_SUPERSCRIPT), text)
    def big(m):
        power = 9 if m.group(2).lower().startswith(("млрд", "миллиард", "billion", "bn")) else 6
        return f"{m.group(1)} x 10^{power} "
    return _BIG_NUMBER_RE.sub(big, text)


# «Магний 100–900 мг», «Магний от 100 до 900 мг» — нижняя граница диапазона стоит перед количеством, это не часть названия
_RANGE_TAIL = re.compile(r"(?:^|(?<=\s))(?:от\s*)?(\d+(?:[.,]\d+)?)\s*(?:[-–—]|до)\s*$", re.IGNORECASE)
# «Магний -100 мг» — минус вплотную к числу (а «Магний - 100 мг» — разделитель)
_NEG_TAIL = re.compile(r"(?:^|(?<=\s))[-−]$")


def _amount_prefix(prefix: str, amount: float) -> tuple[str, float | None, bool]:
    """Текст перед количеством → (он же без нижней границы диапазона или минуса, нижняя граница, был ли минус)."""
    m = _RANGE_TAIL.search(prefix)
    if m and not prefix[:m.start()].rstrip().endswith("№"):
        lo = _to_float(m.group(1))
        if lo < amount:
            return prefix[:m.start()], lo, False
    if _NEG_TAIL.search(prefix):
        return prefix[:-1], None, True
    return prefix, None, False


def parse_ingredient(raw: str) -> Ingredient | None:
    raw = normalize_amounts(raw).strip(" \t.;,")
    if not raw:
        return None
    m = AMOUNT_RE.search(raw)
    if not m:
        return Ingredient(name=raw, raw=raw)
    amount = _to_float(m.group("num"), m.group("unit"))
    prefix, lo, neg = _amount_prefix(raw[: m.start()], amount)
    name = prefix.strip(" -:–—(\t")
    if not name:  # количество в начале строки: «500 мг магния цитрата»
        name = raw[m.end():].strip(" -:–—)\t")
    unit = UNIT_ALIASES[m.group("unit").lower()]
    return Ingredient(name=name, amount=amount, unit=unit, raw=raw, amount_min=lo, negative=neg)


_NAME_JUNK_LEAD = re.compile(r"^(?:[\s|*'\"‘’“”`~^°•·_\-–—:;,.\]\[{}<>!]+|\d+(?:[.,]\d+)?\s*%\s*[*^]*)+")
_NAME_JUNK_TAIL = re.compile(r"[\s|*'\"‘’“”`~^°•·_\-–—:;,(\[{<!\]}]+$")
_NAME_LONE_DIGIT = re.compile(r"^\d\s+(?=[A-ZА-ЯЁ])")  # «1 Магний» — рамка таблицы, распознанная как цифра


# ячейка таблицы о норме, а не название: «АУП не установлен», «% от АУП**» (аудит 17.12, D04; как NORM_CELL в engine.js)
_NORM_CELL_RE = re.compile(r"^\s*(?:\d+(?:[.,]\d+)?\s*%\s*)?(?:от\s+)?(?:ауп|русп|нфп|рсп|вду)(?:\s+не\s+(?:установлен|определ)\S*)?[\s*]*$",
                           re.IGNORECASE)


_INCL_TAIL_RE = re.compile(r",\s*в\s+(?:том\s+числе|т\.\s?ч\.?)\s*:?\s*(?:\||\d)", re.IGNORECASE)


def _last_sentence(name: str) -> str:
    """Текст склеен в одну строку: в название попал хвост предыдущей ячейки — «52². Другие омега-3» → «Другие омега-3»."""
    depth, cut = 0, -1
    for i, ch in enumerate(name):
        if ch in "([":
            depth += 1
        elif ch in ")]":
            depth = max(0, depth - 1)
        # одиночная буква перед точкой («витамин B.») — не конец предложения; буква — \p{L} как в JS («²» — не буква)
        elif ch == "." and depth == 0 and not (i >= 1 and name[i - 1].isalpha() and (i == 1 or not name[i - 2].isalpha())):
            m = re.match(r"\s+(?=[А-ЯЁA-Z])", name[i + 1:])
            if m:
                cut = i + 1 + m.end()
    return name[cut:] if cut > 0 and len(name) - cut >= 3 else name


_IN_HEAD_RE = re.compile(r"(?:^|[.!?]\s+)состав(?:\s+[^.:;,]{1,40})?\s*:\s*(?=\S)", re.I)


def _first_sentence(name: str) -> str:
    """Компонент без количества в склеенном в одну строку тексте: «экстракт токоферола. При употреблении БАД…» —
    компонент — первая фраза, дальше начинается следующий раздел (у строки с количеством — наоборот, _last_sentence)."""
    depth = 0
    for i, ch in enumerate(name):
        if ch in "([":
            depth += 1
        elif ch in ")]":
            depth = max(0, depth - 1)
        elif (ch == "." and depth == 0 and not (i >= 1 and name[i - 1].isalpha() and (i == 1 or not name[i - 2].isalpha()))
              and re.match(r"\s+[А-ЯЁA-Z]", name[i + 1:])):
            return name[:i] if len(name[:i].strip()) >= 3 else name
    return name


def clean_name(name: str) -> str:
    """Убрать мусор таблиц и OCR вокруг названия: «| 400% *|| Астаксантин |» → «Астаксантин».

    Если есть границы ячеек «|», название — последняя непустая ячейка.
    """
    if "|" in name:
        cells = [c for c in name.split("|") if c.strip(" \t*%.,;:_-") and not _NORM_CELL_RE.match(c)]
        name = cells[-1] if cells else ""
    name = _NAME_JUNK_TAIL.sub("", _NAME_JUNK_LEAD.sub("", _last_sentence(name.replace("|", " "))))
    name = _NAME_LONE_DIGIT.sub("", name)
    return re.sub(r"\s+", " ", name).strip()


# «25 мг ТЭ 50 мг ТЭ» — «ТЭ», «РЭ», «НЭ», «ДФЭ» уточняют единицу, это не название вещества
_UNIT_QUALIFIER_RE = re.compile(r"(\d\s*(?:мг|мкг|г))\s*(?:α-?|альфа-?)?(?:тэ|рэ|нэ|дфэ)(?![^\W\d_])", re.I)


def _tidy_table(result: list[Ingredient]) -> None:
    """Таблица содержания (раздел ≥ 1): шапка столбцов и сноски без количества — не компоненты; строка из одного количества
    без названия сразу после строки с той же единицей — второй столбец этой строки (как tidyTable в engine.js)."""
    from .analyzer import find_nutrient
    for k in range(len(result) - 1, -1, -1):
        i = result[k]
        if i.block and i.amount is None and not find_nutrient(i.name):
            log.debug("  строка таблицы без количества и вещества пропущена: «%s»", i.name[:60])
            del result[k]
    k = 1
    while k < len(result):
        i, p = result[k], result[k - 1]
        letters = lambda s: any(c.isalpha() for c in s)
        if (i.block and i.amount is not None and not letters(i.name) and p.block == i.block and p.amount is not None
                and p.unit == i.unit and letters(p.name)):
            log.debug("  «%s» — второй столбец строки «%s», не отдельный компонент", i.raw, p.name)
            del result[k]
            continue
        k += 1


def split_segment(segment: str) -> list[Ingredient]:
    """Один фрагмент → один или несколько компонентов.

    В таблицах «в две колонки» в одной строке бывает несколько пар «название количество»:
    «Мио-инозитол 2000 мг 400% * Астаксантин 1 мг 50% *».
    Второе количество без названия («15 мкг (600 МЕ)») считается альтернативной записью и пропускается.
    """
    segment = _UNIT_QUALIFIER_RE.sub(r"\1", normalize_amounts(segment)).strip(" \t.;,")
    matches = list(AMOUNT_RE.finditer(segment))
    if not matches:
        # без количества: после заголовка «Состав:» внутри фразы — компонент, иначе — первая фраза (как в engine.js)
        h = _IN_HEAD_RE.search(segment)
        segment = segment[h.end():] if h else _first_sentence(segment)
    if len(matches) <= 1:
        ing = parse_ingredient(segment)
        if ing:
            ing.name = clean_name(ing.name) or ing.name
            if not ing.name.strip(" \t.;,|*") or _NORM_CELL_RE.match(ing.name.replace("|", " ")):
                return []
            if matches:
                ing.label_pct = _pct_after(segment, matches[0].end())
        return [ing] if ing else []
    out: list[Ingredient] = []
    prev = 0
    for m in matches:
        amount = _to_float(m.group("num"), m.group("unit"))
        prefix, lo, neg = _amount_prefix(segment[prev:m.start()], amount)
        name = clean_name(prefix)
        prev = m.end()
        if not name:
            log.debug("  пропущено количество без названия «%s» (альтернативная запись)", m.group(0))
            continue
        unit = UNIT_ALIASES[m.group("unit").lower()]
        out.append(Ingredient(name=name, amount=amount, unit=unit, raw=f"{name} {m.group(0)}",
                              label_pct=_pct_after(segment, m.end()), amount_min=lo, negative=neg))
    log.debug("  строка таблицы разделена на %d компонент(а): %s", len(out), " | ".join(i.raw for i in out))
    return out


_PCT_AFTER_RE = re.compile(r"^[\s|*]*(?:(?:α-?)?(?:ТЭ|НЭ|РЭ|ДФЭ|ФЭ|TE|NE|RE|DFE|RAE)\.?[\s|*]*)?(?:\([^)]{0,20}\)[\s|*]*)?\(?\s*(\d{1,4}(?:[.,]\d+)?)\s*%")


def _pct_after(segment: str, pos: int) -> float | None:
    """«% от АУП» сразу после количества: «100 мг 25% *» → 25; «12 мг ТЭ | 80%», «15 мкг (600 МЕ) | 150%» тоже."""
    m = _PCT_AFTER_RE.match(segment[pos:pos + 40])
    return float(m.group(1).replace(",", ".")) if m else None


_LIST_SPLIT_RE = re.compile(r";|,(?!\d)(?![^();]*\))")


def _list_with_last_amount(part: str) -> bool:
    """Перечень через запятую, где количество (одно) — только у последнего компонента или его нет вовсе:
    «сахар, подсластитель E955, витамин C — 60 мг» → три компонента."""
    if _INCL_TAIL_RE.search(part):     # «ПНЖК Омега-3, в том числе | 320 мг» — итоговая строка, не перечень (D08)
        return False
    pieces = split_top_level(part)
    amounts = [bool(AMOUNT_RE.search(normalize_amounts(x))) for x in pieces]
    return len(pieces) > 1 and sum(amounts) <= 1 and not any(amounts[:-1])


def split_top_level(text: str) -> list[str]:
    """Перечень через запятую → части по запятым вне скобок (с учётом вложенных) и не внутри «1,5»."""
    parts, cur, depth = [], [], 0
    for i, ch in enumerate(text):
        if ch in "([":
            depth += 1
        elif ch in ")]":
            depth = max(0, depth - 1)
        if ch == "," and depth == 0 and not (i + 1 < len(text) and text[i + 1].isdigit() and i and text[i - 1].isdigit()):
            parts.append("".join(cur)); cur = []
        else:
            cur.append(ch)
    parts.append("".join(cur))
    return [p for p in (x.strip() for x in parts) if p]


def join_hyphenated(text: str) -> str:
    """Склеить переносы слов: «колекальци-\nферол» → «колекальциферол»."""
    return re.sub(r"([а-яёa-z])[-‐]\s*\n\s*(?=[а-яёa-z])", r"\1", text)


_WRAP_NAME_RE = re.compile(r"[А-ЯЁA-Z](?:[^\W\d_]|[\s-]){2,40}")
_WRAP_CLOSED_RE = re.compile(r"^(\([^()\d|]*\))\s*(?:\|\s*)?(\d.*)$")
_WRAP_OPEN_RE = re.compile(r"^(\([^()\d|]*?)\s*(?:\|\s*)?(\d.*)$")
_WRAP_CLOSE_RE = re.compile(r"^[^()\d:]{1,40}\)$")


def join_wrapped_names(lines: list[str]) -> list[str]:
    """Название строки таблицы, перенесённое на несколько строк макета (аудит 17.12, D07), как joinWrappedNames в engine.js:
    «Флаволигнаны» / «(в пересчете   50 мг   100 мг» / «на силибин)» → «Флаволигнаны (в пересчете на силибин) 50 мг 100 мг»."""
    out: list[str] = []
    i = 0
    while i < len(lines):
        a = lines[i].strip()
        b = lines[i + 1].strip() if i + 1 < len(lines) else ""
        if _WRAP_NAME_RE.fullmatch(a) and b.startswith("("):
            closed, opened = _WRAP_CLOSED_RE.match(b), _WRAP_OPEN_RE.match(b)
            if closed:
                out.append(f"{a} {closed.group(1)} {closed.group(2)}")
                log.debug("  перенос названия: «%s» + «%s»", a, closed.group(1))
                i += 2
                continue
            if opened:
                c = lines[i + 2].strip() if i + 2 < len(lines) else ""
                close = c if _WRAP_CLOSE_RE.match(c) else None
                out.append(f"{a} {opened.group(1)}{' ' + close if close else ')'} {opened.group(2)}")
                log.debug("  перенос названия: «%s» + «%s%s»", a, opened.group(1), " " + close if close else "")
                i += 3 if close else 2
                continue
        out.append(lines[i])
        i += 1
    return out


def parse_composition_text(text: str) -> list[Ingredient]:
    """Разбить текст состава на компоненты.

    * Если состав записан списком через «;» (как на российских этикетках), строки списка склеиваются
      до первой строки, оканчивающейся точкой, и делятся только по «;» — переносы строк названия не ломают.
      Из строк после списка (таблица «Состав содержимого…») берутся только пары «название количество».
    * Иначе каждый компонент — отдельная строка или часть строки через «;».
    """
    chunks = [c for c in re.split(r"(?=состав\s+\d+\s+[^\W\d_]+(?:\s+[^\W\d_]+)?\s*:?\s*\|\s*масса\s*\|)", text, flags=re.I) if c]
    if len(chunks) > 1:
        rows, offset = [], 0
        for chunk in chunks:
            part = parse_composition_text(chunk)
            for item in part:
                item.block += offset
                rows.append(item)
            offset = max((x.block + 1 for x in rows), default=offset)
        return rows
    text = join_hyphenated(text)
    orig = join_wrapped_names(text.splitlines())
    lines = [_COMPOSITION_HEAD_RE.sub("", l, count=1) for l in orig]
    result: list[Ingredient] = []
    block = 0

    def new_block():
        nonlocal block
        if any(i.block == block for i in result):
            block += 1

    def add(ings):
        for ing in ings:
            ing.block = block
            result.append(ing)

    if text.count(";") >= 3:
        end = next((i for i, l in enumerate(lines)
                    if l.rstrip().endswith(".") and ";" in " ".join(lines[: i + 1])), None)
        if end is None:
            end = max(i for i, l in enumerate(lines) if ";" in l)
        region, rest = " ".join(lines[: end + 1]), lines[end + 1:]
        log.debug("Состав списком через «;»: строки 1–%d склеены, %d строк после списка", end + 1, len(rest))
        # Делим по «;» и по запятым вне скобок (не «1,5»): OCR часто путает «;» и «,»
        for part in _LIST_SPLIT_RE.split(region):
            add(split_segment(part))
        new_block()                              # строки после перечня — таблица содержания: другой раздел
        for r, line in enumerate(rest):
            if _PORTION_HEAD_RE.match(orig[end + 1 + r]):
                new_block()
                continue
            if _CONTENT_HEAD_RE.match(line):
                new_block()
            for ing in split_segment(line):
                if ing.amount is not None:
                    add([ing])
                else:
                    log.debug("  строка без количества после списка пропущена: «%s»", line.strip()[:80])
                    break
    else:
        log.debug("Состав построчно: %d строк", len(lines))
        for k, line in enumerate(lines):
            if _PORTION_HEAD_RE.match(orig[k]):  # «Состав 8 капель (2 мл)» — заголовок таблицы на порцию, не компонент
                new_block()
                continue
            if _CONTENT_HEAD_RE.match(line):
                new_block()                      # таблица содержания — другой раздел этикетки
                if not AMOUNT_RE.search(normalize_amounts(line)):
                    continue
                if ":" in line:                  # «При употреблении 1 таблетки поступает: Магний 500 мг» — без заголовка
                    line = line.split(":", 1)[1]
            for part in line.split(";"):
                # перечень названий через запятую без количеств («Состав: масло, витамин D3 (…), …») — по компонентам
                pieces = split_top_level(part) if "," in part and _list_with_last_amount(part) else [part]
                for piece in pieces:
                    add(split_segment(piece))
    _tidy_table(result)
    for ing in result:
        log.debug("  компонент: «%s» → %s %s%s%s", ing.name,
                  "—" if ing.amount is None else f"{ing.amount:g}", ing.unit or "",
                  "" if ing.label_pct is None else f" (на этикетке {ing.label_pct:g}% АУП)",
                  f" [раздел {ing.block}]" if ing.block else "")
    return result


def fix_ocr_text(text: str) -> str:
    """Исправить типичные ошибки распознавания (правила — в rules.json → ocr_fixes)."""
    for pattern, repl, flags in _OCR_FIXES:
        new, n = pattern.subn(repl, text)
        if n:
            log.debug("OCR-исправление «%s» → «%s»: %d раз", pattern.pattern[:40], repl, n)
            text = new
    return text


_RULES = json.loads((Path(__file__).parent / "data" / "rules.json").read_text(encoding="utf-8"))
# Строки этикетки, которые заканчивают блок «Состав»
_LABEL_SECTION_RE = re.compile(_RULES["label_section"], re.IGNORECASE)
_COMPOSITION_HEAD_RE = re.compile(_RULES["composition_head"], re.IGNORECASE)
_CONTENT_HEAD_RE = re.compile(_RULES["content_head"], re.IGNORECASE)
# «Состав 8 капель (2 мл)» — заголовок таблицы на порцию (аудит 17.12, D04), как PORTION_HEAD в engine.js
# единицы — общий словарь rules.json → dose_units («Состав 1 жевательной пастилки», «Состав 2 нажатий»)
_DU = _RULES["dose_units"]
_PORTION_HEAD_RE = re.compile(
    r"^\s*состав\s+(?:на\s+)?\d+(?:[.,]\d+)?\s*(?:" + _DU["adj"] + "(?:" + "|".join(s for _, st in _DU["units"] for s in st)
    + r")|мл(?![а-я])|г(?![а-я])|ед(?![а-я]))"
    r"[^:\d]*(?:\(\s*\d+(?:[.,]\d+)?\s*\S+\s*\))?[^:\d]*$", re.IGNORECASE)
_CONTENT_SKIP_RE = re.compile(_RULES["content_skip"], re.IGNORECASE)
_OCR_FIXES = [(re.compile(f["pattern"], re.IGNORECASE if "i" in f.get("flags", "") else 0), f["replace"], f.get("flags", ""))
              for f in _RULES["ocr_fixes"]]


def _block_from(lines: list[str], start: int, table: bool = False) -> tuple[list[str], int]:
    """Строки от start до следующего раздела этикетки («Рекомендации…», «Противопоказания…»).
    В таблице содержания сноски и шапки столбцов — не компоненты, пропускаются."""
    block = []
    for i in range(start, len(lines)):
        if block and _LABEL_SECTION_RE.match(lines[i]):
            return block, i
        if table and i > start and _CONTENT_SKIP_RE.search(lines[i]):
            continue                           # заголовок таблицы оставляем: по нему разбор отделяет раздел
        block.append(lines[i])
    return block, len(lines)


def extract_composition(text: str) -> str:
    """Выделить блок «Состав: …» из полного текста этикетки и добавить к нему таблицы содержания веществ,
    стоящие дальше («При употреблении БАД … будет поступать», «Содержание в 1 капле», Supplement Facts).

    Если ни заголовка «Состав», ни таблицы содержания нет — возвращается весь текст.
    """
    lines = text.splitlines()
    start = next((i for i, l in enumerate(lines) if _COMPOSITION_HEAD_RE.match(l)), None)
    content = next((i for i, l in enumerate(lines) if _CONTENT_HEAD_RE.match(l)), None)
    if start is None and content is None:
        log.debug("Заголовок «Состав» не найден — разбирается весь текст (%d строк)", len(lines))
        return text
    first = start if start is not None else content
    block, end = _block_from(lines, first)
    log.debug("Блок состава: строки %d–%d%s", first + 1, end, f"; закончился на «{lines[end].strip()[:60]}»" if end < len(lines) else " (до конца текста)")
    log.debug("Заголовок состава: «%s»", lines[first].strip()[:80])
    i = end
    while i < len(lines):                      # таблицы содержания после «Рекомендаций…» — тоже состав
        if _CONTENT_HEAD_RE.match(lines[i]):
            extra, j = _block_from(lines, i, table=True)
            log.debug("Таблица содержания: строки %d–%d («%s»)", i + 1, j, lines[i].strip()[:60])
            block += extra
            i = j
        else:
            i += 1
    return "\n".join(block)


# Копия текста только для разбора состава (как compositionSource в engine.js); проверки маркировки видят исходный текст.
_DATE_RE = re.compile(r"(?<![\d.,])\d{1,2}\.\d{1,2}\.(?:\d{4}|\d{2})(?![\d.,])(?:\s*г\.?(?![а-яёa-z]))?", re.I)
_NUTRI_HEAD_RE = re.compile(r"(?:пищев[а-яё]*\s+(?:и\s+энергетическ[а-яё]*\s+)?|энергетическ[а-яё]*\s+)ценност[а-яё]*", re.I)
_NUTRI_END_RE = re.compile(r"\n|\.(?=\s+[А-ЯЁA-Z]|\s*$)")
_NUTRI_TERM_RE = re.compile(r"^(?:(?:в\s*т\.?\s*ч\.?|в\s+том\s+числе|из\s+них)\s*:?\s*)?(?:\d|жир|белк|белок|углевод|сахар|сол[ьи]|пищев[а-яё]*\s+волок|клетчатк|"
                            r"насыщ|мононенасыщ|полиненасыщ|жирн[а-яё]*\s+кислот|холестерин|натри|энергетическ|калорийност|ккал|кдж|kcal|kj)", re.I)
_TITLE_RE = re.compile(r"(добавк[а-яё]*\s+к\s+пище\s*)«[^»\n]{1,150}»(?:\s*\(\s*«[^»\n]{1,150}»\s*\))?", re.I)
_SIDE_COPY_RE = re.compile(r"(?:текст|надпис[а-яё]*|информаци[а-яё]*)\s+(?:идентич|аналогич|совпада|повторя)[а-яё]*\s+(?:с\s+)?(?:текст[а-яё]*\s+)?"
                           r"(?:на\s+)?(?:лицев|оборот|передн|задн|друг|перв)[а-яё]*\s+сторон[а-яё]*", re.I)


def _drop_nutrition(text: str) -> str:
    """«Пищевая ценность на 1 капсулу: жиры – 0,01 г, … соль – 0,00 г.» — декларация пищевой ценности, не вещества БАД.
    Убирается фраза, только если в ней одни показатели пищевой ценности."""
    out, pos = [], 0
    for m in _NUTRI_HEAD_RE.finditer(text):
        if m.start() < pos:
            continue
        end_m = _NUTRI_END_RE.search(text, m.end())
        end = end_m.start() if end_m else len(text)
        body = text[m.end():end]
        colon = body.find(":")
        if 0 <= colon <= 60:
            body = body[colon + 1:]
        parts = [x.strip(" \t|–—-:") for x in re.split(r"[,;]", body)]
        parts = [x for x in parts if x]
        if parts and all(_NUTRI_TERM_RE.match(x) for x in parts):
            out.append(text[pos:m.start()])
            pos = end + (1 if end < len(text) and text[end] == "." else 0)
    out.append(text[pos:])
    return "".join(out)


def composition_source(text: str) -> str:
    """Текст для разбора состава: дата («от 02.05.2024 г.» — не «02.05 г»), декларация пищевой ценности и название
    продукта в кавычках («Витамин D3 500 МЕ» — не строка состава) убираются."""
    t = _DATE_RE.sub(lambda m: " ." if m.group(0).endswith(".") else " ", text)
    t = _drop_nutrition(t)
    return _E_PAREN_RE.sub(r"\1\2", _unflatten(_TITLE_RE.sub(lambda m: m.group(1), t)))


# индекс с буквой в скобках («E161(b)») — тот же индекс E161b (как E_PAREN_RE)
_E_PAREN_RE = re.compile(r"(?<![a-zа-яё0-9])([eе]\s?-?\d{3,4})\(([a-z]{1,2})\)", re.I)


# склеенный текст (этикетка или её часть одной строкой): перенос перед заголовком раздела после конца предложения (как unflatten)
_FLAT_BREAK_RE = re.compile(r"([.!?;])\s+(?=(?:" + "|".join(
    re.sub(r"^\^\\s\*", "", _RULES[k]) for k in ("composition_head", "label_section", "content_head")) + "))", re.IGNORECASE)


def _unflatten(text: str) -> str:
    return _FLAT_BREAK_RE.sub(r"\1\n", text)


def _amount_keys(items: list[Ingredient]) -> list[tuple]:
    return [(re.sub(r"\s+", " ", i.name).strip().lower(), i.amount, i.unit) for i in items if i.amount is not None]


def composition_from_text(text: str) -> list[Ingredient]:
    """Состав из текста этикетки. Сторона, помеченная как копия другой («[Оборотная сторона] Текст идентичен тексту
    лицевой стороны: …»), не разбирается второй раз, если все её строки с количеством уже есть до пометки."""
    src = composition_source(text)
    m = _SIDE_COPY_RE.search(src)
    if m:
        head = parse_composition_text(extract_composition(src[:m.start()]))
        tail = parse_composition_text(extract_composition(src[m.end():]))
        have, rest = _amount_keys(head), _amount_keys(tail)
        if rest and all(k in have for k in rest):
            return head
    return parse_composition_text(extract_composition(src))


_SQUEEZE_RE = re.compile("[ \u00a0\u2007\u202f]{2,}|[\u00a0\u2007\u202f]")


def squeeze(text: str | None) -> str:
    """Повторные и неразрывные пробелы — один пробел (как squeeze в engine.js): вид текста не меняет разбор."""
    return _SQUEEZE_RE.sub(" ", text or "")


_SIDE_HEAD_RE = re.compile(r"^[ \t]*(?:\[[^\]\n]{1,60}\]|={2,}[^=\n]{1,60}={2,})[ \t]*$", re.M)


def norm_text(text: str | None) -> str:
    """Как normText в engine.js: повторные пробелы — один; сторона, дословно повторяющая уже встреченный текст,
    разбирается один раз (заголовок стороны остаётся)."""
    t = squeeze(text)
    heads = list(_SIDE_HEAD_RE.finditer(t))
    if not heads:
        return t
    key = lambda b: re.sub(r"\s+", " ", b).strip()
    out = t[:heads[0].start()]
    seen = {key(out)} - {""}
    for i, h in enumerate(heads):
        body = t[h.end(): heads[i + 1].start() if i + 1 < len(heads) else len(t)]
        k = key(body)
        out += h.group(0) + ("\n" if k and k in seen else body)
        if k:
            seen.add(k)
    return out


def product_from_text(text: str, name: str = "Без названия", units_per_day: float = 1.0,
                      label_text: str | None = None) -> Product:
    """Продукт из свободного текста (состав + этикетка, например после OCR)."""
    text = norm_text(text)
    label_text = None if label_text is None else norm_text(label_text)
    return Product(name=name, ingredients=composition_from_text(text),
                   units_per_day=units_per_day,
                   label_text=text if label_text is None else label_text)


class InputError(ValueError):
    """Неверный тип или значение во входном JSON — с путём к полю («daily_dose.amounts_per_unit»)."""


def _number(v, path: str, positive: bool = False) -> float:
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        if isinstance(v, str) and re.fullmatch(r"\s*\d+(?:[.,]\d+)?\s*", v):
            v = float(v.replace(",", "."))
        else:
            raise InputError(f"{path}: нужно число, а не {json_type(v)} {v!r}")
    if v != v or v in (float("inf"), float("-inf")) or v < 0 or (positive and v <= 0):
        raise InputError(f"{path}: нужно число {'больше 0' if positive else 'не меньше 0'}, а не {v!r}")
    return float(v)


def json_type(v) -> str:
    return {bool: "логическое", str: "строка", list: "список", dict: "объект", type(None): "null"}.get(type(v), type(v).__name__)


def product_from_dict(data: dict) -> Product:
    """Продукт из JSON. Типы проверяются строго: «"false"» вместо false или «иногда» вместо числа — ошибка с путём к полю,
    а не молчаливая подстановка значения по умолчанию."""
    if not isinstance(data, dict):
        raise InputError(f"корень: нужен объект, а не {json_type(data)}")
    ingredients: list[Ingredient] = []
    for k, item in enumerate(data.get("ingredients", [])):
        if isinstance(item, dict):
            if not isinstance(item.get("name"), str) or not item["name"].strip():
                raise InputError(f"ingredients[{k}].name: нужна непустая строка")
            if item.get("amount") is not None:
                item = {**item, "amount": _number(item["amount"], f"ingredients[{k}].amount")}
            if item.get("unit") is not None and not isinstance(item["unit"], str):
                raise InputError(f"ingredients[{k}].unit: нужна строка, а не {json_type(item['unit'])}")
        elif not isinstance(item, str):
            raise InputError(f"ingredients[{k}]: нужна строка или объект, а не {json_type(item)}")
        if isinstance(item, str):
            ing = parse_ingredient(item)
            if ing:
                ingredients.append(ing)
        else:
            unit = item.get("unit")
            ingredients.append(Ingredient(
                name=item["name"],
                amount=float(item["amount"]) if item.get("amount") is not None else None,
                unit=UNIT_ALIASES.get(unit.lower(), unit) if unit else None,
                raw=item.get("raw", item["name"]),
                block=int(item.get("block") or 0),
                reread=item["reread"] if isinstance(item.get("reread"), dict) else None,
                # нижняя граница, % на этикетке и «не содержит» — для повторного расчёта (ТЗ 18.12, разд. 08)
                amount_min=_number(item["amount_min"], f"ingredients[{k}].amount_min") if item.get("amount_min") is not None else None,
                label_pct=_number(item["label_pct"], f"ingredients[{k}].label_pct") if item.get("label_pct") is not None else None,
                negative=item.get("negative") is True,
            ))
    if data.get("composition_text"):
        ingredients.extend(parse_composition_text(data["composition_text"]))

    dose = data.get("daily_dose", {})
    if not isinstance(dose, dict):
        raise InputError(f"daily_dose: нужен объект, а не {json_type(dose)}")
    per_unit = dose.get("amounts_per_unit", True)
    if not isinstance(per_unit, bool):
        raise InputError(f"daily_dose.amounts_per_unit: нужно true или false (логическое значение), а не {json_type(per_unit)} {per_unit!r}")
    for key in ("name", "label_text"):
        if data.get(key) is not None and not isinstance(data[key], str):
            raise InputError(f"{key}: нужна строка, а не {json_type(data[key])}")
    # признаки сомнения в дозе, группы приёма, аудитория и факты упаковки переносятся, а не теряются (ТЗ 18.12, разд. 08)
    for key in ("dose_unverified", "dose_min_only"):
        if dose.get(key) is not None and not isinstance(dose[key], str):
            raise InputError(f"daily_dose.{key}: нужна строка (причина), а не {json_type(dose[key])}")
    regs = data.get("regimens")
    if regs is not None and not (isinstance(regs, list) and all(isinstance(r, dict) for r in regs)):
        raise InputError("regimens: нужен список объектов {kind, min_age, units_per_day}")
    for key in ("audience", "facts"):
        if data.get(key) is not None and not isinstance(data[key], dict):
            raise InputError(f"{key}: нужен объект, а не {json_type(data[key])}")
    per_day = _number(dose.get("units_per_day", 1), "daily_dose.units_per_day", positive=True)
    lo = _number(dose["units_per_day_min"], "daily_dose.units_per_day_min", positive=True) if dose.get("units_per_day_min") is not None else None
    if lo is not None and lo > per_day:
        raise InputError("daily_dose.units_per_day_min: больше units_per_day")
    return Product(
        name=data.get("name", "Без названия"),
        ingredients=ingredients,
        units_per_day=per_day,
        amounts_per_unit=per_unit,
        unit_name=dose.get("unit_name", "порция"),
        label_text=norm_text(data.get("label_text", "")),
        audience=data.get("audience"),
        facts=data.get("facts"),
        dose_unverified=dose.get("dose_unverified") or None,
        dose_min_only=dose.get("dose_min_only") or None,
        units_per_day_min=lo,
        regimens=regs or None,
    )


def load_product(path: str | Path, units_per_day: float | None = None, langs: str | None = None,
                 ai: bool = False, model: str | None = None) -> Product:
    """Загрузить продукт из JSON, текста или фото. Фото распознаётся Tesseract или, при ai=True, моделью ИИ."""
    path = Path(path)
    from .ocr import image_to_text, is_image
    log.debug("Файл: %s", path)
    if is_image(path) and ai:
        from .vision import image_to_text_ai
        text = image_to_text_ai(path, model=model)
    elif is_image(path):
        text = image_to_text(path, langs=langs)
    else:
        text = path.read_text(encoding="utf-8")
    if path.suffix.lower() == ".json":
        try:
            data = json.loads(text)
        except json.JSONDecodeError as e:
            raise InputError(f"файл не является корректным JSON ({e})") from None
        product = product_from_dict(data)
    else:
        product = product_from_text(text, name=path.stem)
    if units_per_day is not None:
        product.units_per_day = units_per_day
    return product
