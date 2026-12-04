"""Формы веществ (прил. 7, 9), растения для детей (прил. 10) Единых требований и нормы для детей (МР 2.3.1.0253-21, табл. 21)
→ bad_checker/data/special.json."""
import json, re, sys
sys.path.insert(0, sys.argv[1])                 # корень репозитория — для find_nutrient
from bad_checker.analyzer import find_nutrient
docs = sys.argv[2]
SUB = str.maketrans("₀₁₂₃₄₅₆₇₈₉", "0123456789")
FIX_NAME = {"[]-каротин": "бета-каротин", "-каротин": "бета-каротин", "Витамин PP (ниацин)": "ниацин", "Фолат": "фолиевая кислота", "Метилметионинсульфоний": "метилметионин"}

def rows(path):
    for l in open(path):
        x = json.loads(l)
        if "row" in x:
            yield x["row"]

def split_forms(s):
    """Делить по «;» и «,» вне скобок: «железа (II, III) цитрат, железа фумарат» → 2 формы."""
    out, depth, cur = [], 0, ""
    for ch in s:
        depth += ch == "("; depth -= ch == ")"
        if ch in ";," and depth == 0:
            out.append(cur); cur = ""
        else:
            cur += ch
    out.append(cur)
    return [re.sub(r"\s+", " ", f).strip(" .") for f in out if f.strip(" .")]

def forms_table(path):
    res = {}
    for r in rows(path):
        if not r or r[0] in ("Наименование", "") or r[0].startswith("("):
            continue
        if len(r) < 2:          # «Инозит», «Парааминобензойная кислота»: ячейки с формами нет — форма само вещество
            r = [r[0], r[0]]
        name = FIX_NAME.get(r[0].translate(SUB), r[0].translate(SUB))
        n = find_nutrient(name)
        if not n:
            print("  форма без вещества:", r[0], file=sys.stderr); continue
        res[n["id"]] = {"name": r[0].translate(SUB), "forms": split_forms(r[-1].translate(SUB))}
    return res

adult = forms_table(f"{docs}/r299_annex7.jsonl")
child = forms_table(f"{docs}/r299_annex9.jsonl")

plants = []
for r in rows(f"{docs}/r299_annex10.jsonl"):
    if len(r) >= 3 and r[0].strip().isdigit():
        lat = re.sub(r"\s+сем\..*$", "", r[2]).strip()
        plants.append({"ru": r[1].strip(), "latin": lat, "parts": r[3].strip() if len(r) > 3 else ""})

# МР 2.3.1.0253-21, табл. 21 (каждая колонка возраста отдельно)
AGE_KEYS = {"1 - 2 г": "1-2", "3 - 6 лет": "3-6", "7 - 10 лет": "7-10"}
norms, header = {}, None
for r in rows(f"{docs}/mr_t21_raw.jsonl"):
    if len(r) > 5 and r[2].startswith("0 - 3"):
        if "мальчики" in r:
            cols = []
            prev = None
            for i, c in enumerate(r):
                key = {"мальчики": "11-14m", "девочки": "11-14f", "юноши": "15-17m", "девушки": "15-17f"}.get(c) or AGE_KEYS.get(c)
                cols.append(key)
            header = cols
        continue
    if not header or len(r) != len(header):
        continue
    label = r[1]
    m = re.match(r"([^,]+?)(?:,|\s)\s*(мкг|мг|г)\b", label)
    nm = re.sub(r"\(.*?\)", "", label.split(",")[0]).strip()
    n = find_nutrient({"Фолаты": "фолиевая кислота", "Ниацин": "ниацин"}.get(nm, nm))
    if not n:
        continue
    unit = re.search(r"\b(мкг|мг|г)\b", label)
    vals = {}
    for key, v in zip(header, r):
        if not key or key in vals:
            continue
        v = v.replace(" ", " ")
        f = lambda x: float(x.replace(" ", "").replace(",", "."))
        sex = re.match(r"\s*(\d+(?:[,.]\d+)?)\s*\(м\)\s*/\s*(\d+(?:[,.]\d+)?)\s*\(д\)", v)   # «0,9 (м) / 1,0 (д)»
        rng = re.match(r"\s*(\d+(?:[,.]\d+)?)\s*[-–]\s*(\d+(?:[,.]\d+)?)", v)                # «300 - 350»
        num = re.match(r"\s*(\d+(?:[ ,.]\d+)*)", v)
        if sex:
            vals[key] = {"m": f(sex.group(1)), "f": f(sex.group(2))}
        elif rng:
            vals[key] = [f(rng.group(1)), f(rng.group(2))]
        elif num:
            vals[key] = f(num.group(1))
    if vals and unit:
        k = {"г": 1e6, "мг": 1e3, "мкг": 1}[unit.group(1)] / {"г": 1e6, "мг": 1e3, "мкг": 1}[n["unit"]]
        conv = lambda v: ({s: round(x * k, 4) for s, x in v.items()} if isinstance(v, dict)
                          else [round(x * k, 4) for x in v] if isinstance(v, list) else round(v * k, 4))
        norms[n["id"]] = {"label": label, **{a: conv(v) for a, v in vals.items()}}

out = {
 "_meta": {
  "source": "Единые сан.-эпид. требования (Решение № 299, ред. 28.07.2026), гл. II, разд. 1, п. 55, прил. 7, 9, 10; МР 2.3.1.0253-21 «Нормы физиологических потребностей в энергии и пищевых веществах…», табл. 21; ТР ТС 027/2012, ст. 7, п. 9",
  "forms_adult": "Прил. 7: формы витаминов, витаминоподобных и минеральных веществ для БАД для взрослых",
  "forms_child_under3": "Прил. 9: формы для БАД для детей от 1,5 до 3 лет",
  "plants_children": "Прил. 10: растительное сырьё для БАД для детей от 3 до 14 лет",
  "child_norms": "МР 2.3.1.0253-21, табл. 21: суточная потребность детей по возрастным группам (в единицах справочника nutrients.json); значение — число, диапазон [от, до] (в МР указан интервал) или {m, f} (разные нормы для мальчиков и девочек)",
 },
 "forms_adult": adult, "forms_child_under3": child, "plants_children": plants,
 "plants_under3": ["укроп", "фенхель", "ромашка", "anethum", "foeniculum", "chamomilla", "matricaria"],
 "child_norms": norms,
 "child_limits": {"under3_pct": 50, "pct_100": ["vit_a", "vit_d", "selenium", "copper", "zinc", "iodine", "iron"], "pct_other": 200,
                  "pct_exempt": ["x_пищевые_волокна", "epa", "dha"], "min_age": 1.5},
 "child_allowed_groups": ["Витамины", "Витаминоподобные вещества", "Макроэлементы", "Микроэлементы", "Пищевые волокна",
                          "В т.ч. растворимые", "В т.ч. нерастворимые", "Микроорганизмы"],
 "child_allowed_ids": ["inulin", "fos", "lactulose", "arabinogalactan"],
 "form_synonyms": {"лимоннокисл": "цитрат", "лимонной": "цитрат", "углекисл": "карбонат", "сернокисл": "сульфат",
                   "хлорист": "хлорид", "молочнокисл": "лактат", "уксуснокисл": "ацетат", "ортофосфор": "фосфат",
                   "фосфорн": "фосфат", "яблочн": "малат", "цитрат": "цитрат", "карбонат": "карбонат"},
 "form_stopwords": ["соль", "соли", "кислота", "кислоты", "кислот", "водный", "безводный", "ii", "iii", "vi", "iv", "l", "d", "dl",
                    "и", "его", "ее", "их", "в", "форме", "виде", "комплексы", "на", "основе", "моногидрат", "дигидрат",
                    "тригидрат", "гептагидрат", "гексагидрат", "пентагидрат"],
 "sport_phrase": "специализированн\\w* пищев\\w* продукц\\w* для питания спортсменов",
}
# разделы, которых нет в таблицах-источниках (заполняются вручную по тексту актов) — переносятся из прежнего файла
_old = f"{sys.argv[1]}/bad_checker/data/special.json"
if __import__("os").path.exists(_old):
    prev = json.load(open(_old))
    for key in ("group_sums", "child_under3_bad_excluded", "forms_not_allowed", "forms_sport", "sport_listed_groups"):
        if key in prev:
            out[key] = prev[key]
    out["_meta"] = {**prev.get("_meta", {}), **out["_meta"]}
json.dump(out, open(f"{sys.argv[1]}/bad_checker/data/special.json", "w"), ensure_ascii=False, indent=1)
# исправления названий после импорта (опечатки источника, обрезанные названия, «то же»)
sys.path.insert(0, __import__("os").path.dirname(__file__)); __import__("name_fixes").apply_file('special', f"{sys.argv[1]}/bad_checker/data/special.json")
__import__("runpy").run_path(__import__("os").path.join(__import__("os").path.dirname(__file__), "build_salts.py"), run_name="__main__")   # доли веществ в солях

print("формы (взрослые):", len(adult), "дети до 3:", len(child), "растения для детей:", len(plants), "нормы детей:", len(norms))
for k in ("vit_a", "vit_d", "iron", "zinc", "iodine", "magnesium", "folate", "vit_c"):
    print(k, norms.get(k))
print("магний:", adult.get("magnesium", {}).get("forms", [])[:8])
print("растения:", [p["ru"] for p in plants][:40])
