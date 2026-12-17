  // ---------- журнал аудита: запись запуска проверки (js/audit.js), выгрузка — js/auditexport.js ----------
  // Запуск (run) начинается с принятия входа (фото, текст, макет, запись истории, позиция пакета) и продолжается
  // до результата, реестра, сверок ИИ и выгрузок. Новый вход — новый запуск; повторная проверка — новый run_id со ссылкой.
  const AUD = BadAudit.create({ app: { version: APP_VERSION, build: APP_BUILD }, capture: store.get("auditCapturePolicy", null) === "full" ? "full" : store.get("auditCapture", "basic"),
    retentionDays: store.get("auditDays", 30), fullRetentionDays: store.get("auditFullDays", 7) });
  let curRun = null;
  AUD.recover().then((ids) => { if (ids.length) dbg(`Журнал аудита: незавершённых запусков после закрытия страницы — ${ids.length}, помечены «прерван»`, "warn"); })
    .catch((e) => dbg(`Журнал аудита: восстановление не удалось: ${e.message}`, "warn"));
  AUD.prune().catch(() => {});
  setInterval(() => AUD.heartbeat(), 15000);
  addEventListener("pagehide", () => { AUD.flush(); });
  document.addEventListener("visibilitychange", () => { if (document.hidden) AUD.flush(); });
  dbg(`Журнал аудита: хранилище ${AUD.storageKind() === "indexeddb" ? "IndexedDB" : "в памяти (IndexedDB недоступна)"}, ` +
    `объём записи ${AUD.config.capture === "full" ? "полный (с оригиналами и ответами ИИ)" : "основной (без оригиналов и необработанных ответов)"}`);

  /** SHA-256 байтов: crypto.subtle (быстро, только https/localhost) или своя реализация. */
  async function sha256Of(bytes) {
    try { if (crypto && crypto.subtle) return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join(""); }
    catch { /* небезопасный контекст */ }
    return BadAudit.sha256(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  }
  /** Среда на момент запуска: версии, настройки, режим PWA, сеть — в общих категориях (без отпечатка устройства). */
  function envSnapshot() {
    const ua = navigator.userAgent || "";
    const engineName = /Firefox\//.test(ua) ? "gecko" : /Chrom(e|ium)\//.test(ua) ? "blink" : /AppleWebKit\//.test(ua) ? "webkit" : "unknown";
    const device = /iPhone|iPod/.test(ua) ? "phone_ios" : /iPad/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1) ? "tablet_ios"
      : /Android/.test(ua) ? (/Mobile/.test(ua) ? "phone_android" : "tablet_android") : "desktop";
    const w = Math.max(screen.width, screen.height);
    return { app_version: APP_VERSION, build: APP_BUILD, rules_hash: window.BAD.rulesHash || null, data_files: window.BAD.dataFiles || null,
      server: window.BAD.server || null, service_worker: { controlled: !!(navigator.serviceWorker && navigator.serviceWorker.controller), cache: window.BAD.swCache || null },
      pwa_standalone: STANDALONE, online: navigator.onLine, device_category: device, browser_engine: engineName,
      screen_class: w >= 1600 ? "large" : w >= 1000 ? "medium" : "small", language: navigator.language, number_locale: (0.5).toLocaleString(),
      time_zone: (Intl.DateTimeFormat().resolvedOptions().timeZone) || null,
      settings: { recognition: typeof recogMode === "function" ? recogMode() : null, model: $("ai-model") ? $("ai-model").value || null : null,
        key_location: typeof serverKey !== "undefined" && serverKey ? "server" : "browser_or_none", auto_recognize: store.get("autoRec", true),
        audit_capture: AUD.config.capture, audit_retention_days: AUD.config.retentionDays } };
  }
  /** Новый запуск (прежний одиночный — закрыт: «готово», если результат был, иначе «отменён новым входом»). */
  function beginRun(o = {}) {
    if (curRun && curRun.meta.run_status === "running") curRun.finish(curRun.meta.revision_id ? "succeeded" : "cancelled", { reason_code: "NEW_INPUT" });
    curRun = newRun({ entry: "single", ...o });
    return curRun;
  }
  /** Запуск без смены текущего (позиция пакета, API): среда записывается сразу. */
  function newRun(o = {}) {
    const run = AUD.start({ requested_mode: typeof recogMode === "function" ? recogMode() : null, config_hash: window.BAD.rulesHash || null, ...o });
    try { run.put("environment.json", envSnapshot(), { purpose: "environment" }); } catch (e) { dbg(`Журнал аудита: среда не записана: ${e.message}`, "warn"); }
    dbg(`Журнал аудита: запуск ${run.id} (${o.entry || "single"}${o.batch_id ? `, пакет ${o.batch_id}, позиция ${o.item_index}` : ""})`);
    return run;
  }
  const runOf = (x) => (x && x.run) || curRun;
  /** Текст на входе — как есть (переводы строк, контрольная сумма). */
  function auditText(run, text, origin) {
    if (!run) return null;
    const s = String(text ?? ""), sha = BadAudit.sha256(s);
    const n = (run.meta.inputs || 0) + 1;
    const ref = run.put(`sources/input-${n}.txt`, s, { media_type: "text/plain; charset=utf-8", purpose: "input_text", sensitivity: "label_content" });
    run.add("inputs", { input_id: `I${n}`, kind: "text", origin, chars: s.length, lines: s.split("\n").length, sha256: sha, ref, order: n });
    run.set({ inputs: n, input_set_hash: BadAudit.sha256((run.meta.input_set_hash || "") + sha) });
    run.set({ product_revision_id: `${run.meta.product_id}:${run.meta.input_set_hash.slice(0, 12)}` });
    run.ev("input", "completed", { output_refs: [ref], reason_code: origin, component: "intake" });
    run.route("input");
    return ref;
  }
  /** Файл на входе: контрольная сумма и размер всегда, байты — при полном объёме записи. */
  async function auditFile(run, file, origin, extra = {}) {
    if (!run || !file) return null;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer()), sha = await sha256Of(bytes);
      const b = run.blob(bytes, { sha256: sha, media_type: file.type || "application/octet-stream", purpose: "original", sensitivity: "original_file" });
      const n = (run.meta.inputs || 0) + 1;
      const head = [...bytes.slice(0, 8)].map((x) => x.toString(16).padStart(2, "0")).join("");
      const detected = /^ffd8ff/.test(head) ? "image/jpeg" : /^89504e47/.test(head) ? "image/png" : /^25504446/.test(head) ? "application/pdf"
        : /^504b0304/.test(head) ? "application/zip" : /^52494646/.test(head) ? "image/webp" : /^000000..66747970/.test(head) ? "image/heic_or_mp4" : "unknown";
      run.add("inputs", { input_id: `I${n}`, kind: "file", origin, name: file.name || null, declared_type: file.type || null, detected_type: detected,
        bytes: bytes.length, sha256: sha, blob_ref: b.ref, stored: b.stored, excluded: b.stored ? null : "capture_basic", order: n, ...extra });
      run.set({ inputs: n, input_set_hash: BadAudit.sha256((run.meta.input_set_hash || "") + sha) });
      run.set({ product_revision_id: `${run.meta.product_id}:${run.meta.input_set_hash.slice(0, 12)}` });
      run.ev("input", "completed", { output_refs: [`${run.ref("inputs.jsonl")}#I${n}`], reason_code: origin, component: "intake" });
      run.route("input");
      return sha;
    } catch (e) {
      run.error({ code: "INPUT_READ", stage: "input", message: e.message });
      return null;
    }
  }
  /** Разбор PDF/Word/архива: карта страниц и решений (текст или изображение), пропуски — с причиной. */
  function auditIntake(run, name, r) {
    if (!run) return;
    const src = r.items.flatMap((i) => i.sources);
    const pages = [];
    for (const s of src) {
      if (s.kind === "text") for (const p of s.pages || [null]) pages.push({ page: p, decision: "text_layer", letters: null, hidden: (s.hidden || []).filter((h) => h.page === p).map((h) => h.kind) });
      else pages.push({ page: s.page || null, decision: "raster_for_ai", reason: "текстового слоя нет или меньше 40 букв" });
    }
    const ref = run.put("sources/page_map.json", { file: name, pages, skipped: r.skipped, truncated: !!r.truncated,
      limits: { min_letters_text_page: 40, max_raster_pages: 8 }, hidden_note: BadIntake.hiddenNote(src.filter((x) => x.kind === "text").flatMap((x) => x.hidden || [])) || null },
      { purpose: "page_map" });
    run.ev("intake", r.skipped.length ? "partial" : "completed", { output_refs: [ref], component: "intake.js", reason_code: r.skipped.length ? "PAGES_SKIPPED" : null });
    for (const s of r.skipped) run.conflict({ type: "COVERAGE_GAP", stage: "intake", left_ref: ref, right_ref: null, expected_relation: "all_pages_processed",
      observed: s, impact: { numeric: "unknown", verdict: "unknown", readiness: "unknown", wording: "unknown" }, status: "open", context: "страница или файл не обработаны",
      evidence_refs: [ref] });
    run.route("intake");
  }
  /** Фото → изображение для модели: обрезка, масштаб, части, качество; обратное преобразование координат. */
  function auditImagePrep(run, info) {
    if (!run) return;
    run.add("transforms", { kind: "image_for_ai", ...info,
      to_original: info.box ? `x_orig = ${info.box[0]} + x_sent / ${info.scale}; y_orig = ${info.box[1]} + y_sent / ${info.scale} (+ смещение части по высоте)` : null });
  }
  /** Вызов ИИ: цель, модель, шаблон и схема с хешами, маршрут (напрямую или через сервер программы). */
  function auditAI(run, purpose, o = {}) {
    if (!run) return null;
    const key = typeof aiKey === "function" ? aiKey() : "";
    const tpl = o.prompt || "";
    return run.aiCall({ purpose, model_requested: o.model || null, template: o.template || null, template_version: o.version || null,
      template_sha256: tpl ? BadAudit.sha256(tpl) : null, schema_sha256: o.schema ? BadAudit.sha256(BadAudit.canonical(o.schema)) : null,
      route: key === "server" ? "server_proxy" : "openrouter_direct", observation: "client_only",
      observation_note: key === "server" ? "тело записано в браузере до отправки на сервер программы; сервер добавляет ключ и пересылает в OpenRouter без изменения тела" : "тело записано в браузере перед отправкой в OpenRouter",
      mode: "real", expected: o.expected || null, component: "openrouter" });
  }
  /** Факты из анкеты ИИ и из разбора того же текста правилами — раздельно, с происхождением. */
  function auditFactsAI(run, ex, call, product, parsed, source) {
    if (!run || !ex || !ex.data) return;
    const d = ex.data, text = String(d.transcript || "");
    const span = (q) => { if (!q) return null; const i = text.indexOf(q); return i < 0 ? null : { start: i, end: i + q.length, encoding: "utf16_code_units", text_ref: "transcript" }; };
    const common = source ? null : "ai_transcript";
    const mism = BadAIExtract.mismatches(product, parsed, engine, null);
    const badIds = new Set(mism.filter((m) => m.kind === "amount").map((m) => m.id));
    for (const [i, a] of (d.actives || []).entries()) {
      const n = a.amount != null && engine.findNutrient(a.name_ru || a.name);
      run.add("facts", { semantic_type: "amount", subject_id: n ? n.id : null, subject: a.name_ru || a.name, raw_value: a.evidence || null,
        normalized_value: a.amount ?? null, unit: a.unit || null, basis: (d.amount_basis || {}).kind || null,
        qualifiers: { alt: a.alt || null, percent: a.percent ?? null, percent_basis: a.percent_basis || null, role: a.role || null },
        group_id: null, evidence_refs: call ? [`${run.ref(call.dir + "/adoption.json")}#/data/actives/${i}`] : [], evidence_span: span(a.evidence),
        source_type: "ai_structured", call_id: call ? call.id : null, confidence: null,
        verification_status: !n ? "not_applicable" : badIds.has(n.id) ? "contradicted_by_rules" : (source ? "confirmed_by_independent_rules" : "consistent_with_rules_same_source"),
        independence: source ? "independent_text_source" : "single_source", common_source: common, adopted: null, adoption_reason: "решается на шаге «Текст»" });
    }
    for (const i of parsed.ingredients.filter((x) => x.amount != null)) {
      const n = engine.findNutrient(i.name);
      run.add("facts", { semantic_type: "amount", subject_id: n ? n.id : null, subject: i.name, raw_value: i.raw || null, normalized_value: i.amount, unit: i.unit,
        basis: "per_unit_by_rules", qualifiers: { label_pct: i.label_pct ?? null, block: i.block || 0 }, evidence_span: span(i.raw),
        source_type: "rules_parser", confidence: null, verification_status: "parser_output", independence: source ? "independent_text_source" : "single_source",
        common_source: common, adopted: null });
    }
    const dz = d.dosing || {};
    run.add("facts", { semantic_type: "dosing", subject: "приём", raw_value: dz.evidence || null, normalized_value: { units_per_intake: dz.units_per_intake ?? null,
      intakes_per_day: dz.intakes_per_day ?? null, audience: dz.audience || null }, unit: dz.unit_name || null, basis: (d.amount_basis || {}).kind || null,
      evidence_span: span(dz.evidence), source_type: "ai_structured", call_id: call ? call.id : null, verification_status: "see_ai_checks", adopted: null });
    const rd = BadTextPrep.dosing(BadTextPrep.stripWebNoise(text).text);
    run.add("facts", { semantic_type: "dosing", subject: "приём", raw_value: rd.from || null, normalized_value: { per_day: rd.perDay ?? null, per_unit: !!rd.perUnit,
      found: rd.found !== false, groups: rd.groups || null }, source_type: "rules_parser", note: rd.note || null, adopted: null });
  }
  /** Поля шага «Текст» на момент заполнения — база для журнала правок. */
  let reviewBase = null;
  function auditReviewBase(origin) {
    try { reviewBase = { origin, at: AUD.iso(), product: JSON.parse(JSON.stringify(productFromReview())) }; } catch { reviewBase = null; }
  }
  /** Правки человека: что было заполнено программой → что ушло в проверку. */
  function auditEdits(run, product) {
    if (!run || !reviewBase) return [];
    const a = reviewBase.product, edits = [];
    const key = (i) => String(i.name || "").trim().toLowerCase();
    const before = new Map(a.ingredients.map((i) => [key(i), i])), after = new Map(product.ingredients.map((i) => [key(i), i]));
    const affected = (nm) => { const n = engine.findNutrient(nm); return n ? [`dose:${n.id}`] : []; };
    for (const [k, i] of after) {
      const o = before.get(k);
      if (!o) edits.push({ field: `ingredients[${i.name}]`, old: null, new: { amount: i.amount, unit: i.unit, label_pct: i.label_pct }, change: "added", affected_checks: affected(i.name) });
      else for (const f of ["amount", "unit", "label_pct"]) if ((o[f] ?? null) !== (i[f] ?? null))
        edits.push({ field: `ingredients[${i.name}].${f}`, old: o[f] ?? null, new: i[f] ?? null, change: "modified", affected_checks: affected(i.name) });
    }
    for (const [k, o] of before) if (!after.has(k)) edits.push({ field: `ingredients[${o.name}]`, old: { amount: o.amount, unit: o.unit }, new: null, change: "removed", affected_checks: affected(o.name) });
    for (const f of ["name", "units_per_day", "amounts_per_unit"]) if ((a[f] ?? null) !== (product[f] ?? null))
      edits.push({ field: f, old: a[f] ?? null, new: product[f] ?? null, change: "modified", affected_checks: f === "name" ? [] : ["dose:*"] });
    if (a.label_text !== product.label_text) edits.push({ field: "label_text", old_sha256: BadAudit.sha256(a.label_text || ""), new_sha256: BadAudit.sha256(product.label_text || ""),
      change: "modified", note: "разделы текста этикетки изменены на шаге «Текст» (это правка анкеты, не изменение оригинала)", affected_checks: ["label:*"] });
    for (const e of edits) run.add("edits", { actor: "user-1", at: AUD.iso(), kind: "form_edit", basis: "правка на шаге «Текст»", source: reviewBase.origin, ...e });
    return edits;
  }
  /** Перед engine.analyze: продукт как есть (для воспроизведения), принятые факты, журнал движка. */
  let engineLog = null;
  function auditAnalyzeStart(run) { engineLog = run ? [] : null; return run ? run.span("analyze", { component: "engine.js", version: window.BAD.rulesHash || null }) : null; }
  function auditAnalyzeEnd(run, span, product, rep, ex, extraFindings = []) {
    if (!run) { engineLog = null; return; }
    const lines = engineLog || []; engineLog = null;
    const pref = run.put(`analysis/product-${(run.meta.nRev || 0) + 1}.json`, { product, ai_data_for_textfindings: ex && ex.data ? { transcript: ex.data.transcript || "" } : null,
      engine: "js", rules_hash: window.BAD.rulesHash || null }, { purpose: "analyzer_input", sensitivity: "label_content" });
    run.put(`analysis/engine-log-${(run.meta.nRev || 0) + 1}.txt`, lines.join("\n"), { purpose: "engine_log", sensitivity: "label_content" });
    for (const i of product.ingredients) {
      const n = engine.findNutrient(i.name);
      run.add("facts", { semantic_type: i.amount != null ? "amount" : "listed_component", subject_id: n ? n.id : null, subject: i.name, raw_value: i.raw || null,
        normalized_value: i.amount ?? null, unit: i.unit || null, basis: product.amounts_per_unit ? "per_unit" : "per_day",
        qualifiers: { label_pct: i.label_pct ?? null, block: i.block || 0, amount_min: i.amount_min ?? null, negative: !!i.negative, role: i.role || null },
        source_type: "review_form", adopted: true, adoption_reason: "значение поля шага «Текст» на момент проверки", analyzer_input_ref: pref });
    }
    // расчёт суточной дозы и сравнение с нормой — данными (формула не исполняется)
    for (const n of rep.nutrients || []) {
      const rows = product.ingredients.filter((i) => i.amount != null && (engine.findNutrient(i.name) || {}).id === n.nutrient_id);
      const k = product.amounts_per_unit ? product.units_per_day : 1;
      run.add("calculations", { subject_id: n.nutrient_id, subject: n.name, inputs: rows.map((i) => ({ name: i.name, raw: i.raw, amount: i.amount, unit: i.unit, amount_min: i.amount_min ?? null })),
        units_per_day: product.units_per_day, amounts_per_unit: product.amounts_per_unit, multiplier: k,
        formula: (product.amounts_per_unit ? "daily = amount × mass_factor × form_factor × units_per_day" : "daily = amount × mass_factor × form_factor") +
          (rows.length > 1 ? "; несколько строк вещества: части одного раздела складываются, из согласованных разделов берётся самый точный, при расхождении — диапазон (см. engine_log)" : ""),
        result: { daily_min: n.daily_min ?? n.daily_amount, daily_max: n.daily_amount, unit: n.unit },
        norm: { adequate: n.adequate ?? null, upper: n.upper ?? null, upper_min: n.upper_min ?? null, limit_note: n.limit_note || null, source: "nutrients.json", rules_hash: window.BAD.rulesHash || null },
        comparison: { ratio_upper: n.ratio_upper, ratio_upper_min: n.ratio_upper_min ?? null, pct_upper: n.pct_upper, operator: "daily_min > upper → превышение; daily_max > upper → возможное превышение",
          state: BadEngine.overState(n) },
        rounding: "без округления; на экране — 3 значащие цифры (fmtNum)", detail_level: "summary",
        engine_log: lines.filter((l) => l.includes(n.name)).slice(0, 12),
        limitation: "коэффициенты солей и пересчёт МЕ↔масса — строками журнала движка, а не отдельными полями" });
      if (rows.length > 1) {
        // одно вещество в нескольких строках/разделах: как движок выбрал суточную дозу
        const decision = lines.filter((l) => l.includes(n.name) && /разделы этикетки|источников:/.test(l));
        const clash = rep.findings.find((f) => f.code === `amount_conflict:${n.nutrient_id}`);
        run.conflict({ type: "DUPLICATE_SCOPE", stage: "analyze", left_ref: pref, right_ref: run.ref("calculations.jsonl"), expected_relation: "one_daily_amount_per_substance",
          observed: `${n.name}: строк с количеством — ${rows.length} (${rows.map((i) => `${i.raw || `${i.name} ${i.amount} ${i.unit}`}${i.block ? ` [раздел ${i.block + 1}]` : ""}`).join("; ")})`,
          // сложены разные строки одного вещества — возможен двойной счёт (одно и то же указано дважды); выбран один раздел — объяснено
          status: clash ? "confirmed" : decision.some((l) => /источников: [2-9]/.test(l)) ? "suspected" : "explained",
          resolution: decision.join(" | ") || "решение движка не записано в журнал",
          impact: { numeric: clash ? "range_used" : decision.some((l) => /источников: [2-9]/.test(l)) ? "possible_double_count" : "none",
            verdict: clash ? "warning_added" : "unknown", readiness: "unknown", wording: "none" },
          context: "одно вещество указано в нескольких строках или разделах этикетки", evidence_refs: [pref, run.ref("calculations.jsonl")] });
      }
    }
    span && span.end("completed", { input_refs: [pref], output_refs: [run.ref("calculations.jsonl"), run.ref("checks.jsonl")] });
    run.route("analyze");
  }
  // исходный статус пункта этикетки → ось «критерий»
  const LC_AXIS = { ok: "pass", fail: "fail", manual: "unknown", na: "not_applicable", advice: "pass", info: "pass" };
  /** Все критерии, включая выполненные; замечания с основанием. */
  function auditChecks(run, rep, revId) {
    if (!run) return;
    const items = (window.BAD.data.rules.label_check || {}).items || [];
    const seen = new Set();
    for (const i of rep.label_checks || []) {
      seen.add(i.id);
      const f = rep.findings.find((x) => x.code === i.id);
      run.add("checks", { check_id: `label:${i.id}:${revId}`, rule_id: i.id, revision_id: revId, kind: "label", title: i.title || null,
        status: LC_AXIS[i.status] || "unknown", app_status: i.status, severity: f ? f.level : null, message: i.message || null, evidence: i.evidence || null,
        finding_code: f ? f.code : null, basis: f ? f.basis || null : null });
    }
    for (const it of items) if (!seen.has(it.id)) run.add("checks", { check_id: `label:${it.id}:${revId}`, rule_id: it.id, revision_id: revId, kind: "label",
      title: it.title || null, status: "not_run", app_status: null, skip_reason: (rep.label_checks || []).length ? "пункт не вычислялся для этого текста" : "проверка этикетки не выполнялась (нет текста)" });
    for (const f of rep.findings) run.add("findings", { finding_id: `${f.code}@${revId}`, revision_id: revId, code: f.code, level: f.level, message: f.message, basis: f.basis || null, ingredient: f.ingredient || null });
    for (const n of rep.nutrients || []) {
      const st = BadEngine.overState(n);
      run.add("checks", { check_id: `dose:${n.nutrient_id}:${revId}`, rule_id: `dose_upper:${n.nutrient_id}`, revision_id: revId, kind: "dose",
        status: n.upper == null ? "not_applicable" : st === "over" ? "fail" : st === "maybe" ? "unknown" : "pass", app_status: st || (n.upper == null ? "no_upper" : "within"),
        expected: n.upper != null ? `≤ ${n.upper} ${n.unit}` : null, observed: `${n.daily_min ?? n.daily_amount}–${n.daily_amount} ${n.unit}`, operation: "daily ≤ upper" });
    }
  }
  /** Готовность к печати: параметры и результат (не разрешение на печать). */
  const readinessOf = (rep, doubts, guess) => { const pr = BadExport.printReadiness(rep, { doubts, doseGuess: guess }); return { params: { doubts, doseGuess: guess }, ...pr }; };
  /** Сводки этапов, которые ревизия наследует от прежней ревизии того же запуска (ревизия — полный снимок результата):
      сверка этикетки с СГР и повторная проверка — из ревизии реестра; сверка СГР с ИИ — до нового ответа реестра
      (после него прежняя сверка ИИ устарела); проверка текста ИИ — до конца запуска. В каждой сводке —
      from_revision: в какой ревизии она получена. */
  const REG_KINDS = new Set(["registry", "registry_unavailable", "registry_error"]);
  function carryOver(run, kind, o, revNext) {
    const c = run._carry || (run._carry = {});
    const tag = (v) => (v ? { ...v, from_revision: revNext } : null);
    if (REG_KINDS.has(kind)) { c.sgr_label = tag(o.sgrLabel); c.recheck = tag(o.recheck); c.ai_sgr = null; }
    if (kind === "ai_sgr") c.ai_sgr = tag(o.aiSgr);
    if (kind === "ai_text") c.ai_text = tag(o.aiText);
    return { sgr_label: c.sgr_label || null, ai_sgr: c.ai_sgr || null, ai_text: c.ai_text || null, recheck: c.recheck || null };
  }
  /** Ревизия результата: отчёт целиком, готовность, реестр, сверки, повторная проверка; предварительность — пока ждём. */
  function auditRevision(run, kind, o = {}) {
    if (!run || !o.report) return null;
    const rep = o.report;
    const carried = carryOver(run, kind, o, `V${(run.meta.nRev || 0) + 1}`);
    const revId = run.revision(kind, { provisional: !!o.pending && o.pending.length > 0, pending: o.pending || [],
      verdict: rep.verdict, counts: rep.counts, assessment: rep.counts.critical ? "non_compliant" : rep.counts.warning ? "needs_review" : "compliant_checked_criteria",
      report: { product: rep.product, verdict: rep.verdict, counts: rep.counts, findings: rep.findings, label_checks: rep.label_checks, nutrients: rep.nutrients,
        ingredients: rep.ingredients, registry_checked: rep.registry_checked ?? null, sgr_label: rep.sgr_label ?? null },
      readiness: o.readiness || null, registry: o.registry || null, ...carried,
      corrections: typeof correctionSummary === "function" ? correctionSummary() : null,
      permission: { approval: "not_implemented", print_submission: "not_implemented" } });
    auditChecks(run, rep, revId);
    return revId;
  }
  /** Повторная проверка: с чем сравнили (связь и способ), что устранено/сохранилось/неизвестно/новое — с доказательством. */
  function auditRecheck(run, rc, product) {
    if (!run || !rc || !rc.base) return null;
    const { base, diff } = rc, rep = report || { findings: [], label_checks: [], nutrients: [] };
    const revNext = `V${(run.meta.nRev || 0) + 1}`;
    const method = rc.link || "same_name_and_sgr";
    const lc = new Map((rep.label_checks || []).map((i) => [i.id, i.status]));
    const DOSE = /^(?:over_upper(?:_sex|_possible)?|child_over(?:_possible)?|low(?:_content|_possible)?):(.+)$/;
    const was = (base.snap ? base.snap.findings : base.findings || []).filter((f) => f[0] !== "info");
    const items = was.map((f) => {
      const code = f[1], msg = f[2] || code;
      const state = diff.fixed.includes(msg) ? "fixed" : diff.unknown.some((u) => u === msg || u.startsWith(msg + " —")) ? "unknown" : "kept";
      let proof = null;
      if (state === "fixed") {
        if (lc.get(code) === "ok") proof = { kind: "label_check_pass", check_ref: `${run.ref("checks.jsonl")}#label:${code}:${revNext}` };
        else if (DOSE.test(code)) {
          const n = (rep.nutrients || []).find((x) => x.nutrient_id === DOSE.exec(code)[1]);
          const st = n ? BadEngine.overState(n) : null;
          if (n && Number.isFinite(n.daily_amount) && st !== "over" && st !== "maybe")
            proof = { kind: "dose_within_limit", check_ref: `${run.ref("checks.jsonl")}#dose:${n.nutrient_id}:${revNext}`, daily: n.daily_amount, upper: n.upper ?? null };
        }
      }
      return { code, level: f[0], message: msg, state, proof, reason: state === "fixed" ? (proof ? "критерий выполнен заново" : "замечание не повторилось, положительной проверки этого критерия нет")
        : state === "unknown" ? (diff.unknown.find((u) => u === msg || u.startsWith(msg + " —")) || msg) : "замечание повторилось" };
    });
    const out = { base_history_id: base.id || null, base_run_id: base.run_id || null, base_revision_id: base.revision_id || null, base_checked_at: base.date || null,
      link_method: method, link_note: method === "opened_from_history" ? "запись открыта из истории и проверена заново" : "последняя проверка с тем же названием; номера СГР совпадают или в одном из текстов их нет",
      base_rules_hash: base.rules || null, rules_hash: window.BAD.rulesHash || null,
      counts: { fixed: diff.fixed.length, kept: diff.kept.length, unknown: diff.unknown.length, added: diff.added.length },
      items, added: diff.added.map((m) => ({ message: m, state: "added" })) };
    const ref = run.put(`revisions/recheck-${revNext}.json`, out, { purpose: "recheck", sensitivity: "label_content" });
    run.add("history", { kind: "recheck", revision_id: revNext, base_history_id: out.base_history_id, base_run_id: out.base_run_id, link_method: method, ref, counts: out.counts });
    if (out.base_rules_hash && out.rules_hash && out.base_rules_hash !== out.rules_hash)
      run.conflict({ type: "CONFIG_DRIFT", stage: "recheck", left_ref: ref, right_ref: null, expected_relation: "same_rules_for_comparison",
        observed: { base: out.base_rules_hash, now: out.rules_hash }, status: "open", impact: { numeric: "unknown", verdict: "unknown", readiness: "none", wording: "recheck" },
        context: "прежняя и новая проверки выполнены по разным версиям правил — «устранено» может объясняться сменой правил", evidence_refs: [ref] });
    for (const it of items.filter((x) => x.state === "fixed" && !x.proof))
      run.conflict({ type: "RECHECK_PROOF", stage: "recheck", left_ref: ref, right_ref: null, expected_relation: "fixed_requires_positive_check",
        observed: { code: it.code, message: it.message }, status: "open", impact: { numeric: "none", verdict: "unknown", readiness: "none", wording: "recheck_fixed" },
        context: "замечание помечено «устранено», потому что не повторилось; отдельного успешного критерия для него нет", evidence_refs: [ref] });
    return { ref, link_method: method, base_history_id: out.base_history_id, base_run_id: out.base_run_id, counts: out.counts };
  }
  /** Что увидел пользователь: тексты заголовков и статусов, счётчики, дозы — со ссылкой на ревизию. */
  function auditUI(run) {
    if (!run || !run.meta.revision_id) return;
    const R = $("result"), t = (sel) => [...R.querySelectorAll(sel)].map((x) => x.textContent.trim()).filter(Boolean);
    const ref = run.put(`outputs/ui-${run.meta.revision_id}.json`, { revision_id: run.meta.revision_id, channel: "ui", at: AUD.iso(), template_version: APP_VERSION,
      verdict_title: t(".verdict-title")[0] || null, summary: t(".verdict p")[0] || null, print_status: t(".print-status")[0] || null,
      print_note: t(".print-note .hint")[0] || null, fix_rows: t(".fix-sum li"), label_chips: t(".lc-chip"), doses: t(".doses .dose").slice(0, 60).map((x) => x.replace(/\s+/g, " ")),
      registry: t(".reg-box").slice(0, 3).map((x) => x.replace(/\s+/g, " ").slice(0, 300)), stale: !!R.querySelector(".stale-note"),
      // что пользователь видел в блоках ИИ: процент/категория, предупреждения и причины снижения, решения по правкам
      ai_sgr: R.querySelector(".sgr-ai") ? { head: t(".sgr-ai .sgr-head").map((x) => x.replace(/\s+/g, " "))[0] || null,
        notes: t(".sgr-ai > .sgr-unv").map((x) => x.replace(/\s+/g, " ").slice(0, 400)), cap_reasons: t(".sgr-ai .sgr-unv li") } : null,
      ai_text: R.querySelector(".lf-ai") ? t(".lf-ai li").slice(0, 60).map((x) => x.replace(/\s+/g, " ").slice(0, 300)) : null }, { purpose: "ui_view" });
    run.add("outputs", { channel: "ui", revision_id: run.meta.revision_id, ref, at: AUD.iso(), regenerated: false });
  }
  /** Выгрузка отчёта (PDF, Word, .md, XLSX, ZIP): байты и SHA-256 — как отданы. */
  async function auditOutput(run, channel, blob, name, extra = {}) {
    if (!run) return;
    const sourceRevision = run.meta.revision_id;   // до ожидания хеша: пока считаем, может появиться следующая ревизия (D12)
    try {
      const bytes = new Uint8Array(await blob.arrayBuffer()), sha = await sha256Of(bytes);
      const b = run.blob(bytes, { sha256: sha, media_type: blob.type || "application/octet-stream", purpose: "report_output", sensitivity: "report",
        always: channel === "md" });
      run.add("outputs", { channel, revision_id: sourceRevision, file_name: name, bytes: bytes.length, sha256: sha, blob_ref: b.ref, stored: b.stored,
        template_version: APP_VERSION, at: AUD.iso(), regenerated: false, ...extra });
    } catch (e) { run.error({ code: "OUTPUT_HASH", stage: "output", message: e.message }); }
  }
  /** Запрос к реестру через свой сервер: что спросили (без секретов), что ответил, сколько записей. */
  function registryFetchFor(run) {
    return async (field, value, limit) => {
      const t0 = performance.now();
      try {
        const data = await registryFetch(field, value, limit);
        if (run) {
          const n = (run.ids.registry_requests || 0) + 1;
          const ref = run.put(`registry/response-${n}.json`, data, { purpose: "registry_response", sensitivity: "public_registry" });
          run.add("registry_requests", { field, value, limit, ok: true, records: (data.elements || []).length, duration_ms: Math.round(performance.now() - t0), at: AUD.iso(), response_ref: ref, source: "network" });
        }
        return data;
      } catch (e) {
        if (run) run.add("registry_requests", { field, value, limit, ok: false, error: e.message, duration_ms: Math.round(performance.now() - t0), at: AUD.iso() });
        throw e;
      }
    };
  }
  /** Итог сверки с реестром — раздельно: сеть, поиск, статус документа, объём сопоставления. */
  function registryAxes(r) {
    if (!r) return { network: "not_requested", search: "not_requested", document: null, scope: null };
    const d = r.labelDiff;
    return { network: r.status === "error" ? "failed" : r.status === "manual" ? "not_connected" : r.status === "loading" ? "pending" : "ok",
      search: r.status === "found" ? "found" : r.status === "not_found" ? "not_found" : r.status === "no_number" ? "no_number" : r.status === "error" ? "unknown" : r.status === "manual" ? "not_run" : r.status,
      number: r.number || null, document: r.record && r.record.data ? { number: r.record.data.NUMB_DOC || null, status: (r.record.data.STATUS && r.record.data.STATUS.name) || null, date: r.record.data.DATE_DOC || null } : null,
      scope: d ? { overall: d.overall ?? null, partial: !!d.partial, composition: !!(d.composition || d.compositionMissing), fixes: (d.fixes || []).length } : null, error: r.error || null };
  }
