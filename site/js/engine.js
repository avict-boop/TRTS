/*
 * Движок проверки состава БАД — JavaScript-версия bad_checker (Python).
 * Логика и коды замечаний совпадают с Python-версией; справочники общие
 * (bad_checker/data/*.json). Работает в браузере и в Node.js.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.BadEngine = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // ---------- регулярные выражения в стиле Python ----------------------------
  const W = "[\\p{L}\\p{N}_]";
  const UB = `(?:(?<!${W})(?=${W})|(?<=${W})(?!${W}))`;
  /** Python-регэксп (\b, \w — Unicode) → JS RegExp. */
  function pyRe(src, flags = "") {
    let out = "", i = 0, inClass = false;
    while (i < src.length) {
      const c = src[i];
      if (c === "\\" && i + 1 < src.length) {
        const n = src[i + 1];
        if (n === "b" && !inClass) out += UB;
        else if (n === "w") out += inClass ? "\\p{L}\\p{N}_" : W;
        else out += c + n;
        i += 2;
        continue;
      }
      if (c === "[" && !inClass) inClass = true;
      else if (c === "]" && inClass) inClass = false;
      out += c; i += 1;
    }
    return new RegExp(out, "u" + flags);
  }
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  // ---------- нормализация и разбор ------------------------------------------
  const LATIN_ACCENTED_RE = /[\u00c0-\u024f\u1e00-\u1eff]/g;
  // дроби и лигатуры: «½» не должно превращаться в «1», «ﬁ» — в «f»; «…» и «№» остаются как есть
  const COMPAT = { "½": "1/2", "¼": "1/4", "¾": "3/4", "⅓": "1/3", "⅔": "2/3", "ﬀ": "ff", "ﬁ": "fi", "ﬂ": "fl", "ﬃ": "ffi", "ﬄ": "ffl", "ß": "ss" };
  const COMPAT_RE = new RegExp("[" + Object.keys(COMPAT).join("") + "]", "g");
  function stripLatinAccents(text) {
    return text.replace(LATIN_ACCENTED_RE, (ch) => {
      const d = ch.normalize("NFKD");
      return d.length > 1 && d.charCodeAt(0) < 128 ? d[0] : ch;
    }).replace(COMPAT_RE, (ch) => COMPAT[ch]);
  }
  function normalize(text) {
    // Турецкие İ/ı приводим к обычной i (OCR их тоже часто путает)
    text = String(text).replace(/İ/g, "i").replace(/I\u0307/g, "i").toLowerCase().replace(/ı/g, "i").replace(/\u0307/g, "");
    text = stripLatinAccents(text.replace(/ё/g, "е"));
    text = text.replace(/[–—]/g, "-");
    return text.replace(/\s+/g, " ").trim();
  }

  const UNIT_ALIASES = {
    "мг": "мг", "mg": "мг", "㎎": "мг",
    "мкг": "мкг", "mcg": "мкг", "µg": "мкг", "μg": "мкг", "ug": "мкг", "㎍": "мкг",
    "г": "г", "гр": "г", "g": "г",
    "ме": "МЕ", "iu": "МЕ", "me": "МЕ", "ui": "МЕ", "i.e.": "МЕ", "ie": "МЕ",
    "кое": "КОЕ", "cfu": "КОЕ",
    "毫克": "мг", "微克": "мкг", "克": "г", "国际单位": "МЕ",
  };
  const LATIN_UNITS = new Set(["mg", "mcg", "µg", "μg", "ug", "g", "iu", "ui", "ie", "i.e.", "cfu", "㎎", "㎍"]);
  const UNIT_RE = Object.keys(UNIT_ALIASES).sort((a, b) => b.length - a.length).map(esc).join("|");
  const AMOUNT_RE = new RegExp(
    `(?<num>(?<![\\p{L}\\d.,])\\d{1,3}(?:[ \\u00a0\\u202f]\\d{3})+(?:[.,]\\d+)?|(?<!\\d)\\d+(?:[.,]\\d+)*(?:\\s*[x×х]\\s*10\\^?\\d+)?)\\s*(?<unit>${UNIT_RE})\\.?(?![а-яa-z])` +
    "(?!\\s*/\\s*(?:кг|л|дм|kg|l)(?![а-яa-z])|\\s*/\\s*100\\s*(?:г|мл|g|ml)(?![а-яa-z]))", "iu");   // «2000 мг/кг», «160 мг/л» — концентрация, а не количество

  function toFloat(num, unit = "") {
    num = num.replace(/[ \u00a0\u202f]/g, "");
    if (LATIN_UNITS.has(unit.toLowerCase()) && /^\d{1,3}(,\d{3})+$/.test(num)) num = num.replace(/,/g, "");
    num = num.replace(/,/g, ".");
    const m = num.match(/^([\d.]+)[x×х]10\^?(\d+)/);
    if (m) return parseFloat(m[1]) * 10 ** parseInt(m[2], 10);
    return parseFloat(num);
  }

  const strip = (s, chars) => {
    let a = 0, b = s.length;
    while (a < b && chars.includes(s[a])) a++;
    while (b > a && chars.includes(s[b - 1])) b--;
    return s.slice(a, b);
  };

  const SUPER = { "⁰": "0", "¹": "1", "²": "2", "³": "3", "⁴": "4", "⁵": "5", "⁶": "6", "⁷": "7", "⁸": "8", "⁹": "9" };
  const BIG_NUMBER_RE = /(?<!\d)(\d+(?:[.,]\d+)?)\s*(млрд|миллиард[\p{L}]*|billion|bn|млн|миллион[\p{L}]*|million)\.?\s*(?=(?:кое|cfu)(?![\p{L}\p{N}_]))/giu;
  /** «5×10⁹ КОЕ» и «5 млрд КОЕ» → «5×10^9 КОЕ» (для пробиотиков). */
  function normalizeAmounts(text) {
    text = text.replace(/10([⁰¹²³⁴⁵⁶⁷⁸⁹]+)/g, (_, d) => "10^" + [...d].map((c) => SUPER[c]).join(""));
    return text.replace(BIG_NUMBER_RE, (_, n, w) => `${n} x 10^${/^(млрд|миллиард|billion|bn)/i.test(w) ? 9 : 6} `);
  }

  // «Магний 100–900 мг», «Магний от 100 до 900 мг» — нижняя граница диапазона стоит перед количеством, это не часть названия
  const RANGE_TAIL = /(?:^|(?<=\s))(?:от\s*)?(\d+(?:[.,]\d+)?)\s*(?:[-–—]|до)\s*$/iu;
  // «Магний -100 мг» — минус вплотную к числу (а «Магний - 100 мг» — разделитель)
  const NEG_TAIL = /(?:^|(?<=\s))[-−]$/u;
  /** Текст перед количеством → [он же без нижней границы диапазона или минуса, нижняя граница, был ли минус]. */
  function amountPrefix(prefix, amount) {
    const m = RANGE_TAIL.exec(prefix);
    if (m && !prefix.slice(0, m.index).trimEnd().endsWith("№")) {
      const lo = toFloat(m[1]);
      if (lo < amount) return [prefix.slice(0, m.index), lo, false];
    }
    if (NEG_TAIL.test(prefix)) return [prefix.slice(0, -1), null, true];
    return [prefix, null, false];
  }

  function parseIngredient(raw) {
    raw = strip(normalizeAmounts(raw), " \t.;,");
    if (!raw) return null;
    const m = AMOUNT_RE.exec(raw);
    if (!m) return { name: raw, amount: null, unit: null, raw };
    const amount = toFloat(m.groups.num, m.groups.unit);
    const [prefix, lo, neg] = amountPrefix(raw.slice(0, m.index), amount);
    let name = strip(prefix, " -:–—(\t");
    if (!name) name = strip(raw.slice(m.index + m[0].length), " -:–—)\t");
    const unit = UNIT_ALIASES[m.groups.unit.toLowerCase()];
    return { name, amount, unit, raw, amount_min: lo, negative: neg };
  }

  const NAME_JUNK_LEAD = /^(?:[\s|*'"‘’“”`~^°•·_\-–—:;,.\][{}<>!]+|\d+(?:[.,]\d+)?\s*%\s*[*^]*)+/u;
  const NAME_JUNK_TAIL = /[\s|*'"‘’“”`~^°•·_\-–—:;,([{<!\]}]+$/u;
  const NAME_LONE_DIGIT = /^\d\s+(?=[A-ZА-ЯЁ])/u; // «1 Магний» — рамка таблицы, распознанная как цифра
  const AMOUNT_RE_G = new RegExp(AMOUNT_RE.source, "giu");

  const PCT_AFTER_RE = /^[\s|*]*(?:(?:α-?)?(?:ТЭ|НЭ|РЭ|ДФЭ|ФЭ|TE|NE|RE|DFE|RAE)\.?[\s|*]*)?(?:\([^)]{0,20}\)[\s|*]*)?\(?\s*(\d{1,4}(?:[.,]\d+)?)\s*%/u;
  function pctAfter(segment, pos) {
    const m = PCT_AFTER_RE.exec(segment.slice(pos, pos + 40));
    return m ? parseFloat(m[1].replace(",", ".")) : null;
  }

  // ячейка таблицы о норме, а не название: «АУП не установлен», «% от АУП**» (аудит 17.12, D04)
  const NORM_CELL = /^\s*(?:\d+(?:[.,]\d+)?\s*%\s*)?(?:от\s+)?(?:ауп|русп|нфп|рсп|вду)(?:\s+не\s+(?:установлен|определ)\S*)?[\s*]*$/iu;
  const INCL_TAIL = /,\s*в\s+(?:том\s+числе|т\.\s?ч\.?)\s*:?\s*(?:\||\d)/iu;
  /** Текст без переносов склеен в одну строку: в название попал хвост предыдущей ячейки — «52². Другие омега-3» → «Другие омега-3». */
  function lastSentence(name) {
    let depth = 0, cut = -1;
    for (let i = 0; i < name.length; i++) {
      const ch = name[i];
      if (ch === "(" || ch === "[") depth++;
      else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
      else if (ch === "." && depth === 0 && !/(?:^|[^\p{L}])\p{L}$/u.test(name.slice(0, i))) {
        const m = /^\s+(?=[А-ЯЁA-Z])/u.exec(name.slice(i + 1));
        if (m) cut = i + 1 + m[0].length;
      }
    }
    return cut > 0 && name.length - cut >= 3 ? name.slice(cut) : name;
  }
  /** Компонент без количества в склеенном в одну строку тексте: «экстракт токоферола. При употреблении БАД…» —
   *  компонент — первая фраза, дальше начинается следующий раздел (у строки с количеством — наоборот, lastSentence). */
  const IN_HEAD_RE = /(?:^|[.!?]\s+)состав(?:\s+[^.:;,]{1,40})?\s*:\s*(?=\S)/iu;
  function firstSentence(name) {
    let depth = 0;
    for (let i = 0; i < name.length; i++) {
      const ch = name[i];
      if (ch === "(" || ch === "[") depth++;
      else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
      else if (ch === "." && depth === 0 && !/(?:^|[^\p{L}])\p{L}$/u.test(name.slice(0, i)) && /^\s+[А-ЯЁA-Z]/u.test(name.slice(i + 1)))
        return name.slice(0, i).trim().length >= 3 ? name.slice(0, i) : name;
    }
    return name;
  }
  function cleanName(name) {
    if (name.includes("|")) {
      const cells = name.split("|").filter((c) => strip(c, " \t*%.,;:_-") && !NORM_CELL.test(c));
      name = cells.length ? cells[cells.length - 1] : "";
    }
    name = lastSentence(name.replace(/\|/g, " ")).replace(NAME_JUNK_LEAD, "").replace(NAME_JUNK_TAIL, "").replace(NAME_LONE_DIGIT, "");
    return name.replace(/\s+/g, " ").trim();
  }
  const joinHyphenated = (t) => t.replace(/([а-яёa-z])[-‐]\s*\n\s*(?=[а-яёa-z])/gu, "$1");

  function makeTextTools(rules, L, isNutrient = null) {
    const head = pyRe(rules.composition_head, "i");
    const section = pyRe(rules.label_section, "i");
    const contentHead = pyRe(rules.content_head, "i"), contentSkip = pyRe(rules.content_skip, "i");
    const headSticky = pyRe("^(?:" + rules.composition_head.replace(/^\^/, "") + ")", "i");
    const ocrFixes = (rules.ocr_fixes || []).map((f) => ({
      re: pyRe(f.pattern, "g" + ((f.flags || "").includes("i") ? "i" : "")),
      repl: f.replace.replace(/\\(\d)/g, "$$$1"), note: f.note || f.pattern,
    }));

    /** Перечень через запятую → части по запятым вне скобок (с учётом вложенных) и не внутри «1,5». */
    /** Перечень через запятую, где количество (одно) — только у последнего компонента или его нет вовсе:
        «сахар, подсластитель E955, витамин C — 60 мг» → три компонента. */
    function listWithLastAmount(part) {
      const amounts = splitTopLevel(part).map((x) => AMOUNT_RE.test(normalizeAmounts(x)));
      // «ПНЖК Омега-3, в том числе | 320 мг» — итоговая строка таблицы, а не перечень (аудит 17.12, D08)
      if (INCL_TAIL.test(part)) return false;
      return amounts.length > 1 && amounts.filter(Boolean).length <= 1 && !amounts.slice(0, -1).some(Boolean);
    }
    function splitTopLevel(text) {
      const parts = [];
      let cur = "", depth = 0;
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === "(" || ch === "[") depth++;
        else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
        if (ch === "," && depth === 0 && !(i + 1 < text.length && /\d/.test(text[i + 1]) && i && /\d/.test(text[i - 1]))) { parts.push(cur); cur = ""; }
        else cur += ch;
      }
      parts.push(cur);
      return parts.map((x) => x.trim()).filter(Boolean);
    }
    /** «25 мг ТЭ 50 мг ТЭ» — «ТЭ» (токоферолов эквивалент), «РЭ», «НЭ», «ДФЭ» уточняют единицу, это не название вещества. */
    const UNIT_QUALIFIER = /(\d\s*(?:мг|мкг|г))\s*(?:α-?|альфа-?)?(?:тэ|рэ|нэ|дфэ)(?![\p{L}])/giu;
    function splitSegment(segment) {
      segment = strip(normalizeAmounts(segment).replace(UNIT_QUALIFIER, "$1"), " \t.;,");
      const matches = [...segment.matchAll(AMOUNT_RE_G)];
      // без количества: после заголовка «Состав:» внутри фразы («…к пище. Состав: мальтит E965») — компонент, иначе — первая фраза
      if (!matches.length) { const h = IN_HEAD_RE.exec(segment); segment = h ? segment.slice(h.index + h[0].length) : firstSentence(segment); }
      if (matches.length <= 1) {
        const ing = parseIngredient(segment);
        if (!ing) return [];
        ing.name = cleanName(ing.name) || ing.name;
        if (!strip(ing.name, " \t.;,|*") || NORM_CELL.test(ing.name.replace(/\|/g, " "))) return [];
        ing.label_pct = matches.length ? pctAfter(segment, matches[0].index + matches[0][0].length) : null;
        return [ing];
      }
      const out = [];
      let prev = 0;
      for (const m of matches) {
        const amount = toFloat(m.groups.num, m.groups.unit);
        const [prefix, lo, neg] = amountPrefix(segment.slice(prev, m.index), amount);
        const name = cleanName(prefix);
        prev = m.index + m[0].length;
        if (!name) { L(`  пропущено количество без названия «${m[0]}» (альтернативная запись)`); continue; }
        out.push({ name, amount, unit: UNIT_ALIASES[m.groups.unit.toLowerCase()],
          raw: `${name} ${m[0]}`, label_pct: pctAfter(segment, m.index + m[0].length), amount_min: lo, negative: neg });
      }
      L(`  строка таблицы разделена на ${out.length} компонент(а): ${out.map((i) => i.raw).join(" | ")}`);
      return out;
    }

    /** Название строки таблицы, перенесённое на несколько строк макета (аудит 17.12, D07):
     *  «Флаволигнаны» / «(в пересчете   50 мг   100 мг» / «на силибин)» → «Флаволигнаны (в пересчете на силибин) 50 мг 100 мг». */
    function joinWrappedNames(lines) {
      const out = [];
      for (let i = 0; i < lines.length; i++) {
        const a = lines[i].trim(), b = (lines[i + 1] || "").trim();
        if (/^[А-ЯЁA-Z][\p{L}\s-]{2,40}$/u.test(a) && b.startsWith("(")) {
          const closed = /^(\([^()\d|]*\))\s*(?:\|\s*)?(\d.*)$/u.exec(b), open = /^(\([^()\d|]*?)\s*(?:\|\s*)?(\d.*)$/u.exec(b);
          if (closed) { out.push(`${a} ${closed[1]} ${closed[2]}`); i += 1; L(`  перенос названия: «${a}» + «${closed[1]}»`); continue; }
          if (open) {
            const c = (lines[i + 2] || "").trim(), close = /^[^()\d:]{1,40}\)$/u.test(c) ? c : null;
            out.push(`${a} ${open[1]}${close ? " " + close : ")"} ${open[2]}`); i += close ? 2 : 1;
            L(`  перенос названия: «${a}» + «${open[1]}${close ? " " + close : ""}»`); continue;
          }
        }
        out.push(lines[i]);
      }
      return out;
    }
    /** Таблица содержания (раздел ≥ 1): шапка столбцов и сноски без количества — не компоненты; строка из одного количества
     *  без названия сразу после строки с той же единицей — второй столбец («2 капсулы») этой строки, перенесённый макетом. */
    function tidyTable(result) {
      for (let k = result.length - 1; k >= 0; k--) {
        const i = result[k];
        if (i.block && i.amount == null && !(isNutrient && isNutrient(i.name))) { L(`  строка таблицы без количества и вещества пропущена: «${i.name.slice(0, 60)}»`); result.splice(k, 1); }
      }
      for (let k = 1; k < result.length; k++) {
        const i = result[k], p = result[k - 1];
        if (i.block && i.amount != null && !/\p{L}/u.test(i.name) && p.block === i.block && p.amount != null && p.unit === i.unit && /\p{L}/u.test(p.name)) {
          L(`  «${i.raw}» — второй столбец строки «${p.name}», не отдельный компонент`); result.splice(k, 1); k--;
        }
      }
    }
    // единицы — общий словарь rules.json → dose_units («Состав 1 жевательной пастилки», «Состав 2 нажатий»)
    const DU = rules.dose_units;
    const PORTION_HEAD = pyRe("^\\s*состав\\s+(?:на\\s+)?\\d+(?:[.,]\\d+)?\\s*(?:" + DU.adj + "(?:" + DU.units.flatMap(([, st]) => st).join("|") +
      ")|мл(?![а-я])|г(?![а-я])|ед(?![а-я]))[^:\\d]*(?:\\(\\s*\\d+(?:[.,]\\d+)?\\s*\\S+\\s*\\))?[^:\\d]*$", "i");
    function parseCompositionText(text) {
      // Явная таблица на порцию — отдельный блок даже в однострочном OCR.
      const chunks = String(text).split(/(?=состав\s+\d+\s+\p{L}+(?:\s+\p{L}+)?\s*:?\s*\|\s*масса\s*\|)/iu);
      if (chunks.length > 1) {
        const rows = [];
        let offset = 0;
        for (const chunk of chunks) {
          const part = parseCompositionText(chunk);
          for (const item of part) rows.push({...item, block:offset + (item.block || 0)});
          offset = rows.reduce((a,x)=>Math.max(a,x.block+1),offset);
        }
        return rows;
      }
      text = joinHyphenated(String(text));
      const orig = joinWrappedNames(text.split(/\r?\n/)), lines = orig.map((l) => l.replace(headSticky, ""));
      // «Состав 8 капель (2 мл)» — заголовок таблицы на порцию (аудит 17.12, D04), а не компонент
      const portionHead = (k) => PORTION_HEAD.test(orig[k]);
      const result = [];
      // раздел этикетки: 0 — перечень «Состав», дальше — таблицы содержания (см. Ingredient.block в models.py)
      let block = 0;
      const newBlock = () => { if (result.some((i) => i.block === block)) block++; };
      const push = (ings) => { for (const i of ings) { i.block = block; result.push(i); } };
      if ((text.match(/;/g) || []).length >= 3) {
        let end = lines.findIndex((l, i) => /\.$/.test(l.trimEnd()) && lines.slice(0, i + 1).join(" ").includes(";"));
        if (end < 0) end = lines.reduce((acc, l, i) => (l.includes(";") ? i : acc), -1);
        const region = lines.slice(0, end + 1).join(" "), rest = lines.slice(end + 1);
        L(`Состав списком через «;»: строки 1–${end + 1} склеены, ${rest.length} строк после списка`);
        // Делим по «;» и по запятым вне скобок (не «1,5»): OCR часто путает «;» и «,»
        for (const part of region.split(/;|,(?!\d)(?![^();]*\))/u)) push(splitSegment(part));
        newBlock();                               // строки после перечня — таблица содержания: другой раздел
        for (const [r, line] of rest.entries()) {
          if (portionHead(end + 1 + r)) { newBlock(); continue; }
          if (contentHead.test(line)) newBlock();
          for (const ing of splitSegment(line)) {
            if (ing.amount != null) push([ing]);
            else { L(`  строка без количества после списка пропущена: «${line.trim().slice(0, 80)}»`); break; }
          }
        }
      } else {
        L(`Состав построчно: ${lines.length} строк`);
        for (let [k, line] of lines.entries()) {
          if (portionHead(k)) { newBlock(); L(`  заголовок таблицы на порцию: «${orig[k].trim().slice(0, 60)}»`); continue; }
          if (contentHead.test(line)) {
            newBlock();                           // таблица содержания — другой раздел этикетки
            if (!AMOUNT_RE.test(normalizeAmounts(line))) continue;
            if (line.includes(":")) line = line.slice(line.indexOf(":") + 1);   // «…поступает: Магний 500 мг» — без заголовка
          }
          for (const part of line.split(";")) {
            // перечень названий через запятую без количеств («Состав: масло, витамин D3 (…), …») — по компонентам
            const pieces = part.includes(",") && listWithLastAmount(part) ? splitTopLevel(part) : [part];
            for (const piece of pieces) push(splitSegment(piece));
          }
        }
      }
      tidyTable(result);
      for (const i of result) L(`  компонент: «${i.name}» → ${i.amount == null ? "—" : i.amount} ${i.unit || ""}` +
        (i.label_pct == null ? "" : ` (на этикетке ${i.label_pct}% АУП)`) + (i.block ? ` [раздел ${i.block}]` : ""));
      return result;
    }
    /** Строки от start до следующего раздела этикетки («Рекомендации…», «Противопоказания…»).
        В таблице содержания сноски и шапки столбцов — не компоненты, пропускаются. */
    function blockFrom(lines, start, table = false) {
      const block = [];
      for (let i = start; i < lines.length; i++) {
        if (block.length && section.test(lines[i])) return [block, i];
        if (table && i > start && contentSkip.test(lines[i])) continue;   // заголовок таблицы оставляем: по нему разбор отделяет раздел
        block.push(lines[i]);
      }
      return [block, lines.length];
    }
    /** Блок «Состав: …» и таблицы содержания веществ дальше по тексту («При употреблении БАД … будет поступать»,
        «Содержание в 1 капле», Supplement Facts) — даже если между ними стоят «Рекомендации по применению». */
    function extractComposition(text) {
      const lines = String(text).split(/\r?\n/);
      const start = lines.findIndex((l) => head.test(l)), content = lines.findIndex((l) => contentHead.test(l));
      if (start < 0 && content < 0) { L(`Заголовок «Состав» не найден — разбирается весь текст (${lines.length} строк)`); return text; }
      const first = start >= 0 ? start : content;
      let [block, end] = blockFrom(lines, first);
      L(`Блок состава: строки ${first + 1}–${end}${end < lines.length ? `; закончился на «${lines[end].trim().slice(0, 60)}»` : " (до конца текста)"}`);
      L(`Заголовок состава: «${lines[first].trim().slice(0, 80)}»`);
      for (let i = end; i < lines.length;) {
        if (contentHead.test(lines[i])) {
          const [extra, j] = blockFrom(lines, i, true);
          L(`Таблица содержания: строки ${i + 1}–${j} («${lines[i].trim().slice(0, 60)}»)`);
          block = block.concat(extra); i = j;
        } else i++;
      }
      return block.join("\n");
    }
    function fixOcrText(text) {
      for (const f of ocrFixes) {
        const n = (text.match(f.re) || []).length;
        if (n) { text = text.replace(f.re, f.repl); L(`OCR-исправление «${f.note}»: ${n} раз`); }
      }
      return text;
    }
    return { parseCompositionText, extractComposition, fixOcrText, splitTopLevel };
  }

  // ---------- СГР -------------------------------------------------------------
  const COUNTRIES = { RU: "Россия", BY: "Беларусь", KZ: "Казахстан", AM: "Армения", KG: "Кыргызстан" };
  const REGISTRY_URL = "https://portal.eaeunion.org";
  const SGR_RE = new RegExp(
    String.raw`(?<![\p{L}\p{N}_])(?<country>RU|BY|KZ|AM|KG)\s*\.\s*(?<region>\d{2})\s*\.\s*(?<activity>\d{2})\s*\.\s*` +
    String.raw`(?<kind>\d{2})\s*\.\s*(?<group>\d{3})\s*\.\s*(?<letter>[A-ZА-ЯЁ])\s*\.\s*` +
    String.raw`(?<num>\d{6})\s*\.\s*(?<month>\d{2})\s*\.\s*(?<year>\d{2})(?![\p{L}\p{N}_])`, "giu");
  const LOOSE_RE = /(?<![\p{L}\p{N}_])(RU|BY|KZ|AM|KG)\s*\.\s*\d{2}\s*\.\s*\d{2}[\d.\sA-ZА-Яa-zа-я]{6,30}/iu;

  // Кириллические буквы, похожие на латинские (OCR и ИИ иногда пишут «АМ.01…» кириллицей)
  const LOOKALIKES = { А: "A", В: "B", Е: "E", К: "K", М: "M", Н: "H", О: "O", Р: "P", С: "C", Т: "T", У: "Y", Х: "X",
    а: "a", е: "e", о: "o", р: "p", с: "c", у: "y", х: "x" };
  const latinize = (t) => String(t).replace(/[АВЕКМНОРСТУХаеорсух]/g, (c) => LOOKALIKES[c]);

  // «AM.01.01.01.003 R.000235.04.24» — пропущена точка перед литерой (аудит 17.12, D14): кандидат, цифры не меняются;
  // номер считается найденным, только когда его подтвердит реестр
  const SGR_GAP_RE = new RegExp(SGR_RE.source.replace(String.raw`(?<group>\d{3})\s*\.\s*`, String.raw`(?<group>\d{3})[ \t]+`), "giu");
  function findSgr(text) {
    const out = [], t = latinize(text);
    const one = (m, candidate) => {
      const g = m.groups;
      const raw = candidate ? m[0].replace(/(\d{3})[ \t]+(?=[A-ZА-ЯЁ]\s*\.)/iu, "$1.").replace(/\s+/g, "") : m[0].replace(/\s+/g, "");
      out.push({ raw, country: g.country.toUpperCase(), kind: g.kind, letter: g.letter.toUpperCase(), number: g.num, month: +g.month, year: 2000 + +g.year,
        ...(candidate ? { candidate: true, printed: m[0].trim() } : {}) });
    };
    for (const m of t.matchAll(SGR_RE)) one(m, false);
    for (const m of t.matchAll(SGR_GAP_RE)) one(m, true);
    return out;
  }
  function sgrProblems(n, today = new Date()) {
    const y = today.getFullYear(), mo = today.getMonth() + 1, out = [];
    if (n.month < 1 || n.month > 12) out.push(`месяц выдачи «${String(n.month).padStart(2, "0")}» некорректен`);
    if (n.year > y || (n.year === y && n.month > mo)) out.push("дата выдачи в будущем");
    if (n.year < 2010) out.push("год выдачи раньше 2010 — свидетельства ЕАЭС выдаются с 2010 г.");
    // Структура кода проверена только для российских СГР; у Армении, Казахстана и др. своя нумерация.
    if (n.country === "RU" && n.kind !== "11") out.push(`код вида продукции «${n.kind}» — для БАД обычно «11»; проверьте, что СГР выдано именно на БАД`);
    return out;
  }
  function malformedSgr(text) {
    text = latinize(text);
    SGR_RE.lastIndex = 0;
    if (SGR_RE.test(text)) { SGR_RE.lastIndex = 0; return null; }
    SGR_RE.lastIndex = 0;
    const m = LOOSE_RE.exec(text);
    return m ? m[0].trim() : null;
  }

  // ---------- форматирование ----------------------------------------------------
  /** Повторные и неразрывные пробелы — один (как squeeze в textprep.js и parser.squeeze): вид текста не меняет разбор. */
  const squeeze = (t) => String(t ?? "").replace(/[ \u00a0\u2007\u202f]{2,}|[\u00a0\u2007\u202f]/g, " ");
  // как normText в textprep.js и parser.norm_text
  const SIDE_HEAD_RE = /^[ \t]*(?:\[[^\]\n]{1,60}\]|={2,}[^=\n]{1,60}={2,})[ \t]*$/gm;
  /** Сторона упаковки, дословно повторяющая уже встреченный текст («[Лицевая сторона] …» и «[Оборотная сторона] …» —
   *  один и тот же файл дважды), разбирается один раз: иначе строки состава и дозы удваиваются (реоценка .17). Заголовок
   *  стороны остаётся. Повторные пробелы — один (squeeze). */
  function normText(t) {
    t = squeeze(t);
    const heads = [...t.matchAll(SIDE_HEAD_RE)];
    if (!heads.length) return t;
    const key = (b) => b.replace(/\s+/g, " ").trim();
    let out = t.slice(0, heads[0].index);
    const seen = new Set([key(out)].filter(Boolean));
    heads.forEach((h, i) => {
      const body = t.slice(h.index + h[0].length, i + 1 < heads.length ? heads[i + 1].index : t.length), k = key(body);
      out += h[0] + (k && seen.has(k) ? "\n" : body);
      if (k) seen.add(k);
    });
    return out;
  }
  function fmt(x) {
    if (x >= 1e6) { const e = String(Math.trunc(x)).length - 1; return `${+(Math.floor((x / 10 ** e) * 10 + 0.5) / 10)}`.replace(".", ",") + `×10^${e}`; }
    let d = 3;
    while (0 < x && x * 10 ** (d - 1) < 1 && d < 9) d++;   // 0,0004 мг — не «0»: две значащие цифры
    const s = x < 10 ? (Math.floor(x * 10 ** d + 0.5) / 10 ** d).toFixed(d) : (Math.floor(x * 10 + 0.5) / 10).toFixed(1);
    return s.replace(/0+$/, "").replace(/\.$/, "").replace(".", ",");   // десятичная запятая, как принято в русском тексте
  }
  function times(ratio) {
    if (ratio > 1 && ratio < 1.05) return `на ${Math.max(1, Math.round((ratio - 1) * 100))}%`;
    const r = ratio < 10 ? Math.floor(ratio * 10 + 0.5) / 10 : Math.floor(ratio + 0.5);
    if (r !== Math.trunc(r)) return `в ${r.toFixed(1).replace(".", ",")} раза`;
    const n = Math.trunc(r);
    const word = [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? "раза" : "раз";
    return `в ${n} ${word}`;
  }
  const pct = (x) => Math.floor(x + 0.5);
  /** Сумма с компенсацией погрешности (алгоритм Неймайера) — как fsum в models.py: 1659,1 + 0,05 + 600 = 2259,15. */
  function fsum(xs) {
    let s = 0, c = 0;
    for (const x of xs) { const t = s + x; c += Math.abs(s) >= Math.abs(x) ? (s - t) + x : (x - t) + s; s = t; }
    return s + c;
  }

  const LEVEL_ORDER = ["critical", "warning", "info", "ok"];
  const LEVEL_LABEL = { critical: "НАРУШЕНИЕ", warning: "ВНИМАНИЕ", info: "ИНФО", ok: "OK" };
  const DISCLAIMER = "Результат носит справочный характер и не заменяет экспертизу и государственную регистрацию (СГР). Нормы перенесены из ТР ТС 021/2011 (ред. 22.04.2024) и Единых сан.-эпид. требований (Решение № 299, ред. 28.07.2026).";
  const MASS = { "г": 1e6, "мг": 1e3, "мкг": 1 };
  const OCR_CHECK_TOLERANCE = 0.35; // как в Python-версии
  const MIN15_BASIS = "Единые сан.-эпид. требования (Решение Комиссии ТС № 299), гл. II, разд. 1, п. 55 и прил. 5";

  // ---------- движок ------------------------------------------------------------
  function createEngine(db, opts = {}) {
    const { prohibited, nutrients, additives, rules } = db;
    const special = db.special;
    let L = typeof opts.log === "function" ? opts.log : () => {};
    const log = (msg) => L(msg);
    const text = makeTextTools(rules, log, (s) => !!findNutrient(s));
    const minerals = new Set(rules.minerals);
    const techFunction = pyRe(rules.tech_function.pattern, "i");
    const ENZYME_ACTIVITY_RE = /(?<![\d.,])(?<!\d\s)\d+(?:[.,\s]\d+)*\s*(?:(?:FCC|LacU|HUT|SKB|FIP)(?![A-Za-z])|(?:ед\.?|единиц[а-яё]*)\s*(?:активност[а-яё]*|акт\.))/u;
    const ENZYME_MESSAGE = "Активность фермента указана в единицах активности («{match}»): нормы массы к ней не применяются. " +
      "Сверьте массу и активность фермента в суточной дозе отдельно (с рецептурой и СГР), а также возрастные группы и диапазон приёма";
    const TOCO_EXTRACT = /(?:экстракт|смес|концентрат)[а-яё]*\s+(?:(?:с\s+)?(?:высоким\s+)?(?:содержани[а-яё]*\s+)?)?токоферол|токоферол[а-яё]*\s+(?:экстракт|смес|концентрат)|(?<![a-zа-я0-9])[eе]\s?-?306(?![0-9])/iu;
    const TOCO_MESSAGE = "Назначение не указано: {items} — антиокислитель (E306: укажите технологическую функцию) или источник витамина E (укажите количество в суточной дозе). Сверьте с рецептурой и СГР";
    /** Пищевая добавка без количества («красители: оксид железа», «сорбит (Е420, эмульгатор)») — не источник вещества. */
    const ADDITIVE_USE = pyRe(rules.additive_use_pattern, "i");
    const additiveUse = (ing) => ing.amount == null && (techFunction.test(ing.name) || ADDITIVE_USE.test(normalize(`${ing.name} ${ing.raw || ""}`)));
    /** «ЭПК + ДГК 300 мг» — сумма нескольких веществ одной строкой: не прибавляется ни к одному из них. */
    const COMBO_SPLIT = /\s*\+\s*|\s+и\s+|\s*\/\s*/u;
    function isCombo(ing, n) {
      const parts = normalize(ing.name).replace(/\([^()]*\)/gu, " ").split(COMBO_SPLIT).map((s) => s.trim()).filter(Boolean);
      if (parts.length < 2) return false;
      const ids = new Set(parts.map((s) => (findNutrient(s) || {}).id).filter(Boolean));
      return ids.size >= 2 && ids.has(n.id);
    }
    /** На этикетке у строки написано «АУП не установлен» — нормы потребления нет по данным самой этикетки. */
    const NORM_NOT_SET = /не\s+установлен/u;

    // одно окончание (эфедра → эфедр), основа не короче 4 букв: «гумай» → «гума», а не «гум»
    const stem = (w) => { const st = w.length > 4 ? w.replace(/[аяыиоейьу]$/u, "") : w; return st.length >= 4 ? st : w; };
    function ruPattern(name) {
      const parts = normalize(name).split(" ").map((w) => {
        const st = stem(w);
        return st === w && w.length <= 4 ? esc(w) + "(?![а-яa-z0-9])" : esc(st) + "[а-яa-z]*";
      });
      return new RegExp("(?<![а-яa-z0-9])" + parts.join("[\\s-]+"), "u");
    }
    const latinPattern = (name) => new RegExp("(?<![a-z0-9])" + esc(normalize(name)) + "(?![a-z0-9])", "u");

    // [запись, все шаблоны, «сильные» шаблоны (названия от 6 символов) для поиска по всему тексту этикетки]
    const prohibitedPats = prohibited.items.map((item) => {
      const named = [...item.names.map((n) => [n, ruPattern(n)]), ...item.latin.map((n) => [n, latinPattern(n)])];
      return [item, named.map(([, re]) => re), named.filter(([n]) => normalize(n).length >= 6).map(([, re]) => re)];
    });
    const PARTS = Object.fromEntries(Object.entries(rules.plant_parts).map(([k, v]) =>
      [k, new RegExp("(?<![а-яa-z])(?:" + v.patterns.map(esc).join("|") + ")", "u")]));
    const PART_LABELS = Object.fromEntries(Object.entries(rules.plant_parts).map(([k, v]) => [k, v.label]));
    const partsIn = (text) => { const t = normalize(text) + " "; return new Set(Object.keys(PARTS).filter((k) => PARTS[k].test(t))); };
    const itemPartsCache = new Map();
    function itemParts(item) {
      if (itemPartsCache.has(item.id)) return itemPartsCache.get(item.id);
      const parts = normalize(item.parts || "");
      const i = parts.indexOf("кроме");
      const before = i < 0 ? parts : parts.slice(0, i), after = i < 0 ? "" : parts.slice(i + 5);
      const banned = partsIn(before);
      if (banned.has("herb")) for (const a of rules.plant_parts_aerial) banned.add(a);
      const whole = rules.plant_parts_whole.some((w) => before.includes(w)) || banned.size === 0;
      const res = { whole, banned, allowed: partsIn(after) };
      itemPartsCache.set(item.id, res);
      return res;
    }
    const isException = (item, t) => (item.exceptions || []).some((e) => t.includes(normalize(e)));

    // ---------- формы веществ, дети, спортсмены (как в analyzer.py) ----------
    const FORM_STOP = new Set(special.form_stopwords);
    const PLANT_WORDS = /(?<![а-яa-z])(экстракт|трав|корн|корен|лист|плод|цвет|семен|кора|коры|ягод|extract|herb|root|leaf|fruit|seed|flower|bark)/u;
    const CHILD_WORD = /(?<![а-яa-z])(дет(ям|ей|ский|ская|ское|ских)|ребен|подрост|девоч|мальчик)/u;
    const SEX_M = /(?<![а-яa-z])(мужчин|мальчик|юнош)/u, SEX_F = /(?<![а-яa-z])(женщин|девоч|девуш)/u;
    const SEX_KEY = { m: "мужчин", f: "женщин" };
    const CHILD_NEG = /противопоказ|не рекоменд|не предназначен|не применять|не давать|кроме|хран|недоступн|берег|от детей/u;
    const AGE_FROM = /(?<![а-я])(?:с|от|старше)\s*(\d+(?:[.,]\d+)?)\s*(?:до\s*\d+\s*)?(лет|года|год|мес)/u;
    const AGE_TO = /до\s*(\d+)\s*(лет|года|год)/u;
    const SALT_RE = /(?<![а-я])[а-я]{3,}(ат|ит|ид)(?![а-я])/u;
    const NOT_SOURCE = pyRe(special.salt_not_source);
    const sportRe = pyRe(special.sport_phrase);
    const CHILD_GROUPS = { "1-2": [1, 3], "3-6": [3, 7], "7-10": [7, 11], "11-14m": [11, 15], "11-14f": [11, 15], "15-17m": [15, 18], "15-17f": [15, 18] };
    /** Возрастные группы МР 2.3.1.0253-21 для продукта (с учётом пола) — как child_groups в analyzer.py. */
    function childGroups(aud) {
      const a = aud.min_age, b = aud.max_age;
      const groups = a < 3 ? ["1-2"] : Object.keys(CHILD_GROUPS).filter((g) => CHILD_GROUPS[g][0] < b && CHILD_GROUPS[g][1] > a);
      const other = { m: "f", f: "m" }[aud.sex];
      return groups.filter((g) => !(other && g.endsWith(other)));
    }
    /** Потребность группы: число, диапазон [от, до] или {m, f} → [наименьшая, наибольшая] для этого пола. */
    function childNormRange(v, sex) {
      const vals = Array.isArray(v) ? v : v && typeof v === "object" ? (sex in v ? [v[sex]] : Object.values(v)) : [v];
      return [Math.min(...vals), Math.max(...vals)];
    }
    const CHILD_BASIS = "Единые сан.-эпид. требования, гл. II, разд. 1, п. 55; МР 2.3.1.0253-21, табл. 21";
    const MINERALS_ALL = new Set([...rules.minerals, "potassium", "sodium", "silicon", "cobalt", "fluorine", "vanadium", "boron", "silver"]);
    const SPORT_SKIP = new Set(["label_bad_status", "label_not_drug", "label_scope"]);

    function formTokens(text) {
      const out = new Set();
      for (let w of normalize(text).match(/[а-яa-z0-9]+/gu) || []) {
        if (FORM_STOP.has(w) || w.length < 3) continue;
        w = w.replace(/^(три|ди|моно|тетра)(?=(магни|кальци|кали|натри|желез|цинк))/u, "");
        const syn = Object.entries(special.form_synonyms).find(([k]) => w.startsWith(k));
        if (syn) w = syn[1];
        out.add(w.slice(0, 4));
      }
      return out;
    }
    const subset = (a, b) => [...a].every((x) => b.has(x));
    function formAllowed(name, forms) {
      const tokens = formTokens(name);
      return forms.some((f) => {
        const ft = formTokens(f.replace(/\(.*?\)/g, ""));
        // название в скобках — синоним формы: «магния L-пироглутамат (пидолат)» → {магния, пидолат}
        let alt = formTokens([...f.matchAll(/\((.*?)\)/g)].map((m) => m[1]).join(" "));
        if (alt.size) alt = new Set([...alt, ...formTokens(f.split(" ")[0])]);
        return (ft.size && subset(ft, tokens)) || (alt.size > 1 && subset(alt, tokens));
      });
    }
    function detectAudience(label) {
      const t = normalize(label || "");
      const sm = t.match(sportRe), bad = t.match(/биологически активн[\p{L}]* добавк|(?<![а-яa-z])бад(?![а-яa-z])/u);
      if (sm && !bad) return { kind: "sport", evidence: sm[0] };
      const conflict = sm ? { category_conflict: `${bad[0]} + ${sm[0]}` } : {};
      const m = SEX_M.test(t), f = SEX_F.test(t);
      const sex = m !== f ? { sex: m ? "m" : "f" } : {};       // для мужчин / для женщин (оба — не уточнено)
      // делим до нормализации: она убирает переносы; точка между цифрами («1.5 года») — не конец предложения
      for (const sent of String(label || "").split(/[;\n]|\.(?!\d)/).map(normalize)) {
        if (CHILD_WORD.test(sent) && !CHILD_NEG.test(sent)) {
          const a = sent.match(AGE_FROM), b = sent.match(AGE_TO);
          const age = a ? parseFloat(a[1].replace(",", ".")) / (a[2].startsWith("мес") ? 12 : 1) : null;
          if (age != null && (age >= 18 || (age >= 14 && sent.includes("взросл")))) break;   // «взрослым и детям старше 14 лет»
          return { kind: "child", min_age: age ?? 3, age_assumed: age == null,
            max_age: b ? parseFloat(b[1]) : age != null && age >= 14 ? 18 : 14, evidence: sent.trim().slice(0, 120), ...sex, ...conflict };
        }
      }
      return { kind: "adult", ...sex, ...conflict };
    }
    const FORMS_NOT_ALLOWED = (special.forms_not_allowed || []).map((r) => [r, pyRe(r.pattern)]);
    function checkForm(n, ing, add, aud) {
      const under3 = aud.kind === "child" && aud.min_age < 3;
      for (const [r, re] of FORMS_NOT_ALLOWED)
        if (r.audience === "under3" && !under3) continue;
        else if (r.id === n.id && re.test(normalize(ing.raw || ing.name))) {
          add("warning", `form_not_allowed:${n.id}`, `«${ing.name}»: этой формы вещества «${n.name}» нет в перечне форм для БАД` +
            `${r.audience === "under3" ? " для детей от 1,5 до 3 лет" : ""}. Разрешены: ${r.allowed}`, { ingredient: ing.name, basis: r.basis });
          return;
        }
      const nameN = normalize(ing.name);
      if (!MINERALS_ALL.has(n.id) || !/[а-я]/u.test(nameN)) return;
      if (![...rules.compound_markers, "углекисл", "лимоннокисл", "сернокисл", "хлорист"].some((m) => nameN.includes(m)) && !SALT_RE.test(nameN)) return;
      const sport = aud.kind === "sport";
      const entry = special[under3 ? "forms_child_under3" : sport ? "forms_sport" : "forms_adult"][n.id];
      const annex = under3 ? "прил. 9" : sport ? "прил. 11" : "прил. 7";
      if (!entry) return;
      const ok = formAllowed(ing.name, entry.forms);
      log(`  форма «${ing.name}» в ${annex}: ${ok ? "есть" : "НЕТ"}`);
      if (!ok) add("warning", `form_not_allowed:${n.id}`,
        `«${ing.name}»: эта форма вещества «${n.name}» не входит в перечень форм для БАД ` +
        `${under3 ? "для детей от 1,5 до 3 лет" : sport ? "для спортсменов (СПП)" : "для взрослых"}. Разрешены: ${entry.forms.slice(0, 6).join(", ")}…`,
        { ingredient: ing.name, basis: `Единые сан.-эпид. требования, гл. II, разд. 1, ${annex}` });
    }
    function checkChildAllowed(n, ing, add, aud) {
      const excl = special.child_under3_bad_excluded;
      if (aud.min_age < 3 && excl.ids.includes(n.id)) {
        add("critical", `child_under3_excluded:${n.id}`,
          `«${ing.name}»: ${n.name} не допускается вносить в БАД для детей до 3 лет — строка прил. 9 со сноской <1> ` +
          "разрешает это вещество только в других продуктах детского питания", { ingredient: ing.name, basis: excl.basis });
        return;
      }
      const table = special[aud.min_age < 3 ? "forms_child_under3" : "forms_adult"];
      if (n.id in table || special.child_allowed_groups.includes(n.group) || special.child_allowed_ids.includes(n.id)) return;
      add("critical", `child_not_allowed:${n.id}`,
        `«${ing.name}» (${n.name}): в БАД для детей допускаются только витамины и минеральные вещества ` +
        "из перечня, пищевые волокна, пробиотики и пребиотики", { ingredient: ing.name, basis: CHILD_BASIS });
    }
    /** [наименьшая, наибольшая потребность, группа] для детской продукции — или null, если п. 55 к веществу не применяется. */
    function childNorm(n, aud) {
      const lim = special.child_limits, norms = special.child_norms[n.id];
      if (aud.kind !== "child" || !norms || lim.pct_exempt.includes(n.id) || aud.min_age < lim.min_age) return null;
      const vals = childGroups(aud).filter((g) => g in norms).map((g) => [...childNormRange(norms[g], aud.sex), g]);
      if (!vals.length) return null;
      return vals.reduce((m, v) => (v[0] < m[0] || (v[0] === m[0] && (v[1] < m[1] || (v[1] === m[1] && v[2] < m[2]))) ? v : m));
    }
    /** Нормы вещества для этого продукта: СПП, пол, источник (йод из водорослей), дети — как _effective в analyzer.py. */
    function effective(n, aud, items = []) {
      if (aud.kind === "sport" && n.upper_sport) {
        log(`  СПП для спортсменов: ВДУ ${n.upper_sport} вместо ${n.upper}`);
        return { ...n, upper: n.upper_sport, upper_min: null, upper_by_sex: null };
      }
      const key = SEX_KEY[aud.sex];
      if (key && aud.kind === "adult") {
        if ((n.adequate_by_sex || {})[key]) { log(`  для ${key}: АУП ${n.adequate_by_sex[key]}`); n = { ...n, adequate: n.adequate_by_sex[key] }; }
        if ((n.upper_by_sex || {})[key]) { log(`  для ${key}: ВДУ ${n.upper_by_sex[key]}`); n = { ...n, upper: n.upper_by_sex[key], upper_min: null, upper_by_sex: null }; }
      }
      const src = n.upper_by_source, prim = items.filter((e) => !e.secondary);
      if (src && prim.length) {
        // ВДУ источника — только при явном указании на него («морские водоросли»); «пресноводные» — нет;
        // просто «водоросли» — происхождение не установлено: ВДУ условный
        const hits = prim.map((e) => sourceHit(src, normalize(e.ing.raw || e.ing.name)));
        if (hits.every((h) => h === "yes")) { log(`  источник «${src.label}»: ВДУ ${src.upper}`); n = { ...n, upper: src.upper }; }
        else if (hits.some((h) => h !== "no")) {
          log(`  источники разные или не установлены: ВДУ ${n.upper}–${src.upper}`);
          n = { ...n, upper: src.upper, upper_soft: n.upper, upper_src_unknown: hits.includes("maybe") };
        }
      }
      const cn = aud.kind === "child" && childNorm(n, aud);
      if (cn) n = { ...n, adequate: cn[0] };        // «не менее 15%» — от потребности детей этого возраста
      return n;
    }
    /** П. 55: доза для детей — доля потребности возрастной группы. true — предел применён. */
    function checkChildDose(n, res, amountStr, ing, add, aud, resLo = res) {
      const found = childNorm(n, aud);
      if (!found) return false;
      const [nlo, nhi, group] = found;
      const a = aud.min_age, b = aud.max_age, lim = special.child_limits, unit = n.unit;
      const pctLim = a < 3 ? lim.under3_pct : lim.pct_100.includes(n.id) ? 100 : lim.pct_other;
      const loLim = (nlo * pctLim) / 100, hiLim = (nhi * pctLim) / 100;
      log(`  дети ${fmt(a)}–${fmt(b)} лет: потребность ${nlo}–${nhi} ${unit} (группа ${group}), предел ${pctLim}% = ${loLim}–${hiLim}`);
      const low = resLo.daily_amount, ages = group.replace("m", "").replace("f", "");
      const who = { m: " (мальчики)", f: " (девочки)" }[aud.sex] || "";
      const limTxt = loLim === hiLim ? fmt(loLim) : `${fmt(loLim)}–${fmt(hiLim)}`;
      const head = `${n.name}: ${amountStr} — для детей ${ages} лет${who} допускается не более ${pctLim}% суточной потребности (${limTxt} ${unit})`;
      for (const r of new Set([res, resLo])) {   // таблица норм и выгрузки — с тем же пределом, что и замечание
        const hi = r.daily_amount, lo = r.daily_min ?? hi;
        Object.assign(r, { upper: hiLim, upper_min: loLim < hiLim ? loLim : null, limit_note: `детям ${ages} лет${who}: ${pctLim}% потребности (${limTxt} ${unit})`,
          adequate_max: nhi > nlo ? nhi : null,
          pct_upper: (100 * hi) / hiLim, ratio_upper: hi / (loLim < hiLim ? loLim : hiLim), ratio_upper_min: lo / hiLim });
      }
      if (low > hiLim)
        add("critical", `child_over:${n.id}`, `${head}; превышено ${times(low / hiLim)}. ${OVER_FIX}`, { ingredient: ing.name, basis: CHILD_BASIS });
      else if (res.daily_amount > loLim) {
        const why = low <= loLim && loLim < res.daily_amount && loLim === hiLim ? "количество зависит от формы соли"
          : "потребность по МР 2.3.1.0253-21 указана диапазоном или различается для мальчиков и девочек — уточните целевую группу на этикетке";
        add("warning", `child_over_possible:${n.id}`, `${head}; может быть превышено — ${why}`, { ingredient: ing.name, basis: CHILD_BASIS });
      } else if (!(n.min_15 && (100 * res.daily_amount) / nlo < 15))
        add("ok", `within:${n.id}`, `${n.name}: ${amountStr} — ${pctRange(res)}% потребности детей ${ages} лет${who}` +
          `${nhi > nlo ? ` (${fmt(nlo)}–${fmt(nhi)} ${unit})` : ""}; ` +
          `не превышает ${pctLim}% (${limTxt} ${unit})`, { ingredient: ing.name, basis: CHILD_BASIS });
      return true;
    }
    /** Русское название растения в любом падеже: короткое слово тоже («анис» → «аниса») — как _plant_word в analyzer.py. */
    function plantWord(word) {
      const w = normalize(word), st = stem(w);
      if (st !== w || w.length > 4) return new RegExp("(?<![а-яa-z0-9])" + esc(st) + "[а-яa-z]*", "u");
      return new RegExp("(?<![а-яa-z0-9])" + esc(w) + "(?:а|у|ом|е|ы|и|ов|ей)?(?![а-яa-z0-9])", "u");
    }
    function checkChildPlant(ing, add, aud) {
      const t = normalize(ing.raw || ing.name);
      const hits = special.plants_children.filter((p) => plantWord(p.ru.split(" ")[0]).test(t) ||
        (p.latin && new RegExp("(?<![a-z])" + esc(normalize(p.latin).split(" ")[0]), "u").test(t)));
      const listed = hits.length > 0;
      if (!(PLANT_WORDS.test(t) || listed) || findNutrient(ing.name)) return;
      const under3 = aud.min_age < 3;
      const ok = under3
        ? special.plants_under3.some((w) => new RegExp("(?<![а-яa-z])" + esc(stem(w)), "u").test(t))
        : listed;
      if (!under3 && ok) {
        const allowed = new Set(hits.flatMap((p) => [...partsIn(normalize(p.parts))])), mentioned = partsIn(t);
        if (allowed.size && mentioned.size && ![...mentioned].some((k) => allowed.has(k))) {
          // «Анис (корни)»: в прил. 10 для аниса — только плоды
          log(`  растительное сырьё для детей: часть растения не та (${[...mentioned].sort()}, а в прил. 10 — ${[...allowed].sort()})`);
          add("warning", "child_plant",
            `«${ing.name}»: в БАД для детей от 3 до 14 лет из этого растения допускается только ${hits.map((p) => p.parts).join(", ")} ` +
            `(прил. 10), а в составе указана другая часть (${[...mentioned].sort().map((k) => PART_LABELS[k]).join(", ")})`,
            { ingredient: ing.name, basis: "Единые сан.-эпид. требования, гл. II, разд. 1, п. 55, прил. 10" });
          return;
        }
      }
      log(`  растительное сырьё для детей: ${ok ? "разрешено" : "НЕТ в перечне"}`);
      if (!ok) add("warning", "child_plant",
        `«${ing.name}»: в БАД для детей ${under3 ? "до 3 лет из растений допускаются только укроп, фенхель и ромашка"
          : "от 3 до 14 лет допускается только растительное сырьё из прил. 10 (анис, алтей, ромашка, шиповник и др.)"}`,
        { ingredient: ing.name, basis: "Единые сан.-эпид. требования, гл. II, разд. 1, п. 55, прил. 10" });
    }
    // дефис и слитное (или раздельное) написание — одно и то же: «мио-инозит» = «миоинозит», «омега-3» = «омега3»
    const aliasVariants = (a) => /[a-zа-я0-9]-[a-zа-я0-9]/u.test(a)
      ? [...new Set([a, a.replace(/(?<=[a-zа-я0-9])-(?=[a-zа-я0-9])/gu, ""), a.replace(/(?<=[a-zа-я0-9])-(?=[a-zа-я0-9])/gu, " ")])] : [a];
    const seenAlias = new Set();
    const nutrientById = new Map(nutrients.items.map((n) => [n.id, n]));
    const nutrientAliases = nutrients.items
      .flatMap((n) => n.aliases.flatMap((a) => aliasVariants(normalize(a)).map((v) => [v, n])))
      .filter(([v, n]) => { const k = v + "\u0000" + n.id; if (seenAlias.has(k)) return false; seenAlias.add(k); return true; })
      .sort((a, b) => b[0].length - a[0].length)
      // после синонима — не больше двух русских букв окончания («лютеина»), но не другое слово («меди» ≠ «медицинский»)
      .map(([a, n]) => [new RegExp("(?<![а-яa-z])" + esc(a) + "(?![a-z0-9])(?![а-я]{3})", "u"), n, a]);
    const claims = rules.medical_claims.map((p) => pyRe(p));
    const pctRule = pyRe(rules.label_pct.pattern);
    // E-код в составе; не «витамин E 150 мг» и не «E 15 мг»
    const E_CODE_RE = /(?<!витамин )(?<!vitamin )(?<![a-zа-я0-9])[eе]-?\s?(\d{3,4})([a-z])?(?![0-9])(?!\s*(?:мг|мкг|mg|mcg|ме|iu)(?![\p{L}\p{N}_]))/gu;
    const bannedNames = additives.banned_names.map((b) => [b, b.names.map((n) => new RegExp("(?<![а-яa-z])" + esc(normalize(n)) + "(?![а-яa-z])", "u"))]);

    function matchNutrient(name) {
      let t = normalize(name);
      if (NOT_SOURCE.test(t)) return [null, null];   // «магния стеарат» — агент антислёживающий, а не источник магния
      // краткая запись в таблице: «B6», «D3», «Q10» — без слова «витамин» / «коэнзим»
      const short = /^([abcdekавсдек])\s?(\d{0,2})$/u.exec(t);
      if (short) t = "витамин " + ({ а: "a", в: "b", с: "c", д: "d", е: "e", к: "k" }[short[1]] || short[1]) + short[2];   // русские «В6», «Д3» — как латинские
      else if (/^q\s?10$/u.test(t)) t = "коэнзим q10";
      for (const [re, n, alias] of nutrientAliases) if (t.includes(alias) && re.test(t)) return [n, alias];   // сначала подстрока — быстро
      return [null, null];
    }
    const findNutrient = (name) => matchNutrient(name)[0];

    // ---------- соли: масса соли → количество вещества (special.salts, как в analyzer.py) ----------
    const SALTS = special.salts.map((s) => [s, pyRe(s.pattern)]);
    const SALT_BASIS = "Единые сан.-эпид. требования (Решение Комиссии ТС № 299), гл. II, разд. 1, п. 55 и прил. 5 — нормы для самого " +
      "вещества; прил. 7 — формы; доля вещества в соли — расчёт по химической формуле";
    const SALT_TOLERANCE = 0.15;
    const AMOUNT_TOLERANCE = 0.02;   // расхождение разделов этикетки без солей (округление)
    const AMOUNT_BASIS = "ТР ТС 022/2011, ст. 4.9 — количество биологически активных веществ в маркировке БАД; " +
      "нормы — Единые сан.-эпид. требования (Решение № 299), прил. 5";
    /** Название без текста в скобках: «Цинк (оксид цинка)» → «цинк». */
    const outerName = (name) => normalize(name).replace(/\([^()]*\)/g, " ").replace(/[()]/g, " ").replace(/\s+/g, " ").trim();
    /** Название строки; исходный текст — только если в нём одно количество (как _name_text в analyzer.py). */
    function nameText(ing) {
      let t = normalize(ing.name);
      const raw = normalize(ing.raw || "");
      if (raw && raw !== t && (normalizeAmounts(raw).match(AMOUNT_RE_G) || []).length <= 1) t += " " + raw;
      return t;
    }
    const isElemental = (ing) => { const t = nameText(ing); return rules.elemental_markers.some((m) => t.includes(m)); };
    // строка — уточнение предыдущей; итоговая строка «всего/итого»; вода в названии соли; витамин E в МЕ
    const CHILD_LEAD = /^(?:\(|(?:в т\.?\s?ч\.?|в том числе|в пересчете на|из них|из которых|including|of which|incl\.)(?![а-яa-z]))/u;
    const TOTAL_RE = /(?<![а-яa-z])(всего|итого|общ(?:ее|ая|ий|ие|их)|суммарно|в сумме|total)(?![а-яa-z])|(?:,|\s)\s*в\s+(?:том\s+числе|т\.\s?ч\.?)\s*:?\s*$/u;
    // «Другие омега-3 жирные кислоты 121 мг» — часть итога группы (ЭПК + ДГК + другие), а не ещё одна омега-3 (аудит 17.12, D08)
    const OTHER_RE = /^[\s–—-]*(?:другие|прочие|остальные|иные|other|remaining)(?![а-яa-z])/u;
    const isOther = (ing, n) => OTHER_RE.test(normalize(ing.name)) && GROUP_SUMS.some(([g]) => g.id === n.id && (g.members || []).length);
    const M_H2O = 18.015;
    const HYDRATE_RE = new RegExp(
      "(?<![а-яa-z])(моно|ди|три|тетра|пента|гекса|гепта|окта|нона|дека|mono|di|tri|tetra|penta|hexa|hepta|octa|nona|deca)-?(?:гидрат|hydrat)" +
      "|(?<![а-яa-z])(одно|двух|дву|трех|четырех|пяти|шести|семи|восьми|девяти|десяти)водн" +
      "|(?<![\\d.,])(\\d{1,2})\\s*-?\\s*(?:водн|h2o)" +
      "|[·*×]\\s*(h2o)" +
      "|(безводн|anhydr)", "u");
    const HYDRATE_N = { моно: 1, ди: 2, три: 3, тетра: 4, пента: 5, гекса: 6, гепта: 7, окта: 8, нона: 9, дека: 10,
      mono: 1, di: 2, tri: 3, tetra: 4, penta: 5, hexa: 6, hepta: 7, octa: 8, nona: 9, deca: 10,
      одно: 1, двух: 2, дву: 2, трех: 3, четырех: 4, пяти: 5, шести: 6, семи: 7, восьми: 8, девяти: 9, десяти: 10 };
    const VIT_E_IU = [0.45, 0.67];
    // превышение — свойство продукта, а не текста: правка числа на этикетке ничего не исправляет
    const OVER_FIX = "Исправляется рецептурой: дозу или форму меняет технолог, новое содержание подтверждают испытания; заменить число на этикетке без изменения продукта нельзя";
    const VIT_E_NATURAL = /(?<![a-zа-я])d-?(?:альфа|alpha|α)|(?<![a-zа-я])rrr|природн|натуральн|natural/u;
    const VIT_E_SYNTH = /(?<![a-zа-я])dl-?(?:альфа|alpha|α)?|all-rac|синтетич|synthetic/u;
    /** Форма витамина E, названная в строке: «dl» — синтетическая (all-rac), «d» — природная (RRR); не названа — null. */
    function vitEForm(ing) { const t = nameText(ing); return VIT_E_SYNTH.test(t) ? "dl" : VIT_E_NATURAL.test(t) ? "d" : null; }
    function hydrate(name) {
      const m = HYDRATE_RE.exec(normalize(name));
      if (!m) return null;
      if (m[1] || m[2]) return HYDRATE_N[m[1] || m[2]];
      if (m[3]) return +m[3];
      return m[4] ? 1 : 0;
    }
    /** Доля вещества в соли [от, до]; если на этикетке назван гидрат — доля для него. */
    function saltFraction(s, ing) {
      const f = s.fraction;
      if (f && s.stereo) {
        // эфир витамина E: названа форма — её доля (dl- — половина активности), иначе диапазон
        const form = vitEForm(ing);
        return form === "dl" ? [s.stereo[0], s.stereo[0]] : form === "d" ? [s.stereo[1], s.stereo[1]] : f;
      }
      const w = f ? hydrate(ing.name) : null;
      if (w == null) return f;
      const forms = (s.forms || []).filter(([wt]) => wt === w).map(([, x]) => x);
      if (forms.length) return [Math.min(...forms), Math.max(...forms)];
      if (s.base) { const x = Math.round((s.base[0] / (s.base[1] + w * M_H2O)) * 1e4) / 1e4; return [x, x]; }
      return f;
    }
    function saltInfo(n, ing) {
      if (isElemental(ing)) return null;
      // валентность в скобках — часть названия соли: «железа (II) фосфат» ≠ «железа фосфат» (FePO4, железо III)
      const outer = outerName(normalize(ing.name).replace(/\(\s*(i{1,3}|iv)\s*\)/gu, " $1 "));
      // «Магний из цитрата 100 мг», «Zinc from zinc oxide» — то же, что «Магний (из цитрата)»: количество — для вещества,
      // если до «из» названо само вещество без соли («Магния цитрат из …», «Порошок из оксида магния» — масса соли)
      const head = outer.split(FROM_RE)[0];
      if (head !== outer && !saltIn(n, head) && findNutrient(head)?.id === n.id) return null;
      return saltIn(n, outer);
    }
    function sourceHit(src, t) {
      if (src.pattern_not && pyRe(src.pattern_not).test(t)) return "no";
      if (pyRe(src.pattern).test(t)) return "yes";
      return src.pattern_maybe && pyRe(src.pattern_maybe).test(t) ? "maybe" : "no";
    }
    const FROM_RE = /\s+(?:из|from|derived from)\s+/u;
    function saltIn(n, outer) {
      for (const [s, re] of SALTS) if (s.nutrient === n.id && re.test(outer)) return s;
      if (MINERALS_ALL.has(n.id) && (rules.compound_markers.some((m) => outer.includes(m)) || SALT_RE.test(outer))) return { name: null, fraction: null };
      return null;
    }
    /** Соль, названная где угодно в строке (и в скобках): «Магний (бисглицинат)» → бисглицинат магния. */
    const namedSalt = (n, ing) => { const t = normalize(ing.name); const hit = SALTS.find(([s, re]) => s.nutrient === n.id && re.test(t)); return hit ? hit[0] : null; };
    const pctStr = (f) => String(Math.floor(f * 100 * 10 + 0.5) / 10).replace(".", ",") + "%";
    const saltShare = (s) => { const [lo, hi] = s.fraction; return lo === hi ? pctStr(lo) : `${pctStr(lo).slice(0, -1)}–${pctStr(hi)}`; };
    function amountRange(lo, hi, unit, approx = false) {
      if (hi - lo <= 1e-9 * Math.max(hi, 1)) return `${approx ? "≈" : ""}${fmt(hi)} ${unit}`;
      if (lo <= 0) return `до ${fmt(hi)} ${unit}`;
      return `≈${fmt(lo)}–${fmt(hi)} ${unit}`;
    }
    /** Премикс без количеств: «витаминный премикс (витамин C, витамин D3, витамин B6)» → каждое вещество отдельно. */
    function expand(ings) {
      const out = [];
      for (const ing of ings) {
        const m = ing.amount == null ? /^([\s\S]*?)\(([\s\S]*)\)\s*$/u.exec(ing.name) : null;
        const parts = m ? text.splitTopLevel(m[2]) : [];
        if (parts.length >= 2 && parts.filter((x) => findNutrient(x)).length >= 2) {
          const outer = m[1].replace(/^[ ,;:]+|[ ,;:]+$/g, "");
          log(`  «${ing.name.slice(0, 60)}»: ${parts.length} компонентов в скобках проверяются по отдельности`);
          if (outer) out.push({ name: outer, amount: null, unit: null, raw: outer });
          for (const x of parts) out.push({ name: x, amount: null, unit: null, raw: x });
        } else out.push(ing);
      }
      return out;
    }
    /** Строка — уточнение предыдущей: «(в пересчете на магний 80 мг)», «(куркуминоиды 475 мг)», «в т.ч. магний 80 мг».
        «Магний (as magnesium bisglycinate) 100 мг» — не уточнение, а сам источник. */
    const childRow = (ing) => CHILD_LEAD.test(normalize(ing.name));
    /** Доля вещества, указанная на этикетке у носителя (аудит 17.12, D03): «Эвкалиптовое масло (лимонен 12,15%) 269 мг»
     *  — в масле 269 мг лимонена 12,15%, т. е. 32,68 мг. Сама строка — не это вещество (иначе % — это % АУП или доля в смеси). */
    const DECLARED_SHARE = /\(\s*([^()%\d][^()%]*?)\s*[-–—:]?\s*(\d{1,2}(?:[.,]\d+)?)\s*%\s*\)/gu;
    function declaredShare(n, ing) {
      if (!(ing.unit in MASS)) return null;
      const outer = outerName(ing.name);
      if (!outer || findNutrient(outer)?.id === n.id) return null;
      for (const m of normalize(ing.name).matchAll(DECLARED_SHARE)) {
        const p = parseFloat(m[2].replace(",", "."));
        if (p > 0 && p < 100 && findNutrient(m[1])?.id === n.id) return p / 100;
      }
      return null;
    }
    /** Один источник вещества: количество на приём [от, до] с учётом доли в соли и МЕ витамина E. */
    function source(i, ing, n, v) {
      const s = ing.unit in MASS ? saltInfo(n, ing) : null;     // доля соли — только для массы, не для МЕ
      const f = s ? saltFraction(s, ing) : [1, 1];
      let lo = f ? v * f[0] : 0, hi = f ? v * f[1] : v;
      if (n.id === "vit_e" && ing.unit === "МЕ" && n.iu_to_unit) {
        const t = nameText(ing);
        const k = VIT_E_SYNTH.test(t) ? [VIT_E_IU[0], VIT_E_IU[0]] : VIT_E_NATURAL.test(t) ? [VIT_E_IU[1], VIT_E_IU[1]] : VIT_E_IU;
        lo = ing.amount * k[0]; hi = ing.amount * k[1];
      }
      const share = s ? null : declaredShare(n, ing);
      if (share != null) { lo = v * share; hi = lo; }
      const total = TOTAL_RE.test(normalize(ing.name));
      return { i, ing, n, v, salt: s, share, lo, hi, role: isCombo(ing, n) ? "combo" : total ? "total" : isOther(ing, n) ? "other" : "count", pair: null, parents: [],
        label: ing.name.replace(/^[ (]+|[ (]+$/g, ""), block: ing.block || 0, secondary: false };
    }
    /** Источники каждого вещества и роли строк: count / parent / part / total (см. _sources в analyzer.py). */
    /** «Экстракт плодов горького апельсина (биофлавоноиды цитрусовых) 50 мг»: 50 мг — масса экстракта, а не флавоноидов
        (маркер в скобках без количества и без %). Доза маркера не установлена — не больше массы экстракта (реоценка .17, №166). */
    const EXTRACT_RE = /^([^()]*(?:экстракт|extract)[^()]*)\(([^()]*)\)\s*$/iu;
    function extractMarker(ing) {
      const m = ing.amount != null && EXTRACT_RE.exec(normalize(ing.name));
      if (!m || /\d|%/.test(m[2]) || findNutrient(m[1])) return null;
      return findNutrient(m[2]) || null;
    }
    function sources(ings) {
      const src = new Map(), byI = [];
      ings.forEach((ing, i) => {
        const n = extractMarker(ing) ? null : findNutrient(ing.name);
        const v = n && ing.amount != null && ing.unit ? convert(ing.amount, ing.unit, n) : null;
        const e = v != null ? source(i, ing, n, v) : null;
        if (e) src.set(ing, e);
        byI.push(e);
      });
      byI.forEach((b, k) => {
        if (!b || b.salt || b.role !== "count" || !childRow(b.ing)) return;
        const named = namedSalt(b.n, b.ing), paren = normalize(b.ing.name).startsWith("(");
        const parents = [];
        // к пересчёту относятся соли того же вещества строками выше (в скобках — только соседняя строка)
        for (let j = k - 1; j >= 0 && byI[j] && byI[j].role === "count" && byI[j].n.id === b.n.id && byI[j].block === b.block; j--) {
          const a = byI[j];
          if (!a.salt) { if (!parents.length) { b.role = "part"; b.pair = a; } break; }   // «в т.ч.» к строке того же вещества
          if (named != null && named !== a.salt) break;     // в уточнении названа другая соль — это не пересчёт этой
          parents.push(a);
          if (paren) break;
        }
        for (const a of parents) { a.role = "parent"; a.pair = b; }
        if (parents.length) { b.parents = parents.reverse(); b.label = b.parents.map((a) => a.ing.name).join(" + "); }
      });
      const groups = new Map();
      for (const e of byI) {
        if (!e) continue;
        const extra = [];
        const also = e.salt && e.salt.also && e.ing.unit in MASS && (e.role === "count" || e.role === "parent") ? e.salt.also : [];
        for (const a of also) {
          const n2 = nutrientById.get(a.nutrient);
          const v2 = n2 ? convert(e.ing.amount, e.ing.unit, n2) : null;
          if (v2 == null) continue;
          // доля второго вещества — для той же формы (гидрата), что и первого; соль одной формулы: отношение долей постоянно
          const f = e.salt.base && e.salt.fraction ? saltFraction(e.salt, e.ing) : null, r = f ? a.fraction[1] / e.salt.fraction[1] : 0;
          const fr = f ? [Math.round(f[0] * r * 1e4) / 1e4, Math.round(f[1] * r * 1e4) / 1e4] : a.fraction;
          extra.push({ ...source(e.i, e.ing, n2, v2), salt: { name: e.salt.name, fraction: fr },
            lo: v2 * fr[0], hi: v2 * fr[1], role: "count", secondary: true, label: `${n2.name} из «${e.ing.name}»` });
        }
        for (const x of [e, ...extra]) {
          if (x.role !== "count" && x.role !== "total") continue;
          if (!groups.has(x.n.id)) groups.set(x.n.id, { n: x.n, items: [] });
          groups.get(x.n.id).items.push(x);
        }
      }
      // у экстракта распознано вещество внутри: «Экстракт куркумы 500 мг (куркуминоиды 475 мг)» — экстракт не «неизвестен»
      const hasChild = new Set();
      for (let i = 0; i < ings.length - 1; i++)
        if (ings[i].amount != null && childRow(ings[i + 1]) && findNutrient(ings[i + 1].name)) hasChild.add(ings[i]);
      return { src, hasChild, groups };
    }
    let cur = { src: new Map(), hasChild: new Set(), groups: new Map() };
    /** Строка с количеством, но название распознано не полностью: «и» (обрывок) или «агний» (≈ «магний»). */
    function partialRowHint(name) {
      const words = normalize(name).match(/[a-zа-я]+/gu) || [];
      if (!words.some((w) => w.length >= 3)) return ["garbage", null];
      if (words.length === 1 && words[0].length >= 4) {
        const w = words[0];
        for (const [, n, alias] of nutrientAliases)
          if (alias.endsWith(w) && alias.length - w.length >= 1 && alias.length - w.length <= 2 && /^[a-zа-я]+$/u.test(alias)) return ["cut", n.name];
      }
      return null;
    }
    function convert(amount, unit, n) {
      if (unit === "КОЕ" || n.unit === "КОЕ") return unit === n.unit ? amount : null;
      if (unit === "МЕ") return n.iu_to_unit ? amount * n.iu_to_unit : null;
      if (unit in MASS && n.unit in MASS) return (amount * MASS[unit]) / MASS[n.unit];
      return null;
    }

    const GROUP_DOSE = /^(?:over_upper|over_upper_possible|over_upper_sex|child_over|child_over_possible|child_dose_unchecked|low_content|low_possible|within|no_upper|amount_conflict|group_conflict|child_under3_excluded):/;
    /** Группы приёма для раздельного расчёта: две и больше, среди них дети, у каждой — приёмов в сутки > 0. */
    function regimensOf(product) {
      const out = (Array.isArray(product.regimens) ? product.regimens : [])
        .filter((r) => r && (r.kind === "adult" || r.kind === "child") && Number.isFinite(+r.units_per_day) && +r.units_per_day > 0)
        .map((r) => ({ ...r, units_per_day: +r.units_per_day }));
      return out.length > 1 && out.some((r) => r.kind === "child") ? out : [];
    }
    /** Анализ. Разный приём для взрослых и детей — дозы по каждой группе с её нормами (аудит 17.12, D05/D06):
     *  взрослую дозу не сравнивать с детской нормой и наоборот. Как Analyzer.analyze в analyzer.py. */
    function analyze(product) {
      const regs = (product.ingredients || []).length ? regimensOf(product) : [];
      const base = regs.length ? product.audience || detectAudience(product.label_text) : null;
      if (!regs.length || base.kind === "sport") return analyzeOne(product);
      const keep = Object.fromEntries(["sex", "category_conflict"].filter((k) => k in base).map((k) => [k, base[k]]));
      const runs = [...regs].sort((a, b) => (a.kind !== "adult") - (b.kind !== "adult") || b.units_per_day - a.units_per_day).map((r) => {
        let aud, label;
        if (r.kind === "child") {
          const age = +(r.min_age || 3);
          aud = { kind: "child", min_age: age, age_assumed: !!r.age_assumed, max_age: age >= 14 ? 18 : 14, evidence: String(r.from || "").slice(0, 120), ...keep };
          label = `Дети с ${fmt(age)} лет`;
        } else { aud = { kind: "adult", ...keep }; label = "Взрослые"; }
        // units — сколько единиц (капсул) принимает группа, если основа таблицы — порция из нескольких единиц
        label += ` (${fmt(+r.units > 0 ? +r.units : r.units_per_day)} в сутки)`;
        log(`Группа приёма «${label}»`);
        return { label, r, rep: analyzeOne({ ...product, regimens: null, audience: aud, units_per_day: r.units_per_day, units_per_day_min: null }) };
      });
      const findings = [], nutrients = [], seen = new Set();
      for (const { label, rep } of runs) {
        for (const f of rep.findings) {
          // одинаковые замечания разных групп — одно; разные строки с одним кодом — каждое отдельно (аудит 17.12, D19)
          const dose = GROUP_DOSE.test(f.code), key = `${f.code}\u0000${dose ? label : `${f.ingredient || ""}\u0000${f.message}`}`;
          if (seen.has(key)) continue;
          seen.add(key);
          findings.push(dose ? { ...f, message: `${label}: ${f.message}`, group: label } : f);
        }
        nutrients.push(...rep.nutrients.map((n) => ({ ...n, group: label })));
      }
      const main = runs[0].rep;
      const out = buildReport({ name: main.product, ingredients: main.ingredients }, findings, nutrients, main.label_checks);
      out.regimens = runs.map(({ label, r }) => ({ label, kind: r.kind, min_age: r.min_age ?? null, units_per_day: r.units_per_day, units: r.units ?? null, from: r.from ?? null }));
      return out;
    }
    function analyzeOne(product) {
      const p = { name: "Без названия", ingredients: [], units_per_day: 1, amounts_per_unit: true,
        unit_name: "порция", label_text: "", ...product };
      p.label_text = normText(p.label_text);
      const findings = [], nutrientsOut = [], labelOut = [];
      log(`Анализ «${p.name}»: ${p.ingredients.length} компонентов, ${p.units_per_day} приёмов/сут, количества ` +
        `${p.amounts_per_unit ? "на 1 приём" : "на сутки"}; текст этикетки ${(p.label_text || "").length} символов`);
      if (p.ingredients.length) {
        const ings = expand(p.ingredients);
        if (ings.length !== p.ingredients.length) p.ingredients = ings;
      }
      const withAmount = new Set(p.ingredients.filter((i) => i.amount != null).map((i) => findNutrient(i.name)).filter(Boolean).map((n) => n.id));
      // активные компоненты (для правила «не в однокомпонентных БАД»): с количеством, нормируемые БАВ, растения из перечня
      // носители и наполнители (вода, мальтодекстрин, оболочка капсулы…) — не активные компоненты, даже с количеством
      const carrier = pyRe(rules.carrier_pattern);
      const actives = p.ingredients.filter((i) => !(carrier.test(normalize(i.name)) && !findNutrient(i.name)) &&
        (i.amount != null || (findNutrient(i.name) || {}).min_15 ||
        prohibitedPats.some(([, pats]) => pats.some((re) => re.test(normalize(i.raw || i.name)))))).length;
      if (p.ingredients.length) log(`Активных компонентов: ${actives}`);
      const aud = p.audience || detectAudience(p.label_text);
      if (p.ingredients.length) log(`Аудитория: ${JSON.stringify(aud)}`);
      const add = (level, code, message, extra = {}) =>
        findings.push({ level, code, message, ingredient: extra.ingredient ?? null, basis: extra.basis ?? null });

      const act = ENZYME_ACTIVITY_RE.exec(p.label_text || "");
      if (act) add("warning", "enzyme_activity", ENZYME_MESSAGE.replace("{match}", act[0].trim()));   // активность фермента — не масса
      if (!p.ingredients.length) add("critical", "no_ingredients", "Состав не распознан или пуст");
      else if (!(p.units_per_day > 0)) add("critical", "bad_dose", "Суточная доза должна быть больше нуля");
      else {
        if (aud.kind === "child")
          add("info", "audience_child",
            `Продукт для детей (${!aud.age_assumed ? "с " + fmt(aud.min_age) + " лет" : "возраст не указан — проверка как для детей с 3 лет"}` +
            `): применены требования к БАД для детей («${aud.evidence.slice(0, 60)}»)`, { basis: CHILD_BASIS });
        if (aud.kind === "child" && aud.min_age < special.child_limits.min_age)
          add("warning", "child_age_unsupported",
            `Продукт для детей с ${fmt(Math.round(aud.min_age * 12))} мес.: нормативы п. 55 для БАД установлены для детей ` +
            "с 1,5 лет (до 3 лет — не более 50% потребности); на более ранний возраст они не распространяются. " +
            "Дозы с ВДУ взрослых не сравниваются; запреты для детей до 3 лет (прил. 9) действуют и для этого возраста. " +
            "Допустимость и дозы — только по документам изготовителя и экспертизе", { basis: CHILD_BASIS });
        if (aud.category_conflict)
          add("warning", "audience_conflict",
            "На этикетке заявлены две категории — БАД и специализированная пищевая продукция для питания спортсменов " +
            `(«${aud.category_conflict}»). Применены нормы для БАД (ВДУ для СПП не используются). Категорию уточните по СГР`,
            { basis: "ТР ТС 021/2011, ст. 4; ТР ТС 027/2012, ст. 7" });
        if (aud.kind === "sport")
          add("info", "audience_sport", "Специализированная пищевая продукция для питания спортсменов: применены нормы Прил. 5 для СПП " +
            "и требования ТР ТС 027/2012", { basis: "ТР ТС 027/2012, ст. 7" });
        const special_ = specialGroupRegimen(p.label_text);
        if (special_)
          add("warning", "special_group_regimen", `Для беременных или кормящих женщин указан отдельный приём («${special_}»): ` +
            "нормы для этих групп программа не проверяет — дозу сверьте вручную");
        cur = sources(p.ingredients);
        cur.form = productForm(p.label_text || "");
        cur.vitmin = /витамин[\p{L}]*.{0,40}минерал|минерал[\p{L}]*.{0,40}витамин/u.test(normalize(p.label_text || ""));
        cur.density = density([p.label_text || "", ...p.ingredients.map((i) => i.raw || i.name)].join(" "));
        pctBasis = new Map();
        p.ingredients.forEach((ing, i) => {
          log(`Компонент «${ing.name}» (${ing.amount == null ? "—" : ing.amount} ${ing.unit || ""})`);
          checkAmountForm(i + 1, ing, add);
          checkProhibited(ing, add, actives);
          checkAdditives(ing, add);
          if (aud.kind === "child" && aud.min_age < 14) checkChildPlant(ing, add, aud);   // прил. 10 — для детей от 3 до 14 лет
          checkNutrient(ing, p, add, findings, nutrientsOut, withAmount, aud);
        });
        for (const g of cur.groups.values()) checkDose(g, p, add, nutrientsOut, aud);
        checkGroupSums(p, add, nutrientsOut, aud, findings);
        checkAdditiveSums(p, add);
        limitUnsupportedAge(findings, nutrientsOut, aud);
        reportPctBasis(add);
        pctGroupColumns(p, findings, add);
        checkFullText(p, add, findings);
        checkScopeDoses(p, add);
        checkPartWhole(p, add);
        if (p.label_text) checkLabel(p.label_text, add, nutrientsOut, aud, p, labelOut);
        else add("warning", "label_missing", "Текст этикетки не передан — маркировка не проверялась; итог относится только к составу и дозам");   // итог без маркировки — не «соответствует»
      }
      unconfirmedByPct(findings, p);
      rereadOutcome(findings, p, add);
      if (p.dose_unverified) unverifiedDose(findings, p.dose_unverified);
      else if (p.dose_min_only) minOnlyDose(findings, p.dose_min_only);
      else if (p.amounts_per_unit && p.units_per_day_min > 0 && p.units_per_day_min < p.units_per_day) regimenRange(findings, nutrientsOut, p);
      // строка таблицы доз: число не подтверждено — «в пределах нормы» в таблице и отчётах не пишется (реоценка .17, №177)
      const unconf = new Set(findings.filter((f) => f.code.startsWith("dose_unconfirmed:")).map((f) => f.code.slice("dose_unconfirmed:".length)));
      for (const r of nutrientsOut) if (unconf.has(r.nutrient_id)) r.unconfirmed = true;
      const rep = buildReport(p, findings, nutrientsOut, labelOut);
      log(`Итог: ${rep.verdict} (нарушений ${rep.counts.critical}, предупреждений ${rep.counts.warning}, ` +
        `инфо ${rep.counts.info}, ok ${rep.counts.ok})`);
      return rep;
    }

    /** Количество расходится с % на этикетке (amount_check): вывод «в пределах нормы» по этому числу не делается —
     *  доза не подтверждена, пока число не сверено с фото (аудит 17.12, D09). Превышение остаётся нарушением. */
    function unconfirmedByPct(findings, p = {}) {
      // число подтверждено повторным чтением строки по фрагменту фото (D09) — расходится, значит, % на этикетке: доза установлена
      const sure = rereadIds(p, "confirmed");
      // часть больше целого (evidence_mass): одно из чисел неверно — вывод «в норме» тоже не делается (реоценка .17, №162)
      const why = new Map();
      for (const f of findings) {
        if (f.code.startsWith("amount_check:")) {
          const id = f.code.slice("amount_check:".length);
          if (!sure.has(id)) why.set(id, "прочитанное количество расходится с % на этикетке; сверьте число с фото");
        } else if (f.code === "evidence_mass") {
          const n = findNutrient(f.ingredient || "");
          if (n && !why.has(n.id)) why.set(n.id, "количество больше, чем жиров в пищевой ценности; сверьте с документами изготовителя");
        }
      }
      if (!why.size) return;
      for (const f of findings) {
        const m = /^(within|low|low_possible|no_upper):(.+)$/.exec(f.code);
        if (!m || !why.has(m[2])) continue;
        f.level = "info"; f.code = `dose_unconfirmed:${m[2]}`;
        f.message = `Вывод о дозе не сделан — ${why.get(m[2])}. По прочитанному числу: ${f.message}`;
        log(`Доза ${m[2]} не подтверждена: ${why.get(m[2])}`);
      }
    }
    /** Повторное чтение строки по фрагменту фото (аудит 17.12, D09): ing.reread = { status: confirmed | conflict, first, second, row_text, coords }. */
    const rereadAmt = (x) => `${fmt(x.amount)} ${x.unit}`;
    const rereadWhere = (r) => (r.full_retry ? "по всему исходному фото" : r.coords ? "по фрагменту фото с этой строкой" : "по исходному фото");
    function rereadIds(p, status) {
      return new Set((p.ingredients || []).filter((i) => i.reread && i.reread.status === status && i.amount != null)
        .map((i) => (findNutrient(i.name) || {}).id).filter(Boolean));
    }
    function rereadNote(ing) {
      const r = ing.reread;
      if (!r) return "";
      if (r.status === "confirmed") return `. Число подтверждено повторным чтением строки ${rereadWhere(r)} — вероятно, неверен % на этикетке`;
      if (r.status === "conflict") return `. Повторное чтение строки ${rereadWhere(r)} дало ${(r.second || []).map(rereadAmt).join(" / ") || "другое число"}`;
      return "";
    }
    /** Подтверждено — справка; расхождение двух прочтений — число не подтверждено: превышение «возможно», «в норме» не выводится,
     *  пока пользователь не сверит число с фото (неподтверждённое число не даёт окончательной рекомендации менять рецептуру). */
    function rereadOutcome(findings, p, add) {
      const conflict = new Map(), sure = new Map();
      for (const ing of p.ingredients || []) {
        const r = ing.reread, n = r && ing.amount != null ? findNutrient(ing.name) : null;
        if (!n) continue;
        if (r.status === "conflict" && !conflict.has(n.id)) conflict.set(n.id, ing);
        else if (r.status === "confirmed" && !sure.has(n.id)) sure.set(n.id, ing);
      }
      for (const [id, ing] of sure) {
        if (conflict.has(id)) continue;
        add("info", `reread_confirmed:${id}`, `«${ing.name}»: количество ${rereadAmt(ing.reread.first || ing)} подтверждено повторным чтением строки ` +
          `${rereadWhere(ing.reread)}${ing.reread.row_text ? ` («${ing.reread.row_text.slice(0, 80)}»)` : ""}`, { ingredient: ing.name });
      }
      for (const [id, ing] of conflict) {
        const r = ing.reread;
        add("warning", `reread_conflict:${id}`, `«${ing.name}»: при чтении всей этикетки — ${rereadAmt(r.first || ing)}, ` +
          `при повторном чтении строки ${rereadWhere(r)} — ${(r.second || []).map(rereadAmt).join(" / ") || "без количества"}` +
          `${r.row_text ? ` («${r.row_text.slice(0, 80)}»)` : ""}. Число не подтверждено: сверьте с фото и исправьте количество на шаге «Текст» — ` +
          "до этого вывод по дозе не окончательный", { ingredient: ing.name });
        for (const f of findings) {
          const m = /^(over_upper|child_over|within|low|low_possible|no_upper):(.+)$/.exec(f.code);
          if (!m || m[2] !== id) continue;
          if (f.level === "critical" && (m[1] === "over_upper" || m[1] === "child_over")) {
            f.level = "warning"; f.code = `${m[1]}_possible:${id}`;
            f.message = f.message.replace(`. ${OVER_FIX}`, "").replace(OVER_FIX, "").replace(/[.\s]+$/u, "");   // по неподтверждённому числу рецептуру не меняют
            f.message += ". Число не подтверждено повторным чтением строки — превышение возможно, но не установлено: сверьте число с фото";
          } else if (!/^over_upper|^child_over/.test(m[1])) {
            f.level = "info"; f.code = `dose_unconfirmed:${id}`;
            f.message = `Вывод о дозе не сделан — повторное чтение строки по фото дало другое число; сверьте с фото. По прочитанному числу: ${f.message}`;
          }
        }
        log(`Доза ${id} не подтверждена: два прочтения строки расходятся`);
      }
    }
    /** Суточная доза не подтверждена (приём и таблица в несвязанных единицах — капли и мл без соотношения на этикетке):
     *  превышение по такой дозе — «возможно», а не нарушение (аудит 17.12, D01). */
    /** «беременным и кормящим женщинам по 1 капсуле, взрослым по 2» — отдельный приём для групп без норм в программе
     *  (дополнение к аудиту 57405a3). Не отдельный: «взрослым, в т.ч. беременным… по 1» — то же число, что у взрослых. */
    function specialGroupRegimen(text) {
      const t = String(text || "").replace(/\s+/g, " ").toLowerCase().replace(/(?<![а-яёa-z])в\s*т\.\s*ч\./gu, "в том числе");
      const adult = new Set([...t.matchAll(/взросл[а-яё]*[^.;]{0,120}?(?<![а-яёa-z])по\s+(\d+(?:[.,]\d+)?(?:\s*[-–—]\s*\d+(?:[.,]\d+)?)?)/gu)].map((m) => m[1].replace(/\s/g,"").replace(/[–—]/g,"-").replace(/,/g, ".")));
      for (const m of t.matchAll(/(?:беременным|кормящим)[^.;]{0,100}?(?<![а-яёa-z])по\s+(\d+(?:[.,]\d+)?(?:\s*[-–—]\s*\d+(?:[.,]\d+)?)?)\s*[а-яёa-z]*/gu)) {
        if (/(?:^|\s)не\s/.test(m[0])) continue;
        if (!adult.size || [...adult].some((n) => n !== m[1].replace(/\s/g,"").replace(/[–—]/g,"-").replace(/,/g, "."))) return m[0].slice(0, 120);
      }
      return null;
    }
    function unverifiedDose(findings, why) {
      for (const f of findings) {
        const over = f.level === "critical" && /^(over_upper|child_over):(.+)$/.exec(f.code);
        if (over) {
          f.level = "warning"; f.code = `${over[1]}_possible:${over[2]}`;
          f.message = `${String(f.message).split(" — ")[0]} — суточная доза не подтверждена (${why}): превышение возможно, но не установлено; укажите приём в единицах таблицы`;
          continue;
        }
        const pos = /^(within|low|low_possible|no_upper):(.+)$/.exec(f.code);
        if (!pos) continue;
        f.level = "info"; f.code = `dose_unconfirmed:${pos[2]}`;
        f.message = `Вывод о дозе не сделан — суточная доза не подтверждена. По предварительному числу: ${f.message}`;
      }
      findings.push({ level: "warning", code: "dose_unverified", ingredient: null, basis: null,
        message: `Суточная доза не подтверждена: ${why}. Выводы о дозах — предварительные; укажите число приёмов в единицах таблицы и проверьте снова` });
      log(`Доза не подтверждена: ${why}`);
    }

    /** Частота приёма не указана («по 1 пастилке во время еды»): доза посчитана на один приём — это нижняя граница.
        Превышение при одном приёме остаётся установленным; «в норме», «ниже нормы» не выводятся (реоценка .17). */
    function minOnlyDose(findings, why) {
      for (const f of findings) {
        if (f.level === "critical" && /^(over_upper|child_over):/.test(f.code)) { f.message += " (уже при одном приёме в сутки)"; continue; }
        const pos = /^(within|low|low_possible|no_upper):(.+)$/.exec(f.code);
        if (!pos) continue;
        f.level = "info"; f.code = `dose_unconfirmed:${pos[2]}`;
        f.message = `Вывод о дозе не сделан — частота приёма не указана. При одном приёме в сутки: ${f.message}`;
      }
      findings.push({ level: "warning", code: "dose_frequency", ingredient: null, basis: null,
        message: `Частота приёма не указана: ${why}. Дозы посчитаны на один приём в сутки — это наименьшая доза; укажите на этикетке, сколько раз в сутки принимать, и проверьте снова` });
      log(`Частота приёма не указана: ${why}`);
    }

    /** Часть больше целого: жирной кислоты на 1 капсулу больше, чем жиров в пищевой ценности на ту же капсулу
        («Омега-3 780 мг» и «жиры – 0,01 г»). Одно из чисел неверно — доза не установлена (реоценка .17, №162). */
    const FACTS_FAT_RE = /(?:пищев[а-яё]*\s+(?:и\s+энергетическ[а-яё]*\s+)?|энергетическ[а-яё]*\s+)ценност[а-яё]*\s*\(?\s*(?:в|на)\s+(\d+(?:[.,]\d+)?)\s*([а-яёa-z]+)[^\n]{0,200}?(?<![а-яё])жир(?:ы|ов|а)?(?![а-яё])\s*[–—:|-]*\s*(\d+(?:[.,]\d+)?)\s*(мг|г)(?![а-яёa-z])/iu;
    const MASS_G = { "г": 1, "мг": 1e-3, "мкг": 1e-6 };
    function checkPartWhole(p, add) {
      const m = p.amounts_per_unit && FACTS_FAT_RE.exec(p.label_text || "");
      if (!m || +m[1].replace(",", ".") !== 1 || /^(?:г|гр|грамм|кг|мл|л|литр|миллилитр)/u.test(m[2].toLowerCase())) return;
      const dec = (m[3].split(/[.,]/)[1] || "").length;
      const fat = +m[3].replace(",", ".") * MASS_G[m[4].toLowerCase()];
      const tol = 0.5 * 10 ** -dec * MASS_G[m[4].toLowerCase()];
      for (const ing of p.ingredients) {
        const n = ing.amount != null && MASS_G[ing.unit] ? findNutrient(ing.name) : null;
        if (!n || !(n.group === "Жирные кислоты" || n.id === "phospholipids")) continue;
        const g = ing.amount * MASS_G[ing.unit];
        if (g > fat + tol + 1e-12)
          add("warning", "evidence_mass", `${n.name}: ${fmt(ing.amount)} ${ing.unit} на 1 ${m[2]} — больше, чем жиров в пищевой ценности ` +
            `на ту же единицу (${m[3]} ${m[4]}), а жирная кислота — часть жиров. Одно из чисел на этикетке неверно; доза не установлена — сверьте с документами изготовителя`,
            { ingredient: ing.name });
      }
    }

    /** Приём «по 1–2 капсулы»: нормы проверяются по наибольшему приёму (этикетка его разрешает), а в таблице и в выводах
        показывается и суточная доза при наименьшем приёме (реоценка .17, №162/№166). */
    function regimenRange(findings, nutrientsOut, p) {
      const k = p.units_per_day_min / p.units_per_day;
      for (const r of nutrientsOut) if (typeof r.daily_amount === "number") r.regimen_min = r.daily_amount * k;
      const byId = new Map(nutrientsOut.map((r) => [r.nutrient_id, r]));
      for (const f of findings) {
        const m = /^(over_upper|over_upper_possible|over_upper_sex|child_over|child_over_possible):(.+)$/.exec(f.code);
        const r = m && byId.get(m[2]);
        if (!r || r.regimen_min == null) continue;
        const lim = m[1].startsWith("child") ? null : r.upper_min ?? r.upper;   // для детей предел — п. 55, в таблице его нет
        f.message += `${/[.!?]$/.test(f.message) ? "" : "."} При наименьшем приёме (${fmt(p.units_per_day_min)} в сутки) — ${fmt(r.regimen_min)} ${r.unit}/сут` +
          (lim != null ? (r.regimen_min > lim ? ": предел превышен и при наименьшем приёме" : ": в пределах нормы — но этикетка допускает и наибольший приём") : "");
      }
      findings.push({ level: "info", code: "dose_range", ingredient: null, basis: null,
        message: `Приём указан диапазоном: от ${fmt(p.units_per_day_min)} до ${fmt(p.units_per_day)} в сутки. Нормы проверены по наибольшему приёму` +
          (nutrientsOut.length ? `; при наименьшем приёме в сутки: ${nutrientsOut.map((r) => `${r.name} — ${fmt(r.regimen_min)} ${r.unit}`).join(", ")}` : "") });
      log(`Приём диапазоном: ${p.units_per_day_min}–${p.units_per_day} в сутки`);
    }

    function checkProhibited(ing, add, actives) {
      const t = normalize(ing.raw || ing.name);
      for (const [item, pats] of prohibitedPats) {
        const hit = pats.map((re) => t.match(re)).find(Boolean);
        if (!hit) continue;
        if (isException(item, t)) { log(`  «${ing.name}» похоже на ${item.id}, но это исключение (${item.exceptions[0]})`); continue; }
        log(`  ЗАПРЕЩЁННЫЙ/ОГРАНИЧЕННЫЙ: «${ing.name}» → ${item.id}, п. ${item.section || "—"} (совпадение «${hit[0]}»), части: ${item.parts || "—"}`);
        const [level, message] = prohibitedVerdict(item, ing, t, actives);
        add(level, `prohibited:${item.id}`, message, { ingredient: ing.name, basis: item.basis });
      }
    }
    /** Уровень и текст замечания с учётом запрещённых частей растения и правила «не в однокомпонентных БАД». */
    function prohibitedVerdict(item, ing, t, actives) {
      const sev = item.severity || "critical", name = ing.name, cat = item.category || "компонент", parts = item.parts || "—";
      if (sev === "info") return [sev, `«${name}»: ${item.note}`];
      const via = item.viability;
      if (via && !pyRe(via.live).test(t)) {
        if (pyRe(via.inactive).test(t))
          return ["info", `«${name}»: указано, что микроорганизмы нежизнеспособны (инактивированы) — запрет ` +
            `п. ${item.section || "—"} относится к жизнеспособным. Подтвердите документами изготовителя`];
        return ["warning", `Компонент «${name}» (${cat}): в БАД запрещены ${item.note[0].toLowerCase() + item.note.slice(1)}. ` +
          "Жизнеспособны ли микроорганизмы, в составе не указано — уточните по документам изготовителя"];
      }
      const { whole, banned, allowed } = itemParts(item);
      const mentioned = partsIn(t);
      log(`    части: запрещено всё=${whole}, запрещены ${[...banned].sort()}, кроме ${[...allowed].sort()}; в составе указаны ${[...mentioned].sort()}`);
      const labels = [...mentioned].sort().map((k) => PART_LABELS[k]).join(", ");
      const single = item.rule === "not_single_component";
      if (allowed.size && item.except_species && !item.except_species.some((sp) => t.includes(sp)))
        // исключение — только для названного вида («кроме Каладиума съедобного (корневище)»), а здесь другой или не указан
        return ["critical", `Компонент «${name}» (${cat}) запрещён для использования в БАД: ${parts}. ` +
          `Исключение относится только к указанному в нём виду — вид в составе не тот или не назван. ${item.note}`];
      let partOk = false, why = null;
      if (allowed.size && [...mentioned].some((k) => allowed.has(k)) && [...mentioned].every((k) => allowed.has(k))) {
        partOk = true; why = `запрещены ${parts.toLowerCase()}; указанная часть (${labels}) допускается`;
      } else if (whole && !allowed.size) {
        /* запрещено всё */
      } else if (whole && allowed.size) {
        if (!single) return ["warning", `Компонент «${name}» (${cat}): в БАД запрещены ${parts.toLowerCase()}. ` +
          `Уточните, что используется именно разрешённая часть. ${item.note}`];
      } else if ([...mentioned].some((k) => banned.has(k))) {
        /* указана запрещённая часть */
      } else if (mentioned.size) {
        partOk = true; why = `запрещены только ${parts.toLowerCase()}; указанная часть (${labels}) не запрещена`;
      } else if (!single) {
        return ["warning", `Компонент «${name}» (${cat}): в БАД запрещены ${parts.toLowerCase()} ` +
          `(${(item.latin_source || "").trim()}). Уточните, какая часть растения используется. ${item.note}`];
      }
      if (partOk) return ["info", `«${name}»: ${why}`];
      if (single) {
        if (actives >= 2) return ["info", `«${name}» не допускается в однокомпонентных БАД; в продукте ${actives} активных компонентов — требование выполнено`];
        return ["warning", `Компонент «${name}» не допускается в однокомпонентных БАД, а продукт, похоже, однокомпонентный. Проверьте состав`];
      }
      const partTxt = whole ? "" : ` (запрещённые части: ${parts.toLowerCase()})`;
      return ["critical", `Компонент «${name}» (${cat}) запрещён для использования в БАД${partTxt}. ${item.note}`];
    }
    /** E-коды в составе сверяются с перечнем разрешённых добавок (ТР ТС 029/2012, прил. 2). */
    const today = () => new Date().toISOString().slice(0, 10);
    /** «2000 мг/кг», «0,4 г/кг», «160 мг/л» → мг/кг (литр жидкости приравнивается к килограмму). */
    /** «2000 мг/кг», «0,4 г/кг», «160 мг/л» → [мг, «кг» или «л»]. */
    function concentration(text) {
      const m = /(?<!\d)(\d+(?:[.,]\d+)?)\s*(мкг|мг|г)\s*\/\s*(кг|л)(?![а-яa-z])/u.exec(text);
      return m ? [parseFloat(m[1].replace(",", ".")) * { мкг: 0.001, мг: 1, г: 1000 }[m[2]], m[3]] : null;
    }
    /** Плотность продукта, кг/л: «плотность 1,20 г/мл» → 1.2 (для пересчёта мг/л в мг/кг). Плотность другого объекта
     *  («глицерин (плотность 1,26 г/мл)», «плотность глицерина 1,26») не берётся: сначала — явно названная плотность продукта. */
    const DENSITY_RE = /плотност[\p{L}]*((?:[^0-9]|\d+\s*°\s*[сc]){0,30}?)(\d+(?:[.,]\d+)?)\s*(кг\s*\/\s*л|г\s*\/\s*мл|г\s*\/\s*см3|г\s*\/\s*см³|кг\s*\/\s*дм3|г\s*\/\s*л)/gu;
    const DENSITY_PRODUCT_RE = /продукт|бад|сироп|раствор|эликсир|капел|жидкост|готов|содержим/u;
    const DENSITY_FILLER_RE = /^(при|t|°[\p{L}\d]*|\d+|составля[\p{L}\d]*|равн[\p{L}\d]*|около|не|менее|более|примерно|ок|г|кг|мл|л|см3)$/u;
    function density(text) {
      const t = normalize(text || "");
      let best = null;
      for (const m of t.matchAll(DENSITY_RE)) {
        const gap = m[1];
        const before = t.slice(Math.max(0, m.index - 40), m.index).split(/[.;:]/u).pop();
        const opened = before.lastIndexOf("(") > before.lastIndexOf(")");
        const named = (gap.match(/[а-яa-z°]+\d*/gu) || []).filter((w) => !DENSITY_FILLER_RE.test(w));
        if ((named.length && !DENSITY_PRODUCT_RE.test(gap)) || (opened && !DENSITY_PRODUCT_RE.test(before))) continue;   // плотность ингредиента
        const score = DENSITY_PRODUCT_RE.test(gap + " " + before) ? 2 : 1;
        let v = parseFloat(m[2].replace(",", "."));
        if (m[3].replace(/\s/g, "") === "г/л") v /= 1000;
        if (!best || score > best[0]) best = [score, v];
      }
      return best ? best[1] : null;
    }
    /** Предел из приложений ТР ТС 029 («350 мг/кг», «1 г/кг», «2 г/л (кг)») → мг/кг; составные пределы — null. */
    function levelMgPerKg(level) {
      const m = /^\s*(\d+(?:[.,]\d+)?)\s*(мг|г)\s*\/\s*(кг|л)(\s*\(кг\))?(\s*\(?в готовых к употреблению продуктах\)?)?\s*$/iu.exec(level);
      return m ? parseFloat(m[1].replace(",", ".")) * (m[2].toLowerCase() === "г" ? 1000 : 1) : null;
    }
    /** Формы БАД, к которым относится строка приложения: жидкие / твёрдые / сиропы и жевательные таблетки. */
    function categoryForms(category) {
      const c = category.toLowerCase(), out = new Set();
      if (/сироп|жевательн[\p{L}]*\s+таблет/u.test(c)) return new Set(["syrup"]);   // «жевательная резинка» — другая продукция   // «витамины и минеральные вещества в форме сиропов и жевательных таблеток» — отдельная категория
      if (/жидк/u.test(c)) out.add("liquid");
      if (/тверд|таблет|капсул|порошк|сух/u.test(c)) out.add("solid");
      return out.size ? out : new Set(["any"]);
    }
    /** Форма продукта по тексту этикетки (для пределов пищевых добавок). */
    function productForm(label) {
      const t = normalize(label), out = new Set();
      if (/сироп|жевательн[\p{L}]* таблет/u.test(t)) out.add("syrup");
      if (/жевательн[\p{L}]* таблет/u.test(t)) out.add("solid");   // жевательные таблетки — твёрдая форма, не жидкая
      if (/(?<![а-я])(жидк[\p{L}]*|раствор[\p{L}]*|капли|сироп[\p{L}]*|эликсир[\p{L}]*|бальзам[\p{L}]*|напиток)(?![а-я])/u.test(t)) out.add("liquid");
      if (!out.size && /(?<![а-я])(таблетк[\p{L}]*|капсул[\p{L}]*|порошок|порошк[\p{L}]*|пастилк[\p{L}]*|драже|гранул[\p{L}]*)(?![а-я])/u.test(t)) out.add("solid");
      return out;
    }
    /** Диапазон («100–900 мг») и минус («-100 мг») в количестве: дозы считаются по верхней границе / по модулю,
        но на этикетке нужно одно значение содержания. */
    function checkAmountForm(k, ing, add) {
      if (ing.amount == null) return;
      const amount = `${fmt(ing.amount)} ${ing.unit || ""}`.trim(), basis = "ТР ТС 022/2011, ст. 4.9, пп. 6, 10";
      if (ing.amount_min != null)
        add("warning", `amount_range:${k}`, `«${ing.name}»: указан диапазон ${fmt(ing.amount_min)}–${amount} — дозы посчитаны по верхней границе (${amount}). ` +
          "Укажите одно значение содержания на порцию", { ingredient: ing.name, basis });
      if (ing.negative)
        add("warning", `amount_negative:${k}`, `«${ing.name}»: перед количеством стоит минус (−${amount}) — это опечатка или ошибка распознавания; ` +
          `дозы посчитаны по ${amount}. Исправьте запись`, { ingredient: ing.name, basis });
    }
    function checkAdditives(ing, add) {
      const permitted = additives.permitted, basis = additives._meta.short_source;
      const t = normalize(ing.raw || ing.name), seen = new Set();
      for (const m of t.matchAll(E_CODE_RE)) {
        const num = m[1], letter = m[2] || "", code = `E${num}${letter}`;
        if (seen.has(code)) continue;
        seen.add(code);
        const excluded = (additives.excluded || {})[code];
        if (excluded) {                    // исключена из перечня разрешённых (Решение Совета ЕЭК № 84)
          log(`  пищевая добавка ${code}: ИСКЛЮЧЕНА (${excluded.basis})`);
          const tr = additives._meta.excluded_transition;
          if (tr && excluded.basis.includes("№ 84") && today() < tr.until)
            add("warning", `additive:${code}`, `Пищевая добавка ${code} (${excluded.name}) ${tr.message.replace("{until}", tr.until.split("-").reverse().join("."))}`,
              { ingredient: ing.name, basis: tr.basis });
          else add("critical", `additive:${code}`, `Пищевая добавка ${code} (${excluded.name}) ${excluded.basis} — применение не допускается`,
            { ingredient: ing.name, basis });
          continue;
        }
        const variants = Object.keys(permitted).filter((k) => new RegExp(`^E${num}[a-z]+$`).test(k)).sort();
        if (!letter && !(code in permitted) && variants.length) {
          // «E150» без буквы: E150a–E150d — разные добавки с разными условиями применения
          log(`  пищевая добавка ${code}: без буквенной части (${variants.join(", ")})`);
          add("warning", `additive:${code}`, `Пищевая добавка «${code}» указана без буквенной части: в перечне это разные добавки — ` +
            `${variants.slice(0, 5).map((k) => `${k} (${permitted[k].replace(/ *[(].*$/s, "").slice(0, 40)})`).join(", ")}. ` +
            "Укажите полный индекс: от него зависят условия применения и максимальный уровень", { ingredient: ing.name, basis });
          continue;
        }
        const ok = code in permitted || (!letter && Object.keys(permitted).some((k) => k.slice(1).replace(/[a-z]+$/, "") === num)) ||
          (letter && `E${num}` in permitted);
        log(`  пищевая добавка ${code}: ${ok ? `разрешена (${(permitted[code] || permitted["E" + num] || "").slice(0, 50)})` : "НЕТ В ПЕРЕЧНЕ"}`);
        if (ok) {
          if (additives.notes[code]) add("info", `additive:${code}`, `Пищевая добавка ${code}: ${additives.notes[code]}`, { ingredient: ing.name, basis });
          checkAdditiveUsage(code, num, ing, add);
          continue;
        }
        const known = additives.banned_names.find((b) => b.code === code);
        add("critical", `additive:${code}`, `Пищевая добавка ${code}${known ? ` (${known.name})` : ""} не входит в перечень разрешённых — применение не допускается`,
          { ingredient: ing.name, basis });
      }
      for (const [b, res] of bannedNames) {
        if (!seen.has(b.code) && res.some((re) => re.test(t))) {
          log(`  запрещённая добавка по названию: ${b.code} (${b.name})`);
          add("critical", `additive:${b.code}`, `Пищевая добавка ${b.code} (${b.name}) не входит в перечень разрешённых — применение не допускается`,
            { ingredient: ing.name, basis });
        }
      }
    }
    /** Приложения 3–17 ТР ТС 029/2012: допускается ли добавка в БАД и с каким максимальным уровнем. */
    function checkAdditiveUsage(code, num, ing, add) {
      const u = additives.usage[code] || additives.usage["E" + num];
      if (!u) return;
      const name = (additives.permitted[code] || additives.permitted["E" + num] || "").replace(/\s*\(.*$/s, "").slice(0, 60);
      if (!u.bad.length && !u.general) {
        log(`  ${code}: в приложениях 3–17 нет строки для БАД (${u.functions.join(", ")})`);
        add("warning", `additive_not_for_bad:${code}`,
          `Пищевая добавка ${code} (${name}) как ${u.functions.join(", ")} разрешена только в определённых видах ` +
          "пищевой продукции; биологически активных добавок среди них нет", { ingredient: ing.name, basis: "ТР ТС 029/2012, прил. 3–17" });
        return;
      }
      let levels = u.bad.filter((b) => b.level && b.level.toLowerCase() !== "согласно тд");
      let limits = levels.map((b) => [b, levelMgPerKg(b.level)]).filter(([, v]) => v != null);
      const grp = (additives.sum_groups || []).find((g) => g.codes.includes(code));
      if (grp) {                               // «БОА - 400 мг/кг, БОТ - 400 мг/кг…» — общий предел группы
        levels = [{ category: "Биологически активные добавки к пище", level: `${fmt(grp.limit)} мг/кг`, annex: 4 }];
        limits = [[levels[0], grp.limit]];
      }
      const conc = additiveConc(code, ing, add);
      if (conc != null && limits.length && additiveLevel(code, name, conc, limits, ing, add)) return;
      if (levels.length) {
        const text = levels.slice(0, 3).map((b) => `${b.category.replace(/^Биологически активные добавки к пище:?\s*/i, "") || "БАД"} — ${b.level}`).join("; ");
        add("info", `additive_level:${code}`, `Пищевая добавка ${code} (${name}) в БАД — не более: ${text} (сверьте с рецептурой)`,
          { ingredient: ing.name, basis: `ТР ТС 029/2012, прил. ${levels[0].annex}` });
      }
    }

    /** Уровень добавки на этикетке в мг/кг; мг/л — через плотность продукта (без неё — запрос плотности). */
    function additiveConc(code, ing, add) {
      const c = concentration(normalize(ing.raw || ing.name));
      if (!c) return null;
      const [v, per] = c;
      if (per === "кг") return v;
      if (cur.density) { log(`  ${code}: ${v} мг/л ÷ ${cur.density} кг/л = ${v / cur.density} мг/кг`); return v / cur.density; }
      add("warning", `additive_unit:${code}`, `Пищевая добавка ${code}: уровень указан как ${fmt(v)} мг/л, а предел ТР ТС 029 — в мг/кг. Для пересчёта нужна ` +
        "плотность продукта (кг/л) — укажите её; без неё соответствие пределу не установлено", { ingredient: ing.name, basis: "ТР ТС 029/2012, прил. 3–17" });
      return null;
    }
    /** Сравнение с пределом своей категории БАД; строка «сиропы и жевательные таблетки» — отдельная категория. true — замечание дано. */
    function additiveLevel(code, name, conc, limits, ing, add) {
      const catOf = (b) => b.category.replace(/^Биологически активные добавки к пище:?\s*[-–,]?\s*/i, "") || "БАД";
      const pf = cur.form || new Set(), has = (s, f) => [...s].some((x) => f.has(x));
      const rows = limits.map(([b, v]) => [b, v, categoryForms(b.category)]);
      const base = rows.filter(([, , f]) => !f.has("syrup")).map(([b, v]) => [b, v]);
      let syr = rows.filter(([, , f]) => f.has("syrup") && pf.has("syrup")).map(([b, v]) => [b, v]);
      let form = new Set([...pf].filter((x) => x !== "syrup"));
      if (!form.size && pf.has("syrup")) form = new Set(["liquid"]);
      let fit = base.filter(([b]) => has(form, categoryForms(b.category)));
      if (!fit.length) fit = base.filter(([b]) => { const f = categoryForms(b.category); return f.size === 1 && f.has("any"); });
      if (!fit.length) fit = form.size ? [] : base;
      if ((!fit.length || cur.vitmin) && syr.length) { fit = syr; syr = []; }
      if (!fit.length) return false;
      const [loB, lo] = fit.reduce((a, x) => (x[1] < a[1] ? x : a)), [hiB, hi] = fit.reduce((a, x) => (x[1] > a[1] ? x : a));
      const concTxt = `${fmt(conc)} мг/кг`, basis = (b) => `ТР ТС 029/2012, прил. ${b.annex}`;
      const where = (b) => (catOf(b) === "БАД" ? "для БАД" : `для БАД (${catOf(b)})`);
      if (conc <= lo + 1e-9) {
        add("info", `additive_level:${code}`, `Пищевая добавка ${code} (${name}): на этикетке ${concTxt} — в пределах ${where(loB)}: не более ${loB.level}`,
          { ingredient: ing.name, basis: basis(loB) });
        return true;
      }
      if (conc <= hi + 1e-9) {
        add("warning", `additive_level:${code}`, `Пищевая добавка ${code} (${name}): на этикетке ${concTxt}. Предел зависит от формы БАД: ${catOf(loB)} — ` +
          `${loB.level}, ${catOf(hiB)} — ${hiB.level}; форма продукта не определена — укажите её`, { ingredient: ing.name, basis: basis(hiB) });
        return true;
      }
      const s = syr.find(([, v]) => conc <= v + 1e-9);
      if (s) {
        add("warning", `additive_level:${code}`, `Пищевая добавка ${code} (${name}): на этикетке ${concTxt} — больше предела для БАД (${catOf(hiB)}: ${hiB.level}). ` +
          `До ${s[0].level} допускается только в БАД — витаминах и минеральных веществах в форме сиропов и ` +
          "жевательных таблеток: подтвердите, что продукт относится к этой категории", { ingredient: ing.name, basis: basis(s[0]) });
        return true;
      }
      add("warning", `additive_level:${code}`, `Пищевая добавка ${code} (${name}): на этикетке ${concTxt}, а ${where(hiB)} допускается не более ${hiB.level}`,
        { ingredient: ing.name, basis: basis(hiB) });
      return true;
    }
    /** Добавки с общим пределом «по отдельности или в комбинации»: сумма долей от предела каждой — не более 1. */
    function checkAdditiveSums(p, add) {
      for (const g of additives.sum_groups || []) {
        const parts = new Map();             // одна добавка, названная в составе и в таблице, — одно поступление
        for (const ing of p.ingredients) {
          const t = normalize(ing.raw || ing.name);
          const codes = [...new Set([...t.matchAll(E_CODE_RE)].map((m) => `E${m[1]}${m[2] || ""}`))].filter((c) => g.codes.includes(c)).sort();
          const c = concentration(t);
          // «E320 и E321 — по 250 мг/кг (каждый)» — количество относится к каждой
          if (c && (codes.length === 1 || (codes.length && EACH_RE.test(t)))) {
            const v = c[1] === "кг" ? c[0] : cur.density ? c[0] / cur.density : null;
            if (v != null) for (const code of codes) parts.set(code, Math.max(parts.get(code) || 0, v));
          }
        }
        if (!parts.size) continue;
        const total = fsum([...parts.values()].map((v) => v / g.limit)), what = [...parts].map(([c, v]) => `${c} ${fmt(v)} мг/кг`).join(" + ");
        log(`  сумма долей ${g.name}: ${what} = ${Math.round(total * 1000) / 1000}`);
        if (total > 1 + 1e-9 && parts.size > 1)   // одна добавка — уже сравнена со своим пределом
          add("warning", "additive_sum", `Пищевые добавки (${g.name}): ${what} — сумма долей от предела ` +
            `${fmt(g.limit)} мг/кг составляет ${share(total)}, больше 1`, { basis: g.basis });
      }
    }
    const EACH_RE = /(?<![а-яa-z])(по\s+\d|кажд|each)/u;
    /** Доля больше 1 — без округления до 1: 401/400 → «1,0025». */
    function share(x) {
      const roundHalfUp = (v, n) => Math.floor(v * 10 ** n + 0.5) / 10 ** n;
      let d = 2;
      while (roundHalfUp(x, d) <= 1 && d < 6) d++;
      return String(roundHalfUp(x, d)).replace(".", ",");
    }
    function checkNutrient(ing, p, add, findings, out, withAmount, aud = { kind: "adult" }) {
      const marker = extractMarker(ing);
      if (marker) {
        const v = ing.unit ? convert(ing.amount, ing.unit, marker) : null;
        const k = p.amounts_per_unit ? p.units_per_day : 1, top = v != null ? v * k : null;
        const over = top != null && marker.upper != null && top > marker.upper;
        add(over ? "warning" : "info", `extract_marker:${marker.id}`,
          `«${ing.name}» ${fmt(ing.amount)} ${ing.unit || ""}: это масса экстракта, а не вещества «${marker.name}» — сколько его в экстракте, ` +
          "на этикетке не указано, доза не установлена" +
          (top == null || marker.upper == null ? ". Укажите стандартизацию экстракта (содержание вещества), чтобы проверить его по нормам"
            : over ? `. Если экстракт — в основном это вещество, верхний допустимый уровень (${fmt(marker.upper)} ${marker.unit}) может быть превышен: ` +
              `до ${fmt(top)} ${marker.unit}/сут. Укажите стандартизацию экстракта`
            : `; даже если весь экстракт — это вещество, ${fmt(top)} ${marker.unit}/сут не превышает верхний допустимый уровень (${fmt(marker.upper)} ${marker.unit})`),
          { ingredient: ing.name });
        return;
      }
      let [n, alias] = matchNutrient(ing.name);
      if (!n) {
        log("  нет в справочнике нормируемых веществ");
        const hint = ing.amount != null ? partialRowHint(ing.name) : null;
        if (hint && !findings.some((f) => f.ingredient === ing.name)) {
          const amt = `${fmt(ing.amount)} ${ing.unit || ""}`.trim();
          add("warning", "partial_row",
            (hint[0] === "cut" ? `Строка «${ing.name} ${amt}» распознана не полностью — возможно, это «${hint[1]}». `
              : `Строка с количеством ${amt} распознана без названия вещества («${ing.name}»). `) +
            "Сверьте с этикеткой и исправьте название на шаге «Текст»: иначе вещество не проверяется по нормам", { ingredient: ing.name });
        } else if (cur.hasChild.has(ing)) log("  в строке после него указано нормируемое вещество — проверяется оно");
        else if (groupMember(ing.name)) log(`  входит в норматив суммы «${groupMember(ing.name).id}» — проверяется сумма`);
        else if (pyRe(rules.carrier_pattern).test(normalize(ing.name))) log("  носитель / наполнитель — не нормируется");
        else if (ing.amount != null && !findings.some((f) => f.ingredient === ing.name) && NORM_NOT_SET.test(normalize(`${ing.name} ${ing.raw || ""}`)))
          add("info", "norm_not_set",
            `«${ing.name}»: на этикетке указано, что АУП не установлен — сверка с нормами не выполняется, допустимость количества ` +
            "подтверждается СГР/экспертизой. Для БАВ растительного сырья без АУП — не более 50% разовой терапевтической дозы",
            { ingredient: ing.name, basis: "Единые сан.-эпид. требования, гл. II, разд. 1, п. 55" });
        else if (ing.amount != null && !findings.some((f) => f.ingredient === ing.name))
          add("warning", "unknown_ingredient",
            `«${ing.name}» нет в справочнике нормируемых веществ — проверьте допустимость по СГР/экспертизе`,
            { ingredient: ing.name });
        return;
      }
      log(`  нормируемое вещество: ${n.id} (синоним «${alias}»)`);
      if (additiveUse(ing)) { log(`  пищевая добавка без количества — не источник «${n.name}»: формы и ограничения не проверяются`); return; }
      const se = cur.src.get(ing);
      if (se && se.role === "combo") { log(`  сумма нескольких веществ одной строкой — к «${n.name}» не прибавляется, каждое проверяется своей строкой`); return; }
      checkForm(n, ing, add, aud);
      if (aud.kind === "sport" && special.sport_listed_groups.includes(n.group) && !(n.id in special.forms_sport))
        add("warning", `sport_not_listed:${n.id}`,
          `«${ing.name}»: ${n.name} нет в перечне веществ и их форм для специализированной пищевой продукции ` +
          "для питания спортсменов (прил. 11). Основание для внесения уточните по СГР",
          { ingredient: ing.name, basis: "Единые сан.-эпид. требования, гл. II, разд. 1, прил. 11" });
      if (aud.kind === "child" && aud.min_age < 14) checkChildAllowed(n, ing, add, aud);   // «только витамины и минеральные вещества…» — для детей от 3 до 14 лет
      if (ing.amount == null || !ing.unit) {
        if (withAmount.has(n.id)) { log("  количество указано в другом месте состава — пропускаю"); return; }
        if (n.min_15 === false) { log("  вспомогательное/пищевое вещество без количества — замечаний нет"); return; }
        if (techFunction.test(ing.name)) { log("  указана технологическая функция (пищевая добавка) — не источник нутриента, замечаний нет"); return; }
        add("info", "no_amount", `Для «${ing.name}» (${n.name}) не указано количество — сверка с ВДУ не выполнялась`,
          { ingredient: ing.name });
        return;
      }
      const value = convert(ing.amount, ing.unit, n);
      if (value == null) {
        add("warning", "unit_mismatch", `Не удалось перевести ${fmt(ing.amount)} ${ing.unit} в ${n.unit} для «${ing.name}»`,
          { ingredient: ing.name });
        return;
      }
      const e = cur.src.get(ing) || { v: value, lo: value, hi: value, salt: null, role: "count", n };
      const loV = e.lo, hiV = e.hi;
      const [legal, other] = pctRefs(n, aud);
      if (ing.label_pct && legal.length) {
        // основание для % — см. pctRefs; для сверки числа с фото годится любое из оснований (и устаревшее)
        const near = (x) => Math.min(Math.max(x, loV), hiV);   // ближайшее к x количество вещества (для соли — диапазон)
        const expected = [...legal, ...other].map(([a]) => (ing.label_pct / 100) * a)
          .reduce((best, x) => (Math.abs(near(x) - x) / x < Math.abs(near(best) - best) / best ? x : best));
        const dev = Math.abs(near(expected) - expected) / expected;
        log(`  сверка с % на этикетке: ${ing.label_pct}% → ≈${expected} ${n.unit}, распознано ${loV}–${hiV} (расхождение ${Math.round(dev * 100)}%)`);
        if (e.salt && e.salt.fraction && dev > OCR_CHECK_TOLERANCE && Math.abs(value - expected) / expected <= 0.05)
          add("warning", `label_pct_salt:${n.id}`,
            `«${ing.name}»: ${ing.label_pct}% на этикетке посчитаны от массы соли (${fmt(ing.amount)} ${ing.unit}), ` +
            `а не от количества вещества «${n.name}» (${amountRange(loV, hiV, n.unit, true)}). % нужно пересчитать`,
            { ingredient: ing.name, basis: SALT_BASIS });
        else if (dev > OCR_CHECK_TOLERANCE) {
          // то же число у другой строки раздела — возможно, прочитана соседняя строка (аудит 17.12, D09: таурин 100 мг — это аргинин)
          const all = p.ingredients || [], at = all.indexOf(ing);
          const twin = all.map((o, j) => [o, Math.abs(j - at)]).filter(([o]) => o !== ing && o.amount === ing.amount && o.unit === ing.unit &&
            (o.block || 0) === (ing.block || 0) && findNutrient(o.name)?.id !== n.id).sort((a, b) => a[1] - b[1]).map(([o]) => o)[0];
          add("warning", `amount_check:${n.id}`,
            `«${ing.name}»: распознано ${fmt(ing.amount)} ${ing.unit}, но указанные рядом ${ing.label_pct}% АУП ` +
            `соответствуют ≈${fmt(expected)} ${n.unit}. Проверьте число на фото и исправьте текст` +
            (twin ? `; такое же число у строки «${twin.name}» — возможно, прочитана соседняя строка` : "") + rereadNote(ing), { ingredient: ing.name });
        }
        else if (loV === hiV) checkLabelPct(n, ing, loV, legal, other, add);
      } else if (ing.label_pct === 0 && legal.length && loV === hiV && loV > 0) checkLabelPct(n, ing, loV, legal, other, add);   // «0%» у ненулевого количества
      if (e.role === "parent") { if (e.salt) checkSaltPair(n, e, add); log("  масса соли — в сумму идёт указанный пересчёт"); }
      else if (e.role === "part") log(`  часть строки «${e.pair.ing.name}» — уже входит в неё`);
      else if (e.role === "total") log("  итоговая строка — сверяется с суммой, а не прибавляется");
      else if (e.role === "other") log("  «другие» — часть итога группы вместе с её веществами, к самому веществу не прибавляется");
    }
    /** От чего считать «% от суточной потребности» на этикетке БАД (ТР ТС 022, ст. 4.9, п. 9–10) — как _pct_refs в analyzer.py. */
    function pctRefs(n, aud) {
      const tr = rules.label_reference.values[n.id];
      const aup = n.adequate_by_sex ? Object.values(n.adequate_by_sex) : n.adequate ? [n.adequate] : [];
      let child = [];
      const norms = aud.kind === "child" ? special.child_norms[n.id] : null;
      if (norms)
        child = childGroups(aud).filter((g) => g in norms).flatMap((g) => [...new Set(childNormRange(norms[g], aud.sex))].map((v) => [v, "basis_child"]));
      const trs = tr ? [[tr, "basis"]] : [], aups = aup.map((v) => [v, "basis_aup"]);
      const legal = child.length ? child : trs.length ? trs : aups;
      return [legal, [...trs, ...aups].filter((r) => !legal.some((l) => l[0] === r[0] && l[1] === r[1]))];
    }
    /** % на этикетке против основания по ТР ТС 022 (количество распознано верно — проверено выше). */
    function checkLabelPct(n, ing, amount, legal, other, add) {
      const mm = rules.label_pct_mismatch, p = ing.label_pct;
      const fits = (ref) => { const real = (100 * amount) / ref; return Math.abs(real - p) < mm.min_points || Math.abs(real - p) / real <= mm.min_relative; };
      if (legal.some(([a]) => fits(a))) return;
      const [ref, key] = legal.reduce((best, r) => (Math.abs((100 * amount) / r[0] - p) < Math.abs((100 * amount) / best[0] - p) ? r : best));
      const real = (100 * amount) / ref;
      const what = { basis: "средней суточной потребности по прил. 2 ТР ТС 022",
        basis_aup: "АУП по прил. 5 Решения № 299 (в прил. 2 ТР ТС 022 этого вещества нет)",
        basis_child: "суточной потребности детей этого возраста (продукция для детей)" }[key];
      const used = other.find(([a]) => fits(a));
      if (used) {
        // посчитано от другого основания (обычно АУП Решения № 299) — одно замечание на все вещества, см. reportPctBasis
        const k = used[1] + "|" + key;
        if (!pctBasis.has(k)) pctBasis.set(k, []);
        pctBasis.get(k).push(`${n.name} — ${fmt(p)}% → ${Math.round(real)}%`);
        return;
      }
      // оба основания рядом: от чего посчитан % на этикетке и от чего считает программа (и почему) — прежде чем предлагать исправление
      const names = { basis: "прил. 2 ТР ТС 022", basis_aup: "АУП по прил. 5 Решения № 299", basis_child: "потребность детей этого возраста" };
      const others = other.length ? ` (в справочниках есть: ${other.map(([a, k]) => `${names[k]} — ${fmt(a)} ${n.unit}`).join("; ")})` : "";
      const onLabel = p > 0 ? `на этикетке ${fmt(p)}% — это расчёт от ≈${fmt(Math.floor((1000 * amount) / p + 0.5) / 10)} ${n.unit}, такого основания в справочниках программы нет${others}`
        : `на этикетке ${fmt(p)}% при ненулевом количестве`;
      add("warning", `label_pct_mismatch:${n.id}`,
        `${n.name}: ${onLabel}. Программа считает от ${fmt(ref)} ${n.unit} — ${what}${PCT_WHY[key]}: ${fmt(ing.amount)} ${ing.unit} — это ${Math.round(real)}%. ` +
        "% нужно пересчитать или подтвердить документом другое основание",
        { ingredient: ing.name, basis: mm[key] });
    }
    const PCT_WHY = { basis: ", для БАД это основание по ТР ТС 022, ст. 4.9, п. 9–10", basis_aup: "", basis_child: ", ТР ТС 022, ст. 4.9, п. 9, абз. 2" };
    let pctBasis = new Map();
    function reportPctBasis(add) {
      const mm = rules.label_pct_mismatch;
      const src = { basis: "средней суточной потребности по прил. 2 ТР ТС 022", basis_aup: "АУП по прил. 5 Решения № 299" };
      const need = { basis: "средняя суточная потребность по прил. 2 ТР ТС 022",
        basis_child: "суточная потребность детей этого возраста (продукция для детей, п. 9, абз. 2)" };
      for (const [k, rows] of pctBasis) {
        const [used, key] = k.split("|");
        add("warning", "label_pct_basis",
          `% от суточной потребности на этикетке посчитаны от ${src[used]}. По ТР ТС 022, ст. 4.9, п. 9–10 основание — ` +
          `${need[key]}; правильные значения: ${rows.join("; ")}`, { basis: mm[key] });
      }
    }
    // строка таблицы с несколькими колонками % («12,5 мкг (500 МЕ) | 250 | 83 | 83») и заголовок с разными группами
    const PCT_ROW_RE = /(?<![\d.,])\d+(?:[.,]\d+)?\s*(?:мкг|мг|г|МЕ)(?![а-яёa-z])(?:\s*\([^)|]{0,25}\))?\s*(?:\|\s*\d{1,4}(?:[.,]\d+)?\s*[¹²³⁴⁵⁶⁷⁸⁹*%]*\s*){2,}/giu;
    const PCT_SPLIT_RE = /для\s+взросл[а-яё]*[^|\n]{0,40}\|[^|\n]{0,65}для\s+дет|для\s+дет[а-яё]*[^|\n]{0,40}\|[^|\n]{0,65}для\s+взросл/iu;
    const PCT_GROUPS = [/взросл/iu, /(?<![а-яё])дет(?:ей|ям|и|ск)/iu, /беремен|кормящ/iu];
    /** % суточной потребности для разных групп в разных колонках: программа сверяет одно число на строку — замечания
     *  о «неверном %» по первой колонке не доказаны; вместо них — сверка каждой колонки со своим основанием. */
    function pctGroupColumns(p, findings, add) {
      const t = String(p.label_text || "");
      const row = [...t.matchAll(PCT_ROW_RE)].find((m) => PCT_GROUPS.filter((re) => re.test(t.slice(Math.max(0, m.index - 500), m.index))).length >= 2);
      if (!row) return;
      // отдельные колонки «для взрослых» и «для детей»: детская колонка не сверена — «Проверить»; иначе (беременные, кормящие) — справка
      const split = PCT_SPLIT_RE.test(t.slice(Math.max(0, row.index - 500), row.index));
      const moved = findings.filter((f) => /^label_pct_mismatch:|^label_pct_basis$/.test(f.code));
      for (const f of moved) findings.splice(findings.indexOf(f), 1);
      add(moved.length || split ? "warning" : "info", "label_pct_groups", `Проценты суточной потребности указаны в нескольких колонках для разных групп («${row[0].replace(/\s+/g, " ").trim()}»): ` +
        "программа сверяет одно число на строку — сверьте каждую колонку со своим основанием (взрослые — прил. 2 ТР ТС 022, дети, беременные и кормящие — " +
        "нормы физиологической потребности своей группы)" + (moved.length ? `; замечания о % по первой колонке не выводятся (${moved.length})` : ""));
    }
    /** Масса соли и рядом её пересчёт на вещество: сверить пересчёт с долей вещества в соли. */
    function checkSaltPair(n, e, add) {
      const b = e.pair;
      if (b.parents[b.parents.length - 1] !== e) return;     // несколько солей с одним пересчётом — сверка один раз
      const ps = b.parents, unit = n.unit;
      const lo = fsum(ps.map((x) => x.lo)), hi = fsum(ps.map((x) => x.hi));
      log(`  масса соли; количество вещества указано: «${b.ing.name}» ${fmt(b.v)} ${unit}`);
      if (ps.every((x) => x.salt.fraction) && !(lo * (1 - SALT_TOLERANCE) <= b.v && b.v <= hi * (1 + SALT_TOLERANCE))) {
        const names = ps.map((x) => `«${x.ing.name}» ${fmt(x.ing.amount)} ${x.ing.unit}`).join(" + ");
        const shares = ps.map((x) => `${x.salt.name} — ${saltShare(x.salt)}`).join(", ");
        add("warning", `salt_check:${n.id}`,
          `${names}: в такой массе соли (доля вещества: ${shares}) — ` +
          `${amountRange(lo, hi, unit, true)} вещества «${n.name}», а на этикетке указано ${fmt(b.v)} ${unit}. ` +
          "Проверьте расчёт на этикетке", { ingredient: ps[ps.length - 1].ing.name, basis: SALT_BASIS });
      }
    }
    /** Масса соли вместо массы вещества: количество вещества посчитано по доле в соли. */
    function checkSalt(n, e, add) {
      const s = e.salt, ing = e.ing, unit = n.unit, mass = `${fmt(ing.amount)} ${ing.unit}`;
      let msg;
      if (s.fraction) {
        const f = e.v ? [e.lo / e.v, e.hi / e.v] : saltFraction(s, ing), w = s.stereo ? null : hydrate(ing.name);   // «0 мг» — доля по формуле
        const form = s.stereo ? vitEForm(ing) : null;
        const note = s.stereo
          ? (form === "dl" ? ", синтетическая форма dl- (all-rac): активна половина" : form === "d" ? ", природная форма d- (RRR)"
            : ", зависит от формы: природная d- (RRR) или синтетическая dl- (all-rac) — не названа")
          : `${w ? `, ${w}-водная форма` : w === 0 ? ", безводная форма" : ""}` +
            `${f[0] !== f[1] ? ", зависит от содержания воды и формы соли — не названы" : ""}`;
        msg = `«${ing.name}» ${mass} — масса соли, а не вещества «${n.name}». Вещества в ней ` +
          `${amountRange(e.lo, e.hi, unit, true)} (доля ${saltShare({ fraction: f })} по формуле${note}); ` +
          "нормы установлены для самого вещества, дозы проверены по расчёту. " +
          `Укажите на этикетке количество вещества («${n.name} … ${unit}» или «в пересчёте на …»)`;
      } else
        msg = `«${ing.name}» ${mass}: похоже, указана масса соединения, а не вещества «${n.name}»; доля вещества ` +
          "в этой форме не постоянна. Нормы установлены для самого вещества — укажите его количество. " +
          "До уточнения превышение оценено по массе соединения как наибольшему возможному значению";
      add("warning", "compound_mass", msg, { ingredient: ing.name, basis: SALT_BASIS });
    }
    /** Что этикетка говорит о количестве вещества: сумма строк каждого раздела и каждая строка «всего/итого». */
    function statements(items) {
      const blocks = new Map();
      for (const e of items) if (e.role === "count") { if (!blocks.has(e.block)) blocks.set(e.block, []); blocks.get(e.block).push(e); }
      const out = [];
      for (const [b, rows] of blocks) if (rows.some((r) => !r.secondary))
        out.push({ rows, lo: fsum(rows.map((r) => r.lo)), hi: fsum(rows.map((r) => r.hi)),
          where: b === 0 ? "перечень «Состав»" : "таблица содержания" });
      for (const e of items) if (e.role === "total") out.push({ rows: [e], lo: e.lo, hi: e.hi, where: `«${e.ing.name}»` });
      return out;
    }
    const pctRange = (res, of = "adequate") => {
      const ref = of === "adequate" ? res.adequate : res.upper;
      if (!ref) return "0";
      // потребность диапазоном: наименьший % — от верхней границы потребности, наибольший — от нижней
      const a = pct((100 * res.daily_min) / ((of === "adequate" && res.adequate_max) || ref)), b = pct((100 * res.daily_amount) / ref);
      return a === b ? String(b) : `${a}–${b}`;
    };
    /** Сумма вещества из всех источников за сутки → ВДУ, 15% АУП, нормы для детей. */
    // нормативы для суммы веществ (прил. 5): ПНЖК ω-3 = ЭПК + ДГК + альфа-линоленовая; метионин + цистин
    const GROUP_SUMS = (special.group_sums || []).map((g) => [g, (g.patterns || []).map((x) => pyRe(x))]);
    /** Вещество без собственного норматива, входящее в норматив суммы (метионин, цистин). */
    const groupMember = (name) => { const t = normalize(name); const hit = GROUP_SUMS.find(([, pats]) => pats.some((re) => re.test(t))); return hit ? hit[0] : null; };
    /** «Количество и %» не выполнено, если % от суточной потребности нет (количество есть — это половина требования). */
    function pctNotDone(items, message) {
      for (const it of items)
        if (it.id === "bav_amounts" && it.status === "ok")
          Object.assign(it, { status: "fail", message, evidence: "", fix: "Указать % от средней суточной потребности для каждого вещества (прил. 2 ТР ТС 022)." });
    }
    /** Детям младше 1,5 лет норм п. 55 нет: «в пределах ВДУ взрослых» — не вывод о соответствии для этого возраста. */
    function limitUnsupportedAge(findings, out, aud) {
      if (aud.kind !== "child" || aud.min_age >= special.child_limits.min_age) return;
      const byId = new Map(out.map((n) => [n.nutrient_id, n]));
      findings.forEach((f, k) => {
        // «в пределах ВДУ взрослых» и «меньше 15% АУП взрослых» — не выводы для этого возраста
        const [kind, nid] = f.code.split(":"), n = ["within", "low_content", "low_possible"].includes(kind) && byId.get(nid);
        if (!n) return;
        const lo = n.daily_min ?? n.daily_amount;
        findings[k] = { level: "info", code: `child_dose_unchecked:${nid}`,
          message: `${n.name}: ${amountRange(lo, n.daily_amount, n.unit, lo !== n.daily_amount)}/сут — для детей до 1,5 лет норм п. 55 нет: соответствие дозы не установлено ` +
            "(с ВДУ и АУП для взрослых не сравнивается)", ingredient: f.ingredient ?? null, basis: CHILD_BASIS };
      });
      const seen = new Set();
      const kept = findings.filter((f) => !f.code.startsWith("child_dose_unchecked:") || (!seen.has(f.code) && seen.add(f.code)));
      findings.splice(0, findings.length, ...kept);
      for (const n of out) n.limit_note = n.limit_note || "для детей до 1,5 лет норм нет — ВДУ взрослых только для справки, доза не оценена";
    }
    /** Указанный на этикетке итог группы не складывается с её частями — берётся большее. */
    function checkGroupSums(p, add, out, aud, findings = []) {
      const k = p.amounts_per_unit ? p.units_per_day : 1;
      const got = new Map(out.map((r) => [r.nutrient_id, r]));
      for (const [g] of GROUP_SUMS) {
        let n = nutrientById.get(g.id);
        if (!n) continue;
        n = effective(n, aud);
        if (n.upper == null) continue;
        const unit = n.unit, parts = [];
        for (const mid of g.members || []) {
          const r = got.get(mid);
          if (r) { const f = MASS[r.unit] / MASS[unit]; parts.push([r.name, r.daily_min * f, r.daily_amount * f]); }
        }
        // строки-вещества группы по разделам этикетки: перечень «Состав» и таблица описывают одно и то же —
        // берётся раздел с наибольшей суммой; строка-итог группы («Метионин + цистин 2 г») — это own, не часть
        const byBlock = new Map();
        for (const ing of p.ingredients)
          if (ing.amount != null && ing.unit in MASS && (groupMember(ing.name) === g && !findNutrient(ing.name) ||
              findNutrient(ing.name)?.id === g.id && isOther(ing, nutrientById.get(g.id)))) {
            const v = (ing.amount * MASS[ing.unit]) / MASS[unit] * k, b = ing.block || "";
            if (!byBlock.has(b)) byBlock.set(b, []);
            byBlock.get(b).push([ing.name, v, v]);
          }
        let best = null;
        for (const rows of byBlock.values()) { const s = fsum(rows.map((x) => x[2])); if (!best || s > best[0]) best = [s, rows]; }
        if (best) parts.push(...best[1]);
        if (!parts.length) continue;
        const lo = fsum(parts.map((x) => x[1])), hi = fsum(parts.map((x) => x[2]));
        const own = got.get(g.id);
        if (own && own.daily_min >= lo) continue;      // итог группы на этикетке не меньше суммы частей — он уже проверен
        if (own) {                                      // итог меньше суммы частей — противоречие: ни одно значение не установлено
          const what = parts.map(([nm, a, b]) => `${nm} ${amountRange(a, b, unit, a !== b)}`).join(" + ");
          findings.splice(0, findings.length, ...findings.filter((f) => f.code !== `within:${g.id}`));
          const over = lo > n.upper ? `; если верна сумма частей — верхний допустимый уровень (${fmt(n.upper)} ${unit}) превышен ${times(lo / n.upper)}` : "";
          add("warning", `group_conflict:${g.id}`, `${n.name}: на этикетке итог ${amountRange(own.daily_min, own.daily_amount, unit, own.daily_min !== own.daily_amount)}/сут, ` +
            `а сумма частей — ${amountRange(lo, hi, unit, lo !== hi)}/сут (${what})${over}. Итог и расшифровка противоречат ` +
            "друг другу — сверьте со спецификацией и исправьте одно из значений", { ingredient: own.ingredient, basis: g.basis });
          const d = Math.max(own.daily_amount, hi);       // в таблице — диапазон «итог – сумма частей»
          Object.assign(own, { daily_amount: d, pct_adequate: own.adequate ? (100 * d) / own.adequate : 0, pct_upper: own.upper ? (100 * d) / own.upper : 0,
            ratio_adequate: own.adequate ? d / own.adequate : 0, ratio_upper: own.upper ? d / (own.upper_min || own.upper) : 0 });
          continue;
        }
        if (!own) out.push({                            // рассчитанная сумма группы — строкой в таблице норм
          nutrient_id: g.id, name: n.name, ingredient: parts.map((x) => x[0]).join(" + "), daily_amount: hi, unit,
          adequate: n.adequate, adequate_max: null, upper: n.upper, daily_min: lo,
          pct_adequate: n.adequate ? (100 * hi) / n.adequate : 0, pct_upper: n.upper ? (100 * hi) / n.upper : 0,
          ratio_adequate: n.adequate ? hi / n.adequate : 0, ratio_upper: n.upper ? hi / n.upper : 0, ratio_upper_min: n.upper ? lo / n.upper : 0,
        });
        const what = parts.map(([nm, a, b]) => `${nm} ${amountRange(a, b, unit, a !== b)}`).join(" + ");
        log(`Сумма «${n.name}»: ${what} = ${amountRange(lo, hi, unit)}; ВДУ ${n.upper}`);
        const upper = `${fmt(n.upper)} ${unit}`, who = parts.map((x) => x[0]).join(" + ");
        if (lo > n.upper)
          add("critical", `over_upper:${g.id}`, `${n.name}: сумма ${amountRange(lo, hi, unit, lo !== hi)}/сут (${what}) — верхний допустимый уровень ` +
            `для суммы (${upper}) превышен ${times(lo / n.upper)}. ${OVER_FIX}`, { ingredient: who, basis: g.basis });
        else if (hi > n.upper)
          add("warning", `over_upper_possible:${g.id}`, `${n.name}: сумма до ${amountRange(hi, hi, unit)}/сут (${what}) может превышать верхний допустимый уровень ` +
            `для суммы (${upper})`, { ingredient: who, basis: g.basis });
        else add("ok", `within:${g.id}`, `${n.name}: сумма ${amountRange(lo, hi, unit, lo !== hi)}/сут (${what}) — в пределах верхнего допустимого ` +
            `уровня для суммы (${upper})`, { ingredient: who, basis: g.basis });
      }
    }
    function checkDose(g, p, add, out, aud) {
      let n = g.n;
      const allItems = g.items, unit = n.unit;
      if (allItems.every((e) => e.secondary)) { log(`${n.name}: только в составе солей других веществ — в состав как самостоятельное вещество не входит`); return; }
      n = effective(n, aud, allItems);
      const k = p.amounts_per_unit ? p.units_per_day : 1;
      const st = statements(allItems);
      let conflict = false, chosen;
      if (st.length === 1) chosen = st[0];
      else {
        // разные разделы этикетки об одном и том же: согласуются — берём самый точный; нет — замечание и диапазон
        const tol = st.some((x) => x.rows.some((r) => r.lo !== r.hi)) ? SALT_TOLERANCE : AMOUNT_TOLERANCE;
        conflict = !st.every((a, i) => st.slice(i + 1).every((b) => Math.max(a.lo, b.lo) <= Math.min(a.hi, b.hi) * (1 + tol) + 1e-9));
        chosen = st.reduce((best, x) => (x.hi - x.lo < best.hi - best.lo ? x : best));
        if (conflict) {
          const rows = [...new Set(st.flatMap((x) => x.rows))];
          chosen = { rows, lo: Math.min(...st.map((x) => x.lo)), hi: Math.max(...st.map((x) => x.hi)) };
          add("warning", `amount_conflict:${n.id}`,
            `${n.name}: разделы этикетки расходятся — ` +
            st.map((x) => `${x.where}: ${amountRange(x.lo * k, x.hi * k, unit, x.lo !== x.hi)}/сут`).join("; ") +
            ". Нормы проверены для всего диапазона; исправьте этикетку",
            { ingredient: rows.map((r) => r.ing.name).join(" + "), basis: AMOUNT_BASIS });
        } else log(`${n.name}: разделы этикетки согласуются (${st.map((x) => `${x.where} ${amountRange(x.lo, x.hi, unit)}`).join("; ")}) — взят самый точный: ${chosen.where}`);
      }
      for (const e of allItems)       // масса соли: указать количество вещества — если его нет в другом разделе
        if (e.salt && !e.secondary && e.role === "count") {
          if (!conflict && !chosen.rows.includes(e) && chosen.lo === chosen.hi) log(`  «${e.ing.name}» — масса соли; количество вещества указано в разделе «${chosen.where}»`);
          else checkSalt(n, e, add);
        }
      const items = chosen.rows;
      const lo = chosen.lo * k, hi = chosen.hi * k;
      const approx = items.some((e) => e.salt || e.lo !== e.hi);
      const ing = items.length === 1 ? items[0].ing : { name: items.map((e) => e.ing.name).join(" + ") };
      log(`${n.name}: ${amountRange(lo, hi, unit, approx)}/сут${items.length > 1 ? ` (источников: ${items.length})` : ""}; АУП ${n.adequate}, ВДУ ${n.upper}`);
      const mk = (daily, min = daily) => ({
        nutrient_id: n.id, name: n.name, ingredient: ing.name, daily_amount: daily, unit,
        adequate: n.adequate, adequate_max: null, upper: n.upper, daily_min: min,
        pct_adequate: n.adequate ? (100 * daily) / n.adequate : 0, pct_upper: n.upper ? (100 * daily) / n.upper : 0,
        ratio_adequate: n.adequate ? daily / n.adequate : 0, ratio_upper: n.upper ? daily / n.upper : 0,
        ratio_upper_min: n.upper ? min / n.upper : 0,
      });
      const res = mk(hi, lo), resLo = mk(lo);
      out.push(res);
      const basis = nutrients._meta.short_source;
      let amountStr = amountRange(lo, hi, unit, approx) + "/сут";
      if (conflict) amountStr += " (по разным разделам этикетки)";
      else if (items.length > 1)
        amountStr += " (сумма: " + items.map((e) => `${e.label} ${amountRange(e.lo * k, e.hi * k, unit, e.lo !== e.hi || !!e.salt)}`).join(" + ") + ")";
      const child = aud.kind === "child" && checkChildDose(n, res, amountStr, ing, add, aud, resLo);
      if (n.sport_only && aud.kind === "sport") log("  только для СПП для спортсменов — продукт и есть СПП для спортсменов");
      else if (n.sport_only)
        add("warning", `sport_only:${n.id}`, `${n.name}: по Приложению 5 допускается только в специализированной пищевой продукции ` +
          "для питания спортсменов, а не в БАД общего назначения", { ingredient: ing.name, basis });
      if (child) {        // для детей предел — п. 55 (доля потребности возрастной группы), а не ВДУ для взрослых
        if (n.min_15 && res.pct_adequate < 15) lowContent(n, res, amountStr, ing, add);
        else lowPossible(n, res, amountStr, ing, add);
        return;
      }
      if (n.upper == null) {
        if (n.adequate && res.pct_adequate < 15 && n.min_15) { lowContent(n, res, amountStr, ing, add); return; }
        lowPossible(n, res, amountStr, ing, add);
        const over = res.ratio_adequate >= 1.05 ? `, выше суточной потребности ${times(res.ratio_adequate)}` : "";
        add("info", `no_upper:${n.id}`,
          `${n.name}: ${amountStr} — ${pctRange(res)}% АУП${over}; ` +
          "верхний допустимый уровень в справочнике не установлен — превышение не оценивалось",
          { ingredient: ing.name, basis });
        return;
      }
      const upper = `${fmt(n.upper)} ${unit}`;
      if (lo > n.upper) {
        add("critical", `over_upper:${n.id}`,
          `${n.name}: ${amountStr} — верхний допустимый уровень (${upper}) превышен ${times(resLo.ratio_upper)}` +
          `${lo < hi ? " даже при наименьшем возможном количестве" : ""}` +
          (n.adequate ? `; суточная потребность (${fmt(n.adequate)} ${unit}) превышена ${times(resLo.ratio_adequate)}` : "") +
          `. ${OVER_FIX}`, { ingredient: ing.name, basis });
      } else if (n.upper_soft && hi > n.upper_soft) {
        const src = n.upper_by_source;
        add("warning", `over_upper_possible:${n.id}`,
          `${n.name}: ${amountStr} — ВДУ ${fmt(n.upper_soft)} ${unit}, а для источника «${src.label}» — ${fmt(n.upper)} ${unit}. ` +
          (n.upper_src_unknown ? "Не указано, что водоросли морские: повышенный ВДУ применим только к морским. Укажите происхождение сырья"
            : "В составе оба источника, а сколько вещества из каждого — не указано: превышение возможно. Укажите количество из каждого источника"),
          { ingredient: ing.name, basis: `${basis}; ${src.basis}` });
      } else if (hi > n.upper) {
        add("warning", `over_upper_possible:${n.id}`,
          `${n.name}: ${amountStr} — верхний допустимый уровень (${upper}) может быть превышен ` +
          `(наибольшее возможное количество — выше ${times(res.ratio_upper)}): количество вещества зависит от формы соли. Уточните форму соли и укажите количество вещества`,
          { ingredient: ing.name, basis });
      } else {
        const daily = hi;
        let warned = false;
        const bySex = n.upper_by_sex;
        const keys = Object.keys(bySex || {});
        const lowWho = keys.reduce((a, b) => (bySex[b] < bySex[a] ? b : a), keys[0]), highWho = keys.reduce((a, b) => (bySex[b] > bySex[a] ? b : a), keys[0]);
        if (bySex && n.upper_min != null) {        // пол не указан — в таблице оба предела
          Object.assign(res, { upper_min: bySex[lowWho], ratio_upper: res.daily_amount / bySex[lowWho],
            limit_note: `ВДУ для ${lowWho} — ${fmt(bySex[lowWho])} ${unit}, для ${highWho} — ${fmt(bySex[highWho])} ${unit}` });
        }
        if (bySex && n.upper_min != null && daily > n.upper_min) {
          add("warning", `over_upper_sex:${n.id}`,
            `${n.name}: ${amountStr} — превышает ВДУ для ${lowWho} (${fmt(bySex[lowWho])} ${unit}) ${times(daily / bySex[lowWho])}; ` +
            `ВДУ для ${highWho} (${fmt(bySex[highWho])} ${unit}) не превышен. Продукт допустим только для ${highWho}`,
            { ingredient: ing.name, basis });
          warned = true;
        }
        if (n.adequate && res.pct_adequate < 15) { lowContent(n, res, amountStr, ing, add); return; }
        lowPossible(n, res, amountStr, ing, add);
        if (!warned) {
          const over = res.ratio_adequate >= 1.05 ? `, выше суточной потребности ${times(res.ratio_adequate)}` : "";
          add("ok", `within:${n.id}`,
            `${n.name}: ${amountStr} — ${n.adequate ? `${pctRange(res)}% АУП` : "АУП не установлен"}${over}; не превышает ВДУ ${upper} (${pctRange(res, "upper")}% ВДУ)`,
            { ingredient: ing.name, basis });
        }
      }
    }
    /** Наибольшее возможное количество ≥ 15% АУП, а наименьшее — ниже: требование может быть не выполнено. */
    function lowPossible(n, res, amountStr, ing, add) {
      const loPct = n.adequate ? (100 * res.daily_min) / n.adequate : 0;
      // наименьшее 0 — доля вещества в соли неизвестна (хелат, «аминокислотный комплекс»): содержание тоже может быть мало
      const when = res.daily_min <= 0 ? "доля вещества в соли неизвестна — содержание может быть" : "при наименьшей доле вещества в соли содержание";
      if (n.min_15 && n.adequate && loPct >= 0 && loPct < 15 && 15 <= res.pct_adequate)
        add("info", `low_possible:${n.id}`,
          `${n.name}: ${amountStr} — ${pctRange(res)}% АУП: ${when} ` +
          `ниже 15% АУП (${fmt(n.adequate * 0.15)} ${n.unit}). Уточните форму соли и укажите количество вещества`,
          { ingredient: ing.name, basis: MIN15_BASIS });
    }
    function lowContent(n, res, amountStr, ing, add) {
      if (n.min_15)
        add("warning", `low_content:${n.id}`,
          `${n.name}: ${amountStr} — ${pctRange(res)}% АУП. Содержание биологически активного ` +
          `вещества в суточной дозе БАД должно быть не менее 15% АУП (${fmt(n.adequate * 0.15)} ${n.unit})`,
          { ingredient: ing.name, basis: MIN15_BASIS });
      else
        add("info", `low:${n.id}`,
          `${n.name}: ${amountStr} — ${pctRange(res)}% адекватного уровня (<15%); ` +
          "заявлять продукт «источником» этого вещества нельзя",
          { ingredient: ing.name, basis: "ТР ТС 022/2011, ст. 4.10, п. 3, прил. 5 («источник» — не менее 15% суточной потребности)" });
    }
    /** Вещества, названные в области применения («источника ментола и лимонена»), должны иметь количество в составе:
     *  иначе доза не проверена — обычно таблица содержания не распознана (аудит 17.12, D04). */
    const SCOPE_RE = /(?:област\S*\s+применения|в\s+качестве)[^.;]{0,120}?(?<![а-я])источник\S*\s+([^.;:]{3,200})/u;
    function scopeNutrients(label) {
      const m = SCOPE_RE.exec(normalize(label).replace(/\s+/g, " "));
      if (!m) return [];
      const list = m[1].split(/\s+(?:содержащ|в\s+виде|для\s|при\s|с\s+целью|в\s+составе)/u)[0];
      const out = new Map();
      for (let piece of list.split(/,|\s+и\s+|\s+а\s+также\s+/u)) {
        piece = piece.replace(/^\s*(?:дополнительн\S*|натуральн\S*|растительн\S*)\s+/u, "").trim();
        if (piece.length < 3 || piece.length > 40) continue;
        const n = findNutrient(piece);
        if (n && !out.has(n.id)) out.set(n.id, { n, piece });
      }
      return [...out.values()];
    }
    function checkScopeDoses(p, add) {
      if (!p.label_text) return;
      const have = new Set();
      for (const ing of p.ingredients || []) {
        if (ing.amount == null) continue;
        const n = findNutrient(ing.name);
        if (n) have.add(n.id);
      }
      for (const { n, piece } of scopeNutrients(p.label_text)) {
        if (have.has(n.id)) continue;
        log(`Область применения называет «${piece}» (${n.id}), а количества в составе нет`);
        add("warning", `scope_no_dose:${n.id}`,
          `В области применения указано «источника ${piece}», но количество вещества «${n.name}» в составе не найдено — доза не проверена. ` +
          "Проверьте, распознана ли таблица содержания, и укажите количество");
      }
    }
    function checkFullText(p, add, findings) {
      if (!p.label_text) return;
      const already = new Set(findings.map((f) => f.code));
      const t = normalize(p.label_text);
      for (const [item, , strong] of prohibitedPats) {
        const code = `prohibited:${item.id}`;
        if (already.has(code) || item.rule || item.severity === "info") continue;
        const hit = strong.map((re) => t.match(re)).find(Boolean);
        if (!hit || isException(item, t)) continue;
        log(`Запрещённый компонент упомянут в тексте этикетки: ${item.id} («${hit[0]}»)`);
        add(itemParts(item).whole ? "critical" : "warning", code,
          `В тексте этикетки упомянут «${hit[0]}» (${item.names.slice(0, 2).join("/")}) — ${item.note}`, { basis: item.basis });
      }
    }
    // ---------- проверка этикетки по списку требований (rules.label_check; как bad_checker/labelcheck.py) ----------
    const LC = rules.label_check;
    const reCache = new Map();
    const R = (src) => { let re = reCache.get(src); if (!re) { re = pyRe(src); reCache.set(src, re); } return re; };
    const firstHit = (pats, t) => { for (const p of pats || []) { const m = R(p).exec(t); if (m) return m; } return null; };
    // отрицание рядом с надписью: «знак EAC не нанесён», «Data Matrix отсутствует», «Не содержит источника…»
    const NEG_BEFORE = R("(?<![а-я])(не|нет|без|ни)\\s+([а-я]+\\s+)?$|(?<![а-я])(будет|будут|планиру\\w*|место (для|под))\\s+([а-я]+\\s+)?$");
    const NEG_AFTER = R("^[а-яa-z]*\\s*[:\\-–—]?\\s*([№nN]\\s*)?(не\\s+(нанес|указ|предусмотр|применя|нужн|требу)\\w*|(ещ[её]\\s+)?не\\s+(оформл|получ|выда|присво|зарегистр)\\w*|оформля\\w*|требу\\w*|будет\\w*|в процессе|после печати|отсутству\\w*|нет(?![а-я]))");
    // значение после заголовка не заполнено: «Импортёр: нет данных», «Срок годности: [срок…]», «СГР отсутствует»
    const EMPTY_VALUE = R("^[а-яa-z]*\\s*[:\\-–—]?\\s*([№nN]\\s*)?(\\[|…|\\.\\.\\.|нет данных|нет(?![а-я])|отсутству\\w*|не (указан|имеется|нанесен)\\w*|н/д(?![а-я]))");
    const EMPTY_NONE_OK = R("^[а-яa-z]*\\s*[:\\-–—]?\\s*([№nN]\\s*)?(\\[|…|\\.\\.\\.|нет данных|н/д(?![а-я]))");   // «Противопоказания: нет» — это сведение
    const URL_RE = R("(https?://|www\\.)\\S+|\\S+@\\S+|[\\w.-]+\\.(рф|ru|su|com|net|org|by|kz|info)(?![\\w])\\S*");
    const negated = (t, m) => NEG_BEFORE.test(t.slice(Math.max(0, m.index - 30), m.index)) || NEG_AFTER.test(t.slice(m.index + m[0].length, m.index + m[0].length + 30));
    /** Первое совпадение, при котором надпись не отрицается. */
    const firstAffirmed = (pats, t) => {
      for (const p of pats || []) for (const m of t.matchAll(new RegExp(R(p).source, "gu"))) if (!negated(t, m)) return m;
      return null;
    };
    const emptyAfter = (t, m, noneOk) => (noneOk ? EMPTY_NONE_OK : EMPTY_VALUE).test(t.slice(m.index + m[0].length, m.index + m[0].length + 40).split("\n")[0]);
    const unfilled = (item, t, hit) => ({ status: "fail", message: `«${item.title}» — сведения не заполнены`, evidence: ev(t, hit, 50) });
    const fmtList = (names) => { const u = [...new Set(names)]; return u.slice(0, 8).join(", ") + (u.length > 8 ? ` и ещё ${u.length - 8}` : ""); };
    const pyEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    function countryRe(name) {
      if (name.includes(" ") || name.length <= 3) return "(?<![а-я])" + pyEsc(name) + "(?![а-я])";
      if (name.endsWith("ия")) return "(?<![а-я])" + pyEsc(name.slice(0, -1)) + "[яиюей](?![а-я])";
      if (name.endsWith("ай")) return "(?<![а-я])" + pyEsc(name.slice(0, -1)) + "[йяею](?![а-я])";
      if (name.endsWith("а")) return "(?<![а-я])" + pyEsc(name.slice(0, -1)) + "[аыеуой](?![а-я])";
      return "(?<![а-я])" + pyEsc(name) + "[а-я]{0,2}(?![а-я])";
    }
    const EAEU = LC.countries_eaeu.map((n) => [n, countryRe(n)]), FOREIGN = LC.countries_foreign.map((n) => [n, countryRe(n)]);
    const LATIN_C = LC.countries_latin.map((n) => "(?<![a-z])" + pyEsc(n) + "(?![a-z])");
    const ev = (t, m, n = 70) => t.slice(m.index, m.index + n).trim();
    // даты «01.07.2026», «07.2026», «01/07/26»
    const DATE = "(\\d{1,2})[./](\\d{1,2})[./](\\d{4}|\\d{2})(?!\\d)|(\\d{1,2})[./](\\d{4})(?!\\d)";
    const MADE_RE = new RegExp(`(?:дат[а-я]* (?:изготовления|производства|выработки|выпуска)|изготовлен[а-я]*)\\s*[:\\-–—]?\\s*(?:${DATE})`, "u");
    const EXP_RE = new RegExp(`(?:годен до|годна до|годно до|употребить до|использовать до|срок годности до)\\s*[:\\-–—]?\\s*(?:${DATE})`, "u");
    const dateOf = (m) => {
      const [d, mo, y] = m[1] ? [+m[1], +m[2], +m[3]] : [1, +m[4], +m[5]];
      return { key: (y < 100 ? 2000 + y : y) * 10000 + mo * 100 + d, text: m[0].replace(/^[^\d]*/u, "") };
    };
    /** «Годен до» не позже даты изготовления → [дата изготовления, годен до]; иначе null. */
    function dateOrder(t) {
      const a = MADE_RE.exec(t), b = EXP_RE.exec(t);
      if (!a || !b) return null;
      const made = dateOf(a), exp = dateOf(b);
      return exp.key <= made.key ? [made.text, exp.text] : null;
    }
    // счётные единицы приёма — общий словарь rules.json → dose_units (как UNITS в textprep.js и labelcheck.py)
    const DU = rules.dose_units;
    const UNIT_RE = "(" + DU.adj + "(?:" + DU.units.flatMap(([, stems]) => stems).join("|") + "))";
    const UNIT_KEYS = DU.units.map(([key, stems]) => [R("^(?:" + stems.join("|") + ")"), key]);
    /** «мерной ложк» → «ложка», «капсул» → «капсула» (как unitKey в textprep.js). */
    function doseUnitKey(word) {
      const w = String(word || "").toLowerCase().replace(/ё/g, "е"), core = w.replace(R("^" + DU.adj), "");
      for (const [rx, key] of UNIT_KEYS) if (rx.test(core) || rx.test(w)) {
        const kind = key === "ложка" && /^(чайн|столов|десертн)/u.exec(w);
        return kind ? `ложка (${{ "чайн": "чайная", "столов": "столовая", "десертн": "десертная" }[kind[1]]})` : key;
      }
      return w;
    }
    function findCountry(text) {   // страна, названная первой: адрес импортёра идёт после
      let best = null;
      for (const [group, foreign] of [[EAEU, false], [FOREIGN, true]])
        for (const [name, rx] of group) { const m = R(rx).exec(text); if (m && (!best || m.index < best[0])) best = [m.index, name, foreign]; }
      return best ? [best[1], best[2]] : [null, false];
    }
    /** Технологическая функция, указанная перед веществом в его части состава («агент влагоудерживающий сорбит»). */
    const roleAt = (comp, m) => {
      const seg = comp.slice(Math.max(0, m.index - 60), m.index).split(/[;,(\n]/u).pop();
      const after = comp.slice(m.index + m[0].length, m.index + m[0].length + 40).split(/[;,(\n]/u)[0];
      const w = R(LC.role_words).exec(seg) || R(LC.role_words).exec(after);
      return w ? w[0] : null;
    };
    const wordAt = (text, m) => (m[0] + /^[а-яa-z0-9]*/u.exec(text.slice(m.index + m[0].length))[0]).trim();
    const pkgFacts = (p) => (p.facts && p.facts.mode === "package" ? p.facts : null);
    /** D15: текст этикетки прочитан не полностью (обрезан кадр, оборванные слова) — причина или "". */
    const textPartial = (p) => (p && p.facts && p.facts.partial ? String(p.facts.partial) : "");
    /** D16: «на изображении нет» — отсутствие, только если сняты все стороны упаковки разными фото
     *  (лицевая, оборотная, боковая, дно или крышка). Иначе — не доказано. */
    const PKG_NEED = [["front", "лицевая"], ["back", "оборотная"], ["side", "боковая"], ["bottom", "дно или крышка"]];
    function pkgMissingSides(p) {
      const f = p.facts || {};
      if (f.mode !== "package") return ["упаковка со всех сторон"];
      const s = new Set((f.slots || []).map((x) => (/^side/.test(x) ? "side" : String(x))));
      return PKG_NEED.filter(([k]) => !s.has(k)).map(([, t]) => t);
    }
    function absentOnImage(item, p) {
      const miss = pkgMissingSides(p);
      if (!miss.length) return { status: "fail" };
      return { status: "manual", unproven: "sides",
        message: `На снятых сторонах не найдено, но сняты не все стороны упаковки (нет фото: ${miss.join(", ")}) — отсутствие не доказано. ` + (item.manual_message || "Проверьте упаковку целиком.") };
    }
    const LT = {
      require(item, t) {
        const hit = (item.none_is_value ? firstHit : firstAffirmed)(item.patterns, t);   // «Противопоказания: нет» — сведение, а не отрицание
        if (hit && emptyAfter(t, hit, item.none_is_value)) return unfilled(item, t, hit);   // заголовок есть, сведений нет
        if (!hit) {
          const short = firstHit(item.short, t);
          return short ? { status: "advice", message: item.short_message, evidence: ev(t, short, 40) } : { status: "fail", missing: true };
        }
        if (item.need) {
          const win = t.slice(hit.index, hit.index + hit[0].length + (item.window ?? 80));
          if (!firstHit(item.need, win)) return { status: "fail", message: item.quality_message, evidence: ev(t, hit) };
        }
        if (item.id === "label_date" || item.id === "label_shelf") {
          const m = (item.id === "label_date" ? MADE_RE : EXP_RE).exec(t);
          if (m) {
            const key = dateOf(m).key, d = key % 100, mo = Math.floor(key / 100) % 100, y = Math.floor(key / 10000);
            if (mo < 1 || mo > 12 || d < 1 || d > new Date(Date.UTC(y, mo, 0)).getUTCDate())
              return {status:"manual",message:"Календарная дата невозможна. Сверьте с оригиналом и документами партии.",evidence:m[0]};
          }
        }
        const bad = item.date_order ? dateOrder(t) : null;
        if (bad) return { status: "fail", message: item.order_message.replace("{exp}", bad[1]).replace("{made}", bad[0]), evidence: ev(t, hit, 90) };
        return { status: "ok", evidence: ev(t, hit) };
      },
      composition_head(item, t, comp, p) {
        if (!p.ingredients.length) return { status: "na" };
        const hit = firstHit(item.patterns, t);
        if (hit) return { status: "ok", evidence: ev(t, hit, 40) };
        if (p.ingredients.length === 1) {
          // однокомпонентный продукт: перечень можно не указывать, только если наименование позволяет установить компонент
          const words = normalize(p.ingredients[0].name).match(/[а-яa-z]{4,}/gu) || [];
          if (words.some((w) => normalize(p.name || "").includes(w.slice(0, Math.max(4, w.length - 2))))) return { status: "na" };
          return { status: "manual", message: item.single_message || "" };
        }
        return { status: "fail", missing: true };
      },
      manufacturer(item, t, comp, p, ctx) {
        const hit = firstHit(item.patterns, t);
        if (!hit) return { status: "fail", missing: true };
        const win = t.slice(hit.index, hit.index + (item.window ?? 260));
        if (emptyAfter(t, hit)) return unfilled(item, t, hit);
        // «Изготовитель: см. упаковку» — ссылки вместо сведений (страна в окне может быть из адреса импортёра)
        if (item.placeholder && R(item.placeholder).test(t.slice(hit.index + hit[0].length, hit.index + hit[0].length + 40)))
          return { status: "fail", message: item.placeholder_message, evidence: ev(t, hit, 60) };
        let [country, foreign] = findCountry(win);
        if (!country) { const m = R("страна\\w*[^.;\\n]{0,40}").exec(t); if (m) [country, foreign] = findCountry(m[0]); }
        if (country) {
          ctx.country = country; ctx.foreign = foreign;
          // «Изготовитель: Турция.» — страна есть, а наименования и адреса нет
          const line = t.slice(hit.index + hit[0].length, hit.index + (item.window ?? 260)).split(R("\\n|импорт|уполномоч|претензи"))[0];
          const rest = line.replace(new RegExp(R(countryRe(country)).source, "gu"), " ").replace(new RegExp(R("(?<![а-я])(страна|производства|изготовления|происхождения)\\w*").source, "gu"), " ");
          if (!R("[а-яa-z]{3,}").test(rest))
            return { status: "fail", message: item.name_message || "Указана только страна — нужны наименование и место нахождения изготовителя", evidence: ev(t, hit, 90) };
          return { status: "ok", evidence: ev(t, hit, 90) };
        }
        if (firstHit(LATIN_C, win)) { ctx.foreign = true; ctx.country = null; return { status: "fail", message: item.latin_message, evidence: ev(t, hit, 90) }; }
        return { status: "fail", message: item.quality_message, evidence: ev(t, hit, 90) };
      },
      importer(item, t, comp, p, ctx) {
        if (!ctx.foreign) return { status: "na" };
        const hit = firstHit(item.patterns, t);
        if (hit && emptyAfter(t, hit)) return unfilled(item, t, hit);
        return hit ? { status: "ok", evidence: ev(t, hit, 90) } : { status: "fail", missing: true, message: item.message.replace("{country}", ctx.country ? ` (${ctx.country[0].toUpperCase()}${ctx.country.slice(1)})` : "") };
      },
      fact(item, t, comp, p) {
        const v = (p.facts || {})[item.fact];
        if (v === "есть") return { status: "ok", evidence: "видно на изображении (ИИ)" };
        const hit = firstAffirmed(item.patterns, t);
        if (hit && v === "нет")                     // текст и изображение противоречат друг другу — решает человек
          return { status: "manual", evidence: ev(t, hit, 40), message: "Текст упоминает обозначение, а на изображении его не видно — проверьте упаковку. " + item.manual_message };
        if (hit) return { status: "ok", evidence: ev(t, hit, 40) };
        if (item.exempt_pattern && R(item.exempt_pattern).test(t)) return { status: "manual", message: item.exempt_message };   // исключение заявлено — нужно подтверждение
        if (v === "нет") return absentOnImage(item, p);
        return { status: "manual", message: item.manual_message };
      },
      /** Код материала по прил. 3 ТР ТС 005: пара «буквы — цифры» сверяется с таблицей; символы (бокал и вилка, петля Мёбиуса)
       *  текстом не подтверждаются — «выполнено» только если их видно на изображении. */
      pack_marks(item, t, comp, p) {
        const v = (p.facts || {})[item.fact];
        // «PET 01» и «01 PET»: в «01 PET 21 PAP» направление одно на всю надпись
        const ways = item.patterns.map((pat, k) => {
          const w = [];
          for (const m of t.matchAll(new RegExp(R(pat).source, "gu"))) {
            if (negated(t, m)) continue;
            const [abbr, num] = k === 0 ? [m[1], m[2]] : [m[2], m[1]];
            w.push([m, abbr, parseInt(num, 10)]);
          }
          return w;
        });
        const badN = (w) => w.filter(([, a, n]) => !item.codes[a].includes(n)).length;
        const key = (w) => [w.length ? 0 : 1, badN(w), -w.length];
        const cmp = (x, y) => { const a = key(x), b = key(y); for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };
        const main = cmp(ways[1], ways[0]) < 0 ? ways[1] : ways[0], other = main === ways[0] ? ways[1] : ways[0];
        const end = (m) => m.index + m[0].length;
        const pairs = [...main, ...other.filter((x) => !main.some((y) => x[0].index < end(y[0]) && y[0].index < end(x[0])))];
        const bad = pairs.filter(([, a, n]) => !item.codes[a].includes(n));
        if (bad.length) {
          const [m, a] = bad[0];
          const allowed = item.codes[a].map((c) => (c < 10 ? `${String(c).padStart(2, "0")} (${c})` : String(c))).join(" или ");
          return { status: "fail", evidence: ev(t, m, 40),
            message: item.pair_message.replace("{hit}", m[0].toUpperCase()).replace("{abbr}", a.toUpperCase()).replace("{allowed}", allowed) };
        }
        if (pairs.length) {
          const m = pairs.reduce((x, y) => (y[0].index < x[0].index ? y : x))[0];
          if (v === "есть") return { status: "ok", evidence: ev(t, m, 40) + "; символы видны на изображении (ИИ)" };
          if (v === "нет") return { status: "manual", evidence: ev(t, m, 40), message: "Текст упоминает обозначение, а на изображении его не видно — проверьте упаковку. " + item.manual_message };
          return { status: "manual", evidence: ev(t, m, 40), message: item.symbols_message.replace("{hit}", m[0].toUpperCase()) };
        }
        if (v === "есть") return { status: "ok", evidence: "видно на изображении (ИИ)" };
        if (v === "нет") return absentOnImage(item, p);
        return { status: "manual", message: item.manual_message };
      },
      name_components(item, t, comp, p) {
        const name = p.name || "";
        if (!name || name === "Без названия" || !p.ingredients.length) return { status: "na" };
        const have = new Set(p.ingredients.map((i) => findNutrient(i.name)).filter(Boolean).map((n) => n.id));
        const words = normalize(name).split(/[\s,+&/()«»"'.!:;]+/u).filter(Boolean);
        const cands = [];
        for (const n of [3, 2, 1]) for (let i = 0; i + n <= words.length; i++) {
          const c = words.slice(i, i + n).join(" ");
          if (c.length >= 2 && /[а-яa-z]/u.test(c)) cands.push(c);
        }
        const named = [], missing = [], covered = [];
        for (const c of cands) {
          if (covered.some((k) => k.includes(c))) continue;
          for (const q of /^[abcdek]\d{0,2}$/u.test(c) ? [c, "витамин " + c] : [c]) {
            const [n, alias] = matchNutrient(q);
            if (n && alias === q) {
              covered.push(c); named.push(c);
              if (!have.has(n.id) && !comp.includes(c)) {
                const k = normalize(name).indexOf(c);      // как написано в названии: «B6», а не «b6»
                missing.push(k >= 0 && name.length === normalize(name).length ? name.slice(k, k + c.length) : c);
              }
              break;
            }
          }
        }
        if (!named.length) return { status: "na" };
        if (missing.length) return { status: "fail", message: item.message.replace("{items}", fmtList(missing)), items: fmtList(missing) };
        return { status: "ok", evidence: fmtList(named) };
      },
      bav_amounts(item, t, comp, p) {
        const withAmount = new Set(), without = [], role = [];
        for (const i of p.ingredients) { const n = findNutrient(i.name); if (n && i.amount != null) withAmount.add(n.id); }
        for (const i of p.ingredients) {
          const n = findNutrient(i.name);
          if (!(n && i.amount == null && n.min_15 !== false && !withAmount.has(n.id) && !techFunction.test(i.name)
            // роль «вспомогательное» от ИИ не заменяет функцию на этикетке: у E306 её надо указать (антиокислитель)
            && (i.role !== "excipient" || TOCO_EXTRACT.test(i.name)))) continue;
          // экстракт токоферолов (E306) без количества и функции: антиокислитель или источник витамина E — по названию не решить
          if (TOCO_EXTRACT.test(i.name)) role.push(i.name.replace(/\s+/g, " ").trim()); else without.push(n.name);
        }
        if (without.length) return { status: "fail", message: item.message.replace("{items}", fmtList(without)), items: fmtList(without) };
        if (role.length) return { status: "manual", message: TOCO_MESSAGE.replace("{items}", fmtList([...new Set(role)])) };
        return withAmount.size ? { status: "ok", evidence: `указано для ${withAmount.size}` } : { status: "na" };
      },
      tech_function(item, t) {
        /** «глицерин (Е422, загуститель)»: код внутри скобок, функция — следующая часть тех же скобок (короткая, без скобок) */
        const inParens = (seg, tail) => {
          if ((seg.match(/\(/g) || []).length <= (seg.match(/\)/g) || []).length) return "";
          let d = 0, end = tail.length;
          for (let i = 0; i < tail.length; i++) {
            if (tail[i] === "(") d++;
            else if (tail[i] === ")") { if (!d) { end = i; break; } d--; }
          }
          const part = (tail.slice(0, end).split(",")[1] || "").trim();
          return part.length <= 40 && !part.includes("(") ? part : "";
        };
        const words = R(item.words), codes = [], missing = [];
        const re = R("(?<![a-zа-я0-9])[eе]\\s?-?(\\d{3,4})([a-z]{0,2})(?![0-9])(?!\\s*(мг|мкг|mg|mcg|ме|iu)(?![а-яa-z]))");
        const g = new RegExp(re.source, "gu");
        for (const m of t.matchAll(g)) {
          if (R("витамин\\w*\\s*$|vitamin\\s*$").test(t.slice(Math.max(0, m.index - 12), m.index))) continue;
          const before = t.slice(Math.max(0, m.index - 160), m.index);
          const cut = Math.max(before.lastIndexOf(";"), before.lastIndexOf("."), before.lastIndexOf("\n"));
          let seg = before.slice(cut + 1);
          const c = seg.lastIndexOf(":");
          // «антислеживающие агенты: E470b, E551» — функция для группы; двоеточие после «Состав» — не заголовок группы
          seg = c >= 0 && !R("(состав|ингредиент\\w*)\\s*$").test(seg.slice(0, c)) ? seg.slice(Math.max(0, c - 60)) : seg.slice(seg.lastIndexOf(",") + 1);
          const after = t.slice(m.index + m[0].length, m.index + m[0].length + 60).split(/[,;.]/u)[0];
          if (R("\\d\\s*(мг|мкг|г)(?![а-я])").test(after)) continue;   // «E300 (аскорбиновая кислота) — 60 мг» — источник витамина, а не добавка
          const code = "E" + m[1] + m[2];
          codes.push(code);
          if (!words.test(seg) && !words.test(after) && !words.test(inParens(seg, t.slice(m.index + m[0].length, m.index + m[0].length + 80)))) missing.push(code);
        }
        if (!codes.length) return { status: "na" };
        if (missing.length) return { status: "fail", message: item.message.replace("{items}", fmtList(missing)), items: fmtList(missing) };
        return { status: "ok", evidence: fmtList(codes) };
      },
      basis_dosing(item, t) {
        const b = R("(содержани\\w*|содержится|состав\\w*|содержимое)\\s+(в|на)\\s+(\\d+)\\s*" + UNIT_RE).exec(t);
        if (!b || +b[3] < 2) return { status: "na" };
        let daily = null;
        for (const sent of t.split(/[.;\n]/u)) {
          if (!R("в день|в сутки|ежедневно|раз\\w* в день").test(sent)) continue;
          const m = R("по\\s*(\\d+)\\s*" + UNIT_RE).exec(sent);
          if (m) {
            // основа и приём в разных единицах («в 2 мерных ложках», «по 1 саше») — сравнивать числа нельзя
            if (doseUnitKey(m[2]) !== doseUnitKey(b[4])) return { status: "na" };
            const k = R("(\\d+)\\s*раз").exec(sent); daily = +m[1] * (k ? +k[1] : 1); break;
          }
        }
        if (daily == null) return { status: "na" };
        const n = +b[3];
        if (daily < n) return { status: "fail", message: item.message.replace("{basis}", String(n)).replace("{daily}", String(daily)), evidence: b[0] };
        return { status: "ok", evidence: `${b[0]}; приём ${daily} в сутки` };
      },
      require_if(item, t, comp) {
        const trig = firstHit(item.triggers, comp);
        if (!trig) return { status: "na" };
        if (item.role) {                            // «влагоудерживающий агент сорбит» — вещество с другой функцией
          const roles = item.triggers.flatMap((q) => [...comp.matchAll(new RegExp(R(q).source, "gu"))].map((m) => roleAt(comp, m)));
          if (roles.length && roles.every((r) => r && !R(item.role.is).test(r)))
            return { status: "manual", message: item.role.message.replace("{match}", wordAt(comp, trig).replace(/^[eе]\s?-?(\d)/u, "E$1")).replace("{role}", roles[0]) };
        }
        const hit = firstAffirmed(item.patterns, t);
        if (hit && ((item.id === "warn_polyol" && !/при чрезмерном употреблении (?:может|могут|может \(могут\)) оказывать слабительное действие/u.test(t)) ||
            (item.id === "warn_aspartame" && !/содержит источник фенилаланина(?![а-я]| не )/u.test(t))))
          return {status:"manual", message:"Фрагмент не подтверждает полное предупреждение. Проверьте текст и его место после состава.", evidence:ev(t,hit)};
        if (hit) for (const w of item.with || [])   // сахар и подсластитель — в надписи должно быть и то, и другое
          if (R(w.trigger).test(comp) && !R(w.need).test(t.slice(Math.max(0, hit.index - 20), hit.index + hit[0].length + 40)))
            return { status: "fail", message: w.message, evidence: ev(t, hit) };
        return hit ? { status: "ok", evidence: ev(t, hit) } : { status: "fail", missing: true, message: item.message.replace("{match}", wordAt(comp, trig).replace(/^[eе]\s?-?(\d)/u, "E$1")) };
      },
      allergens(item, t, comp) {
        const found = item.triggers.filter(([, rx]) => R(rx).test(comp)).map(([n]) => n);
        return found.length ? { status: "info", message: item.message.replace("{items}", found.join(", ")) } : { status: "na" };
      },
      russian_name(item, t, comp, p) {
        const name = p.name || "";
        const low = name.toLowerCase();
        if (!name || name === "Без названия" || /[а-яё]/u.test(low) || !/[a-z]/u.test(low)
          || /_|\.[\p{L}\p{N}_]{2,4}$|^(img|dsc|photo|scan|screenshot|снимок)/u.test(low)) return { status: "na" };   // имя файла, а не название
        // русское наименование есть на этикетке («Наименование: «Витамин С в таблетках»») — латинский знак переводить не нужно
        const ru = R("наименовани\\w*[^\\n.]{0,20}?[«\"]([^»\"\\n]{3,80})[»\"]").exec(t) || R("«([^»\\n]*[а-я][^»\\n]{1,80})»").exec(t.slice(0, 200));
        if (ru && /[а-я]{3}/u.test(ru[1])) return { status: "ok", evidence: ru[0].slice(0, 70) };
        return { status: "advice", message: item.message.replace("{name}", name.replace(/^[«»"\s]+|[«»"\s]+$/gu, "")) };
      },
      forbid(item, t) {
        const hits = [...new Set(item.patterns.map((p) => firstAffirmed([p], t)).filter(Boolean).map((m) => m[0]))];
        return hits.length ? { status: "fail", message: item.message.replace("{match}", hits.join("», «")) } : { status: "ok" };
      },
      manual: () => ({ status: "manual" }),
      // Положение о единицах величин: пробел между числом и единицей, без точки после обозначения; витамины — в СИ, а не только в МЕ
      units(item, t, comp, p, ctx) {
        const raw = ctx.raw, uniq = (a) => [...new Set(a)].slice(0, 3);
        const nospace = uniq([...raw.matchAll(/(?<!\d)\d+(?:[.,]\d+)?(?:мг|мкг|мл|г|кг|mg|mcg|µg|ml|g|kg)(?![а-яА-ЯёЁa-zA-Z])/gu)].map((m) => m[0]));
        const dots = uniq([...raw.matchAll(/(?<!\d)\d+(?:[.,]\d+)?\s?(?:мг|мкг|мл|г|кг)\.(?=\s*[а-яё0-9(,;])/gu)].map((m) => m[0]));
        // только МЕ — если у того же вещества нет количества в мкг/мг («5 мкг (200 МЕ)» — достаточно)
        const si = new Set(p.ingredients.filter((i) => i.unit && i.unit !== "МЕ" && i.amount != null).map((i) => findNutrient(i.name)).filter(Boolean).map((n) => n.id));
        const iu = p.ingredients.filter((i) => i.unit === "МЕ" && i.amount != null && !si.has((findNutrient(i.name) || {}).id)).map((i) => i.name);
        const parts = [];
        if (nospace.length) parts.push("нет пробела между числом и единицей: «" + nospace.join("», «") + "»");
        if (dots.length) parts.push("точка после обозначения единицы: «" + dots.join("», «") + "»");
        if (iu.length) parts.push("количество только в МЕ (нужно в мкг или мг, МЕ — дополнительно): " + fmtList(iu));
        if (parts.length) return { status: "advice", message: item.message.replace("{items}", parts.join("; ")) };
        return R("\\d\\s?(мг|мкг|мл|г)(?![а-я])").test(t) ? { status: "ok" } : { status: "na" };
      },
      claims(item, t) {
        const hits = [...new Set(item.patterns.map((q) => R(q).exec(t)).filter(Boolean).map((m) => m[0]))];
        return hits.length ? { status: "advice", message: item.message.replace("{match}", hits.join("», «")) } : { status: "na" };
      },
      // ---------- проверка упаковки (фото всех сторон; факты — от ИИ) ----------
      pkg_fact(item, t, comp, p) {
        const f = pkgFacts(p);
        if (!f) return { status: "na" };
        const v = f[item.fact];
        if (v === "есть") return { status: "ok", evidence: "видно на фото упаковки (ИИ)" };
        if (item.exempt_pattern && R(item.exempt_pattern).test(t)) return { status: "manual", message: item.exempt_message };   // исключение заявлено — нужно подтверждение
        if (v === "нет") return absentOnImage(item, p);
        return { status: "manual", message: item.manual_message };
      },
      pkg_images(item, t, comp, p) {
        const f = pkgFacts(p);
        if (!f || !(f.images || []).length) return { status: "na" };
        const missing = [];
        const tt = t.replace(new RegExp(URL_RE.source, "gu"), " ");   // «клубника.рф» в адресе сайта — не компонент
        comp = comp.replace(new RegExp(URL_RE.source, "gu"), " ");
        for (const img of f.images) {
          const words = (normalize(String(img)).match(/[а-яa-z]+/gu) || []).filter((w) => w.length >= 4);
          if (words.length && !words.some((w) => { const st = w.slice(0, Math.max(4, w.length - 2)); return tt.includes(st) || comp.includes(st); })) missing.push(String(img));
        }
        if (missing.length) return { status: "advice", message: item.message.replace("{items}", fmtList(missing)), items: fmtList(missing) };
        return { status: "ok", evidence: fmtList(f.images.map(String)) };
      },
      pkg_list(item, t, comp, p) {
        const f = pkgFacts(p);
        if (!f) return { status: "na" };
        if (f[item.fact] == null && item.manual_message) return { status: "manual", message: item.manual_message };   // сведений нет — не оценено
        const vals = [...new Set((f[item.fact] || []).map(String).filter((x) => x.trim()))];
        return vals.length ? { status: "fail", message: item.message.replace("{items}", vals.join("; ")) }
          : item.ok_evidence ? { status: "ok", evidence: item.ok_evidence } : { status: "ok" };
      },
      pkg_names(item, t, comp, p) {
        const f = pkgFacts(p);
        if (!f) return { status: "na" };
        const names = new Map();
        for (const n of f.names || []) {
          const k = (normalize(String(n)).match(/[а-я0-9a-z]+/gu) || []).join(" ");
          if (k && /[а-я]/u.test(k) && !names.has(k)) names.set(k, String(n).replace(/^[«»"\s]+|[«»"\s]+$/gu, ""));
        }
        if (names.size > 1) return { status: "advice", message: item.message.replace("{items}", "«" + [...names.values()].join("», «") + "»") };
        return names.size ? { status: "ok", evidence: [...names.values()][0] } : { status: "na" };
      },
      foreign_text(item, t) {
        const lat = (t.match(/[a-z]/gu) || []).length, cyr = (t.match(/[а-я]/gu) || []).length;
        return lat >= 40 && cyr >= 40 ? { status: "manual" } : { status: "na" };
      },
    };
    /** Этикетка → список требований со статусами ok / fail / advice / manual / info / na. */
    function checkLabelItems(label, p, skip = new Set()) {
      const t = normalize(label);
      const comp = p.ingredients.length ? normalize(p.ingredients.map((i) => i.raw || i.name).join(" ; ")) : t;
      const ctx = { country: null, foreign: false, raw: String(label || "") };
      const partial = textPartial(p);
      return LC.items.map((item) => {
        let res = skip.has(item.id) ? { status: "na" } : LT[item.type](item, t, comp, p, ctx);
        if (item.soft && res.status === "fail") res = { ...res, status: "advice" };   // документ не требует безусловно — рекомендация
        // D15: текст прочитан не полностью — «надписи нет» не доказано: надпись могла остаться за кадром
        if (partial && res.missing && (res.status === "fail" || res.status === "advice"))
          res = { status: "manual", unproven: "text",
            message: `В распознанном тексте не найдено, но текст этикетки прочитан не полностью (${partial}) — отсутствие не доказано. Переснимите этикетку целиком и проверьте заново.` };
        // D14: номер напечатан без точки перед литерой — «номера нет» неверно: вероятный номер, подтвердить в реестре
        if (item.id === "label_sgr" && res.status !== "ok" && res.status !== "na") {
          const c = findSgr(label).find((n) => n.candidate);
          if (c) res = { status: "manual", evidence: c.printed,
            message: `Номер СГР напечатан без точки перед литерой («${c.printed}»): вероятный номер ${c.raw} — подтвердите его в Едином реестре ЕАЭС` };
        }
        let msg = res.message;
        if (msg == null && ["fail", "advice", "manual", "info"].includes(res.status)) msg = item.message || "";
        return { id: item.id, group: item.group, title: item.title, status: res.status, message: msg || "", evidence: res.evidence || "",
          basis: item.basis || "", fix: ["fail", "advice"].includes(res.status) ? (item.fix || "").replace("{items}", res.items || "…") : "",
          where: item.where || "none", verify: !!item.verify,
          // ответственность (КоАП РФ) — для ошибок и рекомендаций
          liability: ["fail", "advice"].includes(res.status) ? ("liability" in item ? item.liability : item.group !== "manual" ? LC.liability_default || "" : "") : "",
          missing: (res.status === "fail" || res.status === "advice") && !!res.missing,   // сведений нет совсем — формулировку можно вставить в текст
          unproven: res.unproven || "" };   // «нет» не доказано: текст неполный (text) или сняты не все стороны (sides)
      });
    }

    function checkLabel(label, add, nutrientsOut = [], aud = { kind: "adult" }, p = { ingredients: [] }, labelOut = []) {
      const sport = aud.kind === "sport";
      const t = normalize(label);
      const letters = t.match(/\p{L}/gu) || [];
      if (letters.length >= 40 && letters.filter((c) => c >= "а" && c <= "я").length / letters.length < 0.3)
        add("warning", "label_not_russian",
          "Маркировка не на русском языке. Для обращения в РФ информация на этикетке " +
          "должна быть на русском языке (допускается наклейка-перевод)", { basis: rules.label_not_russian_basis });
      // список требований к этикетке: ✓ / ✗ / ? с основанием и исправлением
      const items = checkLabelItems(label, p, sport ? SPORT_SKIP : new Set());
      labelOut.push(...items);
      for (const it of items) {
        log(`Этикетка ${it.id}: ${it.status}${it.evidence ? ` («${it.evidence}»)` : ""}`);
        if (it.status === "fail") add("warning", it.id, it.message, { basis: it.basis });
        else if (it.status === "manual" && it.id === "bav_amounts") add("warning", "ingredient_role", it.message, { basis: it.basis });   // назначение вещества не установлено (E306)
        else if (it.status === "advice" || it.status === "info") add("info", it.id, it.message, { basis: it.basis });
      }
      const unpText = items.filter((it) => it.unproven === "text"), unpSides = items.filter((it) => it.unproven === "sides");
      if (unpText.length)
        add("info", "text_partial", `Текст этикетки прочитан не полностью (${textPartial(p)}): отсутствие надписей не доказано — ` +
          `${unpText.map((it) => it.title).join("; ")}. Переснимите этикетку целиком (весь текст в кадре) и проверьте заново.`);
      if (unpSides.length)
        add("info", "pkg_coverage", `Сняты не все стороны упаковки (нет фото: ${pkgMissingSides(p).join(", ")}): отсутствие не доказано — ` +
          `${unpSides.map((it) => it.title).join("; ")}. Сфотографируйте остальные стороны или проверьте упаковку.`);
      /** Таблица «Вещество | Содержание | % от …»: есть ли у вещества число в колонке процентов.
          true — есть, false — строка есть, колонка пустая, null — таблицы с процентами или строки вещества нет. */
      function tablePct(t, name) {
        const lines = t.split("\n").filter((l) => l.includes("|"));
        const head = lines.find((l) => l.includes("%"));
        if (!head) return null;
        const cols = head.split("|").map((c, k) => (c.includes("%") ? k : -1)).filter((k) => k >= 0);
        const nm = normalize(name).trim();
        const row = nm && lines.find((l) => l !== head && normalize(l.split("|")[0]).trim() === nm);
        if (!cols.length || !row) return null;
        const cells = row.split("|");
        return cols.some((k) => /\d/.test(cells[k] || ""));
      }
      // БАД: для биологически активных компонентов — % от суточной потребности
      if (nutrientsOut.some((n) => (findNutrient(n.ingredient) || {}).min_15)) {
        const m = t.match(pctRule);
        log(`Маркировка label_pct: ${m ? `есть («${m[0].slice(0, 40)}»)` : "НЕ НАЙДЕНО"}`);
        if (!m) { add("warning", "label_pct", rules.label_pct.message, { basis: rules.label_pct.basis }); pctNotDone(items, rules.label_pct.message); }
        else {
          // % указан у одних веществ и не указан у других — нужен у каждого (ТР ТС 022, ст. 4.9, п. 10)
          const rows = p.ingredients.filter((i) => i.amount != null).map((i) => [i, findNutrient(i.name)]).filter(([, n]) => n && n.min_15);
          // в таблице «Вещество | Содержание | % от …» процент бывает без знака «%» («83») — он тоже указан
          const inTable = new Map(rows.map(([i]) => [i, tablePct(label, i.name)]));
          const has = new Set(rows.filter(([i]) => i.label_pct != null || inTable.get(i) === true).map(([, n]) => n.id));
          const lack = [...new Set(rows.filter(([, n]) => !has.has(n.id)).map(([, n]) => n.name))];
          // колонка процентов в таблице есть, а у вещества она пустая
          const emptyCol = rows.some(([i]) => inTable.get(i) === false);
          if (lack.length && (has.size || emptyCol)) {
            const msg = has.size ? `% от суточной потребности указан не у всех веществ — нет у: ${lack.join(", ")}`
              : `% от суточной потребности: колонка в таблице есть, а значения не указаны — нет у: ${lack.join(", ")}`;
            add("warning", "label_pct", msg, { basis: rules.label_pct.basis });
            pctNotDone(items, msg);
          }
        }
      }
      if (sport && !/длительн[\p{L}]* (применения|приема|курса)|продолжительн[\p{L}]* (применения|приема|курса)|курс/u.test(t))
        add("warning", "label_sport_duration", "Не указаны условия и длительность применения", { basis: "ТР ТС 027/2012, ст. 7, п. 9" });
      checkSgr(label, add);
      for (const re of claims) {
        const m = re.exec(t);
        if (m) log(`Лечебное заявление: «${m[0]}» (шаблон ${re.source.slice(0, 60)})`);
        if (m) add("critical", "medical_claim",
          `Недопустимое заявление лечебных свойств: «${m[0]}». БАД не может позиционироваться как лекарственное средство`,
          { basis: rules.medical_claims_basis });
      }
    }
    function checkSgr(label, add) {
      const numbers = findSgr(label);
      log(`СГР: найдено номеров ${numbers.length}${numbers.map((n) => "; " + n.raw).join("")}`);
      if (!numbers.length) {
        const bad = malformedSgr(label);
        if (bad) add("warning", "sgr_malformed", `Номер СГР «${bad}» не соответствует формату RU.77.99.11.003.R.000000.01.24`,
          { basis: "ТР ТС 021/2011, ст. 24; форма свидетельства — Решение Коллегии ЕЭК от 30.06.2017 № 80 (с 01.06.2019, вместо формы из Решения Комиссии ТС № 299)" });
        return;
      }
      for (const n of numbers) {
        const problems = sgrProblems(n), country = COUNTRIES[n.country] || n.country;
        const mm = String(n.month).padStart(2, "0");
        if (n.candidate)
          add("warning", "sgr_candidate", `Номер СГР напечатан как «${n.printed}» — без точки перед литерой. Вероятный номер ${n.raw} ` +
            `(${country}, ${mm}.${n.year}); цифры не изменены. Номер считается найденным только после подтверждения в Едином реестре ЕАЭС: ${REGISTRY_URL}`,
            { basis: "ТР ТС 021/2011, ст. 24" });
        else if (problems.length)
          add("warning", "sgr_suspicious", `СГР ${n.raw} (${country}, ${mm}.${n.year}): ${problems.join("; ")}`,
            { basis: "ТР ТС 021/2011, ст. 24" });
        else
          add("info", "sgr_found", `СГР ${n.raw} (${country}, выдано ${mm}.${n.year}) — формат корректен. ` +
            `Действительность сверьте в Едином реестре ЕАЭС: ${REGISTRY_URL}`, { basis: "ТР ТС 021/2011, ст. 24" });
      }
    }

    function buildReport(p, findings, nutrientsOut, labelOut = []) {
      const sorted = [...findings].sort((a, b) => LEVEL_ORDER.indexOf(a.level) - LEVEL_ORDER.indexOf(b.level));
      const counts = Object.fromEntries(LEVEL_ORDER.map((l) => [l, findings.filter((f) => f.level === l).length]));
      const verdict = counts.critical ? "НЕ СООТВЕТСТВУЕТ" : counts.warning ? "ТРЕБУЕТ ПРОВЕРКИ"
        : "СООТВЕТСТВУЕТ (по проверенным критериям)";
      return {
        product: p.name, verdict, counts,
        ingredients: p.ingredients.map((i) => ({ name: i.name, amount: i.amount, unit: i.unit })),
        nutrients: nutrientsOut, findings: sorted, label_checks: labelOut, disclaimer: DISCLAIMER,
      };
    }

    // Копия текста только для разбора состава (как composition_source в parser.py); проверки маркировки видят исходный текст.
    const DATE_RE = /(?<![\d.,])\d{1,2}\.\d{1,2}\.(?:\d{4}|\d{2})(?![\d.,])(?:\s*г\.?(?![а-яёa-z]))?/giu;
    const NUTRI_HEAD_RE = /(?:пищев[а-яё]*\s+(?:и\s+энергетическ[а-яё]*\s+)?|энергетическ[а-яё]*\s+)ценност[а-яё]*/giu;
    const NUTRI_END_RE = /\n|\.(?=\s+[А-ЯЁA-Z]|\s*$)/gu;
    const NUTRI_TERM_RE = new RegExp("^(?:(?:в\\s*т\\.?\\s*ч\\.?|в\\s+том\\s+числе|из\\s+них)\\s*:?\\s*)?(?:\\d|жир|белк|белок|углевод|сахар|сол[ьи]|пищев[а-яё]*\\s+волок|клетчатк|" +
      "насыщ|мононенасыщ|полиненасыщ|жирн[а-яё]*\\s+кислот|холестерин|натри|энергетическ|калорийност|ккал|кдж|kcal|kj)", "iu");
    const TITLE_RE = /(добавк[а-яё]*\s+к\s+пище\s*)«[^»\n]{1,150}»(?:\s*\(\s*«[^»\n]{1,150}»\s*\))?/giu;
    const SIDE_COPY_RE = /(?:текст|надпис[а-яё]*|информаци[а-яё]*)\s+(?:идентич|аналогич|совпада|повторя)[а-яё]*\s+(?:с\s+)?(?:текст[а-яё]*\s+)?(?:на\s+)?(?:лицев|оборот|передн|задн|друг|перв)[а-яё]*\s+сторон[а-яё]*/iu;
    /** «Пищевая ценность на 1 капсулу: жиры – 0,01 г, … соль – 0,00 г.» — декларация пищевой ценности, не вещества БАД:
     *  фраза убирается, только если в ней одни показатели пищевой ценности. */
    function dropNutrition(t) {
      const out = [];
      let pos = 0;
      for (const m of t.matchAll(NUTRI_HEAD_RE)) {
        if (m.index < pos) continue;
        NUTRI_END_RE.lastIndex = m.index + m[0].length;
        const e = NUTRI_END_RE.exec(t), end = e ? e.index : t.length;
        let body = t.slice(m.index + m[0].length, end);
        const colon = body.indexOf(":");
        if (colon >= 0 && colon <= 60) body = body.slice(colon + 1);
        const parts = body.split(/[,;]/).map((x) => x.replace(/^[\s|–—:-]+|[\s|–—:-]+$/gu, "")).filter(Boolean);
        if (parts.length && parts.every((x) => NUTRI_TERM_RE.test(x))) {
          out.push(t.slice(pos, m.index));
          pos = end + (t[end] === "." ? 1 : 0);
        }
      }
      out.push(t.slice(pos));
      return out.join("");
    }
    /** Текст для разбора состава: дата («от 02.05.2024 г.» — не «02.05 г»), декларация пищевой ценности и название продукта
     *  в кавычках («Витамин D3 500 МЕ» — не строка состава) убираются. */
    // склеенный текст (этикетка или её часть одной строкой): перенос перед заголовком раздела после конца предложения — чтобы
    // блок состава кончался на «Рекомендации…», «Изготовитель…», как в многострочном тексте
    const FLAT_BREAK = pyRe("([.!?;])\\s+(?=(?:" + [rules.composition_head, rules.label_section, rules.content_head]
      .map((x) => x.replace(/^\^\\s\*/, "")).join("|") + "))", "gi");
    const unflatten = (t) => t.replace(FLAT_BREAK, "$1\n");
    // индекс с буквой в скобках («E161(b)») — тот же индекс E161b: иначе буква теряется, а скобка рвёт «(E161(b), краситель)»
    const E_PAREN_RE = /(?<![a-zа-яё0-9])([eе]\s?-?\d{3,4})\(([a-z]{1,2})\)/giu;
    function compositionSource(t) {
      return unflatten(dropNutrition(String(t).replace(DATE_RE, (m) => (m.endsWith(".") ? " ." : " "))).replace(TITLE_RE, (m, head) => head))
        .replace(E_PAREN_RE, "$1$2");
    }
    const amountKeys = (items) => items.filter((i) => i.amount != null).map((i) => [i.name.replace(/\s+/g, " ").trim().toLowerCase(), i.amount, i.unit].join("\u0001"));
    /** Состав из текста этикетки. Сторона, помеченная как копия другой («[Оборотная сторона] Текст идентичен тексту
     *  лицевой стороны: …»), не разбирается второй раз, если все её строки с количеством уже есть до пометки. */
    function compositionFromText(t) {
      const src = compositionSource(t), m = SIDE_COPY_RE.exec(src);
      if (m) {
        const head = text.parseCompositionText(text.extractComposition(src.slice(0, m.index)));
        const tail = text.parseCompositionText(text.extractComposition(src.slice(m.index + m[0].length)));
        const have = amountKeys(head), rest = amountKeys(tail);
        if (rest.length && rest.every((k) => have.includes(k))) return head;
      }
      return text.parseCompositionText(text.extractComposition(src));
    }
    function productFromText(src, opts = {}) {
      src = normText(src);
      return {
        name: opts.name || "Без названия",
        ingredients: compositionFromText(src),
        units_per_day: opts.units_per_day ?? 1,
        amounts_per_unit: opts.amounts_per_unit ?? true,
        label_text: normText(opts.label_text ?? src),
      };
    }

    /** Название пищевой добавки по индексу E (ТР ТС 029/2012, прил. 2): «E330» → «Лимонная кислота». */
    const additiveName = (code) => (additives.permitted[code] || "").replace(/\s*\(.*$/s, "").trim() || null;
    /** Химическая форма (соль) вещества, названная в строке: «магния цитрат» → «магния цитрат» (special.salts); нет — null. */
    const saltOf = (name) => {
      const n = findNutrient(name);
      if (!n) return null;
      const t = normalize(name), hit = SALTS.find(([s, re]) => s.nutrient === n.id && re.test(t));
      return hit ? hit[0].name : null;
    };
    return { analyze, productFromText, compositionSource, findNutrient, additiveName, saltOf, setLogger: (fn) => { L = typeof fn === "function" ? fn : () => {}; }, ...text };
  }

  // ---------- доза в отчёте: диапазон [daily_min, daily_amount] и превышение ВДУ — несомненное или возможное ----------
  const doseLow = (n) => (n.daily_min ?? n.daily_amount);
  /** "over" — ВДУ превышен даже наименьшим возможным количеством; "maybe" — только наибольшим; null — не превышен. */
  function overState(n) {
    if (!n.upper) return null;
    if (doseLow(n) / n.upper > 1) return "over";
    return n.daily_amount / (n.upper_min || n.upper) > 1 ? "maybe" : null;
  }
  /** «80 мг», «52–81 мг», «до 500 мг» (format — как печатать число). */
  function doseText(n, format = (x) => String(+(+x).toPrecision(4))) {
    const lo = doseLow(n), hi = n.daily_amount;
    return (hi - lo > 1e-9 * Math.max(hi, 1) ? (lo > 0 ? `${format(lo)}–${format(hi)}` : `до ${format(hi)}`) : format(hi)) + " " + n.unit;
  }
  /** «12» или «12–25» — % от ВДУ (of = "upper") или АУП. */
  function pctText(n, of = "upper") {
    const ref = of === "upper" ? n.upper : n.adequate;
    if (!ref) return "—";
    const a = pct((100 * doseLow(n)) / (of === "adequate" ? n.adequate_max || ref : ref));
    const b = pct((100 * n.daily_amount) / (of === "upper" ? n.upper_min || ref : ref));
    return a === b ? `${b}` : `${a}–${b}`;
  }
  /** Суточная потребность: «400 мкг» или «300–350 мкг» (детям 11–14 лет — диапазон по МР 2.3.1.0253-21). */
  function adequateText(n, format = (x) => String(+(+x).toPrecision(4))) {
    if (n.adequate == null) return "";
    return (n.adequate_max ? `${format(n.adequate)}–${format(n.adequate_max)}` : format(n.adequate)) + " " + n.unit;
  }
  /** Применённый предел: «900 мг» или «600–700 мг» (детям — потребность группы). */
  function limitText(n, format = (x) => String(+(+x).toPrecision(4))) {
    if (n.upper == null) return "";
    return (n.upper_min ? `${format(n.upper_min)}–${format(n.upper)}` : format(n.upper)) + " " + n.unit;
  }
  /** «превышен в 1,2 раза» / «может быть превышен (до 1,2 раза)» / "". */
  function overText(n) {
    const st = overState(n);
    return st === "over" ? `превышен ${times(doseLow(n) / n.upper)}`
      : st === "maybe" ? `может быть превышен (наибольшее количество — выше ${times(n.daily_amount / (n.upper_min || n.upper))})` : "";
  }

  function toMarkdown(r) {
    const out = [`# Анализ БАД: ${r.product}`, "", `**Итог:** ${r.verdict}`, ""];
    if (r.nutrients.length) {
      out.push("| Вещество | Доза в сутки | % АУП | % ВДУ | Превышение ВДУ |", "|---|---:|---:|---:|---|");
      for (const n of r.nutrients)
        out.push(`| ${n.name}${n.group ? ` (${n.group})` : ""} | ${doseText(n)} | ${pctText(n, "adequate")}% | ${n.upper == null ? "не уст." : pctText(n) + "%"} | ` +
          `${overState(n) ? "**" + overText(n) + "**" : "—"} |`);
      out.push("");
    }
    out.push("## Результаты проверки", "");
    const lc = (r.label_checks || []).filter((i) => i.status !== "na"), lcIds = new Set(lc.map((i) => i.id));
    // замечание с тем же текстом, что у пункта проверки этикетки (% АУП), — только в разделе этикетки
    const lcMsgs = new Set(lc.map((i) => i.message).filter(Boolean));
    for (const f of r.findings) if (!lcIds.has(f.code) && !lcMsgs.has(f.message)) out.push(`- **${LEVEL_LABEL[f.level]}** — ${f.message}${f.basis ? ` _(${f.basis})_` : ""}`);
    if (lc.length) {
      const MARK = { fail: "✗", advice: "!", manual: "?", info: "i" }, NAME = { fail: "замечание", advice: "рекомендация", manual: "проверить вручную", info: "справочно" };
      out.push("", "## Проверка этикетки", "");
      for (const st of ["fail", "advice", "info", "manual"]) for (const i of lc.filter((x) => x.status === st)) {
        out.push(`- ${MARK[st]} **${i.title}** — ${NAME[st]}: ${i.message}`);
        if (i.fix) out.push(`  исправление: ${i.fix}`);
        if (i.basis && st !== "manual") out.push(`  основание: ${i.basis}${i.verify ? " (уточняется)" : ""}`);
        if (i.liability) out.push(`  ответственность: ${i.liability}`);
      }
      const ok = lc.filter((i) => i.status === "ok").map((i) => i.title);
      if (ok.length) out.push(`- ✓ выполнено (${ok.length}): ${ok.join("; ")}`);
    }
    out.push("", `> ${r.disclaimer}`);
    return out.join("\n");
  }

  return { createEngine, normalize, latinize, parseIngredient, findSgr, sgrProblems, times, toMarkdown, LEVEL_LABEL,
    overState, doseText, pctText, overText, limitText, adequateText };
});
