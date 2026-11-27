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
MINERALS = set(_RULES["minerals"])
COMPOUND_MARKERS = tuple(_RULES["compound_markers"])
ELEMENTAL_MARKERS = tuple(_RULES["elemental_markers"])
# Обязательные элементы маркировки БАД (ТР ТС 022/2011 ст. 4.4, ТР ТС 021/2011 и др.)
LABEL_REQUIREMENTS = [(r["code"], r["patterns"], r["message"], r["basis"]) for r in _RULES["label_requirements"]]
# БАД не может позиционироваться как лекарство (ТР ТС 022/2011 ст. 4.4; 38-ФЗ «О рекламе» ст. 25)
MEDICAL_CLAIMS = _RULES["medical_claims"]


def _stem(word: str) -> str:
    return re.sub(r"[аяыиоейьу]+$", "", word) if len(word) > 4 else word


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
    out = []
    for item in load_db("prohibited")["items"]:
        pats = [_ru_pattern(n) for n in item["names"]] + [_latin_pattern(n) for n in item["latin"]]
        out.append((item, pats))
    return out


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
    if unit == "МЕ":
        k = nutrient.get("iu_to_unit")
        return amount * k if k else None
    if unit in MASS_FACTORS and target in MASS_FACTORS:
        return amount * MASS_FACTORS[unit] / MASS_FACTORS[target]
    return None


def _fmt(x: float) -> str:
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
        for item, pats in _prohibited_patterns():
            hit = next((m for p in pats for m in [p.search(text)] if m), None)
            if hit:
                log.debug("  ЗАПРЕЩЁННЫЙ/ОГРАНИЧЕННЫЙ: «%s» → %s (совпадение «%s»)", ing.name, item["id"], hit.group(0))
                sev = Level(item.get("severity", "critical"))
                verb = "запрещён для использования в БАД" if sev == Level.CRITICAL else "ограничен — требует проверки"
                report.findings.append(Finding(
                    sev, f"prohibited:{item['id']}",
                    f"Компонент «{ing.name}» ({item['category']}) {verb}. {item['note']}",
                    ingredient=ing.name, basis=item["basis"]))

    def _check_additives(self, ing: Ingredient, report: Report) -> None:
        text = normalize(ing.raw or ing.name)
        for item in load_db("additives")["items"]:
            code = item["code"].lower()
            num = code[1:]
            if re.search(rf"(?<![a-zа-я0-9])[eе][\s-]?{num}(?![0-9])", text) or re.search(r"(?<![а-яa-z])" + re.escape(normalize(item["name"])) + r"(?![а-яa-z])", text):
                log.debug("  ПИЩЕВАЯ ДОБАВКА: «%s» → %s", ing.name, item["code"])
                sev = Level(item.get("severity", "critical"))
                report.findings.append(Finding(
                    sev, f"additive:{item['code']}",
                    f"Пищевая добавка {item['code']} ({item['name']}): {item['note']}",
                    ingredient=ing.name, basis="ТР ТС 029/2012, прил. 2"))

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
            expected = ing.label_pct / 100 * nutrient["adequate"]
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

        if nutrient["upper"] is None:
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
        elif res.pct_adequate < 15:
            report.findings.append(Finding(
                Level.INFO, f"low:{nutrient['id']}",
                f"{nutrient['name']}: {amount_str} — {pct(res.pct_adequate)}% адекватного уровня (<15%); "
                f"заявлять продукт «источником» этого вещества нельзя",
                ingredient=ing.name, basis="ТР ТС 022/2011, ст. 4.4, п. 13; Приложение 2"))
        else:
            over_adequate = (f", выше суточной потребности {times(res.ratio_adequate)}"
                             if res.ratio_adequate >= 1.05 else "")
            report.findings.append(Finding(
                Level.OK, f"within:{nutrient['id']}",
                f"{nutrient['name']}: {amount_str} — {pct(res.pct_adequate)}% АУП{over_adequate}; "
                f"не превышает ВДУ {upper} ({pct(res.pct_upper)}% ВДУ)",
                ingredient=ing.name, basis=basis))

    def _check_full_text(self, product: Product, report: Report) -> None:
        """Ищет запрещённые компоненты в тексте этикетки, если их нет в списке состава."""
        if not product.label_text:
            return
        already = {f.code for f in report.findings}
        text = normalize(product.label_text)
        for item, pats in _prohibited_patterns():
            code = f"prohibited:{item['id']}"
            if code not in already and any(p.search(text) for p in pats):
                log.debug("Запрещённый компонент упомянут в тексте этикетки: %s", item["id"])
                report.findings.append(Finding(
                    Level(item.get("severity", "critical")), code,
                    f"В тексте этикетки упомянут «{'/'.join(item['names'][:2])}» — {item['note']}",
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
                basis="ТР ТС 022/2011, ст. 4.8"))
        for code, patterns, message, basis in LABEL_REQUIREMENTS:
            hit = next((m for p in patterns for m in [re.search(p, text)] if m), None)
            log.debug("Маркировка %s: %s", code, f"есть («{hit.group(0)}»)" if hit else "НЕ НАЙДЕНО")
            if not hit:
                report.findings.append(Finding(Level.WARNING, code, message, basis=basis))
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
