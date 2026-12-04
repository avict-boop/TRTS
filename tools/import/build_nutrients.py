"""Собрать bad_checker/data/nutrients.json из Приложения 5 (разобранного parse_annex5.py)."""
import json, re, sys
annex = json.load(open(sys.argv[1]))
old = {n["id"]: n for n in json.load(open(sys.argv[2]))["items"]}
out_path = sys.argv[3]

FIX = {"-каротин": "Бета-каротин", "-галактозидаза": "Альфа-галактозидаза", "-ситостерин": "Бета-ситостерин", "-ситостерол-D-гликозид": "Бета-ситостерол-D-гликозид"}
SKIP_GROUPS = {"Ферменты", "Пептиды"}
# id существующих записей по официальному названию
MAP = {"Витамин C": "vit_c", "Витамин B1": "vit_b1", "Витамин B2": "vit_b2", "Витамин B6": "vit_b6", "Витамин PP": "niacin",
       "Фолиевая кислота": "folate", "Витамин B12": "vit_b12", "Пантотеновая кислота": "pantothenic", "Биотин": "biotin",
       "Витамин A": "vit_a", "Витамин E": "vit_e", "Витамин D": "vit_d", "Витамин K": "vit_k", "Бета-каротин": "beta_carotene",
       "Ликопин": "lycopene", "Лютеин": "lutein", "L-Карнитин": "carnitine", "Коэнзим Q10 (убихинон)": "coq10",
       "Кальций": "calcium", "Фосфор": "phosphorus", "Магний": "magnesium", "Железо": "iron", "Цинк": "zinc", "Йод": "iodine",
       "Селен": "selenium", "Медь": "copper", "Молибден (VI)": "molybdenum", "Хром (III)": "chromium", "Марганец": "manganese",
       "Таурин": "taurine", "Кофеин": "caffeine", "Глюкозамин": "glucosamine", "Хондроитинсульфат": "chondroitin"}
# дополнительные синонимы для новых веществ (ru + en и др.)
EXTRA = {
 "Инозит (B8)": ("inositol", ["инозит", "инозитол", "мио-инозитол", "миоинозитол", "мио-инозит", "витамин b8", "inositol", "myo-inositol", "myoinositol", "inozitol", "inosit"]),
 "Астаксантин": ("astaxanthin", ["астаксантин", "astaxanthin", "astaksantin"]),
 "Зеаксантин": ("zeaxanthin", ["зеаксантин", "zeaxanthin", "zeaksantin"]),
 "Каротиноиды, в том числе": ("carotenoids", ["каротиноиды", "carotenoids"]),
 "Ацетил-L-Карнитин (ALC)": ("acetyl_carnitine", ["ацетил-l-карнитин", "ацетилкарнитин", "acetyl-l-carnitine", "alcar"]),
 "Липоевая кислота": ("lipoic_acid", ["липоевая кислота", "альфа-липоевая кислота", "тиоктовая кислота", "alpha-lipoic acid", "lipoic acid", "ala (alpha lipoic)", "alfa lipoik asit"]),
 "Метилметионин-сульфоний (U)": ("vit_u", ["метилметионин", "витамин u", "s-метилметионин"]),
 "Оротовая кислота (B13)": ("orotic_acid", ["оротовая кислота", "витамин b13", "orotic acid"]),
 "Холин": ("choline", ["холин", "холина битартрат", "холина хлорид", "choline", "choline bitartrate", "kolin"]),
 "Парааминобензойная кислота": ("paba", ["парааминобензойная кислота", "пабк", "витамин b10", "paba", "para-aminobenzoic acid"]),
 "Калий": ("potassium", ["калий", "калия цитрат", "калия хлорид", "potassium", "potassium citrate", "kalium", "potasyum"]),
 "Кремний": ("silicon", ["кремний", "silicon", "silica", "кремния диоксид"]),
 "Кобальт": ("cobalt", ["кобальт", "cobalt"]),
 "Фтор": ("fluorine", ["фтор", "фторид натрия", "fluoride", "sodium fluoride"]),
 "Ванадий": ("vanadium", ["ванадий", "vanadium"]),
 "Бор": ("boron", ["бор", "boron", "бора цитрат"]),
 "Серебро": ("silver", ["серебро", "silver", "коллоидное серебро"]),
 "Ресвератрол": ("resveratrol", ["ресвератрол", "trans-ресвератрол", "resveratrol", "trans-resveratrol"]),
 "Синефрин": ("synephrine", ["синефрин", "p-синефрин", "synephrine", "p-synephrine", "sinefrin"]),
 "Арбутин": ("arbutin", ["арбутин", "arbutin"]),
 "Гидрохинон": ("hydroquinone", ["гидрохинон", "hydroquinone"]),
 "Гиперицин": ("hypericin", ["гиперицин", "hypericin"]),
 "Флавоноиды": ("flavonoids", ["флавоноиды", "flavonoids", "биофлавоноиды", "bioflavonoids", "цитрусовые биофлавоноиды"]),
 "В т.ч. флавонолы": ("flavonols", ["кверцетин", "рутин", "кемпферол", "мирицетин", "quercetin", "rutin", "kaempferol"]),
 "В т.ч. дигидрофлавонолы (дигидрокверцетин, дигидрокемпферол)": ("dihydroquercetin", ["дигидрокверцетин", "таксифолин", "taxifolin", "dihydroquercetin"]),
 "Флаволигнаны (силибин, силидианин, силихристин и др.)": ("flavolignans", ["силибин", "силимарин", "silybin", "silymarin", "silibinin"]),
 "Изофлавоны (генистеин, дайдзеин, глицитеин) или изофлавонгликозиды (генистин, дайдзин, глицитин)": ("isoflavones", ["изофлавоны", "генистеин", "дайдзеин", "isoflavones", "genistein", "daidzein"]),
 "Антоцианы": ("anthocyanins", ["антоцианы", "антоцианозиды", "anthocyanins", "anthocyanosides"]),
 "Проантоцианидины": ("proanthocyanidins", ["проантоцианидины", "олигомерные проантоцианидины", "proanthocyanidins", "opc"]),
 "Индол-3-карбинол": ("i3c", ["индол-3-карбинол", "indole-3-carbinol", "i3c"]),
 "Теобромин": ("theobromine", ["теобромин", "theobromine"]),
 "Теофиллин": ("theophylline", ["теофиллин", "theophylline"]),
 "Бетулин": ("betulin", ["бетулин", "betulin"]),
 "Гинсенозиды (пана сазиды)": ("ginsenosides", ["гинсенозиды", "ginsenosides"]),
 "Глицирризиновая кислота": ("glycyrrhizin", ["глицирризиновая кислота", "глицирризин", "glycyrrhizin", "glycyrrhizic acid"]),
 "в том числе иридоиды Олеуропеин": ("oleuropein", ["олеуропеин", "oleuropein"]),
 "Гарпагозид": ("harpagoside", ["гарпагозид", "harpagoside"]),
 "Аллицин": ("allicin", ["аллицин", "allicin"]),
 "Бетаин": ("betaine", ["бетаин", "бетаина гидрохлорид", "betaine", "tmg", "trimethylglycine"]),
 "Гамма-оризанол": ("oryzanol", ["гамма-оризанол", "оризанол", "gamma-oryzanol"]),
 "Гидроксилимонная кислота": ("hca", ["гидроксилимонная кислота", "hydroxycitric acid", "hca"]),
 "Гидроксиметилбутират": ("hmb", ["гидроксиметилбутират", "hmb", "beta-hydroxy beta-methylbutyrate"]),
 "Карнозин": ("carnosine", ["карнозин", "l-карнозин", "carnosine", "l-carnosine"]),
 "Креатин": ("creatine", ["креатин", "креатина моногидрат", "creatine", "creatine monohydrate", "kreatin"]),
 "Куркумин": ("curcumin", ["куркумин", "куркуминоиды", "curcumin", "curcuminoids", "kurkumin"]),
 "Ментол": ("menthol", ["ментол", "menthol"]),
 "Серотонин": ("serotonin", ["серотонин", "serotonin"]),
 "Схизандрин": ("schisandrin", ["схизандрин", "schisandrin"]),
 "Фикоцианины": ("phycocyanin", ["фикоцианин", "фикоцианины", "phycocyanin"]),
 "Фукоидан": ("fucoidan", ["фукоидан", "fucoidan"]),
 "Хлорофилл": ("chlorophyll", ["хлорофилл", "хлорофиллин", "chlorophyll", "chlorophyllin"]),
 "Цитруллин": ("citrulline", ["цитруллин", "l-цитруллин", "citrulline", "l-citrulline"]),
 "Элеутерозиды": ("eleutherosides", ["элеутерозиды", "eleutherosides"]),
 "Янтарная кислота": ("succinic_acid", ["янтарная кислота", "succinic acid"]),
 "Гиалуроновая кислота": ("hyaluronic_acid", ["гиалуроновая кислота", "гиалуронат натрия", "hyaluronic acid", "sodium hyaluronate", "hyaluronan"]),
 "Хитозан": ("chitosan", ["хитозан", "chitosan"]),
 "Бета-глюканы": ("beta_glucans", ["бета-глюканы", "бета-глюкан", "beta-glucan", "beta glucan"]),
 "Эйкозапентаеновая кислота (ЭПК)": ("epa", ["эйкозапентаеновая кислота", "эпк", "epa", "eicosapentaenoic acid"]),
 "Докозагексаеновая (ДГК) кислота": ("dha", ["докозагексаеновая кислота", "дгк", "dha", "docosahexaenoic acid"]),
 "Конъюгированная линолевая кислота": ("cla", ["конъюгированная линолевая кислота", "cla", "conjugated linoleic acid"]),
 "Сквален": ("squalene", ["сквален", "squalene"]),
 "Глицин": ("glycine", ["глицин", "glycine", "glisin"]),
 "Аргинин": ("arginine", ["аргинин", "l-аргинин", "arginine", "l-arginine"]),
 "Глутамин": ("glutamine", ["глутамин", "l-глутамин", "glutamine", "l-glutamine"]),
 "Глутаминовая кислота": ("glutamic_acid", ["глутаминовая кислота", "l-глутаминовая кислота", "glutamic acid", "l-glutamic acid"]),
 "Глюкозаминоглюканы": ("glycosaminoglycans", ["глюкозаминоглюканы", "глюкозаминогликаны", "гликозаминогликаны", "glycosaminoglycans"]),
 "Орнитин": ("ornithine", ["орнитин", "l-орнитин", "ornithine"]),
 "Лизин": ("lysine", ["лизин", "l-лизин", "lysine", "l-lysine"]),
 "Триптофан": ("tryptophan", ["триптофан", "l-триптофан", "tryptophan", "l-tryptophan"]),
 "В т.ч. флавоны": ("flavones", ["лютеолин", "апигенин", "диосметин", "байкалин", "байкалеин", "luteolin", "apigenin", "diosmin", "diosmetin", "baicalin"]),
 "В т.ч. флаваноны": ("flavanones", ["гесперидин", "геспередин", "нарингин", "нарингенин", "hesperidin", "naringin", "naringenin"]),
 "В т.ч. флаван-3-олы": ("catechins", ["катехины", "эпигаллокатехин галлат", "эпигаллокатехин галат", "эгкг", "catechins", "egcg", "epigallocatechin gallate"]),
 "Бактерии рода Bifidobacterium": ("bifidobacteria", ["бифидобактерии", "бифидобактерий", "bifidobacterium", "bifidobacteria", "b. bifidum", "b. longum", "b. breve", "b. infantis", "b. lactis", "bifidobacterium lactis"]),
 "Бактерии рода Lactobacillus": ("lactobacilli", ["лактобактерии", "лактобактерий", "лактобациллы", "lactobacillus", "lactobacilli", "l. acidophilus", "l. rhamnosus", "l. casei", "l. plantarum", "l. reuteri", "lactobacillus acidophilus", "lactobacillus rhamnosus"]),
 "Бактерии рода Lactococcus": ("lactococci", ["лактококки", "lactococcus", "streptococcus thermophilus", "стрептококк термофильный"]),
 "Propionibacterium shermanii": ("propionibacteria", ["пропионовокислые бактерии", "propionibacterium", "propionibacterium shermanii"]),
 "Натрий": ("sodium", ["натрий", "sodium"]),
 "Глюкоза": ("glucose", ["глюкоза", "декстроза", "glucose", "dextrose"]),
 "Фруктоза": ("fructose", ["фруктоза", "fructose"]),
 "Сахароза": ("sucrose", ["сахароза", "sucrose"]),
 "Лактоза": ("lactose", ["лактоза", "лактозы моногидрат", "lactose"]),
 "Мальтоза": ("maltose", ["мальтоза", "maltose"]),
 "Ксилит": ("xylitol", ["ксилит", "xylitol"]),
 "Сорбит": ("sorbitol", ["сорбит", "сорбитол", "sorbitol"]),
 "Маннит": ("mannitol", ["маннит", "маннитол", "mannitol"]),
 "Эритрит": ("erythritol", ["эритрит", "эритритол", "erythritol"]),
 "Лактулоза": ("lactulose", ["лактулоза", "lactulose"]),
 "D-Рибоза": ("ribose", ["d-рибоза", "рибоза", "d-ribose", "ribose"]),
 "Фруктоолигосахара": ("fos", ["фруктоолигосахариды", "фруктоолигосахара", "fos", "fructooligosaccharides"]),
 "Арабиногалактан": ("arabinogalactan", ["арабиногалактан", "arabinogalactan"]),
 "Фосфолипиды": ("phospholipids", ["фосфолипиды", "фосфатидилхолин", "фосфатидилсерин", "phospholipids", "phosphatidylcholine", "phosphatidylserine"]),
 "Бета-ситостерин": ("beta_sitosterol", ["бета-ситостерин", "бета-ситостерол", "beta-sitosterol"]),
 "Альфа-линоленовая": ("ala_omega3", ["альфа-линоленовая кислота", "alpha-linolenic acid"]),
 "Гамма-линоленовая": ("gla", ["гамма-линоленовая кислота", "gamma-linolenic acid", "gla"]),
 "Семейства -3": ("omega3", ["омега-3", "омега 3", "омега-3 пнжк", "omega-3", "omega 3", "omega-3 fatty acids"]),
 "Ксантоны": ("mangiferin", ["мангиферин", "mangiferin"]),
 "Антраценпроизводные": ("anthraquinones", ["антрахиноны", "антраценпроизводные", "антрагликозиды", "алоин", "эмодин", "сеннозиды", "anthraquinones", "aloin", "emodin", "sennosides"]),
 "Тирозол": ("tyrosol", ["гидрокситирозол", "тирозол", "hydroxytyrosol", "tyrosol"]),
 "Гидроксикоричные кислоты (хлорогеновая": ("chlorogenic", ["хлорогеновая кислота", "chlorogenic acid"]),
 "Валереновая кислота": ("valerenic", ["валереновая кислота", "valerenic acid"]),
 "Танины": ("tannins", ["танины", "дубильные вещества", "tannins"]),
 "Тригонеллин": ("trigonelline", ["тригонеллин", "trigonelline"]),
 "Полифруктозаны (инулин и др.)": ("inulin", ["инулин", "inulin"]),
}
MIN15_GROUPS = {"Витамины", "Витаминоподобные вещества", "Макроэлементы", "Микроэлементы", "Простые фенолы",
                "Фенольные кислоты в том числе", "Флавононы и флавонолы", "Полимерные фенольные соединения", "Алкалоиды",
                "Терпеноиды", "Другие соединения", "Микроорганизмы", "Производные моносахаридов"}
SHORT = {"bifidobacteria": "Бифидобактерии (Bifidobacterium)", "lactobacilli": "Лактобактерии (Lactobacillus)",
         "lactococci": "Лактококки, Streptococcus thermophilus", "propionibacteria": "Пропионовокислые бактерии",
         "flavonols": "Флавонолы (кверцетин, рутин и др.)", "flavones": "Флавоны (лютеолин, апигенин и др.)",
         "flavanones": "Флаваноны (гесперидин, нарингин и др.)", "catechins": "Катехины (ЭГКГ и др.)",
         "isoflavones": "Изофлавоны", "anthraquinones": "Антрахиноны (алоин, эмодин)", "phospholipids": "Фосфолипиды",
         "chlorogenic": "Хлорогеновая кислота и др."}
# родительный падеж минералов: «железа сахарат», «кальция пируват» (формы солей из прил. 7)
GENITIVE = {"iron": ["железа"], "calcium": ["кальция"], "magnesium": ["магния"], "zinc": ["цинка"], "copper": ["меди"],
            "manganese": ["марганца"], "chromium": ["хрома"], "selenium": ["селена"], "molybdenum": ["молибдена"]}
UNITS = {"г": "г", "мг": "мг", "мкг": "мкг", "мг рэ": "мг", "мг тэ": "мг", "мкг рэ": "мкг"}
F = {"г": 1e6, "мг": 1e3, "мкг": 1.0}

def parse_val(raw, fallback_unit=None):
    """'2,5 г' / '10 мкг (400 МЕ)' / '300 <2> мкг' / '5 х 108 КОЕ/сут.' → (number, unit) или (None, None)."""
    s = raw.replace("\n", " ").replace("<2>", "").strip()
    if not s or s in ("-", '-"-') or s.lower().startswith("по доказан"):
        return None, None
    m = re.match(r"(\d+(?:[.,]\d+)?)\s*[хx]\s*10\s*(\d+)\s*КОЕ", s)
    if m:
        return float(m.group(1).replace(",", ".")) * 10 ** int(m.group(2)), "КОЕ"
    m = re.match(r"10(\d+)\s*КОЕ", s)
    if m:
        return 10 ** int(m.group(1)), "КОЕ"
    m = re.match(r"(\d+(?:[.,]\d+)?)\s*(г|мг|мкг)?\b", s)
    if not m:
        return None, None
    return float(m.group(1).replace(",", ".")), (m.group(2) or fallback_unit)

def sex_values(raw):
    """'18 мг для женщин\\n10 мг для мужчин' → {'женщин': (18,'мг'), 'мужчин': (10,'мг')}"""
    out = {}
    for part in raw.split("\n"):
        m = re.search(r"(женщин|мужчин)", part)
        if m:
            out[m.group(1)] = parse_val(part)
    return out

items, seen = [], set()
group = ""
lin = 0
for row in annex:
    name = FIX.get(row["name"], row["name"]).strip()
    if name == "-линоленовая":
        name = "Альфа-линоленовая кислота" if lin == 0 else "Гамма-линоленовая кислота"; lin += 1
    g = row["group"]
    if any(name.startswith(s) for s in SKIP_GROUPS) or name in ("Аминокислоты", "Незаменимые", "Заменимые"):
        continue
    a_raw, u_raw = row["adequate_raw"], row["upper_raw"]
    a_sex, u_sex = sex_values(a_raw), sex_values(u_raw)
    a, au = parse_val(a_raw)
    u, uu = parse_val(u_raw, au)
    if a is None and u is None:
        continue
    if au is None and uu:           # «Синефрин | 5 | 30», «D-Рибоза | 0,2 | 1,0» — единица из соседних строк
        au = uu
    if au is None:
        au = uu = {"Синефрин": "мг", "D-Рибоза": "г", "Асперулозидовая и деацетил асперулозидовая кислота": "мг"}.get(name, "мг")
    uu = uu or au
    unit = au if au in F or au == "КОЕ" else "мг"
    conv = lambda v, un: None if v is None else (v if un == unit or unit == "КОЕ" else v * F[un] / F[unit])
    entry_id, aliases = None, []
    # точное совпадение названия, а не префикс: «Глутамин» ≠ «Глутаминовая кислота», «Глюкозамин» ≠ «Глюкозаминоглюканы»
    extra = EXTRA.get(name) or next((v for k, v in EXTRA.items() if re.sub(r"\s*\(.*?\)", "", k) == re.sub(r"\s*\(.*?\)", "", name)), None)
    if name in MAP:
        entry_id = MAP[name]
    elif extra:
        entry_id, aliases = extra
    else:
        base = re.sub(r"\s*\(.*?\)", "", name).strip()
        entry_id = "x_" + re.sub(r"\W+", "_", base.lower()).strip("_")[:40]
        aliases = [base.lower()]
    if entry_id in seen:                   # одна запись на строку прил. 5: повтор id — ошибка сопоставления, а не повод пропустить строку
        sys.exit(f"Повтор id {entry_id} для строки «{name}» — проверьте MAP/EXTRA")
    seen.add(entry_id)
    item = {"id": entry_id, "name": re.sub(r"^(В т\.ч\.|в том числе)\s*", "", name).strip(), "group": g, "unit": unit,
            "adequate": conv(a, au), "upper": conv(u, uu),
            "source_text": {"adequate": a_raw.replace("\n", " "), "upper": u_raw.replace("\n", " ")}}
    # мужчины/женщины: для проверки «не менее 15% АУП» — меньший АУП, для ВДУ — больший (нарушение) и меньший (предупреждение)
    if a_sex:
        vals = [conv(v, un) for v, un in a_sex.values()]
        item["adequate"] = min(vals); item["adequate_by_sex"] = {k: conv(*v) for k, v in a_sex.items()}
    if u_sex:
        vals = [conv(v, un) for v, un in u_sex.values()]
        item["upper"] = max(vals); item["upper_min"] = min(vals); item["upper_by_sex"] = {k: conv(*v) for k, v in u_sex.items()}
    ms = re.search(r"спортсмен\w*\s*[-–]?\s*(\d+(?:[.,]\d+)?)\s*(г|мг|мкг)", u_raw)
    if ms:   # «(в СПП для спортсменов - 5 г)» — ВДУ для специализированной продукции для спортсменов
        item["upper_sport"] = conv(float(ms.group(1).replace(",", ".")), ms.group(2))
    if "спортсмен" in (name + a_raw + u_raw).lower() and "только" in (name + a_raw + u_raw).lower():
        item["sport_only"] = True
    if entry_id in old:
        o = old[entry_id]
        item["aliases"] = o["aliases"] + [a for a in GENITIVE.get(entry_id, []) if a not in o["aliases"]]
        for k in ("iu_to_unit", "upper_by_source"):
            if k in o: item[k] = o[k]
        if unit != o["unit"]:   # витамин A: в документе мг РЭ, в справочнике мкг — оставим мкг
            k = F[unit] / F[o["unit"]]
            item["unit"] = o["unit"]
            for f in ("adequate", "upper", "upper_min"):
                if item.get(f) is not None: item[f] = item[f] * k
    else:
        item["aliases"] = sorted(set(aliases + [item["name"].lower()]), key=lambda a: (-len(a), a))
    for f in ("adequate", "upper", "upper_min"):
        if isinstance(item.get(f), float) and item[f].is_integer(): item[f] = int(item[f])
    if len(item["name"]) > 45 or entry_id in SHORT:
        item["official_name"] = item["name"]
        item["name"] = SHORT.get(entry_id, re.sub(r"\s*\(.*$", "", item["name"])[:45])
    # «не менее 15% АУП» — для биологически активных веществ; не для сахаров, волокон, жиров и аминокислот как
    # пищевых/вспомогательных компонентов (иначе наполнитель «сахароза 0,5 г» стал бы нарушением)
    item["min_15"] = g in MIN15_GROUPS
    items.append(item)

# вещества старого справочника, которых нет в таблице, — оставить с пометкой
for oid, o in old.items():
    if oid not in seen:
        o = dict(o); o["note"] = "Нет в Приложении 5 — значения не подтверждены документом"; o["min_15"] = False; items.append(o)

meta = {
 "source": "Единые санитарно-эпидемиологические и гигиенические требования к продукции (товарам), подлежащей санитарно-эпидемиологическому надзору (контролю), утв. Решением Комиссии Таможенного союза от 28.05.2010 № 299 (ред. от 28.07.2026), глава II, раздел 1, Приложение 5 «Величины суточного потребления пищевых и биологически активных веществ для взрослых в составе СПП и БАД к пище»",
 "short_source": "Единые сан.-эпид. требования (Решение Комиссии ТС № 299), гл. II, разд. 1, прил. 5",
 "requirement": "Содержание биологически активных веществ в суточной дозе БАД, указанной в рекомендациях по применению, должно составлять не менее 15% адекватного уровня потребления и не превышать верхний допустимый уровень (там же, гл. II, разд. 1, п. 55)",
 "status": "Значения перенесены из текста документа (КонсультантПлюс, ред. от 28.07.2026). Синонимы названий (в т.ч. иностранные) добавлены для поиска и не являются частью документа.",
 "fields": "adequate — адекватный уровень потребления (АУП) в сутки; upper — верхний допустимый уровень (ВДУ), null — не установлен; upper_min — меньший из ВДУ для мужчин/женщин; source_text — значения как в документе; sport_only — допускается только в СПП для спортсменов; min_15 — применяется требование «не менее 15% АУП» (биологически активные вещества)",
}
json.dump({"_meta": meta, "items": items}, open(out_path, "w"), ensure_ascii=False, indent=1)
# исправления названий после импорта (опечатки источника, обрезанные названия, «то же»)
sys.path.insert(0, __import__("os").path.dirname(__file__)); __import__("name_fixes").apply_file('nutrients', out_path)

print(len(items), "веществ")
for it in items:
    if it["id"] in MAP.values() or it["id"].startswith("x_") or it.get("sport_only") or "upper_by_sex" in it:
        print(f'{it["id"]:<18} {it["name"][:40]:<40} {it["adequate"]} / {it.get("upper")} {it["unit"]} {"[спорт]" if it.get("sport_only") else ""} {it.get("upper_by_sex","")}')
