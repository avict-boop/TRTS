/* Извлечение состава ИИ: модель заполняет анкету (JSON по схеме rules.json → ai_extract), программа проверяет ответ
   и превращает его в продукт для проверки по нормам. Нормы модель не проверяет — только понимает этикетку.
   Всё, что происходит, пишется в журнал (log) — для отладки задания ИИ на реальных этикетках. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.BadAIExtract = api;
})(typeof self !== "undefined" ? self : this, function () {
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
  /** Анкета → продукт для движка: вещества с количеством, перечень состава, приёмов в сутки, на что указаны количества. */
  function toProduct(data, cfg, engine) {
    const log = [], d = data.dosing || {}, b = data.amount_basis || {};
    const daily = d.units_per_intake != null || d.intakes_per_day != null ? (d.units_per_intake || 1) * (d.intakes_per_day || 1) : null;
    let perDay = daily || 1, perUnit = true, basisNote;
    if (b.kind === "per_day") { perDay = 1; perUnit = false; basisNote = "количества — на суточную дозу"; }
    else if (b.kind === "per_serving" && b.units > 1) {
      perDay = daily ? daily / b.units : 1;     // 1 капсула из 3 — ровно 1/3 порции, без округления до 0,33
      basisNote = `количества — на порцию из ${b.units} ед.; ${daily ? `в сутки ${daily} ед. → ${fmtFrac(perDay)} порц.` : "приём не указан → 1 порция"}`;
    } else basisNote = `количества — на 1 ед.; в сутки ${daily ?? "1 (не указано)"} ед.`;
    log.push(`Дозировка: приём ${d.units_per_intake ?? "?"} × ${d.intakes_per_day ?? "?"} в день (${d.unit_name || "ед."}); основа «${b.kind || "unknown"}»` +
      `${b.units ? ` (${b.units} ед.)` : ""} → приёмов в сутки для проверки ${perDay}, количества ${perUnit ? "на приём" : "на сутки"}. ${basisNote}`);
    const ingredients = [];
    for (const a of data.actives || []) {
      const unit = normUnit(a.unit, cfg), amount = a.amount != null && unit ? +a.amount : null;
      const name = a.name_ru || a.name;
      const label_pct = a.percent != null && a.percent_basis === "АУП" ? +a.percent : null;
      const n = engine && engine.findNutrient(name) || engine && engine.findNutrient(a.name);
      log.push(`  вещество «${a.name}» → «${name}» ${amount ?? "—"} ${unit || a.unit || ""}${a.alt ? ` (${a.alt})` : ""}` +
        `${a.percent != null ? `, ${a.percent}% от ${a.percent_basis || "?"}${label_pct == null ? " — не АУП, сверка процента не выполняется" : ""}` : ""}` +
        ` → ${n ? `нормируемое: ${n.id} (${n.name})` : "нет в справочнике норм"}`);
      ingredients.push({ name, amount, unit: amount != null ? unit : null, label_pct, raw: a.evidence || `${a.name} ${a.amount ?? ""} ${a.unit ?? ""}`, source: "ai" });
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
      label_text: data.transcript || "", sections: data.sections || [], basisNote, log,
      // что видно на изображении упаковки — знак ЕАС и код «Честный знак» (для проверки этикетки)
      facts: data.packaging ? { eac: data.packaging.eac_mark, datamatrix: data.packaging.datamatrix, pack: data.packaging.pack_marks } : null };
  }

  /** Вещества, которые правила нашли в тексте с количеством, а ИИ не вернул совсем (только нормируемые — по справочнику). */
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
  /** Расхождения продукта из анкеты ИИ с разбором того же текста правилами: у вещества другие количества
      (другая колонка, единица, МЕ вместо мкг, пропущен повтор), другая основа количеств, другой приём в сутки.
      rulesDose — BadTextPrep.dosing(текст). → [{ kind: "amount" | "basis" | "dose", … }] */
  function mismatches(aiProduct, parsed, engine, rulesDose) {
    const out = [], A = amountsBy(aiProduct.ingredients, engine), P = amountsBy(parsed.ingredients, engine);
    for (const [k, p] of P) {
      const a = A.get(k);
      if (!a || !engine.findNutrient(p.items[0].name)) continue;          // нет у ИИ совсем — см. missedActives
      const av = new Set(a.items.map(valueKey)), pv = new Set(p.items.map(valueKey));
      if (av.size === pv.size && [...av].every((v) => pv.has(v))) continue;
      out.push({ kind: "amount", id: k, name: p.name, ai: a.items.map(showAmt).join(" + "), text: p.items.map(showAmt).join(" + ") });
    }
    if (rulesDose && rulesDose.found) {
      const from = rulesDose.from ? ` («${String(rulesDose.from).slice(0, 80)}»)` : "";
      if (aiProduct.amounts_per_unit !== rulesDose.perUnit) out.push({ kind: "basis", ai: aiProduct.amounts_per_unit, text: rulesDose.perUnit });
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
          message: `«${m.name}»: в проверке ${m.ai} (прочитано ИИ), а в тексте этикетки — ${m.text}. Заключение по этому веществу предварительное: ` +
            "сверьте количество с этикеткой и исправьте на шаге «Текст» число или текст" }
      : m.kind === "basis"
        ? { level: "warning", code: "ai_text_mismatch:basis", basis,
            message: `Количества в проверке — ${BASIS(m.ai)}, а по тексту этикетки — ${BASIS(m.text)}. Сверьте заголовок таблицы содержания и отметку «количества на единицу» на шаге «Текст»` }
        : { level: "warning", code: "ai_text_mismatch:dose", basis,
            message: `Приём в сутки в проверке — ${fmtFrac(m.ai)}, а по тексту этикетки — ${fmtFrac(m.text)}${m.from}${m.note ? ` (${m.note})` : ""}. ` +
              "Дозы посчитаны по значению из проверки — сверьте режим приёма и группу потребителей" });
  }
  /** Текст, переданный ИИ (вставлен пользователем или взят из файла), — источник истины: числа, которых в нём нет,
      а в расшифровке ИИ есть, — ИИ «переписал» текст по-своему. → [числа] */
  function numbersNotIn(aiTranscript, source) {
    const src = numbers(source);
    return [...new Set((flat(aiTranscript).match(/\d+(?:\.\d+)?/g) || []))].filter((x) => !numVals(x).some((v) => src.has(v)));
  }

  return { buildRequest, parseReply, shapeError, validate, toProduct, compareWithParser, mismatches, crossCheck, textFindings, missedActives, numbersNotIn, normUnit, flat, fmtFrac };
});
