"""Проверка этикетки по списку требований (rules.json → label_check).

Каждое требование получает статус:
  ok — выполнено; fail — ошибка (становится замечанием в отчёте); advice — рекомендация;
  manual — проверить вручную (по тексту не определить); info — справочно; na — не применяется.
У ошибок есть готовая формулировка исправления (fix) и место, куда её вставить (where).
Логика повторена в site/js/engine.js (checkLabelItems) — результаты сверяет tests/test_js_parity.py.
"""
from __future__ import annotations

import re
import datetime

from .parser import normalize

STATUS_ORDER = ("fail", "advice", "manual", "info", "ok", "na")


def _country_re(name: str) -> str:
    """Название страны с падежными окончаниями: турция → турци[яиюей], китай → кита[йяею]."""
    if " " in name or len(name) <= 3:
        return r"(?<![а-я])" + re.escape(name) + r"(?![а-я])"
    if name.endswith("ия"):
        return r"(?<![а-я])" + re.escape(name[:-1]) + r"[яиюей](?![а-я])"
    if name.endswith("ай"):
        return r"(?<![а-я])" + re.escape(name[:-1]) + r"[йяею](?![а-я])"
    if name.endswith("а"):
        return r"(?<![а-я])" + re.escape(name[:-1]) + r"[аыеуой](?![а-я])"
    return r"(?<![а-я])" + re.escape(name) + r"[а-я]{0,2}(?![а-я])"


def _first(patterns, text):
    for p in patterns:
        m = re.search(p, text)
        if m:
            return m
    return None


# отрицание рядом с найденной надписью: «знак EAC не нанесён», «Data Matrix отсутствует», «Не содержит источника…»
_NEG_BEFORE = re.compile(r"(?<![а-я])(не|нет|без|ни)\s+([а-я]+\s+)?$|(?<![а-я])(будет|будут|планиру\w*|место (для|под))\s+([а-я]+\s+)?$")
_NEG_AFTER = re.compile(r"^[а-яa-z]*\s*[:\-–—]?\s*([№nN]\s*)?(не\s+(нанес|указ|предусмотр|применя|нужн|требу)\w*|(ещ[её]\s+)?не\s+(оформл|получ|выда|присво|зарегистр)\w*|оформля\w*|требу\w*|будет\w*|в процессе|после печати|отсутству\w*|нет(?![а-я]))")
# значение после заголовка не заполнено: «Импортёр: нет данных», «Срок годности: [срок…]», «СГР отсутствует»
_EMPTY_VALUE = re.compile(r"^[а-яa-z]*\s*[:\-–—]?\s*([№nN]\s*)?(\[|…|\.\.\.|нет данных|нет(?![а-я])|отсутству\w*|не (указан|имеется|нанесен)\w*|н/д(?![а-я]))")
_EMPTY_NONE_OK = re.compile(r"^[а-яa-z]*\s*[:\-–—]?\s*([№nN]\s*)?(\[|…|\.\.\.|нет данных|н/д(?![а-я]))")   # «Противопоказания: нет» — это сведение


_URL_RE = re.compile(r"(https?://|www\.)\S+|\S+@\S+|[\w.-]+\.(рф|ru|su|com|net|org|by|kz|info)(?![\w])\S*")


def _negated(t, m):
    return bool(_NEG_BEFORE.search(t[max(0, m.start() - 30): m.start()]) or _NEG_AFTER.match(t[m.end(): m.end() + 30]))


def _first_affirmed(patterns, text):
    """Первое совпадение, при котором надпись не отрицается."""
    for p in patterns:
        for m in re.finditer(p, text):
            if not _negated(text, m):
                return m
    return None


def _empty_after(t, m, none_ok=False):
    return bool((_EMPTY_NONE_OK if none_ok else _EMPTY_VALUE).match(t[m.end(): m.end() + 40].split("\n")[0]))


def _word(text, m):
    """Совпадение, дополненное до конца слова: «подсластител» → «подсластитель»."""
    tail = re.match(r"[а-яa-z0-9]*", text[m.end():]).group(0)
    return (m.group(0) + tail).strip()


def _ecode(s):
    """«e951» → «E951» (в сообщениях E-коды — как на этикетке)."""
    return re.sub(r"^[eе]\s?-?(\d)", r"E\1", s)


def _fmt_list(names):
    names = list(dict.fromkeys(names))
    return ", ".join(names[:8]) + (f" и ещё {len(names) - 8}" if len(names) > 8 else "")



# даты «01.07.2026», «07.2026», «01/07/26»
_DATE = r"(\d{1,2})[./](\d{1,2})[./](\d{4}|\d{2})(?!\d)|(\d{1,2})[./](\d{4})(?!\d)"
_MADE_RE = re.compile(r"(?:дат[а-я]* (?:изготовления|производства|выработки|выпуска)|изготовлен[а-я]*)\s*[:\-–—]?\s*(?:" + _DATE + ")")
_EXP_RE = re.compile(r"(?:годен до|годна до|годно до|употребить до|использовать до|срок годности до)\s*[:\-–—]?\s*(?:" + _DATE + ")")


def _date_of(m):
    d, mo, y = (int(m.group(1)), int(m.group(2)), int(m.group(3))) if m.group(1) else (1, int(m.group(4)), int(m.group(5)))
    return (2000 + y if y < 100 else y) * 10000 + mo * 100 + d, re.sub(r"^[^\d]*", "", m.group(0))


def _date_order(t):
    """«Годен до» не позже даты изготовления → (дата изготовления, годен до); иначе None (как dateOrder в engine.js)."""
    a, b = _MADE_RE.search(t), _EXP_RE.search(t)
    if not a or not b:
        return None
    made, exp = _date_of(a), _date_of(b)
    return (made[1], exp[1]) if exp[0] <= made[0] else None


def text_partial(product) -> str:
    """D15: текст этикетки прочитан не полностью (обрезан кадр, оборванные слова) — причина или ""."""
    f = getattr(product, "facts", None) or {}
    return str(f.get("partial") or "")


# D16: «на изображении нет» — отсутствие, только если сняты все стороны упаковки разными фото
_PKG_NEED = (("front", "лицевая"), ("back", "оборотная"), ("side", "боковая"), ("bottom", "дно или крышка"))


def pkg_missing_sides(product) -> list[str]:
    f = getattr(product, "facts", None) or {}
    if f.get("mode") != "package":
        return ["упаковка со всех сторон"]
    s = {"side" if str(x).startswith("side") else str(x) for x in (f.get("slots") or [])}
    return [t for k, t in _PKG_NEED if k not in s]


def absent_on_image(item, product) -> dict:
    miss = pkg_missing_sides(product)
    if not miss:
        return {"status": "fail"}
    return {"status": "manual", "unproven": "sides",
            "message": f"На снятых сторонах не найдено, но сняты не все стороны упаковки (нет фото: {', '.join(miss)}) — "
                       "отсутствие не доказано. " + (item.get("manual_message") or "Проверьте упаковку целиком.")}


_TOCO_EXTRACT = re.compile(r"(?:экстракт|смес|концентрат)[а-яё]*\s+(?:(?:с\s+)?(?:высоким\s+)?(?:содержани[а-яё]*\s+)?)?токоферол|"
                           r"токоферол[а-яё]*\s+(?:экстракт|смес|концентрат)|(?<![a-zа-я0-9])[eе]\s?-?306(?![0-9])", re.I)
_TOCO_MESSAGE = ("Назначение не указано: {items} — антиокислитель (E306: укажите технологическую функцию) или источник витамина E "
                 "(укажите количество в суточной дозе). Сверьте с рецептурой и СГР")


class LabelChecker:
    def __init__(self, rules: dict, match_nutrient, tech_re: re.Pattern):
        self.cfg = rules["label_check"]
        du = rules["dose_units"]
        # счётные единицы приёма — общий словарь rules.json → dose_units (как UNITS в site/js/textprep.js)
        self._unit_keys = [(re.compile("^(?:" + "|".join(stems) + ")"), key) for key, stems in du["units"]]
        self._adj = du["adj"]
        self._UNIT = "(" + du["adj"] + "(?:" + "|".join(s for _, stems in du["units"] for s in stems) + "))"
        self.match_nutrient = match_nutrient
        self.tech_re = tech_re
        c = self.cfg
        self.eaeu = [(n, _country_re(n)) for n in c["countries_eaeu"]]
        self.foreign = [(n, _country_re(n)) for n in c["countries_foreign"]]
        self.latin = [(n, r"(?<![a-z])" + re.escape(n) + r"(?![a-z])") for n in c["countries_latin"]]

    # ------------------------------------------------------------------
    def check(self, label: str, product, aud: dict, skip=()) -> list[dict]:
        t = normalize(label)
        self._raw = label or ""                  # с регистром — для правил записи единиц («мг.» перед строчной буквой)
        comp = normalize(" ; ".join(i.raw or i.name for i in product.ingredients)) if product.ingredients else t
        ctx = {"country": None, "foreign": False}
        partial = text_partial(product)
        out = []
        for item in self.cfg["items"]:
            res = {"status": "na"} if item["id"] in skip else getattr(self, "_" + item["type"])(item, t, comp, product, ctx)
            if item.get("soft") and res["status"] == "fail":   # документ не требует безусловно — рекомендация
                res = {**res, "status": "advice"}
            # D15: текст прочитан не полностью — «надписи нет» не доказано: надпись могла остаться за кадром
            if partial and res.get("missing") and res["status"] in ("fail", "advice"):
                res = {"status": "manual", "unproven": "text",
                       "message": f"В распознанном тексте не найдено, но текст этикетки прочитан не полностью ({partial}) — "
                                  "отсутствие не доказано. Переснимите этикетку целиком и проверьте заново."}
            # D14: номер напечатан без точки перед литерой — «номера нет» неверно: вероятный номер, подтвердить в реестре
            if item["id"] == "label_sgr" and res["status"] not in ("ok", "na"):
                from .sgr import find_sgr
                c = next((n for n in find_sgr(label or "") if n.candidate), None)
                if c:
                    res = {"status": "manual", "evidence": c.printed,
                           "message": f"Номер СГР напечатан без точки перед литерой («{c.printed}»): вероятный номер {c.raw} — "
                                      "подтвердите его в Едином реестре ЕАЭС"}
            msg = res.get("message")
            if msg is None and res["status"] in ("fail", "advice", "manual", "info"):
                msg = item.get("message", "")
            out.append({"id": item["id"], "group": item["group"], "title": item["title"], "status": res["status"],
                        "message": msg or "", "evidence": res.get("evidence", ""), "basis": item.get("basis", ""),
                        "fix": (item.get("fix") or "").replace("{items}", res.get("items", "…")) if res["status"] in ("fail", "advice") else "",
                        "where": item.get("where", "none"), "verify": bool(item.get("verify")),
                        # ответственность (КоАП РФ) — для ошибок и рекомендаций
                        "liability": (item["liability"] if "liability" in item else self.cfg.get("liability_default", "") if item["group"] != "manual" else "")
                        if res["status"] in ("fail", "advice") else "",
                        # сведений нет совсем — готовую формулировку можно вставить в текст этикетки
                        "missing": res["status"] in ("fail", "advice") and bool(res.get("missing")),
                        # «нет» не доказано: текст неполный (text) или сняты не все стороны (sides)
                        "unproven": res.get("unproven") or ""})
        return out

    @staticmethod
    def _ev(t, m, n=70):
        return t[m.start(): m.start() + n].strip()

    # ---------- типы требований ----------
    def _require(self, item, t, comp, product, ctx):
        hit = (_first if item.get("none_is_value") else _first_affirmed)(item["patterns"], t)
        if hit and _empty_after(t, hit, item.get("none_is_value")):            # заголовок есть, сведений нет: «СГР: нет», «Срок годности: […]»
            return {"status": "fail", "message": f"«{item['title']}» — сведения не заполнены", "evidence": self._ev(t, hit, 50)}
        if not hit:
            short = _first(item.get("short", []), t)
            if short:
                return {"status": "advice", "message": item["short_message"], "evidence": self._ev(t, short, 40)}
            return {"status": "fail", "missing": True}
        if item.get("need"):
            win = t[hit.start(): hit.end() + item.get("window", 80)]
            if not _first(item["need"], win):
                return {"status": "fail", "message": item["quality_message"], "evidence": self._ev(t, hit)}
        if item["id"] in ("label_date", "label_shelf"):
            m = (_MADE_RE if item["id"] == "label_date" else _EXP_RE).search(t)
            if m:
                key = _date_of(m)[0]
                try:
                    datetime.date(key // 10000, key // 100 % 100, key % 100)
                except ValueError:
                    return {"status": "manual", "message": "Календарная дата невозможна. Сверьте с оригиналом и документами партии.", "evidence": m.group(0)}
        bad = _date_order(t) if item.get("date_order") else None
        if bad:
            return {"status": "fail", "message": item["order_message"].replace("{exp}", bad[1]).replace("{made}", bad[0]),
                    "evidence": self._ev(t, hit, 90)}
        return {"status": "ok", "evidence": self._ev(t, hit)}

    def _composition_head(self, item, t, comp, product, ctx):
        if not product.ingredients:
            return {"status": "na"}
        hit = _first(item["patterns"], t)
        if hit:
            return {"status": "ok", "evidence": self._ev(t, hit, 40)}
        if len(product.ingredients) == 1:
            # однокомпонентный продукт: перечень можно не указывать, только если наименование позволяет установить компонент
            words = [w for w in re.findall(r"[а-яa-z]{4,}", normalize(product.ingredients[0].name))]
            if any(w[:max(4, len(w) - 2)] in normalize(product.name or "") for w in words):
                return {"status": "na"}
            return {"status": "manual", "message": item.get("single_message", "")}
        return {"status": "fail", "missing": True}

    def _find_country(self, text):
        """Страна, названная первой (ближе к слову «Изготовитель»): адрес импортёра идёт после."""
        best = None
        for group, foreign in ((self.eaeu, False), (self.foreign, True)):
            for name, rx in group:
                m = re.search(rx, text)
                if m and (best is None or m.start() < best[0]):
                    best = (m.start(), name, foreign)
        return (best[1], best[2]) if best else (None, False)

    def _manufacturer(self, item, t, comp, product, ctx):
        hit = _first(item["patterns"], t)
        if not hit:
            return {"status": "fail", "missing": True}
        win = t[hit.start(): hit.start() + item.get("window", 260)]
        if _empty_after(t, hit):
            return {"status": "fail", "message": f"«{item['title']}» — сведения не заполнены", "evidence": self._ev(t, hit, 50)}
        # «Изготовитель: см. упаковку» — ссылка вместо сведений (страна в окне может быть из адреса импортёра)
        if item.get("placeholder") and re.search(item["placeholder"], t[hit.end(): hit.end() + 40]):
            return {"status": "fail", "message": item["placeholder_message"], "evidence": self._ev(t, hit, 60)}
        country, foreign = self._find_country(win)
        if not country:   # «Страна изготовления: Турция» — в другом месте этикетки
            m = re.search(r"страна\w*[^.;\n]{0,40}", t)
            if m:
                country, foreign = self._find_country(m.group(0))
        if country:
            ctx.update(country=country, foreign=foreign)
            # «Изготовитель: Турция.» — страна есть, а наименования и адреса нет
            line = re.split(r"\n|импорт|уполномоч|претензи", t[hit.end(): hit.start() + item.get("window", 260)])[0]
            rest = re.sub(_country_re(country), " ", line)
            if not re.search(r"[а-яa-z]{3,}", re.sub(r"(?<![а-я])(страна|производства|изготовления|происхождения)\w*", " ", rest)):
                return {"status": "fail", "message": item.get("name_message", "Указана только страна — нужны наименование и место нахождения изготовителя"),
                        "evidence": self._ev(t, hit, 90)}
            return {"status": "ok", "evidence": self._ev(t, hit, 90)}
        if _first([rx for _, rx in self.latin], win):
            ctx.update(foreign=True, country=None)
            return {"status": "fail", "message": item["latin_message"], "evidence": self._ev(t, hit, 90)}
        return {"status": "fail", "message": item["quality_message"], "evidence": self._ev(t, hit, 90)}

    def _importer(self, item, t, comp, product, ctx):
        if not ctx["foreign"]:
            return {"status": "na"}
        hit = _first(item["patterns"], t)
        if hit and _empty_after(t, hit):
            return {"status": "fail", "message": f"«{item['title']}» — сведения не заполнены", "evidence": self._ev(t, hit, 50)}
        if hit:
            return {"status": "ok", "evidence": self._ev(t, hit, 90)}
        return {"status": "fail", "missing": True, "message": item["message"].replace("{country}", f" ({ctx['country'].capitalize()})" if ctx["country"] else "")}

    def _fact(self, item, t, comp, product, ctx):
        v = (getattr(product, "facts", None) or {}).get(item["fact"])
        if v == "есть":
            return {"status": "ok", "evidence": "видно на изображении (ИИ)"}
        hit = _first_affirmed(item["patterns"], t)
        if hit and v == "нет":                     # текст и изображение противоречат друг другу — решает человек
            return {"status": "manual", "evidence": self._ev(t, hit, 40),
                    "message": "Текст упоминает обозначение, а на изображении его не видно — проверьте упаковку. " + item["manual_message"]}
        if hit:
            return {"status": "ok", "evidence": self._ev(t, hit, 40)}
        if item.get("exempt_pattern") and re.search(item["exempt_pattern"], t):
            return {"status": "manual", "message": item["exempt_message"]}      # исключение заявлено — нужно подтверждение
        if v == "нет":
            return absent_on_image(item, product)
        return {"status": "manual", "message": item["manual_message"]}

    def _pack_marks(self, item, t, comp, product, ctx):
        """Код материала по прил. 3 ТР ТС 005: пара «буквы — цифры» сверяется с таблицей; символы (бокал и вилка,
        петля Мёбиуса) текстом не подтверждаются — «выполнено» только если их видно на изображении."""
        v = (getattr(product, "facts", None) or {}).get(item["fact"])
        ways = []                                  # «PET 01» и «01 PET»: в «01 PET 21 PAP» направление одно на всю надпись
        for k, p in enumerate(item["patterns"]):
            w = []
            for m in re.finditer(p, t):
                if not _negated(t, m):
                    abbr, num = (m.group(1), m.group(2)) if k == 0 else (m.group(2), m.group(1))
                    w.append((m, abbr, int(num)))
            ways.append(w)
        bad_n = lambda w: sum(n not in item["codes"][a] for _, a, n in w)
        main = min(ways, key=lambda w: (not w, bad_n(w), -len(w)))
        other = ways[1] if main is ways[0] else ways[0]
        pairs = main + [x for x in other if not any(x[0].start() < y[0].end() and y[0].start() < x[0].end() for y in main)]
        bad = [(m, a, n) for m, a, n in pairs if n not in item["codes"][a]]
        if bad:
            m, a, n = bad[0]
            allowed = " или ".join(f"{c:02d} ({c})" if c < 10 else str(c) for c in item["codes"][a])
            return {"status": "fail", "evidence": self._ev(t, m, 40),
                    "message": item["pair_message"].format(hit=m.group(0).upper(), abbr=a.upper(), allowed=allowed)}
        if pairs:
            m = min(pairs, key=lambda x: x[0].start())[0]
            if v == "есть":
                return {"status": "ok", "evidence": self._ev(t, m, 40) + "; символы видны на изображении (ИИ)"}
            if v == "нет":
                return {"status": "manual", "evidence": self._ev(t, m, 40),
                        "message": "Текст упоминает обозначение, а на изображении его не видно — проверьте упаковку. " + item["manual_message"]}
            return {"status": "manual", "evidence": self._ev(t, m, 40), "message": item["symbols_message"].format(hit=m.group(0).upper())}
        if v == "есть":
            return {"status": "ok", "evidence": "видно на изображении (ИИ)"}
        if v == "нет":
            return absent_on_image(item, product)
        return {"status": "manual", "message": item["manual_message"]}

    def _candidates(self, name):
        words = [w for w in re.split(r"[\s,+&/()«»\"'.!:;]+", normalize(name)) if w]
        out = []
        for n in (3, 2, 1):
            for i in range(len(words) - n + 1):
                c = " ".join(words[i:i + n])
                if len(c) >= 2 and re.search(r"[а-яa-z]", c):
                    out.append(c)
        return out

    def _name_components(self, item, t, comp, product, ctx):
        name = product.name or ""
        if not name or name == "Без названия" or not product.ingredients:
            return {"status": "na"}
        have = {n["id"] for n in (self.match_nutrient(i.name)[0] for i in product.ingredients) if n}
        named, missing, covered = [], [], set()
        for c in self._candidates(name):
            if any(c in k for k in covered):
                continue
            for q in (c, "витамин " + c) if re.fullmatch(r"[abcdek]\d{0,2}", c) else (c,):
                n, alias = self.match_nutrient(q)
                if n and alias == q:
                    covered.add(c)
                    named.append(c)
                    if n["id"] not in have and c not in comp:
                        k = normalize(name).find(c)      # как написано в названии: «B6», а не «b6»
                        missing.append(name[k:k + len(c)] if k >= 0 and len(name) == len(normalize(name)) else c)
                    break
        if not named:
            return {"status": "na"}
        if missing:
            return {"status": "fail", "message": item["message"].replace("{items}", _fmt_list(missing)), "items": _fmt_list(missing)}
        return {"status": "ok", "evidence": _fmt_list(named)}

    def _bav_amounts(self, item, t, comp, product, ctx):
        with_amount, without, role = set(), [], []
        for i in product.ingredients:
            n = self.match_nutrient(i.name)[0]
            if n and i.amount is not None:
                with_amount.add(n["id"])
        for i in product.ingredients:
            n = self.match_nutrient(i.name)[0]
            if not (n and i.amount is None and n.get("min_15", True) and n["id"] not in with_amount
                    and not self.tech_re.search(i.name)
                    # роль «вспомогательное» от ИИ не заменяет функцию на этикетке: у E306 её надо указать (антиокислитель)
                    and (getattr(i, "role", None) != "excipient" or _TOCO_EXTRACT.search(i.name))):
                continue
            # экстракт токоферолов (E306) без количества и функции: антиокислитель или источник витамина E — по названию не решить
            if _TOCO_EXTRACT.search(i.name):
                role.append(re.sub(r"\s+", " ", i.name).strip())
            else:
                without.append(n["name"])
        if without:
            return {"status": "fail", "message": item["message"].replace("{items}", _fmt_list(without)), "items": _fmt_list(without)}
        if role:
            return {"status": "manual", "message": _TOCO_MESSAGE.replace("{items}", _fmt_list(list(dict.fromkeys(role))))}
        return {"status": "ok", "evidence": f"указано для {len(with_amount)}"} if with_amount else {"status": "na"}

    @staticmethod
    def _in_parens(seg: str, tail: str) -> str:
        """«глицерин (Е422, загуститель)»: код внутри скобок, функция — следующая часть тех же скобок (как inParens в engine.js)."""
        if seg.count("(") <= seg.count(")"):
            return ""
        d, end = 0, len(tail)
        for i, ch in enumerate(tail):
            if ch == "(":
                d += 1
            elif ch == ")":
                if not d:
                    end = i
                    break
                d -= 1
        parts = tail[:end].split(",")
        part = parts[1].strip() if len(parts) > 1 else ""
        return part if len(part) <= 40 and "(" not in part else ""

    def _tech_function(self, item, t, comp, product, ctx):
        words = re.compile(item["words"])
        codes, missing = [], []
        for m in re.finditer(r"(?<![a-zа-я0-9])[eе]\s?-?(\d{3,4})([a-z]{0,2})(?![0-9])(?!\s*(мг|мкг|mg|mcg|ме|iu)(?![а-яa-z]))", t):
            if re.search(r"витамин\w*\s*$|vitamin\s*$", t[max(0, m.start() - 12): m.start()]):
                continue
            before = t[max(0, m.start() - 160): m.start()]
            cut = max(before.rfind(";"), before.rfind("."), before.rfind("\n"))
            seg = before[cut + 1:]
            c = seg.rfind(":")
            # «антислеживающие агенты: E470b, E551» — функция для группы; двоеточие после «Состав» — не заголовок группы
            if c >= 0 and not re.search(r"(состав|ингредиент\w*)\s*$", seg[:c]):
                seg = seg[max(0, c - 60):]
            else:
                seg = seg[seg.rfind(",") + 1:]
            after = re.split(r"[,;.]", t[m.end(): m.end() + 60])[0]
            if re.search(r"\d\s*(мг|мкг|г)(?![а-я])", after):   # «E300 (аскорбиновая кислота) — 60 мг» — источник витамина, а не добавка
                continue
            code = "E" + m.group(1) + m.group(2)
            codes.append(code)
            if not words.search(seg) and not words.search(after) and not words.search(self._in_parens(seg, t[m.end(): m.end() + 80])):
                missing.append(code)
        if not codes:
            return {"status": "na"}
        if missing:
            return {"status": "fail", "message": item["message"].replace("{items}", _fmt_list(missing)), "items": _fmt_list(missing)}
        return {"status": "ok", "evidence": _fmt_list(codes)}

    def _unit_key(self, word: str) -> str:
        """«мерной ложк» → «ложка», «капсул» → «капсула» (как unitKey в textprep.js)."""
        w = (word or "").lower().replace("ё", "е")
        core = re.sub("^" + self._adj, "", w)
        for rx, key in self._unit_keys:
            if rx.match(core) or rx.match(w):
                kind = re.match(r"(чайн|столов|десертн)", w) if key == "ложка" else None
                return f"ложка ({ {'чайн': 'чайная', 'столов': 'столовая', 'десертн': 'десертная'}[kind.group(1)] })" if kind else key
        return w

    def _basis_dosing(self, item, t, comp, product, ctx):
        b = re.search(r"(содержани\w*|содержится|состав\w*|содержимое)\s+(в|на)\s+(\d+)\s*" + self._UNIT, t)
        if not b or int(b.group(3)) < 2:
            return {"status": "na"}
        daily = None
        for sent in re.split(r"[.;\n]", t):
            if not re.search(r"в день|в сутки|ежедневно|раз\w* в день", sent):
                continue
            m = re.search(r"по\s*(\d+)\s*" + self._UNIT, sent)
            if m:
                # основа и приём в разных единицах («в 2 мерных ложках», «по 1 саше») — сравнивать числа нельзя
                if self._unit_key(m.group(2)) != self._unit_key(b.group(4)):
                    return {"status": "na"}
                k = re.search(r"(\d+)\s*раз", sent)
                daily = int(m.group(1)) * (int(k.group(1)) if k else 1)
                break
        if daily is None:
            return {"status": "na"}
        n = int(b.group(3))
        if daily < n:
            return {"status": "fail", "message": item["message"].replace("{basis}", str(n)).replace("{daily}", str(daily)),
                    "evidence": b.group(0)}
        return {"status": "ok", "evidence": f"{b.group(0)}; приём {daily} в сутки"}

    def _require_if(self, item, t, comp, product, ctx):
        trig = _first(item["triggers"], comp)
        if not trig:
            return {"status": "na"}
        role = item.get("role")
        if role:                                   # «влагоудерживающий агент сорбит» — вещество с другой функцией
            roles = [self._role(comp, m) for p in item["triggers"] for m in re.finditer(p, comp)]
            if roles and all(r and not re.search(role["is"], r) for r in roles):
                return {"status": "manual", "message": role["message"].replace("{match}", _ecode(_word(comp, trig))).replace("{role}", roles[0])}
        hit = _first_affirmed(item["patterns"], t)
        if hit and ((item["id"] == "warn_polyol" and not re.search(r"при чрезмерном употреблении (?:может|могут|может \(могут\)) оказывать слабительное действие", t)) or
                    (item["id"] == "warn_aspartame" and not re.search(r"содержит источник фенилаланина(?![а-я]| не )", t))):
            return {"status": "manual", "message": "Фрагмент не подтверждает полное предупреждение. Проверьте текст и его место после состава.", "evidence": self._ev(t, hit)}
        if hit:
            for w in item.get("with", []):        # сахар и подсластитель — в надписи должно быть и то, и другое
                if re.search(w["trigger"], comp) and not re.search(w["need"], t[max(0, hit.start() - 20): hit.end() + 40]):
                    return {"status": "fail", "message": w["message"], "evidence": self._ev(t, hit)}
            return {"status": "ok", "evidence": self._ev(t, hit)}
        return {"status": "fail", "missing": True, "message": item["message"].replace("{match}", _ecode(_word(comp, trig)))}

    def _role(self, comp, m):
        """Технологическая функция, указанная перед веществом в его части состава («агент влагоудерживающий сорбит»)."""
        seg = re.split(r"[;,(\n]", comp[max(0, m.start() - 60): m.start()])[-1]
        after = re.split(r"[;,(\n]", comp[m.end(): m.end() + 40])[0]
        w = re.search(self.cfg["role_words"], seg) or re.search(self.cfg["role_words"], after)
        return w.group(0) if w else None

    def _allergens(self, item, t, comp, product, ctx):
        found = [name for name, rx in item["triggers"] if re.search(rx, comp)]
        if not found:
            return {"status": "na"}
        return {"status": "info", "message": item["message"].replace("{items}", ", ".join(found))}

    def _russian_name(self, item, t, comp, product, ctx):
        name = product.name or ""
        low = name.lower()
        if (not name or name == "Без названия" or re.search(r"[а-яё]", low) or not re.search(r"[a-z]", low)
                or re.search(r"_|\.\w{2,4}$|^(img|dsc|photo|scan|screenshot|снимок)", low)):   # имя файла, а не название
            return {"status": "na"}
        # русское наименование есть на этикетке («Наименование: «Витамин С в таблетках»») — латинский знак переводить не нужно
        ru = re.search(r"наименовани\w*[^\n.]{0,20}?[«\"]([^»\"\n]{3,80})[»\"]", t) or re.search(r"«([^»\n]*[а-я][^»\n]{1,80})»", t[:200])
        if ru and re.search(r"[а-я]{3}", ru.group(1)):
            return {"status": "ok", "evidence": ru.group(0)[:70]}
        return {"status": "advice", "message": item["message"].replace("{name}", name.strip("«»\" "))}

    def _forbid(self, item, t, comp, product, ctx):
        hits = [m.group(0) for p in item["patterns"] for m in [_first_affirmed([p], t)] if m]
        if hits:
            return {"status": "fail", "message": item["message"].replace("{match}", "», «".join(dict.fromkeys(hits)))}
        return {"status": "ok"}

    def _manual(self, item, t, comp, product, ctx):
        return {"status": "manual"}

    def _units(self, item, t, comp, product, ctx):
        """Положение о единицах величин: пробел между числом и единицей, без точки после обозначения; витамины — в СИ, а не только в МЕ."""
        raw = self._raw
        nospace = list(dict.fromkeys(m.group(0) for m in re.finditer(r"(?<!\d)\d+(?:[.,]\d+)?(?:мг|мкг|мл|г|кг|mg|mcg|µg|ml|g|kg)(?![а-яА-ЯёЁa-zA-Z])", raw)))[:3]
        dots = list(dict.fromkeys(m.group(0) for m in re.finditer(r"(?<!\d)\d+(?:[.,]\d+)?\s?(?:мг|мкг|мл|г|кг)\.(?=\s*[а-яё0-9(,;])", raw)))[:3]
        # только МЕ — если у того же вещества нет количества в мкг/мг («5 мкг (200 МЕ)» — достаточно)
        si = {n["id"] for i in product.ingredients if i.unit not in (None, "МЕ") and i.amount is not None
              for n in [self.match_nutrient(i.name)[0]] if n}
        iu = [i.name for i in product.ingredients if i.unit == "МЕ" and i.amount is not None
              and (self.match_nutrient(i.name)[0] or {}).get("id") not in si]
        parts = []
        if nospace:
            parts.append("нет пробела между числом и единицей: «" + "», «".join(nospace) + "»")
        if dots:
            parts.append("точка после обозначения единицы: «" + "», «".join(dots) + "»")
        if iu:
            parts.append("количество только в МЕ (нужно в мкг или мг, МЕ — дополнительно): " + _fmt_list(iu))
        if parts:
            return {"status": "advice", "message": item["message"].replace("{items}", "; ".join(parts))}
        return {"status": "ok"} if re.search(r"\d\s?(мг|мкг|мл|г)(?![а-я])", t) else {"status": "na"}

    def _claims(self, item, t, comp, product, ctx):
        hits = [m.group(0) for p in item["patterns"] for m in [re.search(p, t)] if m]
        if not hits:
            return {"status": "na"}
        return {"status": "advice", "message": item["message"].replace("{match}", "», «".join(dict.fromkeys(hits)))}

    # ---------- проверка упаковки (фото всех сторон; факты — от ИИ) ----------
    @staticmethod
    def _pkg(product):
        f = getattr(product, "facts", None) or {}
        return f if f.get("mode") == "package" else None

    def _pkg_fact(self, item, t, comp, product, ctx):
        f = self._pkg(product)
        if f is None:
            return {"status": "na"}
        v = f.get(item["fact"])
        if v == "есть":
            return {"status": "ok", "evidence": "видно на фото упаковки (ИИ)"}
        if item.get("exempt_pattern") and re.search(item["exempt_pattern"], t):
            return {"status": "manual", "message": item["exempt_message"]}      # исключение заявлено — нужно подтверждение
        if v == "нет":
            return absent_on_image(item, product)
        return {"status": "manual", "message": item["manual_message"]}

    def _pkg_images(self, item, t, comp, product, ctx):
        f = self._pkg(product)
        if f is None or not f.get("images"):
            return {"status": "na"}
        missing = []
        tt, comp = _URL_RE.sub(" ", t), _URL_RE.sub(" ", comp)   # «клубника.рф» в адресе сайта — не компонент
        for img in f["images"]:
            words = [w for w in re.findall(r"[а-яa-z]+", normalize(str(img))) if len(w) >= 4]
            if words and not any(w[:max(4, len(w) - 2)] in tt or w[:max(4, len(w) - 2)] in comp for w in words):
                missing.append(str(img))
        if missing:
            return {"status": "advice", "message": item["message"].replace("{items}", _fmt_list(missing)), "items": _fmt_list(missing)}
        return {"status": "ok", "evidence": _fmt_list([str(x) for x in f["images"]])}

    def _pkg_list(self, item, t, comp, product, ctx):
        f = self._pkg(product)
        if f is None:
            return {"status": "na"}
        if f.get(item["fact"]) is None and item.get("manual_message"):     # сведений нет — не оценено, а не «выполнено»
            return {"status": "manual", "message": item["manual_message"]}
        vals = [str(x) for x in (f.get(item["fact"]) or []) if str(x).strip()]
        if vals:
            return {"status": "fail", "message": item["message"].replace("{items}", "; ".join(dict.fromkeys(vals)))}
        return {"status": "ok", "evidence": item["ok_evidence"]} if item.get("ok_evidence") else {"status": "ok"}

    def _pkg_names(self, item, t, comp, product, ctx):
        f = self._pkg(product)
        if f is None:
            return {"status": "na"}
        names = {}
        for n in f.get("names") or []:
            k = " ".join(re.findall(r"[а-я0-9a-z]+", normalize(str(n))))
            if k and re.search(r"[а-я]", k):
                names.setdefault(k, str(n).strip("«»\" "))
        if len(names) > 1:
            return {"status": "advice", "message": item["message"].replace("{items}", "«" + "», «".join(names.values()) + "»")}
        return {"status": "ok", "evidence": next(iter(names.values()))} if names else {"status": "na"}

    def _foreign_text(self, item, t, comp, product, ctx):
        lat = len(re.findall(r"[a-z]", t))
        cyr = len(re.findall(r"[а-я]", t))
        return {"status": "manual"} if lat >= 40 and cyr >= 40 else {"status": "na"}
