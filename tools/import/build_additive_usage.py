"""ТР ТС 029/2012, приложения 3–17: где разрешена каждая пищевая добавка → additives.json["usage"]."""
import json, re, subprocess, sys
docx, additives_path, dump = sys.argv[1], sys.argv[2], sys.argv[3]
ANNEXES = {3: "антислеживающие агенты", 4: "антиокислители", 6: "глазирователи", 7: "кислоты и регуляторы кислотности",
           8: "консерванты", 11: "красители", 13: "подсластители", 15: "стабилизаторы, эмульгаторы, наполнители, загустители",
           16: "усилители вкуса и аромата", 17: "фиксаторы окраски", 12: "носители и др. (в добавках, БАД)"}
BAD_ONLY = {12}   # из прил. 12 берём только строки про БАД (сам факт упоминания не ограничивает применение)
CODE = re.compile(r"E\s?(\d{3,4})([a-z])?", re.I)
BAD = re.compile(r"биологически активн|\bбад\b", re.I)
GENERAL = re.compile(r"^(согласно тд|пищевая продукция|все виды пищевой продукции)\b", re.I)
usage = {}
for n, fn in ANNEXES.items():
    out = subprocess.run([sys.executable, "-I", dump, docx, f"Приложение {n}", f"Приложение {n + 1}"],
                         capture_output=True, text=True, check=True).stdout
    last_codes, last_cat = set(), ""
    for line in out.splitlines():
        x = json.loads(line)
        r = x.get("row")
        if not r or len(r) < 2 or r[0].startswith(("Пищевая добавка", "Наименование")):
            continue
        codes = {f"E{m.group(1)}{(m.group(2) or '').lower()}" for m in CODE.finditer(r[0])}
        if not codes and not r[0].strip() and last_codes:
            codes = last_codes                   # строка-продолжение той же добавки
        if not codes:
            continue
        if codes != last_codes:
            last_cat = ""
        last_codes = codes
        # подкатегория («- жидкие») после строки «Биологически активные добавки к пище:» относится к БАД
        if BAD.search(r[1]) and r[1].rstrip().endswith(":"):
            last_cat = r[1]
        elif last_cat and r[1].strip().startswith(("-", "жидк", "тверд", "витамин", "в форме")):
            r = [r[0], last_cat + " " + r[1]] + r[2:]
        else:
            last_cat = ""
        cat = re.sub(r"\s+", " ", r[1]).strip()
        level = re.sub(r"\s+", " ", r[2]).strip() if len(r) > 2 else ""
        if cat.lower().startswith(("см.", "позиция исключена")):
            continue
        for c in codes:
            if n in BAD_ONLY and not BAD.search(cat):
                continue
            u = usage.setdefault(c, {"functions": [], "bad": [], "general": False})
            if fn not in u["functions"]:
                u["functions"].append(fn)
            if BAD.search(cat):
                u["bad"].append({"category": cat, "level": level, "annex": n})
            if GENERAL.search(cat):
                u["general"] = True
d = json.load(open(additives_path))
d["usage"] = usage
d["_meta"]["usage"] = ("Приложения 3, 4, 6, 7, 8, 11, 13, 15, 16, 17 ТР ТС 029/2012: для добавок, упомянутых в этих приложениях, "
                       "указаны виды продукции и максимальные уровни. bad — строки для БАД; general — разрешена «согласно ТД» "
                       "или во всей пищевой продукции")
json.dump(d, open(additives_path, "w"), ensure_ascii=False, indent=1)
only = [c for c, u in usage.items() if not u["bad"] and not u["general"]]
print(len(usage), "добавок в приложениях; с нормой для БАД:", sum(1 for u in usage.values() if u["bad"]),
      "; не для БАД:", len(only))
print("не для БАД:", sorted(only)[:80])
for c in ("E1503", "E551", "E955", "E950", "E951", "E960", "E211", "E202", "E129", "E102", "E171", "E330", "E300"):
    print(c, json.dumps(usage.get(c), ensure_ascii=False)[:300])
