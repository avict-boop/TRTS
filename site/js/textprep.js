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

  // ---- единицы приёма: одна таблица для всех форм БАД ----
  // [ключ, вид, начало слова]. «мера» — мл и г; остальное — счётные единицы. Разные ключи не взаимозаменяемы:
  // ложка, нажатие, капля, саше, полоска, мл и г связываются только соотношением, напечатанным на этой же этикетке
  // («1 мерная ложка (5 г)», «1 нажатие (0,15 мл)», «1 мл = 20 капель»). Список основ — и в rules.json
  // (label_check.dose_unit_stems) для Python и движка; совпадение проверяет тест.
  const UNITS = [
    ["мл", "мера", "мл(?![\\p{L}])|ml(?![\\p{L}])|миллилитр"],
    ["г", "мера", "г(?![\\p{L}])|гр(?![\\p{L}])|грамм|g(?![\\p{L}])"],
    ["капля", "шт", "капл|капел|drops?(?![\\p{L}])"],
    ["таблетка", "шт", "таблет|tablet|tabs?(?![\\p{L}])"],
    ["капсула", "шт", "капсул|capsule|softgel|caps(?![\\p{L}])|kaps[üu]l"],
    ["саше", "шт", "саше|пакет|стик|sachet|stick|packet"],
    ["драже", "шт", "драже"],
    ["пастилка", "шт", "пастил|lozenge"],
    ["леденец", "шт", "леден"],
    ["мармеладка", "шт", "мармелад|gumm(?:y|ies)"],
    ["конфета", "шт", "конфет"],
    ["жевательная резинка", "шт", "резинк|gum(?![\\p{L}])"],
    ["батончик", "шт", "батончик"],
    ["полоска", "шт", "полоск|пластинк|strip"],
    ["нажатие", "шт", "нажати|впрыск|распылени|spray|puff|pump"],
    ["ложка", "шт", "ложк|scoop|spoon|мерн"],
    ["порция", "шт", "порци|serving"],
    ["ампула", "шт", "ампул|vial"],
    ["флакон", "шт", "флакон|бутылоч"],
    ["шот", "шт", "шот(?:а|у|ов|е|ы)?(?![\\p{L}])|shot"],
    ["тюбик", "шт", "тюбик"],
    ["гранула", "шт", "гранул"],
    ["шт", "шт", "шт(?![\\p{L}])|штук"],
  ];
  // прилагательное перед единицей: «по 1 жевательной пастилке», «по 1 мерной ложке», «по 2 мягких капсулы»
  const ADJ = "(?:(?:жевательн|мягк|тверд|твёрд|шипуч|растворим|рассасыва|желатинов|растительн|вегетарианск|кишечнорастворим|мерн|чайн|столов|десертн|chewable|soft|effervescent)\\p{L}*\\s+)?";
  const UNIT_ALT = ADJ + "(?:" + UNITS.map((u) => u[2]).join("|") + ")";
  const ADJ_RE = new RegExp("^" + ADJ, "iu");
  const UNIT_RX = UNITS.map(([key, kind, stem]) => [key, kind, new RegExp(`^(?:${stem})`, "iu")]);
  const MEASURE = new Set(UNITS.filter((u) => u[1] === "мера").map((u) => u[0]));
  // штуки («по 2 шт.») — любая счётная единица, кроме капель, нажатий, ложек и порций (они не «штуки»)
  const NOT_PIECE = new Set(["мл", "г", "капля", "нажатие", "ложка", "порция"]);
  /** Слово единицы → ключ: «мерной ложк» → «ложка», «чайной ложк» → «ложка (чайная)», «капсул» → «капсула». */
  function unitKey(u) {
    const t = String(u || "").toLowerCase().replace(/ё/g, "е").trim();
    const adj = ADJ_RE.exec(t), core = adj && adj[0] && UNIT_RX.some(([, , rx]) => rx.test(t.slice(adj[0].length))) ? t.slice(adj[0].length) : t;
    for (const [key, , rx] of UNIT_RX) if (rx.test(core)) {
      const kind = key === "ложка" && adj && /^(чайн|столов|десертн)/.exec(adj[0]);
      return kind ? `ложка (${{ "чайн": "чайная", "столов": "столовая", "десертн": "десертная" }[kind[1]]})` : key;
    }
    return "шт";
  }
  const isPiece = (k) => !NOT_PIECE.has(k) && !/^ложка/.test(k);
  /** Одна и та же единица: одинаковый ключ, или «шт» и штучная форма (таблетка, капсула, пастилка…). */
  const sameUnit = (a, b) => a === b || (a === "шт" && isPiece(b)) || (b === "шт" && isPiece(a));
  const isMeasure = (k) => MEASURE.has(k);
  const unitWord = (k) => (k === "мл" || k === "г" ? k : `«${k}»`);

  const NUM = "(\\d+(?:[.,]\\d+)?|½|¼|¾|\\d+\\s*/\\s*\\d+)";
  const FRAC = { "½": 0.5, "¼": 0.25, "¾": 0.75 };
  const toNum = (x) => FRAC[x] ?? (/\//.test(x) ? (([a, b]) => +a / +b)(x.split("/")) : +x.replace(",", "."));
  // «по 1–3 капсулы», «по ½ таблетки», «2 капсулы», «take 2 capsules»; «от 1 до 3 капсул», «по 1 жевательной пастилке»
  const COUNT_RE = new RegExp(`(?:(по|take|принимать|принимают)\\s+)?(?:от\\s+)?${NUM}(?:\\s*(?:[-–—]|до|to|or|или)\\s*${NUM})?\\s*(${UNIT_ALT})`, "giu");
  const TIMES_RE = /(\d+)(?:\s*[-–—]\s*(\d+))?\s*(?:раз|раза|times|kez)|(однократно|один раз|once)|(дважды|два раза|twice)|(трижды|три раза|thrice|three times)|(четыре раза|four times)/iu;
  // объём или масса воды, сока, молока для растворения («в стакане (200 мл) воды», «100 мл тёплой воды») — не приём;
  // «1 мл жидкости», «5 мл раствора» — сам продукт, это не растворитель
  const SOLVENT_AFTER = /^\s*\)?\s*(?:[\p{L}]+\s+){0,2}?(?:вод[ыуе]|сок|молок|чая|чаю|чай|напит|кефир|йогурт|бульон|water|juice|milk)/iu;
  const SOLVENT_BEFORE = /(?:стакан|чашк|кружк|glass|cup)\p{L}*\s*\(?\s*$/iu;
  // приём не каждый день: доза на день приёма известна, но об этом нужно сказать
  const NOT_DAILY = /через\s+(?:день|\d+\s+дн\p{L}*)|раз\s+в\s+\d+\s+дн\p{L}*|every other day/iu;
  const fmtN = (n) => String(Math.round(n * 100) / 100).replace(".", ",");
  // сокращения единиц с точкой («по 2 шт.», «по 1 табл.», «по 1 ч. л.») — точка не конец фразы
  const ABBR = [[/(?<![\p{L}])ч\.\s*л\.?/giu, "чайной ложке"], [/(?<![\p{L}])ст\.\s*л\.?/giu, "столовой ложке"],
    [/(?<![\p{L}])табл\.(?=\s|$|[,;)])/giu, "таблет"], [/(?<![\p{L}])капс\.(?=\s|$|[,;)])/giu, "капсул"],
    [/(?<![\p{L}])кап\.(?=\s|$|[,;)])/giu, "капель"], [/(?<![\p{L}])шт\.(?=\s|$|[,;)])/giu, "шт"]];
  const expandAbbr = (text) => ABBR.reduce((t, [re, w]) => t.replace(re, w), String(text));

  /** Количества приёма во фразе: «по 1 нажатию на дозатор (0,15 мл)» — одно (объём в скобках — пояснение);
   *  «в стакане (200 мл) воды» — не приём. У каждого совпадения — ключ единицы (m.key). */
  function intakeHits(s) {
    const hits = [];
    for (const m of s.matchAll(COUNT_RE)) {
      if (/(содерж|в\s*$)/u.test(s.slice(Math.max(0, m.index - 12), m.index))) continue;
      if (/(?:не (?:следует |рекомендуется )?(?:принимать|употреблять|применять)|не рекомендуется)\s*$/u.test(s.slice(0, m.index))) continue;
      const key = unitKey(m[4]), end = m.index + m[0].length;
      if (isMeasure(key) && (SOLVENT_AFTER.test(s.slice(end, end + 50)) || SOLVENT_BEFORE.test(s.slice(Math.max(0, m.index - 30), m.index)))) continue;
      const prev = hits[hits.length - 1];
      if (prev && !m[1]) {
        const gap = s.slice(prev.index + prev[0].length, m.index);
        // пояснение к предыдущему количеству: в незакрытой скобке («(0,15 мл)», «(деление «20 мл»») или после «=»/«—»
        if (gap.length <= 60 && (/\([^)]*$/.test(gap) || /^\s*[\p{L}-]*\s*[=—–]\s*$/u.test(gap))) continue;
      }
      m.key = key;
      hits.push(m);
    }
    return hits;
  }

  // время суток у приёма: «по 1 капсуле утром и по 2 вечером», «утром — 1 таблетка, вечером — 2»
  const TOD_RE = /(?<![\p{L}])(утр\p{L}*|дн[её]м|в\s+обед|за\s+обедом|вечер\p{L}*|на\s+ночь|перед\s+сном|за\s+завтраком|за\s+ужином|morning|evening|at\s+night|bedtime)(?![\p{L}])/giu;
  const todIn = (s) => [...String(s).matchAll(TOD_RE)].map((m) => m[1].toLowerCase().replace(/\s+/g, " ").replace(/^(утр|вечер)\p{L}*$/u, "$1"));
  const DAILY_RE = /(в день|в сутки|ежедневно|daily|per day|a day|günde|сутки)/;
  /** Приёмы одной фразы, разнесённые по времени суток, — один суточный приём с суммой («1 утром и 2 вечером» → 3).
      Сливаются только соседние приёмы в одной единице без группы между ними, без «N раз» и у каждого — своё время суток
      (после числа или перед ним). Остальные приёмы — как были. */
  function mergeTimes(s, use) {
    const out = [];
    for (let i = 0; i < use.length;) {
      let j = i;
      const gap = (a, b) => s.slice(a ? a.index + a[0].length : 0, b ? b.index : s.length);
      const ok = (k) => use[k].key === use[i].key && !TIMES_RE.test(gap(use[k], use[k + 1])) && !(use[k][3] != null);
      while (j + 1 < use.length && ok(j) && ok(j + 1) && !WHO_ANY_1.test(gap(use[j], use[j + 1]))) j++;
      if (j > i) {
        const post = [], pre = [];
        for (let k = i; k <= j; k++) {
          post.push(todIn(gap(use[k], use[k + 1]).split(/[,;]|(?<![\p{L}])и(?![\p{L}])/u)[0]));
          pre.push(todIn(gap(k > i ? use[k - 1] : (i ? use[i - 1] : null), use[k])));
        }
        const fit = (arr) => arr.every((x) => x.length === 1) && new Set(arr.map((x) => x[0])).size === arr.length;
        if (fit(post) || fit(pre)) {
          const sum = use.slice(i, j + 1).reduce((a, m) => a + toNum(m[2]), 0);
          if (Number.isFinite(sum) && sum > 0) {
            const last = use[j], m = [s.slice(use[i].index, last.index + last[0].length), use[i][1], String(sum), undefined, use[i][4]];
            Object.assign(m, { index: use[i].index, key: use[i].key, times: (fit(post) ? post : pre).map((x) => x[0]) });
            out.push(m);
            i = j + 1;
            continue;
          }
        }
      }
      out.push(use[i]);
      i++;
    }
    return out;
  }
  const isDaily = (s) => DAILY_RE.test(s) || new Set(todIn(s)).size >= 2;

  /** Приёмов (единиц) в сутки: «по 2 капсулы 2 раза в день» → 4. Диапазон («по 1–3 капсулы») — наибольшее значение
      (для проверки верхнего допустимого уровня); несколько групп («взрослым по 1, детям по 2») — наибольшая.
      → { n, from, note, unit } или null; unit — ключ единицы («капсула», «мл», «нажатие»…). */
  function perDay(text) {
    text = expandAbbr(text);
    let best = null, cap = null, notDaily = null;
    for (const sent of String(text).split(/[;\n]|\.(?!\d)/)) {
      const s = sent.toLowerCase().replace(/(\d)\s*,\s*(\d)/g, "$1,$2");
      if (!isDaily(s)) continue;
      const hits = intakeHits(s);
      // сначала «по N …» / «take N …»; если таких нет — просто «N капсулы … в день»
      const use = ((ms) => ms.some((m) => m[1]) ? ms.filter((m) => m[1]) : ms)(mergeTimes(s, hits));
      if (use.length && !notDaily) notDaily = NOT_DAILY.exec(s);
      use.forEach((m, i) => {
        const lo = toNum(m[2]), hi = m[3] != null ? toNum(m[3]) : lo;
        if (!Number.isFinite(hi) || !Number.isFinite(toNum(m[2])) || !(hi > 0)) return;
        const seg = s.slice(m.index + m[0].length, use[i + 1] ? use[i + 1].index : s.length);
        const k = TIMES_RE.exec(seg) || (i === 0 ? TIMES_RE.exec(s.slice(0, m.index)) : null);
        const kHi = !k ? 1 : k[1] ? +(k[2] || k[1]) : k[3] ? 1 : k[4] ? 2 : k[5] ? 3 : 4;
        const kLo = k && k[1] ? +k[1] : kHi;
        const n = hi * kHi, hit = { n, from: sent.trim(), range: hi !== lo || kHi !== kLo, lo: lo * kLo, unit: m.key, ...(m.times ? { times: m.times } : {}) };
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
    if (best.times) notes.push(`приём по времени суток (${best.times.map((x) => ({ утр: "утром", вечер: "вечером" })[x] || x).join(", ")}) сложен: ${fmtN(best.n)} в сутки`);
    if (notDaily) notes.push(`приём не ежедневный («${notDaily[0]}») — проверяется количество в день приёма`);
    return { n: best.n, from: best.from, note: notes.join("; "), unit: best.unit };
  }

  // для кого приём: «взрослым», «детям с 4 лет», «детям старше 14 лет, беременным» (аудит 17.12, D05/D06)
  const WHO_CHILD = /(?<![\p{L}])(?:дет\p{L}*|ребен\p{L}*|подрост\p{L}*)(?:[\s,]+\p{L}+){0,3}?[\s,]+(?:с|от|старше)\s*(\d+(?:[.,]\d+)?)\s*(лет|года|год|мес)|(?<![\p{L}])(?:дет\p{L}*|ребен\p{L}*|подрост\p{L}*)/iu;
  const WHO_ADULT = /(?<![\p{L}])(?:взросл\p{L}*|adults?)(?![\p{L}])/iu;
  const WHO_ANY_1 = new RegExp(`${WHO_CHILD.source}|${WHO_ADULT.source}|беременн|кормящ`, "iu");
  /** Для кого фрагмент: { kind: "adult" } / { kind: "child", min_age } / null. «Взрослым и детям старше 14 лет» — взрослые. */
  function whoOf(seg) {
    const c = WHO_CHILD.exec(seg), a = WHO_ADULT.test(seg);
    if (a) return { kind: "adult" };
    if (!c) return null;
    const age = c[1] != null ? +c[1].replace(",", ".") / (/^мес/.test(c[2]) ? 12 : 1) : null;
    return age != null && age >= 18 ? { kind: "adult" } : { kind: "child", min_age: age ?? 3, age_assumed: age == null };
  }
  /** Приём по группам: «взрослым по 2 пастилки в день, детям с 4 лет — по 1» → [{who, n, unit, from}, …] (наибольший
      приём в каждой группе). Общий приём без указания группы рядом с приёмом для детей — приём взрослых
      («По 1 леденцу 2 раза в день. Детям — по 1 леденцу в день»). Меньше двух групп — []. */
  function groups(text) {
    text = expandAbbr(text);
    const by = new Map();
    let plain = null;
    // перенос строки внутри фразы («…кормящим женщинам» / «по 1 капсуле в день, взрослым по 2…») — не конец фразы
    for (const sent of String(text).replace(/\s*\n\s*/g, " ").split(/;|\.(?!\d)/)) {
      const s = sent.toLowerCase().replace(/(\d)\s*,\s*(\d)/g, "$1,$2");
      if (!isDaily(s)) continue;
      const hits = intakeHits(s);
      const use = ((ms) => ms.some((m) => m[1]) ? ms.filter((m) => m[1]) : ms)(mergeTimes(s, hits));
      let who = whoOf(s.slice(0, use[0] ? use[0].index : 0)), prevEnd = 0;
      use.forEach((m, i) => {
        const before = whoOf(s.slice(prevEnd, m.index));
        if (before) who = before;
        prevEnd = m.index + m[0].length;
        if (/(не\s+более|не\s+больше|не\s+превыша\p{L}*|максимум)\s*$/u.test(s.slice(Math.max(0, m.index - 20), m.index))) return;
        const hi = m[3] != null ? toNum(m[3]) : toNum(m[2]);
        if (!Number.isFinite(hi) || !Number.isFinite(toNum(m[2])) || !(hi > 0)) return;
        const seg = s.slice(prevEnd, use[i + 1] ? use[i + 1].index : s.length);
        const k = TIMES_RE.exec(seg) || (i === 0 ? TIMES_RE.exec(s.slice(0, m.index)) : null);
        const kHi = !k ? 1 : k[1] ? +(k[2] || k[1]) : k[3] ? 1 : k[4] ? 2 : k[5] ? 3 : 4;
        const n = hi * kHi;
        if (!who) {
          if (!plain || plain.n < n) plain = { who: { kind: "adult" }, n, unit: m.key, from: sent.trim() };
          return;
        }
        const key = who.kind === "child" ? `child:${who.min_age}` : "adult";
        if (!by.has(key) || by.get(key).n < n) by.set(key, { who, n, unit: m.key, from: sent.trim() });
      });
    }
    if (plain && !by.has("adult") && [...by.keys()].some((k) => k.startsWith("child:"))) by.set("adult", plain);
    const out = [...by.values()];
    return out.length > 1 && out.some((g) => g.who.kind === "child") && new Set(out.map((g) => g.n)).size > 1 ? out : [];
  }

  /** Группа приёма без прочитанного числа: «детям с 4 лет по... взрослым по 2 пастилки в день» (текст обрезан на
      фото), «детям с 3 лет — по рекомендации врача, взрослым по 2 капсулы в день». Доза такой группы неизвестна, и
      норму этой группы нельзя сравнивать с приёмом другой группы молча. «Взрослым и детям старше 14 лет по 1 капсуле»
      — общий приём, не пропуск. → причина для «доза не подтверждена» или null. */
  const WHO_ANY = new RegExp(`${WHO_CHILD.source}|${WHO_ADULT.source}`, "giu");
  const TRUNC = "⋯";
  function unreadGroups(text) {
    const t = expandAbbr(String(text)).replace(/\s*\n\s*/g, " ").replace(/\.{3,}|…/g, TRUNC);
    const sents = t.split(/;|\.(?!\d)/);
    const missing = [];
    let read = false;
    sents.forEach((sent, si) => {
      const s = sent.toLowerCase().replace(/(\d)\s*,\s*(\d)/g, "$1,$2");
      const daily = /(в день|в сутки|ежедневно|daily|per day|a day|сутки)/.test(s);
      // фраза без «в день» — только если следующая фраза с приёмом («Детям — по рекомендации врача. Взрослым по 2 в день»)
      const next = (sents[si + 1] || "").toLowerCase();
      if (!daily && !(/(?<![\p{L}])по(?![\p{L}])/u.test(s) && /(в день|в сутки|ежедневно|сутки)/.test(next))) return;
      const ms = [...s.matchAll(WHO_ANY)];
      ms.forEach((m, i) => {
        const end = ms[i + 1] ? ms[i + 1].index : s.length;
        const seg = s.slice(m.index, end), rest = s.slice(m.index + m[0].length, end);
        if (intakeHits(seg).length) { read = true; return; }
        if (/^[\s,]*(?:и|или|а также|,)?[\s,]*$/u.test(rest)) return;      // «взрослым и детям…» — общий приём со следующей группой
        if (!/(?<![\p{L}])по(?![\p{L}])/u.test(rest) && !rest.includes(TRUNC)) return;   // «детям» в другом смысле
        const who = whoOf(seg);
        if (who) missing.push(seg.replace(new RegExp(`\\s*${TRUNC}`, "g"), "…").replace(/[\s,—–-]+$/u, "").trim());
      });
      if (!ms.length && intakeHits(s).length) read = true;
    });
    if (!missing.length || !read) return null;
    return `для группы «${missing[0]}» число единиц приёма не прочитано — для проверки взят приём другой группы; ` +
      "дозу и нормы для этой группы сверьте вручную";
  }

  // таблица пищевой ценности («Пищевая ценность в 100 г»), форма выпуска и фасовка («жидкость в 30 мл флаконе») —
  // не основа количеств БАД
  const NOT_BASIS_BEFORE = /(?:пищев\p{L}*\s+(?:и\s+энергетическ\p{L}*\s+)?ценност\p{L}*|энергетическ\p{L}*\s+ценност\p{L}*|калорийност\p{L}*|nutrition|форм\p{L}*\s+выпуска|фасовк\p{L}*|масс\p{L}*\s+нетто|объ[её]м\p{L}*)[^.;\n|]{0,25}$/iu;
  const NOT_BASIS_AFTER = /^\s*(?:флакон|бутыл|банк|упаковк|тюбик|контейнер|коробк|блистер)/iu;
  const BASIS_RES = [
    new RegExp(`(?:содержани\\p{L}*|содержится|состав\\p{L}*|содержимое)\\s+(?:(?:в|во|на)\\s+)?(\\d+(?:[.,]\\d+)?)\\s*(${UNIT_ALT})\\p{L}*`, "giu"),
    new RegExp(`(?<![\\p{L}])(?:в|во|на)\\s+(\\d+(?:[.,]\\d+)?)\\s*(${UNIT_ALT})\\p{L}*`, "giu"),
    new RegExp(`serving size\\s*:?\\s*(\\d+(?:[.,]\\d+)?)\\s*(${UNIT_ALT})\\p{L}*`, "giu"),
    new RegExp(`(?:per|in)\\s+(\\d+(?:[.,]\\d+)?)\\s*(${UNIT_ALT})\\p{L}*`, "giu"),
    new RegExp(`(\\d+(?:[.,]\\d+)?)\\s*(${UNIT_ALT})\\p{L}*\\s*(?:içerir|de|da)(?![\\p{L}])`, "giu"),
  ];
  /** Все основы таблицы в тексте: «Содержание в 2 капсулах» → { n: 2, unit: "капсула" }, «в 1 нажатии» →
   *  { n: 1, unit: "нажатие" }, «Содержание в 100 г» → { n: 100, unit: "г" }. По порядку в тексте. */
  function bases(text) {
    const t = expandAbbr(text), out = [], seen = new Set();
    for (const re of BASIS_RES) for (const m of t.matchAll(re)) {
      const unit = unitKey(m[2]), n = +m[1].replace(",", ".");
      const at = m.index + m[0].search(/\d/);     // одно и то же число не считать дважды (разные шаблоны)
      if (seen.has(at)) continue;
      seen.add(at);
      if (NOT_BASIS_BEFORE.test(t.slice(Math.max(0, at - 60), at))) continue;
      if (NOT_BASIS_AFTER.test(t.slice(m.index + m[0].length, m.index + m[0].length + 20))) continue;
      // «растворить в 200 мл воды» — не основа
      if (isMeasure(unit) && SOLVENT_AFTER.test(t.slice(m.index + m[0].length, m.index + m[0].length + 50))) continue;
      // счётная основа — целое число единиц (как раньше); мера — любое
      if (!isMeasure(unit) && !(n >= 1) && n !== 0) continue;
      out.push({ n, unit, from: m[0].trim(), at });
    }
    return out.sort((a, b) => a.at - b.at);
  }
  const DAILY_COUNT = new RegExp(`^\\s*[(:]?\\s*(\\d+(?:[.,]\\d+)?)\\s*(${UNIT_ALT})\\p{L}*`, "iu");
  /** Количества на суточную дозу или суточную порцию: «содержание в суточной дозе» → { from }; с числом единиц —
   *  «в суточной порции (10 г)», «в суточной дозе 2 капсулы» → { from, n, unit, at }: это основа из n единиц
   *  (при разном приёме по группам — у каждой группы своя доля). */
  function dailyBasis(text) {
    const t = expandAbbr(text);
    // «содержание в суточной дозе», «состав суточной дозы», «amount per daily serving» — но не «не превышать суточную дозу»
    for (const d of t.matchAll(/(?:в\s+)?суточн\p{L}+\s+(?:доз|порци)\p{L}*|daily (?:dose|serving)/giu)) {
      const before = t.slice(Math.max(0, d.index - 30), d.index);
      if (!(/(содерж\p{L}*|состав\p{L}*|amount per|per)\s*(?:\S+\s+)?$/iu.test(before) || /^в\s/i.test(d[0]))) continue;
      const c = DAILY_COUNT.exec(t.slice(d.index + d[0].length));
      const n = c ? +c[1].replace(",", ".") : 0;
      return c && n > 0 ? { from: (d[0] + c[0]).trim(), n, unit: unitKey(c[2]), at: d.index } : { from: d[0].trim() };
    }
    return null;
  }
  /** На сколько единиц указаны количества: «Содержание в 2 капсулах» → { n: 2, unit, from }, «в суточной дозе» → daily. */
  function doseBasis(text) {
    const b = bases(text).find((x) => !isMeasure(x.unit) && x.n >= 1);
    if (b) return { n: b.n, unit: b.unit, from: b.from };
    const daily = dailyBasis(text);
    return daily ? { daily: true, from: daily.from } : null;
  }
  /** Таблица на объём: «Состав 1 мл раствора», «Содержание в 0,15 мл» → мл; иначе null. */
  function volumeBasis(text) {
    const b = bases(text).find((x) => x.unit === "мл" && x.n > 0);
    return b ? { ml: b.n, from: b.from } : null;
  }
  // «1 нажатии на дозатор (0,15 мл)», «1 мерная ложка = 5 г», «20 капель (1 мл)», «0,15 мл (одно нажатие)»
  const NUMR = "(\\d+(?:[.,]\\d+)?|одн\\p{L}*|один)";
  const RATIO_RE = new RegExp(`${NUMR}\\s*(${UNIT_ALT})\\p{L}*(?:[\\s-]+[\\p{L}-]+){0,2}?\\s*[(=—–]\\s*(?:около|примерно|≈|~)?\\s*${NUMR}\\s*(${UNIT_ALT})`, "giu");
  const numR = (x) => (/^\d/.test(x) ? +x.replace(",", ".") : 1);
  /** Сколько единиц «to» в одной единице «from» — только по соотношению, напечатанному на этикетке. Разные значения — null. */
  function unitFactor(text, from, to) {
    const vals = [];
    for (const m of expandAbbr(text).replace(/(\d)\s*,\s*(\d)/g, "$1,$2").matchAll(RATIO_RE)) {
      const a = unitKey(m[2]), an = numR(m[1]), b = unitKey(m[4]), bn = numR(m[3]);
      if (!(an > 0) || !(bn > 0) || sameUnit(a, b)) continue;
      if (sameUnit(a, from) && sameUnit(b, to)) vals.push(bn / an);
      else if (sameUnit(a, to) && sameUnit(b, from)) vals.push(an / bn);
    }
    return vals.length && vals.every((x) => Math.abs(x - vals[0]) <= 0.02 * vals[0]) ? vals[0] : null;
  }
  /** Сколько мл в одной капле — только если соотношение напечатано на этикетке. */
  const mlPerDrop = (text) => unitFactor(text, "капля", "мл");

  function dosing(text) {
    // Явная масса порции в мг. Не преобразовываем содержание активных веществ в схему приёма.
    const raw = String(text || "");
    const hold = why => ({perDay:1,perUnit:true,found:false,unverified:why,note:why,from:null});
    if (/\d+\s*\/\s*0+(?![\d.,/])\s*(?:таблет|капсул|мл|г\b|саше)/iu.test(raw))
      return hold("Некорректная дробь в назначении. Сверьте знаменатель.");
    if (/(?:затем|далее)\s+по\s*\d/iu.test(raw)) return hold("Разные этапы курса. Сверьте дозы каждого этапа отдельно.");
    const bs = bases(raw);
    const headings = bs.filter(x => /^состав|^содержани/iu.test(x.from));
    // две таблицы на разные порции («Содержание в 2 капсулах: … Содержание в 1 капсуле: …»); заголовки колонок одной
    // таблицы («в 1 капсуле, мг | в 2 капсулах, мг») — не две основы: между ними нет количеств
    const ex = expandAbbr(raw);
    if (headings.some((x, i) => i && x.unit + ":" + x.n !== headings[i - 1].unit + ":" + headings[i - 1].n &&
        /\d+(?:[.,]\d+)?\s*(?:мкг|мг|г|ме|iu|ед|%)(?![\p{L}])/iu.test(ex.slice(headings[i - 1].at, x.at))))
      return hold("Несколько основ состава. Привяжите каждую строку к её порции.");
    // приём массой в мг при таблице на N г: «взрослым по 500 мг в день» при «Состав 100 г» → 0,005 основы
    if (bs.length === 1 && bs[0].unit === "г" && bs[0].n > 0 && !dailyBasis(raw) && (raw.match(/(?<![\p{L}])по\s+\d/giu) || []).length === 1 &&
        !/не\s+(?:следует\s+)?принимать|дет\p{L}*|беременн|кормящ/iu.test(raw)) {
      const mg = /(?:взросл\p{L}*|принимать|употреблять|применять)\s+по\s+(\d+(?:[.,]\d+)?)\s*мг(?![\p{L}])\s*(?:(\d+)\s*раз\p{L}*\s*)?(?:в\s+(?:день|сутки)|ежедневно)/iu.exec(raw);
      const n = mg ? +mg[1].replace(",", ".") * (mg[2] ? +mg[2] : 1) : 0;
      if (n > 0) return { perDay: n / 1000 / bs[0].n, perUnit: true, found: true, from: mg[0],
        note: `Приём ${fmtN(n)} мг в сутки, количества указаны на ${fmtN(bs[0].n)} г («${bs[0].from}») → ${fmtN(n / 1000 / bs[0].n)} × количество на ${fmtN(bs[0].n)} г` };
    }
    // «1 утром и 2 вечером» в разных единицах — суммировать нельзя
    for (const sent of expandAbbr(raw).split(/[;\n]|\.(?!\d)/)) {
      const ss = sent.toLowerCase(), hs = intakeHits(ss);
      const mixed = hs.some((m, i) => i && m.key !== hs[i - 1].key && !WHO_ANY_1.test(ss.slice(hs[i - 1].index + hs[i - 1][0].length, m.index)) &&
        todIn(ss.slice(hs[i - 1].index, m.index + m[0].length + 20)).length >= 2);
      if (mixed && new Set(todIn(ss)).size >= 2)
        return hold("Приёмы по времени суток указаны в разных единицах. Проверьте единицы утреннего и вечернего приёмов.");
    }
    const r = dosingOne(text);
    if (!Number.isFinite(r.perDay) || r.perDay<=0) return hold("Проверьте количество и частоту приёма.");
    const gs = groups(text), g = perDay(text);
    // приём по группам — с тем же пересчётом на основу таблицы, что и наибольший приём
    if (gs.length && g && !r.unverified && r.perUnit && gs.every((x) => sameUnit(x.unit, g.unit))) {
      const k = r.perDay / g.n;
      r.groups = gs.map((x) => ({ ...x.who, units_per_day: x.n * k, ...(k !== 1 ? { units: x.n } : {}), from: x.from }));
    }
    // у одной из групп число приёма не прочитано — доза не подтверждена (превышение только «возможно»)
    const miss = !r.unverified && r.found ? unreadGroups(text) : null;
    if (miss) {
      r.unverified = miss;
      delete r.groups;
      r.note = [r.note, `Доза не подтверждена: ${miss}`].filter(Boolean).join("; ");
    }
    return r;
  }
  /** Итог для проверки: сколько «основ таблицы» в сутки. Основа и приём в одной единице — делением; в разных —
   *  только через соотношение, напечатанное на этикетке; иначе — количества на сутки, если так указано; иначе
   *  доза не подтверждена (unverified): число в поле — предположение. → { perDay, perUnit, found, note, from, unverified? } */
  function dosingOne(text) {
    const g = perDay(text), gNote = g && g.note ? `; ${g.note}` : "";
    const daily = dailyBasis(text), all = bases(text);
    if (daily && daily.n) all.push({ n: daily.n, unit: daily.unit, from: daily.from, at: daily.at }), all.sort((a, b) => a.at - b.at);
    if (!g) {
      const b = all.find((x) => !isMeasure(x.unit) && x.n >= 1);
      if (b && b.n > 1) return { perDay: 1, perUnit: true, found: false, from: null,
        note: `Количества указаны на ${b.n} ед. («${b.from}»); сколько единиц принимается в сутки, в тексте не найдено — принята 1 порция` };
      if (!b && daily) return { perDay: 1, perUnit: false, note: `Количества указаны на суточную дозу («${daily.from}»)`, from: null, found: true };
      return { perDay: 1, perUnit: true, note: "Режим приёма в тексте не найден — принят 1 приём в сутки", from: null, found: false };
    }
    const zero = all.find((x) => x.n === 0);
    const usable = all.filter((x) => x.n > 0);
    const same = usable.find((x) => sameUnit(x.unit, g.unit));
    if (same) {
      const per = g.n / same.n;        // 1 капсула из 3 — ровно 1/3 порции: без округления до 0,33
      if (isMeasure(g.unit) || same.n !== 1)
        return { perDay: per, perUnit: true, found: true, from: g.from,
          note: `Количества указаны на ${fmtN(same.n)} ${isMeasure(same.unit) ? same.unit : "ед."} («${same.from}»); принимается ${fmtN(g.n)} ${isMeasure(g.unit) ? g.unit : "ед."} в сутки → ${fmtN(per)} × количество на ${fmtN(same.n)} ${isMeasure(same.unit) ? same.unit : "ед."}${gNote}` };
      return { perDay: g.n, perUnit: true, note: g.note ? g.note[0].toUpperCase() + g.note.slice(1) : "", from: g.from, found: true };
    }
    for (const b of usable) {
      const f = unitFactor(text, g.unit, b.unit);
      if (f == null) continue;
      const per = (g.n * f) / b.n;
      return { perDay: per, perUnit: true, found: true, from: g.from,
        note: `Количества указаны на ${fmtN(b.n)} ${unitWord(b.unit)} («${b.from}»); принимается ${fmtN(g.n)} ${unitWord(g.unit)} в сутки = ${fmtN(g.n * f)} ${unitWord(b.unit)} по соотношению на этикетке → ${fmtN(per)} × количество на ${fmtN(b.n)} ${unitWord(b.unit)}${gNote}` };
    }
    if (daily && !zero) return { perDay: 1, perUnit: false, note: `Количества указаны на суточную дозу («${daily.from}»)`, from: g.from, found: true };
    const b = zero || usable[0];
    if (!b) return { perDay: g.n, perUnit: true, note: g.note ? g.note[0].toUpperCase() + g.note.slice(1) : "", from: g.from, found: true };
    const why = b.n === 0 ? `в основе таблицы указано 0 (${b.from})`
      : g.unit === "капля" && b.unit === "мл" ? `приём в каплях, а количества — на ${fmtN(b.n)} мл; соотношение капель и мл на этикетке не найдено`
      : `приём в единицах ${unitWord(g.unit)}, а количества — на ${fmtN(b.n)} ${unitWord(b.unit)}; соотношение этих единиц на этикетке не найдено`;
    return { perDay: g.n, perUnit: true, found: true, from: g.from, unverified: why,
      note: `Количества указаны на ${fmtN(b.n)} ${unitWord(b.unit)} («${b.from}»), а приём — ${fmtN(g.n)} ${unitWord(g.unit)} в сутки: пересчитать без напечатанного соотношения нельзя — в поле ${fmtN(g.n)}, укажите число вручную${gNote}` };
  }

  return { stripWebNoise, perDay, doseBasis, dosing, volumeBasis, mlPerDrop, groups, unreadGroups, whoOf, bases, unitKey, sameUnit, unitFactor,
    UNIT_ALT, UNITS: UNITS.map(([key, kind, stem]) => ({ key, kind, stem })) };
});
