/* Сверка этикетки с этикеткой, утверждённой при государственной регистрации (СГР, поле DOC_LABEL реестра ЕАЭС).
   Состав — по компонентам (включая составляющие сложных компонентов в скобках и функциональные классы добавок),
   порядок компонентов, разделы этикетки (форма выпуска, область применения, рекомендации, противопоказания,
   хранение, срок годности, изготовитель…) и отдельные фразы («Содержит сахар и подсластитель»).
   Итог: степень соответствия в процентах, расхождения и что поправить, чтобы этикетка совпадала с СГР. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.BadSgrLabel = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // ---------- нормализация слов ---------------------------------------------------------------
  const LOOK = { а: "a", в: "b", е: "e", к: "k", м: "m", н: "h", о: "o", р: "p", с: "c", т: "t", у: "y", х: "x" };
  /** Слово → ключ сравнения: строчные, ё → е, без знаков; в коротких словах и словах с цифрами кириллица,
      похожая на латиницу, — латиницей («С» и «C», «В6» и «B6», «+25°С» и «+25°C» совпадают). */
  function wordKey(w) {
    const s = String(w).toLowerCase().replace(/ё/g, "е");
    // минус перед числом — часть значения: «от −5 °С» и «от +5 °С» — разное (плюс не важен: «+5» = «5»)
    const neg = /^[-−–]\d/.test(s) ? "-" : "";
    let k = s.replace(/[^\p{L}\p{N}]+/gu, "");
    if (k.length <= 3 || /\d/.test(k)) k = k.replace(/[авекмнорстух]/g, (c) => LOOK[c]);
    return k && neg + k;
  }
  const words = (s) => String(s || "").split(/[^\p{L}\p{N}]+/u).map(wordKey).filter(Boolean);
  // одно и то же вещество под разными названиями
  const SYNONYMS = [[/сукроз/g, "сахароз"], [/двуокис[ьи]\s+кремни/g, "диоксид кремни"], [/декстроз/g, "глюкоз"]];
  const fold = (s) => SYNONYMS.reduce((t, [re, to]) => t.replace(re, to), String(s || "").toLowerCase().replace(/ё/g, "е"));

  function lev(a, b) {
    if (a === b) return 0;
    if (!a.length || !b.length) return Math.max(a.length, b.length);
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
    return prev[b.length];
  }
  const ratio = (a, b) => 1 - lev(a, b) / Math.max(a.length, b.length, 1);

  // ---------- функциональные классы пищевых добавок (ТР ТС 029/2012) ----------------------------
  const FUNCS = ["агент\\p{L}*\\s+антислеживающ\\p{L}*", "антислеживающ\\p{L}*\\s+агент\\p{L}*", "агент\\p{L}*\\s+влагоудерживающ\\p{L}*",
    "влагоудерживающ\\p{L}*\\s+агент\\p{L}*", "желирующ\\p{L}*\\s+агент\\p{L}*", "агент\\p{L}*\\s+желирующ\\p{L}*", "глазирующ\\p{L}*\\s+агент\\p{L}*",
    "агент\\p{L}*\\s+глазирующ\\p{L}*", "регулятор\\p{L}*\\s+кислотности", "усилител\\p{L}*\\s+вкуса(?:\\s+и\\s+аромата)?", "подсластител\\p{L}*",
    "сахарозаменител\\p{L}*", "антиокислител\\p{L}*", "антиоксидант\\p{L}*", "эмульгатор\\p{L}*", "стабилизатор\\p{L}*", "загустител\\p{L}*",
    "носител\\p{L}*", "красител\\p{L}*", "консервант\\p{L}*", "наполнител\\p{L}*", "глазировател\\p{L}*", "разрыхлител\\p{L}*", "пеногасител\\p{L}*",
    "уплотнител\\p{L}*", "капсулообразовател\\p{L}*", "пл[её]нкообразовател\\p{L}*", "структурообразовател\\p{L}*", "комплексообразовател\\p{L}*",
    "разделител\\p{L}*", "пропеллент\\p{L}*"].join("|");
  const PREFIX = new RegExp(`^(${FUNCS})(?:\\s*[–—:-]\\s*|\\s+(?=\\S))`, "iu");
  const SUFFIX = new RegExp(`[(\\[{‹\\\\]\\s*(${FUNCS})\\s*[)\\]}›]\\s*$`, "iu");
  const FN_CANON = [[/антислеж/, "агент антислеживающий"], [/влагоудерж/, "влагоудерживающий агент"], [/желирующ/, "желирующий агент"],
    [/глазир/, "глазирователь"], [/регулятор/, "регулятор кислотности"], [/усилител/, "усилитель вкуса и аромата"],
    [/подсласт|сахарозамен/, "подсластитель"], [/антиокисл|антиоксид/, "антиокислитель"], [/эмульг/, "эмульгатор"],
    [/стабилиз/, "стабилизатор"], [/загуст/, "загуститель"], [/носит|насит/, "носитель"], [/красит/, "краситель"],
    [/консерв/, "консервант"], [/наполн/, "наполнитель"], [/разрыхл/, "разрыхлитель"], [/пеногас/, "пеногаситель"],
    [/уплотн/, "уплотнитель"], [/капсулообр/, "капсулообразователь"], [/пл[её]нкообр/, "плёнкообразователь"],
    [/структурообр/, "структурообразователь"], [/комплексообр/, "комплексообразователь"], [/разделит/, "разделитель"], [/пропел/, "пропеллент"]];
  const fnCanon = (f) => { const t = String(f || "").toLowerCase(); const c = FN_CANON.find(([re]) => re.test(t)); return c ? c[1] : t.trim() || null; };
  const fnPlural = (f) => /[иы]$/.test(String(f || "").trim().split(/\s+/)[0] || "");

  const AMOUNT_TAIL = /\s*[-–—:]?\s*\d+(?:[.,]\d+)?\s*(?:мг|мкг|г|ме|iu|%|мл|кое|тэ|рэ|ниацинов\S*)(?![\p{L}]).*$/iu;
  // количество компонента («цинк 10 мг») — сверяется с СГР: другое количество — другая рецептура
  const AMOUNT_CAP = /(\d+(?:[.,]\d+)?)\s*(мкг|мг|г|ме|iu|%|мл|кое|тэ|рэ)(?![\p{L}])/iu;
  const MASS = { мкг: 0.001, мг: 1, г: 1000 };
  const unitKey = (u) => { const k = u.toLowerCase(); return k === "iu" ? "ме" : k; };
  // в мг: масса — напрямую; МЕ — через коэффициент вещества из справочника (витамин D: 1 МЕ = 0,025 мкг)
  const toMg = (a, n) => (MASS[a.u] ? a.v * MASS[a.u]
    : a.u === "ме" && n && n.iu_to_unit && MASS[unitKey(n.unit || "")] ? a.v * n.iu_to_unit * MASS[unitKey(n.unit)] : null);
  /** Разные ли количества. Масса — в одних единицах, МЕ — через коэффициент вещества (округление на этикетке — 2%);
      единицы, которые не перевести одну в другую (мкг и МЕ неизвестного вещества, мг и %), — отличие: равенство не доказано. */
  function amountDiffers(a, b, n) {
    if (a.u === b.u) return a.v !== b.v;
    const x = toMg(a, n), y = toMg(b, n);
    if (x == null || y == null) return true;
    const tol = MASS[a.u] && MASS[b.u] ? 1e-9 : 0.02;
    return Math.abs(x - y) > tol * Math.max(Math.abs(x), Math.abs(y));
  }
  const fmtAmount = (a) => `${String(a.v).replace(".", ",").replace(/^-/, "−")} ${a.u === "ме" ? "МЕ" : a.u === "кое" ? "КОЕ" : a.u}`;
  /** Есть ли это количество где-нибудь в тексте этикетки (например, в таблице содержания, а не в перечне состава). */
  function amountInText(a, text, n) {
    const re = new RegExp(AMOUNT_CAP.source, "giu");
    for (const m of String(text || "").matchAll(re)) if (!amountDiffers(a, { v: +m[1].replace(",", "."), u: unitKey(m[2]) }, n)) return true;
    return false;
  }
  const OPEN = "([{‹", CLOSE = ")]}›";

  /** Части списка через разделители вне скобок; запятая между цифрами («1,5») — не разделитель. */
  function splitTop(text, seps) {
    const parts = [];
    let cur = "", depth = 0;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (OPEN.includes(ch)) depth++;
      else if (CLOSE.includes(ch)) depth = Math.max(0, depth - 1);
      if (depth === 0 && seps.includes(ch) && !(ch === "," && /\d/.test(text[i - 1] || "") && /\d/.test(text[i + 1] || ""))) { parts.push(cur); cur = ""; }
      else cur += ch;
    }
    parts.push(cur);
    return parts.map((x) => x.trim()).filter((x) => /[\p{L}\p{N}]/u.test(x));
  }
  /** Скобка в конце строки и её пара: «витамин D3 (сахароза, …)» → индекс открывающей. */
  function tailGroup(s) {
    if (!CLOSE.includes(s[s.length - 1])) return -1;
    let depth = 0;
    for (let i = s.length - 1; i >= 0; i--) {
      if (CLOSE.includes(s[i])) depth++;
      else if (OPEN.includes(s[i]) && --depth === 0) return i;
    }
    return -1;
  }

  /** Один компонент перечня → [{ raw, names, fn, children }] (несколько — «антиокислители: А и Б»). */
  function parseItem(raw) {
    let s = raw.replace(/\s+/g, " ").replace(/^[\s.,;:*•–—-]+|[\s.,;:*]+$/g, "");
    let fn = null, m;
    if ((m = PREFIX.exec(s))) { fn = m[1]; s = s.slice(m[0].length); }
    if (!fn && (m = SUFFIX.exec(s))) { fn = m[1]; s = s.slice(0, m.index).trim(); }
    const tail = AMOUNT_TAIL.exec(s), am = tail && AMOUNT_CAP.exec(tail[0]);
    const neg = am && /(?:^|\s)[-−]\d/.test(tail[0]);
    const amount = am ? { v: (neg ? -1 : 1) * +am[1].replace(",", "."), u: unitKey(am[2]) } : null;
    s = s.replace(AMOUNT_TAIL, "").trim();
    if (fn && fnPlural(fn) && / и /.test(s) && splitTop(s, ",").length === 1 && tailGroup(s) < 0)
      return s.split(/ и /).map((x) => ({ ...parseItem(x)[0], fn }));
    const names = [], children = [];
    const g = tailGroup(s);
    if (g > 0) {
      const inner = s.slice(g + 1, -1).trim();
      s = s.slice(0, g).trim();
      names.push(s);
      if (splitTop(inner, ",;").length >= 2 || PREFIX.test(inner)) children.push(...parseList(inner));
      else for (const sub of parseItem(inner)) { names.push(...sub.names); children.push(...sub.children); if (!fn && sub.fn) fn = sub.fn; }
    } else names.push(s);
    return [{ raw: raw.replace(/\s+/g, " ").replace(/^[\s.,;]+|[\s.,;]+$/g, ""), names: names.filter((n) => /[\p{L}\p{N}]{2}/u.test(n)), fn, children, amount }];
  }
  /** Перечень «А; Б, В (носители); Г (Д, Е)» → дерево компонентов. Функция во множественном числе
      («…, вода (носители)», «антиокислители: …») относится ко всем компонентам своей группы. */
  function parseList(text) {
    text = String(text || "").replace(/([а-яё])[-‐]\s*\n\s*(?=[а-яё])/giu, "$1");
    const multi = splitTop(text, ",;").length >= 2;
    text = multi ? text.replace(/\s*\n\s*/g, " ") : text;
    const chunks = splitTop(text, multi ? ";" : "\n");
    const useSemi = multi && chunks.length >= 2;
    const out = [];
    for (const chunk of useSemi ? chunks : [text]) {
      const items = splitTop(chunk, multi ? "," : "\n").flatMap(parseItem).filter((i) => i.names.length);
      if (useSemi) {
        const last = items[items.length - 1], first = items[0];
        const shared = last && last.fn && fnPlural(last.fn) ? last.fn : first && first.fn && fnPlural(first.fn) ? first.fn : null;
        if (shared) for (const i of items) if (!i.fn) i.fn = shared;
      }
      out.push(...items);
    }
    return out;
  }

  // ---------- заголовки разделов ------------------------------------------------------------
  // В реестре разделы записаны по-разному: «Срок годности: 2 года», «Срок годности - 2 года», «Срок годности 2 года»,
  // «Противопоказания индивидуальная непереносимость…»; часто — одним абзацем без переносов строк.
  // Те же правила — для текста этикетки (распознанного или из макета).
  const SECTIONS = [
    { key: "form", title: "Форма выпуска", re: /форма\s+выпуска/iu },
    { key: "area", title: "Область применения", re: /област\p{L}*\s+применения|сфера\s+применения/iu },
    { key: "recs", title: "Рекомендации по применению", re: /рекомендаци\p{L}*\s+по\s+(?:применению|употреблению|при[её]му)|способ\s+(?:применения|употребления)|рекомендуем\p{L}*\s+(?:суточн\p{L}*\s+)?(?:дозировк\p{L}*|доз\p{L}*)|режим\s+при[её]ма/iu },
    { key: "duration", title: "Продолжительность приёма", re: /продолжительност\p{L}*(?:\s+(?:ежедневного\s+)?(?:при[её]ма|употребления|применения|курса))?|курс\s+(?:при[её]ма|употребления|применения)/iu },
    { key: "contra", title: "Противопоказания", re: /противопоказани\p{L}*/iu },
    { key: "caution", title: "Меры предосторожности", re: /меры\s+предосторожности|особые\s+указания|предупреждени\p{L}*|предостережени\p{L}*/iu, weight: 0.5 },
    { key: "storage", title: "Условия хранения", re: /услови\p{L}*\s+хранения|хранение/iu },
    { key: "shelf", title: "Срок годности", re: /срок\p{L}*\s+годност\p{L}*|срок\s+хранения/iu },
    { key: "sale", title: "Условия реализации", re: /услови\p{L}*\s+реализации|реализация/iu, weight: 0.5 },
    { key: "maker", title: "Изготовитель", re: /(?:фирма|предприятие)[-‐\s]+изготовител\p{L}*|изготовител\p{L}*|производител\p{L}*/iu, org: true },
    { key: "claims", title: "Организация, принимающая претензии", re: /(?:организаци\p{L}*[^:\n.]{0,60}?)?принима\p{L}*\s+претензи\p{L}*|импорт[её]р\p{L}*/iu, weight: 0.5, level: "info", org: true },
  ];
  // «Состав:» (в распознанном тексте буквы бывают латинскими: «Cостав», «Сосгав»); продолжение перечня — отдельными заголовками
  const COMP_RE = /[сc][оo][сc][тгtr][аa][взbs3](?![\p{L}])/iu;
  const MORE_RE = /вспомогательн\p{L}*\s+(?:вещества|компоненты)|оболочк\p{L}*(?:\s+капсул\p{L}*)?|активн\p{L}*\s+(?:вещества|компоненты|ингредиенты)|действующ\p{L}*\s+вещества|ингредиенты|компоненты/iu;
  // разделы, которые не сверяются, но заканчивают предыдущий (иначе адрес попадёт в «Срок годности»)
  const OTHER_RE = /юридическ\p{L}*\s+адрес\p{L}*|адрес\p{L}*(?:\s+(?:производства|изготовителя|места\s+нахождения|производственной\s+площадки))?|мест\p{L}*\s+нахождения|масса\s+нетто|объ[её]м\s+нетто|количество|дата\s+(?:изготовления|производства|выработки)|годен\s+до|употребить\s+до|дополнительн\p{L}*\s+информаци\p{L}*|держател\p{L}*|пищевая\s+ценность|энергетическ\p{L}*\s+ценность|содержание|при\s+употреблени\p{L}*|номер\s+партии|свидетельство|сгр(?![\p{L}])|телефон|тел\.|e-?mail|сайт|штрих[-\s]?код/iu;
  const ADDR_RE = /^(?:юридическ\p{L}*\s+)?адрес|^мест\p{L}*\s+нахождения/iu;
  const DEFS = [...SECTIONS.map((s) => ({ re: s.re, key: s.key, kind: s.org ? "org" : "sec" })),
    { re: COMP_RE, key: "comp", kind: "comp" }, { re: MORE_RE, key: "comp", kind: "more" }, { re: OTHER_RE, key: null, kind: "other" }];
  const globalRe = (re) => new RegExp(re.source, "giu");
  const DEFS_G = DEFS.map((d) => ({ ...d, g: globalRe(d.re) }));

  /** Начало раздела: начало текста или строки, после конца предложения («.», «;») — strong;
      после пробела посреди строки — space (так бывает в реестре: «…«Магнивит – Н» Форма выпуска: …»). */
  function atBoundary(t, p) {
    if (p === 0) return "strong";
    let i = p - 1;
    while (i >= 0 && /[ \t ]/.test(t[i])) i--;
    if (i >= 0 && /[-–—•·*]/.test(t[i]) && (i === 0 || /\s/.test(t[i - 1]))) {     // маркер списка: «- Противопоказания…»
      let k = i - 1;
      while (k >= 0 && /[ \t ]/.test(t[k])) k--;
      if (k < 0 || t[k] === "\n") return "strong";
    }
    if (i < 0 || /[\n.!?;]/.test(t[i])) return "strong";
    return i < p - 1 ? "space" : null;
  }
  const QUAL = /^([^:.\n!?;]{0,80}?)[ \t]*:(?!\d)/u;
  const isHeadText = (q) => SECTIONS.some((s) => s.re.test(q)) || MORE_RE.test(q);
  /** Уточнение между заголовком и двоеточием: «Рекомендации по применению БАД:», «Состав капсулы массой 420 мг:»,
      «Срок годности и условия хранения:», «Фирма-изготовитель / Организация, уполномоченная принимать претензии…:». */
  function okQual(q, d) {
    q = q.trim();
    if (!q) return true;
    if (q.length > 70) return false;
    const n = q.split(/\s+/).length;
    if (d.kind === "comp" || d.kind === "more") return n <= 8 || isHeadText(q);
    if (/,/.test(q) && !isHeadText(q)) return false;           // «Противопоказания индивидуальная непереносимость, …: …» — это уже текст
    return n <= 5 || isHeadText(q);
  }
  /** Где кончается заголовок и начинается текст раздела: «:», тире или просто пробел. */
  function headForm(t, after, d) {
    const rest = t.slice(after, after + 160);
    let m = QUAL.exec(rest);
    if (m && okQual(m[1], d)) return { headEnd: after + m[0].length, valStart: after + m[0].length };
    if (d.kind === "comp" || d.kind === "more") return null;
    // «Продолжительность приема - 1 месяц», «Условия хранения. Хранить…»
    if (d.kind !== "other" && (m = /^[ \t]*[-–—][ \t]*(?=\S)|^\.[ \t]+(?=[\p{L}\d])/u.exec(rest))) return { headEnd: after + m[0].length, valStart: after + m[0].length };
    m = /^[ \t ]*(?:\n[ \t ]*)?(?=[\p{L}\d«"(+])/u.exec(rest);
    if (m && m[0].length && (d.kind !== "other" || /^\s*\d/.test(rest))) return { headEnd: after, valStart: after + m[0].length };
    return null;
  }
  // заголовок, которого нет в списке: «Net Miktar:», «Внимание:» — в начале строки или предложения
  const GENERIC = /(^|\n|[.!?;][ \t]*)[ \t]*([А-ЯЁA-Z][^:\n.!?;]{1,48}?)[ \t]*:(?![\d/])/gu;
  // подзаголовки внутри рекомендаций («Принимать: детям…», «Разведение раствора: …», «Прием: …») — не новый раздел
  const SUBHEAD = /^(?:принима|при[её]м(?![\p{L}])|употребл|разведени|приготовлени|растворени|способ(?:\s+\d+)?$|взросл|дет[ия]|подрост|беременн|кормящ|дозировк|порци)/iu;

  /** Все заголовки разделов текста по порядку. */
  function findHeads(t) {
    const found = [];
    for (const d of DEFS_G) {
      d.g.lastIndex = 0;
      let m;
      while ((m = d.g.exec(t))) {
        if (!m[0].length) { d.g.lastIndex++; continue; }
        const p = m.index, after = p + m[0].length;
        if (/[\p{L}]/u.test(t[after] || "") || (p > 0 && /[\p{L}\d]/u.test(t[p - 1]))) continue;
        const b = atBoundary(t, p);
        if (!b || (b === "space" && (d.kind === "other" || !/^[А-ЯЁA-Z]/u.test(m[0])))) continue;
        const f = headForm(t, after, d);
        if (f) found.push({ start: p, ...f, kind: d.kind, key: d.key });
      }
    }
    GENERIC.lastIndex = 0;
    let g;
    while ((g = GENERIC.exec(t))) {
      const s = g.index + g[0].indexOf(g[2], g[1].length);
      if (/^(?:для|в|на|при)\s/iu.test(g[2]) || SUBHEAD.test(g[2].trim()) || g[2].trim().split(/\s+/).length > 6) continue;
      found.push({ start: s, headEnd: g.index + g[0].length, valStart: g.index + g[0].length, kind: "generic", key: null });
    }
    found.sort((a, b) => a.start - b.start || (a.kind === "generic") - (b.kind === "generic") || b.headEnd - a.headEnd);
    const out = [];
    for (const h of found) {
      const last = out[out.length - 1];
      if (last && h.start < last.valStart) continue;
      // «Состав: В одной таблетке содержится: …» — уточнение сразу после «Состав:» — часть перечня
      if (last && (last.kind === "comp" || last.kind === "more") && (h.kind === "generic" || h.kind === "other") && h.start <= last.valStart + 2) continue;
      const headText = t.slice(h.start, h.headEnd);
      const keys = h.kind === "comp" || h.kind === "more" ? ["comp"] : h.kind === "generic" || h.kind === "other" ? []
        : [h.key, ...SECTIONS.filter((s) => s.key !== h.key && s.re.test(headText.slice(1))).map((s) => s.key)];
      out.push({ ...h, keys, headText: headText.replace(/[\s:–—-]+$/u, "").trim() });
    }
    return out;
  }

  /** Текст реестра: «й» бывает записано как «и?», «°» — как «?» («+25?С»). */
  const cleanText = (t) => String(t || "").normalize("NFC").replace(/\r\n?/g, "\n")
    .replace(/(?<=[а-яё])и\?/gu, "й").replace(/(?<=[а-яё])И\?/gu, "Й").replace(/(\d)\s*\?\s*([СC])(?![\p{L}])/gu, "$1°$2")
    .replace(/([а-яё)»])\.(?=[А-ЯЁ][а-яё])/gu, "$1. ");          // «…с врачом.Противопоказания:» — пробел после точки

  /** Предложения; точка после сокращения («г.», «ул.», «И.В.») — не конец предложения. */
  const ABBR_END = /(?:^|[\s(,])(?:г|ул|д|стр|пр|просп|корп|к|обл|р-н|тер|вн|пом|помещ|кв|оф|им|ст|мкр|пер|пл|наб|ш|рп|пгт|п|с|т|тт|см|рис|прим|англ|лат|No|St|Co|Ltd|Inc|[A-ZА-ЯЁ])\.$/u;
  function sentences(s) {
    // «… к пище Не является лекарством» без точки — две фразы; «Биологически активная добавка к пище не является…» — одна
    s = String(s || "").replace(/([^\s.!?])[ \t]+(?=не\s+является\s+лекарств)/giu, (m, ch, off, str) =>
      /(?:добавк\p{L}*\s+к\s+пище|бад|продукт\p{L}*)$/iu.test(str.slice(Math.max(0, off - 40), off + 1)) && /^н/.test(str.slice(off + m.length)) ? m : `${ch}\n`);
    const out = [];
    let from = 0;
    const re = /[.!?]+(?=[ \t]+[«"(]?[\p{Lu}\d])|\n/gu;
    let m;
    while ((m = re.exec(s))) {
      const end = m.index + (m[0] === "\n" ? 0 : m[0].length), piece = s.slice(from, end);
      if (m[0] !== "\n" && ABBR_END.test(piece.trimEnd())) continue;
      if (piece.trim()) out.push(piece.trim());
      from = m.index + m[0].length;
    }
    if (s.slice(from).trim()) out.push(s.slice(from).trim());
    return out.map((x) => x.replace(/\s+/g, " ")).filter((x) => /[\p{L}\d]/u.test(x));
  }

  // отдельные фразы (не часть раздела): «Не является лекарственным средством», «Содержит …», «Произведено по ТУ …»
  const STANDALONE = /^(?:не\s+является\s+лекарств|содержит\s|может\s+содержать|(?:продукция|продукт|бад|добавка)(?![\p{L}])[^.]{0,60}(?:in[\s-]*bulk|розничн)|в\s+упаковке\s+[«"]?in[\s-]*bulk|не\s+подлежит\s+розничн|(?:произведен|изготовлен|выпускается|вырабатывается)\p{L}*\s+(?:в\s+соответствии|по\s+(?:ту|сто|гост|техническ|спецификац)|согласно)|(?:ту|сто|гост)\s*(?:р\s*)?\d|(?:согласно|по)\s+(?:ту|сто|гост)(?![\p{L}])|(?:сгр|свидетельство\s+о\s+гос\p{L}*\s+регистрации)(?![\p{L}])[\s№:]*(?:[A-ZА-ЯЁ]{2}\.|№))/iu;
  const NOT_MED = /не\s+является\s+лекарств/iu;
  const IMPLICIT = [["storage", /^хранить\s/iu], ["sale", /^места\s+реализации\s+определя/iu]];
  const TITLE = /^[«"]?(?:биологически\s+активн\p{L}*\s+добавк|бад\s+к\s+пище(?![\p{L}]))/iu;
  // название организации, адрес — сведения об изготовителе, а не фраза этикетки
  const ORGISH = /(?:^|[\s,(«"])(?:ООО|ОАО|ЗАО|ПАО|АО|ИП|ТОО|ОсОО|ОДО|ЧУП|СООО|ИООО|LLC|Ltd|Inc|GmbH|AG|S\.?A\.?|A\.?S\.?|AS|S\.?r\.?l\.?|B\.?V\.?|Co\.)(?=[\s,.«"»]|$)|Общество\s+с\s+ограниченной|[Аа]кционерное\s+общество|(?:^|\D)\d{6}(?:\D|$)|(?:^|\s)(?:ул\.|пр-кт|просп\.|г\.\s*[А-ЯЁ])/u;
  // в российских СГР в реестре — только часть этикетки («в соответствии с ТР ТС 022/2011. Рекомендации…»), остальное — в приложении
  const PARTIAL = /^(?:[^.]{0,120}?)?в\s+соответствии\s+с\s+(?:требованиями\s+)?тр\s+тс\s+0\d\d/iu;

  /** Перечень «Состав:» до конца: пустая строка, таблица или сноска, строка после точки с заглавной буквы,
      конец предложения внутри строки («…метилкобаламин). Содержит сахар…»). → { body, tail } */
  const STOP_LINE = /^\s*(?:при\s+употреблени|содержание(?![\p{L}])|состав\s+содержимого|пищевая\s+ценность|энергетическая|в\s+\d|supplement|nutrition|\*)|\||\t/iu;
  function compBody(raw) {
    const lines = String(raw).split("\n"), out = [];
    let tail = "";
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (i > 0) {
        const prev = out[out.length - 1].trim();
        if (!line.trim() || STOP_LINE.test(line) || (/\.$/.test(prev) && /^\s*[А-ЯЁA-Z]/u.test(line))) { tail = lines.slice(i).join("\n"); break; }
      }
      const m = /\.[ \t]+(?=[«"]?[А-ЯЁ][а-яё]{2,})/u.exec(line);
      if (m) { out.push(line.slice(0, m.index)); tail = [line.slice(m.index + 1), ...lines.slice(i + 1)].join("\n"); break; }
      out.push(line);
    }
    return { body: out.join("\n").trim().replace(/[.;,\s]+$/, ""), tail };
  }

  /** Разбор текста (утверждённая этикетка из СГР или этикетка продукта) на разделы, перечни состава и отдельные фразы. */
  function analyze(text) {
    const t = cleanText(text), heads = findHeads(t);
    const segs = heads.map((h, i) => ({ ...h, end: i + 1 < heads.length ? heads[i + 1].start : t.length }));
    // адрес после изготовителя или организации для претензий — продолжение того же раздела
    for (let i = segs.length - 1; i > 0; i--)
      if ((segs[i].kind === "other" || segs[i].kind === "generic") && ADDR_RE.test(segs[i].headText) && segs[i - 1].kind === "org") {
        segs[i - 1].end = segs[i].end;
        segs.splice(i, 1);
      }
    const byKey = {}, comps = [], phrases = [];
    const put = (k, ss, g) => {
      if (!ss.length) return;
      const x = byKey[k] || (byKey[k] = { value: "", sents: [], head: g ? g.headText : null, ranges: [], ...(g ? {} : { implicit: true }) });
      x.sents.push(...ss);
      x.value = x.sents.join(" ");
      if (g) x.ranges.push([g.valStart, g.end]);
    };
    // фраза без заголовка, которая относится к разделу: «Хранить в сухом … месте», «Места реализации определяются …»
    const implicit = (s) => (IMPLICIT.find(([, re]) => re.test(s)) || [])[0];
    const loose = (ss) => {
      for (const s of ss) {
        if (!NOT_MED.test(s) && (ORGISH.test(s) || TITLE.test(s) || PARTIAL.test(s))) continue;
        const k = implicit(s);
        if (k) put(k, [s], null);
        else if (words(s).length >= 2) phrases.push(s);
      }
    };
    loose(sentences(t.slice(0, segs.length ? segs[0].start : t.length)));
    let prevComp = false;
    for (const g of segs) {
      const raw = t.slice(g.valStart, g.end);
      if (g.kind === "comp" || g.kind === "more") {
        const { body, tail } = compBody(raw);
        if (g.kind === "more" && prevComp && comps.length) comps[comps.length - 1] += "; " + body;
        else if (body) comps.push(body);
        prevComp = !tail.trim();
        loose(sentences(tail));
        continue;
      }
      prevComp = false;
      const ss = sentences(raw);
      if (g.kind === "other" || g.kind === "generic") { loose(ss.slice(1).filter((s) => STANDALONE.test(s) || NOT_MED.test(s) || implicit(s))); continue; }
      // раздел — до первой отдельной фразы, сведений об организации или фразы другого раздела
      const cut = ss.findIndex((s, i) => i > 0 && (STANDALONE.test(s) || NOT_MED.test(s) || TITLE.test(s) || (g.kind !== "org" && ORGISH.test(s)) ||
        (implicit(s) && !g.keys.includes(implicit(s)))));
      const keep = cut < 0 ? ss : ss.slice(0, cut);
      for (const k of g.keys) put(k, keep, g);
      if (cut >= 0) loose(ss.slice(cut));
    }
    return { text: t, byKey, comps, phrases, segs, partial: PARTIAL.test(t.trim()) };
  }

  /** Текст перечня «Состав: …» (первый, если их несколько). */
  const compositionText = (text) => analyze(text).comps[0] || "";
  /** Значение раздела по заголовку (или null). */
  const sectionValue = (text, sec) => { const x = analyze(text).byKey[sec.key]; return x ? x.value.replace(/[;,]$/, "") : null; };
  /** Поле «Область применения» записи реестра: без «(далее согласно приложению)»; в поле бывает и другое («УСЛОВИЯ РЕАЛИЗАЦИИ: …»). */
  function cleanUseArea(s) {
    const a = cleanText(s).replace(/^\s*област\p{L}*\s+применения\s*[:–—-]?\s*/iu, "")
      .replace(/\(?\s*далее\s+(?:согласно|по)\s+приложени\p{L}*\s*\)?\.?/giu, "").replace(/\s+/g, " ").trim().replace(/[.,;\s]+$/, "");
    return words(a).length >= 3 && /биологическ|бад|источник|в\s+качестве|для\s/iu.test(a) && !/^[А-ЯЁ ]{6,}:/u.test(a) ? a : null;
  }

  // отрицание: одно слово меняет смысл фразы на обратный
  const NEG = /^(?:не|нет|ни|без)$/iu;
  const negIn = (t) => /(?:^|[^\p{L}])(?:не|нет|ни|без)(?![\p{L}])/iu.test(t);
  /** Слова с позициями в исходной строке — для подсветки расхождений. */
  function tokens(s) {
    const out = [];
    for (const m of String(s).matchAll(/[^\s,;:()«»"“”„]+/gu)) { const k = wordKey(m[0]); if (k) out.push({ k, i: m.index, w: m[0] }); }
    return out;
  }
  /** Пословное сравнение (LCS): части текста СГР, которых нет на этикетке, и лишние на этикетке.
      Части — куски исходного текста (со знаками препинания внутри), а не склеенные слова. */
  function wordDiff(a, b) {
    const A = tokens(a), B = tokens(b), n = A.length, m = B.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
      dp[i][j] = A[i].k === B[j].k ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    const ops = [];
    let i = 0, j = 0;
    const push = (t, src, tok) => {
      const last = ops[ops.length - 1], end = tok.i + tok.w.length;
      if (last && last.t === t) { last.end = end; last.text = src.slice(last.start, end); }
      else ops.push({ t, start: tok.i, end, text: tok.w });
    };
    while (i < n || j < m) {
      if (i < n && j < m && A[i].k === B[j].k) { push("same", a, A[i]); i++; j++; }
      else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) { push("ins", b, B[j]); j++; }
      else { push("del", a, A[i]); i++; }
    }
    return { ops: ops.map(({ t, text }) => ({ t, text })), sim: n + m ? (2 * dp[0][0]) / (n + m) : 1 };
  }
  /** Где в тексте этикетки фраза: окно с наибольшим числом общих слов по порядку (LCS). keys — ключи слов этикетки.
      → { sim: доля слов фразы, from, to: первое и последнее совпавшее слово }. */
  function locate(P, keys, lo = 0, hi = keys.length) {
    const n = P.length;
    if (!n || hi <= lo) return { sim: 0 };
    const W = Math.min(hi - lo, Math.ceil(n * 1.5) + 3);
    const need = new Map();
    for (const k of P) need.set(k, (need.get(k) || 0) + 1);
    const have = new Map(), cand = [];
    let common = 0;
    const move = (k, d) => {
      const c = have.get(k) || 0, nd = need.get(k) || 0;
      if (d > 0 ? c < nd : c <= nd) common += d;
      have.set(k, c + d);
    };
    for (let j = lo; j < hi; j++) {
      move(keys[j], 1);
      if (j - lo >= W) move(keys[j - W], -1);
      if (common) cand.push([common, Math.max(lo, j - W + 1)]);
    }
    cand.sort((a, b) => b[0] - a[0]);
    let best = { sim: 0 };
    const seen = new Set();
    for (const [, s] of cand) {
      if (seen.size >= 6) break;
      if (seen.has(s)) continue;
      seen.add(s);
      const e = Math.min(hi, s + W), m = e - s;
      const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
      for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
        dp[i][j] = P[i] === keys[s + j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      const L = dp[0][0];
      if (L / n <= best.sim) continue;
      let i = 0, j = 0, from = -1, to = -1;
      while (i < n && j < m) {
        if (P[i] === keys[s + j]) { if (from < 0) from = s + j; to = s + j; i++; j++; }
        else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
        else j++;
      }
      // самое короткое окно с тем же совпадением: фраза на этикетке бывает повторена,
      // и первое слово могло «зацепиться» за предыдущий повтор — тогда в окно попадает лишний текст
      const lcs = (a, b) => {
        let prev = new Uint16Array(b - a + 2), cur = new Uint16Array(b - a + 2);
        for (let x = 0; x < n; x++) {
          for (let y = 0; y <= b - a; y++) cur[y + 1] = P[x] === keys[a + y] ? prev[y] + 1 : Math.max(prev[y + 1], cur[y]);
          [prev, cur] = [cur, prev];
        }
        return prev[b - a + 1];
      };
      let a = from, b = to;
      while (a < b) { const mid = (a + b + 1) >> 1; if (lcs(mid, to) === L) a = mid; else b = mid - 1; }
      from = a; b = to;
      while (a < b) { const mid = (a + b) >> 1; if (lcs(from, mid) === L) b = mid; else a = mid + 1; }
      to = b;
      // одиночные совпадения на краю, далеко от остальных («…витаминов B12. Состав: инозит; …; глутатион») — не часть фразы
      const m2 = to - from + 1, dp2 = Array.from({ length: n + 1 }, () => new Uint16Array(m2 + 1));
      for (let x = n - 1; x >= 0; x--) for (let y = m2 - 1; y >= 0; y--)
        dp2[x][y] = P[x] === keys[from + y] ? dp2[x + 1][y + 1] + 1 : Math.max(dp2[x + 1][y], dp2[x][y + 1]);
      const pos = [];
      for (let x = 0, y = 0; x < n && y < m2;) {
        if (P[x] === keys[from + y]) { pos.push(from + y); x++; y++; }
        else if (dp2[x + 1][y] >= dp2[x][y + 1]) x++;
        else y++;
      }
      const cl = [];
      for (const q of pos) { const c = cl[cl.length - 1]; if (c && q - c[c.length - 1] - 1 <= 3) c.push(q); else cl.push([q]); }
      const far = (gap, cnt) => gap > 3 && gap > 2 * cnt;
      for (;;) {
        if (cl.length < 2) break;
        if (far(cl[1][0] - cl[0][cl[0].length - 1] - 1, cl[0].length)) cl.shift();
        else if (far(cl[cl.length - 1][0] - cl[cl.length - 2][cl[cl.length - 2].length - 1] - 1, cl[cl.length - 1].length)) cl.pop();
        else break;
      }
      const kept = cl.reduce((acc, c) => acc + c.length, 0);
      best = kept ? { sim: kept / n, from: cl[0][0], to: cl[cl.length - 1][cl[cl.length - 1].length - 1] } : { sim: 0 };
      if (best.sim === 1) break;
    }
    return best;
  }
  /** Есть ли фраза на этикетке: доля её слов в лучшем месте текста. */
  /** Насколько фраза СГР есть на этикетке; пропущенное или добавленное отрицание — фразы нет (смысл обратный). */
  const phraseFound = (phrase, labelKeys, idx, text) => {
    const T = tokens(phrase), P = T.map((t) => t.k);
    if (!P.length) return 1;
    const l = locate(P, labelKeys);
    if (l.sim > 0 && idx && text) {
      const pre = idx[l.from - 1];
      const window = text.slice((pre && NEG.test(pre.w) && !/[.!?;:\n]/.test(text.slice(pre.i + pre.w.length, idx[l.from].i)) ? pre : idx[l.from]).i,
        idx[l.to].i + idx[l.to].w.length);
      if (wordDiff(phrase, window).ops.some((o) => o.t !== "same" && negIn(o.text))) return Math.min(l.sim, 0.5);
    }
    return l.sim;
  };

  /** Срок годности в месяцах: «3 года», «24 месяца», «18 мес.». */
  function months(s) {
    const m = /(\d+(?:[.,]\d+)?)\s*(год|года|лет|мес)/iu.exec(String(s || ""));
    if (!m) return null;
    const v = parseFloat(m[1].replace(",", "."));
    return /^мес/i.test(m[2]) ? v : v * 12;
  }
  /** Срок годности на этикетке: из раздела или по датам изготовления и «годен до». */
  function shelfOf(A) {
    const text = A.text, v = A.byKey.shelf ? A.byKey.shelf.value : null;
    if (v && months(v) != null) return { months: months(v), text: v };
    const d = (re) => { const m = re.exec(text); return m ? { y: +m[3] < 100 ? 2000 + +m[3] : +m[3], m: +m[2], d: +m[1], raw: m[0] } : null; };
    const made = d(/дата\s+(?:изготовления|производства)[^\d\n]{0,20}(\d{1,2})[./](\d{1,2})[./](\d{2,4})/iu);
    const until = d(/(?:годен\s+до|употребить\s+до|срок\s+годности\s+до)[^\d\n]{0,20}(\d{1,2})[./](\d{1,2})[./](\d{2,4})/iu);
    if (made && until) return { months: (until.y - made.y) * 12 + (until.m - made.m) + (until.d - made.d) / 30, text: `${made.raw.replace(/\s+/g, " ")}; ${until.raw.replace(/\s+/g, " ")}`, byDates: true };
    if (v) return { months: null, text: v };
    return /срок\s+годности/i.test(text) ? { months: null, text: "указан отдельно (см. упаковку)" } : null;
  }
  const labelShelf = (text) => shelfOf(analyze(text));

  /** Ключ организации: название в кавычках («МОСКВАВИТА») или начало до запятой. */
  function orgName(v) {
    const m = /«([^»]{2,80})»|"([^"]{2,80})"/.exec(v || "");
    if (m) return (m[1] || m[2]).trim();
    const w = String(v || "").split(/[,;]/)[0].trim();
    return w.slice(0, 60);
  }
  const LEGAL_W = /^(ооо|оао|зао|пао|ао|ип|тоо|осоо|llc|ltd|inc|co|corp|gmbh|ag|sa|as|srl|bv|plc|limited|company|san|tic|ve|общество|ограниченной|ответственностью)$/;
  // значимые слова названия организации; короткие («ССП», «ВТФ») — если других нет
  const orgWords = (v) => {
    const ws = words(orgName(v)).filter((w) => !LEGAL_W.test(w)), long = ws.filter((w) => w.length >= 4);
    return long.length ? long : ws.filter((w) => w.length >= 2);
  };

  /** Разделы СГР ↔ этикетка: каждое предложение раздела СГР ищется в том же разделе этикетки,
      а если там его нет — во всём тексте этикетки (раздел мог быть озаглавлен иначе или без заголовка). */
  function compareSections(D, L) {
    const idx = tokens(L.text), keys = idx.map((x) => x.k);
    const span = (ranges) => {
      const out = [];
      for (const [a, b] of ranges || []) {
        const lo = idx.findIndex((x) => x.i + x.w.length > a), hi = idx.findIndex((x) => x.i >= b);
        if (lo >= 0) out.push([lo, hi < 0 ? idx.length : hi]);
      }
      return out;
    };
    const out = [];
    for (const sec of SECTIONS) {
      const s = D.byKey[sec.key];
      if (!s || !s.value) continue;
      const sgr = s.value.replace(/[;,]$/, "");
      const lab = L.byKey[sec.key] ? L.byKey[sec.key].value.replace(/[;,]$/, "") : null;
      const row = { key: sec.key, title: sec.title, sgr, label: lab, weight: sec.weight || 1, level: sec.level || "warning", ...(s.source ? { source: s.source } : {}) };
      out.push(row);
      if (sec.key === "shelf" && months(sgr) != null) {
        const want = months(sgr), have = shelfOf(L);
        row.label = have ? have.text : null;
        if (!have) Object.assign(row, { status: "missing", sim: 0 });
        else if (have.months != null) {
          // по датам на этикетке месяц может не сойтись из-за округления; число, написанное прямо, — должно совпасть
          const ok = have.byDates ? Math.abs(want - have.months) <= 1 : want === have.months;
          Object.assign(row, { status: ok ? "same" : "differs", sim: ok ? 1 : 0.3, byDates: have.byDates });
        } else Object.assign(row, { status: "manual", sim: 0.8 });
        continue;
      }
      if (sec.org) {
        // организация: совпадает ли название (адрес записывают по-разному)
        // та же организация — если на этикетке есть почти все значимые слова названия (одно общее слово —
        // «Альфа Фарма» и «Альфа Косметик» — не та же организация)
        const want = orgWords(sgr), inLabel = words(lab || ""), need = Math.ceil(want.length * 2 / 3);
        const found = want.length && want.filter((w) => inLabel.includes(w)).length >= need,
          anywhere = want.length && want.filter((w) => keys.includes(w)).length >= need;
        if (!lab && !anywhere) Object.assign(row, { status: "missing", sim: 0 });
        else {
          const d = lab ? wordDiff(sgr, lab) : null;
          row.diff = d ? d.ops : null;
          // весь текст СГР есть на этикетке (дополнительные сведения — телефон, сайт, повтор — не отличие)
          if (d && d.ops.every((o) => o.t !== "del")) Object.assign(row, { status: "same", sim: 1 });
          else if (found || (!lab && anywhere)) Object.assign(row, { status: "close", sim: 0.9, sameOrg: true, ...(lab ? {} : { label: "указан в тексте этикетки без этого заголовка" }) });
          else Object.assign(row, { status: "differs", sim: d ? Math.min(d.sim, 0.5) : 0.3 });
        }
        continue;
      }
      const ranges = span(L.byKey[sec.key] && L.byKey[sec.key].ranges);
      let tot = 0, got = 0, exact = true;
      const ops = [];
      for (const sent of s.sents || sentences(sgr)) {
        const P = tokens(sent).map((x) => x.k);
        if (!P.length) continue;
        let loc = { sim: 0 };
        for (const [lo, hi] of ranges) { const l = locate(P, keys, lo, hi); if (l.sim > loc.sim) loc = l; }
        if (loc.sim < 0.85 && P.length >= 3) { const w = locate(P, keys); if (w.sim > loc.sim) loc = w; }
        tot += P.length; got += loc.sim * P.length;
        if (loc.sim > 0) {
          // «не», «нет», «без» прямо перед найденной фразой (окно начинается с первого совпавшего слова — его не видно)
          const pre = idx[loc.from - 1];
          if (pre && NEG.test(pre.w) && !NEG.test(tokens(sent)[0].w) && !/[.!?;:\n]/.test(L.text.slice(pre.i + pre.w.length, idx[loc.from].i))) {
            ops.push({ t: "ins", text: pre.w }); exact = false;
          }
          const d = wordDiff(sent, L.text.slice(idx[loc.from].i, idx[loc.to].i + idx[loc.to].w.length));
          ops.push(...d.ops);
          if (d.ops.some((o) => o.t !== "same")) exact = false;
        } else { ops.push({ t: "del", text: sent }); exact = false; }
      }
      const sim = tot ? got / tot : 1;
      row.diff = ops;
      if (!lab && sim >= 0.5) row.label = "текст найден на этикетке без этого заголовка";
      // добавлено или пропущено отрицание — смысл обратный, даже если остальные слова совпали
      const neg = ops.filter((o) => o.t !== "same" && negIn(o.text));
      if (neg.length) row.negation = neg.map((o) => `${o.t === "ins" ? "на этикетке лишнее" : "на этикетке нет"} «${o.text.trim()}»`);
      Object.assign(row, exact ? { status: "same", sim: 1 } : !lab && sim < 0.5 ? { status: "missing", sim: 0 }
        : neg.length ? { status: "differs", sim: Math.min(sim, 0.5) } : { status: sim >= 0.9 ? "close" : "differs", sim });
    }
    return out;
  }
  /** Фразы утверждённой этикетки вне разделов («Содержит сахар и подсластитель.», «Не является лекарственным средством.»). */
  const statements = (doc) => analyze(doc).phrases;

  // ---------- компоненты: сопоставление ------------------------------------------------------
  function prepare(items, ctx) {
    const units = [];
    let top = 0;
    const walk = (list, parent, root) => {
      for (const it of list) {
        const t = root == null ? top++ : root;
        const forms = [];
        for (const n of it.names) {
          forms.push({ n });
          // «E330» — название добавки по ТР ТС 029/2012 («Лимонная кислота»); «Лецитины, фосфатиды» — оба варианта
          const e = /^[EЕ]\s?-?(\d{3,4})([a-z]*|[ivx]*)$/iu.exec(n.trim());
          const a = e && ctx.additiveName ? ctx.additiveName(`E${e[1]}${e[2].toLowerCase()}`) || ctx.additiveName(`E${e[1]}`) : null;
          if (a) for (const part of a.split(/[,(:;]/)) if (/\p{L}{3}/u.test(part)) forms.push({ n: part.trim(), code: n.trim() });
        }
        const norm = forms.map(({ n, code }) => { const w = words(fold(n)); return { compact: w.join(""), sorted: [...w].sort().join(" "), tokens: w, name: code || n,
          code: !!code, own: words(n).join(""), ownSorted: words(n).sort().join("") }; })
          .filter((n) => n.compact);
        let nid = null, salt = null, nut = null;
        if (ctx.engine && !it.fn) for (const n of it.names) { const x = ctx.engine.findNutrient(n); if (x) { nid = x.id; nut = x; break; } }
        // химическая форма («магния цитрат») — разные формы одного вещества не взаимозаменяемы
        if (nid && ctx.engine.saltOf) salt = ctx.engine.saltOf(it.names.join(" "));
        const u = { raw: it.raw, names: it.names, fn: it.fn ? fnCanon(it.fn) : null, fnRaw: it.fn, norm, nid, nut, salt, amount: it.amount || null,
          parent, top: t, pos: units.length, kids: [] };
        units.push(u);
        if (parent) parent.kids.push(u);
        if (it.children.length) walk(it.children, u, t);
      }
    };
    walk(items, null, null);
    return units;
  }
  const isSubset = (a, b) => a.length < b.length && a.some((w) => w.length >= 4) && a.every((w) => b.includes(w));
  /** Насколько два компонента — одно и то же: same (дословно), wording (другая запись того же вещества),
      spelling (опечатка/другое написание), partial (название короче или длиннее). */
  function pairScore(a, b) {
    let best = { score: 0 };
    a.norm.forEach((x, i) => b.norm.forEach((y, j) => {
      const viaAlias = i > 0 || j > 0;
      let r = null;
      // синоним («сукроза» — «сахароза») — то же вещество, но записано иначе, чем в СГР
      const syn = x.own !== y.own && x.ownSorted !== y.ownSorted;
      if (x.compact === y.compact || x.sorted === y.sorted) r = { score: viaAlias || syn ? 0.95 : 1, kind: viaAlias || syn ? "wording" : "same" };
      else {
        const q = Math.min(x.compact.length, y.compact.length) >= 5 ? ratio(x.compact, y.compact) : 0;
        const d = q ? lev(x.compact, y.compact) : 99, len = Math.min(x.compact.length, y.compact.length);
        // опечатка: похоже на 85% и больше или одна-две буквы в длинном слове («инозиг» — «инозит»)
        if (q >= 0.85 || (d <= 1 && len >= 5) || (d <= 2 && len >= 9)) r = { score: 0.8 * Math.max(q, 0.8), kind: "spelling" };
        else if (isSubset(x.tokens, y.tokens)) r = { score: 0.7, kind: "partial", longer: "label" };
        else if (isSubset(y.tokens, x.tokens)) r = { score: 0.7, kind: "partial", longer: "sgr" };
      }
      // по индексу E — то же вещество, записанное иначе
      if (r && (x.code || y.code) && x.code !== y.code) r = { score: Math.max(r.score, 0.9) * 0.97, kind: "wording" };
      if (r && r.score > best.score) best = { ...r, sf: x.name, lf: y.name };
    }));
    // запись «инозит» против «инозит (мио-инозитол)»: то же вещество, но без уточнения в скобках
    if (best.kind === "same" && a.norm.length !== b.norm.length) best = { ...best, score: 0.97, kind: "wording" };
    if (best.score < 0.5 && a.nid && a.nid === b.nid && !a.fn && !b.fn) best = { score: 0.5, kind: "wording", byId: true };
    // одно вещество, но другая соль («магния цитрат» — «магния оксид», «…лактат» — «…малат»): не другая запись, а другая форма
    if (a.nid && a.nid === b.nid && a.salt && b.salt && a.salt !== b.salt) best = { score: 0.4, kind: "form" };
    return best;
  }
  const W = { same: 1, wording: 0.9, covered: 0.9, spelling: 0.8, partial: 0.75, form: 0.3, missing: 0 };

  /** Длиннейшая неубывающая подпоследовательность: какие компоненты стоят «на своих местах». */
  function lisKeep(seq) {
    const n = seq.length, len = Array(n).fill(1), prev = Array(n).fill(-1);
    for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) if (seq[j] <= seq[i] && len[j] + 1 > len[i]) { len[i] = len[j] + 1; prev[i] = j; }
    let k = len.indexOf(Math.max(0, ...len));
    const keep = new Set();
    while (k >= 0) { keep.add(k); k = prev[k]; }
    return keep;
  }
  const disp = (u) => u.fn && !new RegExp(u.fn.split(" ")[0].slice(0, 6), "i").test(u.raw) ? `${u.raw} (${u.fn})` : u.raw;
  const nameOf = (u) => u.names[0];
  const short = (s, n = 90) => (s.length > n ? s.slice(0, n - 1).trim() + "…" : s);

  function compareComposition(sgrText, labText, ctx) {
    const S = prepare(parseList(sgrText), ctx), L = prepare(parseList(labText), ctx);
    if (!S.length || !L.length) return null;
    const pairs = [];
    for (const a of S) for (const b of L) {
      const p = pairScore(a, b);
      if (p.score > 0) pairs.push({ a, b, ...p, near: Math.abs(a.pos / S.length - b.pos / L.length) });
    }
    pairs.sort((x, y) => y.score - x.score || x.near - y.near);
    const mS = new Map(), mL = new Map();
    for (const p of pairs) if (!mS.has(p.a) && !mL.has(p.b)) { mS.set(p.a, p); mL.set(p.b, p); }

    const rows = [], counts = { same: 0, wording: 0, covered: 0, spelling: 0, partial: 0, form: 0, missing: 0, extra: 0, fn: 0, amount: 0 };
    let sum = 0;
    const anyKid = (u, m) => u.kids.some((k) => m.has(k) || anyKid(k, m));
    for (const a of S) {
      const p = mS.get(a);
      let status = p ? p.kind : anyKid(a, mS) ? "covered" : "missing";
      const row = { depth: a.parent ? (a.parent.parent ? 2 : 1) : 0, sgr: disp(a), sgrName: nameOf(a), label: p ? disp(p.b) : null,
        labelName: p ? nameOf(p.b) : null, status, nid: a.nid, top: a.top };
      if (p && p.kind === "partial") row.longer = p.longer;
      if (p && p.sf) { row.sgrMatch = p.sf; row.labelMatch = p.lf; }
      let w = W[status];
      if (p) {
        const fa = a.fn, fb = p.b.fn;
        if (fa && fb && fa !== fb) { row.fn = { sgr: fa, label: fb }; w -= 0.1; counts.fn++; }
        else if (fa && !fb) { row.fn = { sgr: fa, label: null }; w -= 0.1; counts.fn++; }
        // количество из СГР должно быть и на этикетке, то же самое: в перечне — рядом с компонентом, иначе где-нибудь в тексте
        // (таблица содержания); другой знак, другая величина или единица, которую не перевести, — отличие
        const n = a.nut || p.b.nut;
        if (a.amount && (p.b.amount ? amountDiffers(a.amount, p.b.amount, n) : !amountInText(a.amount, ctx.labelAll, n))) {
          row.amount = { sgr: fmtAmount(a.amount), label: p.b.amount ? fmtAmount(p.b.amount) : null };
          // единицы разного рода (мкг и МЕ без пересчёта): равенство не доказано
          if (p.b.amount && a.amount.u !== p.b.amount.u && (toMg(a.amount, n) == null || toMg(p.b.amount, n) == null)) row.amount.units = true;
          w -= 0.5; counts.amount++;
        } else if (!a.amount && p.b.amount && p.b.amount.v < 0) {
          row.amount = { sgr: null, label: fmtAmount(p.b.amount) }; w -= 0.5; counts.amount++;
        }
      }
      counts[status]++;
      sum += Math.max(0, w);
      row.unit = a;
      rows.push(row);
    }
    const extras = L.filter((b) => !mL.has(b) && !anyKid(b, mL));
    for (const b of extras) { rows.push({ depth: 0, sgr: null, label: disp(b), labelName: nameOf(b), status: "extra", nid: b.nid, unit: b }); counts.extra++; }
    const score = sum / (S.length + extras.length);

    // порядок: компоненты верхнего уровня в порядке СГР → где они на этикетке
    const tops = S.filter((u) => !u.parent);
    const place = (u) => {
      const p = mS.get(u);
      if (p) return p.b.top;
      const kids = []; const walk = (x) => x.kids.forEach((k) => { if (mS.has(k)) kids.push(mS.get(k).b.top); walk(k); });
      walk(u);
      return kids.length ? Math.min(...kids) : null;
    };
    const placed = tops.map((u, i) => ({ u, i, at: place(u) })).filter((x) => x.at != null);
    const keep = lisKeep(placed.map((x) => x.at));
    const labTops = [...new Set(L.filter((u) => !u.parent).map((u) => u.top))].length;
    const moved = placed.filter((_, k) => !keep.has(k)).map((x) => ({ name: x.u.raw, fn: x.u.fn, sgrPos: x.i + 1, labelPos: x.at + 1, of: tops.length, labelOf: labTops }));
    const order = placed.length ? keep.size / placed.length : 1;

    // сложные компоненты: составляющие на этикетке перечислены отдельно, а не в скобках после названия
    const structure = [];
    for (const u of tops.filter((x) => x.kids.length)) {
      const own = mS.get(u) ? mS.get(u).b : null;
      const kidsAt = [];
      const walk = (x) => x.kids.forEach((k) => { const p = mS.get(k); if (p) kidsAt.push(p.b); walk(k); });
      walk(u);
      const outside = kidsAt.filter((b) => !own || (b.parent ? b.parent.top !== own.top || b.top !== own.top : true));
      if (outside.length) structure.push({ name: nameOf(u), raw: u.raw, items: outside.map((b) => nameOf(b)) });
    }
    return { rows, counts, score, order, moved, structure, sgrCount: S.length, labelCount: L.length };
  }


  // ---------- общий итог ----------------------------------------------------------------------
  const LEVELS = [[0.97, "full", "полностью соответствует"], [0.85, "mostly", "в основном соответствует"], [0.6, "partial", "частично соответствует"], [0, "low", "существенно отличается"]];
  const q = (s) => `«${s}»`;
  const list = (xs, n = 6) => xs.slice(0, n).map(q).join(", ") + (xs.length > n ? ` и ещё ${xs.length - n}` : "");

  /** Сверка этикетки с утверждённой при регистрации (DOC_LABEL).
      ctx: { engine (findNutrient), additiveName (E330 → «Лимонная кислота»), useArea (поле «Область применения» записи) } — все необязательны. */
  function compare(doc, label, ctx = {}) {
    const D = analyze(doc), L = analyze(label);
    // область применения — из отдельного поля записи, если в тексте этикетки СГР её нет
    if (!D.byKey.area && ctx.useArea) { const a = cleanUseArea(ctx.useArea); if (a) D.byKey.area = { value: a, sents: sentences(a), ranges: [], source: "record" }; }
    // состав: в СГР бывает несколько вариантов (вкусы) — сверяем с ближайшим; на этикетке — только перечень «Состав:»
    // (вещества из таблицы содержания — не весь состав: нет вспомогательных компонентов)
    const labComp = L.comps[0] || "";
    let comp = null, sgrComp = D.comps[0] || "";
    const cctx = { ...ctx, labelAll: label };
    if (labComp) for (const c of D.comps) { const r = compareComposition(c, labComp, cctx); if (r && (!comp || r.score > comp.score)) { comp = r; sgrComp = c; } }
    const sections = compareSections(D, L);
    const labelIdx = tokens(L.text), labelKeys = labelIdx.map((t) => t.k);
    const phrases = D.phrases.map((p) => { const f = phraseFound(p, labelKeys, labelIdx, L.text); return { text: p, found: f >= 0.85, sim: f }; });

    // проценты
    const secRows = [...sections.map((s) => ({ w: s.weight, v: s.sim })), ...phrases.map((p) => ({ w: 1, v: p.found ? 1 : 0 }))];
    const secScore = secRows.length ? secRows.reduce((a, r) => a + r.w * r.v, 0) / secRows.reduce((a, r) => a + r.w, 0) : null;
    // в СГР состав есть, а на этикетке перечня нет — состав не совпал (0), а не «не сверялся»
    const compScore = comp ? comp.score : sgrComp && !labComp ? 0 : null;
    const parts = [[compScore, 0.5], [comp && comp.order, 0.15], [secScore, 0.35]].filter(([v]) => v != null);
    const overall = parts.length ? parts.reduce((a, [v, w]) => a + v * w, 0) / parts.reduce((a, [, w]) => a + w, 0) : null;
    const lv = overall == null ? null : LEVELS.find(([min]) => overall >= min - 1e-9);

    // что поправить
    const fixes = [];
    const fix = (level, area, text, insert) => fixes.push({ level, area, text, ...(insert ? { insert } : {}) });
    if (comp) {
      const R = comp.rows;
      const inGroup = (r) => (r.unit.parent ? ` — по СГР входит в ${q(nameOf(r.unit.parent))}` : "");
      const rowOf = new Map(R.map((r) => [r.unit, r]));
      // недостающий сложный компонент — одной строкой со всеми составляющими, без перечисления каждой
      for (const r of R.filter((x) => x.status === "missing" && !(x.unit.parent && rowOf.get(x.unit.parent).status === "missing")))
        fix("warning", "composition", `Добавить в состав ${q(r.sgr)}${inGroup(r)}`, r.unit.fn ? `${r.unit.fn} – ${r.unit.raw.replace(PREFIX, "")}` : r.unit.raw);
      for (const r of R.filter((x) => x.status === "extra"))
        fix("warning", "composition", `${q(r.label)} нет в составе по СГР: уберите или проверьте рецептуру — изменение состава требует нового СГР`);
      for (const r of R.filter((x) => x.status === "spelling"))
        fix("warning", "composition", `Исправить написание: ${q(r.labelMatch || r.labelName)} → ${q(r.sgrMatch || nameOf(r.unit))}`, r.sgrMatch || nameOf(r.unit));
      for (const r of R.filter((x) => x.status === "partial" && x.longer === "sgr"))
        fix("warning", "composition", `Указать полное название, как в СГР: ${q(r.labelMatch || r.labelName)} → ${q(r.sgrMatch || nameOf(r.unit))}`, r.sgrMatch || nameOf(r.unit));
      for (const r of R.filter((x) => x.status === "form"))
        fix("warning", "composition", `${q(r.labelName)} — другая форма вещества: в СГР ${q(r.sgrName)}. Форма должна быть как в СГР — другая форма означает другую рецептуру и требует нового СГР`, r.sgrName);
      for (const r of R.filter((x) => x.amount))
        fix("warning", "composition", !r.amount.sgr ? `Количество ${q(nameOf(r.unit))} на этикетке отрицательное (${r.amount.label}) — проверьте знак`
          : !r.amount.label ? `Количество ${q(nameOf(r.unit))}: в СГР ${r.amount.sgr}, на этикетке не указано — укажите как в СГР`
          : r.amount.units ? `Количество ${q(nameOf(r.unit))}: в СГР ${r.amount.sgr}, на этикетке ${r.amount.label} — другая единица, равенство не подтверждено: укажите как в СГР`
          : `Количество ${q(nameOf(r.unit))}: в СГР ${r.amount.sgr}, на этикетке ${r.amount.label} — укажите как в СГР или проверьте рецептуру`);
      for (const r of R.filter((x) => x.fn))
        fix("warning", "composition", r.fn.label
          ? `${q(nameOf(r.unit))}: функциональный класс по СГР — ${q(r.fn.sgr)}, на этикетке — ${q(r.fn.label)}`
          : `${q(nameOf(r.unit))}: указать функциональный класс, как в СГР — ${q(`${r.fn.sgr} – ${nameOf(r.unit)}`)}`, `${r.fn.sgr} – ${nameOf(r.unit)}`);
      if (comp.moved.length)
        fix("warning", "order", `Порядок компонентов — как в СГР (по убыванию массовой доли): ${comp.moved.map((m) => `${q(m.name)} — ${m.sgrPos}-й по СГР, на этикетке ${m.labelPos}-й`).join("; ")}`);
      for (const s of comp.structure)
        fix("info", "structure", `Составляющие ${q(s.name)} (${list(s.items, 4)}) указать в скобках после него, как в СГР: ${q(short(s.raw, 160))}`);
      for (const r of R.filter((x) => x.status === "partial" && x.longer === "label"))
        fix("info", "composition", `${q(r.labelMatch || r.labelName)} — в СГР ${q(r.sgrMatch || nameOf(r.unit))}: для полного совпадения пишите как в СГР`);
      const worded = R.filter((x) => x.status === "wording");
      if (worded.length)
        fix("info", "composition", `Другая запись того же компонента (${worded.length}): ${worded.slice(0, 3).map((r) => `${q(r.label)} — в СГР ${q(r.sgr)}`).join("; ")}${worded.length > 3 ? ` и ещё ${worded.length - 3}` : ""}. Допустимо, но для полного совпадения используйте запись СГР`);
    } else if (sgrComp && !labComp) fix("warning", "composition", "На этикетке не найден перечень «Состав:» — укажите состав, как в СГР", sgrComp);
    for (const s of sections) {
      const src = s.source === "record" ? " (по полю «Область применения» записи реестра)" : "";
      if (s.status === "missing") fix(s.level, "section", `Добавить раздел ${q(s.title)}${src}: ${q(short(s.sgr, 200))}`, `${s.title}: ${s.sgr}`);
      else if (s.key === "shelf" && s.status === "differs") fix("warning", "section", `Срок годности по СГР — ${q(s.sgr)}, на этикетке — ${s.label}`);
      else if (SECTIONS.find((x) => x.key === s.key).org && s.status !== "same") {
        const a = orgName(s.sgr), b = s.label ? orgName(s.label) : "";
        if (!s.sameOrg) {
          s.note = `в СГР — ${q(a)}, на этикетке — ${q(b)}`;
          fix(s.level, "section", s.key === "claims"
            ? `${s.title}: в СГР — ${q(a)}, на этикетке — ${q(b)}. Если импортёр сменился, это допустимо при достоверных сведениях; иначе укажите как в СГР`
            : `${s.title}: в СГР — ${q(a)}, на этикетке — ${q(b)}. Изготовитель должен совпадать со свидетельством`, `${s.title}: ${s.sgr}`);
        } else {
          s.note = "та же организация, записано иначе";
          fix("info", "section", `${s.title}: та же организация (${q(a)}), но название или адрес записаны иначе, чем в СГР — сверьте`, `${s.title}: ${s.sgr}`);
        }
      }
      else if (s.status === "differs" || s.status === "close") {
        const clip = (o) => o.text.replace(/^[\s.,;:]+|[\s.,;:]+$/g, "");
        const word3 = (x) => /[\p{L}\d]{3,}/u.test(x);              // отдельные предлоги («в», «и») — не повод перечислять
        const del = (s.diff || []).filter((o) => o.t === "del").map(clip).filter(word3), ins = (s.diff || []).filter((o) => o.t === "ins").map(clip).filter(word3);
        const what = [s.negation ? `смысл другой: ${s.negation.join(", ")}` : "", del.length ? `нет ${list(del, 4)}` : "", ins.length ? `лишнее ${list(ins, 4)}` : ""].filter(Boolean).join("; ");
        fix(s.status === "close" ? "info" : s.level, "section", `${s.title}${src}: привести к тексту СГР${what ? ` (${what})` : ""}`, `${s.title}: ${s.sgr}`);
      }
    }
    for (const p of phrases.filter((x) => !x.found)) fix("warning", "phrase", `Добавить фразу, как в СГР: ${q(p.text)}`, p.text);

    // есть обязательное исправление или в реестре только часть этикетки (состав не сверялся) — не «полностью соответствует»
    const partial = D.partial || (!D.comps.length && !D.byKey.form && !D.byKey.area);
    const lvl = lv && lv[1] === "full" && (partial || fixes.some((f) => f.level === "warning")) ? LEVELS[1] : lv;
    return {
      overall, level: lvl && lvl[1], levelText: lvl && lvl[2],
      composition: comp && { ...comp, rows: comp.rows.map(({ unit, ...r }) => r), sgrText: sgrComp, labelText: labComp },
      compositionMissing: !!sgrComp && !labComp, sgrCompositions: D.comps.length,
      // в реестре опубликована только часть утверждённой этикетки (состав и остальное — в приложении к свидетельству)
      partial,
      sections, phrases, sectionScore: secScore, fixes,
    };
  }

  return { compare, analyze, sentences, parseList, compositionText, sectionValue, cleanUseArea, wordDiff, statements, labelShelf, fnCanon, SECTIONS };
});
