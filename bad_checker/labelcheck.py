"""Проверка этикетки по списку требований (rules.json → label_check).

Каждое требование получает статус:
  ok — выполнено; fail — ошибка (становится замечанием в отчёте); advice — рекомендация;
  manual — проверить вручную (по тексту не определить); info — справочно; na — не применяется.
У ошибок есть готовая формулировка исправления (fix) и место, куда её вставить (where).
Логика повторена в site/js/engine.js (checkLabelItems) — результаты сверяет tests/test_js_parity.py.
"""
from __future__ import annotations

import re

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


class LabelChecker:
    def __init__(self, rules: dict, match_nutrient, tech_re: re.Pattern):
        self.cfg = rules["label_check"]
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
        out = []
        for item in self.cfg["items"]:
            res = {"status": "na"} if item["id"] in skip else getattr(self, "_" + item["type"])(item, t, comp, product, ctx)
            if item.get("soft") and res["status"] == "fail":   # документ не требует безусловно — рекомендация
                res = {**res, "status": "advice"}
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
                        "missing": res["status"] in ("fail", "advice") and bool(res.get("missing"))})
        return out

    @staticmethod
    def _ev(t, m, n=70):
        return t[m.start(): m.start() + n].strip()

    # ---------- типы требований ----------
    def _require(self, item, t, comp, product, ctx):
        hit = _first(item["patterns"], t)
        if not hit:
            short = _first(item.get("short", []), t)
            if short:
                return {"status": "advice", "message": item["short_message"], "evidence": self._ev(t, short, 40)}
            return {"status": "fail", "missing": True}
        if item.get("need"):
            win = t[hit.start(): hit.end() + item.get("window", 80)]
            if not _first(item["need"], win):
                return {"status": "fail", "message": item["quality_message"], "evidence": self._ev(t, hit)}
        return {"status": "ok", "evidence": self._ev(t, hit)}

    def _composition_head(self, item, t, comp, product, ctx):
        if len(product.ingredients) < 2:
            return {"status": "na"}
        hit = _first(item["patterns"], t)
        return {"status": "ok", "evidence": self._ev(t, hit, 40)} if hit else {"status": "fail", "missing": True}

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
        country, foreign = self._find_country(win)
        if not country:   # «Страна изготовления: Турция» — в другом месте этикетки
            m = re.search(r"страна\w*[^.;\n]{0,40}", t)
            if m:
                country, foreign = self._find_country(m.group(0))
        if country:
            ctx.update(country=country, foreign=foreign)
            return {"status": "ok", "evidence": self._ev(t, hit, 90)}
        if _first([rx for _, rx in self.latin], win):
            ctx.update(foreign=True, country=None)
            return {"status": "fail", "message": item["latin_message"], "evidence": self._ev(t, hit, 90)}
        return {"status": "fail", "message": item["quality_message"], "evidence": self._ev(t, hit, 90)}

    def _importer(self, item, t, comp, product, ctx):
        if not ctx["foreign"]:
            return {"status": "na"}
        hit = _first(item["patterns"], t)
        if hit:
            return {"status": "ok", "evidence": self._ev(t, hit, 90)}
        return {"status": "fail", "missing": True, "message": item["message"].replace("{country}", f" ({ctx['country'].capitalize()})" if ctx["country"] else "")}

    def _fact(self, item, t, comp, product, ctx):
        v = (getattr(product, "facts", None) or {}).get(item["fact"])
        if v == "есть":
            return {"status": "ok", "evidence": "видно на изображении (ИИ)"}
        hit = _first(item["patterns"], t)
        if hit:
            return {"status": "ok", "evidence": self._ev(t, hit, 40)}
        if v == "нет":
            return {"status": "fail"}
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
        with_amount, without = set(), []
        for i in product.ingredients:
            n = self.match_nutrient(i.name)[0]
            if n and i.amount is not None:
                with_amount.add(n["id"])
        for i in product.ingredients:
            n = self.match_nutrient(i.name)[0]
            if (n and i.amount is None and n.get("min_15", True) and n["id"] not in with_amount
                    and not self.tech_re.search(i.name) and getattr(i, "role", None) != "excipient"):
                without.append(n["name"])
        if without:
            return {"status": "fail", "message": item["message"].replace("{items}", _fmt_list(without)), "items": _fmt_list(without)}
        return {"status": "ok", "evidence": f"указано для {len(with_amount)}"} if with_amount else {"status": "na"}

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
            code = "E" + m.group(1) + m.group(2)
            codes.append(code)
            if not words.search(seg) and not words.search(after):
                missing.append(code)
        if not codes:
            return {"status": "na"}
        if missing:
            return {"status": "fail", "message": item["message"].replace("{items}", _fmt_list(missing)), "items": _fmt_list(missing)}
        return {"status": "ok", "evidence": _fmt_list(codes)}

    _UNIT = r"(таблет|капсул|саше|пакет|драже|порци|пастил|стик|мерн)"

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
        hit = _first(item["patterns"], t)
        if hit:
            return {"status": "ok", "evidence": self._ev(t, hit)}
        return {"status": "fail", "missing": True, "message": item["message"].replace("{match}", _ecode(_word(comp, trig)))}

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
        return {"status": "advice", "message": item["message"].replace("{name}", name.strip("«»\" "))}

    def _forbid(self, item, t, comp, product, ctx):
        hits = [m.group(0) for p in item["patterns"] for m in [re.search(p, t)] if m]
        if hits:
            return {"status": "fail", "message": item["message"].replace("{match}", "», «".join(dict.fromkeys(hits)))}
        return {"status": "ok"}

    def _manual(self, item, t, comp, product, ctx):
        return {"status": "manual"}

    def _units(self, item, t, comp, product, ctx):
        """Положение о единицах величин: пробел между числом и единицей, без точки после обозначения; витамины — в СИ, а не только в МЕ."""
        raw = self._raw
        nospace = list(dict.fromkeys(m.group(0) for m in re.finditer(r"\d+(?:[.,]\d+)?(?:мг|мкг|мл|г|кг)(?![а-яА-ЯёЁa-zA-Z])", raw)))[:3]
        dots = list(dict.fromkeys(m.group(0) for m in re.finditer(r"\d+(?:[.,]\d+)?\s?(?:мг|мкг|мл|г|кг)\.(?=\s*[а-яё0-9(,;])", raw)))[:3]
        iu = [i.name for i in product.ingredients if i.unit == "МЕ" and i.amount is not None]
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
        if v == "нет":
            return {"status": "fail"}
        return {"status": "manual", "message": item["manual_message"]}

    def _pkg_images(self, item, t, comp, product, ctx):
        f = self._pkg(product)
        if f is None or not f.get("images"):
            return {"status": "na"}
        missing = []
        for img in f["images"]:
            words = [w for w in re.findall(r"[а-яa-z]+", normalize(str(img))) if len(w) >= 4]
            if words and not any(w[:max(4, len(w) - 2)] in t or w[:max(4, len(w) - 2)] in comp for w in words):
                missing.append(str(img))
        if missing:
            return {"status": "advice", "message": item["message"].replace("{items}", _fmt_list(missing)), "items": _fmt_list(missing)}
        return {"status": "ok", "evidence": _fmt_list([str(x) for x in f["images"]])}

    def _pkg_list(self, item, t, comp, product, ctx):
        f = self._pkg(product)
        if f is None:
            return {"status": "na"}
        vals = [str(x) for x in (f.get(item["fact"]) or []) if str(x).strip()]
        if vals:
            return {"status": "fail", "message": item["message"].replace("{items}", "; ".join(dict.fromkeys(vals)))}
        return {"status": "ok"}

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
