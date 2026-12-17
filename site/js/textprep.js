/* Подготовка распознанного текста перед разбором состава.
   1. Скриншоты сайтов и маркетплейсов: блоки «Похожие товары», «Вы смотрели», «Отзывы»… содержат составы ДРУГИХ
      товаров — их нужно убрать, иначе за состав принимается первый попавшийся «Состав:».
   2. Основа дозировки: «Содержание в 2 капсулах», «в суточной дозе», «Serving size: 2 capsules» — количества указаны
      не на одну капсулу; при «по 2 капсулы в день» умножать их ещё раз на 2 нельзя. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.BadTextPrep = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  // заголовок блока сайта, не относящегося к товару (строка целиком или с числом: «Отзывы 125»)
  const NOISE = new RegExp("^\\s*(?:" + [
    "похожие(?: товары)?", "вы (?:недавно )?смотрели", "недавно просмотренные", "с этим товаром (?:часто )?покупают",
    "покупают вместе", "часто покупают вместе", "рекомендуем", "рекомендуем (?:также|посмотреть)", "рекомендации для вас",
    "вам может понравиться", "вам также (?:может понравиться|понравится)", "отзывы(?: покупателей| о товаре)?", "вопросы(?: и ответы| о товаре)?",
    "реклама", "спонсорские товары", "товары (?:партн[её]ров|продавца)", "другие товары(?: продавца| бренда)?", "смотрите также",
    "аналоги", "ещё из категории", "популярное в категории", "similar (?:products|items)", "customers (?:also )?(?:bought|viewed)",
    "you may also like", "frequently bought together", "(?:customer )?reviews", "sponsored(?: products)?", "related products",
    "benzer ürünler", "değerlendirmeler", "yorumlar",
  ].join("|") + ")(?:\\s*[:(]?\\s*\\d[\\d\\s]*\\)?)?\\s*:?\\s*$", "i");
  // заголовок раздела самого товара — на нём блок «шума» заканчивается
  const PRODUCT = /^\s*(?:о товаре|описание|характеристики|информация о товаре|подробнее о товаре|состав|ингредиенты|способ применения|рекомендации по применению|применение|противопоказания|условия хранения|срок годности|изготовитель|производитель|product details|description|ingredients|supplement facts|directions|suggested use|açıklama|içindekiler|kullanım)(?![\p{L}])/iu;

  /** Убрать из текста скриншота блоки сайта с чужими товарами. → { text, removed: [заголовки] } */
  function stripWebNoise(text) {
    const out = [], removed = [];
    let skipping = false;
    for (const line of String(text).split(/\r?\n/)) {
      const t = line.trim();
      if (t.length <= 60 && NOISE.test(t)) { skipping = true; removed.push(t.replace(/\s*:?\s*$/, "")); continue; }
      // конец блока — отдельный заголовок раздела товара («О товаре», «Характеристики»), а не строка «Состав: … 500 мг» чужого товара
      if (skipping && PRODUCT.test(t) && t.replace(/[\s:|]+$/, "").length <= 40 && !/\d/.test(t)) skipping = false;
      if (!skipping) out.push(line);
    }
    return { text: out.join("\n").replace(/\n{3,}/g, "\n\n").trim(), removed };
  }

  const UNIT = "(таблет|капсул|капл|капел|саше|пакет|драже|порци|пастил|мерн|стик|флакон|ампул|tablet|capsule|softgel|serving|scoop|sachet|drop|kaps[üu]l|tablet)";
  // приём объёмом («по 1 мл», «по 0,15 мл») — отдельно от штук: таблица часто «в 1 мл раствора» (аудит 17.12, D01/D02)
  const UNIT_OR_ML = "(мл(?![\\p{L}])|ml(?![\\p{L}])|таблет|капсул|капл|капел|саше|пакет|драже|порци|пастил|мерн|стик|флакон|ампул|tablet|capsule|softgel|serving|scoop|sachet|drop|kaps[üu]l)";
  const unitKind = (u) => (/^(?:мл|ml)$/i.test(u || "") ? "мл" : /^(?:капл|капел|drop)/i.test(u || "") ? "капля" : "шт");

  const NUM = "(\\d+(?:[.,]\\d+)?|½|¼|¾|\\d+\\s*/\\s*\\d+)";
  const FRAC = { "½": 0.5, "¼": 0.25, "¾": 0.75 };
  const toNum = (x) => FRAC[x] ?? (/\//.test(x) ? (([a, b]) => +a / +b)(x.split("/")) : +x.replace(",", "."));
  // «по 1–3 капсулы», «по ½ таблетки», «2 капсулы», «take 2 capsules»; «от 1 до 3 капсул»
  const COUNT_RE = new RegExp(`(?:(по|take|принимать|принимают)\\s+)?(?:от\\s+)?${NUM}(?:\\s*(?:[-–—]|до|to|or|или)\\s*${NUM})?\\s*${UNIT_OR_ML}`, "giu");
  const TIMES_RE = /(\d+)(?:\s*[-–—]\s*(\d+))?\s*(?:раз|раза|times|kez)|(однократно|один раз|once)|(дважды|два раза|twice)|(трижды|три раза|thrice|three times)|(четыре раза|four times)/iu;
  const fmtN = (n) => String(Math.round(n * 100) / 100).replace(".", ",");

  /** Приёмов (единиц) в сутки: «по 2 капсулы 2 раза в день» → 4. Диапазон («по 1–3 капсулы») — наибольшее значение
      (для проверки верхнего допустимого уровня); несколько групп («взрослым по 1, детям по 2») — наибольшая.
      → { n, from, note } или null. */
  function perDay(text) {
    let best = null, cap = null;
    for (const sent of String(text).split(/[.;\n]/)) {
      const s = sent.toLowerCase().replace(/(\d)\s*,\s*(\d)/g, "$1,$2");
      if (!/(в день|в сутки|ежедневно|daily|per day|a day|günde|сутки)/.test(s)) continue;
      const hits = [...s.matchAll(COUNT_RE)].filter((m) => !/(содерж|в\s*$)/u.test(s.slice(Math.max(0, m.index - 12), m.index)));
      // сначала «по N …» / «take N …»; если таких нет — просто «N капсулы … в день»
      const use = hits.some((m) => m[1]) ? hits.filter((m) => m[1]) : hits;
      use.forEach((m, i) => {
        const lo = toNum(m[2]), hi = m[3] != null ? toNum(m[3]) : lo;
        if (!(hi > 0)) return;
        const seg = s.slice(m.index + m[0].length, use[i + 1] ? use[i + 1].index : s.length);
        const k = TIMES_RE.exec(seg) || (i === 0 ? TIMES_RE.exec(s.slice(0, m.index)) : null);
        const kHi = !k ? 1 : k[1] ? +(k[2] || k[1]) : k[3] ? 1 : k[4] ? 2 : k[5] ? 3 : 4;
        const kLo = k && k[1] ? +k[1] : kHi;
        const n = hi * kHi, hit = { n, from: sent.trim(), range: hi !== lo || kHi !== kLo, lo: lo * kLo, unit: unitKind(m[4]) };
        // «не более 4 капсул в сутки» — предел, а не режим приёма: только если режима нет
        if (/(не\s+более|не\s+больше|не\s+превыша\p{L}*|максимум|up to|no more than|max\.?)\s*$/u.test(s.slice(Math.max(0, m.index - 20), m.index))) {
          if (!cap || n > cap.n) cap = { ...hit, cap: true };
          return;
        }
        if (!best || n > best.n) best = { ...hit, groups: !!best || undefined };
        else if (n !== best.n) best.groups = true;
      });
    }
    best = best || cap;
    if (!best) return null;
    const notes = [];
    if (best.cap) notes.push(`режим приёма не указан, есть только предел «не более ${fmtN(best.n)} в сутки» — для проверки взят он`);
    else if (best.range) notes.push(`приём от ${fmtN(best.lo)} до ${fmtN(best.n)} в сутки — для проверки взят наибольший (${fmtN(best.n)})`);
    if (best.groups) notes.push(`для разных групп разный приём — для проверки взят наибольший (${fmtN(best.n)} в сутки)`);
    return { n: best.n, from: best.from, note: notes.join("; "), unit: best.unit };
  }

  // для кого приём: «взрослым», «детям с 4 лет», «детям старше 14 лет, беременным» (аудит 17.12, D05/D06)
  const WHO_CHILD = /(?<![\p{L}])(?:дет\p{L}*|ребен\p{L}*|подрост\p{L}*)(?:[\s,]+\p{L}+){0,3}?[\s,]+(?:с|от|старше)\s*(\d+(?:[.,]\d+)?)\s*(лет|года|год|мес)|(?<![\p{L}])(?:дет\p{L}*|ребен\p{L}*|подрост\p{L}*)/iu;
  const WHO_ADULT = /(?<![\p{L}])(?:взросл\p{L}*|adults?)(?![\p{L}])/iu;
  /** Для кого фрагмент: { kind: "adult" } / { kind: "child", min_age } / null. «Взрослым и детям старше 14 лет» — взрослые. */
  function whoOf(seg) {
    const c = WHO_CHILD.exec(seg), a = WHO_ADULT.test(seg);
    if (a) return { kind: "adult" };
    if (!c) return null;
    const age = c[1] != null ? +c[1].replace(",", ".") / (/^мес/.test(c[2]) ? 12 : 1) : null;
    return age != null && age >= 18 ? { kind: "adult" } : { kind: "child", min_age: age ?? 3, age_assumed: age == null };
  }
  /** Приём по группам: «взрослым по 2 пастилки в день, детям с 4 лет — по 1» → [{who, n, from}, …] (наибольший приём в каждой группе).
      Меньше двух групп — []. */
  function groups(text) {
    const by = new Map();
    // перенос строки внутри фразы («…кормящим женщинам» / «по 1 капсуле в день, взрослым по 2…») — не конец фразы
    for (const sent of String(text).replace(/\s*\n\s*/g, " ").split(/[.;]/)) {
      const s = sent.toLowerCase().replace(/(\d)\s*,\s*(\d)/g, "$1,$2");
      if (!/(в день|в сутки|ежедневно|daily|per day|a day|сутки)/.test(s)) continue;
      const hits = [...s.matchAll(COUNT_RE)].filter((m) => !/(содерж|в\s*$)/u.test(s.slice(Math.max(0, m.index - 12), m.index)));
      const use = hits.some((m) => m[1]) ? hits.filter((m) => m[1]) : hits;
      let who = whoOf(s.slice(0, use[0] ? use[0].index : 0)), prevEnd = 0;
      use.forEach((m, i) => {
        const before = whoOf(s.slice(prevEnd, m.index));
        if (before) who = before;
        prevEnd = m.index + m[0].length;
        if (!who) return;
        if (/(не\s+более|не\s+больше|не\s+превыша\p{L}*|максимум)\s*$/u.test(s.slice(Math.max(0, m.index - 20), m.index))) return;
        const hi = m[3] != null ? toNum(m[3]) : toNum(m[2]);
        if (!(hi > 0)) return;
        const seg = s.slice(prevEnd, use[i + 1] ? use[i + 1].index : s.length);
        const k = TIMES_RE.exec(seg) || (i === 0 ? TIMES_RE.exec(s.slice(0, m.index)) : null);
        const kHi = !k ? 1 : k[1] ? +(k[2] || k[1]) : k[3] ? 1 : k[4] ? 2 : k[5] ? 3 : 4;
        const key = who.kind === "child" ? `child:${who.min_age}` : "adult";
        const n = hi * kHi;
        if (!by.has(key) || by.get(key).n < n) by.set(key, { who, n, unit: unitKind(m[4]), from: sent.trim() });
      });
    }
    const out = [...by.values()];
    return out.length > 1 && out.some((g) => g.who.kind === "child") && new Set(out.map((g) => g.n)).size > 1 ? out : [];
  }

  /** На сколько единиц указаны количества: «Содержание в 2 капсулах» → 2, «в суточной дозе» → daily. */
  function doseBasis(text) {
    const t = String(text);
    // «содержание в суточной дозе», «состав суточной дозы», «amount per daily serving» — но не «не превышать суточную дозу»
    let daily = null;
    for (const d of t.matchAll(/(?:в\s+)?суточн\p{L}+\s+доз\p{L}*|daily (?:dose|serving)/giu)) {
      const before = t.slice(Math.max(0, d.index - 30), d.index);
      if (/(содерж\p{L}*|состав\p{L}*|amount per|per)\s*(?:\S+\s+)?$/iu.test(before) || /^в\s/i.test(d[0])) { daily = d[0]; break; }
    }
    let m = t.match(new RegExp("(?:содержани\\p{L}*|содержится|состав\\s+содержимого|содержимое|в)\\s+(?:в\\s+)?(\\d+)\\s*" + UNIT + "\\p{L}*", "iu"))
      || t.match(new RegExp("serving size\\s*:?\\s*(\\d+)\\s*" + UNIT + "\\p{L}*", "iu"))
      || t.match(new RegExp("(?:per|in)\\s+(\\d+)\\s*" + UNIT + "\\p{L}*", "iu"))
      || t.match(new RegExp("(\\d+)\\s*" + UNIT + "\\p{L}*\\s*(?:içerir|de|da)(?![\\p{L}])", "iu"));
    if (m && +m[1] >= 1) return { n: +m[1], from: m[0].trim() };
    if (daily) return { daily: true, from: daily.trim() };
    return null;
  }

  /** Итог для проверки: приёмов в сутки с учётом основы дозировки. → { perDay, perUnit, note } */
  /** Таблица на объём: «Состав 1 мл раствора», «Содержание в 0,15 мл» → мл; иначе null. */
  function volumeBasis(text) {
    const m = /(?:содержани\p{L}*|содержится|состав\p{L}*|в)\s+(?:в\s+)?(\d+(?:[.,]\d+)?)\s*(?:мл|ml)(?![\p{L}])/iu.exec(String(text));
    return m && +m[1].replace(",", ".") > 0 ? { ml: +m[1].replace(",", "."), from: m[0].trim() } : null;
  }
  /** Сколько мл в одной капле — только если соотношение напечатано на этикетке («1 мл (20 капель)», «20 капель (1 мл)»,
   *  «1 мл = 20 капель»); разные соотношения — null. */
  function mlPerDrop(text) {
    const vals = new Set();
    const t = String(text).replace(/(\d)\s*,\s*(\d)/g, "$1.$2");
    for (const m of t.matchAll(/(\d+(?:\.\d+)?)\s*(?:мл|ml)(?![\p{L}])(?:\s+\p{L}+)?\s*[(=—–]\s*(?:около|примерно|≈|~)?\s*(\d+)\s*(?:капл|капел|drop)/giu)) vals.add(+m[1] / +m[2]);
    for (const m of t.matchAll(/(\d+)\s*(?:капл|капел|drop)\p{L}*\s*[(=—–]\s*(?:около|примерно|≈|~)?\s*(\d+(?:\.\d+)?)\s*(?:мл|ml)(?![\p{L}])/giu)) vals.add(+m[2] / +m[1]);
    const v = [...vals].filter((x) => x > 0);
    return v.length && v.every((x) => Math.abs(x - v[0]) <= 0.02 * v[0]) ? v[0] : null;
  }
  function dosing(text) {
    const r = dosingOne(text);
    const gs = groups(text), g = perDay(text);
    // приём по группам — с тем же пересчётом на основу таблицы, что и наибольший приём
    if (gs.length && g && !r.unverified && r.perUnit && gs.every((x) => x.unit === (g.unit || "шт"))) {
      const k = r.perDay / g.n;
      r.groups = gs.map((x) => ({ ...x.who, units_per_day: x.n * k, ...(k !== 1 ? { units: x.n } : {}), from: x.from }));
    }
    return r;
  }
  function dosingOne(text) {
    const g = perDay(text), b = doseBasis(text), gNote = g && g.note ? `; ${g.note}` : "";
    const vb = volumeBasis(text);
    if (g && vb && g.unit !== "шт") {
      // таблица на объём, приём в мл или каплях: сколько таких объёмов в сутки
      const k = g.unit === "мл" ? 1 : mlPerDrop(text);
      if (k != null) {
        const per = (g.n * k) / vb.ml;
        return { perDay: per, perUnit: true, found: true, from: g.from,
          note: `Количества указаны на ${fmtN(vb.ml)} мл («${vb.from}»); принимается ${fmtN(g.n)} ${g.unit === "мл" ? "мл" : `капель (${fmtN(g.n * k)} мл по соотношению на этикетке)`} в сутки → ${fmtN(per)} × количество на ${fmtN(vb.ml)} мл${gNote}` };
      }
      return { perDay: g.n, perUnit: true, found: true, from: g.from,
        unverified: `приём в каплях, а количества — на ${fmtN(vb.ml)} мл; соотношение капель и мл на этикетке не найдено`,
        note: `Количества указаны на ${fmtN(vb.ml)} мл («${vb.from}»), а приём — ${fmtN(g.n)} капель в сутки: сколько мл в капле, на этикетке не указано — в поле ${fmtN(g.n)}, укажите число вручную${gNote}` };
    }
    if (b && b.daily) return { perDay: 1, perUnit: false, note: `Количества указаны на суточную дозу («${b.from}»)`, from: g && g.from, found: true };
    if (b && b.n > 1) {
      // количества на b.n единиц, принимается g.n единиц в сутки → g.n / b.n таких порций (в т. ч. половина: 1 капсула из 2)
      const per = g ? g.n / b.n : 1;     // 1 капсула из 3 — ровно 1/3 порции: без округления до 0,33
      return { perDay: per, perUnit: true, found: !!g,
        note: `Количества указаны на ${b.n} ед. («${b.from}»)${g ? `; принимается ${fmtN(g.n)} ед. в сутки → ${fmtN(per)} × количество на ${b.n} ед.${gNote}`
          : "; сколько единиц принимается в сутки, в тексте не найдено — принята 1 порция"}`, from: g && g.from };
    }
    if (!g) return { perDay: 1, perUnit: true, note: "Режим приёма в тексте не найден — принят 1 приём в сутки", from: null, found: false };
    return { perDay: g.n, perUnit: true, note: g.note ? g.note[0].toUpperCase() + g.note.slice(1) : "", from: g.from, found: true };
  }

  return { stripWebNoise, perDay, doseBasis, dosing, volumeBasis, mlPerDrop, groups, whoOf };
});
