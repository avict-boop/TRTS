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
    let k = String(w).toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}\p{N}]+/gu, "");
    if (k.length <= 3 || /\d/.test(k)) k = k.replace(/[авекмнорстух]/g, (c) => LOOK[c]);
    return k;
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
    return [{ raw: raw.replace(/\s+/g, " ").replace(/^[\s.,;]+|[\s.,;]+$/g, ""), names: names.filter((n) => /[\p{L}\p{N}]{2}/u.test(n)), fn, children }];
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

  // ---------- блок «Состав:» ----------------------------------------------------------------
  const HEAD_RE = /(?:^|\n|[.!]\s)\s*[сc][оo][сc][тгtr][аa][взbs3](?:\s+[^:\n]{0,40})?\s*:\s*/iu;
  // конец перечня: новый раздел «Заголовок:» (с заглавной буквы), таблица содержания, сноска
  const STOP_HEAD = /^\s*[А-ЯЁA-Z][^:\n|;]{1,80}:/u;
  const STOP_LINE = /^\s*(?:при\s+употреблени|содержание\b|состав\s+содержимого|пищевая\s+ценность|энергетическая|в\s+\d|supplement|nutrition|\*)|\||\t/iu;
  /** Текст перечня «Состав: …» до конца абзаца (точка в конце строки, новый раздел, таблица). */
  function compositionText(text) {
    const t = String(text || ""), m = HEAD_RE.exec(t);
    if (!m) return "";
    const lines = t.slice(m.index + m[0].length).split(/\r?\n/);
    const out = [lines[0]];
    for (let i = 1; i < lines.length; i++) {
      const prev = out[out.length - 1].trim(), line = lines[i];
      if (!line.trim() || STOP_HEAD.test(line) || STOP_LINE.test(line)) break;
      if (/\.$/.test(prev) && /^\s*[А-ЯЁA-Z]/u.test(line)) break;
      out.push(line);
    }
    return out.join("\n").trim().replace(/\.$/, "");
  }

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
        let nid = null;
        if (ctx.engine && !it.fn) for (const n of it.names) { const x = ctx.engine.findNutrient(n); if (x) { nid = x.id; break; } }
        const u = { raw: it.raw, names: it.names, fn: it.fn ? fnCanon(it.fn) : null, fnRaw: it.fn, norm, nid, parent, top: t, pos: units.length, kids: [] };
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
    return best;
  }
  const W = { same: 1, wording: 0.9, covered: 0.9, spelling: 0.8, partial: 0.75, missing: 0 };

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

    const rows = [], counts = { same: 0, wording: 0, covered: 0, spelling: 0, partial: 0, missing: 0, extra: 0, fn: 0 };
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

  // ---------- разделы этикетки ----------------------------------------------------------------
  const SECTIONS = [
    { key: "form", title: "Форма выпуска", re: /форма\s+выпуска/iu },
    { key: "area", title: "Область применения", re: /область\s+применения/iu },
    { key: "recs", title: "Рекомендации по применению", re: /рекомендаци\p{L}*\s+по\s+(?:применению|употреблению)|способ\s+(?:применения|употребления)/iu },
    { key: "duration", title: "Продолжительность приёма", re: /продолжительност\p{L}*\s+(?:при[её]ма|употребления|применения)/iu },
    { key: "contra", title: "Противопоказания", re: /противопоказани\p{L}*/iu },
    { key: "storage", title: "Условия хранения", re: /условия\s+хранения/iu },
    { key: "shelf", title: "Срок годности", re: /срок\s+годности/iu },
    { key: "sale", title: "Условия реализации", re: /условия\s+реализации/iu, weight: 0.5 },
    { key: "maker", title: "Изготовитель", re: /изготовител\p{L}*|производител\p{L}*/iu },
    { key: "claims", title: "Организация, принимающая претензии", re: /(?:организаци\p{L}*[^:\n]{0,40})?принима\p{L}*\s+претензи\p{L}*/iu, weight: 0.5, level: "info" },
  ];
  const ANY_HEAD = new RegExp(`(?:^|\\n|[.!]\\s+)\\s*(?:${SECTIONS.map((s) => s.re.source).join("|")}|[сc][оo][сc][тгtr][аa][взbs3]\\s*:|дата\\s+(?:изготовления|производства)|годен\\s+до|употребить\\s+до|серия|свидетельство|сгр(?![\\p{L}])|при\\s+употреблени)`, "giu");

  /** Значение раздела: после «Заголовок…:» до следующего раздела или пустой строки. */
  function sectionValue(text, sec, stopAtBlank = true) {
    const re = new RegExp(`(?:^|\\n|[.!]\\s+)\\s*(?:${sec.re.source})[^:\\n]{0,80}?:\\s*`, "iu");
    const m = re.exec(text);
    if (!m) return null;
    const from = m.index + m[0].length, rest = text.slice(from);
    ANY_HEAD.lastIndex = 0;
    let end = rest.length, h;
    while ((h = ANY_HEAD.exec(rest))) { if (h.index > 0) { end = h.index; break; } if (h[0].length === 0) ANY_HEAD.lastIndex++; }
    const blank = stopAtBlank ? rest.search(/\n\s*\n/) : -1;
    if (blank >= 0 && blank < end) end = blank;
    return rest.slice(0, Math.min(end, 800)).replace(/\s+/g, " ").trim().replace(/[;,]$/, "");
  }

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
  /** Есть ли фраза на этикетке: лучшее совпадение в окне текста этикетки (доля слов фразы). */
  function phraseFound(phrase, labelKeys) {
    const P = tokens(phrase).map((t) => t.k), n = P.length;
    if (!n) return 1;
    let best = 0;
    for (let s = 0; s < labelKeys.length; s++) {
      if (!P.includes(labelKeys[s])) continue;
      const win = labelKeys.slice(s, s + n * 2);
      const dp = Array.from({ length: n + 1 }, () => new Uint16Array(win.length + 1));
      for (let i = n - 1; i >= 0; i--) for (let j = win.length - 1; j >= 0; j--)
        dp[i][j] = P[i] === win[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      best = Math.max(best, dp[0][0] / n);
      if (best === 1) break;
    }
    return best;
  }
  /** Срок годности в месяцах: «3 года», «24 месяца»; на этикетке — также по датам изготовления и «годен до». */
  function months(s) {
    const m = /(\d+(?:[.,]\d+)?)\s*(год|года|лет|мес)/iu.exec(String(s || ""));
    if (!m) return null;
    const v = parseFloat(m[1].replace(",", "."));
    return /^мес/i.test(m[2]) ? v : v * 12;
  }
  function labelShelf(text) {
    const v = sectionValue(text, SECTIONS.find((x) => x.key === "shelf"));
    if (v && months(v) != null) return { months: months(v), text: v };
    const d = (re) => { const m = re.exec(text); return m ? { y: +m[3] < 100 ? 2000 + +m[3] : +m[3], m: +m[2], d: +m[1], raw: m[0] } : null; };
    const made = d(/дата\s+(?:изготовления|производства)[^\d\n]{0,20}(\d{1,2})[./](\d{1,2})[./](\d{2,4})/iu);
    const until = d(/(?:годен\s+до|употребить\s+до|срок\s+годности\s+до)[^\d\n]{0,20}(\d{1,2})[./](\d{1,2})[./](\d{2,4})/iu);
    if (made && until) return { months: (until.y - made.y) * 12 + (until.m - made.m) + (until.d - made.d) / 30, text: `${made.raw.replace(/\s+/g, " ")}; ${until.raw.replace(/\s+/g, " ")}`, byDates: true };
    if (v) return { months: null, text: v };
    return /срок\s+годности/i.test(text) ? { months: null, text: "указан отдельно (см. упаковку)" } : null;
  }

  function compareSections(doc, label) {
    const out = [];
    for (const sec of SECTIONS) {
      const sgr = sectionValue(doc, sec);
      if (!sgr) continue;
      const row = { key: sec.key, title: sec.title, sgr, weight: sec.weight || 1, level: sec.level || "warning" };
      if (sec.key === "shelf") {
        const want = months(sgr), have = labelShelf(label);
        row.label = have ? have.text : null;
        if (!have) Object.assign(row, { status: "missing", sim: 0 });
        else if (want != null && have.months != null) {
          const ok = Math.abs(want - have.months) <= 1;
          Object.assign(row, { status: ok ? "same" : "differs", sim: ok ? 1 : 0.3, byDates: have.byDates });
        } else Object.assign(row, { status: "manual", sim: 0.8 });
        out.push(row);
        continue;
      }
      // в распознанном тексте абзац бывает разорван пустой строкой — берём вариант, который ближе к СГР
      const cands = [...new Set([sectionValue(label, sec), sectionValue(label, sec, false)].filter(Boolean))];
      const best = cands.map((v) => ({ v, d: wordDiff(sgr, v) })).sort((x, y) => y.d.sim - x.d.sim)[0];
      const lab = best ? best.v : null;
      row.label = lab;
      if (!lab) Object.assign(row, { status: "missing", sim: 0 });
      else {
        const d = best.d;
        row.diff = d.ops;
        row.sim = d.sim;
        row.status = d.ops.every((o) => o.t === "same") ? "same" : d.sim >= 0.9 ? "close" : "differs";
        if (row.status === "same") row.sim = 1;
      }
      out.push(row);
    }
    return out;
  }
  /** Фразы утверждённой этикетки без заголовка («Содержит сахар и подсластитель.»). */
  function statements(doc) {
    const lines = String(doc).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const out = [];
    lines.forEach((l, i) => {
      if (i === 0 && /биологически\s+активн|бад|«/i.test(l)) return;              // первая строка — вид и название продукта
      if (/^[^:]{2,80}:/.test(l) || HEAD_RE.test("\n" + l)) return;                // раздел с заголовком
      for (const s of l.split(/(?<=[.!])\s+(?=[А-ЯЁA-Z])/u)) if (words(s).length >= 2) out.push(s.trim());
    });
    return out;
  }

  /** В тексте реестра «й» иногда записано как «и?» (потерян знак краткости): «Донскои?» → «Донской». */
  const cleanRegistry = (t) => String(t || "").normalize("NFC").replace(/(?<=[а-яё])и\?/giu, "й").replace(/(?<=[а-яё])И\?/gu, "Й");
  /** Ключ организации: название в кавычках («МОСКВАВИТА») или первое слово после формы собственности. */
  function orgName(v) {
    const m = /«([^»]{2,80})»|"([^"]{2,80})"/.exec(v || "");
    if (m) return (m[1] || m[2]).trim();
    const w = String(v || "").split(/[,;]/)[0].trim();
    return w.slice(0, 60);
  }

  // ---------- общий итог ----------------------------------------------------------------------
  const LEVELS = [[0.97, "full", "полностью соответствует"], [0.85, "mostly", "в основном соответствует"], [0.6, "partial", "частично соответствует"], [0, "low", "существенно отличается"]];
  const q = (s) => `«${s}»`;
  const list = (xs, n = 6) => xs.slice(0, n).map(q).join(", ") + (xs.length > n ? ` и ещё ${xs.length - n}` : "");

  /** Сверка этикетки с DOC_LABEL. ctx: { engine (findNutrient), additiveName (E330 → «Лимонная кислота») } — оба необязательны. */
  function compare(doc, label, ctx = {}) {
    doc = cleanRegistry(doc); label = String(label || "").normalize("NFC");
    const sgrComp = compositionText(doc);
    // только перечень «Состав:» с этикетки: вещества из таблицы содержания — не весь состав (нет вспомогательных компонентов)
    const labComp = compositionText(label);
    const comp = sgrComp && labComp ? compareComposition(sgrComp, labComp, ctx) : null;
    const sections = compareSections(doc, label);
    const labelKeys = tokens(label).map((t) => t.k);
    const phrases = statements(doc).map((p) => { const f = phraseFound(p, labelKeys); return { text: p, found: f >= 0.85, sim: f }; });

    // проценты
    const secRows = [...sections.map((s) => ({ w: s.weight, v: s.sim })), ...phrases.map((p) => ({ w: 1, v: p.found ? 1 : 0 }))];
    const secScore = secRows.length ? secRows.reduce((a, r) => a + r.w * r.v, 0) / secRows.reduce((a, r) => a + r.w, 0) : null;
    const parts = [[comp && comp.score, 0.5], [comp && comp.order, 0.15], [secScore, 0.35]].filter(([v]) => v != null);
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
      if (s.status === "missing") fix(s.level, "section", `Добавить раздел ${q(s.title)}: ${q(short(s.sgr, 200))}`, `${s.title}: ${s.sgr}`);
      else if (s.key === "shelf" && s.status === "differs") fix("warning", "section", `Срок годности по СГР — ${q(s.sgr)}, на этикетке — ${s.label}`);
      else if ((s.key === "claims" || s.key === "maker") && s.status !== "same") {
        const a = orgName(s.sgr), b = orgName(s.label);
        const LEGAL = /^(ооо|оао|зао|пао|ао|ип|тоо|llc|ltd|inc|co|corp|gmbh|ag|sa|as|srl|bv|plc|limited|company|san|tic|ve)$/;
        const key = words(a).filter((w) => w.length >= 4 && !LEGAL.test(w)), have = words(s.label);
        if (!key.some((w) => have.includes(w))) {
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
        const del = (s.diff || []).filter((o) => o.t === "del").map((o) => o.text), ins = (s.diff || []).filter((o) => o.t === "ins").map((o) => o.text);
        const what = [del.length ? `нет ${list(del, 4)}` : "", ins.length ? `лишнее ${list(ins, 4)}` : ""].filter(Boolean).join("; ");
        fix(s.status === "close" ? "info" : s.level, "section", `${s.title}: привести к тексту СГР (${what})`, `${s.title}: ${s.sgr}`);
      }
    }
    for (const p of phrases.filter((x) => !x.found)) fix("warning", "phrase", `Добавить фразу, как в СГР: ${q(p.text)}`, p.text);

    return {
      overall, level: lv && lv[1], levelText: lv && lv[2],
      composition: comp && { ...comp, rows: comp.rows.map(({ unit, ...r }) => r), sgrText: sgrComp, labelText: labComp },
      compositionMissing: !!sgrComp && !labComp, sections, phrases, sectionScore: secScore, fixes,
    };
  }

  return { compare, parseList, compositionText, sectionValue, wordDiff, statements, labelShelf, fnCanon, SECTIONS };
});
