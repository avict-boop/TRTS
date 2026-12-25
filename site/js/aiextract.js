/* Извлечение состава ИИ: модель заполняет анкету (JSON по схеме rules.json → ai_extract), программа проверяет ответ
   и превращает его в продукт для проверки по нормам. Нормы модель не проверяет — только понимает этикетку.
   Всё, что происходит, пишется в журнал (log) — для отладки задания ИИ на реальных этикетках. */
(function (root, factory) {
  // единицы приёма — общий словарь из textprep.js (в браузере подключается раньше)
  const api = factory(typeof module === "object" && module.exports ? require("./textprep.js") : root.BadTextPrep);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.BadAIExtract = api;
})(typeof self !== "undefined" ? self : this, function (TP) {
  "use strict";

  /** Тело запроса к OpenRouter: задание + изображения + тексты (PDF, Word, вставленный текст). */
  function buildRequest(cfg, model, { images = [], texts = [], tilesNote = "" }, strict = true) {
    const content = [{ type: "text", text: cfg.prompt + (tilesNote ? "\n\n" + tilesNote : "") }];
    for (const t of texts) content.push({ type: "text", text: "Текст этикетки (из файла или вставлен пользователем):\n" + t });
    for (const url of images) content.push({ type: "image_url", image_url: { url } });
    const body = { model, temperature: 0, ...(cfg.max_tokens ? { max_tokens: cfg.max_tokens } : {}), messages: [{ role: "user", content }] };
    if (strict) body.response_format = { type: "json_schema", json_schema: { name: "bad_label", strict: true, schema: cfg.schema } };
    else body.messages[0].content[0].text += "\n\nОтветь ТОЛЬКО JSON-объектом по этой схеме, без пояснений:\n" + JSON.stringify(cfg.schema);
    return body;
  }

  /** Ответ модели → объект анкеты (снимает ```json … ``` и лишний текст вокруг). */
  function parseReply(text) {
    let t = String(text || "").trim();
    const fence = t.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    if (fence) t = fence[1];
    try { return { data: JSON.parse(t) }; } catch { /* попробуем вырезать объект */ }
    const a = t.indexOf("{"), b = t.lastIndexOf("}");
    if (a >= 0 && b > a) { try { return { data: JSON.parse(t.slice(a, b + 1)), note: "JSON вырезан из ответа с лишним текстом" }; } catch (e) { return { error: e.message }; } }
    return { error: "в ответе нет JSON" };
  }

  // сравнение без учёта регистра, пробелов, ё, десятичного разделителя и пробела в «1 000»
  // «1 000» → 1000, но «D3 125» — не «3125»: тысячи склеиваются, только если число не часть обозначения (D3, B12)
  const flat = (s) => String(s || "").toLowerCase().replace(/ё/g, "е").replace(/(?<![\p{L}\d.,])(\d{1,3})\s+(?=\d{3}\b)/gu, "$1").replace(/(\d),(\d)/g, "$1.$2")
    .replace(/[«»"“”„'`’|*¹²³⁴⁵]/g, " ").replace(/\s+/g, " ").trim();

  /** Единица как напечатана → мг / мкг / г / МЕ / КОЕ (или null, если неизвестна). */
  function normUnit(u, cfg) {
    if (!u) return null;
    const k = String(u).toLowerCase().replace(/[.\s]/g, "").replace(/тэ$|рэ$|нэ$|дфэ$|te$|re$|ne$|dfe$|rae$/, "");
    return cfg.units[k] || null;
  }

  // числа текста как значения: «12,5» = 12.5; «100» не содержит «10»; «2,500» (англ. тысячи) — и 2.5, и 2500
  const numVals = (x) => { const v = [Number(x)]; if (/^[1-9]\d{0,2}(?:\.\d{3})+$/.test(x)) v.push(Number(x.replace(/\./g, ""))); return v; };
  const numbers = (s) => new Set((flat(s).match(/\d+(?:\.\d+)?/g) || []).flatMap(numVals));
  // пары «число единица» в тексте: «12,5 мкг (500 МЕ) | 250» → 12.5 мкг, 500 МЕ (250 — без единицы, в пары не входит)
  const PAIR_RE = /(\d+(?:\.\d+)?)\s*(мг|мкг|г|ме|mg|mcg|µg|μg|ug|g|gr|iu|ui|ie|кое|cfu|kob)(?![\p{L}])/giu;
  function amountPairs(s, cfg) {
    const out = [];
    for (const m of flat(s).replace(/㎎/g, "мг").replace(/㎍/g, "мкг").matchAll(PAIR_RE)) {
      const u = normUnit(m[2], cfg);
      if (u) for (const v of numVals(m[1])) out.push([v, u]);
    }
    return out;
  }
  const dec = (x) => String(x).replace(".", ",");
  const same = (a, b) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
  // число приёма прописью: «дважды», «по две капсулы», «three times»
  const WORD_NUM = { 1: /(один|одн|однократн|once|one)/u, 2: /(два|две|двух|дважды|twice|two)/u, 3: /(три|тр[её]х|трижды|three|thrice)/u,
    4: /(четыр|four)/u, 5: /(пят|five)/u, 6: /(шест|six)/u };
  // количество в тексте этикетки: «10 мг», «12,5 мкг», «500 МЕ»
  const AMOUNT_IN_TEXT = /\d+(?:[.,]\d+)?\s*(?:мг|мкг|ме|mg|mcg|µg|iu|кое|cfu)(?![\p{L}])/iu;

  /** Ответ модели — объект анкеты нужной формы? → текст ошибки или null. Не та форма (actives — объект, а не список…) —
      как неразобранный ответ: запасной способ (переписать текст + правила), а не сбой проверки. */
  function shapeError(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return "ответ не объект анкеты";
    for (const k of ["actives", "ingredients", "sections", "doubts"])
      if (data[k] != null && !Array.isArray(data[k])) return `поле ${k} — не список`;
    for (const k of ["dosing", "amount_basis", "product", "packaging"])
      if (data[k] != null && (typeof data[k] !== "object" || Array.isArray(data[k]))) return `поле ${k} — не объект`;
    if (data.transcript != null && typeof data.transcript !== "string") return "поле transcript — не текст";
    if ((data.actives || []).some((a) => !a || typeof a !== "object" || Array.isArray(a))) return "элемент actives — не объект";
    if ((data.ingredients || []).some((g) => !g || typeof g !== "object" || typeof g.name !== "string")) return "элемент ingredients — не объект с названием";
    if ((data.sections || []).some((x) => !x || typeof x !== "object")) return "элемент sections — не объект";
    return null;
  }

  /** Проверки ответа ИИ: подтверждения есть в тексте этикетки, количество с той же единицей стоит в самой цитате
      (а не число из колонки процентов или МЕ), единицы известны, дозировка непротиворечива и подтверждена фразой. */
  function validate(data, cfg) {
    const out = [], tr = flat(data.transcript), trNums = numbers(data.transcript);
    const add = (level, field, message) => out.push({ level, field, message });
    if (!data.transcript || data.transcript.length < 40) add("warning", "transcript", "ИИ вернул очень короткий текст этикетки");
    // ни одного вещества с количеством, а в тексте количества есть — ИИ мог пропустить действующие вещества
    if (!(data.actives || []).length && AMOUNT_IN_TEXT.test(data.transcript || ""))
      add("warning", "actives", "в тексте этикетки есть количества веществ, а ИИ не вернул ни одного вещества с количеством — проверьте состав");
    (data.actives || []).forEach((a, i) => {
      const f = `actives[${i}] ${a.name_ru || a.name}`;
      if (a.amount == null) add("warning", f, "количество не прочитано");
      else if (!(a.amount > 0)) add("warning", f, `странное количество ${a.amount}`);
      if (a.amount != null && !normUnit(a.unit, cfg)) add("warning", f, `неизвестная единица «${a.unit}»`);
      const ev = flat(a.evidence), amt = a.amount != null ? +a.amount : null, unit = normUnit(a.unit, cfg);
      // количество без цитаты этикетки ничем не подтверждено: по нему считается доза
      if (!ev) add(amt != null ? "warning" : "info", f, amt != null ? `нет цитаты этикетки (evidence) — количество ${dec(a.amount)} ${a.unit || ""} не подтверждено, сверьте с фото` : "нет подтверждения (evidence)");
      else {
        // количество должно быть в самой цитате: «Витамин D3 100 мкг» при количестве 10 — ошибка чтения
        const evNums = numbers(a.evidence), pairs = amountPairs(a.evidence, cfg);
        if (amt != null && evNums.size && !evNums.has(amt))
          add("warning", f, `количество ${a.amount} ${a.unit || ""} не совпадает с подтверждением «${String(a.evidence).slice(0, 60)}»`);
        // число есть, но в цитате при нём другая единица или оно без единицы (колонка % или МЕ): «12,5 мкг (500 МЕ) | 250»
        else if (amt != null && unit && pairs.length && !pairs.some(([v, u]) => u === unit && same(v, amt))) {
          const near = pairs.filter(([v]) => same(v, amt)).map(([, u]) => u);
          add("warning", f, near.length ? `в цитате «${String(a.evidence).slice(0, 60)}» при числе ${dec(a.amount)} стоит ${near[0]}, а ИИ указал ${unit} — проверьте единицу`
            : `в цитате «${String(a.evidence).slice(0, 60)}» нет «${dec(a.amount)} ${unit}»: число ${dec(a.amount)} стоит без единицы (колонка % или другое значение) — проверьте количество`);
        }
        if (tr && !tr.includes(ev)) {
          // подтверждение не нашлось целиком — есть ли в тексте хотя бы это число (как число, а не часть другого)?
          const has = amt != null && trNums.has(amt);
          add(has ? "info" : "warning", f, `подтверждение «${String(a.evidence).slice(0, 60)}» не найдено в тексте этикетки дословно${has ? " (число есть)" : ""}`);
        }
      }
    });
    const b = data.amount_basis || {}, d = data.dosing || {};
    if (!b.kind || b.kind === "unknown") add("warning", "amount_basis", "не указано, на что даны количества (на 1 единицу, порцию или сутки) — считаю на 1 единицу");
    if (b.kind === "per_serving" && !(b.units > 0)) add("warning", "amount_basis", "порция из нескольких единиц, но их число не указано");
    if (d.units_per_intake == null && d.intakes_per_day == null && b.kind !== "per_day") add("warning", "dosing", "способ приёма не найден — считаю 1 единицу в сутки");
    for (const [k, t] of [["units_per_intake", "единиц за приём"], ["intakes_per_day", "приёмов в день"]])
      if (d[k] != null && !(+d[k] > 0)) add("warning", "dosing", `странный способ приёма: ${t} — ${d[k]}; проверьте по тексту этикетки`);
    // приём из фразы этикетки: фраза есть в тексте, числа приёма в ней есть (цифрой или словом: «дважды», «по две»)
    const dev = flat(d.evidence);
    if (d.units_per_intake != null || d.intakes_per_day != null) {
      if (!dev) add("warning", "dosing", `приём ${d.units_per_intake ?? "?"} × ${d.intakes_per_day ?? "?"} в день не подтверждён фразой этикетки — проверьте`);
      else {
        if (tr && !tr.includes(dev)) add("warning", "dosing", `фраза о приёме «${String(d.evidence).slice(0, 60)}» не найдена в тексте этикетки дословно`);
        const dNums = numbers(d.evidence);
        for (const [k, t] of [["units_per_intake", "единиц за приём"], ["intakes_per_day", "приёмов в день"]]) {
          const v = +d[k];
          if (!(v > 1) || dNums.has(v) || (Number.isInteger(v) && WORD_NUM[v] && WORD_NUM[v].test(dev))) continue;
          add("warning", "dosing", `${t} — ${v}, а во фразе о приёме «${String(d.evidence).slice(0, 60)}» такого числа нет — проверьте`);
        }
      }
    }
    for (const x of data.doubts || []) add("warning", "doubts", `ИИ сомневается: ${x}`);
    return out;
  }

  // доля порции для пояснений: 0.5 → «0,5», 1/3 → «1/3 (≈0,333)»
  function fmtFrac(x) {
    if (Math.abs(x * 1000 - Math.round(x * 1000)) < 1e-6) return String(Math.round(x * 1000) / 1000).replace(".", ",");
    for (let q = 2; q <= 12; q++) if (Math.abs(x * q - Math.round(x * q)) < 1e-6) return `${Math.round(x * q)}/${q} (≈${(Math.round(x * 1000) / 1000).toString().replace(".", ",")})`;
    return (Math.round(x * 1000) / 1000).toString().replace(".", ",");
  }
  // ---- единицы приёма и единицы таблицы (аудит 17.12, D01/D02): мл, капли, граммы, штуки
  // мл и капли, граммы и мерные ложки связываются только соотношением, напечатанным на этой этикетке
  // счётные единицы (капсула, пастилка, нажатие, полоска, мармеладка…) — из общего словаря textprep.js
  const MEASURE_RE = new RegExp(`(\\d+(?:[.,]\\d+)?)\\s*(мл|ml|л|кап\\.|мг|г|гр|грамм\\p{L}*|кг|${TP ? TP.UNIT_ALT : "капл|капел|капсул|таблет|пастил|драже|саше|пакет|стик|(?:мерн\\p{L}*\\s+)?ложк|порци"}\\p{L}*)(?![\\p{L}])`, "giu");
  /** Единица → [класс, множитель к основной единице класса]; «порция» и пустое — без класса. */
  function unitClass(u) {
    const t = String(u || "").toLowerCase().replace(/ё/g, "е").trim();
    if (!t || /^порци/.test(t)) return null;
    if (/^(?:мл|ml|миллилитр)/.test(t)) return ["мл", 1];
    if (/^л$|^литр/.test(t)) return ["мл", 1000];
    if (/^(?:капл|капел|кап\.?$|drop)/.test(t)) return ["капля", 1];
    if (/^мг$|^миллиграмм/.test(t)) return ["г", 0.001];
    if (/^(?:г|гр|грамм\p{L}*)$/u.test(t)) return ["г", 1];
    if (/^кг$/.test(t)) return ["г", 1000];
    if (!TP && /ложк/.test(t)) return ["ложка", 1];
    if (!TP && /^(?:саше|пакет|стик)/.test(t)) return ["саше", 1];
    // счётные единицы различаются: капсула, пастилка, нажатие, полоска, ложка, саше — разные (ключ из textprep.js);
    // «шт» совпадает с любой штучной формой
    return [TP ? TP.unitKey(t) : "шт", 1];
  }
  const sameClass = (a, b) => a === b || (!!TP && !!a && !!b && TP.sameUnit(a, b));
  const numOf = (x) => Number(String(x).replace(",", "."));
  /** Первое «число + единица» в цитате основы таблицы («в 1 мл», «в 2 капсулах», «Состав 1 мл раствора»). */
  function basisMeasure(evidence) {
    for (const m of String(evidence || "").matchAll(MEASURE_RE)) {
      const c = unitClass(m[2]);
      if (c && numOf(m[1]) > 0) return { qty: numOf(m[1]) * c[1], cls: c[0], raw: m[0] };
    }
    return null;
  }
  /** Соотношения единиц, напечатанные на этикетке: «1 мл (20 капель)», «20 капель (1 мл)», «1 ложка = 5 г».
   *  → Map «класс→класс» → [сколько второго в одном первом]; разные значения одной пары — неоднозначно. */
  function unitEquivalences(texts) {
    const U = TP ? `(мл|ml|л|кап\\.|мг|г|гр|грамм\\p{L}*|${TP.UNIT_ALT}\\p{L}*)`
      : "(мл|ml|л|капл\\p{L}*|капел\\p{L}*|кап\\.|drops?|мг|г|гр|грамм\\p{L}*|(?:мерн\\p{L}*\\s+)?ложк\\p{L}*|саше|пакет\\p{L}*)";
    // «1 нажатие на дозатор-распылитель (0,15 мл)» — между единицей и скобкой до двух слов, в т. ч. через дефис
    const re = new RegExp(`(\\d+(?:[.,]\\d+)?)\\s*${U}(?![\\p{L}])(?:[\\s-]+[\\p{L}-]+){0,2}?\\s*(?:\\(|=|—|–)\\s*(?:около|примерно|≈|~)?\\s*(\\d+(?:[.,]\\d+)?)\\s*${U}(?![\\p{L}])`, "giu");
    const out = new Map(), doubts = new Map();
    // число словом: «0,15 мл (одно нажатие дозатора)», «одна капля (0,03 мл)»
    const WORD_NUM = [[/(?<![\p{L}\d])(?:одн(?:о|а|у|ой|ого|ому|им)|один)(?=\s+\p{L})/giu, "1"], [/(?<![\p{L}\d])(?:два|две|двух)(?=\s+\p{L})/giu, "2"]];
    for (const t of texts) {
      const src = WORD_NUM.reduce((s, [r, n]) => s.replace(r, n), String(t || ""));
      for (const m of src.matchAll(re)) {
        const a = unitClass(m[2]), b = unitClass(m[4]), x = numOf(m[1]), y = numOf(m[3]);
        if (!a || !b || sameClass(a[0], b[0]) || !(x > 0) || !(y > 0)) continue;
        const k = (y * b[1]) / (x * a[1]);
        // «примерно 0,15 мл», «0,15 мл ± 0,10», «0,15–0,2 мл (одно нажатие)» — соотношение с оговоркой (реоценка .17)
        const doubt = TP && TP.ratioDoubt ? TP.ratioDoubt(src, m.index, m.index + m[0].length) : null;
        for (const [key, v] of [[`${a[0]}→${b[0]}`, k], [`${b[0]}→${a[0]}`, 1 / k]]) {
          if (!out.has(key)) out.set(key, []);
          if (doubt && !doubts.has(key)) doubts.set(key, doubt);
          // напечатанные значения сравниваются точно: 0,15 и 0,151 мл — два разных соотношения
          if (!out.get(key).some((w) => Math.abs(w - v) <= 1e-9 * Math.max(w, v))) out.get(key).push(v);
        }
      }
    }
    out.doubts = doubts;
    return out;
  }
  /** Сколько «основ таблицы» в сутки: приём и основа в одних единицах — делением; в разных — только через
   *  соотношение с этикетки; иначе доза не подтверждена (unresolved) и превышение не может быть «установленным». */
  function doseBasis(data) {
    const d = data.dosing || {}, b = data.amount_basis || {};
    const daily = d.units_per_intake != null || d.intakes_per_day != null ? (d.units_per_intake || 1) * (d.intakes_per_day || 1) : null;
    if (b.kind === "per_day") return { perDay: 1, perUnit: false, note: "количества — на суточную дозу", formula: "количества указаны на сутки" };
    const ic = unitClass(d.unit_name), unitName = d.unit_name || "ед.";
    const meas = basisMeasure(b.evidence);
    let qty, cls;
    if (meas) { qty = meas.qty; cls = meas.cls; }
    else { qty = b.kind === "per_serving" && b.units > 0 ? b.units : 1; cls = ic ? ic[0] : null; }
    const basisText = meas ? `«${meas.raw}»` : b.kind === "per_serving" ? `порцию из ${fmtFrac(qty)} ${unitName}` : `1 ${unitName}`;
    if (daily == null) return { perDay: 1, perUnit: true, note: `количества — на ${basisText}; приём не указан → 1 порция`, formula: "приём не указан" };
    // приём без единицы — в единицах основы (как напечатано в таблице)
    const dailyQty = ic ? daily * ic[1] : daily, dailyCls = ic ? ic[0] : cls;
    const show = `${fmtFrac(daily)} ${unitName}`;
    if (!cls || sameClass(dailyCls, cls)) {
      const perDay = dailyQty / qty;        // 1 капсула из 3 — ровно 1/3 порции; 0,15 мл при основе 0,15 мл — 1
      return { perDay, perUnit: true, note: `количества — на ${basisText}; в сутки ${show} → ${fmtFrac(perDay)} порц.`,
        formula: `${show} ÷ ${fmtFrac(qty)} ${cls || unitName} = ${fmtFrac(perDay)}` };
    }
    const eqs = unitEquivalences([d.evidence, b.evidence, data.transcript]), eq = eqs.get(`${dailyCls}→${cls}`);
    const doubt = eqs.doubts.get(`${dailyCls}→${cls}`);
    if (eq && eq.length === 1 && !doubt) {
      const inBasis = dailyQty * eq[0], perDay = inBasis / qty;
      return { perDay, perUnit: true, note: `количества — на ${basisText}; в сутки ${show} = ${fmtFrac(inBasis)} ${cls} (соотношение напечатано на этикетке) → ${fmtFrac(perDay)} порц.`,
        formula: `${show} × ${fmtFrac(eq[0])} ${cls}/${dailyCls} ÷ ${fmtFrac(qty)} ${cls} = ${fmtFrac(perDay)}` };
    }
    // единицы не связаны: число в поле — только предположение; итог по дозе — «возможно», не «установлено»
    const guess = b.kind === "per_serving" && b.units > 0 ? daily / b.units : daily;
    const why = doubt ? `соотношение ${dailyCls} и ${cls} напечатано с оговоркой (${doubt})` : eq ? `на этикетке разные соотношения ${dailyCls} и ${cls}`
      : `соотношение «${dailyCls}» и «${cls}» на этикетке не найдено`;
    return { perDay: guess, perUnit: true, unresolved: `приём в «${unitName}», а количества — на ${basisText}: ${why}`,
      note: `количества — на ${basisText}; приём ${show} — ${why}; в поле ${fmtFrac(guess)} — предположение, проверьте`, formula: null };
  }
  /** Анкета → продукт для движка: вещества с количеством, перечень состава, приёмов в сутки, на что указаны количества. */
  /** Доля вещества у носителя из названия на этикетке (аудит 17.12, D03): ИИ перевёл «Эвкалиптовое масло (лимонен 12,15%)»
   *  как «эвкалиптовое масло (лимонен)» — без доли правила посчитали бы массу масла (269 мг) как лимонен. */
  const SHARE_IN_NAME = /\(([^()%\d][^()%]*?\s*[-–—:]?\s*\d{1,2}(?:[.,]\d+)?\s*%)\s*\)/u;
  // «Всего Омега-3 ПНЖК» → ИИ: «омега-3 ПНЖК»; «Другие омега-3» — часть итога (аудит 17.12, D08): метку строки сохраняем
  const TOTAL_WORD = /(?<![а-яa-z])(?:всего|итого|общ(?:ее|ая|ий|ие|их)|суммарно|total)(?![а-яa-z])|,\s*в\s+(?:том\s+числе|т\.\s?ч\.?)\s*:?\s*$/iu;
  const OTHER_WORD = /^[\s–—-]*(?:другие|прочие|остальные|иные|other)(?![а-яa-z])/iu;
  function keepShare(name, original, log) {
    const before = name;
    if (TOTAL_WORD.test(String(original || "")) && !TOTAL_WORD.test(name)) name = `Всего ${name}`;
    else if (OTHER_WORD.test(String(original || "")) && !OTHER_WORD.test(name)) name = `Другие ${name}`;
    if (name !== before && log) log.push(`  метка строки из названия на этикетке: «${before}» → «${name}»`);
    const m = SHARE_IN_NAME.exec(String(original || ""));
    if (!m || /%/.test(name)) return name;
    const out = /\([^()]*\)\s*$/u.test(name) ? name.replace(/\([^()]*\)\s*$/u, `(${m[1]})`) : `${name} (${m[1]})`;
    if (log) log.push(`  доля вещества из названия на этикетке: «${name}» → «${out}»`);
    return out;
  }
  /** D15: ИИ сам пишет, что текст обрезан / неполный, или в расшифровке ≥2 оборванных слов («дозиров...») —
   *  причина (для «отсутствие надписи не доказано»), иначе "". */
  const PARTIAL_RE = /обрез|неполн|не\s+полност|не\s+попал|за\s+(?:пределами\s+)?кадр|оборван|часть\s+текста\s+не\s+(?:вид|чита)/iu;
  function partialReason(data) {
    const notes = [...((data && data.doubts) || []), ...(((data && data.packaging) || {}).legibility || [])].map(String).filter((x) => PARTIAL_RE.test(x));
    if (notes.length) return notes[0].trim().slice(0, 140);
    const frags = String((data && data.transcript) || "").match(/[а-яёa-z]{2,}(?:\.\.\.|…)(?=$|[\s),;:])/giu) || [];
    return frags.length >= 2 ? `оборванные слова в распознанном тексте: ${frags.slice(0, 3).join(", ")}` : "";
  }
  /** Что видно на изображении (знак ЕАС, «Честный знак», маркировка материала) и неполнота текста — факты для проверки этикетки. */
  function factsOf(data) {
    const pk = data.packaging, part = partialReason(data);
    if (!pk && !part) return null;
    return { ...(pk ? { eac: pk.eac_mark, datamatrix: pk.datamatrix, pack: pk.pack_marks } : {}), ...(part ? { partial: part } : {}) };
  }
  function toProduct(data, cfg, engine) {
    const log = [], d = data.dosing || {}, b = data.amount_basis || {};
    const db = doseBasis(data);
    const perDay = db.perDay, perUnit = db.perUnit, basisNote = db.note;
    log.push(`Дозировка: приём ${d.units_per_intake ?? "?"} × ${d.intakes_per_day ?? "?"} в день (${d.unit_name || "ед."}); основа «${b.kind || "unknown"}»` +
      `${b.units ? ` (${b.units} ед.)` : ""} → приёмов в сутки для проверки ${perDay}, количества ${perUnit ? "на приём" : "на сутки"}. ${basisNote}`);
    const ingredients = [];
    for (const a of data.actives || []) {
      const unit = normUnit(a.unit, cfg), amount = a.amount != null && unit ? +a.amount : null;
      const name = keepShare(a.name_ru || a.name, a.name, log);
      const label_pct = a.percent != null && a.percent_basis === "АУП" ? +a.percent : null;
      const n = engine && engine.findNutrient(name) || engine && engine.findNutrient(a.name);
      log.push(`  вещество «${a.name}» → «${name}» ${amount ?? "—"} ${unit || a.unit || ""}${a.alt ? ` (${a.alt})` : ""}` +
        `${a.percent != null ? `, ${a.percent}% от ${a.percent_basis || "?"}${label_pct == null ? " — не АУП, сверка процента не выполняется" : ""}` : ""}` +
        ` → ${n ? `нормируемое: ${n.id} (${n.name})` : "нет в справочнике норм"}`);
      const rr = amount != null && a.reread && (a.reread.status === "confirmed" || a.reread.status === "conflict") ? rereadMark(a.reread) : null;
      if (rr) log.push(`    повторное чтение строки по фрагменту фото: ${rr.status === "confirmed" ? "число подтверждено" : `прочитано ${rr.second.map((x) => `${dec(x.amount)} ${x.unit}`).join(" / ") || "без количества"} — расхождение`}`);
      ingredients.push({ name, amount, unit: amount != null ? unit : null, label_pct, raw: a.evidence || `${a.name} ${a.amount ?? ""} ${a.unit ?? ""}`, source: "ai",
        ...(rr ? { reread: rr } : {}) });
    }
    for (const g of data.ingredients || []) {
      let name = g.name;
      if (g.function && !name.toLowerCase().includes(String(g.function).toLowerCase())) name += ` (${g.function})`;
      else if (g.role === "excipient" && !/\(/.test(name)) name += " (вспомогательное)";
      ingredients.push({ name, amount: null, unit: null, label_pct: null, raw: g.name, role: g.role, source: "ai" });
    }
    if (data.packaging) log.push(`Упаковка: знак ЕАС — ${data.packaging.eac_mark}, DataMatrix — ${data.packaging.datamatrix}, маркировка материала — ${data.packaging.pack_marks || "?"}` +
      `${(data.packaging.claims || []).length ? `; заявления: ${data.packaging.claims.join("; ")}` : ""}`);
    log.push(`Перечень состава: ${(data.ingredients || []).length} (действующих ${(data.ingredients || []).filter((g) => g.role === "active").length}, ` +
      `вспомогательных ${(data.ingredients || []).filter((g) => g.role === "excipient").length})`);
    const p = data.product || {};
    return { name: p.name ? `«${String(p.name).replace(/^[«"\s]+|[»"\s]+$/g, "")}»` : null, ingredients, units_per_day: perDay, amounts_per_unit: perUnit,
      dose_unverified: db.unresolved || null, dose_formula: db.formula,
      label_text: data.transcript || "", sections: data.sections || [], basisNote, log,
      // что видно на изображении упаковки — знак ЕАС и код «Честный знак» (для проверки этикетки)
      facts: factsOf(data) };
  }

  /** Вещества, которые правила нашли в тексте с количеством, а ИИ не вернул совсем (только нормируемые — по справочнику). */
  /** Число вещества взято из строки другого вещества: название в ответе ИИ — «Витамин Е», а строка таблицы в цитате —
   *  «Холин | 82,5 мг | 165 мг» (реоценка .17, перестановка названий). Сравниваются нормируемые вещества по справочнику;
   *  нераспознанное название строки — не конфликт. → [«…»] */
  function bindingConflicts(data, engine) {
    const out = [];
    for (const a of (data && data.actives) || []) {
      const ev = String(a.evidence || ""), label = (/^\s*([^|\d]{2,80}?)\s*(?:\||\d)/u.exec(ev) || [])[1];
      if (!label || a.amount == null) continue;
      const n1 = engine.findNutrient(a.name_ru || a.name || ""), n2 = engine.findNutrient(label);
      if (n1 && n2 && n1.id !== n2.id) out.push(`«${a.name_ru || a.name}»: число взято из строки «${ev.slice(0, 60)}» (это ${n2.name})`);
    }
    return out;
  }
  function missedActives(aiProduct, parsed, engine) {
    // у ИИ вещество должно быть с количеством: только в перечне состава — доза не проверится
    const ids = new Set(aiProduct.ingredients.filter((i) => i.amount != null).map((i) => (engine.findNutrient(i.name) || {}).id).filter(Boolean));
    const out = new Map();
    for (const p of parsed.ingredients.filter((i) => i.amount != null)) {
      const n = engine.findNutrient(p.name);
      if (n && !ids.has(n.id) && !out.has(n.id)) out.set(n.id, { name: n.name, raw: `${p.name} ${p.amount} ${p.unit}` });
    }
    return [...out.values()];
  }

  // количества одного вещества: ключ → список «число единица»; масса — в мкг, чтобы 0,5 мг = 500 мкг
  const MASS = { "г": 1e6, "мг": 1e3, "мкг": 1 };
  const valueKey = (i) => (MASS[i.unit] ? `${+(i.amount * MASS[i.unit]).toPrecision(12)} мкг` : `${+(+i.amount).toPrecision(12)} ${i.unit}`);
  const showAmt = (i) => `${String(i.amount).replace(".", ",")} ${i.unit}`;
  function amountsBy(ings, engine) {
    const key = (i) => { const n = engine.findNutrient(i.name); return n ? n.id : i.name.toLowerCase(); };
    const out = new Map();
    for (const i of ings.filter((x) => x.amount != null && x.unit)) {
      const k = key(i);
      if (!out.has(k)) out.set(k, { name: (engine.findNutrient(i.name) || {}).name || i.name, items: [] });
      out.get(k).items.push(i);
    }
    return out;
  }
  /** Сравнение с разбором текста правилами (запасной способ) — для отладки: что нашёл ИИ и чего не нашли правила.
      Вещество несколько раз («цинк 10 мг, цинк 5 мг») — все количества, а не последнее. */
  function compareWithParser(aiProduct, parsed, engine) {
    const A = amountsBy(aiProduct.ingredients, engine), P = amountsBy(parsed.ingredients, engine);
    const list = (xs) => xs.map((i) => `${i.amount} ${i.unit}`).join(" + ");
    const lines = [];
    for (const [k, a] of A) {
      const p = P.get(k);
      const eq = p && [...new Set(a.items.map(valueKey))].sort().join() === [...new Set(p.items.map(valueKey))].sort().join();
      lines.push(!p ? `  + ${k}: только ИИ — ${list(a.items)}` : eq ? `  = ${k}: ${list(a.items)}` : `  ≠ ${k}: ИИ ${list(a.items)}, правила ${list(p.items)}`);
    }
    for (const [k, p] of P) if (!A.has(k)) lines.push(`  − ${k}: только правила — ${list(p.items)}`);
    return lines;
  }
  // строка вещества в тексте этикетки: от названия до конца строки таблицы (перенос, «. Заглавная»), до повтора
  // названия или названия другого вещества → множества «число единица» (масса — в мкг) каждой такой строки
  const ROW_PAIR = /(\d+(?:[.,]\d+)?)\s*(мкг|мг|г|mcg|mg|µg|μg|g)(?![\p{L}])/giu;
  const ROW_UNIT = { "мкг": "мкг", mcg: "мкг", "µg": "мкг", "μg": "мкг", "мг": "мг", mg: "мг", "г": "г", g: "г" };
  function rowAmounts(text, name, others) {
    const src = String(text || ""), low = src.toLowerCase(), key = String(name || "").toLowerCase().trim(), out = [];
    if (key.length < 3) return out;
    for (let i = low.indexOf(key); i >= 0; i = low.indexOf(key, i + key.length)) {
      let row = src.slice(i + key.length, i + key.length + 240);
      const ends = [row.search(/\n|\.\s+(?=[A-ZА-ЯЁ])/u), row.toLowerCase().indexOf(key),
        ...others.map((o) => row.toLowerCase().indexOf(o))].filter((j) => j >= 0);
      if (ends.length) row = row.slice(0, Math.min(...ends));
      out.push(new Set([...row.matchAll(ROW_PAIR)].map((m) => valueKey({ amount: +m[1].replace(",", "."), unit: ROW_UNIT[m[2].toLowerCase()] }))));
    }
    return out;
  }
  /** Количества ИИ и правил — разные столбцы ОДНОЙ строки вещества («Витамин Е | 25 мг | 50 мг»: 1 капсула | 2 капсулы):
      это выбор столбца, а не ошибка чтения; верность столбца проверяют основа количеств и приём в сутки. */
  function sameRowColumns(text, a, p, names) {
    const own = new Set(p.items.concat(a.items).map((i) => i.name.toLowerCase().trim()));
    const others = [...names].filter((n) => n.length >= 4 && !own.has(n) && ![...own].some((o) => o.includes(n)));
    const want = [...new Set([...a.items, ...p.items].map(valueKey))];
    return p.items.some((i) => rowAmounts(text, i.name, others).some((row) => want.every((v) => row.has(v))));
  }
  /** Суточное количество вещества у ИИ и у правил одно и то же (количество × множитель основы). Без приёма по тексту
      (rulesDose нет или не найден) — сравнить нечем: выбор колонки принимается, как раньше. */
  function sameDaily(a, p, aiProduct, rulesDose) {
    if (!rulesDose || !rulesDose.found) return true;
    const mass = (i) => (MASS[i.unit] ? +i.amount * MASS[i.unit] : null);
    const sum = (items) => (items.every((i) => mass(i) != null) ? items.reduce((t, i) => t + mass(i), 0) : null);
    const av = sum(a.items), pv = sum(p.items);
    if (av == null || pv == null) return true;
    const ka = aiProduct.amounts_per_unit ? +aiProduct.units_per_day : 1, kp = rulesDose.perUnit ? +rulesDose.perDay : 1;
    if (!(ka > 0) || !(kp > 0)) return true;
    return Math.abs(av * ka - pv * kp) <= 0.02 * Math.max(av * ka, pv * kp);
  }
  /** Расхождения продукта из анкеты ИИ с разбором того же текста правилами: у вещества другие количества
      (другая колонка, единица, МЕ вместо мкг, пропущен повтор), другая основа количеств, другой приём в сутки.
      rulesDose — BadTextPrep.dosing(текст). → [{ kind: "amount" | "basis" | "dose", … }] */
  function mismatches(aiProduct, parsed, engine, rulesDose) {
    const out = [], A = amountsBy(aiProduct.ingredients, engine), P = amountsBy(parsed.ingredients, engine);
    const names = new Set([...A.values(), ...P.values()].flatMap((x) => x.items.map((i) => i.name.toLowerCase().trim())));
    for (const [k, p] of P) {
      const a = A.get(k);
      if (!a || !engine.findNutrient(p.items[0].name)) continue;          // нет у ИИ совсем — см. missedActives
      const av = new Set(a.items.map(valueKey)), pv = new Set(p.items.map(valueKey));
      if (av.size === pv.size && [...av].every((v) => pv.has(v))) continue;
      // другая колонка той же строки («1 капсула | 2 капсулы») — не ошибка чтения, если суточное количество то же:
      // ИИ 100 мг «на 2 капсулы, 1 порция в сутки» = правила 50 мг «на 1 капсулу, 2 в сутки». Колонка «2 капсулы» при
      // основе «на 1 капсулу, 2 в сутки» — удвоенная доза (живой прогон .15, Хепалекс): это расхождение
      if (sameRowColumns(parsed.label_text, a, p, names) && sameDaily(a, p, aiProduct, rulesDose)) continue;
      out.push({ kind: "amount", id: k, name: p.name, ai: a.items.map(showAmt).join(" + "), text: p.items.map(showAmt).join(" + ") });
    }
    if (rulesDose && rulesDose.found) {
      const from = rulesDose.from ? ` («${String(rulesDose.from).slice(0, 80)}»)` : "";
      // «на суточную дозу» и «на 1 порцию, 1 порция в сутки» («Содержание в суточной порции (10 г)», 10 г 1 раз в день) —
      // один и тот же множитель: расхождения нет
      const mult = (perUnit, perDay) => (perUnit ? +perDay : 1);
      if (aiProduct.amounts_per_unit !== rulesDose.perUnit
          && Math.abs(mult(aiProduct.amounts_per_unit, aiProduct.units_per_day) - mult(rulesDose.perUnit, rulesDose.perDay)) > 1e-9)
        out.push({ kind: "basis", ai: aiProduct.amounts_per_unit, text: rulesDose.perUnit });
      else if (aiProduct.amounts_per_unit) {
        const r = rulesDose.perDay, x = aiProduct.units_per_day;
        if (Math.abs(r - x) > 1e-6 * Math.max(1, r)) out.push({ kind: "dose", ai: x, text: r, from, note: rulesDose.note || "" });
      }
    }
    return out;
  }
  const BASIS = (perUnit) => (perUnit ? "на единицу или порцию" : "на суточную дозу");
  /** Те же расхождения — предупреждениями к анкете (шаг «Текст», карточка «Как ИИ прочитал»). */
  function crossCheck(aiProduct, parsed, engine, rulesDose, data) {
    const d = (data && data.dosing) || {}, aiHas = d.units_per_intake != null || d.intakes_per_day != null;
    return mismatches(aiProduct, parsed, engine, rulesDose).map((m) => m.kind === "amount"
      ? { level: "warning", field: "actives", message: `«${m.name}»: ИИ прочитал ${m.ai}, а в тексте этикетки (разбор правилами) — ${m.text}. Сверьте количество, единицу и колонку с фото` }
      : m.kind === "basis"
        ? { level: "warning", field: "amount_basis", message: `на что указаны количества: по анкете ИИ — ${BASIS(m.ai)}, по тексту этикетки (правила) — ${BASIS(m.text)}. Проверьте заголовок таблицы содержания` }
        : !aiHas
          ? { level: "warning", field: "dosing", message: `ИИ не нашёл режим приёма, а в тексте он есть${m.from} → ${fmtFrac(m.text)} в сутки — проверьте` }
          : { level: "warning", field: "dosing", message: `приём в сутки: по анкете ИИ — ${fmtFrac(m.ai)}, по тексту этикетки (правила) — ${fmtFrac(m.text)}${m.from}` +
            `${m.note ? `; ${m.note}` : ""}. Сверьте режим приёма и группу потребителей` });
  }
  /** Расхождения, оставшиеся в проверяемом продукте (после правок на шаге «Текст»), — замечанием в итог проверки:
      заключение по дозе, посчитанной из спорного числа, — не «соответствует» и не окончательное «не соответствует». */
  function textFindings(product, parsed, engine, rulesDose) {
    const basis = "Сверка распознавания ИИ с текстом этикетки";
    return mismatches(product, parsed, engine, rulesDose).map((m) => m.kind === "amount"
      ? { level: "warning", code: `ai_text_mismatch:${m.id}`, basis,
          message: `«${m.name}»: в проверке ${m.ai} (прочитано ИИ или исправлено вручную), а в тексте этикетки — ${m.text}. Заключение по этому веществу предварительное: ` +
            "сверьте количество с этикеткой и исправьте на шаге «Текст» число или текст" }
      : m.kind === "basis"
        ? { level: "warning", code: "ai_text_mismatch:basis", basis,
            message: `Количества в проверке — ${BASIS(m.ai)}, а по тексту этикетки — ${BASIS(m.text)}. Сверьте заголовок таблицы содержания и отметку «количества на единицу» на шаге «Текст»` }
        : { level: "warning", code: "ai_text_mismatch:dose", basis,
            message: `Приём в сутки в проверке — ${fmtFrac(m.ai)}, а по тексту этикетки — ${fmtFrac(m.text)}${m.from}${m.note ? ` (${m.note})` : ""}. ` +
              "Дозы посчитаны по значению из проверки — сверьте режим приёма и группу потребителей" });
  }
  /** Число вещества расходится с текстом этикетки (ai_text_mismatch:<id>): превышение, посчитанное из спорного числа, —
      «возможно», а не нарушение (как при неподтверждённой дозе, но только для этого вещества). Меняет findings на месте. */
  const disputedIds = (extra) => new Set((extra || []).map((f) => /^ai_text_mismatch:(.+)$/.exec(f.code))
    .filter((m) => m && m[1] !== "basis" && m[1] !== "dose").map((m) => m[1]));
  /** Спорен режим приёма или основа количеств (ai_text_mismatch:dose/basis) — под вопросом суточная доза всех веществ. */
  const doseDisputed = (extra) => (extra || []).some((f) => /^ai_text_mismatch:(?:dose|basis)$/.test(f.code || ""));
  // группа — без числа приёмов: «Дети с 4 лет (1 в сутки)» и «… (2 в сутки)» — одна группа при разном приёме
  const overKey = (f) => `${f.code}|${String(f.group || "").replace(/\s*\([^()]*в сутки\)\s*$/u, "")}`;
  /** Нарушения, которые не зависят от спорного числа (ТЗ .20): тот же продукт, но у спорных веществ — количества из текста
   *  этикетки (разбор правилами), при спорном приёме — приём из текста (rulesDose). Превышение, которое есть и так,
   *  доказано обоими чтениями — сверка его не смягчает. → Set ключей «код|группа» критичных превышений. */
  function provenByText(product, parsed, engine, extra, rulesDose = null) {
    const ids = disputedIds(extra), dose = doseDisputed(extra) && !product.dose_confirmed && rulesDose;
    if ((!ids.size && !dose) || !parsed) return new Set();
    const nid = (i) => { const n = i.amount != null && i.unit ? engine.findNutrient(i.name) : null; return n ? n.id : null; };
    const alt = { ...product, ingredients: [...product.ingredients.filter((i) => !ids.has(nid(i))), ...(parsed.ingredients || []).filter((i) => ids.has(nid(i)))] };
    if (dose) {
      for (const k of ["units_per_day_min", "regimens", "dose_min_only", "dose_unverified"]) delete alt[k];
      Object.assign(alt, { units_per_day: +rulesDose.perDay, amounts_per_unit: !!rulesDose.perUnit },
        rulesDose.groups ? { regimens: rulesDose.groups } : {}, rulesDose.unverified ? { dose_unverified: rulesDose.unverified } : {},
        rulesDose.minOnly ? { dose_min_only: rulesDose.minOnly } : {});
    }
    let rep;
    try { rep = engine.analyze(alt); } catch { return new Set(); }
    return new Set(rep.findings.filter((f) => f.level === "critical" && /^(?:over_upper|child_over):/.test(f.code || "")).map(overKey));
  }
  /** Превышение по числу, которое расходится с текстом этикетки, — «возможно», если оно держится только на спорном числе.
   *  Спорный режим приёма (doseOpen) — так же для всех веществ; число приёмов, которое указал человек, спорным не считается.
   *  proven — превышения, установленные и по числу из текста (provenByText): остаются нарушением. */
  function demoteDisputed(findings, extra, proven = null, { doseConfirmed = false } = {}) {
    const ids = disputedIds(extra), doseOpen = doseDisputed(extra) && !doseConfirmed;
    if (!ids.size && !doseOpen) return 0;
    let n = 0;
    for (const f of findings) {
      const m = f.level === "critical" && /^(over_upper|child_over):(.+)$/.exec(f.code || "");
      if (!m || (!ids.has(m[2]) && !doseOpen)) continue;
      const amount = ids.has(m[2]);
      if (proven && proven.has(overKey(f))) {
        if (!/Превышение есть и по /.test(f.message || "")) f.message = `${String(f.message || "").replace(/\.?\s*$/, "")}. Превышение есть и по ${
          !doseOpen ? "числу" : amount ? "числу и приёму" : "приёму"} из текста этикетки — вывод не зависит от спорного чтения`;
        continue;
      }
      f.level = "warning"; f.code = `${m[1]}_possible:${m[2]}`;
      f.message = `${String(f.message || "").split(" — ")[0]} — ${amount ? "число этого вещества расходится с текстом этикетки: превышение возможно, но не установлено; сверьте количество и колонку таблицы"
        : "приём в сутки или основа количеств расходится с текстом этикетки: превышение возможно, но не установлено; сверьте режим приёма на шаге «Текст»"}`;
      n++;
    }
    return n;
  }
  /** Сверка проверки по анкете ИИ с текстом этикетки — одна для проверки по одному, пакета, истории и повтора по журналу
   *  (tools/audit_replay.js): замечания о расхождениях, превышения по спорным данным — «возможно» (rep.findings — на месте).
   *  prep — BadTextPrep. → { extra, softened, proven } ; extra добавляет вызывающий (mergeFindings). */
  function reconcile(rep, product, text, engine, prep) {
    const parsed = engine.productFromText(text), dose = prep.dosing(prep.stripWebNoise(text).text);
    const extra = textFindings(product, parsed, engine, dose);
    if (!extra.length) return { extra, softened: 0, proven: 0 };
    const proven = provenByText(product, parsed, engine, extra, dose);
    return { extra, softened: demoteDisputed(rep.findings, extra, proven, { doseConfirmed: !!product.dose_confirmed }), proven: proven.size };
  }
  // ---------- D09: повторное чтение спорных строк по координатам (вырезка из исходного фото, без первого ответа) ----------
  const REREAD_MASS = { "г": 1e6, "мг": 1e3, "мкг": 1 };
  const sameAmount = (a, b) => a.unit === b.unit ? same(+a.amount, +b.amount)
    : REREAD_MASS[a.unit] && REREAD_MASS[b.unit] ? same(a.amount * REREAD_MASS[a.unit], b.amount * REREAD_MASS[b.unit]) : false;
  /** То, что движку нужно знать о повторном чтении строки: статус, первое и повторное значения, строка как прочитана. */
  function rereadMark(r) {
    return { status: r.status, first: r.first, second: r.amounts || [], row_text: r.row_text || "", coords: !!r.coords, ...(r.full_retry ? { full_retry: true } : {}) };
  }
  /** Какие строки перечитать: число расходится с % на этикетке (amount_check — в т.ч. «такое же число у соседней строки»),
      затем строки, по которым сделан вывод о нарушении (превышение ВДУ, превышение для детей). → [{ index, name, image, box, reason, nutrient }] */
  function rereadTargets(data, product, report, engine, cfg) {
    const actives = data.actives || [], ings = product.ingredients || [];
    const want = new Map();
    const order = (cfg.reasons || []);
    for (const f of report.findings || []) {
      const m = /^([a-z_]+):(.+)$/.exec(f.code || "");
      if (!m) continue;
      const reason = order.find((r) => r.codes.includes(m[1]) && (!r.levels || r.levels.includes(f.level)));
      if (!reason) continue;
      const prev = want.get(m[2]);
      if (!prev || order.indexOf(reason) < order.indexOf(prev)) want.set(m[2], reason);
    }
    const out = [];
    actives.forEach((a, i) => {
      const ing = ings[i];
      if (!ing || ing.amount == null || !ing.unit) return;
      const n = engine.findNutrient(ing.name) || engine.findNutrient(a.name);
      const reason = n && want.get(n.id);
      if (!reason) return;
      out.push({ index: i, name: String(a.name || a.name_ru || ing.name), nutrient: n.id, reason: reason.id, rank: order.indexOf(reason),
        image: Number.isInteger(a.image) ? a.image : null, box: Array.isArray(a.box) ? a.box : [] });
    });
    return out.sort((x, y) => x.rank - y.rank || x.index - y.index).slice(0, cfg.max_rows || 6);
  }
  /** Рамка строки от модели → прямоугольник вырезки в пикселях исходного фото.
      region — какая часть исходного фото ушла модели этим изображением: { x, y, w, h, sentW, sentH }.
      box — [x0, y0, x1, y1] в долях ширины и высоты изображения (если модель дала пиксели отправленного изображения — пересчёт).
      По высоте — строка и по pad_rows её высоты сверху и снизу (не меньше min_pad высоты изображения), по ширине — всё изображение:
      колонка количества бывает далеко справа, а рамки моделей по горизонтали неточны. Без рамки — всё изображение (coords: false). */
  function rereadRect(region, box, cfg) {
    const whole = { x: region.x, y: region.y, w: region.w, h: region.h, coords: false };
    if (!Array.isArray(box) || box.length !== 4 || !box.every((v) => Number.isFinite(+v))) return whole;
    let [x0, y0, x1, y1] = box.map(Number);
    if (Math.max(x0, y0, x1, y1) > 1.0001) {
      if (!(region.sentW > 0 && region.sentH > 0) || x1 > region.sentW * 1.02 || y1 > region.sentH * 1.02) return whole;
      x0 /= region.sentW; x1 /= region.sentW; y0 /= region.sentH; y1 /= region.sentH;
    }
    const cl = (v) => Math.min(1, Math.max(0, v));
    [x0, y0, x1, y1] = [cl(x0), cl(y0), cl(x1), cl(y1)];
    if (!(y1 > y0) || !(x1 > x0)) return whole;
    const rowH = Math.max((y1 - y0) * region.h, (cfg.min_row || 0.012) * region.h);
    const cy = (y0 + y1) / 2 * region.h;
    const pad = Math.max(rowH * (cfg.pad_rows ?? 2.5), (cfg.min_pad ?? 0.05) * region.h);
    const top = Math.max(0, cy - rowH / 2 - pad), bottom = Math.min(region.h, cy + rowH / 2 + pad);
    return { x: region.x, y: region.y + Math.round(top), w: region.w, h: Math.max(1, Math.round(bottom - top)), coords: true };
  }
  /** Запрос повторного чтения: только название вещества и вырезка — без числа, цитаты и строки первого ответа. */
  function buildRereadRequest(cfg, model, items, strict = true) {
    const content = [{ type: "text", text: cfg.prompt }];
    items.forEach((it, k) => {
      content.push({ type: "text", text: `Фрагмент ${k + 1}: вещество «${it.name}»` });
      content.push({ type: "image_url", image_url: { url: it.url } });
    });
    const body = { model, temperature: 0, messages: [{ role: "user", content }] };
    if (strict) body.response_format = { type: "json_schema", json_schema: { name: "bad_reread", strict: true, schema: cfg.schema } };
    else body.messages[0].content[0].text += "\n\nОтветь ТОЛЬКО JSON-объектом по этой схеме, без пояснений:\n" + JSON.stringify(cfg.schema);
    return body;
  }
  /** Ответ повторного чтения → отметки у строк анкеты (data.actives[i].reread) и замечания для шага «Текст».
      Число подтверждено, если в перечитанной строке есть то же количество (с учётом мг/мкг/г): в строке бывает два столбца
      (на 1 и на 2 капсулы) — выбор столбца проверяется отдельно, здесь — только что число из этой строки. */
  function applyReread(data, targets, reply, cfg) {
    const rows = (reply && Array.isArray(reply.rows)) ? reply.rows : [];
    const checks = [];
    targets.forEach((t, k) => {
      const a = (data.actives || [])[t.index];
      if (!a) return;
      const first = { amount: +a.amount, unit: normUnit(a.unit, cfg) || String(a.unit || "") };
      const row = rows.find((r) => r && +r.fragment === k + 1) || null;
      const amounts = ((row && Array.isArray(row.amounts)) ? row.amounts : [])
        .filter((x) => x && Number.isFinite(+x.amount) && +x.amount > 0)
        .map((x) => ({ amount: +x.amount, unit: normUnit(x.unit, cfg) || String(x.unit || "") }));
      // D3: в справочнике vit_d 10 мкг = 400 МЕ. Для других веществ пересчёт не применяется.
      const d3 = /^витамин\s*[дd]3$/iu.test(String(t.name || "").trim());
      const mass = (x) => d3 && x.unit === "МЕ" ? { amount: x.amount / 40, unit: "мкг" } : x;
      const status = t.error ? "failed" : !row || row.found === false ? "not_found" : !amounts.length ? "no_amount"
        : row.found === true && row.legible === true && amounts.every((x) => sameAmount(mass(x), mass(first))) ? "confirmed" : "conflict";
      a.reread = { status, reason: t.reason, fragment: k + 1, coords: !!t.coords, ...(t.full_retry ? { full_retry: true } : {}), row_text: row ? String(row.row_text || "") : "",
        legible: row ? row.legible !== false : null, amounts, first, ...(t.error ? { error: t.error } : {}) };
      const nm = a.name_ru || a.name, firstTxt = `${dec(first.amount)} ${first.unit}`;
      const where = t.full_retry ? "по всему исходному фото (рамка строки от ИИ на строку не попала)"
        : t.coords ? "по фрагменту фото с этой строкой" : "по исходному фото (модель не дала координат строки)";
      if (status === "confirmed")
        checks.push({ level: "info", field: `actives[${t.index}] ${nm}`, message: `количество ${firstTxt} подтверждено повторным чтением строки ${where}` +
          (row && row.row_text ? `: «${String(row.row_text).slice(0, 80)}»` : "") });
      else if (status === "conflict")
        checks.push({ level: "warning", field: `actives[${t.index}] ${nm}`, message: `повторное чтение строки ${where} дало ${amounts.map((x) => `${dec(x.amount)} ${x.unit}`).join(" / ")}` +
          (row && row.row_text ? ` («${String(row.row_text).slice(0, 80)}»)` : "") + `, а при чтении всей этикетки — ${firstTxt}: число не подтверждено, сверьте с фото и исправьте` });
      else
        checks.push({ level: "info", field: `actives[${t.index}] ${nm}`, message: `повторное чтение строки не подтвердило количество ${firstTxt} (${
          status === "failed" ? `ошибка: ${t.error}` : status === "no_amount" ? "в найденной строке нет количества" : "строка не найдена на фрагменте"}) — сверьте число с фото` });
    });
    return checks;
  }

  /** Текст, переданный ИИ (вставлен пользователем или взят из файла), — источник истины: числа, которых в нём нет,
      а в расшифровке ИИ есть, — ИИ «переписал» текст по-своему. → [числа] */
  function numbersNotIn(aiTranscript, source) {
    const src = numbers(source);
    return [...new Set((flat(aiTranscript).match(/\d+(?:\.\d+)?/g) || []))].filter((x) => !numVals(x).some((v) => src.has(v)));
  }

  return { buildRequest, parseReply, shapeError, validate, toProduct, rereadTargets, rereadRect, buildRereadRequest, applyReread, rereadMark, keepShare, partialReason, factsOf, doseBasis, unitEquivalences, bindingConflicts, compareWithParser, mismatches, crossCheck, textFindings, demoteDisputed, provenByText, reconcile, missedActives, numbersNotIn, normUnit, flat, fmtFrac };
});
