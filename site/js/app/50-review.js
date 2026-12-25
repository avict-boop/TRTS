  // ---------- шаг 3: распознанное в виде таблицы и разделов -------------------------------
  const UNITS = ["мг", "мкг", "г", "МЕ", "КОЕ"];
  const HEADER_RE = /^\s*([A-Za-zА-ЯЁа-яё][^:]{1,60}?)\s*:\s*(.*)$/u;

  /** Текст этикетки → разделы по заголовкам «Рекомендации: …», «Противопоказания: …» (без блока состава). */
  function splitSections(text, compositionBlock) {
    const skip = new Set(String(compositionBlock).split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
    const out = [];
    let cur = { title: "", body: [] };
    for (const line of String(text).split(/\r?\n/)) {
      const t = line.trim();
      if (!t || skip.has(t)) continue;
      const m = HEADER_RE.exec(t);
      if (m && !/\d\s*$/.test(m[1])) {
        if (cur.title || cur.body.length) out.push(cur);
        cur = { title: m[1], body: m[2] ? [m[2]] : [] };
      } else cur.body.push(t);
    }
    if (cur.title || cur.body.length) out.push(cur);
    return out.map((x) => ({ title: x.title, body: x.body.join("\n") }));
  }

  /** Приёмов в сутки по тексту: «по 2 капсулы 2 раза в день» → 4. */

  function compRow(c = {}) {
    const unit = el("select", { "aria-label": "Единица" }, el("option", { value: "" }, "ед."),
      ...UNITS.map((u) => { const o = el("option", { value: u }, u); if (u === c.unit) o.selected = true; return o; }));
    const row = el("div", { class: "comp-row" },
      el("input", { type: "text", class: "c-name", value: c.name || "", "aria-label": "Компонент", placeholder: "Название" }),
      el("input", { type: "text", class: "c-amount", value: c.amount != null ? String(c.amount).replace(".", ",") : "",
        inputmode: "decimal", "aria-label": "Количество", placeholder: "кол-во" }),
      unit,
      el("input", { type: "text", class: "c-pct", value: c.label_pct != null ? String(c.label_pct).replace(".", ",") : "",
        inputmode: "decimal", "aria-label": "% АУП на этикетке", placeholder: "—" }),
      el("button", { type: "button", class: "c-del", "aria-label": "Удалить компонент", title: "Удалить",
        onclick: () => { row.remove(); countComps(); } }, "×"));
    row.querySelector(".c-name").addEventListener("input", countComps);
    // «100–900 мг» и «-100 мг» на этикетке: пометка живёт, пока количество не исправлено вручную
    const amt = row.querySelector(".c-amount");
    if (c.amount_min != null) row.dataset.min = String(c.amount_min);
    if (c.negative) row.dataset.neg = "1";
    if (row.dataset.min || row.dataset.neg || c.textAmount) {
      amt.classList.add("c-flag");
      amt.title = c.negative ? "На этикетке перед числом минус — исправьте запись"
        : row.dataset.min ? `На этикетке диапазон ${String(c.amount_min).replace(".", ",")}–${amt.value} — дозы считаются по верхней границе`
        : `ИИ прочитал ${amt.value} ${c.unit || ""}, а в тексте этикетки — ${c.textAmount}: сверьте с этикеткой`;
      amt.addEventListener("input", () => { delete row.dataset.min; delete row.dataset.neg; amt.classList.remove("c-flag"); amt.title = ""; }, { once: true });
    }
    // повторное чтение строки по фрагменту фото (D09): отметка живёт, пока число, единица или название не исправлены вручную
    if (c.reread && (c.reread.status === "confirmed" || c.reread.status === "conflict")) {
      row.dataset.reread = JSON.stringify(c.reread);
      if (c.reread.status === "conflict") {
        amt.classList.add("c-flag");
        amt.title = `Прочитано по-разному: ${amt.value} ${c.unit || ""} (вся этикетка) и ${(c.reread.second || []).map((x) => `${String(x.amount).replace(".", ",")} ${x.unit}`).join(" / ")} ` +
          `(повторно, ${c.reread.full_retry ? "по всему фото" : "по фрагменту фото"}${c.reread.row_text ? `: «${c.reread.row_text}»` : ""}) — сверьте с фото`;
      } else amt.title = amt.title || "Число подтверждено повторным чтением строки по фрагменту фото";
      const drop = () => { delete row.dataset.reread; if (!row.dataset.min && !row.dataset.neg && !c.textAmount) { amt.classList.remove("c-flag"); amt.title = ""; } };
      amt.addEventListener("input", drop, { once: true }); unit.addEventListener("change", drop, { once: true });
      row.querySelector(".c-name").addEventListener("input", drop, { once: true });
    }
    // раздел этикетки (0 — «Состав», 1+ — таблицы содержания): по нему строки суммируются или сверяются
    row.dataset.block = String(c.block || 0);
    if (c.role) row.dataset.role = c.role;
    return row;
  }
  /** Перечень состава («Состав: инозит; тримагния цитрат; …») — без количеств по определению: количества стоят в таблице.
      У каждого компонента — что с ним: количество есть в таблице / вспомогательное вещество / действительно не указано. */
  function annotateList() {
    if (!engine) return;
    // шаблон из rules.json написан для Python: \w и \b там понимают русские буквы, в JS — нет
    const tech = new RegExp(window.BAD.data.rules.tech_function.pattern.replace(/\\w/g, "[\\p{L}\\p{N}_]").replace(/\\b/g, "(?<![\\p{L}\\p{N}_])"), "iu");
    const head = (name) => name.replace(/\s*[([].*$/s, "").trim() || name;
    const nutrientOf = (name) => engine.findNutrient(head(name)) || engine.findNutrient(name);
    const inTable = new Map(), byName = new Map(), low = (x) => head(x).toLowerCase().replace(/ё/g, "е");
    for (const r of $("comp-list").children) {
      const name = r.querySelector(".c-name").value, n = nutrientOf(name);
      const line = `${name} ${r.querySelector(".c-amount").value} ${r.querySelector("select").value}`.trim();
      if (n && !inTable.has(n.id)) inTable.set(n.id, line);
      if (!byName.has(low(name))) byName.set(low(name), line);   // вещества вне справочника норм (глутатион)
    }
    let ok = 0, aux = 0, miss = 0;
    for (const r of $("comp-list-2").children) {
      r.querySelector(".c-note")?.remove();
      const name = r.querySelector(".c-name").value, n = nutrientOf(name);
      let note = null;
      if (r.dataset.role === "excipient" || tech.test(name) || (n && n.min_15 === false && !inTable.has(n.id))) { note = el("small", { class: "c-note aux" }, "вспомогательное вещество"); aux++; }
      else if (n && inTable.has(n.id)) { note = el("small", { class: "c-note ok" }, `✓ в таблице: ${inTable.get(n.id)}`); ok++; }
      else if (byName.has(low(name))) { note = el("small", { class: "c-note ok" }, `✓ в таблице: ${byName.get(low(name))}`); ok++; }
      else if (n) { note = el("small", { class: "c-note warn" }, `⚠ ${n.name}: количество не указано`); miss++; }
      if (note) r.append(note);
    }
    $("comp-more-sum").textContent = [ok ? `${ok} — количество в таблице` : "", aux ? `${aux} вспомогательных` : "",
      miss ? `${miss} без количества` : ""].filter(Boolean).join(", ") || "— строка «Состав:», количества — в таблице выше";
    if (miss) $("comp-more").open = true;
  }
  const countComps = () => {
    $("comp-count").textContent = `(${$("comp-list").children.length})`;
    $("comp-more-count").textContent = `(${$("comp-list-2").children.length})`;
    $("comp-more").hidden = !$("comp-list-2").children.length;
  };
  // режим приёма не найден в тексте и взят 1 приём — пока число не исправили вручную (подтвердили), это догадка
  let doseGuess = false, doseUnverified = null, doseMinOnly = null, reviewRegimens = null, reviewPerDayAuto = null, reviewPerDayMin = null;
  let doseByUser = false;                      // приём в сутки или основу количеств указал человек (не ИИ и не разбор текста)
  let reportGuess = false;                     // догадка ли режим приёма В ПОКАЗАННОМ отчёте: правка поля до «Проверить заново» отчёт не меняет
  $("perday").addEventListener("input", () => { doseGuess = false; doseUnverified = null; doseMinOnly = null; doseByUser = true; });   // число подтвердил человек
  $("perunit").addEventListener("change", () => { doseByUser = true; });
  /** Режим приёма — догадка: не найден в тексте (принят 1 приём), единицы не связаны или частота не указана.
   *  Одно правило для экрана, истории, отчёта и пакета (ТЗ .20: одна оценка готовности на всех путях). */
  const doseGuessOf = (f) => (!!f.dose && f.dose.found === false && !String(f.dose.note || "").startsWith("Количества"))
    || !!(f.dose && (f.dose.unverified || f.dose.minOnly)) || !!f.doseUnverified || !!f.doseMinOnly;
  $("comp-add").addEventListener("click", () => { const r = compRow(); $("comp-list").append(r); r.querySelector("input").focus(); countComps(); });

  function secRow(sec) {
    const ta = el("textarea", { rows: String(Math.min(6, Math.max(1, Math.ceil(sec.body.length / 45)))), "aria-label": sec.title || "Текст" });
    ta.value = sec.body;
    return el("div", { class: "sec-row" }, el("input", { type: "text", class: "s-title", value: sec.title, placeholder: "Без заголовка", "aria-label": "Заголовок раздела" }), ta);
  }

  /** Текст без фото (буфер, ручной ввод, пример): прежнее фото к нему не относится. */
  function fromText(text, note, opts = {}) {
    // новый вход — новый запуск журнала аудита (макет, файл и история начинают запуск сами: keepRun)
    if (!opts.keepRun) beginRun({ requested_mode: "rules", source_kind: opts.source_kind || "real" });
    auditText(curRun, text, opts.origin || (opts.layout ? "layout_text_layer" : "text"));
    layoutNote = ""; $("layout-note").hidden = true; layoutPhotos = [];
    setPkgMode(false);
    currentAI = null; restoredFacts = null;
    currentFile = null;
    if (photoUrl) URL.revokeObjectURL(photoUrl);
    photoUrl = null;
    return toReview(text, note, opts);
  }

  /** Шаг 3: разобрать текст на компоненты и разделы, показать для проверки и правки. */
  async function toReview(text, note, opts = {}) {
    await dataReady;
    if (!engine) return;
    // новый разбор — сохранённые в истории сомнения ИИ и данные упаковки к нему не относятся (их восстанавливает openEntry после разбора)
    restoredFacts = null; restoredDoubts = null; restoredAI = false;
    $("raw-text").value = text;
    lastSource = note || "";
    // скриншот сайта: блоки «Похожие товары», «Отзывы»… содержат чужие составы — разбираем без них
    const prep = BadTextPrep.stripWebNoise(text);
    if (prep.removed.length) dbg(`Убраны блоки сайта: ${prep.removed.join(", ")}`);
    if (curRun) {
      const ref = curRun.put("sources/parser_text.txt", prep.text, { purpose: "parser_input", sensitivity: "label_content" });
      curRun.add("transforms", { kind: "strip_web_noise", removed_blocks: prep.removed, reason: prep.removed.length ? "блоки сайта с составами чужих товаров" : null,
        input_sha256: BadAudit.sha256(String(text)), output_sha256: BadAudit.sha256(prep.text), output_ref: ref });
      curRun.ev("prepare_text", "completed", { output_refs: [ref], component: "textprep.js" });
    }
    text = prep.text;
    const f = fieldsFromText($("raw-text").value, opts);
    if (!$("pname").value.trim() || toReview.autoName === $("pname").value) $("pname").value = toReview.autoName = f.name;
    dbg(`Разбор для проверки: ${f.rows.filter((r) => r.name).length} компонентов`);
    // сначала — с количеством (это проверяется по нормам), остальные — свёрнутым списком
    $("comp-list").replaceChildren(...f.rows.filter((r) => r.amount != null).map(compRow));
    $("comp-list-2").replaceChildren(...f.rows.filter((r) => r.amount == null).map(compRow));
    $("comp-more").open = !$("comp-list").children.length;
    countComps();
    annotateList();
    const secs = f.secs;
    $("sec-list").replaceChildren(...(secs.length ? secs : [{ title: "", body: "" }]).map(secRow));
    $("sec-count").textContent = secs.length ? `(${plural(secs.length, "раздел", "раздела", "разделов")})` : "";
    reviewSecs.init = secsNow().join("\n"); reviewSecs.block = f.compBlock;
    const d = f.dose;
    $("perday").value = perDayText(d.perDay); $("perunit").checked = d.perUnit;
    doseByUser = false; doseGuess = doseGuessOf(f); doseUnverified = f.doseUnverified; doseMinOnly = f.doseMinOnly;
    reviewRegimens = f.regimens; reviewPerDayAuto = f.perDayAuto; reviewPerDayMin = f.perDayMin ?? null;
    $("perday-hint").textContent = d.found === false && !d.note.startsWith("Количества")
      ? "Режим приёма в тексте не найден — укажите, сколько таблеток/капсул/порций принимается в сутки (сейчас 1)."
      : d.note ? `${d.note}. Проверьте.` : d.from ? `Определено по тексту: «${d.from.slice(0, 90)}». Проверьте.` : "Укажите, сколько таблеток/капсул/порций принимается в сутки.";
    $("perday-hint").textContent += groupHint();
    const cleaned = prep.removed.length ? ` Убраны блоки сайта с другими товарами: ${prep.removed.join(", ")}.` : "";
    $("review-note").textContent = `${layoutNote ? layoutNote + " " : ""}${note || ""}${cleaned} Проверьте названия и числа — особенно количества и единицы. Исправьте прямо в полях, затем нажмите «Проверить состав».`;
    showError("");
    hasReview = true; dropReport();
    showStep(3);
    focusStep(3);
    auditReviewBase("rules_parser");
    if (curRun) { curRun.route("review_rules"); curRun.ev("review_form", "completed", { reason_code: "FILLED_BY_RULES", component: "50-review" }); }
  }
  /** Анкета ИИ → поля шага «Текст» ровно в том виде, в каком их видит пользователь (без правок).
      Одна функция для проверки по одному и для пакета: результат позиции пакета = результат той же анкеты по одному. */
  // строка состава после поля ввода: число «0,5» ↔ 0.5; единица — только из списка (иначе количество не учитывается)
  const fieldRow = (c) => ({ name: String(c.name || "").trim(), amount: num(c.amount != null ? String(c.amount).replace(".", ",") : ""),
    unit: UNITS.includes(c.unit) ? c.unit : "", label_pct: num(c.label_pct != null ? String(c.label_pct).replace(".", ",") : ""),
    block: +String(c.block || 0) || 0, role: c.role || null,
    amount_min: Number.isFinite(c.amount_min) ? c.amount_min : null, negative: !!c.negative, textAmount: c.textAmount || null, reread: c.reread || null });
  // режим приёма в тексте не найден: 1 в сутки — предположение, а не установленная доза (реоценка .17, M1)
  const DOSE_NOT_FOUND = "режим приёма в тексте не найден — для расчёта принят 1 приём в сутки";
  const textDoseWhy = (dose, text) => dose.unverified || (dose.found === false && dose.perUnit ? DOSE_NOT_FOUND : null) || unboundGroups(text, dose) || null;
  /** Текст этикетки → поля шага «Текст» (разбор правилами, без ИИ) — для проверки по одному и для пакета. */
  function fieldsFromText(raw, { layout = false } = {}) {
    raw = BadTextPrep.normText(String(raw).replace(/\r\n?/g, "\n"));   // как в поле ввода: переносы строк — \n; повторные пробелы — один
    // скриншот сайта: блоки «Похожие товары», «Отзывы»… содержат чужие составы — разбираем без них
    const text = BadTextPrep.stripWebNoise(raw).text;
    const nm = /«\s*([^»\n]{2,60}?)\s*»/.exec(text);
    // макет PDF/Word: название обычно — первая строка (без кавычек); нужно для «компоненты из названия есть в составе»
    const first = layout ? (raw.split("\n").map((l) => l.trim()).find(Boolean) || "") : "";
    const name = nm ? `«${nm[1]}»` : first.length <= 60 && first && !/[:;]|^(бад|биологически|состав)/iu.test(first) ? first : "";
    const block = engine.extractComposition(text), compBlock = block === text ? "" : block;
    const product = engine.productFromText(text);
    const dose = BadTextPrep.dosing(text);
    return { rawText: raw, name, compBlock, dose,
      rows: [...product.ingredients.filter((i) => i.amount != null), ...product.ingredients.filter((i) => i.amount == null)].map(fieldRow),
      secs: splitSections(text, compBlock).map((x) => ({ title: String(x.title || ""), body: String(x.body || "") })),
      perDay: num(String(dose.perDay ?? "")), perUnit: !!dose.perUnit, doseUnverified: textDoseWhy(dose, text), doseMinOnly: dose.minOnly || null, perDayMin: dose.perDayMin ?? null, percentLines: [], facts: null,
      regimens: dose.groups || null, perDayAuto: dose.perDay ?? null };
  }
  function fieldsFromAI(ex) {
    const p = productFromAI(ex);
    const raw = String(ex.data.transcript || "").replace(/\r\n?/g, "\n");
    // вещество, у которого ИИ прочитал не то количество, что в тексте этикетки, — пометка у поля количества
    const prep = BadTextPrep.stripWebNoise(raw).text;
    // приём по тексту — чтобы колонка «2 капсулы» при основе «на 1 капсулу» тоже получила пометку
    const differ = new Map(BadAIExtract.mismatches(p, engine.productFromText(raw), engine, BadTextPrep.dosing(prep)).filter((m) => m.kind === "amount").map((m) => [m.id, m.text]));
    const mark = (i) => { const n = i.amount != null && engine.findNutrient(i.name); return n && differ.has(n.id) ? { ...i, textAmount: differ.get(n.id) } : i; };
    const nm = /«\s*([^»\n]{2,60}?)\s*»/.exec(prep);
    const block = engine.extractComposition(prep), compBlock = block === prep ? "" : block;
    const secs = (p.sections.length ? p.sections.map((x) => ({ title: x.title, body: x.text })) : splitSections(prep, compBlock));
    const g = aiGroups(ex.data, p, prep), part = aiPartialDose(ex.data, p, prep);
    // ИИ приписал число строки одного вещества другому — привязка чисел к веществам не подтверждена
    const bind = BadAIExtract.bindingConflicts(ex.data, engine);
    const bound = bind.length ? `числа таблицы не привязаны к веществам: ${bind.slice(0, 3).join("; ")} — сверьте строки таблицы с фото` : null;
    // ИИ взял не последнюю колонку («1 капсула | 2 капсулы | %»): % строки — от другой колонки, не от числа ИИ
    const pct = (i) => (g.pctOther && i.label_pct != null ? { ...i, label_pct: null } : i);
    return {
      p, rawText: raw, name: p.name || (nm ? `«${nm[1]}»` : ""),
      rows: [...p.ingredients.filter((i) => i.amount != null).map(mark), ...p.ingredients.filter((i) => i.amount == null)].map(pct).map(fieldRow),
      secs: secs.map((x) => ({ title: String(x.title || ""), body: String(x.body || "") })), compBlock,
      perDay: num(String(g.perDay ?? part.perDay ?? p.units_per_day ?? "")), perUnit: g.perUnit ?? !!p.amounts_per_unit,
      doseUnverified: bound || p.dose_unverified || g.unbound || part.unverified || null, doseMinOnly: part.minOnly || null, perDayMin: aiPerDayMin(p, prep, g, part),
      regimens: g.groups, perDayAuto: g.perDay ?? part.perDay ?? p.units_per_day ?? null,
      percentLines: aiPercentLines(ex), facts: factsFromAI(ex),
    };
  }
  /** Приём «от 1 до 2 капсул» по тексту этикетки — та же наибольшая доза, что у ИИ: наименьшая суточная доза. */
  function aiPerDayMin(p, prep, g, part) {
    if (g.groups || g.perDay != null || part.perDay != null || !p.amounts_per_unit) return null;
    const td = BadTextPrep.dosing(prep);
    return td.perDayMin != null && Math.abs(td.perDay - p.units_per_day) < 1e-9 * Math.max(1, td.perDay) ? td.perDayMin : null;
  }
  /** Режим приёма в анкете ИИ неполный (нет числа за приём или числа приёмов в сутки): пустое — не «1» (реоценка .17).
      Полный режим из текста этикетки (правила) — берётся он; иначе «за приём известно, частота нет» — только нижняя
      граница дозы; иначе доза не подтверждена. → { perDay?, minOnly?, unverified? } */
  function aiPartialDose(data, p, prep) {
    const d = (data && data.dosing) || {}, b = (data && data.amount_basis) || {};
    if (b.kind === "per_day" || p.dose_unverified || (d.units_per_intake != null && d.intakes_per_day != null)) return {};
    const td = BadTextPrep.dosing(prep);
    if (td.found && !td.unverified && !td.minOnly && td.perUnit && p.amounts_per_unit)
      return Math.abs(td.perDay - p.units_per_day) > 1e-9 * Math.max(1, td.perDay) ? { perDay: td.perDay } : {};
    if (d.units_per_intake != null)
      return { minOnly: `в ответе ИИ указано ${d.units_per_intake} ед. за приём, а сколько приёмов в сутки — нет; в тексте этикетки частота не найдена — посчитан один приём` };
    return { unverified: d.intakes_per_day == null ? "режим приёма не найден ни в ответе ИИ, ни в тексте этикетки — для расчёта принят 1 приём в сутки"
      : `в ответе ИИ не указано, сколько единиц за приём (приёмов в сутки — ${d.intakes_per_day}); в тексте этикетки полный режим не найден` };
  }
  /** Приём по группам (взрослые/дети) из текста этикетки для анкеты ИИ (дополнение к аудиту 57405a3).
      - количества на 1 единицу или порцию: группы, если наибольший приём совпал с приёмом из анкеты;
      - количества «на суточную порцию» наибольшей группы («Содержание в суточной порции (2 капсулы)», взрослым по 2,
        детям по 1): порция таблицы = суточный приём из анкеты; группа получает свою долю этой порции (1 из 2 капсул — 0,5).
        Числа таблицы не делятся и не меняются;
      - группы в тексте есть, а связать их с колонкой нельзя — доза не подтверждена: превышение только «возможно»,
        вывод «в норме» не делается, детская норма не сравнивается со взрослой дозой молча.
      → { groups, perDay?, perUnit?, unbound? } */
  function aiGroups(data, p, prep) {
    const gs = BadTextPrep.groups(prep);
    if (p.dose_unverified) return { groups: null };
    // у одной из групп число приёма не прочитано («детям с 4 лет по... взрослым по 2») — доза не подтверждена
    const miss = BadTextPrep.unreadGroups(prep);
    if (miss) return { groups: null, unbound: miss };
    if (!gs.length) return { groups: null };
    const td = BadTextPrep.dosing(prep);
    if (p.amounts_per_unit && td.groups && Math.abs(td.perDay - p.units_per_day) < 1e-9) return { groups: td.groups };
    // таблица в колонках «1 капсула | 2 капсулы», а числа ИИ — одной колонки: порция = единицы этой колонки (Hepalex)
    const col = aiColumn(data, gs);
    if (col) return { groups: gs.map((x) => ({ ...x.who, units_per_day: x.n / col.n, units: x.n, from: x.from })), perDay: Math.max(...gs.map((x) => x.n)) / col.n, perUnit: true,
      pctOther: col.pctOther };
    const d = (data && data.dosing) || {}, b = (data && data.amount_basis) || {};
    const daily = d.units_per_intake != null || d.intakes_per_day != null ? (d.units_per_intake || 1) * (d.intakes_per_day || 1) : null;
    const max = Math.max(...gs.map((x) => x.n));
    if (!p.amounts_per_unit && b.kind === "per_day" && daily > 0 && Math.abs(daily - max) < 1e-9 && (!(b.units > 0) || Math.abs(b.units - daily) < 1e-9)
        // все группы — в одной единице, и это единица приёма из анкеты (капсулы, пастилки, нажатия, капли…)
        && gs.every((x) => BadTextPrep.sameUnit(x.unit, gs[0].unit)) && (!d.unit_name || BadTextPrep.sameUnit(BadTextPrep.unitKey(d.unit_name), gs[0].unit)))
      return { groups: gs.map((x) => ({ ...x.who, units_per_day: x.n / daily, units: x.n, from: x.from })), perDay: 1, perUnit: true };
    const who = gs.map((x) => `${x.who.kind === "child" ? `детям с ${String(x.who.min_age).replace(".", ",")} лет` : "взрослым"} — ${String(x.n).replace(".", ",")}`).join(", ");
    return { groups: null, unbound: `на этикетке разный приём для групп (${who}), а связать его с колонкой таблицы не удалось — дозу каждой группы сверьте вручную` };
  }
  /** Колонка таблицы, из которой ИИ взял количества. Заголовок основы («Содержание в суточной порции 1 капсула 2 капсулы»)
      называет ≥2 колонки в единице приёма групп; в каждой строке вещества с числами этих колонок отношение чисел равно
      отношению единиц, а число ИИ совпало с одной и той же колонкой → { n: единиц в колонке, pctOther: колонка не последняя }. Иначе null. */
  function aiColumn(data, gs) {
    const b = (data && data.amount_basis) || {}, unit = gs[0] && gs[0].unit;
    if (!unit || unit === "шт" || !gs.every((x) => x.unit === unit)) return null;
    const nr = (v) => +String(v).replace(",", ".");
    const counts = [...String(b.evidence || "").matchAll(/(?<![\d.,])(\d+(?:[.,]\d+)?)\s*(\p{L}+)/gu)]
      .filter((m) => BadTextPrep.unitKey(m[2]) === unit).map((m) => nr(m[1]));
    if (counts.length < 2 || new Set(counts).size !== counts.length || counts.some((c) => !(c > 0))) return null;
    let j = null, seen = 0;
    for (const a of (data.actives || [])) {
      const cells = String(a.evidence || "").split("|").slice(1).map((c) => /^\s*(\d+(?:[.,]\d+)?)\s*\p{L}/u.exec(c)).filter(Boolean).map((m) => nr(m[1]));
      if (cells.length !== counts.length || !(a.amount > 0)) continue;
      if (cells.some((c, k) => !(c > 0) || Math.abs(c / cells[0] - counts[k] / counts[0]) > 0.02 * counts[k] / counts[0])) return null;
      const k = cells.findIndex((c) => Math.abs(c - a.amount) < 1e-9 * Math.max(1, c));
      if (k < 0 || (j != null && k !== j)) return null;
      j = k; seen++;
    }
    return seen ? { n: counts[j], pctOther: j < counts.length - 1 } : null;
  }
  /** Разбор текста правилами: группы приёма в тексте есть, а с основой таблицы не связаны (количества на сутки, разные единицы). */
  function unboundGroups(text, dose) {
    if (dose.groups) return null;
    const gs = BadTextPrep.groups(text);
    return gs.length ? aiGroups(null, { amounts_per_unit: false }, text).unbound : null;
  }
  /** Подсказка о группах приёма под полем «приёмов в сутки». */
  function groupHint() {
    if (!reviewRegimens || reviewRegimens.length < 2) return "";
    const fmtN = (x) => String(Math.round(x * 1000) / 1000).replace(".", ",");
    return ` Разный приём по группам: ${reviewRegimens.map((r) => `${r.kind === "child" ? `дети с ${fmtN(r.min_age)} лет` : "взрослые"} — ${fmtN(r.units ?? r.units_per_day)}`).join(", ")}` +
      " в сутки: дозы проверяются для каждой группы по её нормам; в поле — наибольший приём.";
  }
  /** Группы приёма с учётом правки поля «приёмов в сутки»: новое значение — для группы с наибольшим приёмом. */
  function regimensFor(f) {
    if (!Array.isArray(f.regimens) || f.regimens.length < 2 || !(f.perDay > 0)) return null;
    const auto = f.perDayAuto;
    // units (капсул в сутки при основе «на порцию из нескольких единиц») — в той же пропорции
    return f.regimens.map((r) => (auto != null && Math.abs(r.units_per_day - auto) < 1e-9
      ? { ...r, units_per_day: f.perDay, ...(r.units > 0 ? { units: r.units * f.perDay / auto } : {}) } : r));
  }
  /** Поля шага «Текст» → продукт для движка (тот же расчёт для экрана и для пакета). */
  function productFromFields(f) {
    const ingredients = f.rows.map((r) => {
      const name = String(r.name || "").trim(), amount = r.amount;
      const unit = amount != null ? r.unit || null : null;
      return { name, amount: unit ? amount : null, unit, label_pct: r.label_pct,
        raw: `${name}${unit ? ` ${amount} ${unit}` : ""}`, block: +r.block || 0, ...(r.role ? { role: r.role } : {}),
        ...(unit && Number.isFinite(r.amount_min) && r.amount_min < amount ? { amount_min: r.amount_min } : {}),
        ...(unit && r.negative ? { negative: true } : {}),
        // отметка повторного чтения — только пока в поле то же число и единица, что были прочитаны (D09)
        ...(unit && r.reread && r.reread.first && Math.abs(r.reread.first.amount - amount) < 1e-9 && r.reread.first.unit === unit ? { reread: r.reread } : {}) };
    }).filter((i) => i.name);
    const comp = "Состав:\n" + ingredients.map((i) => `${i.name}${i.unit ? ` — ${i.amount} ${i.unit}` : ""}` +
      `${i.label_pct != null ? ` (${i.label_pct}% от АУП)` : ""}`).join("\n");
    const secs = f.secs.map((x) => { const t = x.title.trim(), b = x.body.trim(); return t ? `${t}: ${b}` : b; }).filter(Boolean);
    // текст для проверки этикетки — исходный (там видно, есть ли надпись «Состав», рядом ли функция у E-кода);
    // если разделы на шаге «Текст» исправлены — разделы + исходный состав
    const base = BadTextPrep.stripWebNoise(f.rawText).text.trim();
    const labelText = !base ? [...secs, comp] : f.secsEdited ? [...secs, f.compBlock || comp] : [base];
    return { name: String(f.name || "").trim() || "Без названия", ingredients, units_per_day: f.perDay ?? 0, amounts_per_unit: f.perUnit,
      // ИИ: маркировка — по полному тексту этикетки (разделы ИИ не включают заголовок, СГР, изготовителя), плюс правки разделов
      label_text: [...labelText, ...f.percentLines].join("\n"),
      // приём и таблица в несвязанных единицах (капли и мл без соотношения на этикетке): превышение — «возможно» (D01)
      ...(f.doseUnverified ? { dose_unverified: f.doseUnverified } : {}),
      // приём указал человек на шаге «Текст» — расхождение с разбором текста его не отменяет
      ...(f.doseByUser ? { dose_confirmed: true } : {}),
      // приём «от 1 до 2»: наименьшая суточная доза — пока поле «приёмов в сутки» не исправлено вручную
      ...(f.perDayMin > 0 && f.perDayMin < f.perDay && f.perDayAuto != null && Math.abs(f.perDay - f.perDayAuto) < 1e-9 && !regimensFor(f) ? { units_per_day_min: f.perDayMin } : {}),
      // частота приёма не указана («по 1 пастилке во время еды»): превышение при одном приёме — установлено, «в норме» — нет
      ...(!f.doseUnverified && f.doseMinOnly ? { dose_min_only: f.doseMinOnly } : {}),
      // разный приём для взрослых и детей — дозы по каждой группе (D05/D06); правка поля «приёмов в сутки» — для наибольшего
      ...(regimensFor(f) ? { regimens: regimensFor(f) } : {}),
      // что ИИ увидел на изображении упаковки: знак ЕАС и код «Честный знак»
      facts: f.facts };
  }
  /** Шаг «Текст» из анкеты ИИ: вещества и дозы — от ИИ, текст этикетки — для проверки маркировки. */
  let currentAI = null;
  async function toReviewAI(ex) {
    await toReview(ex.data.transcript || "", ex.note);
    const f = fieldsFromAI(ex), p = f.p;
    $("comp-list").replaceChildren(...f.rows.filter((r) => r.amount != null).map(compRow));
    $("comp-list-2").replaceChildren(...f.rows.filter((r) => r.amount == null).map(compRow));   // роль (действующее/вспомогательное) — от ИИ
    $("comp-more").open = !$("comp-list").children.length;
    countComps(); annotateList();
    $("sec-list").replaceChildren(...(f.secs.length ? f.secs : [{ title: "", body: "" }]).map(secRow));
    reviewSecs.init = secsNow().join("\n"); reviewSecs.block = f.compBlock;
    if (p.name) $("pname").value = toReview.autoName = f.name;    // иначе — как разобрал toReview (то же, что f.name)
    $("perday").value = perDayText(f.perDay); $("perunit").checked = f.perUnit;
    doseByUser = false; doseGuess = doseGuessOf(f); doseUnverified = f.doseUnverified; doseMinOnly = f.doseMinOnly;
    reviewRegimens = f.regimens; reviewPerDayAuto = f.perDayAuto; reviewPerDayMin = f.perDayMin ?? null;
    const d = ex.data.dosing || {}, b = ex.data.amount_basis || {};
    $("perday-hint").textContent = `ИИ: ${p.basisNote.replace(/\.$/, "")}.${b.evidence ? ` «${b.evidence}».` : ""}${d.evidence ? ` Приём: «${d.evidence.slice(0, 120)}».` : ""}` +
      (p.dose_formula ? ` Расчёт: ${p.dose_formula}.` : "") + (f.doseUnverified ? " Единицы приёма и таблицы не связаны — укажите число вручную." : " Проверьте.") + groupHint();
    const warn = ex.checks.filter((c) => c.level === "warning");
    // сомнения ИИ — списком в заметном блоке, а не одним абзацем
    const msgs = [...new Set(warn.map((c) => c.message.replace(/^ИИ сомневается:\s*/, "").replace(/\.+$/, "")))];
    $("review-note").replaceChildren(document.createTextNode(`${layoutNote ? layoutNote + " " : ""}${ex.note} Сверьте названия и числа с фото и нажмите «Проверить состав».`),
      ...(msgs.length ? [el("div", { class: "doubts" }, el("strong", {}, `Проверьте по фото (${msgs.length})`),
        el("ul", {}, ...msgs.slice(0, 8).map((m) => el("li", {}, m))))] : []));
    currentAI = ex;
    auditReviewBase("ai_extract");
    if (curRun) { curRun.route("review_ai"); curRun.ev("review_form", "completed", { reason_code: "FILLED_BY_AI", component: "50-review", request_id: ex.call ? ex.call.id : null }); }
  }
  $("reparse").addEventListener("click", async () => {
    currentAI = null;
    const hook = runHook;                      // та же позиция пакета: новый разбор её текста обновит строку пакета
    if (curRun) { curRun.ev("reparse_rules", "completed", { actor: "user", reason_code: "USER_REPARSE" }); auditText(curRun, $("raw-text").value, "reparse_rules_text"); }
    await toReview($("raw-text").value, "Текст разобран заново правилами (без ИИ).");
    runHook = hook;
  });
  // тот же путь, что пакетная проверка «Всё через ИИ» для текстовых позиций
  $("reparse-ai").addEventListener("click", async () => {
    const btn = $("reparse-ai"), text = $("raw-text").value.replace(/\r\n?/g, "\n").trim();
    if (!text) { showError("Нет исходного текста для разбора."); return; }
    btn.disabled = true; btn.textContent = "ИИ разбирает…"; showError("");
    const status = { set textContent(t) { btn.textContent = t ? "ИИ разбирает…" : "Разобрать через ИИ"; },
      onWait(s) { if (s != null) btn.textContent = `ИИ разбирает… ${fmtWait(s)}`; } };
    const run = curRun;
    if (run) { run.ev("reparse_ai", "running", { actor: "user", reason_code: "USER_REPARSE_AI" }); auditText(run, text, "reparse_ai_text"); }
    try {
      const ex = await extractWithAI({ texts: [text], run }, status);
      if (run !== curRun) { if (ex.call) ex.call.end("discarded_stale", { target_run_id: run && run.id, reason_code: "NEW_INPUT" }); return; }
      const hook = runHook;
      await toReviewAI(ex);
      runHook = hook;
    } catch (e) {
      dbg(`Разбор через ИИ не удался: ${e && (e.stack || e.message) || e}`, "error");
      showError(`${e.message || String(e)} Поля оставлены как были.`);
      if (e.needKey) { $("ai-key").scrollIntoView({ block: "center" }); $("ai-key").focus({ preventScroll: true }); }
    } finally {
      btn.disabled = false; btn.textContent = "Разобрать через ИИ";
    }
  });
  $("restart").addEventListener("click", () => {
    currentFile = null; hasReview = false; $("paste-zone").value = ""; $("pname").value = "";
    if (photoUrl) URL.revokeObjectURL(photoUrl);
    photoUrl = null; dropReport();
    showStep(1); focusStep(1);
  });

  // число целиком: «500–900», «~500», «500мг» — не число (частичный разбор parseFloat молча дал бы 500); дробь «1/3» — число
  const num = (v) => {
    const s = String(v ?? "").replace(/\s/g, "").replace(",", ".");
    const f = /^(\d+)\/(\d+)$/.exec(s);
    if (f) return +f[2] > 0 ? +f[1] / +f[2] : null;
    return /^[+]?\d+(?:\.\d+)?$|^[+]?\.\d+$/.test(s) ? +s : null;
  };
  // приёмов в сутки в поле: 1 капсула из порции в 3 — «1/3», а не округлённое «0,33» (доза 3,333…, а не 3,3)
  function perDayText(x) {
    if (x == null || x === "" || !Number.isFinite(+x)) return x ?? "";
    x = +x;
    if (Math.abs(x * 1000 - Math.round(x * 1000)) < 1e-6) return String(Math.round(x * 1000) / 1000).replace(".", ",");
    for (let q = 2; q <= 12; q++) if (Math.abs(x * q - Math.round(x * q)) < 1e-6) return `${Math.round(x * q)}/${q}`;
    return String(x).replace(".", ",");
  }
  /** Продукт → отчёт. Продукт из анкеты ИИ: количества и приём, расходящиеся с текстом этикетки (разбор правилами), —
      замечанием в итог (заключение предварительное), а не только строкой журнала. Одно для проверки по одному и для пакета. */
  function analyzeAIProduct(product, ex, run = null, srcText = null) {
    const sp = auditAnalyzeStart(run);
    const rep = engine.analyze(product);
    let extra = [];
    // srcText — исходный текст на шаге «Текст» (его могли исправить) или из записи истории; иначе — расшифровка ИИ
    const text = srcText != null ? String(srcText) : ex && ex.data ? String(ex.data.transcript || "") : null;
    if (text != null) {
      // превышение по числу, которое расходится с текстом этикетки, — «возможно» (Хепалекс, колонка «2 капсулы»);
      // превышение, которое есть и по числу из текста (и в другой группе приёма), — остаётся нарушением (ТЗ .20)
      const before = rep.verdict, rc = BadAIExtract.reconcile(rep, product, text, engine, BadTextPrep);
      extra = rc.extra;
      if (extra.length) dbg(`Сверка ИИ с текстом: смягчено ${rc.softened} превышений по спорным данным, подтверждено обоими чтениями — ${rc.proven}; итог до сверки — «${before}»`);
      if (extra.length) { mergeFindings(extra, rep); dbg(`Расхождения проверки с текстом этикетки: ${extra.map((f) => f.message).join(" | ")}`, "warn"); }
    }
    auditAnalyzeEnd(run, sp, product, rep, ex, extra, text);
    return rep;
  }

  /** Проценты суточной потребности, которые ИИ нашёл на этикетке (АУП, РУСП, НФП): таблица в разделы этикетки не входит,
      а для проверки маркировки («указан ли % суточной потребности») они нужны. */
  function aiPercentLines(ex = currentAI) {
    if (!ex) return [];
    const a = (ex.data.actives || []).filter((x) => x.percent != null && x.percent_basis && x.percent_basis !== "не указан");
    return a.length ? ["Процент суточной потребности на этикетке: " + a.map((x) => `${x.name_ru || x.name} — ${x.percent}% от ${x.percent_basis}`).join("; ")] : [];
  }
  /** Собрать продукт из отредактированных полей (а не из сырого текста). */
  // разделы текста на шаге «Текст»: какими были после разбора (чтобы понять, правил ли их пользователь)
  const reviewSecs = { init: null, block: "" };
  const secsNow = () => [...$("sec-list").children].map((r) => {
    const t = r.querySelector(".s-title").value.trim(), b = r.querySelector("textarea").value.trim();
    return t ? `${t}: ${b}` : b;
  }).filter(Boolean);
  const rereadOf = (r) => { try { return r.dataset.reread ? JSON.parse(r.dataset.reread) : null; } catch { return null; } };
  /** Строка «Процент суточной потребности…», которую программа добавляет к тексту по анкете ИИ, — не текст этикетки. */
  const PCT_LINE_RE = /\n?Процент суточной потребности на этикетке: [^\n]*\s*$/u;
  const labelSource = (t) => String(t || "").replace(PCT_LINE_RE, "");
  function productFromReview() {
    const rows = [...$("comp-list").children, ...$("comp-list-2").children].map((r) => ({
      name: r.querySelector(".c-name").value, amount: num(r.querySelector(".c-amount").value), unit: r.querySelector("select").value,
      label_pct: num(r.querySelector(".c-pct").value), block: +r.dataset.block || 0, role: r.dataset.role || null,
      amount_min: r.dataset.min ? +r.dataset.min : null, negative: r.dataset.neg === "1", reread: rereadOf(r) }));
    const secs = [...$("sec-list").children].map((r) => ({ title: r.querySelector(".s-title").value, body: r.querySelector("textarea").value }));
    return productFromFields({ rows, secs, secsEdited: secsNow().join("\n") !== reviewSecs.init, compBlock: reviewSecs.block,
      rawText: $("raw-text").value, name: $("pname").value, perDay: num($("perday").value), perUnit: $("perunit").checked, doseUnverified, doseMinOnly, doseByUser,
      regimens: reviewRegimens, perDayAuto: reviewPerDayAuto, perDayMin: reviewPerDayMin,
      percentLines: aiPercentLines(), facts: currentAI ? factsFromAI(currentAI) : restoredFacts });
  }

  // ---------- шаг 4: проверка -----------------------------------------------------------
  async function run() {
    showError("");
    await dataReady;
    if (!engine) return;
    // количество, которое не число («500–900»), не отбрасывается молча — проверка не запускается
    const bad = [...document.querySelectorAll("#comp-list .comp-row, #comp-list-2 .comp-row")].filter((r) => {
      const v = r.querySelector(".c-amount"), wrong = v.value.trim() !== "" && num(v.value) == null;
      v.toggleAttribute("aria-invalid", wrong); return wrong; });
    if (bad.length) {
      const r = bad[0], nm = r.querySelector(".c-name").value.trim() || "компонент";
      showError(`Количество «${r.querySelector(".c-amount").value.trim()}» у «${nm}» — не одно число. Укажите одно значение ` +
        "(для диапазона проверьте каждую границу отдельно)" + (bad.length > 1 ? `; ещё строк с таким количеством: ${bad.length - 1}` : ""));
      r.querySelector(".c-amount").focus();
      return;
    }
    // приёмов в сутки — число или дробь («2», «0,5», «1/3»); другое не превращается молча в 0
    const pd = $("perday"), pdBad = !(num(pd.value) > 0);
    pd.toggleAttribute("aria-invalid", pdBad);
    if (pdBad) { showError(`${pd.value.trim() ? `Приёмов в сутки «${pd.value.trim()}»` : "Приёмов в сутки не указано"} — укажите число больше нуля или дробь, например 2, 0,5 или 1/3`); pd.focus(); return; }
    const product = productFromReview();
    if (!product.ingredients.length) { showError("Добавьте хотя бы один компонент состава"); return; }
    dbg(`=== Проверка: ${product.ingredients.length} компонентов, ${product.units_per_day} приёмов/сут ===`);
    const ta = performance.now();
    if (!curRun) beginRun({ requested_mode: "manual" });
    // повторный запуск после правки — та же проверка, новая ревизия; правки — в журнал
    if (curRun.meta.revision_id) curRun.ev("rerun_after_edit", "completed", { actor: "user", reason_code: "USER_RERUN" });
    auditEdits(curRun, product);
    report = analyzeAIProduct(product, currentAI, curRun, currentAI || restoredAI ? labelSource($("raw-text").value) : null); stale = false; aiText = null;
    reportGuess = doseGuess;
    lastProduct = product; regState = null; aiSgr = null;
    if (currentAI) currentAI.log.final = { note: "что проверено после правки на шаге «Текст»", verdict: report.verdict, counts: report.counts,
      product: { name: product.name, units_per_day: product.units_per_day, amounts_per_unit: product.amounts_per_unit,
        ingredients: product.ingredients.filter((i) => i.amount != null).map((i) => ({ name: i.name, amount: i.amount, unit: i.unit, label_pct: i.label_pct })) },
      findings: report.findings.filter((f) => f.level !== "ok").map((f) => `${f.level} ${f.code}: ${f.message}`) };
    const base = recheckBaseFor(product), viaHistory = !!(base && replaceHistory && base.id === replaceHistory), savedId = saveHistory(product);
    recheck = base && base.id !== savedId ? { base, text: product.label_text, diff: recheckDiff(base, report, product.label_text),
      link: viaHistory ? "opened_from_history" : "same_name_and_sgr" } : null;
    auditRevision(curRun, "core", { report, readiness: readinessOf(report, aiDoubts(), reportGuess), pending: backend() ? ["registry"] : [],
      registry: registryAxes(null), recheck: recheck ? auditRecheck(curRun, recheck, product) : null });
    if (openedEntry && openedEntry.id !== savedId && openedEntry.id !== (base && base.id)) openedEntry = null;
    notifyHook();
    dbg(`Проверка заняла ${Math.round(performance.now() - ta)} мс`);
    filter = "all";
    render();
    auditUI(curRun);
    showStep(4);
    $("step-3").hidden = false;     // поля остаются доступны для правки и повторной проверки
    if (matchMedia("(max-width: 899px)").matches) scrollToEl($("result"));
    $("verdict-title").focus({ preventScroll: true });
    checkRegistry(report, product);
  }
  $("go").addEventListener("click", run);
