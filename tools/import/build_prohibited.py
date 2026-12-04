"""Собрать bad_checker/data/prohibited.json из Приложения 7 к ТР ТС 021/2011 (docx_dump.py → jsonl)."""
import json, re, sys
rows = [json.loads(l) for l in open(sys.argv[1])]
old = {i["id"]: i for i in json.load(open(sys.argv[2]))["items"]}
out_path = sys.argv[3]
BASIS = "ТР ТС 021/2011, прил. 7, п. {sec}"

AUTHOR_STOP = {"sp", "spp", "var", "et", "ex", "subsp", "f", "l", "ssp"}
LATIN_FIX = {"adinis": "adonis", "solatium": "solanum"}          # опечатки в тексте документа


def latin_names(s):
    """'Ficaria calthifolia Reichenb., F. verna Huds.' → ['ficaria calthifolia', 'ficaria verna']; 'Aconitum L.' → ['aconitum'].

    Видовой эпитет может быть набран с заглавной («Vicia Angustifolia») — это опечатка документа, а не автор:
    автор вида оканчивается точкой (Nutt., Seem.) или стоит после эпитета.
    """
    s = re.sub(r"\(.*?\)", lambda m: " ; " + m.group(0)[1:-1].replace("=", ";") + " ; ", s)
    out, genus = [], None
    for idx, part in enumerate(re.split(r"[,;=\n]| и ", s)):
        toks = re.findall(r"[A-Za-z][A-Za-z-]*\.?", part.strip())
        if not toks:
            continue
        g = toks[0]
        if re.fullmatch(r"[A-Z][a-z]?\.", g):              # сокращённый род: «F. verna», «Ch. borysthenicus»
            if not genus:
                continue
            g = genus
        elif not g[0].isupper():
            continue
        g = g.rstrip(".")
        genus = g
        sp = None
        if len(toks) > 1:
            t = toks[1]
            if not t.endswith(".") and t.lower() not in AUTHOR_STOP and re.fullmatch(r"[A-Za-z-]{3,}", t) and \
                    (t[0].islower() or re.search(r"(a|us|um|is|ii|i|ens|ans|oides|ata|osa|ica|ia|ea|um)$", t.lower())):
                sp = t.lower()
        g = LATIN_FIX.get(g.lower(), g.lower())
        # после первого названия без видового эпитета — это фамилии авторов («Pierre ex Beile», «K. Schum.»),
        # кроме явных родовых записей «Anemone sp.», «Aconitum L.»
        if out and not sp and not re.search(r"\b(sp|spp|L)\.", part):
            continue
        out.append(f"{g} {sp}" if sp else g)
    return list(dict.fromkeys(out))


RU_FIX = {"дело": "делосперма"}                                 # в документе название обрезано
RU_DROP = {"ним"}                                               # совпадает с местоимением; поиск по латыни/«neem»


def ru_names(s):
    """«Мак (армянский, прицветниковый)» → ['мак', 'мак армянский', 'мак прицветниковый']."""
    s = re.sub(r"\s+", " ", s.replace("<*>", "")).strip()
    head, _, inner = s.partition("(")
    names = [p.strip().lower() for p in re.split(r"[,;]", head) if p.strip()]
    base = names[0].split()[0] if names else ""
    for p in re.split(r"[,;]", inner.rstrip(") ")):
        p = p.strip().lower()
        if not p:
            continue
        if len(p.split()) == 1 and re.search(r"(ский|ный|вый|ий|ой|ая|ое|ые)$", p) and base:
            p = f"{base} {p}"                                  # прилагательное без существительного
        names.append(p)
    names = [RU_FIX.get(n, n) for n in names if len(n) >= 3 and n not in RU_DROP]
    return list(dict.fromkeys(names))


ALL_PARTS = ("все части", "все тело", "все виды, все части")
items, by_name, synonyms = [], {}, []
sec = None
for x in rows:
    if "p" in x:
        m = re.match(r"(1\.\d)\.", x["p"])
        if m: sec = m.group(1)
        continue
    r = x["row"]
    if sec not in ("1.1", "1.2") or len(r) < 3 or r[1].startswith(("Русское", "Название")):
        continue
    num, ru, lat = r[0], r[1], r[2]
    parts = r[3] if len(r) > 3 else "Все части"
    if lat.startswith("См."):
        synonyms.append((ru, lat[3:].strip(), sec)); continue
    if not num.rstrip(".").replace(".", "").isdigit():
        continue
    iid = f"{'p' if sec == '1.1' else 's'}{num.rstrip('.')}"
    lat_names = [n for n in latin_names(lat) if n not in ("hawaiian",)]
    if "Hawaiian" in lat:
        lat_names.append("hawaiian baby woodrose")
    if iid == "p5":
        lat_names.append("neem")
    item = {"id": iid, "names": ru_names(ru), "latin": lat_names, "latin_source": lat, "parts": parts,
            "category": "растение", "section": sec, "basis": BASIS.format(sec=sec)}
    if sec == "1.1":
        item["note"] = "Растение содержит психотропные, наркотические, сильнодействующие или ядовитые вещества"
        item["severity"] = "critical"
    else:
        item["note"] = "Не допускается в однокомпонентных БАД (в многокомпонентных — допустимо)"
        item["rule"] = "not_single_component"
        item["severity"] = "warning"
    if iid == "p8":   # акация: гуммиарабик (камедь акации, E414) — разрешённая пищевая добавка
        item["exceptions"] = ["гуммиарабик", "гумми арабик", "камедь акации", "акациевая камедь", "gum arabic", "acacia gum",
                              "gum acacia", "acacia senegal gum", "e414", "е414"]
    items.append(item)
    for n in item["names"]:
        by_name.setdefault(re.sub(r"\s+", " ", n), item)
# синонимы «См. …»
for ru, target, sec in synonyms:
    tl = re.sub(r"\s+", " ", re.sub(r"\s*\(.*?\)", "", target.lower())).strip()
    words = [w[:5] for w in tl.split()]
    t = by_name.get(tl) or next((i for n, i in by_name.items() if n.startswith(tl[:12])), None) or \
        next((i for n, i in by_name.items() if all(any(nw.startswith(w) for nw in n.split()) for w in words)), None) or \
        next((i for i in items if any(l.split()[0].startswith(m.group(1).lower()) for l in i["latin"] for m in [re.search(r"\(([A-Z][a-z]+)", target)] if m)), None) or \
        next((i for n, i in by_name.items() if n == tl.split()[0]), None)
    if t:
        t["names"] += [n for n in ru_names(ru) if n not in t["names"]]
    else:
        print("синоним без цели:", ru, "→", target, file=sys.stderr)

# ручные синонимы, которые не сопоставились автоматически (особые дефисы/опечатки в документе)
MANUAL = {"p225": (["кава-кава", "кава кава"], ["kava", "kava kava", "kava-kava", "kavalactones"])}
for i in items:
    if i["id"] in MANUAL:
        i["names"] += MANUAL[i["id"]][0]; i["latin"] += MANUAL[i["id"]][1]
    if "cyclamen" in " ".join(i["latin"]):
        i["names"].append("дряква аджарская")
# иностранные названия из прежнего справочника (английские, китайские, турецкие…) — по латинскому роду
name_index = {}
for i in items:
    for l in i["latin"]:
        name_index.setdefault(l.lower(), []).append(i)
SKIP_OLD = {"cascara_high", "synephrine_high"}   # теперь нормируются Приложением 5 (антрагликозиды, синефрин)
for o in old.values():
    if o["id"] in SKIP_OLD:
        continue
    targets = {}
    for l in o.get("latin", [])[:1]:                      # только основное латинское название записи
        l = l.lower()
        if not re.fullmatch(r"[a-z]+( [a-z-]+)?", l):
            continue
        # с видом — только точное совпадение вида; без вида — род
        for t in name_index.get(l, []) if " " in l else [t for k, v in name_index.items() if k.split()[0] == l for t in v]:
            targets[id(t)] = t
    for t in targets.values():
        t["latin"] += [l for l in o.get("latin", []) if l.lower() not in [x.lower() for x in t["latin"]]]
        t["names"] += [n for n in o.get("names", []) if n not in t["names"] and len(n) > 4]
        t.setdefault("merged_from", []).append(o["id"])

# разделы 1.3–1.8 (текстом) и вещества из других актов
EXTRA = [
 {"id": "animal_ladybird", "names": ["божья коровка"], "latin": ["coccinella septempunctata", "coccinella"], "parts": "Все тело", "category": "объект животного происхождения", "section": "1.3", "note": "Запрещённый объект животного происхождения", "severity": "critical"},
 {"id": "animal_scorpion", "names": ["скорпион"], "latin": ["scorpiones", "scorpion"], "parts": "Все тело", "category": "объект животного происхождения", "section": "1.3", "note": "Запрещённый объект животного происхождения", "severity": "critical"},
 {"id": "animal_lytta", "names": ["шпанская мушка", "шпанские мушки", "кантаридин"], "latin": ["lytta", "lytta vesicatoria", "cantharis", "spanish fly", "cantharidin"], "parts": "Все тело", "category": "объект животного происхождения", "section": "1.3", "note": "Запрещённый объект животного происхождения", "severity": "critical"},
 {"id": "prion_tissue", "names": ["мозг крупного рогатого скота", "спинной мозг", "мясо механической обвалки", "вытопленный жир жвачных"], "latin": ["bovine brain", "spinal cord", "mechanically separated meat"], "parts": "—", "category": "ткани животных (риск прионных заболеваний)", "section": "1.3", "note": "Специфический материал, повышающий риск передачи прионовых заболеваний (ТГЭ)", "severity": "critical"},
 {"id": "gelatin_ruminant", "names": ["желатин"], "latin": ["gelatin", "gelatine", "jelatin"], "parts": "—", "category": "материал жвачных животных", "section": "1.3", "note": "Желатин от жвачных животных запрещён, кроме вырабатываемого из шкур. Проверьте происхождение желатина (документы изготовителя)", "severity": "info"},
 {"id": "endocrine_organs", "names": ["надпочечники", "гипофиз", "щитовидная железа животных", "паращитовидная железа", "тимус", "вилочковая железа", "половые железы животных", "семенники", "яичники животных", "плацента животных"], "latin": ["adrenal", "pituitary", "thyroid gland", "thymus", "orchic", "ovary", "glandular"], "parts": "—", "category": "органы эндокринной системы животных", "section": "1.5", "note": "Гормоны животного происхождения и органы эндокринной системы животных при наличии гормональной активности", "severity": "critical"},
 {"id": "micro_bacillus", "names": ["бациллы"], "latin": ["bacillus coagulans", "bacillus subtilis", "bacillus licheniformis", "bacillus cereus", "bacillus polymyxa", "bacillus polimyxa", "bacillus megaterium", "bacillus megatherium", "bacillus thuringiensis", "lactobacillus coagulans", "b. coagulans", "b. subtilis", "b. licheniformis", "b. cereus", "clostridium", "bacillus"], "parts": "—", "category": "микроорганизм", "section": "1.7", "note": "Спорообразующие микроорганизмы родов Bacillus (в т.ч. B. coagulans, B. subtilis) и Clostridium запрещены в БАД", "severity": "critical"},
 {"id": "micro_other", "names": ["энтерококк", "энтерококки", "кишечная палочка"], "latin": ["enterococcus", "escherichia", "e. coli", "corynebacterium", "enterococcus faecium", "enterococcus faecalis"], "parts": "—", "category": "микроорганизм", "section": "1.7", "note": "Микроорганизмы родов Escherichia, Enterococcus, Corynebacterium запрещены в БАД", "severity": "critical"},
 {"id": "micro_candida", "names": ["кандида", "аспергилл", "пеницилл", "стрептомицет", "актиномицет"], "latin": ["candida", "streptomyces", "aspergillus", "penicillium"], "parts": "—", "category": "грибы", "section": "1.8", "note": "Жизнеспособные дрожжеподобные грибы рода Candida, актиномицеты, стрептомицеты, микроскопические плесневые грибы", "severity": "critical",
  # п. 1.8 — о жизнеспособных организмах: инактивированные (автолизат, экстракт) — не под запретом; без указания — уточнить
  "viability": {"inactive": "инактивирован|неживы|нежизнеспособн|убиты|автолизат|экстракт|ферментированн\\w* продукт|inactivated|heat[- ]killed", "live": "(?<![а-я])живы|(?<!не)жизнеспособн|(?<![а-я])кое(?![а-я])|cfu|пробиотик"}},
]
for e in EXTRA:
    e["basis"] = BASIS.format(sec=e["section"])
    items.append(e)
# п. 55 Единых требований: психотропные, наркотические, ядовитые, сильнодействующие и допинговые (WADA)
KEEP = {"dmaa", "dnp", "sibutramine", "sildenafil", "meldonium", "hormones", "human_tissue"}
for k in KEEP:
    if k in old:
        o = dict(old[k]); o.pop("severity", None)
        if k == "human_tissue":
            o["section"] = "1.6"; o["basis"] = "ТР ТС 021/2011, прил. 7, п. 1.6"
        elif k == "hormones":
            o["section"] = "1.5"; o["basis"] = "ТР ТС 021/2011, прил. 7, п. 1.5; WADA"
        else:
            o["basis"] = "Единые сан.-эпид. требования, гл. II, разд. 1, п. 55 (сильнодействующие, психотропные, допинговые вещества по списку WADA); " + o["basis"]
        o["severity"] = "critical"; o["parts"] = "—"
        items.append(o)
meta = {
 "source": "ТР ТС 021/2011 «О безопасности пищевой продукции» (Решение Комиссии ТС от 09.12.2011 № 880, ред. от 22.04.2024), Приложение 7 «Перечень растений и продуктов их переработки, объектов животного происхождения, микроорганизмов, грибов и биологически активных веществ, запрещённых для использования в составе БАД к пище»; Единые сан.-эпид. требования (Решение № 299), гл. II, разд. 1, п. 55",
 "status": "Растения разделов 1.1 и 1.2 перенесены из таблиц документа полностью; разделы 1.3–1.8 описаны в документе текстом и переведены в поисковые записи. Иностранные и дополнительные названия добавлены для поиска.",
 "fields": "names — русские названия (с учётом окончаний); latin — латинские/иностранные названия (целые слова); parts — запрещённые части растения по документу; section — пункт приложения 7; rule=not_single_component — не допускается в однокомпонентных БАД; severity — critical (нарушение), warning, info",
}
json.dump({"_meta": meta, "items": items}, open(out_path, "w"), ensure_ascii=False, indent=1)
# исправления названий после импорта (опечатки источника, обрезанные названия, «то же»)
sys.path.insert(0, __import__("os").path.dirname(__file__)); __import__("name_fixes").apply_file('prohibited', out_path)

from collections import Counter
print(len(items), Counter(i["section"] if "section" in i else "?" for i in items))
