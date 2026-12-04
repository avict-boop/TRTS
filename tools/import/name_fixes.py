"""Исправления названий в справочниках после импорта из документов (КонсультантПлюс → JSON).

При разборе таблиц теряются символы (ω), подзаголовки попадают в названия, длинные названия режутся,
в латыни встречаются опечатки источника. Исправления собраны здесь, применяются повторно без вреда и
вызываются в конце скриптов сборки (build_nutrients.py, build_prohibited.py, build_special.py):

    python tools/import/name_fixes.py            # исправить bad_checker/data/*.json на месте
"""
import json
import re
import sys
from pathlib import Path

DATA = Path(__file__).resolve().parents[2] / "bad_checker" / "data"

# ---------- Приложение 5: отображаемые названия (официальные остаются в official_name) ----------
NUTRIENT_NAMES = {
    "x_насыщенные_жирные_кислоты_со_средней_дли": "Среднецепочечные жирные кислоты (C8–C14)",
    "x_полиненасыщенные_жирные_кислоты_в_том_чи": "Полиненасыщенные жирные кислоты (ПНЖК)",
    "omega3": "ПНЖК семейства ω-3",
    "x_семейства_6": "ПНЖК семейства ω-6",
    "x_линолевая": "Линолевая кислота",
    "dha": "Докозагексаеновая кислота (ДГК)",
    "carotenoids": "Каротиноиды",
    "carnitine": "L-карнитин",
    "acetyl_carnitine": "Ацетил-L-карнитин (ALC)",
    "vit_u": "Метилметионинсульфоний (витамин U)",
    "x_пектин_камеди_каррагинаны_агар_агар_гумм": "Растворимые пищевые волокна (пектин, камеди, агар-агар и др.)",
    "x_целлюлоза_гемицеллюлоза_лигнин_и_др": "Нерастворимые пищевые волокна (целлюлоза, лигнин и др.)",
    "dihydroquercetin": "Дигидрофлавонолы (дигидрокверцетин)",
    "ginsenosides": "Гинсенозиды (панаксозиды)",
    "oleuropein": "Олеуропеин (иридоиды)",
    "x_асперулозидовая_и_деацетил_асперулозидов": "Асперулозидовая и деацетиласперулозидовая кислоты",
    "x_гумминовые_кислоты": "Гуминовые кислоты",
}
# официальное название — без обрывка «, в том числе» и с исправленными опечатками
OFFICIAL_FIXES = [(r",?\s*в том числе\s*$", ""), (r"\(пана сазиды\)", "(панаксозиды)"), (r"\)катехин", ") катехин"),
                  (r"фосфатидилхолин, \(лецитин\)", "фосфатидилхолин (лецитин)"),
                  (r"геспередин", "гесперидин"), (r"эпигаллокатехин галат", "эпигаллокатехин галлат"), (r"хризофаковая", "хризофановая"),
                  (r"миристолеиновая, пальмитиновая", "миристолеиновая, пальмитолеиновая"),   # пальмитиновая — насыщенная
                  (r"L\. fermentii", "L. fermentum"), (r"деацетил асперулозидовая кислота", "деацетиласперулозидовая кислоты")]
# официальные названия, перепутанные при разборе таблицы (порядок, запятые) — по смыслу документа
OFFICIAL = {
    "catechins": "Флаван-3-олы (катехины): эпигаллокатехин галлат, катехин, эпикатехин, галлокатехин",
    "anthraquinones": "Антраценпроизводные (антрахиноны): алоэ-эмодин, алоин, эмодин, рапонтин, реин, фисцион, хризофановая кислота, сеннозиды A и B",
}
# синонимы для поиска: правильное написание рядом с написанием документа
NUTRIENT_ALIASES = {
    "omega3": ["пнжк семейства ω-3", "ω-3", "омега-3"],
    "x_семейства_6": ["пнжк семейства ω-6", "ω-6", "омега-6", "omega-6", "omega 6"],
    "x_линолевая": ["линолевая кислота", "linoleic acid"],
    "ginsenosides": ["панаксозиды", "гинсенозиды (панаксозиды)"],
    "x_гумминовые_кислоты": ["гуминовые кислоты", "гуминовая кислота", "humic acid"],
    "vit_u": ["метилметионинсульфоний"],
    "x_асперулозидовая_и_деацетил_асперулозидов": ["асперулозидовая кислота", "деацетиласперулозидовая кислота"],
    # соли витаминов и минеральных веществ из прил. 7 — к тому веществу, в строке которого они стоят
    # («кальция пантотенат» — пантотеновая кислота, а не кальций: длинный синоним побеждает «кальция»)
    "pantothenic": ["кальция пантотенат", "кальция d-пантотенат", "натрия пантотенат", "натрия d-пантотенат",
                    "d-пантотенат натрия", "пантотенат натрия"],
    "vit_c": ["кальция аскорбат", "кальция l-аскорбат", "натрия аскорбат", "натрия l-аскорбат", "l-аскорбат натрия",
              "l-аскорбат кальция", "калия аскорбат", "калия l-аскорбат", "аскорбат калия", "l-аскорбат калия",
              "аскорбилпальмитат", "аскорбила пальмитат"],
    "vit_b1": ["тиамина бромид", "тиамин мононитрат", "тиамин гидрохлорид", "тиамина хлорид"],
    "vit_b2": ["натрия рибофлавин-5-фосфат", "рибофлавин-5-фосфат натрия", "рибофлавин-5-фосфат", "рибофлавина фосфат",
               "флавинмононуклеотид"],
    "vit_b6": ["пиридоксин гидрохлорид", "пиридоксаль-5'-фосфат", "пиридоксаль 5-фосфат", "пиридоксаль-5-фосфат моногидрат"],
    "carnitine": ["l-карнитина тартрат", "l-карнитин тартрат", "l-карнитина l-тартрат", "l-карнитина гидрохлорид"],
    "choline": ["холин битартрат", "холинбитартрат", "холинхлорид", "холинцитрат", "холина цитрат"],
    "fluorine": ["натрия фторид", "калия фторид", "кальция фторид", "натрия монофторфосфат"],
    "boron": ["борная кислота", "натрия борат"],
    "potassium": ["калия глюконат", "калия бикарбонат", "калия лактат", "калия малат", "калия глицерофосфат", "калия гидроксид",
                  "калия карбонат", "калия l-пироглутамат", "калия пироглутамат", "калия пидолат", "калия гидрокарбонат",
                  "калиевые соли", "калиевая соль", "калия фосфат", "калия ортофосфат"],
    # аудит 2026-12-04: названия из прил. 7, которые находились не у того вещества или не находились вовсе
    "magnesium": ["магния-калия цитрат", "калия-магния цитрат", "магниевая соль", "магниевые соли", "магния l-лизинат",
                  "магния лизинат", "magnesium lysinate"],
    "calcium": ["кальциевые соли", "кальциевая соль", "кальция l-лизинат", "кальция лизинат", "calcium lysinate"],
    "zinc": ["цинка l-лизинат", "цинка лизинат", "zinc lysinate"],
    "copper": ["меди лизиновый комплекс", "меди l-лизинат", "меди лизинат"],
    "iron": ["натрий-железа дифосфат", "натрия-железа дифосфат", "железа-натрия дифосфат", "натрия железа дифосфат"],
    "selenium": ["селенистая кислота", "selenious acid"],
    "molybdenum": ["натрия молибдат", "аммония молибдат", "калия молибдат"],
    "iodine": ["натрия йодид", "натрия йодат", "йодказеин", "йод-казеин"],
}
DROP_ALIAS = re.compile(r",?\s*в том числе\s*$")
# синонимы, ошибочно попавшие к другому веществу (ацетил-L-карнитин — своя запись acetyl_carnitine)
WRONG_ALIASES = {"carnitine": {"ацетил-l-карнитин", "acetyl-l-carnitine"}}
# группы: без сносок и обрывков; подгруппы — под общим названием
GROUPS = {"Аминокислоты": "Незаменимые аминокислоты", "Заменимые": "Заменимые аминокислоты", "Дисахариды <1>": "Дисахариды",
          "Полисахариды, в том числе": "Полисахариды", "В т.ч. растворимые": "Пищевые волокна", "В т.ч. нерастворимые": "Пищевые волокна",
          "Фенольные кислоты в том числе": "Фенольные кислоты", "Флавононы и флавонолы": "Флавоноиды"}
GROUP_BY_ID = {"anthraquinones": "Другие фенольные соединения", "hypericin": "Другие фенольные соединения",
               "mangiferin": "Другие фенольные соединения"}   # не фенольные кислоты: антраценпроизводные, нафтодиантроны, ксантоны

# ---------- Приложение 7 ТР ТС 021/2011: латынь и части растений ----------
LATIN_SOURCE = {
    "p32": "Baliospermum montanum (Willd.) Müll. Arg.", "p82": "Vicia angustifolia, V. sativa", "p86": "Inula britannica L.",
    "p138": "Aethusa cynapium L.", "p174": "Nymphaea caerulea", "p254": "Argyreia nervosa (Hawaiian Baby Woodrose)",
    "p298": "Phragmites australis Trin. ex Steud.", "p303": "Ungernia sewertzowii (Regel) B.Fedtsch.", "s16": "Turnera diffusa",
    "s1": "Aralia elata (Miq.) Seem. = Aralia mandshurica Rupr. et Maxim.",
    "s17": "Eleutherococcus senticosus (Rupr. et Maxim.) Maxim. = Acanthopanax senticosus (Rupr. et Maxim.) Harms",
}
LATIN_ALIASES = {"p32": ["baliospermum montanum"], "p298": ["phragmites australis"], "p303": ["ungernia sewertzowii"],
                 "s1": ["aralia elata", "aralia mandshurica"], "s17": ["acanthopanax senticosus"], "s16": ["turnera diffusa"],
                 "p82": ["vicia angustifolia"], "p174": ["nymphaea caerulea"]}
NAMES = {"p34": ["плаун-баранец", "плаун баранец"]}
PARTS_FIX = [(r"C\.esculentum", "C. esculentum")]


def fix_nutrients(d):
    for n in d["items"]:
        if n.get("official_name"):
            for a, b in OFFICIAL_FIXES:
                n["official_name"] = re.sub(a, b, n["official_name"])
            o = OFFICIAL.get(n["id"], n["official_name"])
            while o.count("(") > o.count(")"):
                o += ")"
            n["official_name"] = o[:1].upper() + o[1:]
        if n["id"] in NUTRIENT_NAMES:          # полное официальное название (если было обрезано) остаётся в official_name
            n["name"] = NUTRIENT_NAMES[n["id"]]
        if n.get("official_name") == n["name"]:
            del n["official_name"]
        n["group"] = GROUP_BY_ID.get(n["id"], GROUPS.get(n.get("group"), n.get("group")))
        # порядок синонимов сохраняется (от него зависит, какое вещество найдётся первым); новые — в конец
        al = [re.sub(r"\(нарингин, геспередин\)$", "(нарингин, гесперидин))", DROP_ALIAS.sub("", a)).strip() for a in n.get("aliases", [])]
        al += NUTRIENT_ALIASES.get(n["id"], [])
        al = [a for a in al if a.lower() not in WRONG_ALIASES.get(n["id"], set())]
        n["aliases"] = list(dict.fromkeys(a for a in al if a))
    return d


# исключение «кроме …» относится только к названному виду: «кроме Каладиума съедобного C. esculentum (корневище)»
EXCEPT_SPECIES = {"p121": ["съедобн", "esculent"]}


def fix_prohibited(d):
    items = d["items"]
    for i, p in enumerate(items):
        if p["id"] in EXCEPT_SPECIES:
            p["except_species"] = EXCEPT_SPECIES[p["id"]]
        if p["id"] in LATIN_SOURCE:
            p["latin_source"] = LATIN_SOURCE[p["id"]]
        if p["id"] in LATIN_ALIASES:
            p["latin"] = list(dict.fromkeys((p.get("latin") or []) + LATIN_ALIASES[p["id"]]))
        if p["id"] in NAMES:
            p["names"] = NAMES[p["id"]] + [x for x in p["names"] if x not in NAMES[p["id"]] and " - " not in x]
        if (p.get("parts") or "").strip() in ('- " -', '-"-', "- “ -", "то же"):     # «то же» — как у предыдущей строки
            p["parts"] = items[i - 1].get("parts")
        for a, b in PARTS_FIX:
            if p.get("parts"):
                p["parts"] = re.sub(a, b, p["parts"])
        if p.get("latin_source"):
            p["latin_source"] = re.sub(r"\s*\n\s*", " ", p["latin_source"])
    return d


# Приложение 10 Единых требований (растения для детских БАД): опечатки источника
PLANT_LATIN = [(r"Gaerth$", "Gaertn."), (r"Rubus ideaus", "Rubus idaeus"), (r"\(cyn\. Malva Mauritiana\)", "(син. Malva mauritiana)"),
               (r"Plantago lanceolate", "Plantago lanceolata"), (r"Tilia cordata Mill$", "Tilia cordata Mill.")]
PLANT_PARTS = [(r"Листья подорожника \(Plantaginis herba\)", "Листья подорожника (Plantaginis folium)"), (r"Lavadulae", "Lavandulae"), (r"Hyppophaes", "Hippophaes"), (r"Ribi nigri", "Ribis nigri")]
DITTO = ("то же", "-\"-", '- " -', "")


def fix_special(d):
    plants = d["plants_children"]
    for i, pl in enumerate(plants):
        # «то же» — как в предыдущей строке таблицы (пустые части — у повторённого названия того же растения)
        if (pl.get("latin") or "").strip().lower() in DITTO[:3]:
            pl["latin"] = plants[i - 1]["latin"]
        if i and (pl.get("parts") or "").strip().lower() in DITTO:
            pl["parts"] = plants[i - 1]["parts"]
        pl["latin"] = (pl.get("latin") or "").strip().rstrip(",").strip()
        for a, b in PLANT_LATIN:
            pl["latin"] = re.sub(a, b, pl["latin"])
        for a, b in PLANT_PARTS:
            pl["parts"] = re.sub(a, b, pl["parts"])
        pl["parts"] = pl["parts"][:1].upper() + pl["parts"][1:]
    d["child_allowed_groups"] = [g for g in d["child_allowed_groups"] if not g.startswith("В т.ч.")]
    return d


FIXERS = {"nutrients": fix_nutrients, "prohibited": fix_prohibited, "special": fix_special}


def apply_file(name, path):
    """Исправить один собранный файл (вызывается в конце скриптов сборки)."""
    p = Path(path)
    d = FIXERS[name](json.loads(p.read_text(encoding="utf-8")))
    p.write_text(json.dumps(d, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")


def apply(names=("nutrients", "prohibited", "special")):
    for name in names:
        p = DATA / f"{name}.json"
        d = FIXERS[name](json.loads(p.read_text(encoding="utf-8")))
        p.write_text(json.dumps(d, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        print(f"{name}.json: названия исправлены")


if __name__ == "__main__":
    apply(tuple(sys.argv[1:]) or ("nutrients", "prohibited", "special"))
