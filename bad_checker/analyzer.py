"""Проверка состава и маркировки БАД на соответствие требованиям РФ/ЕАЭС."""
from __future__ import annotations

import json
import logging
import re
from functools import lru_cache
from pathlib import Path

from .models import Finding, Ingredient, Level, NutrientResult, Product, Report, pct, round_half_up, times
from .parser import normalize
from . import sgr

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
# E-код в составе; не «витамин E 150 мг» и не «E 15 мг»
E_CODE_RE = re.compile(r"(?<!витамин )(?<!vitamin )(?<![a-zа-я0-9])[eе]-?\s?(\d{3,4})([a-z])?(?![0-9])(?!\s*(?:мг|мкг|mg|mcg|ме|iu)\b)")
MIN15_BASIS = "Единые сан.-эпид. требования (Решение Комиссии ТС № 299), гл. II, разд. 1, п. 55 и прил. 5"
MINERALS = set(_RULES["minerals"])
COMPOUND_MARKERS = tuple(_RULES["compound_markers"])
ELEMENTAL_MARKERS = tuple(_RULES["elemental_markers"])
# Обязательные элементы маркировки БАД (ТР ТС 022/2011 ст. 4.4, ТР ТС 021/2011 и др.)
LABEL_REQUIREMENTS = [(r["code"], r["patterns"], r["message"], r["basis"]) for r in _RULES["label_requirements"]]
# БАД не может позиционироваться как лекарство (ТР ТС 022/2011 ст. 4.4; 38-ФЗ «О рекламе» ст. 25)
MEDICAL_CLAIMS = _RULES["medical_claims"]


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
    pairs = []
    for n in load_db("nutrients")["items"]:
        for a in n["aliases"]:
            pairs.append((normalize(a), n))
    return sorted(pairs, key=lambda p: len(p[0]), reverse=True)


def match_nutrient(name: str) -> tuple[dict, str] | tuple[None, None]:
    """Найти нормируемое вещество по названию; вернуть (вещество, сработавший синоним)."""
    text = normalize(name)
    for alias, nutrient in _nutrient_aliases():
        if re.search(r"(?<![а-яa-z])" + re.escape(alias) + r"(?![a-z0-9])", text):
            return nutrient, alias
    return None, None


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

        # Вещества, для которых где-то в составе есть количество (например, в таблице):
        # их упоминание в списке без количества — не повод для замечания.
        self._with_amount = {n["id"] for i in product.ingredients if i.amount is not None
                             for n in [find_nutrient(i.name)] if n}
        # активные компоненты (для правила «не в однокомпонентных БАД»): с количеством, нормируемые БАВ, растения из перечня
        self._actives = sum(1 for i in product.ingredients if i.amount is not None
                            or (find_nutrient(i.name) or {}).get("min_15")
                            or any(p.search(normalize(i.raw or i.name)) for _, pats, _ in _prohibited_patterns() for p in pats))
        log.debug("Активных компонентов: %d", self._actives)
        for ing in product.ingredients:
            log.debug("Компонент «%s» (%s %s)", ing.name, "—" if ing.amount is None else f"{ing.amount:g}", ing.unit or "")
            self._check_prohibited(ing, report)
            self._check_additives(ing, report)
            self._check_nutrient(ing, product, report)

        self._check_full_text(product, report)
        if product.label_text:
            self._check_label(product.label_text, report)
        else:
            report.findings.append(Finding(Level.INFO, "label_missing",
                                           "Текст этикетки не передан — проверка маркировки не выполнялась"))
        log.debug("Итог: %s (нарушений %d, предупреждений %d, инфо %d, ok %d)", report.verdict,
                  report.count(Level.CRITICAL), report.count(Level.WARNING), report.count(Level.INFO),
                  report.count(Level.OK))
        return report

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
            ok = code in permitted or (not letter and any(k[1:].rstrip("abcdefghijklmnopqrstuvwxyz") == num for k in permitted)) \
                or (letter and f"E{num}" in permitted)
            log.debug("  пищевая добавка %s: %s", code, f"разрешена ({permitted.get(code) or permitted.get('E' + num, '')[:50]})" if ok else "НЕТ В ПЕРЕЧНЕ")
            if ok:
                if code in db["notes"]:
                    report.findings.append(Finding(Level.INFO, f"additive:{code}", f"Пищевая добавка {code}: {db['notes'][code]}",
                                                   ingredient=ing.name, basis=basis))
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

    def _check_nutrient(self, ing: Ingredient, product: Product, report: Report) -> None:
        nutrient, alias = match_nutrient(ing.name)
        if nutrient is None:
            log.debug("  нет в справочнике нормируемых веществ")
            if ing.amount is not None and not any(f.ingredient == ing.name for f in report.findings):
                report.findings.append(Finding(
                    Level.INFO, "unknown_ingredient",
                    f"«{ing.name}» нет в справочнике нормируемых веществ — проверьте допустимость по СГР/экспертизе",
                    ingredient=ing.name))
            return
        log.debug("  нормируемое вещество: %s (синоним «%s»)", nutrient["id"], alias)
        if ing.amount is None or ing.unit is None:
            if nutrient["id"] in getattr(self, "_with_amount", set()):
                log.debug("  количество указано в другом месте состава — пропускаю")
                return
            if not nutrient.get("min_15", True):
                log.debug("  вспомогательное/пищевое вещество без количества — замечаний нет")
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

        if ing.label_pct and nutrient["adequate"]:
            # АУП может различаться для мужчин и женщин (селен, железо) — берём ближайший
            levels = list((nutrient.get("adequate_by_sex") or {}).values()) or [nutrient["adequate"]]
            expected = min((ing.label_pct / 100 * a for a in levels), key=lambda e: abs(value - e) / e)
            dev = abs(value - expected) / expected
            log.debug("  сверка с %% АУП на этикетке: %g%% → ≈%g %s, распознано %g (расхождение %.0f%%)",
                      ing.label_pct, expected, nutrient["unit"], value, dev * 100)
            if dev > OCR_CHECK_TOLERANCE:
                report.findings.append(Finding(
                    Level.WARNING, f"amount_check:{nutrient['id']}",
                    f"«{ing.name}»: распознано {_fmt(ing.amount)} {ing.unit}, но указанные рядом {ing.label_pct:g}% АУП "
                    f"соответствуют ≈{_fmt(expected)} {nutrient['unit']}. Проверьте число на фото и исправьте текст",
                    ingredient=ing.name))
        daily = value * product.units_per_day if product.amounts_per_unit else value
        log.debug("  %g %s → %g %s на приём → %g %s/сут; АУП %s, ВДУ %s", ing.amount, ing.unit, value, nutrient["unit"],
                  daily, nutrient["unit"], nutrient["adequate"], nutrient["upper"])
        res = NutrientResult(nutrient["id"], nutrient["name"], ing.name, daily,
                             nutrient["unit"], nutrient["adequate"], nutrient["upper"])
        report.nutrients.append(res)
        basis = load_db("nutrients")["_meta"]["short_source"]
        amount_str = f"{_fmt(daily)} {nutrient['unit']}/сут"

        name_n = normalize(ing.name)
        if (nutrient["id"] in MINERALS and any(m in name_n for m in COMPOUND_MARKERS)
                and not any(m in normalize(ing.raw) for m in ELEMENTAL_MARKERS)):
            report.findings.append(Finding(
                Level.WARNING, "compound_mass",
                f"«{ing.name}»: похоже, указана масса соединения, а не элементарного вещества "
                f"({nutrient['name']}). Нормы установлены для элемента — уточните пересчёт",
                ingredient=ing.name))

        if nutrient.get("sport_only"):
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
        upper = f"{_fmt(nutrient['upper'])} {nutrient['unit']}"
        if daily > nutrient["upper"]:
            extra = (f"; суточная потребность ({_fmt(nutrient['adequate'])} {nutrient['unit']}) "
                     f"превышена {times(res.ratio_adequate)}")
            report.findings.append(Finding(
                Level.CRITICAL, f"over_upper:{nutrient['id']}",
                f"{nutrient['name']}: {amount_str} — верхний допустимый уровень ({upper}) "
                f"превышен {times(res.ratio_upper)}{extra}",
                ingredient=ing.name, basis=basis))
        else:
            self._check_dose_within(nutrient, res, amount_str, upper, ing, report, basis)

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
                ingredient=ing.name, basis="ТР ТС 022/2011, ст. 4.4, п. 13; Приложение 2"))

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
    def _check_label(self, label: str, report: Report) -> None:
        text = normalize(label)
        letters = re.findall(r"[^\W\d_]", text)
        if len(letters) >= 40 and sum("а" <= c <= "я" for c in letters) / len(letters) < 0.3:
            report.findings.append(Finding(
                Level.WARNING, "label_not_russian",
                "Маркировка не на русском языке. Для обращения в РФ информация на этикетке "
                "должна быть на русском языке (допускается наклейка-перевод)",
                basis=_RULES["label_not_russian_basis"]))
        for code, patterns, message, basis in LABEL_REQUIREMENTS:
            hit = next((m for p in patterns for m in [re.search(p, text)] if m), None)
            log.debug("Маркировка %s: %s", code, f"есть («{hit.group(0)}»)" if hit else "НЕ НАЙДЕНО")
            if not hit:
                report.findings.append(Finding(Level.WARNING, code, message, basis=basis))
        # БАД: для биологически активных компонентов — % от суточной потребности
        actives = [n for n in report.nutrients if (find_nutrient(n.ingredient) or {}).get("min_15")]
        if actives:
            pct_rule = _RULES["label_pct"]
            hit = re.search(pct_rule["pattern"], text)
            log.debug("Маркировка label_pct: %s", f"есть («{hit.group(0)[:40]}»)" if hit else "НЕ НАЙДЕНО")
            if not hit:
                report.findings.append(Finding(Level.WARNING, "label_pct", pct_rule["message"], basis=pct_rule["basis"]))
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
                    basis="Решение Комиссии ТС № 299, гл. I; ТР ТС 021/2011, ст. 24"))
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


def analyze(product: Product) -> Report:
    return Analyzer().analyze(product)
