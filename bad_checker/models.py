"""Модели данных анализатора состава БАД."""
from __future__ import annotations

import math

from dataclasses import dataclass, field, asdict
from enum import Enum
from typing import Optional


class Level(str, Enum):
    CRITICAL = "critical"   # нарушение — продукт не соответствует
    WARNING = "warning"     # требует проверки экспертом
    INFO = "info"           # справочная информация
    OK = "ok"               # проверка пройдена

    @property
    def label(self) -> str:
        return {
            "critical": "НАРУШЕНИЕ",
            "warning": "ВНИМАНИЕ",
            "info": "ИНФО",
            "ok": "OK",
        }[self.value]


@dataclass
class Ingredient:
    name: str
    amount: Optional[float] = None
    unit: Optional[str] = None
    raw: str = ""
    # «% от АУП», напечатанный на этикетке рядом с количеством (для сверки распознанного числа)
    label_pct: Optional[float] = None
    # раздел этикетки, из которого строка: 0 — перечень «Состав», 1, 2… — таблицы содержания («При употреблении…»,
    # Supplement Facts). Строки одного раздела — разные источники (суммируются); разные разделы описывают
    # один и тот же продукт (сверяются, а не складываются)
    block: int = 0
    # «Магний 100–900 мг» — нижняя граница диапазона (amount — верхняя); None — одно значение
    amount_min: Optional[float] = None
    # «Магний -100 мг» — перед числом минус (количество взято по модулю, это ошибка этикетки или распознавания)
    negative: bool = False
    # повторное чтение строки по фрагменту фото (аудит 17.12, D09): {status: confirmed | conflict, first, second, row_text, coords, full_retry}
    reread: Optional[dict] = None


@dataclass
class Product:
    name: str = "Без названия"
    ingredients: list[Ingredient] = field(default_factory=list)
    # Сколько единиц (таблеток/капсул/порций) принимается в сутки.
    units_per_day: float = 1.0
    # True — количества указаны на 1 единицу; False — уже на суточную дозу.
    amounts_per_unit: bool = True
    unit_name: str = "порция"
    label_text: str = ""
    # Для кого продукт: None — определить по тексту этикетки; иначе {"kind": "adult"|"child"|"sport", "min_age": …}
    audience: Optional[dict] = None
    # Что видно на изображении упаковки (от ИИ): {"eac": "есть"|"нет"|"не видно", "datamatrix": …}
    facts: Optional[dict] = None
    # Суточная доза не подтверждена (приём и таблица в несвязанных единицах): причина; превышение — «возможно»
    dose_unverified: Optional[str] = None
    # Частота приёма не указана («по 1 пастилке во время еды»): доза — на один приём (нижняя граница); причина
    dose_min_only: Optional[str] = None
    # приём диапазоном «по 1–2 капсулы»: наименьшее число единиц в сутки (нормы проверяются по units_per_day — наибольшему)
    units_per_day_min: Optional[float] = None
    # Приём по группам: [{"kind": "adult"|"child", "min_age": …, "units_per_day": …, "from": "…"}]; два и больше
    # (есть дети) — дозы считаются отдельно для каждой группы по её нормам (аудит 17.12, D05/D06)
    regimens: Optional[list] = None


@dataclass
class Finding:
    level: Level
    code: str
    message: str
    ingredient: Optional[str] = None
    basis: Optional[str] = None
    group: Optional[str] = None           # для какой группы приёма (если их несколько): «Дети с 4 лет (1 в сутки)»

    def to_dict(self) -> dict:
        d = asdict(self)
        d["level"] = self.level.value
        if d["group"] is None:
            del d["group"]
        return d


@dataclass
class NutrientResult:
    nutrient_id: str
    name: str
    ingredient: str
    daily_amount: float
    unit: str
    adequate: float
    upper: float
    # нижняя граница суточного количества (соль с неизвестной водой, МЕ витамина E…); daily_amount — верхняя
    daily_min: Optional[float] = None
    # применённый предел — диапазоном (детям: потребность группы указана «600–700»): upper — верхняя граница
    upper_min: Optional[float] = None
    limit_note: Optional[str] = None      # чей предел применён, если не ВДУ взрослых: «детям 7–10 лет (девочки), 100% потребности»
    # потребность — диапазоном (детям 11–14 лет фолаты 300–350 мкг): adequate — нижняя граница, adequate_max — верхняя
    adequate_max: Optional[float] = None
    group: Optional[str] = None           # группа приёма, если их несколько
    regimen_min: Optional[float] = None   # суточное количество при наименьшем приёме («по 1–2 капсулы»)
    unconfirmed: bool = False             # число не подтверждено (расходится с %, часть больше целого, приём не установлен)

    @property
    def low(self) -> float:
        return self.daily_amount if self.daily_min is None else self.daily_min

    @property
    def ratio_upper_min(self) -> float:
        """Во сколько раз наименьшее возможное количество больше ВДУ (> 1 — превышение несомненно)."""
        return self.low / self.upper if self.upper else 0.0

    @property
    def pct_adequate(self) -> float:
        return 100.0 * self.daily_amount / self.adequate if self.adequate else 0.0

    @property
    def pct_upper(self) -> float:
        return 100.0 * self.daily_amount / self.upper if self.upper else 0.0

    @property
    def ratio_upper(self) -> float:
        """Во сколько раз доза больше верхнего допустимого уровня."""
        return self.daily_amount / (self.upper_min or self.upper) if self.upper else 0.0

    @property
    def ratio_adequate(self) -> float:
        """Во сколько раз доза больше адекватного уровня потребления."""
        return self.daily_amount / self.adequate if self.adequate else 0.0

    def to_dict(self) -> dict:
        d = asdict(self)
        d["pct_adequate"] = round(self.pct_adequate, 1)
        d["pct_upper"] = round(self.pct_upper, 1)
        d["ratio_upper"] = round(self.ratio_upper, 2)
        d["ratio_adequate"] = round(self.ratio_adequate, 2)
        d["daily_min"] = self.low
        d["ratio_upper_min"] = round(self.ratio_upper_min, 2)
        if d["group"] is None:
            del d["group"]
        if d["regimen_min"] is None:
            del d["regimen_min"]
        if not d["unconfirmed"]:
            del d["unconfirmed"]
        return d


def fsum(xs) -> float:
    """Сумма с компенсацией погрешности (алгоритм Неймайера, как sum() в Python 3.12+), одинаковая с fsum в engine.js
    и не зависящая от версии Python: 1659,1 + 0,05 + 600 = 2259,15, а не 2259,1499999999996."""
    s = c = 0.0
    for x in xs:
        t = s + x
        c += (s - t) + x if abs(s) >= abs(x) else (x - t) + s
        s = t
    return s + c


def round_half_up(x: float, ndigits: int = 0) -> float:
    """Обычное школьное округление (12,5 → 13), одинаковое с JS-версией."""
    k = 10 ** ndigits
    return math.floor(x * k + 0.5) / k


def pct(x: float) -> int:
    return int(round_half_up(x))


def times(ratio: float) -> str:
    """1.33 → «в 1,3 раза», 2 → «в 2 раза», 5 → «в 5 раз», 12 → «в 12 раз»."""
    if 1 < ratio < 1.05:
        return f"на {max(1, pct((ratio - 1) * 100))}%"
    r = round_half_up(ratio, 1) if ratio < 10 else round_half_up(ratio)
    if r != int(r):
        return f"в {r:.1f}".replace(".", ",") + " раза"
    n = int(r)
    word = "раза" if n % 10 in (2, 3, 4) and n % 100 not in (12, 13, 14) else "раз"
    return f"в {n} {word}"


@dataclass
class Report:
    product: Product
    findings: list[Finding] = field(default_factory=list)
    nutrients: list[NutrientResult] = field(default_factory=list)
    # проверка этикетки по списку требований (labelcheck.py)
    label_checks: list[dict] = field(default_factory=list)
    # группы приёма, если дозы считались по каждой отдельно
    regimens: list[dict] = field(default_factory=list)

    @property
    def verdict(self) -> str:
        levels = {f.level for f in self.findings}
        if Level.CRITICAL in levels:
            return "НЕ СООТВЕТСТВУЕТ"
        if Level.WARNING in levels:
            return "ТРЕБУЕТ ПРОВЕРКИ"
        return "СООТВЕТСТВУЕТ (по проверенным критериям)"

    def count(self, level: Level) -> int:
        return sum(1 for f in self.findings if f.level == level)
