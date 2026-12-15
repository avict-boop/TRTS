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
  const flat = (s) => String(s || "").toLowerCase().replace(/ё/g, "е").replace(/(\d)\s+(?=\d{3}\b)/g, "$1").replace(/(\d),(\d)/g, "$1.$2")
    .replace(/[«»"“”„'`’|*¹²³⁴⁵]/g, " ").replace(/\s+/g, " ").trim();

  /** Единица как напечатана → мг / мкг / г / МЕ / КОЕ (или null, если неизвестна). */
  function normUnit(u, cfg) {
    if (!u) return null;
    const k = String(u).toLowerCase().replace(/[.\s]/g, "").replace(/тэ$|рэ$|нэ$|дфэ$|te$|re$|ne$|dfe$|rae$/, "");
    return cfg.units[k] || null;
  }

  // числа текста как значения: «12,5» = 12.5; «100» не содержит «10»
  const numbers = (s) => new Set((flat(s).match(/\d+(?:\.\d+)?/g) || []).map(Number));
  // количество в тексте этикетки: «10 мг», «12,5 мкг», «500 МЕ»
  const AMOUNT_IN_TEXT = /\d+(?:[.,]\d+)?\s*(?:мг|мкг|ме|mg|mcg|µg|iu|кое|cfu)(?![\p{L}])/iu;

  /** Проверки ответа ИИ: подтверждения есть в тексте этикетки, количество совпадает с подтверждением,
      единицы известны, дозировка непротиворечива. */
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
      const ev = flat(a.evidence), amt = a.amount != null ? +a.amount : null;
      if (!ev) add("info", f, "нет подтверждения (evidence)");
      else {
        // количество должно быть в самой цитате: «Витамин D3 100 мкг» при количестве 10 — ошибка чтения
        const evNums = numbers(a.evidence);
        if (amt != null && evNums.size && !evNums.has(amt))
          add("warning", f, `количество ${a.amount} ${a.unit || ""} не совпадает с подтверждением «${String(a.evidence).slice(0, 60)}»`);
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
    for (const x of data.doubts || []) add("warning", "doubts", `ИИ сомневается: ${x}`);
    return out;
  }

  /** Анкета → продукт для движка: вещества с количеством, перечень состава, приёмов в сутки, на что указаны количества. */
  function toProduct(data, cfg, engine) {
    const log = [], d = data.dosing || {}, b = data.amount_basis || {};
    const daily = d.units_per_intake != null || d.intakes_per_day != null ? (d.units_per_intake || 1) * (d.intakes_per_day || 1) : null;
    let perDay = daily || 1, perUnit = true, basisNote;
    if (b.kind === "per_day") { perDay = 1; perUnit = false; basisNote = "количества — на суточную дозу"; }
    else if (b.kind === "per_serving" && b.units > 1) {
      perDay = daily ? Math.round((daily / b.units) * 100) / 100 : 1;
      basisNote = `количества — на порцию из ${b.units} ед.; ${daily ? `в сутки ${daily} ед. → ${perDay} порц.` : "приём не указан → 1 порция"}`;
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

  /** Сравнение с разбором текста правилами (запасной способ) — для отладки: что нашёл ИИ и чего не нашли правила. */
  function compareWithParser(aiProduct, parsed, engine) {
    const key = (i) => { const n = engine.findNutrient(i.name); return n ? n.id : i.name.toLowerCase(); };
    const A = new Map(aiProduct.ingredients.filter((i) => i.amount != null).map((i) => [key(i), i]));
    const P = new Map(parsed.ingredients.filter((i) => i.amount != null).map((i) => [key(i), i]));
    const lines = [];
    for (const [k, i] of A) { const p = P.get(k); lines.push(p ? (p.amount === i.amount && p.unit === i.unit ? `  = ${k}: ${i.amount} ${i.unit}` : `  ≠ ${k}: ИИ ${i.amount} ${i.unit}, правила ${p.amount} ${p.unit}`) : `  + ${k}: только ИИ — ${i.amount} ${i.unit}`); }
    for (const [k, p] of P) if (!A.has(k)) lines.push(`  − ${k}: только правила — ${p.amount} ${p.unit}`);
    return lines;
  }

  return { buildRequest, parseReply, validate, toProduct, compareWithParser, missedActives, normUnit, flat };
});
