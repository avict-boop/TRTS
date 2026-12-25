/* Сгенерировано tools/build_app.py из site/js/app/*.js — не править вручную: правьте части. */
// ===== 00-core.js =====
/* Интерфейс анализатора БАД: фото → распознавание ИИ (анкета) → проверка (engine.js). */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* приватный режим */ } },
  };

  let engine = null, report = null, filter = "all";
  let pkgPhotos = [];                            // фото сторон упаковки [{ url, title }] — для «Сверить с фото»

  // ---------- журнал отладки ----------------------------------------------------
  // Пишется всегда (до 5000 строк); виден в панели «Журнал отладки» внизу формы и в консоли браузера.
  const APP_VERSION = "2026-12-16.21";
  const APP_BUILD = "80ab303466a7";                        // отпечаток сборки — вписывает tools/build_app.py (сверяется с version.json)
  const LOG = [];
  const T0 = performance.now();
  function dbg(msg, level = "debug") {
    const line = `${((performance.now() - T0) / 1000).toFixed(3).padStart(8)} с  ${level === "debug" ? "" : level.toUpperCase() + " "}${msg}`;
    LOG.push(line);
    if (LOG.length > 5000) LOG.splice(0, LOG.length - 5000);
    (console[level] || console.log).call(console, "[БАД]", msg);
    scheduleLogRender();
  }
  let logTimer = 0;
  function scheduleLogRender() {
    if (logTimer) return;
    logTimer = setTimeout(() => {
      logTimer = 0;
      const box = $("debug-log");
      if (!box) return;
      box.textContent = LOG.join("\n");
      $("debug-count").textContent = LOG.length;
      if ($("debug").open) box.scrollTop = box.scrollHeight;
    }, 150);
  }
  window.addEventListener("error", (e) => dbg(`Ошибка JS: ${e.message} (${e.filename}:${e.lineno})`, "error"));
  window.addEventListener("unhandledrejection", (e) => dbg(`Необработанная ошибка: ${e.reason && (e.reason.stack || e.reason.message) || e.reason}`, "error"));
  dbg(`Анализатор БАД ${APP_VERSION} (сборка ${APP_BUILD}); ${navigator.userAgent}`);
  dbg(`Экран ${screen.width}×${screen.height} @${devicePixelRatio}x, окно ${innerWidth}×${innerHeight}, язык ${navigator.language}, ` +
    `${navigator.onLine ? "онлайн" : "ОФЛАЙН"}, адрес ${location.href}`);

  // ---------- справочники и движок --------------------------------------------
  const DATA_FILES = ["prohibited", "nutrients", "additives", "rules", "special"];
  const dataReady = Promise.all(DATA_FILES.map((n) =>
    fetch(`data/${n}.json`).then((r) => { if (!r.ok) throw new Error(n); return r.text(); })))
    .then((texts) => {
      const [prohibited, nutrients, additives, rules, special] = texts.map((t) => JSON.parse(t));
      window.BAD.data = { prohibited, nutrients, additives, rules, special };   // для справочника (ref.js)
      // журнал аудита: какие именно справочники загружены (байты и SHA-256 — как получены)
      window.BAD.dataFiles = Object.fromEntries(DATA_FILES.map((n, i) => [n, { bytes: new TextEncoder().encode(texts[i]).length,
        sha256: window.BadAudit ? BadAudit.sha256(texts[i]) : null }]));
      // версия правил: контрольная сумма справочников — по ней видно, по каким правилам сделана проверка из истории
      let h = 2166136261; for (const ch of JSON.stringify(window.BAD.data)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
      window.BAD.rulesHash = h.toString(36);
      engine = BadEngine.createEngine({ prohibited, nutrients, additives, rules, special }, { log: (m) => { dbg(m); if (engineLog) engineLog.push(m); } });
      dbg(`Справочники загружены: запрещённых ${prohibited.items.length}, нормируемых ${nutrients.items.length}, ` +
        `разрешённых добавок ${Object.keys(additives.permitted || {}).length}, форм веществ ${Object.keys(special.forms_adult || {}).length}, ` +
        `OCR-исправлений ${(rules.ocr_fixes || []).length}`);
    })
    .catch((e) => { dbg(`Справочники не загрузились: ${e.message}`, "error"); showError("Не удалось загрузить справочники. Обновите страницу."); });

  window.BAD = { dataReady, data: null };

  // ---------- элементы --------------------------------------------------------
  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === "class") e.className = v;
      else if (k === "style") e.style.cssText = v;
      else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v);
    }
    for (const c of kids) if (c != null && c !== false) e.append(c);
    return e;
  }
  const reduceMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  /** Прокрутить к элементу (без анимации, если пользователь просил уменьшить движение). */
  const scrollToEl = (node) => node && node.scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "start" });
  function showError(msg) {
    $("err").replaceChildren(msg ? el("div", { class: "error" }, msg) : "");
    // карточка ошибки: журнал этого запуска можно выгрузить для аудита
    let run = null;
    try { run = curRun; } catch { /* журнал аудита ещё не подключён (ошибка при запуске страницы) */ }
    if (msg && run) { run.error({ code: "UI_ERROR", stage: "ui", message: String(msg) });
      $("err").firstElementChild.append(" ", el("button", { type: "button", class: "btn ghost small", onclick: () => auditDialog({ kind: "error", runs: [run.id], related: true, title: "Ошибка проверки: журнал до отказа." }) }, "Скачать для аудита (.zip)")); }
    if (msg) $("err").scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "nearest" });
  }
// ===== 05-audit.js =====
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
  function auditAnalyzeEnd(run, span, product, rep, ex, extraFindings = [], srcText = null) {
    if (!run) { engineLog = null; return; }
    const lines = engineLog || []; engineLog = null;
    const pref = run.put(`analysis/product-${(run.meta.nRev || 0) + 1}.json`, { product, ai_data_for_textfindings: srcText != null ? { transcript: srcText } : ex && ex.data ? { transcript: ex.data.transcript || "" } : null,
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
    const { base, diff } = rc;
    const revNext = `V${(run.meta.nRev || 0) + 1}`;
    const method = rc.link || "same_name_and_sgr";
    // статус и доказательство — из самого сравнения (recheckDiff): «устранено» только с положительной проверкой (аудит 17.12, D10)
    const REF = { label_check_pass: (it) => `#label:${it.code}:${revNext}`, dose_within_limit: (it) => `#dose:${it.code.split(":")[1]}:${revNext}`,
      dose_above_15: (it) => `#dose:${it.code.split(":")[1]}:${revNext}`, registry_recheck: () => `#registry:${revNext}`,
      full_text_scan: (it) => `#text:${it.code}:${revNext}`, same_substance_rechecked: (it) => `#substance:${it.code}:${revNext}` };
    const items = (diff.items || []).map((it) => ({ code: it.code, level: it.level, message: it.message, group: it.group || null, state: it.state,
      proof: it.proof ? { ...it.proof, check_ref: `${run.ref("checks.jsonl")}${(REF[it.proof.kind] || (() => ""))(it)}` } : null, reason: it.reason }));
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
      scope: d ? { overall: d.overall ?? null, partial: !!d.partial, composition: !!d.composition, composition_missing: !!d.compositionMissing, fixes: (d.fixes || []).length } : null, error: r.error || null };
  }
// ===== 10-recognition.js =====
  // ---------- распознавание фото ---------------------------------------------

  /** Метка ориентации EXIF из JPEG (1 — без поворота, 6 — повернуть на 90°, 3 — 180°, 8 — 270°). Только для журнала. */
  async function exifOrientation(file) {
    try {
      const v = new DataView(await file.slice(0, 128 * 1024).arrayBuffer());
      if (v.getUint16(0) !== 0xffd8) return null;
      for (let off = 2; off + 4 < v.byteLength;) {
        const marker = v.getUint16(off), len = v.getUint16(off + 2);
        if (marker === 0xffe1 && v.getUint32(off + 4) === 0x45786966) {
          const t = off + 10, le = v.getUint16(t) === 0x4949;
          const ifd = t + v.getUint32(t + 4, le), n = v.getUint16(ifd, le);
          for (let i = 0; i < n; i++) {
            const e = ifd + 2 + i * 12;
            if (v.getUint16(e, le) === 0x0112) return v.getUint16(e + 8, le);
          }
          return null;
        }
        off += 2 + len;
      }
    } catch { /* не JPEG или повреждён */ }
    return null;
  }

  /** Открыть фото. <img> учитывает EXIF-поворот во всех современных браузерах (в отличие от createImageBitmap в Safari). */
  async function loadBitmap(file) {
    const orient = await exifOrientation(file);
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.decoding = "async";
      img.src = url;
      await img.decode();
      dbg(`Фото открыто: ${img.naturalWidth}×${img.naturalHeight}, EXIF-ориентация ${orient ?? "нет"}`);
      return img;
    } catch (e) {
      dbg(`Не удалось открыть фото через <img> (${e.message}) — пробую createImageBitmap`, "warn");
      const bmp = await createImageBitmap(file, { imageOrientation: "from-image" }).catch(() => null);
      if (bmp) return bmp;
      const heic = /hei[cf]/i.test(file.type || file.name || "");
      throw new Error(heic ? "Этот браузер не умеет открывать фото HEIC. Сохраните фото как JPEG или сделайте снимок кнопкой «Сфотографировать»."
        : "Не удалось открыть фото. Попробуйте другое фото или формат JPEG/PNG.");
    }
  }
  const imgW = (img) => img.naturalWidth || img.width, imgH = (img) => img.naturalHeight || img.height;

  /** Найти светлую область с текстом (наклейку) — тот же алгоритм, что find_label_box в ocr.py. */
  function findLabelBox(img) {
    const k0 = Math.min(1, 400 / Math.max(imgW(img), imgH(img)));
    const w = Math.max(1, Math.round(imgW(img) * k0)), h = Math.max(1, Math.round(imgH(img) * k0));
    const c = el("canvas"); c.width = w; c.height = h;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);
    const d = ctx.getImageData(0, 0, w, h).data, g = new Float32Array(w * h);
    let lo = 255, hi = 0;
    for (let i = 0; i < w * h; i++) {
      const v = 0.299 * d[4 * i] + 0.587 * d[4 * i + 1] + 0.114 * d[4 * i + 2];
      g[i] = v; if (v < lo) lo = v; if (v > hi) hi = v;
    }
    const thr = lo + (hi - lo) * 0.66, rows = [], cols = [];
    for (let y = 0; y < h; y++) { let n = 0; for (let x = 0; x < w; x++) n += g[y * w + x] > thr; if (n / w > 0.45) rows.push(y); }
    for (let x = 0; x < w; x++) { let n = 0; for (let y = 0; y < h; y++) n += g[y * w + x] > thr; if (n / h > 0.45) cols.push(x); }
    if (!rows.length || !cols.length) { dbg("Светлая область не найдена — обрезка не нужна"); return null; }
    const k = imgW(img) / w;
    const box = [Math.floor(cols[0] * k), Math.floor(rows[0] * k),
      Math.ceil((cols[cols.length - 1] + 1) * k), Math.ceil((rows[rows.length - 1] + 1) * k)];
    const share = ((box[2] - box[0]) * (box[3] - box[1])) / (imgW(img) * imgH(img));
    if (!(share > 0.12 && share < 0.92)) {
      dbg(`Светлая область ${box.join(",")} занимает ${Math.round(share * 100)}% фото — обрезка не делается`);
      return null;
    }
    dbg(`Найдена этикетка: x ${box[0]}–${box[2]}, y ${box[1]}–${box[3]} (${Math.round(share * 100)}% площади фото)`);
    return box;
  }

  const letters = (t) => (t.match(/\p{L}/gu) || []).length;
  const MIN_LETTERS = 80; // меньше — считаем, что текст не распознан, и пробуем по-другому

  /** Распознать одно фото выбранным способом → { text, note }. Без привязки к экрану. */
  async function ocrToText(file, mode, ui) {
    const status = { set textContent(v) { ui.status(v); } };
    const t0 = performance.now(), run = ui.run || curRun;
    const sp = run && run.span("ocr", { component: mode === "server" ? "server_vision" : "openrouter_ocr" });
    let r;
    try { r = mode === "server" ? await recognizeServer(file, status, run) : await recognizeAI(file, status, run); }
    catch (e) { if (sp) { sp.end("failed", { reason_code: "OCR_FAILED", message: e.message }); run.error({ code: "OCR_FAILED", stage: "ocr", message: e.message }); } throw e; }
    if (run) {
      const ref = run.put(`sources/ocr-${(run.ids.ocr = (run.ids.ocr || 0) + 1)}.txt`, r.text, { purpose: "ocr_text", sensitivity: "label_content" });
      sp.end("completed", { output_refs: [ref] }); run.route("ocr");
    }
    dbg(`Распознано за ${Math.round(performance.now() - t0)} мс, ${r.text.length} символов`);
    dbg(`Текст от ИИ:\n${r.text}`);
    return r;
  }

  /** Шаг 2 мастера: распознать выбранное фото и перейти к проверке текста. */
  async function recognize(file) {
    const status = $("ocr-status"), bar = $("ocr-progress"), fill = bar.firstElementChild;
    const btn = $("recognize-btn");
    btn.disabled = true; btn.textContent = "Распознаю…"; showError("");
    const mode = recogMode();
    bar.hidden = true; fill.style.width = "0%";
    status.textContent = "Готовлю фото…";
    try {
      // многостраничный скан PDF — все страницы одним запросом
      const files = currentPages && currentPages[0] === file ? currentPages : [file];
      const run = curRun;
      if (mode === "ai") {
        try {
          const ex = await extractWithAI({ files, run }, status);
          // пока ИИ отвечал, пользователь начал другую проверку — ответ к ней не относится и анкету не меняет
          if (run !== curRun) { if (ex.call) ex.call.end("discarded_stale", { target_run_id: run.id, current_run_id: curRun && curRun.id, reason_code: "NEW_INPUT" }); return; }
          if (files.length > 1) ex.note = `Распознано страниц: ${files.length}. ${ex.note}`;
          store.set("recogChosen", true);
          status.textContent = ex.note;
          await toReviewAI(ex);
          return;
        } catch (e) {
          if (e.needKey || !e.aiLog || !e.parse) throw e;
          dbg("ИИ не вернул анкету — распознаю старым способом (переписать текст) и разбираю правилами", "warn");
        }
      }
      const parts = [];
      let r = null;
      for (const [k, x] of files.entries()) {
        r = await ocrToText(x, mode, { run, status: (t) => { status.textContent = files.length > 1 ? `Страница ${k + 1} из ${files.length}: ${t}` : t; },
          progress: (p) => { fill.style.width = p + "%"; } });
        parts.push(r.text);
      }
      store.set("recogChosen", true);
      if (run !== curRun) { if (run) run.ev("ocr", "discarded_stale", { reason_code: "NEW_INPUT" }); return; }
      const note = files.length > 1 ? `Распознано страниц: ${files.length}. ${r.note}` : r.note;
      status.textContent = note;
      toReview(parts.join("\n\n"), note);
    } catch (e) {
      status.textContent = "";
      dbg(`Распознавание не удалось: ${e && (e.stack || e.message) || e}`, "error");
      showError(e.message || String(e));
      if (e.needKey) { $("ai-key").scrollIntoView({ block: "center" }); $("ai-key").focus({ preventScroll: true }); }
    } finally {
      setTimeout(() => { bar.hidden = true; }, 600);
      btn.disabled = false; btn.textContent = "Распознать";
    }
  }

  // ---------- распознавание через ИИ (OpenRouter) ------------------------------------
  // Модель только переписывает текст этикетки (инструкция — rules.json → ai_ocr.prompt);
  // проверку делает engine.js по справочникам. Ключ хранится только в localStorage этого браузера.
  const OPENROUTER = "https://openrouter.ai/api/v1";
  let RULES = null, serverVision = null;
  // Свой сервер со входом по паролю и ключом OpenRouter (OPENROUTER_API_KEY): запросы к ИИ идут через сервер, он
  // добавляет ключ — в браузере ключ не нужен и не появляется. SERVER_KEY — метка «ключ на сервере» вместо ключа.
  const SERVER_KEY = "server";
  let serverKey = false;
  const ownKey = () => $("ai-key").value.trim();
  const aiKey = () => (serverKey ? SERVER_KEY : ownKey());
  // правила уже загружены вместе со справочниками (dataReady) — второй запрос не нужен
  dataReady.then(() => { RULES = window.BAD.data.rules; initModels(); }).catch(() => {});

  // распознавание — только ИИ (OpenRouter или сервер приложения); «На устройстве» убрано: таблицы этикеток читались с ошибками
  function recogMode() { return document.querySelector('input[name="recog"]:checked')?.value || "ai"; }
  function applyRecogMode() {
    const mode = recogMode();
    store.set("recog", mode);
    $("ai-settings").hidden = mode !== "ai";
    $("privacy").textContent = mode === "server" ? "Фото отправляются для распознавания на сервер приложения (и провайдеру модели ИИ)."
      : serverKey ? "Фото отправляются для распознавания через сервер приложения в OpenRouter (провайдеру выбранной модели ИИ)."
      : "Фото отправляются для распознавания в OpenRouter (провайдеру выбранной модели ИИ).";
    dbg(`Способ распознавания: ${mode === "server" ? "ИИ на сервере" : serverKey ? "ИИ через OpenRouter (ключ на сервере)" : "ИИ через OpenRouter"}`);
  }
  for (const r of document.querySelectorAll('input[name="recog"]')) r.addEventListener("change", () => { store.set("recogChosen", true); applyRecogMode(); });
  $("ai-key").value = store.get("aiKey", "");
  // Ключ сохраняется сразу при вводе (не только при уходе из поля) — вводить его нужно один раз в браузере
  $("ai-key").addEventListener("input", () => store.set("aiKey", $("ai-key").value.trim()));
  $("ai-key").addEventListener("change", () => {
    store.set("aiKey", $("ai-key").value.trim()); dbg(`Ключ OpenRouter ${$("ai-key").value.trim() ? "сохранён" : "удалён"}`);
    if ($("ai-key").value.trim()) loadModels();
  });
  $("ai-model").addEventListener("change", () => { store.set("aiModel", $("ai-model").value); dbg(`Модель: ${$("ai-model").value}`); });
  {
    const saved = store.get("recog", "ai");
    const radio = (saved !== "local" && $("recog-" + saved)) || $("recog-ai");
    radio.checked = true;
    applyRecogMode();
  }
  // Свой сервер с ключом в OPENROUTER_API_KEY: на GitHub Pages /api нет — не спрашиваем (иначе 404 в консоли), пункт скрыт
  const serverHealth = /\.github\.io$/i.test(location.hostname) ? Promise.resolve(null)
    : fetch("api/health").then((r) => (r.ok ? r.json() : null)).catch(() => null);
  serverHealth.then((h) => {
    if (h) window.BAD.server = { app: h.app || null, auth: h.auth ? !!h.auth.enabled : null, registry: !!(h.registry && h.registry.available),
      openrouter: !!(h.openrouter && h.openrouter.available), audit_delivery: h.audit_delivery || null };
    window.BAD.serverChecked = true;
    if (window.BAD.auditHealth) window.BAD.auditHealth();          // автокопирование для аудита: очередь устройства
    if (h && h.registry && h.registry.available) {
      serverApi = "api";
      const reg = h.registry.reachable === false ? `реестр СГР — портал ЕАЭС не ответил (${h.registry.error || "ошибка"})` : "реестр СГР";
      const sync = h.sync && h.sync.available ? "синхронизация истории" : `синхронизация недоступна (${(h.sync && h.sync.error) || "нет хранилища"})`;
      dbg(`Сервер приложения: ${reg}; ${sync}`);
      if (h.sync && h.sync.available) syncSoon();
      if (APP.view === "history") renderHistory();
    }
    if (h && h.openrouter && h.openrouter.available) {
      // ключ на сервере: поле ключа не нужно, распознавание и анкета — «ИИ через OpenRouter» (все модели на выбор)
      serverKey = true;
      $("ai-key-wrap").hidden = true;
      $("ai-key-hint").hidden = true;
      $("ai-key-server").hidden = false;
      dbg("Ключ OpenRouter настроен на сервере: запросы к ИИ идут через сервер, вводить ключ не нужно");
      if (recogMode() !== "ai") $("recog-ai").checked = true;
      applyRecogMode();
      loadModels();
    } else if (h && h.vision && h.vision.available) {
      serverVision = h.vision;
      $("recog-server-wrap").hidden = false;
      dbg(`Сервер умеет распознавать через ИИ (модель ${h.vision.model})`);
      if (store.get("recog", null) == null || store.get("recog") === "server") { $("recog-server").checked = true; applyRecogMode(); }
    }
  }).catch(() => {});

  // Полный список OpenRouter — около 800 КБ. Загружаем его, только когда ИИ через OpenRouter действительно нужен:
  // ключ уже введён, или пользователь открыл выбор модели. Храним только модели с изображениями (несколько КБ) сутки.
  let modelsLoad = null;
  // v2 — с пределом длины ответа модели (maxOut); старый список без него обновляется
  const modelsCache = () => { const c = store.get("aiModels", null); return c && c.v === 2 && Array.isArray(c.list) ? c : null; };
  const modelsStale = () => { const c = modelsCache(); return !c || !c.list.length || Date.now() - c.t > 864e5; };
  function initModels() {
    fillModels(modelsCache()?.list || []);
    if (modelsStale()) { if (aiKey() && recogMode() === "ai") loadModels(); }
    else dbg(`OpenRouter: список моделей из памяти браузера (${modelsCache().list.length}, обновится через сутки)`);
  }
  function loadModels() {
    if (!RULES || !modelsStale()) return Promise.resolve();
    return (modelsLoad ||= (async () => {
      try {
        const t = performance.now();
        const res = await fetch(`${OPENROUTER}/models`);
        const all = (await res.json()).data || [];
        const models = all.filter((m) => (m.architecture?.input_modalities || []).includes("image") && !m.id.endsWith(":batch"))
          .map((m) => ({ id: m.id, name: m.name, created: m.created, pricing: m.pricing ? { prompt: +m.pricing.prompt, completion: +m.pricing.completion } : null,
            maxOut: (m.top_provider && m.top_provider.max_completion_tokens) || null }));
        store.set("aiModels", { v: 2, t: Date.now(), list: models });
        dbg(`OpenRouter: ${all.length} моделей, с поддержкой изображений ${models.length} (${Math.round(performance.now() - t)} мс), сохранено на сутки`);
        fillModels(models);
      } catch (e) {
        dbg(`Список моделей OpenRouter не загрузился: ${e.message}`, "warn");
      } finally { modelsLoad = null; }
    })());
  }
  /** Предел длины ответа модели (токенов) из списка OpenRouter; null — неизвестен (тогда max_tokens не передаётся). */
  async function modelMaxOut(model) {
    if (modelsStale()) await Promise.race([loadModels(), new Promise((r) => setTimeout(r, 5000))]);
    const m = (modelsCache()?.list || []).find((x) => x.id === model);
    return (m && m.maxOut) || null;
  }
  /** Запрос к ИИ без своего лимита длины ответа: предел — только у самой модели (если известен; иначе max_tokens не передаётся).
      make() → тело запроса. OpenRouter заранее проверяет, хватит ли денег на ответ такой длины; если нет
      («…can only afford 15000») — повтор с доступным пределом. → { res, data, text, ms, maxTokens }. */
  async function postAINoLimit(key, make, model, onWait, call = null, reason = "initial") {
    let max = await modelMaxOut(model).catch(() => null);
    const body = () => { const b = make(); delete b.max_tokens; return max ? { ...b, max_tokens: max } : b; };
    let r = await postAI(key, body(), onWait, call, reason);
    const afford = r.res.status === 402 && /afford\s+(\d+)/i.exec(r.text);
    if (afford && +afford[1] >= 1000 && +afford[1] < (max || Infinity)) {
      dbg(`На счёте OpenRouter хватает на ответ до ${afford[1]} токенов — повторяю с этим пределом`, "warn");
      max = +afford[1];
      r = await postAI(key, body(), onWait, call, "afford_retry_402");
    }
    return Object.assign(r, { maxTokens: max });
  }
  function fillModels(list) {
    const cfg = RULES.ai_ocr, sel = $("ai-model");
    const wanted = store.get("aiModel", cfg.default_model);
    const models = list.slice();
    const rank = (id) => { const i = cfg.preferred_models.findIndex((p) => id === p || id.startsWith(p)); return i < 0 ? 99 : i; };
    models.sort((a, b) => rank(a.id) - rank(b.id) || (b.created || 0) - (a.created || 0));
    if (!models.some((m) => m.id === wanted)) models.unshift({ id: wanted, name: wanted });
    const price = (m) => m.pricing ? ` — $${(m.pricing.prompt * 1e6).toFixed(2)} / $${(m.pricing.completion * 1e6).toFixed(2)} за 1 млн токенов` : "";
    sel.replaceChildren(...models.map((m) => {
      const o = el("option", { value: m.id }, `${m.name || m.id}${price(m)}`);
      if (m.id === wanted) o.selected = true;
      return o;
    }));
  }
  for (const ev of ["pointerdown", "focus", "keydown"]) $("ai-model").addEventListener(ev, () => loadModels());

  /** Цветное фото, обрезанное по этикетке и уменьшенное, — для модели ИИ. */
  /** Фото для ИИ: обрезка по этикетке и уменьшение до max_image_side. Длинный скриншот (страница сайта) сжимать нельзя —
      мелкий текст станет нечитаемым; его режем на части по высоте с перекрытием и отправляем все части одним запросом. */
  async function prepareImageForAI(file, useCrop = true, run = null) {
    const img = await loadBitmap(file);
    const orient = run ? await exifOrientation(file) : null;
    dbg(`Файл: ${file.name || "без имени"}, ${file.type || "тип неизвестен"}, ${(file.size / 1024).toFixed(0)} КБ`);
    const found = useCrop ? findLabelBox(img) : null;
    const box = found || [0, 0, imgW(img), imgH(img)];
    const cw = box[2] - box[0], ch = box[3] - box[1];
    const side = RULES.ai_ocr.max_image_side, cfg = RULES.ai_ocr.tiles;
    const render = (sx, sy, sw, sh, k) => {
      const c = el("canvas"); c.width = Math.round(sw * k); c.height = Math.round(sh * k);
      const ctx = c.getContext("2d"); ctx.imageSmoothingQuality = "high";
      ctx.drawImage(img, box[0] + sx, box[1] + sy, sw, sh, 0, 0, c.width, c.height);
      return c.toDataURL("image/jpeg", RULES.ai_ocr.jpeg_quality);
    };
    if (!found && ch / cw > cfg.min_ratio) {
      // масштаб: ширина части до cfg.width; если частей нужно больше cfg.max — уменьшаем ровно до покрытия всей высоты
      const fit = side * ((cfg.max - 1) * (1 - cfg.overlap) + 1) / ch;
      const k = Math.min(1, cfg.width / cw, fit), tileH = Math.floor(side / k), step = Math.floor(tileH * (1 - cfg.overlap));
      const n = Math.max(1, Math.ceil((ch - tileH) / step) + 1);
      if (n > 1) {
        const urls = [];
        for (let i = 0; i < n; i++) {
          const y = Math.min(i * step, ch - tileH);
          urls.push(render(0, y, cw, tileH, k));
        }
        dbg(`Для ИИ: длинный скриншот ${cw}×${ch} — ${n} частей ${Math.round(cw * k)}×${Math.round(tileH * k)}, перекрытие ${Math.round(cfg.overlap * 100)}%, ` +
          `${Math.round(urls.reduce((sum, u) => sum + u.length, 0) * 3 / 4 / 1024)} КБ`);
        auditImagePrep(run, { file: file.name || null, original: [imgW(img), imgH(img)], exif_orientation: orient, crop: false, box: box, scale: k,
          tiles: { n, tile_height_px: tileH, step_px: step, overlap: cfg.overlap, offsets_y: Array.from({ length: n }, (_, i) => Math.min(i * step, ch - tileH)) },
          sent: urls.map((u) => ({ sha256: BadAudit.sha256(BadAudit.dataUrlBytes(u).bytes), bytes: Math.round(u.length * 3 / 4) })), jpeg_quality: RULES.ai_ocr.jpeg_quality });
        const regions = Array.from({ length: n }, (_, i) => ({ x: box[0], y: box[1] + Math.min(i * step, ch - tileH), w: cw, h: tileH,
          sentW: Math.round(cw * k), sentH: Math.round(tileH * k) }));
        return { url: urls, cropped: false, regions };
      }
    }
    const k = Math.min(1, side / Math.max(cw, ch));
    const url = render(0, 0, cw, ch, k);
    dbg(`Для ИИ: ${found ? "обрезка" : "всё фото"}, ${Math.round(cw * k)}×${Math.round(ch * k)}, ${Math.round((url.length * 3) / 4 / 1024)} КБ JPEG`);
    if (run) auditImagePrep(run, { file: file.name || null, original: [imgW(img), imgH(img)], exif_orientation: orient, crop: !!found, box, scale: k, tiles: null,
      sent: [{ sha256: BadAudit.sha256(BadAudit.dataUrlBytes(url).bytes), bytes: Math.round(url.length * 3 / 4) }], jpeg_quality: RULES.ai_ocr.jpeg_quality,
      max_side: side, crop_rule: "светлая область 12–92% площади (find_label_box)" });
    return { url, cropped: !!found, regions: [{ x: box[0], y: box[1], w: cw, h: ch, sentW: Math.round(cw * k), sentH: Math.round(ch * k) }] };
  }

  const AI_ERRORS = {
    401: "Неверный или отозванный ключ OpenRouter.",
    402: "На счёте OpenRouter недостаточно средств.",
    403: "OpenRouter отказал в доступе: ключ ограничен или модель недоступна.",
    404: "Модель не найдена — выберите другую.",
    408: "OpenRouter: превышено время ожидания.",
    429: "Слишком много запросов к OpenRouter — повторите через минуту.",
  };
  /** Понятная причина ошибки ответа модели (напрямую из OpenRouter или через сервер). */
  function aiErrorText(res, data, key) {
    if (data && data.login) return "Вход на сайт истёк — обновите страницу и введите пароль.";
    if (key === SERVER_KEY && (res.status === 401 || res.status === 403))
      return `OpenRouter не принял ключ, настроенный на сервере (${data?.error?.message || `ошибка ${res.status}`}). Ключ меняет администратор сервера.`;
    if (key === SERVER_KEY && res.status === 402) return "На счёте OpenRouter (ключ на сервере) недостаточно средств.";
    return AI_ERRORS[res.status] || `OpenRouter: ${data?.error?.message || `ошибка ${res.status}`}`;
  }
  /** Запрос к модели: через сервер (его ключ) или напрямую в OpenRouter (ключ из этого браузера). */
  function aiFetch(key, body) {
    const headers = { "Content-Type": "application/json", "HTTP-Referer": location.origin + location.pathname, "X-Title": "BAD Checker (TRTS)" };
    if (key === SERVER_KEY) return serverAI(body, headers);
    return fetch(`${OPENROUTER}/chat/completions`, { method: "POST", headers: { ...headers, Authorization: `Bearer ${key}` }, body });
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  /** Запрос к модели через сервер — задачей: сервер сразу отвечает номером задачи, браузер коротко опрашивает его,
      пока модель отвечает (до нескольких минут). Долгий запрос телефон может оборвать (свернули приложение, сменилась
      сеть) — а ответ уже оплачен; так он не теряется: опрос продолжается, ответ ждёт на сервере 15 минут, а такой же
      запрос, пока ответ не получен, сервер не отправляет в OpenRouter второй раз. → Response с ответом OpenRouter. */
  async function serverAI(body, headers) {
    let res;
    for (let i = 0; ; i++) {
      try { res = await fetch("api/openrouter/jobs", { method: "POST", headers, body }); break; }
      catch (e) {                            // повтор безопасен: дошедший запрос сервер не отправит в OpenRouter дважды
        if (i >= 2) throw e;
        dbg(`Запрос к ИИ не ушёл на сервер (${e.message}) — повторяю`, "warn");
        await sleep(2000);
      }
    }
    if (res.status === 404) {                // сервер старой версии — без задач
      const d = await res.clone().json().catch(() => null);
      if (!d || typeof d.error === "string") return fetch("api/openrouter/chat/completions", { method: "POST", headers, body });
    }
    if (res.status !== 202) return res;
    const job = (await res.json()).job;
    if (!/^[0-9a-f]{32}$/.test(job || "")) throw new Error("сервер не вернул номер запроса к ИИ");
    dbg(`Запрос к ИИ на сервере: задача ${job.slice(0, 8)}`);
    const t0 = Date.now();
    // паузы опроса — для журнала аудита: свёрнутое приложение или погашенный экран не опрашивают сервер,
    // ответ ждёт там, и ожидание на устройстве длиннее, чем отвечала модель
    const wait = { polls: 0, pauses: 0, paused_ms: 0 };
    for (let fails = 0; ;) {
      const want = Math.min(3000, 1000 + (Date.now() - t0) / 20), it0 = Date.now();
      await sleep(want);
      let r, err = null;
      try { r = await fetch(`api/openrouter/jobs/${job}`, { cache: "no-store" }); wait.polls++; }
      catch (e) { err = e; }
      const late = Date.now() - it0 - want;
      if (late > 10000) { wait.pauses++; wait.paused_ms += late; }
      if (err) {                             // нет связи (телефон свернул приложение, сменилась сеть) — спросим ещё раз
        if (++fails >= 30) throw Object.assign(err, { jobKept: true });
        if (fails === 1) dbg(`Нет связи с сервером при ожидании ответа ИИ (${err.message}) — жду и спрашиваю снова`, "warn");
        continue;
      }
      fails = 0;
      if (r.status !== 202) { r.aiWait = wait; return r; }
    }
  }
  /** Время запроса к ИИ для журнала: на сервере (сколько отвечала модель) и на устройстве (паузы ожидания). */
  function aiTiming(res) {
    let server = null;
    try { const h = res && res.headers && res.headers.get("X-AI-Job-Timing"); server = h ? JSON.parse(h) : null; } catch { server = null; }
    return { server: server && typeof server === "object" ? server : null, client: (res && res.aiWait) || null };
  }
  /** «45 с», «2 мин 05 с» — сколько ждём ответа ИИ. */
  const fmtWait = (s) => (s == null ? "" : s < 60 ? `${s} с` : `${Math.floor(s / 60)} мин ${String(s % 60).padStart(2, "0")} с`);
  /** Счётчик секунд ожидания для шага «Распознать»: отдельная строка вне живой области (диктор не зачитывает каждую секунду). */
  function aiTimer(status) {
    if (status && typeof status.onWait === "function") return status.onWait;
    if (status !== $("ocr-status")) return null;
    const t = $("ai-timer");
    return (s) => { t.textContent = s == null ? "" : `Ждём ответ ИИ: ${fmtWait(s)}`; };
  }

  async function recognizeAI(file, status, run = null) {
    await dataReady;
    if (!RULES) { await dataReady; RULES = window.BAD.data.rules; }
    const key = aiKey();
    if (!key) throw Object.assign(new Error("Вставьте ключ OpenRouter в поле «Ключ OpenRouter» выше."), { needKey: true });
    const model = $("ai-model").value || RULES.ai_ocr.default_model;
    let img = await prepareImageForAI(file, true, run);
    let r = await callAI(key, model, img.url, status, run);
    if (letters(r.text) < MIN_LETTERS && img.cropped) {
      dbg(`ИИ вернул мало текста (${letters(r.text)} букв) — повторяю со всем фото`, "warn");
      if (run) run.ev("ocr_retry", "fallback", { reason_code: "FEW_LETTERS", message: `${letters(r.text)} букв после обрезки — повтор со всем фото` });
      status.textContent = "Мало текста — повторяю со всем фото…";
      img = await prepareImageForAI(file, false, run);
      const r2 = await callAI(key, model, img.url, status, run);
      if (letters(r2.text) > letters(r.text)) r = r2;
    }
    if (letters(r.text) < 15) throw new Error("ИИ не нашёл текста на фото. Проверьте, что этикетка в кадре и читается, или выберите другую модель.");
    return r;
  }

  async function callAI(key, model, image, status, run = null) {
    status.textContent = "Распознаю с помощью ИИ… (обычно до минуты)";
    dbg(`=== Распознавание ИИ: модель ${model} ===`);
    const call = auditAI(run, "ocr_transcribe", { model, template: "ai_ocr", prompt: RULES.ai_ocr.prompt, expected: "текст этикетки как есть" });
    let r;
    try {
      r = await postAINoLimit(key, () => ({ model, temperature: 0, messages: [{ role: "user", content: [
        { type: "text", text: RULES.ai_ocr.prompt + ([].concat(image).length > 1 ? "\n\n" + RULES.ai_ocr.tiles_note.replace("{n}", [].concat(image).length) : "") },
        ...[].concat(image).map((url) => ({ type: "image_url", image_url: { url } }))] }] }), model, aiTimer(status), call);
    } catch (e) { if (call) call.end("failed", { reason_code: "NETWORK", message: e.message }); throw e; }
    const res = r.res, bodyText = r.text, data = r.data;
    dbg(`OpenRouter: HTTP ${res.status} за ${r.ms} мс, предел ответа ${r.maxTokens || "модели"}`);
    if (!res.ok || !data || data.error) {
      dbg(`Ответ OpenRouter с ошибкой: ${bodyText.slice(0, 600)}`, "error");
      if (call) call.end("failed", { reason_code: `HTTP_${res.status}` });
      throw new Error(aiErrorText(res, data, key));
    }
    if (call) { call.stage("unwrap", "completed", { fence_removed: /^```/.test((data.choices?.[0]?.message?.content || "").trim()) }); call.end("applied", { output: "ocr_text" }); }
    const u = data.usage || {};
    dbg(`Модель ${data.model || model}: токены ${u.prompt_tokens} → ${u.completion_tokens}, стоимость $${u.cost ?? "?"}`);
    let text = (data.choices?.[0]?.message?.content || "").trim();
    const fence = text.match(/^```[\w-]*\n([\s\S]*?)\n?```$/);
    if (fence) text = fence[1].trim();
    dbg(`Ответ модели (${text.length} символов):\n${text}`);
    return { text, note: `Распознано ИИ (${(data.model || model).split("/").pop()}, $${u.cost != null ? (+u.cost).toFixed(3) : "?"}).` };
  }

  // ---------- ИИ заполняет анкету (rules.json → ai_extract) — с подробным журналом для отладки ----------
  /** POST к OpenRouter → { res, data, text, ms }. onWait(секунд) — раз в секунду, пока ждём; onWait(null) — дождались. */
  async function postAI(key, body, onWait, call = null, reason = "initial") {
    const t = Date.now();
    const tick = onWait ? setInterval(() => onWait(Math.round((Date.now() - t) / 1000)), 1000) : 0;
    let res, text;
    // журнал аудита: тело запроса — как уходит (картинки — по SHA-256), заголовки — без ключа
    const att = call ? call.attempt(body, { reason, headers: { "Content-Type": "application/json", "X-Title": "BAD Checker (TRTS)", "HTTP-Referer": location.origin + location.pathname } }) : null;
    try {
      res = await aiFetch(key, JSON.stringify(body));
      text = await res.text();
    } catch (e) {
      if (att) att.fail(e);
      if (key === SERVER_KEY && !(e instanceof TypeError)) throw e;     // не сеть (например, сервер не дал номер задачи)
      if (key === SERVER_KEY) throw new Error(`Нет связи с сервером программы: ${e.message}.` + (e.jobKept
        ? " Ответ ИИ сохранится на сервере 15 минут — запустите ещё раз, когда связь появится: повторно он не оплачивается."
        : " Проверьте интернет и повторите."));
      throw new Error(`OpenRouter недоступен: ${e.message}. Проверьте интернет и повторите.`);
    } finally {
      if (onWait) { clearInterval(tick); onWait(null); }
    }
    let data = null;
    try { data = JSON.parse(text); } catch { /* не JSON */ }
    const timing = aiTiming(res), waitMs = Date.now() - t;
    if (att) att.done({ status: res.status, text, data, timing });
    // ms — сколько отвечала модель (по серверу, если он сообщил), wait_ms — сколько ждали на устройстве
    return { res, data, text, ms: (timing.server && Number.isFinite(timing.server.upstream_ms)) ? timing.server.upstream_ms : waitMs, wait_ms: waitMs };
  }
  const aiNote = (log) => `Состав определён ИИ (${(log.response.model || log.request.model).split("/").pop()}, анкета v${log.request.version}, ` +
    `${(log.response.ms / 1000).toFixed(1)} с, $${log.response.cost != null ? (+log.response.cost).toFixed(3) : "?"}).`;
  /** Фото и тексты одного продукта → анкета. → { data, checks, log }. Журнал log — всё, что было отправлено и получено. */
  async function extractWithAI({ files = [], texts = [], sides = null, run = curRun }, status) {
    await dataReady;
    if (!RULES) { await dataReady; RULES = window.BAD.data.rules; }
    const key = aiKey();
    if (!key) throw Object.assign(new Error("Вставьте ключ OpenRouter в поле «Ключ OpenRouter»."), { needKey: true });
    const cfg = RULES.ai_extract, model = $("ai-model").value || RULES.ai_ocr.default_model;
    const call = auditAI(run, sides ? "package_extract" : "extract", { model, template: "ai_extract", version: cfg.version, prompt: cfg.prompt, schema: cfg.schema,
      expected: "анкета: вещества и количества с цитатами, основа количеств, режим приёма, перечень состава, разделы, упаковка" });
    const fail = (e, how) => { if (call) call.end(how, { reason_code: e.parse ? "PARSE" : e.needKey ? "NO_KEY" : "ERROR", message: e.message }); return e; };
    const log = { app_version: APP_VERSION, time: new Date().toISOString(), request: { model, version: cfg.version, images: [], texts: texts.map((t) => t.length) } };
    const images = [], imageMap = [];          // imageMap[k] — файл и часть исходного фото, ушедшая изображением k + 1
    status.textContent = "Готовлю фото для ИИ…";
    const sideNotes = [];
    for (const [fi, f] of files.entries()) {
      const img = await prepareImageForAI(f, true, run), urls = [].concat(img.url);
      if (sides) sideNotes.push(`Изображение ${images.length + 1}${urls.length > 1 ? `–${images.length + urls.length}` : ""} — ${sides[fi] || "сторона упаковки"}`);
      images.push(...urls);
      urls.forEach((_, j) => imageMap.push({ file: f, region: (img.regions || [])[j] || null }));
      log.request.images.push({ file: f.name || "фото", size_kb: Math.round(f.size / 1024), parts: urls.length, cropped: img.cropped,
        sent_kb: Math.round(urls.reduce((s, u) => s + u.length, 0) * 3 / 4 / 1024) });
    }
    const tilesNote = sides ? `${cfg.package_note}\n${sideNotes.join("\n")}`
      : images.length > 1 ? `Изображений: ${images.length} — части длинного скриншота (сверху вниз, с перекрытием) или разные стороны ОДНОГО товара. Заполни одну анкету.` : "";
    if (sides) log.request.package_sides = sideNotes;
    dbg(`=== ИИ: анкета v${cfg.version}, модель ${model}; изображений ${images.length} (${log.request.images.map((i) => `${i.file}: ${i.size_kb}→${i.sent_kb} КБ${i.parts > 1 ? `, ${i.parts} частей` : ""}${i.cropped ? ", обрезка" : ""}`).join("; ") || "—"}), текстов ${texts.length} ===`);
    status.textContent = sides ? `ИИ читает упаковку (${files.length} фото) и заполняет анкету… (обычно 1–2 минуты)`
      : images.length ? "ИИ читает этикетку и заполняет анкету… (обычно 20–60 секунд)" : "ИИ разбирает текст и заполняет анкету… (обычно 10–30 секунд)";
    const onWait = aiTimer(status);
    // своего лимита длины ответа нет — только предел самой модели
    let strict = true;
    const make = () => BadAIExtract.buildRequest(cfg, model, { images, texts, tilesNote }, strict);
    log.request.strict_schema = true;
    let r;
    try {
      r = await postAINoLimit(key, make, model, onWait, call);
      if (r.res.status === 400 && /schema|response_format|json/i.test(r.text)) {
        dbg(`Строгая схема не принята (${r.text.slice(0, 300)}) — повторяю с описанием схемы в задании`, "warn");
        strict = false;
        log.request.strict_schema = false; log.request.strict_error = r.text.slice(0, 500);
        if (call) call.stage("strict_schema", "fallback", { reason_code: "HTTP_400", note: "строгая схема не принята — повтор с описанием схемы в задании" });
        r = await postAINoLimit(key, make, model, onWait, call, "strict_fallback_400");
      }
    } catch (e) { throw fail(e, "failed"); }
    log.request.max_tokens = r.maxTokens || "предел модели";
    const u = (r.data && r.data.usage) || {};
    log.response = { http: r.res.status, ms: r.ms, model: r.data && r.data.model, provider: r.data && r.data.provider,
      finish_reason: r.data && r.data.choices && r.data.choices[0] && r.data.choices[0].finish_reason,
      prompt_tokens: u.prompt_tokens, completion_tokens: u.completion_tokens, cost: u.cost };
    dbg(`ИИ: HTTP ${r.res.status} за ${r.ms} мс; модель ${log.response.model || model} (${log.response.provider || "?"}); токены ${u.prompt_tokens} → ${u.completion_tokens}; ` +
      `стоимость $${u.cost ?? "?"}; завершение: ${log.response.finish_reason || "?"}`);
    if (!r.res.ok || !r.data || r.data.error) {
      dbg(`Ответ OpenRouter с ошибкой: ${r.text.slice(0, 800)}`, "error");
      throw fail(Object.assign(new Error(aiErrorText(r.res, r.data, key)), { aiLog: log }), "failed");
    }
    const content = r.data.choices?.[0]?.message?.content || "";
    log.response.raw = content;
    dbg(`ИИ: сырой ответ (${content.length} символов):\n${content}`);
    if (log.response.finish_reason === "length") dbg("ИИ: ответ оборвался по пределу длины модели — анкета может быть неполной", "warn");
    const parsed = BadAIExtract.parseReply(content);
    if (call) call.stage("parse", parsed.error ? "failed" : parsed.note ? "repaired" : "completed", { error: parsed.error || null, note: parsed.note || null,
      finish_reason: log.response.finish_reason || null, content_chars: content.length });
    if (parsed.error) { log.parse_error = parsed.error; dbg(`ИИ: анкета не разобрана: ${parsed.error} — перехожу на запасной способ (переписать текст + правила)`, "warn"); throw fail(Object.assign(new Error(`ответ ИИ не разобран (${parsed.error})`), { aiLog: log, parse: true }), "fallback"); }
    if (parsed.note) dbg(`ИИ: ${parsed.note}`, "warn");
    const data = parsed.data;
    // JSON есть, но не по схеме (actives — объект, а не список…) — как неразобранный ответ: запасной способ
    const shape = BadAIExtract.shapeError(data);
    if (call) call.stage("shape", shape ? "failed" : "completed", shape ? { path: shape.split(" ")[0], error: shape } : {});
    if (shape) { log.parse_error = shape; dbg(`ИИ: анкета не по схеме: ${shape} — перехожу на запасной способ (переписать текст + правила)`, "warn"); throw fail(Object.assign(new Error(`ответ ИИ не по схеме анкеты (${shape})`), { aiLog: log, parse: true }), "fallback"); }
    log.data = data;
    // только текст (вставлен или из файла): он и есть этикетка. Расшифровка ИИ — пересказ, она не заменяет исходник:
    // цитаты, числа и разбор правилами сверяются с исходным текстом, а не с тем, как ИИ его переписал
    const source = !files.length && texts.length ? texts.join("\n\n").replace(/\r\n?/g, "\n").trim() : null;
    let rewritten = [];
    if (source) {
      rewritten = BadAIExtract.numbersNotIn(data.transcript || "", source);
      data.transcript_ai = data.transcript || "";
      data.transcript = source;
      if (rewritten.length) dbg(`ИИ: в расшифровке ИИ числа, которых нет в исходном тексте: ${rewritten.join(", ")} — проверка идёт по исходному тексту`, "warn");
    }
    if (source && call) {
      call.stage("source_authority", rewritten.length ? "warning" : "completed", { source: "user_text", rewritten_numbers: rewritten,
        transcript_ai_sha256: BadAudit.sha256(data.transcript_ai || ""), source_sha256: BadAudit.sha256(source) });
      if (rewritten.length && run) run.conflict({ type: "INPUT_TRANSCRIPT", stage: "ai_extract", left_ref: run.ref("sources/input-1.txt"),
        right_ref: `${run.ref(call.dir + "/adoption.json")}#/data/transcript_ai`, expected_relation: "numbers_of_transcript ⊆ numbers_of_source",
        observed: `в расшифровке ИИ числа, которых нет в исходном тексте: ${rewritten.join(", ")}`, status: "confirmed",
        impact: { numeric: "possible", verdict: "unknown", readiness: "not_ready_until_checked", wording: "warning_shown" },
        context: "проверка ведётся по исходному тексту пользователя; расшифровка ИИ сохранена отдельно", evidence_refs: [run.ref(call.dir + "/A1/request.json")] });
    }
    const checks = BadAIExtract.validate(data, cfg);
    if (call) call.stage("validate", checks.some((c) => c.level === "warning") ? "warning" : "completed", { checks });
    if (rewritten.length) checks.unshift({ level: "warning", field: "transcript", message: `ИИ переписал текст с числами, которых нет в исходном тексте (${rewritten.slice(0, 6).map((x) => x.replace(".", ",")).join(", ")}) — состав и дозы ИИ сверены с исходным текстом; проверьте количества` });
    // ответ оборвался по пределу длины: часть веществ или текста могла не вернуться — видно в списке проверок, а не только в журнале
    if (log.response.finish_reason === "length") checks.unshift({ level: "warning", field: "response", message: "ответ ИИ оборвался по пределу длины модели — анкета может быть неполной (часть веществ или текста не вернулась); проверьте состав по фото" });
    if (!data.packaging) checks.push({ level: "info", field: "packaging", message: "ИИ не вернул сведения об упаковке (знак ЕАС, DataMatrix, маркировка материала) — они проверяются вручную" });
    // D09: спорные строки — повторно, по вырезке из исходного фото и без первого ответа
    if (files.length && RULES.ai_reread && RULES.ai_reread.enabled !== false) {
      try { await rereadRows({ data, checks, imageMap, key, model, run, status, log }); }
      catch (e) { dbg(`Повторное чтение строк не выполнено: ${e.message}`, "warn"); log.reread = { error: e.message };
        checks.push({ level: "info", field: "reread", message: `повторное чтение спорных строк по фото не выполнено (${e.message}) — сверьте спорные числа с фото` }); }
    }
    log.checks = checks;
    dbg(`ИИ: тип изображения «${data.page_type}»; продукт «${data.product?.name || "?"}»; веществ с количеством ${(data.actives || []).length}; ` +
      `в перечне состава ${(data.ingredients || []).length}; разделов ${(data.sections || []).length}; сомнений ИИ ${(data.doubts || []).length}`);
    for (const a of data.actives || [])
      dbg(`  ИИ: «${a.name}» [${a.name_ru}] = ${a.amount ?? "—"} ${a.unit || ""}${a.alt ? ` (${a.alt})` : ""}${a.percent != null ? `, ${a.percent}% ${a.percent_basis}` : ""} ← «${a.evidence}»`);
    dbg(`  ИИ: приём — ${data.dosing?.units_per_intake ?? "?"} × ${data.dosing?.intakes_per_day ?? "?"} в день (${data.dosing?.unit_name || "?"}), для: ${data.dosing?.audience || "—"} ← «${data.dosing?.evidence || ""}»`);
    dbg(`  ИИ: количества указаны — ${data.amount_basis?.kind}${data.amount_basis?.units ? ` (${data.amount_basis.units} ед.)` : ""} ← «${data.amount_basis?.evidence || ""}»`);
    for (const c of checks) dbg(`  проверка ответа ИИ [${c.level}] ${c.field}: ${c.message}`, c.level === "warning" ? "warn" : "info");
    const ex = { data, checks, log, note: aiNote(log) };
    // для журнала аудита: запуск и вызов ИИ (не перечисляемые — не попадают в JSON журнала ИИ)
    Object.defineProperty(ex, "run", { value: run, enumerable: false }); Object.defineProperty(ex, "call", { value: call, enumerable: false });
    Object.defineProperty(ex, "source", { value: source, enumerable: false });
    if (call) call.adoption({ data, checks, source_text: source ? "user_text" : "ai_transcript", note: "принятые поля — на шаге «Текст»: см. facts.jsonl (source_type=ai_structured) и edits.jsonl" });
    return ex;
  }
  /** D09 (аудит 17.12): спорные строки анкеты — число расходится с % на этикетке или по нему сделан вывод о нарушении —
      перечитываются отдельным запросом: вырезка строки из ИСХОДНОГО фото (в полном разрешении) по рамке из анкеты, в запросе —
      только название вещества (без числа, цитаты и строки первого ответа). Итог — data.actives[i].reread и замечания шага «Текст». */
  async function rereadRows({ data, checks, imageMap, key, model, run, status, log }) {
    const cfg = { ...RULES.ai_reread, units: RULES.ai_extract.units };
    const p0 = BadAIExtract.toProduct(data, RULES.ai_extract, engine);
    const targets = BadAIExtract.rereadTargets(data, p0, engine.analyze(p0), engine, cfg);
    if (!targets.length) { dbg("Повторное чтение строк: спорных строк нет"); log.reread = { rows: 0 }; return; }
    const bitmaps = new Map();
    // вырезка строки по рамке ИИ (box = null — всё изображение) из исходного файла в полном разрешении
    const crop = async (t, box) => {
      const m = imageMap[t.at];
      if (!bitmaps.has(m.file)) bitmaps.set(m.file, await loadBitmap(m.file));
      const img = bitmaps.get(m.file), r = BadAIExtract.rereadRect(m.region, box, cfg);
      const k = Math.min(cfg.max_scale || 2, (cfg.max_side || 1600) / Math.max(r.w, r.h));
      const c = el("canvas"); c.width = Math.max(1, Math.round(r.w * k)); c.height = Math.max(1, Math.round(r.h * k));
      const ctx = c.getContext("2d"); ctx.imageSmoothingQuality = "high";
      ctx.drawImage(img, r.x, r.y, r.w, r.h, 0, 0, c.width, c.height);
      t.coords = r.coords; t.rect = [r.x, r.y, r.w, r.h];
      dbg(`Повторное чтение: «${t.name}» (${t.reason}) — ${r.coords ? `строка по рамке ИИ, вырезка ${r.w}×${r.h} из (${r.x}, ${r.y})` : "всё изображение"}, ×${k.toFixed(2)}`);
      return { t, name: t.name, url: c.toDataURL("image/jpeg", RULES.ai_ocr.jpeg_quality) };
    };
    // один запрос: только названия веществ и вырезки — ни числа, ни цитаты первого ответа
    const ask = async (items, note) => {
      status.textContent = `Перепроверяю спорные строки по фото (${items.length})…`;
      const call = auditAI(run, "reread", { model, template: "ai_reread", version: cfg.version, prompt: cfg.prompt, schema: cfg.schema,
        expected: "строки веществ на вырезках исходного фото — без первого ответа (D09)" });
      let strict = true, r;
      const make = () => BadAIExtract.buildRereadRequest(cfg, model, items, strict);
      try {
        r = await postAINoLimit(key, make, model, aiTimer(status), call);
        if (r.res.status === 400 && /schema|response_format|json/i.test(r.text)) { strict = false; r = await postAINoLimit(key, make, model, aiTimer(status), call, "strict_fallback_400"); }
      } catch (e) { if (call) call.end("failed", { reason_code: "NETWORK", message: e.message }); throw e; }
      if (!r.res.ok || !r.data || r.data.error) { if (call) call.end("failed", { reason_code: `HTTP_${r.res.status}` }); throw new Error(aiErrorText(r.res, r.data, key)); }
      const parsed = BadAIExtract.parseReply(r.data.choices?.[0]?.message?.content || "");
      if (parsed.error) { if (call) call.end("failed", { reason_code: "PARSE", message: parsed.error }); throw new Error(`ответ не разобран (${parsed.error})`); }
      const u = r.data.usage || {};
      dbg(`Повторное чтение: HTTP ${r.res.status} за ${r.ms} мс, токены ${u.prompt_tokens} → ${u.completion_tokens}, $${u.cost ?? "?"}; ответ ${JSON.stringify(parsed.data).slice(0, 600)}`);
      if (call) { call.adoption({ targets: items.map((x) => ({ index: x.t.index, name: x.t.name, reason: x.t.reason, coords: x.t.coords, rect_px: x.t.rect })),
        reply: parsed.data, note: `в запросе — только название вещества и вырезка; число и цитата первого ответа не передавались${note ? `; ${note}` : ""}` });
        call.end("applied", { reason_code: "REREAD" }); }
      return { reply: parsed.data, ms: r.ms, cost: u.cost ?? null };
    };
    const items = [];
    for (const t of targets) {
      // номер изображения — из анкеты; одно изображение — оно и есть; иначе без номера строку не найти
      t.at = Number.isInteger(t.image) && t.image >= 1 ? t.image - 1 : imageMap.length === 1 ? 0 : -1;
      const m = imageMap[t.at];
      if (!m || !m.region) { t.error = "ИИ не указал, на каком изображении строка"; continue; }
      items.push(await crop(t, t.box));
    }
    const sent = items.map((x) => x.t);
    let reply = null;
    if (items.length) {
      const a = await ask(items, "");
      reply = a.reply;
      log.reread = { rows: items.length, ms: a.ms, cost: a.cost, reply };
      // рамка ИИ неточна — строки на вырезке нет: ещё раз по всему изображению (тоже без первого ответа)
      const rowOf = (rep, n) => ((rep && rep.rows) || []).find((x) => +x.fragment === n);
      const miss = sent.map((t, k) => [t, k]).filter(([t, k]) => t.coords && !(rowOf(reply, k + 1) || {}).found);
      if (miss.length) {
        try {
          const items2 = [];
          for (const [t] of miss) { items2.push(await crop(t, null)); t.full_retry = true; }
          const b = await ask(items2, "рамка ИИ не попала на строку — повтор по всему изображению");
          miss.forEach(([, k], j) => {
            const row = rowOf(b.reply, j + 1);
            if (!row) return;
            reply.rows = (reply.rows || []).filter((x) => +x.fragment !== k + 1).concat([{ ...row, fragment: k + 1 }]);
          });
          log.reread = { ...log.reread, full_image: miss.length, cost: (log.reread.cost || 0) + (b.cost || 0), reply };
        } catch (e) { dbg(`Повторное чтение по всему изображению не удалось: ${e.message}`, "warn"); }
      }
    }
    const all = [...sent, ...targets.filter((t) => t.error)];
    const res = BadAIExtract.applyReread(data, all, reply, cfg);
    for (const c of res) { checks.push(c); dbg(`  повторное чтение [${c.level}] ${c.field}: ${c.message}`, c.level === "warning" ? "warn" : "info"); }
    log.reread = { ...(log.reread || {}), results: all.map((t) => ({ name: t.name, reason: t.reason, status: (data.actives[t.index] || {}).reread?.status })) };
  }
  /** Анкета → продукт для движка (+ журнал сопоставления и сравнение с разбором правилами). */
  function productFromAI(ex) {
    const p = BadAIExtract.toProduct(ex.data, RULES.ai_extract, engine);
    const run = ex.run || null;
    for (const l of p.log) dbg(`  → ${l}`);
    const text = ex.data.transcript || "", parsed = engine.productFromText(text);
    const cmp = BadAIExtract.compareWithParser(p, parsed, engine);
    const push = (c) => { if (ex.checks && !ex.checks.some((x) => x.message === c.message)) ex.checks.push(c); };
    // вещество с количеством есть в тексте, а ИИ его не вернул — предупредить (не только в журнале)
    for (const m of BadAIExtract.missedActives(p, parsed, engine))
      push({ level: "warning", field: "actives", message: `в тексте этикетки есть «${m.raw}», а ИИ не вернул это вещество — проверьте состав` });
    // другое количество, единица, колонка или приём в сутки, чем в разборе того же текста правилами
    for (const c of BadAIExtract.crossCheck(p, parsed, engine, BadTextPrep.dosing(BadTextPrep.stripWebNoise(text).text), ex.data)) push(c);
    dbg(`Сравнение с разбором текста правилами (= совпало, ≠ разное, + только ИИ, − только правила):\n${cmp.join("\n") || "  (нет веществ с количеством)"}`);
    if (run && !ex.factsRecorded) {
      Object.defineProperty(ex, "factsRecorded", { value: true, enumerable: false, writable: true });
      if (ex.call) { ex.call.stage("map", "completed", { mapping: p.log }); ex.call.stage("compare_with_rules", "completed", { lines: cmp, independent: !!ex.source }); }
      auditFactsAI(run, ex, ex.call, p, parsed, ex.source);
      for (const m of BadAIExtract.mismatches(p, parsed, engine, BadTextPrep.dosing(BadTextPrep.stripWebNoise(text).text)))
        run.conflict({ type: m.kind === "amount" ? "VALUE_BINDING" : "GROUP_POLICY", stage: "ai_extract", subject_id: m.id || null,
          left_ref: run.ref(ex.source ? "sources/input-1.txt" : `${ex.call ? ex.call.dir : "ai"}/adoption.json`), right_ref: ex.call ? `${run.ref(ex.call.dir + "/adoption.json")}#/data` : null,
          expected_relation: m.kind === "amount" ? "ai_amount == text_amount" : m.kind === "basis" ? "ai_basis == text_basis" : "ai_dose == text_dose",
          observed: `ИИ: ${m.ai ?? m.aiText ?? "?"}; текст: ${m.text ?? "?"}`, status: ex.source ? "confirmed" : "suspected",
          impact: { numeric: "confirmed_if_ai_value_used", verdict: "provisional", readiness: "not_ready_until_checked", wording: "ai_text_mismatch finding" },
          context: ex.source ? "исходный текст пользователя независим от ИИ" : "разбор правилами — по расшифровке той же модели (общий источник, не независимое распознавание)",
          evidence_refs: [run.ref("facts.jsonl")] });
      if (ex.call) ex.call.end("applied", { reason_code: "FILLED_REVIEW_FORM" });
    }
    ex.log.mapping = p.log; ex.log.compare_with_rules = cmp;
    ex.log.product = { name: p.name, units_per_day: p.units_per_day, amounts_per_unit: p.amounts_per_unit,
      ingredients: p.ingredients.map((i) => ({ name: i.name, amount: i.amount, unit: i.unit, label_pct: i.label_pct })) };
    return p;
  }

  async function recognizeServer(file, status) {
    status.textContent = "Распознаю с помощью ИИ на сервере…";
    const { url: image } = await prepareImageForAI(file);
    const t = performance.now();
    const res = await fetch("api/analyze", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image, recognizer: "ai", debug: true }) });
    const data = await res.json().catch(() => ({}));
    dbg(`Сервер: HTTP ${res.status} за ${Math.round(performance.now() - t)} мс`);
    for (const line of data.debug_log || []) dbg(`[сервер] ${line}`);
    if (!res.ok) throw new Error(data.error || `Ошибка сервера ${res.status}`);
    return { text: data.ocr_text || "", note: `Распознано ИИ на сервере (${serverVision?.model || "модель сервера"}).` };
  }

  for (const id of ["camera", "gallery"]) {
    $(id).addEventListener("change", async (e) => {
      const f = e.target.files && e.target.files[0];
      dbg(`Выбран файл (${id === "camera" ? "камера" : "файл"}): ${f ? `${f.name || "без имени"}, ${f.type || "тип неизвестен"}, ${(f.size / 1024).toFixed(0)} КБ` : "НЕТ ФАЙЛА"}`);
      e.target.value = "";
      if (!f) return;
      showError("");
      if (/^text\//.test(f.type) || /\.txt$/i.test(f.name || "")) { const run = beginRun({ requested_mode: "rules" }); await auditFile(run, f, "text_file"); fromText(await f.text(), `Текст из файла «${f.name}».`, { keepRun: true, origin: "text_file" }); }
      else if (/\.(pdf|docx)$/i.test(f.name || "") || /pdf|officedocument\.wordprocessing/.test(f.type)) await fromLayout(f);
      else toTool(f, id === "camera" ? "камера" : "файл");
    });
  }

  /** Макет этикетки PDF / Word: текст берётся из файла точно (без распознавания); страницы-изображения — распознаются.
      Что из файла прочитано, а что нет (страницы сверх предела), — в пояснении к тексту. */
  async function fromLayout(f) {
    const run = beginRun({ requested_mode: recogMode() });
    await auditFile(run, f, "layout_file");
    try {
      const r = await BadIntake.fromFiles([f], window.BadBatch.libs, { preview: true });
      auditIntake(run, f.name, r);
      const src = r.items.flatMap((i) => i.sources);
      const texts = src.filter((x) => x.kind === "text"), images = src.filter((x) => x.kind === "image");
      // видимый макет рядом с текстом из файла: текстовый слой PDF может расходиться с тем, что напечатано
      const pagesShown = () => setLayoutPhotos([...texts.flatMap((x) => x.previews || []), ...images].sort((a, b) => a.page - b.page));
      const skipped = r.skipped.length ? ` Не обработано: ${r.skipped.join("; ")}.` : "";
      // текстовый слой, которого не видно (OCR скана под картинкой, текст под картинкой) — предупредить с номерами страниц
      const hidden = BadIntake.hiddenNote(texts.flatMap((x) => x.hidden || []));
      if (hidden) dbg(`Макет «${f.name}»: ${hidden}`, "warn");
      dbg(`Макет «${f.name}»: текстов ${texts.length} (${texts.map((x) => x.text).join("").length} символов), страниц-изображений ${images.length}` +
        `${r.skipped.length ? `; пропущено: ${r.skipped.join("; ")}` : ""}`);
      const pagesTxt = (xs) => xs.map((x) => x.page).join(", ");
      const pagesWord = (xs) => (xs.length > 1 ? `Страницы ${pagesTxt(xs)} — изображения` : `Страница ${pagesTxt(xs)} — изображение`);
      if (texts.length && images.length) {
        // смешанный PDF: текстовые страницы — из файла, страницы-картинки — распознать вместе с ними (одна анкета ИИ)
        const textPages = texts.flatMap((x) => x.pages || []);
        if (recogMode() === "ai" && aiKey()) {
          try {
            const status = $("ocr-status");
            showStep(2);
            const ex = await extractWithAI({ files: images.map((x) => x.file), texts: texts.map((x) => x.text), run }, status);
            if (run !== curRun) { if (ex.call) ex.call.end("discarded_stale", { target_run_id: run.id, reason_code: "NEW_INPUT" }); return; }
            ex.note = `Макет «${f.name}»: текст взят из файла (стр. ${textPages.join(", ") || "—"}), страницы без текста распознаны ИИ (стр. ${pagesTxt(images)}).${skipped}${hidden ? " " + hidden : ""} ${ex.note}`;
            currentFile = images[0].file;
            if (photoUrl) URL.revokeObjectURL(photoUrl);
            photoUrl = URL.createObjectURL(currentFile);
            status.textContent = ex.note;
            await toReviewAI(ex);
            return;
          } catch (e) { dbg(`Макет «${f.name}»: страницы-изображения не распознаны (${e.message}) — беру только текст`, "warn"); }
        }
        await fromText(texts.map((x) => x.text).join("\n\n"), `Текст из макета «${f.name}» — взят из файла точно. ${pagesWord(images)} ` +
          "без текста: ничего не прочитано. Если там состав, дозы или сведения этикетки — включите распознавание ИИ (ключ в настройках) " +
          `или загрузите их как фото.${skipped}${hidden ? " " + hidden : ""}`, { layout: true, keepRun: true });
        run.conflict({ type: "COVERAGE_GAP", stage: "intake", left_ref: run.ref("sources/page_map.json"), right_ref: null, expected_relation: "image_pages_recognized",
          observed: `страницы без текста не распознаны: ${pagesTxt(images)}`, status: "confirmed", impact: { numeric: "unknown", verdict: "unknown", readiness: "unknown", wording: "note_shown" },
          context: "распознавание ИИ выключено или не удалось", evidence_refs: [run.ref("sources/page_map.json")] });
        pagesShown();
      }
      else if (texts.length) {
        // в макете название обычно — первая строка (без кавычек): см. fieldsFromText({ layout })
        await fromText(texts.map((x) => x.text).join("\n\n"), `Текст из макета «${f.name}» — взят из текстового слоя файла, без распознавания. ` +
          (hidden || "Сверьте числа с изображением страниц («Увеличить»): в макете бывают скрытые или устаревшие слои.") + skipped, { layout: true, keepRun: true });
        pagesShown();
      }
      else if (images.length) {
        // текст переведён в кривые (или это скан) — читать придётся с картинок: все страницы вместе
        toTool(images[0].file, "макет (PDF без текстового слоя)", images.map((x) => x.file), true);
        layoutNote = `В макете «${f.name}» нет текста (переведён в кривые или это скан), поэтому он распознаётся как картинка` +
          (images.length > 1 ? ` — все страницы вместе (${images.length}: ${pagesTxt(images)})` : "") + ". " +
          `Для точной проверки попросите дизайнера экспортировать PDF с текстом — тогда текст возьмётся из файла без распознавания.${skipped}`;
        $("layout-note").textContent = layoutNote; $("layout-note").hidden = false;
        dbg(`Макет «${f.name}»: текстового слоя нет — распознаю страниц: ${images.length}`, "warn");
      }
      else { run.finish("failed", { reason_code: "NO_TEXT" }); showError(`В файле «${f.name}» не найден текст этикетки${r.skipped.length ? ": " + r.skipped.join("; ") : ""}`); }
    } catch (e) {
      dbg(`Макет не прочитан: ${e.stack || e.message}`, "error");
      run.error({ code: "LAYOUT_READ", stage: "intake", message: e.message });
      showError(`Не удалось прочитать «${f.name}»: ${e.message}`);
    }
  }
// ===== 20-look.js =====
  // ---------- шаги: источник → инструмент → проверка текста → результат -----------------
  // ---------- оформление: цветовая схема и тема (css/palettes.css) -----------------------------
  const PALETTES = ["navy", "indigo", "graphite", "green"];
  const darkMq = matchMedia("(prefers-color-scheme: dark)");
  function applyLook() {
    const d = document.documentElement, p = store.get("uiPalette", "navy"), t = store.get("uiTheme", "auto");
    if (PALETTES.includes(p) && p !== "navy") d.dataset.palette = p; else delete d.dataset.palette;
    if (t === "light" || t === "dark") d.dataset.theme = t; else delete d.dataset.theme;
    // цвет системной панели телефона — по фону выбранной схемы и темы
    const bg = getComputedStyle(d).getPropertyValue("--bg").trim();
    let metas = document.querySelectorAll('meta[name="theme-color"]');
    if (metas.length !== 1) { metas.forEach((m) => m.remove()); const m = document.createElement("meta"); m.name = "theme-color"; document.head.append(m); metas = [m]; }
    if (bg) metas[0].content = bg;
  }
  function renderSettings() {
    $("set-autorec").checked = store.get("autoRec", true);
    $("set-debug").checked = store.get("showDebug", false);
    const p = store.get("uiPalette", "navy"), t = store.get("uiTheme", "auto");
    for (const r of document.querySelectorAll('input[name="ui-palette"]')) r.checked = r.value === (PALETTES.includes(p) ? p : "navy");
    for (const r of document.querySelectorAll('input[name="ui-theme"]')) r.checked = r.value === t;
    updOnSettings();
  }
  /** Журнал отладки — по переключателю в настройках (или по ссылке с #debug). */
  function applyDebug() { $("debug-wrap").hidden = !(store.get("showDebug", false) || /debug/.test(location.hash)); }
  $("view-settings").addEventListener("change", (e) => {
    if (e.target.id === "set-autorec") { store.set("autoRec", e.target.checked); dbg(`Распознавать сразу после фото: ${e.target.checked ? "да" : "нет"}`); return; }
    if (e.target.id === "set-debug") { store.set("showDebug", e.target.checked); applyDebug(); return; }
    if (e.target.name === "ui-palette") store.set("uiPalette", e.target.value);
    else if (e.target.name === "ui-theme") store.set("uiTheme", e.target.value);
    else return;
    applyLook(); dbg(`Оформление: схема ${store.get("uiPalette", "navy")}, тема ${store.get("uiTheme", "auto")}`);
  });
  darkMq.addEventListener?.("change", applyLook);
  applyLook(); applyDebug();

  // ---------- знакомство при первом запуске ----------
  let introPage = 0;
  function showIntroPage(i) {
    introPage = i;
    for (const sec of $("intro-pages").children) sec.hidden = +sec.dataset.i !== i;
    [...document.querySelectorAll(".intro-dots i")].forEach((d, k) => d.classList.toggle("on", k === i));
    $("intro-next").textContent = i === 2 ? "Начать" : "Далее";
    $("intro-skip").hidden = i === 2;
  }
  function openIntro() { showIntroPage(0); $("intro-dlg").showModal(); $("intro-next").focus(); }
  function closeIntro() { store.set("introSeen", true); $("intro-dlg").close(); }
  $("intro-next").addEventListener("click", () => (introPage < 2 ? showIntroPage(introPage + 1) : closeIntro()));
  $("intro-skip").addEventListener("click", closeIntro);
  $("intro-dlg").addEventListener("cancel", () => store.set("introSeen", true));
  $("set-intro").addEventListener("click", openIntro);
  // не в автотестах (браузер под управлением программы) и не по ссылке-приглашению синхронизации
  if (!store.get("introSeen", false) && !navigator.webdriver && !/sync=|debug/.test(location.hash)) setTimeout(openIntro, 400);
// ===== 30-history.js =====
  // ---------- каркас приложения: верхняя панель, разделы, история ---------------------------
  const EMPTY_RESULT = $("result").innerHTML;
  const APP = window.APP = {
    view: "check", back: null,
    /** Заголовок верхней панели и действие кнопки «Назад» (null — кнопки нет). */
    setBar(title, back) {
      $("appbar-title").textContent = title;
      this.back = back || null;
      $("nav-back").hidden = !back;
    },
    /** Смена раздела (вызывает маршрутизатор в ref.js). */
    onView(view) {
      this.view = view;
      for (const v of ["check", "batch", "ref", "history", "settings"]) document.body.classList.toggle("view-" + v, v === view);
      $("bar-settings").classList.toggle("on", view === "settings");
      if (view !== "check") $("bar-share").hidden = true;
      if (view === "check") showStep(curStep);
      else if (view === "batch") { this.setBar("Пакетная проверка", null); document.title = "Пакетная проверка — Анализатор БАД"; window.BadBatch && window.BadBatch.onShow(); }
      else if (view === "history") { this.setBar("История", null); renderHistory(); document.title = "История — Анализатор БАД"; }
      else if (view === "settings") { this.setBar("Настройки", null); renderSettings(); document.title = "Настройки — Анализатор БАД"; }
    },
  };
  $("nav-back").addEventListener("click", () => APP.back && APP.back());
  $("bar-share").addEventListener("click", () => report && shareReport());
  addEventListener("scroll", () => document.querySelector(".appbar").classList.toggle("scrolled", scrollY > 4), { passive: true });

  // ---------- фото к истории: IndexedDB на устройстве, зашифрованные копии на сервере ---------
  const photoDb = (() => {
    let dbp = null;
    const open = () => (dbp ||= new Promise((res, rej) => {
      const r = indexedDB.open("bad-checker", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("photos");
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    }));
    const tx = async (mode, fn) => { const db = await open(); return new Promise((res, rej) => {
      const t = db.transaction("photos", mode), q = fn(t.objectStore("photos"));
      t.oncomplete = () => res(q && q.result); t.onerror = () => rej(t.error); }); };
    return {
      get: (id) => tx("readonly", (st) => st.get(id)).catch(() => null),
      put: (id, blob) => tx("readwrite", (st) => st.put(blob, id)).catch((e) => dbg(`Фото не сохранено на устройстве: ${e}`, "warn")),
      del: (id) => tx("readwrite", (st) => st.delete(id)).catch(() => {}),
      keys: () => tx("readonly", (st) => st.getAllKeys()).catch(() => []),
    };
  })();
  const PHOTO_SIDE = 1600, THUMB_SIDE = 120;
  const photoMeta = new WeakMap();            // File → { fid, thumb }: одно и то же фото не сжимается дважды
  const pendingPhotos = new Set();            // сохранены, но ещё не привязаны к записи — не удалять при очистке
  /** Удалить с устройства фото, на которые больше не ссылается ни одна запись истории. */
  async function cleanupPhotos() {
    const used = new Set(history().map((h) => h.photo).filter(Boolean));
    for (const fid of await photoDb.keys()) if (!used.has(fid) && !pendingPhotos.has(fid)) photoDb.del(fid);
  }
  const canvasBlob = (c, q) => new Promise((res) => c.toBlob(res, "image/jpeg", q));
  /** Сжать фото для истории (≤ 1600 px, JPEG) и сделать превью; сохранить на устройстве. */
  async function storePhoto(file) {
    if (photoMeta.has(file)) return photoMeta.get(file);
    const img = await loadBitmap(file);
    const draw = (side) => { const k = Math.min(1, side / Math.max(img.width, img.height)), c = el("canvas");
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      const ctx = c.getContext("2d"); ctx.imageSmoothingQuality = "high"; ctx.drawImage(img, 0, 0, c.width, c.height); return c; };
    const blob = await canvasBlob(draw(PHOTO_SIDE), 0.82);
    const thumb = draw(THUMB_SIDE).toDataURL("image/jpeg", 0.7);
    const fid = await BadSync.fileIdFor(new Uint8Array(await blob.arrayBuffer()));
    pendingPhotos.add(fid);
    await photoDb.put(fid, blob);
    const meta = { fid, thumb };
    photoMeta.set(file, meta);
    dbg(`Фото сохранено в историю: ${(blob.size / 1024).toFixed(0)} КБ, превью ${(thumb.length / 1024).toFixed(1)} КБ`);
    return meta;
  }
  /** Фото записи истории: с устройства, а если его нет — с сервера (и сохранить на устройстве). */
  async function loadPhoto(fid) {
    let blob = await photoDb.get(fid);
    if (!blob && syncKey() && backend()) {
      const bytes = await BadSync.getFile({ base: backend(), key: syncKey(), fid }).catch((e) => { dbg(e.message, "warn"); return null; });
      if (bytes) { blob = new Blob([bytes], { type: "image/jpeg" }); await photoDb.put(fid, blob); }
    }
    return blob;
  }

  // ---------- история: на устройстве + синхронизация между устройствами -------------------
  const HISTORY_KEY = "history", DELETED_KEY = "historyDeleted", SYNC_KEY = "syncKey", HISTORY_MAX = 50;
  const history = () => store.get(HISTORY_KEY, []);
  const histState = () => ({ entries: history(), deleted: store.get(DELETED_KEY, {}) });
  const setHistState = (st) => { store.set(HISTORY_KEY, st.entries); store.set(DELETED_KEY, st.deleted); };
  /** Номер записи — по тексту и приёмам в сутки: повторная проверка того же текста обновляет запись на всех устройствах. */
  const entryId = (text, perDay, comp = "") => { let h = 2166136261; for (const ch of `${perDay}|${text}${comp ? "|" + comp : ""}`) h = Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0; return "h" + h.toString(36); };
  /** Состав, как его проверили (с правками на шаге «Текст» и разделом этикетки у каждой строки). */
  const compSnapshot = (product) => product.ingredients.map((i) => ({ name: i.name, amount: i.amount, unit: i.unit, label_pct: i.label_pct,
    raw: i.raw, block: i.block || 0, ...(i.role ? { role: i.role } : {}),
    // пометки строки — часть проверки: диапазон, минус, повторное чтение; без них замечания о них пропадали при открытии
    ...(i.amount_min != null ? { amount_min: i.amount_min } : {}), ...(i.negative ? { negative: true } : {}), ...(i.reread ? { reread: i.reread } : {}) }));
  function saveHistory(product, rep = report, file = currentFile, run = rep === report ? curRun : null, ctx = rep === report ? { doubts: aiDoubts(), doseGuess: reportGuess, ai: !!currentAI || restoredAI } : {}) {
    const comp = compSnapshot(product);
    // готовность к печати — той же функцией и с теми же входами, что карточка, отчёт и XLSX (ТЗ .20)
    const pr = BadExport.printReadiness(rep, { doubts: ctx.doubts || [], doseGuess: !!ctx.doseGuess });
    // основа дозы — часть проверки: «на единицу × 2 в сутки» и «на сутки» — разные результаты
    const c = rep.counts, list = history(), id = entryId(product.label_text, `${product.units_per_day}${product.amounts_per_unit ? "/ед" : ""}`, JSON.stringify(comp));
    const prev = list.find((h) => h.id === id) || {};
    const entry = { id, date: new Date().toISOString(), product: product.name,
      verdict: rep.verdict, kind: c.critical ? "critical" : c.warning ? "warning" : "ok", critical: c.critical || 0, warning: c.warning || 0,
      text: product.label_text, perDay: product.units_per_day, perUnit: product.amounts_per_unit, photo: prev.photo, thumb: prev.thumb,
      // проверенный состав и версия правил: открытие из истории показывает именно то, что проверялось
      comp, facts: product.facts || null, rules: window.BAD.rulesHash || null, app: APP_VERSION,
      // режим приёма, как его приняли при проверке: догадка, несвязанные единицы, только минимум, группы, диапазон —
      // открытие из истории восстанавливает их, а не считает число приёмов подтверждённым
      dose: { guess: !!ctx.doseGuess, unverified: product.dose_unverified || null, minOnly: product.dose_min_only || null,
        regimens: product.regimens || null, perDayMin: product.units_per_day_min ?? null, confirmed: !!product.dose_confirmed },
      ai: !!ctx.ai,                            // состав прочитал ИИ: при открытии он снова сверяется с текстом этикетки
      doubts: ctx.doubts || [], ready: { ready: pr.ready, left: pr.left }, editions: BadExport.editions(),
      // журнал аудита: какой запуск дал эту запись; товар — по product_id, а не по названию
      run_id: run ? run.id : prev.run_id || null, product_id: run ? run.meta.product_id : prev.product_id || null, revision_id: run ? run.meta.revision_id : null,
      findings: rep.findings.filter((f) => f.level !== "ok").map((f) => [f.level, f.code]), snap: snapshotOf(rep) };
    const deleted = store.get(DELETED_KEY, {});
    const extra = [];
    // та же проверка без изменений — прежняя дата сохраняется (простое открытие из истории её не переписывает)
    if (prev.id && prev.rules === entry.rules && prev.verdict === entry.verdict) entry.date = prev.date;
    // дата прежняя, а содержание другое (ответил реестр, подтвердили приём) — отметка изменения: по ней другие
    // устройства берут свежую запись, а не возвращают старую
    const body = ({ saved, date, run_id, revision_id, ...x }) => JSON.stringify(x);
    if (prev.id && entry.date === prev.date) { if (body(prev) !== body(entry)) entry.saved = new Date().toISOString(); else if (prev.saved) entry.saved = prev.saved; }
    // правила обновились — прежний протокол остаётся отдельной записью, пересчёт ссылается на него
    if (prev.id && prev.rules && entry.rules && prev.rules !== entry.rules) {
      const oldId = `${prev.id}-${String(prev.rules).slice(0, 8)}`;
      extra.push({ ...prev, id: oldId, superseded_by: id });
      entry.prev = oldId;
    }
    // проверку открыли из истории или пакета и изменили — новая запись со ссылкой на прежнюю; прежняя не удаляется
    if (rep === report && replaceHistory && replaceHistory !== id) {
      const old = list.find((h) => h.id === replaceHistory);
      if (old) { entry.prev = entry.prev || old.id; if (!entry.photo && !file) { entry.photo = old.photo; entry.thumb = old.thumb; } }
    }
    if (rep === report) replaceHistory = id;
    setHistState(BadSync.merge({ entries: [entry, ...extra, ...list.filter((h) => h.id !== entry.id && !extra.some((x) => x.id === h.id))], deleted }, {}, HISTORY_MAX));
    if (run) { run.set({ history_id: id }); run.add("history", { action: "save", history_id: id, at: AUD.iso(), prev: entry.prev || null, verdict: entry.verdict,
      superseded: extra.map((x) => x.id), rules: entry.rules }); }
    if (file) storePhoto(file).then(({ fid, thumb }) => {
      const st = histState(), e = st.entries.find((h) => h.id === id);
      pendingPhotos.delete(fid);
      if (!e || e.photo === fid) return;
      e.photo = fid; e.thumb = thumb; e.date = new Date().toISOString();
      setHistState(st); if (APP.view === "history") renderHistory(); syncSoon(); cleanupPhotos();
    }).catch((e) => dbg(`Фото для истории не подготовлено: ${e.message}`, "warn"));
    syncSoon();
    return id;
  }
  /** Отчёт в том виде, в каком его выдали: открытие записи после обновления правил показывает и выгружает именно его. */
  function snapshotOf(rep) {
    return { verdict: rep.verdict,
      // группа приёма и строка — чтобы повторная проверка сопоставляла замечания с одним кодом по отдельности (аудит 17.12, D19)
      findings: rep.findings.filter((f) => f.level !== "ok").map((f) => [f.level, f.code, f.message, f.basis || "", f.group || "", f.ingredient || ""]),
      label: (rep.label_checks || []).filter((i) => i.status !== "na").map((i) => [i.id, i.status, i.title || i.id, i.message || ""]),
      doses: rep.nutrients.map((n) => [n.name, n.daily_min ?? n.daily_amount, n.daily_amount, n.unit, n.upper ?? null, n.limit_note || ""]) };
  }
  /** С чем сравнить повторную проверку: запись, открытая из истории, или последняя проверка товара с тем же названием. */
  function recheckBaseFor(product) {
    const list = history();
    if (replaceHistory) { const h = list.find((x) => x.id === replaceHistory); if (h) return h; }
    const name = (product.name || "").trim();
    if (!name || name === "Без названия") return null;
    // одно название у разных товаров бывает: номер СГР в обоих текстах — должен совпасть
    const sgr = (t) => new Set(BadEngine.findSgr(String(t || "")).map((n) => n.raw.replace(/\s+/g, "").toUpperCase()));
    const mine = sgr(product.label_text);
    return list.find((h) => {
      if (h.product !== name || h.superseded_by) return false;
      const theirs = sgr(h.text);
      return !mine.size || !theirs.size || [...mine].some((n) => theirs.has(n));
    }) || null;
  }
  /** Прежние замечания при повторной проверке: устранено / сохранилось / нельзя перепроверить; новые — отдельно.
   *  «Устранено» — только с положительной проверкой того же критерия для той же группы приёма и с той же нормой (аудит 17.12,
   *  D10/D11); замечание просто не повторилось — «нельзя перепроверить». Текст этикетки не менялся — ничего не «устранено»:
   *  изменились распознавание или версия программы, а не этикетка. Замечания с одним кодом, но разными строками/группами,
   *  сопоставляются по отдельности (D19). text — текст этикетки новой проверки (если известен). */
  function recheckDiff(base, rep, text) {
    const snap = base.snap || null;
    const oldRows = (snap ? snap.findings : base.findings || []).filter((f) => f[0] !== "info")
      .map((f) => ({ level: f[0], code: f[1], msg: f[2] || f[1], group: f[4] || "", ing: f[5] || "", legacy: f.length < 5 }));
    const newRows = rep.findings.filter((f) => f.level !== "ok" && f.level !== "info")
      .map((f) => ({ code: f.code, msg: f.message, group: f.group || "", ing: f.ingredient || "" }));
    const lc = new Map((rep.label_checks || []).map((i) => [i.id, i.status]));
    // «превышение» → «возможное превышение» того же вещества — замечание сохранилось (смягчилось), а не устранено
    const rel = (c) => String(c).replace(/_possible(?=:|$)/, "");
    const kindOf = (g) => String(g || "").split(" (")[0];        // «Дети с 4 лет (1 в сутки)» → «Дети с 4 лет»
    const DOSE_CODE = /^(?:over_upper(?:_sex|_possible)?|child_over(?:_possible)?|low(?:_content|_possible)?):(.+)$/;
    const LABEL_CODE = /^(?:label|rf|manual|package)_/, oldLC = new Set(((snap && snap.label) || []).map((x) => x[0]));
    const norm = (t) => String(t || "").replace(/\s+/g, " ").trim();
    const sameText = text != null && base.text != null && norm(text) === norm(base.text);
    const used = new Set();
    const take = (pred) => { const i = newRows.findIndex((r, j) => !used.has(j) && pred(r)); if (i < 0) return null; used.add(i); return newRows[i]; };
    const nutr = (id, group) => (rep.nutrients || []).filter((n) => n.nutrient_id === id && (kindOf(n.group) === kindOf(group)));
    const oldUpper = (name) => { const d = ((snap && snap.doses) || []).find((x) => x[0] === name); return d ? d[4] : undefined; };
    const items = [];
    for (const o of oldRows) {
      const sameScope = (r) => kindOf(r.group) === kindOf(o.group) && (o.legacy || !o.ing || !r.ing || r.ing === o.ing);
      const hit = take((r) => r.code === o.code && sameScope(r)) || take((r) => rel(r.code) === rel(o.code) && sameScope(r))
        || take((r) => rel(r.code) === rel(o.code) && kindOf(r.group) === kindOf(o.group));
      const it = { code: o.code, level: o.level, message: o.msg, group: o.group || null, state: "kept", proof: null, reason: "замечание повторилось" };
      items.push(it);
      if (hit) { it.now = hit.msg; continue; }
      const unknown = (why) => { it.state = "unknown"; it.reason = why ? `${o.msg} — ${why}` : o.msg; };
      const fixed = (proof) => { it.state = "fixed"; it.proof = proof; it.reason = "критерий выполнен заново"; };
      if (sameText) { unknown("текст этикетки не изменился: замечание пропало из-за распознавания или версии программы, а не исправления этикетки"); continue; }
      // замечания реестра СГР появляются, только когда реестр ответит: до этого их нельзя считать устранёнными
      if (/^sgr_(?:registry|label)_/.test(o.code) && !rep.registry_checked) { unknown("реестр СГР ещё не перепроверен"); continue; }
      // замечание по составу из сверки с этикеткой СГР — устранено, только если состав снова сверили (в записи реестра он есть)
      if (/^sgr_label_(?:composition|order)$/.test(o.code) && !(rep.sgr_label && rep.sgr_label.composition)) {
        unknown("состав с этикеткой СГР не сверялся заново (в записи реестра его нет)"); continue;
      }
      if (/^sgr_label_/.test(o.code) && !(rep.sgr_label && rep.sgr_label.compared)) { unknown("этикетка с СГР не сверялась заново (в записи реестра нет её текста)"); continue; }
      if (/^sgr_(?:registry|label)_/.test(o.code)) { fixed({ kind: "registry_recheck" }); continue; }
      if (["manual", "na"].includes(lc.get(o.code)) || (lc.has(o.code) && !lc.get(o.code))) { unknown(""); continue; }
      if (lc.get(o.code) === "ok") { fixed({ kind: "label_check_pass" }); continue; }
      // пункт проверки этикетки, которого нет в новом отчёте (этикетка не проверялась) — нельзя сказать, что устранён
      if (LABEL_CODE.test(o.code)) { unknown(!lc.has(o.code) && (!lc.size || oldLC.has(o.code)) ? "этот пункт этикетки заново не проверялся" : "нет успешной проверки этого пункта"); continue; }
      const dm = DOSE_CODE.exec(o.code);
      if (dm) {
        // превышение «устранено», только если доза того же вещества для той же группы посчитана и в пределах той же нормы
        const ns = nutr(dm[1], o.group), n = ns.find((x) => Number.isFinite(x.daily_amount));
        if (!n) { unknown(`${(rep.nutrients || []).some((x) => x.nutrient_id === dm[1]) ? "доза вещества в новом тексте не посчитана" : "вещество не найдено в новом тексте"}, проверьте состав`); continue; }
        const was = oldUpper(n.name);
        if (was !== undefined && (was ?? null) !== (n.upper ?? null)) { unknown(`норма изменилась (было ${was ?? "—"}, стало ${n.upper ?? "—"} ${n.unit}): сравнение по другому критерию`); continue; }
        if (/^low/.test(o.code)) {
          if (n.adequate && (100 * (n.daily_min ?? n.daily_amount)) / n.adequate >= 15) fixed({ kind: "dose_above_15", daily: n.daily_amount, adequate: n.adequate });
          else unknown("доза по-прежнему ниже 15% или потребность не задана");
          continue;
        }
        const lo = n.daily_min ?? n.daily_amount, up = n.upper_min || n.upper;
        if (!Number.isFinite(n.upper) || !(n.upper > 0) || n.daily_amount < 0) { unknown("верхний предел или доза не подтверждены"); continue; }
        if (lo > n.upper || n.daily_amount > up) { unknown("доза по-прежнему выше верхнего уровня или на границе"); continue; }
        fixed({ kind: "dose_within_limit", daily: n.daily_amount, upper: n.upper });
        continue;
      }
      // Обнаружение вещества не подтверждает форму, допуск или полноту сканирования.
      // Без отдельной положительной проверки сохраняем старый пункт открытым.
      unknown("нет отдельной успешной проверки этого критерия — подтвердите по этикетке");
    }
    const out = { fixed: [], kept: [], unknown: [], added: [], items };
    for (const it of items) (it.state === "fixed" ? out.fixed : it.state === "unknown" ? out.unknown : out.kept)
      .push(it.state === "unknown" ? it.reason : it.state === "kept" ? (it.now || it.message) : it.message);
    newRows.forEach((r, j) => { if (!used.has(j)) out.added.push(r.msg); });
    return out;
  }
  function deleteHistory(ids) {
    const st = histState(), now = Date.now();
    for (const id of ids) st.deleted[id] = now;
    for (const h of st.entries) if (ids.includes(h.id) && h.photo) {
      photoDb.del(h.photo);
      if (syncKey() && backend()) BadSync.deleteFile({ base: backend(), key: syncKey(), fid: h.photo });
    }
    setHistState(BadSync.merge(st, {}, HISTORY_MAX));
    renderHistory(); syncSoon();
  }

  // синхронизация: свой сервер (/api) или Cloudflare Worker (rules.json → backend.url)
  let serverApi = null, syncTimer = 0, syncBusy = false, syncAgain = false, syncInfo = { state: "off" };
  const backend = () => serverApi || (window.BAD.data && window.BAD.data.rules.backend && window.BAD.data.rules.backend.url) || null;
  const syncKey = () => store.get(SYNC_KEY, null);
  const syncLink = (key) => `${location.origin}${location.pathname}#sync=${key}`;
  function syncSoon(delay = 600) {
    clearTimeout(syncTimer);
    if (syncKey() && backend()) syncTimer = setTimeout(syncNow, delay);
  }
  async function syncNow() {
    const key = syncKey();
    if (!key || !backend()) return;
    if (syncBusy) { syncAgain = true; return; }   // изменения во время обмена — отправить следующим обменом
    syncBusy = true; syncInfo = { state: "busy" }; if (APP.view === "history") renderSync();
    const t = performance.now();
    try {
      const r = await BadSync.syncNow({ base: backend(), key, local: histState(), max: HISTORY_MAX });
      // пока шёл обмен, проверка могла добавить или удалить запись: ответ сервера объединяется с тем, что есть сейчас
      const now = BadSync.merge(histState(), r.state, HISTORY_MAX);
      setHistState(now);
      await syncPhotos(now, key);
      syncInfo = { state: "ok", at: new Date() };
      dbg(`Синхронизация истории: ${r.state.entries.length} записей, версия ${r.rev}${r.pushed ? ", отправлено" : ""}, ${Math.round(performance.now() - t)} мс`);
    } catch (e) {
      syncInfo = { state: "error", error: e.message };
      dbg(`Синхронизация истории не удалась: ${e.message}`, "warn");
    } finally {
      syncBusy = false;
      if (syncAgain) { syncAgain = false; syncSoon(200); }
      if (APP.view === "history") renderHistory();
    }
  }
  /** Фото, которых ещё нет на сервере, — загрузить; фото записей, удалённых на других устройствах, — убрать с устройства. */
  async function syncPhotos(state, key) {
    const uploaded = store.get("photosUploaded", {}), used = new Set(state.entries.map((h) => h.photo).filter(Boolean));
    let n = 0;
    for (const fid of used) {
      if (uploaded[fid] === key) continue;
      const blob = await photoDb.get(fid);
      if (!blob) continue;                                       // фото с другого устройства — загрузится при открытии
      await BadSync.putFile({ base: backend(), key, fid, bytes: new Uint8Array(await blob.arrayBuffer()) });
      uploaded[fid] = key; n++;
    }
    for (const fid of Object.keys(uploaded)) if (!used.has(fid)) delete uploaded[fid];
    store.set("photosUploaded", uploaded);
    await cleanupPhotos();
    if (n) dbg(`Синхронизация: загружено фото — ${n}`);
  }
  function enableSync(key) {
    store.set(SYNC_KEY, key);
    dbg("Синхронизация истории включена на этом устройстве");
    syncNow();
  }
  // ссылка «…#sync=КЛЮЧ» с другого устройства — подключить его историю (ключ сразу убирается из адреса)
  {
    const m = /^#sync=([A-Za-z0-9_-]{22})$/.exec(location.hash);
    if (m) {
      history_replace("#history");
      if (syncKey() === m[1]) { /* уже подключено */ }
      else if (confirm("Подключить общую историю проверок на этом устройстве? Проверки с других устройств появятся здесь, а здешние — там.")) enableSync(m[1]);
    }
  }
  function history_replace(hash) { try { window.history.replaceState(null, "", location.pathname + location.search + hash); } catch { location.hash = hash; } }
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") syncSoon(200); });
  dataReady.then(() => syncSoon(300));        // при открытии: забрать проверки с других устройств
  addEventListener("online", () => syncSoon(200));

  function renderSync() {
    const box = $("sync-box"), key = syncKey();
    const fmtTime = (d) => d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
    if (!backend()) {
      box.replaceChildren(el("p", { class: "sync-title" }, "Только на этом устройстве"),
        el("p", { class: "hint" }, "Синхронизация между телефоном и компьютером заработает после подключения серверной части приложения."));
      return;
    }
    if (!key) {
      const input = el("input", { type: "text", id: "sync-join", placeholder: "Ключ или ссылка с другого устройства", autocomplete: "off", spellcheck: "false" });
      box.replaceChildren(el("p", { class: "sync-title" }, "История только на этом устройстве"),
        el("p", { class: "hint" }, "Включите синхронизацию, чтобы видеть одни и те же проверки на телефоне, компьютере и планшете. История и фото шифруются на устройстве — сервер не может их прочитать."),
        el("div", { class: "sync-actions" }, el("button", { type: "button", class: "btn primary small", onclick: () => enableSync(BadSync.newKey()) }, "Включить синхронизацию")),
        el("details", { class: "sync-join" }, el("summary", {}, "Уже включена на другом устройстве?"),
          el("label", { for: "sync-join" }, "Вставьте ссылку или ключ синхронизации"), input,
          el("button", { type: "button", class: "btn ghost small", onclick: () => {
            const v = (input.value.match(/[A-Za-z0-9_-]{22}$/) || [""])[0];
            if (!BadSync.validKey(v)) { showError("Это не похоже на ключ синхронизации: нужна ссылка вида …#sync=… или ключ из 22 символов"); return; }
            showError(""); enableSync(v);
          } }, "Подключить")));
      return;
    }
    const status = syncInfo.state === "busy" ? "Синхронизирую…" : syncInfo.state === "error" ? `Не удалось синхронизировать: ${syncInfo.error}`
      : syncInfo.state === "ok" ? `Синхронизировано в ${fmtTime(syncInfo.at)}` : "Синхронизация включена";
    const link = syncLink(key);
    const share = el("details", { class: "sync-join" }, el("summary", {}, "Подключить другое устройство"),
      el("p", { class: "hint" }, "Откройте эту ссылку на другом устройстве или вставьте её в разделе «История» → «Уже включена на другом устройстве?». " +
        "Не публикуйте ссылку: по ней можно открыть вашу историю."),
      el("input", { type: "text", readonly: "", value: link, "aria-label": "Ссылка для подключения", onfocus: (e) => e.target.select() }),
      el("div", { class: "sync-actions" },
        el("button", { type: "button", class: "btn ghost small", onclick: async (e) => {
          try { await navigator.clipboard.writeText(link); e.target.textContent = "Скопировано"; } catch { /* нет доступа */ } } }, "Скопировать ссылку"),
        navigator.share ? el("button", { type: "button", class: "btn ghost small", onclick: () => navigator.share({ title: "Анализатор БАД — история", url: link }).catch(() => {}) }, "Отправить") : null));
    box.replaceChildren(
      el("p", { class: "sync-title" + (syncInfo.state === "error" ? " sync-err" : "") }, el("span", { class: "sync-dot " + syncInfo.state, "aria-hidden": "true" }), status),
      el("div", { class: "sync-actions" },
        el("button", { type: "button", class: "btn ghost small", disabled: syncBusy ? "" : null, onclick: syncNow }, "Обновить"),
        el("button", { type: "button", class: "btn ghost small", onclick: () => {
          if (!confirm("Отключить синхронизацию на этом устройстве? История здесь сохранится, но перестанет обновляться.")) return;
          store.set(SYNC_KEY, null); syncInfo = { state: "off" }; renderHistory();
        } }, "Отключить здесь")),
      share);
  }

  function renderHistory() {
    renderSync();
    const list = history();
    $("hist-clear").hidden = !list.length;
    $("hist-note").textContent = syncKey() && backend() ? "Последние проверки с фото этикеток — на всех ваших устройствах."
      : "Последние проверки с фото этикеток — на этом устройстве.";
    if (!list.length) {
      $("hist-list").replaceChildren(el("li", { class: "hist-empty" }, el("div", {}, el("b", {}, "Пока пусто"),
        "Здесь появятся проверенные этикетки — их можно открыть снова и скачать отчёт.")));
      return;
    }
    const fmtDate = (d) => new Date(d).toLocaleString("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
    $("hist-list").replaceChildren(...list.map((h) => {
      const what = h.critical ? plural(h.critical, "нарушение", "нарушения", "нарушений")
        : h.warning ? plural(h.warning, "замечание", "замечания", "замечаний") : "нарушений нет";
      const ico = icon(h.kind); ico.classList.add("k-" + h.kind);
      const lead = h.thumb ? el("span", { class: "hist-thumb" }, el("img", { src: h.thumb, alt: "" }), ico) : ico;
      return el("li", {},
        el("button", { type: "button", class: "hist-open", onclick: () => openHistory(h) }, lead,
          el("span", { class: "hist-text" }, el("b", {}, h.product), el("small", {}, `${h.verdict.toLowerCase()} · ${what}${h.ready && !h.ready.ready ? " · к печати не готово" : ""} · ${fmtDate(h.date)}`))),
        el("button", { type: "button", class: "hist-del", "aria-label": `Удалить «${h.product}» из истории`, title: "Удалить",
          onclick: () => deleteHistory([h.id]) }, "×"));
    }));
  }
  $("hist-clear").addEventListener("click", () => {
    const where = syncKey() && backend() ? "на всех ваших устройствах" : "на этом устройстве";
    if (confirm(`Удалить всю историю проверок ${where}?`)) deleteHistory(history().map((h) => h.id));
  });
  /** Открыть проверку в мастере (из истории или пакета): текст разбирается заново, фото — рядом для сверки. */
  async function openEntry({ text, name, perDay, perUnit, note, photoFile, photoFid, thumb, onRun, historyId, ai, comp, facts, entry, run: parentRun, dose, doubts, aiSource, edited }) {
    location.hash = "#check";
    // повторная проверка — новый запуск со ссылкой на прежний (из истории или позиции пакета)
    // запуск журнала — не «run»: это имя функции проверки, которую openEntry вызывает в конце
    const aRun = beginRun({ entry: entry ? "history" : parentRun ? "batch_reopen" : "reopen", parent_run_id: (entry && entry.run_id) || (parentRun && parentRun.id) || null,
      product_id: (entry && entry.product_id) || (parentRun && parentRun.meta.product_id) || undefined, history_id: historyId || null,
      batch_id: parentRun ? parentRun.meta.batch_id : null, item_id: parentRun ? parentRun.meta.item_id : null, requested_mode: ai ? "ai_saved" : "rules" });
    if (entry && !entry.run_id) aRun.add("trace_gaps", { reason_code: "LEGACY_ENTRY", message: "запись истории без журнала аудита (сделана до версии 2026-12-16.4): прежний запуск восстановить нельзя — прежние входы, ответы ИИ и правки не сохранены" });
    if (ai) { currentFile = null; if (photoUrl) URL.revokeObjectURL(photoUrl); photoUrl = null; auditText(aRun, ai.data && ai.data.transcript || "", "saved_ai_transcript");
      if (!ai.run) { Object.defineProperty(ai, "run", { value: aRun, enumerable: false, configurable: true }); }
      await toReviewAI(ai);
      // текст или разделы позиции исправлены при прошлом открытии — показать исправленное, а не ответ ИИ
      if (edited && text) {
        const raw = labelSource(text);
        if (raw.trim() !== String($("raw-text").value).trim()) {
          const f = fieldsFromText(raw);
          $("raw-text").value = raw; $("sec-list").replaceChildren(...(f.secs.length ? f.secs : [{ title: "", body: "" }]).map(secRow));
          reviewSecs.init = secsNow().join("\n"); reviewSecs.block = f.compBlock;
        }
      } }
    else await fromText(text, note, { keepRun: true, origin: entry ? "history_entry" : "reopen_text" });
    if (comp && comp.length) {               // сохранённый проверенный состав — вместо повторного разбора текста
      $("comp-list").replaceChildren(...comp.filter((i) => i.amount != null).map(compRow));
      $("comp-list-2").replaceChildren(...comp.filter((i) => i.amount == null).map(compRow));
      $("comp-more").open = !$("comp-list").children.length;
      countComps(); annotateList();
    }
    restoredFacts = facts || null;
    restoredDoubts = !ai && Array.isArray(doubts) ? doubts : null;
    restoredAI = !ai && !!aiSource;
    openedEntry = entry || null;
    let file = photoFile || null;
    if (!file && photoFid) {
      const blob = await loadPhoto(photoFid);
      if (blob) { file = new File([blob], "этикетка.jpg", { type: "image/jpeg" }); photoMeta.set(file, { fid: photoFid, thumb }); }
      else dbg("Фото этой проверки недоступно (нет на устройстве и на сервере)", "warn");
    }
    if (file) {
      currentFile = file; photoUrl = URL.createObjectURL(file); $("photo-img").src = photoUrl;
      $("ocr-status").textContent = "Фото сохранено. Можно распознать заново или сразу перейти к тексту.";
    }
    $("pname").value = !name || name === "Без названия" ? "" : name;
    if (perDay != null) {
      const parsed = num($("perday").value);
      $("perday").value = perDayText(perDay);
      if (dose) {
        // сохранённый режим приёма (запись .20 и позиция пакета): догадка остаётся догадкой, диапазон и группы — как при проверке
        doseGuess = !!dose.guess; doseUnverified = dose.unverified || null; doseMinOnly = dose.minOnly || null;
        reviewRegimens = dose.regimens || null; reviewPerDayMin = dose.perDayMin ?? null;
        reviewPerDayAuto = reviewRegimens || reviewPerDayMin != null ? perDay : null; doseByUser = !!dose.confirmed;
      } else if (parsed == null || Math.abs(parsed - perDay) > 1e-9) {
        // число приёмов отличается от прочитанного из текста — его указал человек: подтверждено
        doseGuess = false; doseUnverified = null; doseMinOnly = null; reviewRegimens = null; reviewPerDayAuto = null; reviewPerDayMin = null; doseByUser = true;
      }   // старая запись с тем же числом, что в тексте, — признаки разбора (догадка, диапазон) остаются
    }
    if (perUnit != null) $("perunit").checked = perUnit;
    runHook = onRun || null;
    replaceHistory = historyId || null;
    auditReviewBase(entry ? "history_restore" : "reopen_restore");
    await run();
  }
  const openHistory = (h) => {
    const when = new Date(h.date).toLocaleDateString("ru-RU");
    // старые записи хранили только текст: состав восстановлен разбором текста, ручные правки не сохранились
    const note = !h.comp ? `Из истории: проверка от ${when}. Запись старого формата — состав восстановлен из текста этикетки, ручные правки в ней не сохранялись.`
      : h.rules && window.BAD.rulesHash && h.rules !== window.BAD.rulesHash
        ? `Из истории: проверка от ${when} («${h.verdict}»). Правила с тех пор обновлены — результат пересчитан по действующим.`
        : `Из истории: проверка от ${when} — состав в том виде, в каком он проверялся.`;
    return openEntry({ text: h.text, name: h.product, perDay: h.perDay, perUnit: h.perUnit, photoFid: h.photo, thumb: h.thumb, historyId: h.id,
      comp: h.comp, facts: h.facts, note, entry: h, dose: h.dose || null, doubts: h.doubts || null,
      // записи до .21 без отметки — по замечаниям сверки ИИ с текстом
      aiSource: h.ai ?? (h.findings || []).some((f) => /^ai_text_mismatch:/.test(f[1])) });
  };
  let runHook = null;                          // кто открыл проверку (пакет) — узнает о повторной проверке после правки
  /** Кто открыл проверку (пакет) — получает отчёт, реестр и всё, от чего зависят строка пакета и XLSX. */
  function notifyHook() {
    if (!runHook || !report) return;
    const st = regState && regState.report === report ? regState : null, sgr = aiSgrFor(st);
    runHook(report, lastProduct, st, { doseGuess: reportGuess, doseWhy: lastProduct.dose_unverified || lastProduct.dose_min_only || null,
      ai: currentAI, historyId: replaceHistory, textCheck: !!(aiText && aiText.data), sgrAI: !!(sgr && sgr.data) });
  }
  let replaceHistory = null;                   // запись истории, которую заменит повторная проверка
  let recheck = null;                          // { base, diff } — сравнение с прежней проверкой этого товара
  let openedEntry = null;                      // запись, открытая из истории (её отчёт в исходном виде)
  let restoredFacts = null;                    // что ИИ видел на упаковке (ЕАС, «Честный знак») — из записи истории
  let restoredAI = false;                      // запись истории: состав прочитан ИИ — снова сверить его с текстом этикетки
  let restoredDoubts = null;                   // сомнения ИИ при распознавании — из записи истории (ответа ИИ в ней нет)

  let currentFile = null, photoUrl = null, hasReview = false, stale = false;
  /** Шаг доступен, если до него уже дошли: можно вернуться назад и снова вперёд без потери данных. */
  const stepReady = (k) => k === 1 || (k === 2 && (!!currentFile || pkg.active)) || (k === 3 && hasReview) || (k === 4 && !!report);
  let curStep = 1;
  const STEP_TITLES = { 1: "Анализатор БАД", 2: "Распознавание", 3: "Проверка текста", 4: "Результат" };
  function showStep(n) {
    curStep = n;
    for (let i = 1; i <= 4; i++) document.body.classList.toggle("at-step-" + i, i === n);
    for (let i = 1; i <= 3; i++) $("step-" + i).hidden = i !== Math.min(n, 3);
    for (const li of $("steps").children) {
      const k = +li.dataset.step;
      li.className = k === n ? "on" : stepReady(k) ? "done" : "";
      li.firstElementChild.disabled = k !== n && !stepReady(k);
      li.firstElementChild.setAttribute("aria-current", k === n ? "step" : "false");
    }
    $("photo-open-3").hidden = !photoUrl;
    $("bar-share").hidden = !(n === 4 && report && APP.view === "check");
    if (!report) sidePhoto(n);
    if (APP.view === "check") APP.setBar(STEP_TITLES[n], n > 1 ? () => { const k = n - 1; showStep(k); focusStep(k); } : null);
    dbg(`Шаг ${n}`);
  }
  for (const li of $("steps").children) li.firstElementChild.addEventListener("click", () => {
    const k = +li.dataset.step;
    if (k === 4) { showStep(4); $("step-3").hidden = false; scrollToEl($("result")); $("verdict-title")?.focus({ preventScroll: true }); return; }
    showStep(k); focusStep(k);
  });
  /** Компьютер: пока результата нет, на шаге «Текст» в правой колонке — фото этикетки для сверки чисел. */
  function sidePhoto(n) {
    const photos = multiPhotos() || (photoUrl ? [{ url: photoUrl, title: "" }] : []);
    if (n !== 3 || !photos.length) { if ($("result").querySelector(".side-photo")) $("result").innerHTML = EMPTY_RESULT; return; }
    $("result").replaceChildren(el("div", { class: "side-photo" },
      el("div", { class: "side-head" }, el("h3", {}, photos.length > 1 ? `Фото упаковки (${photos.length})` : "Фото этикетки"),
        el("button", { type: "button", class: "btn ghost small", onclick: openPhoto }, "Увеличить")),
      el("p", { class: "hint" }, "Сверьте названия и числа слева с этикеткой."),
      ...photos.flatMap((ph) => [ph.title ? el("p", { class: "side-cap" }, ph.title) : null,
        el("img", { src: ph.url, alt: ph.title || "Фото этикетки", onclick: openPhoto })].filter(Boolean))));
  }
  /** Новые исходные данные — результат прежней проверки больше не относится к ним. */
  function dropReport() {
    report = null; stale = false; resetFiles(); regState = null; aiSgr = null; runHook = null; replaceHistory = null; recheck = null; openedEntry = null;
    $("result").innerHTML = EMPTY_RESULT;
    document.body.classList.remove("has-report");
  }
  // правка полей после проверки — результат помечается как устаревший
  $("step-3").addEventListener("input", () => {
    if (!report || stale) return;
    stale = true;
    $("result").prepend(el("div", { class: "stale-note", role: "status" }, "Данные изменены — результат ниже устарел. ",
      el("button", { type: "button", class: "btn primary small", onclick: () => $("go").click() }, "Проверить заново")));
  });
// ===== 40-wizard.js =====
  // ---------- просмотр фото: сверить цифры с распознанным ---------------------------------
  let zoom = 1;
  function setZoom(z, cx = 0.5, cy = 0.5) {
    const v = $("pd-view"), img = $("pd-img");
    const fx = (v.scrollLeft + v.clientWidth * cx) / (img.offsetWidth || 1), fy = (v.scrollTop + v.clientHeight * cy) / (img.offsetHeight || 1);
    zoom = Math.max(1, Math.min(5, z));
    for (const im of v.querySelectorAll("img")) im.style.width = zoom * 100 + "%";
    v.scrollLeft = fx * img.offsetWidth - v.clientWidth * cx;
    v.scrollTop = fy * img.offsetHeight - v.clientHeight * cy;
  }
  let layoutPhotos = [];                       // страницы макета PDF (изображения) — для сверки с текстом из файла
  /** Несколько изображений для сверки: страницы макета или стороны упаковки; иначе null. */
  const multiPhotos = () => (layoutPhotos.length > 1 ? layoutPhotos : pkgPhotos.length > 1 && currentAI && currentAI.pkg ? pkgPhotos : null);
  function setLayoutPhotos(pages) {
    if (!pages.length) return;
    layoutPhotos = pages.map((x) => ({ url: URL.createObjectURL(x.file), title: `стр. ${x.page}` }));
    currentFile = pages[0].file;
    if (photoUrl) URL.revokeObjectURL(photoUrl);
    photoUrl = layoutPhotos[0].url; $("photo-img").src = photoUrl;
    if (curStep === 3) sidePhoto(3);
  }
  function openPhoto() {
    if (!photoUrl) return;
    const list = multiPhotos(), multi = !!list;
    $("pd-img").src = multi ? list[0].url : photoUrl;
    for (const x of $("pd-view").querySelectorAll(".pd-extra")) x.remove();
    if (multi) {
      $("pd-view").prepend(el("p", { class: "pd-extra pd-cap" }, list[0].title));
      for (const ph of list.slice(1)) $("pd-view").append(el("p", { class: "pd-extra pd-cap" }, ph.title), el("img", { class: "pd-extra", src: ph.url, alt: ph.title }));
    }
    $("photo-dlg-title").textContent = multi ? (list === layoutPhotos ? `Страницы макета (${list.length})` : `Фото упаковки (${list.length})`) : "Фото этикетки";
    $("photo-dlg").showModal();
    setZoom(1);
    dbg("Открыт просмотр фото");
  }
  $("photo-open-3").addEventListener("click", openPhoto);
  $("pd-close").addEventListener("click", () => $("photo-dlg").close());
  $("pd-in").addEventListener("click", () => setZoom(zoom * 1.6));
  $("pd-out").addEventListener("click", () => setZoom(zoom / 1.6));
  $("pd-view").addEventListener("dblclick", (e) => {
    const r = $("pd-view").getBoundingClientRect();
    setZoom(zoom > 1.5 ? 1 : 2.5, (e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
  });
  $("photo-dlg").addEventListener("click", (e) => { if (e.target === $("photo-dlg")) $("photo-dlg").close(); });
  /** Перенести фокус на заголовок шага: экранный диктор озвучит, где пользователь оказался. */
  function focusStep(n) {
    const h = document.querySelector(`#step-${n} .step-title`);
    if (!h) return;
    scrollToEl($("steps"));
    h.focus({ preventScroll: true });
  }

  // ---------- проверка упаковки: фото всех сторон — одна анкета ИИ, проверки по всей упаковке ----------
  const PKG_SLOTS = [
    ["front", "Лицевая сторона", "название, количество, знак ЕАС", true],
    ["back", "Оборотная сторона", "состав, таблица, рекомендации", true],
    ["side1", "Боковая сторона", "изготовитель, СГР, хранение", false],
    ["side2", "Другая боковая сторона", "", false],
    ["bottom", "Дно или крышка", "дата изготовления, срок годности, «Честный знак»", false],
    ["insert", "Вкладыш или другое фото", "если есть", false],
  ];
  const pkg = { active: false, files: {}, target: null, urls: new Map() };
  pkgPhotos = [];
  const pkgUrl = (f) => { if (!pkg.urls.has(f)) pkg.urls.set(f, URL.createObjectURL(f)); return pkg.urls.get(f); };
  const pkgList = () => PKG_SLOTS.flatMap(([id, title]) => (pkg.files[id] || []).map((f) => ({ f, id, title })));
  function setPkgMode(on) {
    pkg.active = on;
    $("pkg-box").hidden = !on; $("photo").hidden = on;
    $("step2-title").textContent = on ? "Фото упаковки со всех сторон" : "Чем распознать фото";
    $("back-1").textContent = on ? "Назад" : "Другое фото";
    // упаковку читает только ИИ: нужна одна анкета по всем сторонам (знак ЕАС, коды, изображения)
    if (!on) pkgPhotos = [];
  }
  function startPackage() {
    currentAI = null; currentFile = null;
    if (photoUrl) URL.revokeObjectURL(photoUrl);
    photoUrl = null; hasReview = false; dropReport();
    for (const u of pkg.urls.values()) URL.revokeObjectURL(u);
    pkg.files = {}; pkg.urls = new Map();
    setPkgMode(true); renderPkg(); showError(""); $("ocr-status").textContent = "";
    showStep(2); focusStep(2);
    dbg("Проверка упаковки: добавьте фото сторон");
  }
  function renderPkg() {
    $("pkg-slots").replaceChildren(...PKG_SLOTS.map(([id, title, hint, req]) => {
      const files = pkg.files[id] || [];
      return el("li", { class: "pkg-slot" + (files.length ? " has" : "") },
        el("div", { class: "pkg-thumbs" }, ...(files.length ? files.map((f, i) => el("span", { class: "pkg-thumb" },
          el("img", { src: pkgUrl(f), alt: `${title}, фото ${i + 1}` }),
          el("button", { type: "button", class: "pkg-del", "aria-label": `Убрать фото «${title}»`, onclick: () => { pkg.files[id].splice(i, 1); renderPkg(); } }, "×")))
          : [el("span", { class: "pkg-empty", "aria-hidden": "true" }, "+")])),
        el("div", { class: "pkg-info" }, el("b", {}, title, req ? el("span", { class: "pkg-req" }, " · обязательно") : null),
          hint ? el("small", {}, hint) : null,
          el("div", { class: "pkg-btns" },
            el("button", { type: "button", class: "btn ghost small", onclick: () => { pkg.target = id; $("pkg-camera").click(); } }, "Снять"),
            el("button", { type: "button", class: "btn ghost small", onclick: () => { pkg.target = id; $("pkg-gallery").click(); } }, files.length ? "Ещё фото" : "Выбрать"))));
    }));
    const n = pkgList().length, miss = PKG_SLOTS.filter(([id, , , req]) => req && !(pkg.files[id] || []).length).map(([, t]) => t.toLowerCase());
    $("pkg-count").textContent = `Фото: ${n}.` + (miss.length ? ` Нужно ещё: ${miss.join(", ")}.` : " Можно распознавать.");
  }
  function addPkgFiles(files, target) {
    files = [...files].filter((f) => /^image\//.test(f.type) || /\.(jpe?g|png|webp|heic|heif|gif|bmp)$/i.test(f.name || ""));
    if (!files.length) return;
    if (target) (pkg.files[target] ||= []).push(...files);
    else for (const f of files) {                 // «сразу несколько»: по порядку в пустые места, остальное — в последнее
      const free = PKG_SLOTS.find(([id]) => !(pkg.files[id] || []).length);
      (pkg.files[free ? free[0] : "insert"] ||= []).push(f);
    }
    dbg(`Упаковка: добавлено фото ${files.length} (${target || "по порядку"}), всего ${pkgList().length}`);
    showError("");
    renderPkg();
  }
  $("pkg-btn").addEventListener("click", startPackage);
  $("pkg-all").addEventListener("click", () => { pkg.target = null; $("pkg-gallery").click(); });
  for (const id of ["pkg-camera", "pkg-gallery"]) $(id).addEventListener("change", (e) => {
    const files = [...(e.target.files || [])]; e.target.value = "";
    addPkgFiles(files, pkg.target); pkg.target = null;
  });
  async function recognizePackage() {
    const list = pkgList();
    const miss = PKG_SLOTS.filter(([id, , , req]) => req && !(pkg.files[id] || []).length).map(([, t]) => t.toLowerCase());
    if (miss.length) { showError(`Добавьте фото: ${miss.join(", ")}`); return; }
    const status = $("ocr-status"), btn = $("recognize-btn");
    btn.disabled = true; btn.textContent = "Распознаю…"; showError("");
    const run = beginRun({ requested_mode: "package_ai" });
    for (const [k, x] of list.entries()) await auditFile(run, x.f, "package_photo", { side: x.title, side_index: k + 1 });
    try {
      const ex = await extractWithAI({ files: list.map((x) => x.f), sides: list.map((x) => x.title), run }, status);
      if (run !== curRun) { if (ex.call) ex.call.end("discarded_stale", { target_run_id: run.id, reason_code: "NEW_INPUT" }); return; }
      const sides = [...new Set(list.map((x) => x.title.toLowerCase()))];
      ex.pkg = { sides, photos: list.length, slots: [...new Set(list.map((x) => x.id))] };
      ex.note = `Проверка упаковки: ${list.length} фото (${sides.join(", ")}). ${ex.note}`;
      ex.log.package = { photos: list.map((x) => ({ side: x.title, file: x.f.name || "фото", size_kb: Math.round(x.f.size / 1024) })) };
      pkgPhotos = list.map((x) => ({ url: pkgUrl(x.f), title: x.title }));
      currentFile = list[0].f;
      if (photoUrl) URL.revokeObjectURL(photoUrl);
      photoUrl = URL.createObjectURL(currentFile);
      status.textContent = ex.note;
      await toReviewAI(ex);
    } catch (e) {
      if (e.parse) {
        dbg(`Проверка упаковки: анкета не получилась (${e.message}) — переписываю текст каждой стороны и проверяю по правилам`, "warn");
        try {
          const parts = [];
          for (const [k, x] of list.entries()) {
            status.textContent = `Анкета не получилась — читаю стороны по отдельности: ${k + 1} из ${list.length}…`;
            const r = await ocrToText(x.f, "ai", { run, status: () => {}, progress: () => {} });
            parts.push(`[${x.title}]\n${r.text}`);
          }
          pkgPhotos = list.map((x) => ({ url: pkgUrl(x.f), title: x.title }));
          currentFile = list[0].f;
          if (photoUrl) URL.revokeObjectURL(photoUrl);
          photoUrl = URL.createObjectURL(currentFile);
          const note = `Проверка упаковки: ${list.length} фото. ИИ не заполнил анкету — текст сторон переписан и разобран правилами; ` +
            "знак ЕАС, «Честный знак» и изображения проверьте по фото вручную.";
          status.textContent = note;
          await toReview(parts.join("\n\n"), note);
          return;
        } catch (e2) { e2.aiLog = e2.aiLog || e.aiLog; e = e2; }
      }
      status.textContent = "";
      dbg(`Проверка упаковки: распознавание не удалось: ${e && (e.stack || e.message) || e}`, "error");
      showError(e.message || String(e));
      // журнал запроса к ИИ — чтобы прислать разработчику (что вернула модель, сколько токенов, почему не разобрано)
      if (e.aiLog) $("err").firstElementChild.append(" ", el("button", { type: "button", class: "btn ghost small", onclick: () =>
        saveBlob(new Blob([JSON.stringify(e.aiLog, null, 1)], { type: "application/json" }), `журнал ИИ - упаковка - ${Date.now()}.json`) }, "Скачать журнал ИИ"));
      if (e.needKey) { $("ai-key").scrollIntoView({ block: "center" }); $("ai-key").focus({ preventScroll: true }); }
    } finally { btn.disabled = false; btn.textContent = "Распознать"; }
  }
  /** Что ИИ увидел на упаковке → факты для проверки этикетки (mode: package — фото всех сторон). */
  function factsFromAI(ex) {
    const f = ex && ex.data ? BadAIExtract.factsOf(ex.data) : null;
    const pk = ex && ex.data && ex.data.packaging;
    if (!f || !pk) return f;
    // slots — какие стороны сняты отдельными фото: без всех сторон «на упаковке нет» не утверждается (D16)
    if (ex.pkg) Object.assign(f, { mode: "package", date_printed: pk.date_printed, images: pk.images || [], legibility: pk.legibility || [], names: pk.names || [],
      slots: ex.pkg.slots || [] });
    return f;
  }

  /** Шаг 2: фото выбрано — показать его и выбор инструмента. Распознавание — только по кнопке. */
  let layoutNote = "";                         // макет PDF без текста — предупредить и на шаге «Текст»
  let currentPages = null;                      // все страницы многостраничного скана PDF — распознаются вместе
  function toTool(file, source, pages = null, keepRun = false) {
    if (!keepRun) { const run = beginRun({ requested_mode: recogMode() }); auditFile(run, file, source || "photo"); }
    else if (curRun && pages) curRun.set({ pages_for_ai: pages.length });
    layoutNote = ""; $("layout-note").hidden = true;
    currentPages = pages && pages.length > 1 ? pages : null; layoutPhotos = [];
    setPkgMode(false);
    currentAI = null;
    currentFile = file;
    if (photoUrl) URL.revokeObjectURL(photoUrl);
    photoUrl = URL.createObjectURL(file);
    $("photo-img").src = photoUrl;
    hasReview = false; dropReport();
    $("ocr-status").textContent = "";
    showError("");
    showStep(2);
    focusStep(2);
    // способ уже выбран раньше — распознаём сразу (сменить способ можно здесь же и распознать заново)
    const mode = recogMode();
    if (store.get("autoRec", true) && (mode !== "ai" || aiKey())) {
      dbg(`Распознаю сразу после выбора фото: ${mode === "server" ? "ИИ на сервере" : "ИИ"} (настройка «Распознавать сразу после фото»)`);
      $("ocr-status").textContent = "Распознаю с помощью ИИ…";
      recognize(file);
    }
  }
  $("recognize-btn").addEventListener("click", () => { if (pkg.active) recognizePackage(); else if (currentFile) recognize(currentFile); });
  $("back-1").addEventListener("click", () => showStep(1));

  // ---------- буфер обмена: картинка или текст ------------------------------------------
  $("paste-btn").addEventListener("click", async () => {
    showError("");
    try {
      if (navigator.clipboard && navigator.clipboard.read) {
        for (const item of await navigator.clipboard.read()) {
          const img = item.types.find((t) => t.startsWith("image/"));
          if (img) {
            const blob = await item.getType(img);
            dbg(`Из буфера: изображение ${img}, ${(blob.size / 1024).toFixed(0)} КБ`);
            return toTool(new File([blob], "буфер." + img.split("/")[1], { type: img }), "буфер обмена");
          }
          if (item.types.includes("text/plain")) {
            const text = await (await item.getType("text/plain")).text();
            dbg(`Из буфера: текст, ${text.length} символов`);
            return fromText(text, "Текст из буфера обмена.", { origin: "clipboard" });
          }
        }
        throw new Error("в буфере нет картинки или текста");
      }
      const text = await navigator.clipboard.readText();
      if (!text.trim()) throw new Error("буфер пуст");
      fromText(text, "Текст из буфера обмена.", { origin: "clipboard" });
    } catch (e) {
      dbg(`Буфер обмена недоступен: ${e.message || e}`, "warn");
      showError("Браузер не дал прочитать буфер обмена. Нажмите и удерживайте поле ниже и выберите «Вставить».");
      $("paste-zone").focus();
    }
  });
  // вставка долгим нажатием / Ctrl+V: картинка — на распознавание, текст — в поле
  $("paste-zone").addEventListener("paste", (e) => {
    const file = [...(e.clipboardData?.files || [])].find((f) => f.type.startsWith("image/"));
    if (file) { e.preventDefault(); dbg(`Вставлено изображение ${file.type}`); toTool(file, "буфер обмена"); }
  });
  document.addEventListener("paste", (e) => {
    // другие экраны (пакет, история, настройки) вставку обрабатывают сами: иначе та же картинка запускала бы и проверку по одному
    if (APP.view !== "check" || $("step-1").hidden || e.target === $("paste-zone")) return;
    const file = [...(e.clipboardData?.files || [])].find((f) => f.type.startsWith("image/"));
    if (file) { e.preventDefault(); toTool(file, "буфер обмена"); }
  });
  $("text-next").addEventListener("click", () => {
    const t = $("paste-zone").value;
    if (!t.trim()) { showError("Вставьте или введите текст состава"); return; }
    fromText(t, "Текст, введённый вручную.", { origin: "manual_input" });
  });
  $("example").addEventListener("click", () => {
    fromText(["Supplement Facts", "Serving Size: 1 Capsule",
      "Vitamin D3 (as cholecalciferol) 5,000 IU", "Vitamin B6 (as pyridoxine HCl) 25 mg",
      "Zinc (as zinc picolinate) 30 mg", "Ma Huang (Ephedra sinica) extract 100 mg", "Caffeine anhydrous 200 mg",
      "Suggested use: Take 1 capsule daily with food.", "Warning: This product cures fatigue."].join("\n"), "Пример иностранной этикетки.", { origin: "builtin_example", source_kind: "fixture" });
  });
// ===== 50-review.js =====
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
// ===== 60-result.js =====
  // ---------- СГР: Единый реестр ЕАЭС ------------------------------------------------------
  // Реестр (nsi.eaeunion.org) не отвечает на запросы из браузера с чужого сайта, поэтому запрос идёт через
  // свой сервер (/api/registry) или прокси (rules.json → registry.proxy_url). Без них — ссылка для ручной проверки.
  let regState = null, lastProduct = null;
  const registryUrl = () => (backend() ? backend() + "/registry" : null);
  async function registryFetch(field, value, limit) {
    const base = registryUrl(), sep = base.includes("?") ? "&" : "?";
    const t = performance.now();
    const res = await fetch(`${base}${sep}field=${field}&value=${encodeURIComponent(value)}&limit=${limit}`);
    const data = await res.json().catch(() => ({}));
    dbg(`Реестр ЕАЭС: ${field} «${value}» → HTTP ${res.status}, ${(data.elements || []).length} записей, ${Math.round(performance.now() - t)} мс`);
    if (!res.ok) throw new Error(data.error || `ошибка ${res.status}`);
    return data;
  }
  async function checkRegistry(forReport, product) {
    const text = product.label_text, nums = BadEngine.findSgr(text);
    const run = curRun;
    if (run) run.add("registry_numbers", { found: nums.map((n) => ({ raw: n.raw, normalized: n.raw.replace(/\s+/g, "").toUpperCase() })), source: "label_text", at: AUD.iso() });
    if (!registryUrl()) {
      regState = { report: forReport, status: "manual", number: nums[0] && nums[0].raw };
      if (run) { run.ev("registry", "unavailable", { reason_code: "NO_SERVER", message: "сервер программы не подключён — сверка с реестром вручную" });
        auditRevision(run, "registry_unavailable", { report: forReport, readiness: readinessOf(forReport, aiDoubts(), reportGuess), registry: registryAxes(regState) });
        run.finish("succeeded"); }
      notifyHook();
      if (nums.length) render(); return;
    }
    regState = { report: forReport, status: "loading", number: nums[0] && nums[0].raw };
    render();
    const sp = run && run.span("registry", { component: "registry.js" });
    if (run) run.checkpoint();
    try {
      const r = await BadRegistry.check({ engine, text, product, fetchJson: registryFetchFor(run), latinize: BadEngine.latinize, findSgr: BadEngine.findSgr });
      if (forReport !== report) { if (sp) sp.end("discarded_stale", { reason_code: "NEW_CHECK" }); return; }   // пока ждали — новая проверка
      regState = { report: forReport, ...r };
      dbg(`Реестр ЕАЭС: ${r.status}${r.number ? " " + r.number : ""}, замечаний ${r.findings.length}`);
      // «сверьте в реестре» больше не нужно — реестр уже проверен
      applyRegistry(report, r);
      // повторная проверка: замечания реестра теперь известны — пересчитать, что устранено
      if (recheck) recheck.diff = recheckDiff(recheck.base, report, recheck.text);
      saveHistory(product);
      if (run) {
        const ref = run.put(`registry/result-${(run.meta.nRev || 0) + 1}.json`, { status: r.status, number: r.number || null, axes: registryAxes(r),
          record: r.record || null, labelDiff: r.labelDiff || null, findings: r.findings }, { purpose: "registry_result", sensitivity: "public_registry" });
        sp.end("completed", { output_refs: [ref], reason_code: r.status });
        auditRevision(run, "registry", { report, readiness: readinessOf(report, aiDoubts(), reportGuess), registry: registryAxes(r), sgrLabel: r.labelDiff ? { overall: r.labelDiff.overall ?? null, partial: !!r.labelDiff.partial } : null,
          recheck: recheck ? auditRecheck(run, recheck, product) : null });
        run.route("registry");
        run.finish("succeeded");   // обязательные этапы пройдены; сверки ИИ и выгрузки — новыми ревизиями того же запуска
      }
      notifyHook();
    } catch (e) {
      if (forReport !== report) return;
      dbg(`Реестр ЕАЭС недоступен: ${e.message}`, "warn");
      regState = { report: forReport, status: "error", number: regState.number, error: e.message };
      applyRegistry(report, registryError(e.message));
      notifyHook();
      if (recheck) recheck.diff = recheckDiff(recheck.base, report, recheck.text);
      saveHistory(product);
      if (run) {
        sp.end("failed", { reason_code: "REGISTRY_ERROR", message: e.message });
        run.error({ code: "REGISTRY_ERROR", stage: "registry", message: e.message });
        run.conflict({ type: "REGISTRY_STATE", stage: "registry", left_ref: run.ref("registry_numbers.jsonl"), right_ref: null, expected_relation: "registry_answered",
          observed: `реестр не ответил: ${e.message}`, status: "insufficient_data", impact: { numeric: "none", verdict: "needs_review", readiness: "not_ready", wording: "sgr_registry_error" },
          context: "сервис недоступен — найденность документа, его действие и соответствие этикетки неизвестны", evidence_refs: [run.ref("registry_requests.jsonl")] });
        auditRevision(run, "registry_error", { report, readiness: readinessOf(report, aiDoubts(), reportGuess), registry: registryAxes(regState) });
        run.finish("partial", { reason_code: "REGISTRY_ERROR" });
      }
    }
    render();
    if (run === curRun) auditUI(run);
  }
  /** Реестр не ответил: номер СГР не проверен — предупреждение (итог «требует проверки», пока реестр не ответит). */
  function registryError(msg) {
    return { status: "error", findings: [{ level: "warning", code: "sgr_registry_error", basis: "ТР ТС 021/2011, ст. 24",
      message: `Реестр ЕАЭС не ответил${msg ? ` (${msg})` : ""} — номер СГР не проверен. Повторите проверку реестра или сверьте СГР вручную` }] };
  }
  /** Добавить замечания по реестру в результат и пересчитать итог (как engine.buildReport). */
  function mergeFindings(extra, rep = report) {
    const order = ["critical", "warning", "info", "ok"];
    rep.findings = [...rep.findings, ...extra].sort((a, b) => order.indexOf(a.level) - order.indexOf(b.level));
    rep.counts = Object.fromEntries(order.map((l) => [l, rep.findings.filter((f) => f.level === l).length]));
    rep.verdict = rep.counts.critical ? "НЕ СООТВЕТСТВУЕТ" : rep.counts.warning ? "ТРЕБУЕТ ПРОВЕРКИ"
      : "СООТВЕТСТВУЕТ (по проверенным критериям)";
  }
  /** Результат проверки по реестру → в отчёт: «сверьте в реестре» больше не нужно, замечания — в итог. */
  function applyRegistry(rep, r) {
    // повторная проверка реестра для того же отчёта — прежние замечания реестра заменяются, а не дублируются
    rep.findings = rep.findings.filter((f) => !/^sgr_(?:registry|label)_/.test(f.code));
    if (r.status === "found" || r.status === "not_found") rep.findings = rep.findings.filter((f) => f.code !== "sgr_found");
    mergeFindings(r.findings.filter((f) => f.level !== "ok"), rep);
    // «реестр проверен» — только когда реестр ответил по номеру СГР (нет номера — проверять было нечего)
    rep.registry_checked = r.status === "found" || r.status === "not_found";
    // с чем сверялась этикетка: без текста этикетки в записи — ни с чем; неполная запись — без состава
    // нет подробностей сверки (старая запись) — по замечаниям: «нет текста» и «только часть» не дают сверенного состава
    const d = r.labelDiff, codes = new Set((r.findings || []).map((f) => f.code));
    const compared = d ? d.overall != null : !codes.has("sgr_label_none") && [...codes].some((c) => c.startsWith("sgr_label_"));
    // на этикетке нет перечня «Состав:» (compositionMissing) — замечание есть, но состав с СГР не сравнивался: не «сверено»
    rep.sgr_label = r.status !== "found" ? null : { compared, partial: d ? !!d.partial : codes.has("sgr_label_partial"),
      composition: d ? !!d.composition : compared && !codes.has("sgr_label_partial")
        && !(r.findings || []).some((f) => f.code === "sgr_label_composition" && /не найден перечень «Состав:»/.test(f.message)),
      ...(d && d.compositionMissing ? { composition_missing: true } : {}) };
  }
  /** «Как ИИ прочитал этикетку»: что вернул ИИ, проверки ответа, журнал для отладки. */
  function aiCard(ex) {
    const d = ex.data, l = ex.log, dz = d.dosing || {}, b = d.amount_basis || {};
    const rows = (d.actives || []).map((a) => el("li", {},
      el("span", { class: "ai-nm" }, a.name_ru || a.name),
      el("span", { class: "ai-am" }, `${a.amount ?? "—"} ${a.unit || ""}${a.alt ? ` (${a.alt})` : ""}${a.percent != null ? ` · ${a.percent}% ${a.percent_basis}` : ""}`),
      a.evidence ? el("small", {}, `«${a.evidence}»`) : null));
    const json = () => JSON.stringify(l, null, 1);
    const fname = `журнал-ИИ ${(l.product && l.product.name || "этикетка").replace(/[«»\\/:*?"<>|]/g, "")} ${l.time.slice(0, 19).replace(/[T:]/g, "-")}.json`;
    return el("details", { class: "info-box ai-box" }, el("summary", {}, `Как ИИ прочитал этикетку${ex.checks.some((c) => c.level === "warning") ? " — есть что проверить" : ""}`),
      el("p", { class: "hint" }, `${ex.note} Токены: ${l.response.prompt_tokens ?? "?"} → ${l.response.completion_tokens ?? "?"}; строгая схема: ${l.request.strict_schema ? "да" : "нет"}; ` +
        `тип: ${d.page_type}; изображений: ${l.request.images.reduce((s, i) => s + i.parts, 0)}.`),
      el("p", {}, el("b", {}, "Приём: "), `${dz.units_per_intake ?? "?"} × ${dz.intakes_per_day ?? "?"} в день (${dz.unit_name || "ед."})${dz.audience ? `; ${dz.audience}` : ""}. `,
        el("b", {}, "Количества указаны: "), { per_unit: "на 1 единицу", per_serving: `на порцию из ${b.units} ед.`, per_day: "на суточную дозу", unknown: "не определено" }[b.kind] || b.kind,
        b.evidence ? ` — «${b.evidence}»` : ""),
      rows.length ? el("ul", { class: "ai-list" }, ...rows) : el("p", { class: "hint" }, "ИИ не нашёл веществ с количеством."),
      ex.checks.length ? el("ul", { class: "label-list ai-checks" }, ...ex.checks.map((c) => el("li", { class: "lv-" + (c.level === "warning" ? "warning" : "info") },
        el("span", { class: "dot", "aria-hidden": "true" }), el("span", {}, c.message, el("small", {}, c.field))))) : el("p", { class: "hint" }, "Проверки ответа ИИ пройдены."),
      l.compare_with_rules && l.compare_with_rules.length ? el("details", { class: "ai-raw" }, el("summary", {}, "Сравнение с разбором текста правилами"),
        el("pre", { class: "debug-log" }, l.compare_with_rules.join("\n"))) : null,
      el("details", { class: "ai-raw" }, el("summary", {}, "Ответ ИИ полностью (JSON)"), el("pre", { class: "debug-log" }, JSON.stringify(d, null, 1))),
      el("div", { class: "actions" },
        el("button", { type: "button", class: "btn ghost small", onclick: () => saveBlob(new Blob([json()], { type: "application/json" }), fname) }, "Скачать журнал ИИ"),
        el("button", { type: "button", class: "btn ghost small", onclick: async (e) => {
          try { await navigator.clipboard.writeText(json()); e.target.textContent = "Скопировано"; } catch { e.target.textContent = "Не удалось скопировать"; } } }, "Скопировать журнал")));
  }
  const saveBlob = (blob, name) => {
    const a = el("a", { href: URL.createObjectURL(blob), download: name });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  };
  /** Карточка «Реестр ЕАЭС» в результате. */
  function registryCard() {
    if (!regState || regState.report !== report) return null;
    const st = regState, head = el("h3", { class: "grp-title" }, "Единый реестр СГР ЕАЭС");
    const box = (cls, ...kids) => el("div", { class: "reg-box " + cls }, ...kids);
    const portal = el("a", { class: "btn ghost small", href: BadRegistry.REGISTRY_URL, target: "_blank", rel: "noopener" }, "Открыть реестр ↗");
    if (st.status === "loading") return [head, box("reg-wait", el("span", { class: "spinner", "aria-hidden": "true" }), `Проверяю ${st.number || "СГР"} в реестре…`)];
    if (st.status === "manual") return [head, box("reg-manual",
      el("p", {}, `Номер на этикетке: `, el("b", {}, st.number)),
      el("p", { class: "hint" }, "Автоматическая сверка с реестром работает, когда приложение запущено на своём сервере. Сейчас можно проверить вручную: откройте реестр и найдите номер."),
      el("div", { class: "reg-actions" }, portal,
        el("button", { type: "button", class: "btn ghost small", onclick: async (e) => {
          try { await navigator.clipboard.writeText(st.number); e.target.textContent = "Номер скопирован"; } catch { /* нет доступа */ } } }, "Копировать номер")))];
    if (st.status === "error") return [head, box("reg-manual", el("p", {}, `Реестр сейчас не ответил (${st.error}).`), el("div", { class: "reg-actions" }, portal,
      el("button", { type: "button", class: "btn ghost small", onclick: () => checkRegistry(report, lastProduct) }, "Повторить")))];
    if (st.status === "not_found") return [head, box("reg-bad", el("p", {}, el("b", {}, st.number), " — в реестре не найдено."),
      el("p", { class: "hint" }, "Сверьте номер с фото: ошибка в одной цифре даёт другой номер."), el("div", { class: "reg-actions" }, portal))];
    if (st.status === "no_number") return st.candidates && st.candidates.length ? [head, box("reg-manual",
      el("p", {}, "На этикетке нет номера СГР. По названию в реестре найдено:"),
      el("ul", {}, ...st.candidates.map((c) => el("li", {}, el("a", { href: c.card_url, target: "_blank", rel: "noopener" }, c.data.NUMB_DOC),
        ` — ${(c.data.NAME_PROD || "").trim()} (${(c.data.STATUS && c.data.STATUS.name) || "статус не указан"})`))))] : null;
    const d = st.record.data, bad = st.findings.some((f) => f.code === "sgr_registry_status");
    const okStatus = !bad && !st.findings.some((f) => f.code === "sgr_registry_status_unknown");
    const row = (k, v) => v ? el("div", { class: "reg-row" }, el("dt", {}, k), el("dd", {}, v)) : null;
    return [head, box(okStatus ? "reg-ok" : bad ? "reg-bad" : "reg-manual",
      el("div", { class: "reg-status" }, icon(okStatus ? "ok" : bad ? "critical" : "warning"), el("b", {}, (d.STATUS && d.STATUS.name) || "статус не указан")),
      el("dl", { class: "reg-dl" },
        row("Номер", d.NUMB_DOC), row("Выдано", [d.DATE_DOC && d.DATE_DOC.split("-").reverse().join("."),
          d.N_ALFA_NAME && d.N_ALFA_NAME.name && d.N_ALFA_NAME.name.charAt(0) + d.N_ALFA_NAME.name.slice(1).toLowerCase()].filter(Boolean).join(", ")),
        row("Продукция", (d.NAME_PROD || "").trim()), row("Изготовитель", BadRegistry.orgField(d.FIRMMADE_NAME)), row("Получатель", BadRegistry.orgField(d.FIRMGET_NAME))),
      el("div", { class: "reg-actions" }, el("a", { class: "btn ghost small", href: st.record.card_url, target: "_blank", rel: "noopener" }, "Запись в реестре ↗")),
      ...(() => {
        // сверка этикетки по составу и разделам — в своей карточке ниже (sgrLabelCard)
        const diffs = st.findings.filter((f) => f.level !== "ok" && f.code !== "sgr_registry_status" && !f.code.startsWith("sgr_label_"));
        return diffs.length
          ? [el("p", { class: "reg-sub" }, "Сверка с записью реестра:"), el("ul", { class: "label-list" }, ...diffs.map((f) =>
              el("li", { class: "lv-" + f.level }, el("span", { class: "dot", "aria-hidden": "true" }), el("span", {}, f.message))))]
          : [el("p", { class: "hint" }, st.labelDiff && st.labelDiff.sgrCompositions
            ? "Название, изготовитель, получатель и действующие вещества совпадают с записью реестра."
            : "Название, изготовитель и получатель совпадают с записью реестра. Состава в записи нет — он в приложении к свидетельству.")];
      })())];
  }

  // ---------- этикетка ↔ утверждённая при регистрации (DOC_LABEL): проценты, расхождения, что поправить ----------
  const SGR_TONE = { full: "ok", mostly: "info", partial: "warning", low: "critical" };
  const SGR_ROW = { same: ["совпадает", "ok"], wording: ["другая запись", "info"], covered: ["по составляющим", "info"],
    spelling: ["опечатка", "warning"], partial: ["неполное название", "warning"], partialLabel: ["уточнено", "info"],
    missing: ["нет на этикетке", "critical"], extra: ["нет в СГР", "warning"], form: ["другая форма вещества", "warning"],
    amount: ["другое количество", "warning"] };
  const SGR_SEC = { same: ["совпадает", "ok"], close: ["почти совпадает", "info"], differs: ["отличается", "warning"],
    missing: ["нет на этикетке", "critical"], manual: ["проверьте", "info"] };
  const sgrPct = (x) => `${Math.floor(x * 100 + 0.5)}%`;
  // количество в строке сверки состава: нет на этикетке, отрицательное, другая единица
  const amountNote = (a) => (!a.sgr ? `на этикетке отрицательное количество — ${a.label}`
    : `количество по СГР — ${a.sgr}, на этикетке — ${a.label || "не указано"}${a.units ? " (другая единица)" : ""}`);
  const rowKind = (r) => (r.amount && ["same", "wording", "covered"].includes(r.status) ? "amount"
    : r.status === "partial" && r.longer === "label" ? "partialLabel" : r.status);
  /** Сводка сверки с СГР: проценты и подписи (для карточки и отчёта). */
  function sgrSummary(d) {
    const c = d.composition, phr = d.phrases || [], secs = d.sections || [];
    const okSec = secs.filter((x) => x.status === "same" || x.status === "close").length + phr.filter((x) => x.found).length;
    return [
      c ? ["Состав", c.score, `${c.sgrCount - c.counts.missing} из ${c.sgrCount} компонентов СГР есть на этикетке` +
        (c.counts.extra ? `; лишних — ${c.counts.extra}` : "") + (c.counts.spelling + c.counts.partial ? `; написано иначе — ${c.counts.spelling + c.counts.partial}` : "") +
        (c.counts.form ? `; другая форма вещества — ${c.counts.form}` : "") + (c.counts.amount ? `; другое количество — ${c.counts.amount}` : "")]
        : ["Состав", null, d.compositionMissing ? "на этикетке не найден перечень «Состав:»"
          : d.partial ? "в реестре не опубликован — он в приложении к свидетельству: сверьте по нему" : "в записи реестра нет перечня состава"],
      c ? ["Порядок компонентов", c.order, c.moved.length ? `не на своём месте — ${c.moved.length}` : "как в СГР"] : null,
      secs.length + phr.length ? ["Разделы и фразы этикетки", d.sectionScore, `совпадают ${okSec} из ${secs.length + phr.length}`] : null,
    ].filter(Boolean);
  }
  /** Что сверялось: в российских СГР в реестре — только часть этикетки (состав и форма — в приложении к свидетельству). */
  function sgrScope(d) {
    const what = d.composition ? "состав, порядок компонентов, разделы" : "разделы этикетки";
    const notes = [];
    if (d.partial) notes.push(`В реестре опубликована только часть утверждённой этикетки${d.sections.length ? ` (${d.sections.map((x) => x.title.toLowerCase()).join(", ")})` : ""}: ` +
      "состав, форма выпуска и остальное — в приложении к свидетельству, его текста в реестре нет. Сверено только опубликованное; остальное сверьте по приложению к СГР.");
    if (d.sections.some((x) => x.source === "record")) notes.push("Область применения взята из поля записи реестра — в тексте этикетки СГР этого раздела нет.");
    return { what, note: notes.join(" ") };
  }
  /** Для отчёта (PDF, Word, текст): итог, что поправить, отличия по составу, состав по СГР. */
  function sgrLabelFact(st = regState && regState.report === report ? regState : null) {
    if (!st || st.status !== "found" || !st.labelDiff) return null;
    const d = st.labelDiff, c = d.composition;
    return { number: st.record.data.NUMB_DOC, overall: sgrPct(d.overall), levelText: d.levelText, tone: SGR_TONE[d.level], note: sgrScope(d).note,
      parts: sgrSummary(d).map(([t, v, note]) => [t, v == null ? "—" : sgrPct(v), note]),
      fixes: d.fixes.filter((f) => f.level === "warning"), minor: d.fixes.filter((f) => f.level !== "warning"),
      rows: c ? c.rows.filter((r) => r.status !== "same" || r.fn || r.amount).map((r) => ({ sgr: r.sgr || "—", label: r.label || "—",
        status: SGR_ROW[rowKind(r)][0] + (r.amount ? ` (${amountNote(r.amount)})` : "") + (r.fn ? (r.fn.label ? `; функция «${r.fn.label}» вместо «${r.fn.sgr}»` : `; не указана функция «${r.fn.sgr}»`) : "") })) : [],
      sgrComposition: c ? c.sgrText : "", ai: sgrAIFact(st) };
  }
  // ---------- сверка с СГР с помощью ИИ (rules.json → ai_sgrcheck): по смыслу, по нажатию кнопки ----------
  // ИИ видит утверждённую этикетку из реестра, текст этикетки и замечания программы: подтверждает или снимает каждое,
  // добавляет пропущенное. Цитаты ИИ сверяются с исходными текстами (BadSgrAI.normalize).
  /** Счётчик секунд ожидания ответа ИИ в карточке (элемент перерисовывается — ищется каждый раз по id). */
  const waitIn = (id) => (s) => { const e = document.getElementById(id); if (e) e.textContent = s == null ? "" : ` — ${fmtWait(s)}`; };
  let aiSgr = null;                          // { st, busy, data, error, cost, model } — к какой проверке реестра относится
  const aiSgrFor = (st) => (st && aiSgr && aiSgr.st === st ? aiSgr : null);
  const AI_VERDICT = { confirmed: "ИИ: отличие подтверждает", false_alarm: "ИИ: по смыслу не отличие", unsure: "ИИ: не уверен" };
  const AI_SEC = { same: ["совпадает", "ok"], wording: ["другая формулировка", "info"], differs: ["отличается", "warning"],
    missing: ["нет на этикетке", "critical"], not_in_registry: ["нет в записи реестра", "info"] };
  const AI_ORDER = { same: "порядок компонентов — как в СГР", differs: "порядок компонентов отличается", unknown: "" };
  async function runAISgrCheck() {
    const st = regState;
    if (!st || st.report !== report || st.status !== "found" || !st.labelDiff) return;
    const key = aiKey();
    if (!key) { showError("Для сверки с СГР с помощью ИИ нужен ключ OpenRouter: выберите «ИИ через OpenRouter» на шаге «Распознать» и вставьте ключ."); return; }
    if (!RULES) { await dataReady; RULES = window.BAD.data.rules; }
    const cfg = RULES.ai_sgrcheck, model = $("ai-model").value || RULES.ai_ocr.default_model;
    const args = { record: st.record, labelText: lastProduct ? lastProduct.label_text : "", diff: st.labelDiff, model };
    aiSgr = { st, busy: true }; refreshSgrCard();
    dbg(`=== ИИ: сверка с СГР ${st.record.data.NUMB_DOC} v${cfg.version}, модель ${model}, замечаний программы ${st.labelDiff.fixes.length} ===`);
    const run = curRun, call = auditAI(run, "sgr_compare", { model, template: "ai_sgrcheck", version: cfg.version, prompt: cfg.prompt, schema: cfg.schema,
      expected: "оценка каждого замечания программы, разделы, общий процент" });
    let next;
    try {
      // своего лимита длины ответа нет — только предел самой модели (postAINoLimit)
      const onWait = waitIn("sgr-ai-wait");
      let r = await postAINoLimit(key, () => BadSgrAI.buildRequest(cfg, { ...args, strict: true }), model, onWait, call);
      if (r.res.status === 400 && /schema|response_format|json/i.test(r.text)) {
        dbg(`Строгая схема не поддерживается (${r.text.slice(0, 160)}) — повторяю без неё`, "warn");
        r = await postAINoLimit(key, () => BadSgrAI.buildRequest(cfg, { ...args, strict: false }), model, onWait, call, "strict_fallback_400");
      }
      if (!r.res.ok) throw new Error(r.res.status === 402 ? "на счёте OpenRouter недостаточно средств"
        : `OpenRouter: ошибка ${r.res.status} ${(r.data && r.data.error && r.data.error.message) || ""}`);
      const ch = (r.data.choices && r.data.choices[0]) || {}, content = (ch.message && ch.message.content) || "";
      const cost = r.data.usage ? r.data.usage.cost : null, out = r.data.usage ? r.data.usage.completion_tokens : null;
      dbg(`Сверка с СГР (ИИ): HTTP ${r.res.status}, ${r.ms} мс, $${cost ?? "?"}, ответ ${out ?? "?"} ток., завершение: ${ch.finish_reason || "?"}; ответ: ${content.slice(0, 3000)}`);
      const parsed = BadSgrAI.parseReply(content, ch.finish_reason);
      if (!parsed.data) throw new Error(parsed.error);
      if (parsed.truncated) dbg("Ответ ИИ оборвался — показана полученная часть", "warn");
      const data = BadSgrAI.normalize(parsed.data, { ...args, truncated: parsed.truncated });
      if (call) {
        call.stage("parse", parsed.truncated ? "repaired" : "completed", { truncated: !!parsed.truncated, finish_reason: ch.finish_reason || null });
        call.stage("normalize", data.conflict || data.scoreNote ? "warning" : "completed", { score_model: parsed.data.overall ?? null, score_used: data.overall ?? null,
          score_note: data.scoreNote || null, level_by_score: data.levelByScore, level_final: data.level, level_capped: data.capped, cap_reasons: data.capReasons, conflict: data.conflict || null });
        call.adoption({ raw_data: parsed.data, normalized: data, score_rejected: data.overall == null && parsed.data.overall != null, level_capped: data.capped,
          verdict_changed_by_ai: false, note: "оценка ИИ — справочная: итог проверки и замечания от неё не меняются" });
        if (data.conflict && run) run.conflict({ type: "AI_CONTRADICTION", stage: "ai_sgr", left_ref: `${run.ref(call.dir + "/adoption.json")}#/raw_data`, right_ref: `${run.ref(call.dir + "/adoption.json")}#/normalized`,
          expected_relation: "overall_consistent_with_own_findings", observed: data.conflict, status: "confirmed", impact: { numeric: "none", verdict: "none", readiness: "none", wording: "category_capped" },
          context: "категория соответствия снижена по деталям ответа ИИ; процент ИИ записан как есть", evidence_refs: [run.ref(call.dir + "/A1/request.json")] });
      }
      if (data.overall == null && !data.sections.length && !data.findings.length) throw new Error("ИИ не дал оценки — повторите");
      next = { st, data, cost, model: (r.data.model || model).split("/").pop() };
    } catch (e) {
      dbg(`Сверка с СГР (ИИ): ${e.message}`, "error");
      next = { st, error: e.message };
      if (call) call.end("failed", { reason_code: "ERROR", message: e.message });
    }
    if (!aiSgr || aiSgr.st !== st) { if (call && next.data) call.end("discarded_stale", { target_run_id: run && run.id, reason_code: "NEW_CHECK" }); return; }     // пока ждали — новая проверка
    aiSgr = next; refreshSgrCard(true); notifyHook();
    if (call && next.data) { call.end("applied"); auditRevision(run, "ai_sgr", { report, readiness: readinessOf(report, aiDoubts(), reportGuess), registry: registryAxes(st),
      aiSgr: { overall: next.data.overall ?? null, score_note: next.data.scoreNote || null, level: next.data.level || null, level_by_score: next.data.levelByScore || null,
        capped: !!next.data.capped, cap_reasons: next.data.capReasons || [], conflict: next.data.conflict || null, call_id: call.id } }); auditUI(run); }
  }
  /** Перерисовать карточку «Этикетка и СГР» на месте: раскрытые блоки остаются раскрытыми. */
  function refreshSgrCard(done) {
    const h = document.getElementById("sec-sgrlabel"), old = h && h.nextElementSibling;
    if (!old || !old.classList.contains("sgr-cmp")) return;
    const nodes = sgrLabelCard();
    if (!nodes) return;
    const card = nodes[1], open = new Set([...old.querySelectorAll("details[open][data-k]")].map((x) => x.dataset.k));
    card.querySelectorAll("details[data-k]").forEach((x) => { if (open.has(x.dataset.k)) x.open = true; });
    old.replaceWith(card);
    // отчёт PDF/Word — с мнением ИИ; готовится заранее, чтобы на iPhone сохранялся одним нажатием
    if (done) prefetchFiles();
    if (done) { const t = card.querySelector("#sgr-ai-h"); if (t) t.focus({ preventScroll: true }); }
  }
  /** Блок «Сверка ИИ (по смыслу)» в карточке: кнопка, ожидание, ошибка или итог. */
  function sgrAIBlock(st) {
    const ai = aiSgrFor(st), x = ai && ai.data;
    const head = el("p", { class: "reg-sub", id: "sgr-ai-h", tabindex: "-1" }, "Сверка ИИ — по смыслу");
    const btn = (label) => el("button", { type: "button", class: "btn ghost small", onclick: runAISgrCheck,
      title: "ИИ сравнит этикетку с утверждённой по смыслу и проверит замечания программы (OpenRouter, около $0,05–0,15)" }, label);
    if (ai && ai.busy) return el("div", { class: "sgr-ai" }, head,
      el("p", { class: "hint", role: "status" }, el("span", { class: "spinner", "aria-hidden": "true" }), " ИИ сравнивает этикетку с утверждённой… обычно 30–90 секунд",
        el("span", { class: "ai-wait", id: "sgr-ai-wait", "aria-hidden": "true" })));
    if (!x) return el("div", { class: "sgr-ai" }, head,
      ai && ai.error ? el("p", { class: "error", role: "alert" }, "Сверка ИИ не выполнена: " + ai.error) : el("p", { class: "hint" },
        "Программа сравнивает тексты слово в слово. ИИ сравнит по смыслу: подтвердит или снимет каждое замечание программы и добавит пропущенное."),
      el("div", { class: "reg-actions" }, btn(ai && ai.error ? "Повторить сверку ИИ" : "Сверить с помощью ИИ")));
    const tone = x.level ? SGR_TONE[x.level] : "info", ag = x.agreement;
    const list = (xs, f) => el("ol", { class: "label-list sgr-fixes" }, ...xs.map(f));
    const li = (lv, ...kids) => el("li", { class: "lv-" + lv }, el("span", { class: "dot", "aria-hidden": "true" }), el("span", {}, ...kids));
    const must = x.fixes.filter((f) => f.priority === "must"), opt = x.fixes.filter((f) => f.priority !== "must");
    const fa = x.findings.filter((f) => f.verdict === "false_alarm");
    const quote = (label, q, found) => q ? el("small", {}, `${label}: «${q}»`, found === false ? el("b", { class: "sgr-unv" }, " — такой цитаты в тексте нет") : null) : null;
    const comp = x.composition, compRows = [
      comp.missing.length ? el("small", {}, "Нет на этикетке: " + comp.missing.join("; ")) : null,
      comp.extra.length ? el("small", {}, "Нет в СГР: " + comp.extra.join("; ")) : null,
      ...comp.different.map((r) => el("small", {}, `СГР: «${r.sgr || "—"}» → этикетка: «${r.label || "—"}»${r.comment ? ` — ${r.comment}` : ""}`)),
      AI_ORDER[comp.order] ? el("small", {}, AI_ORDER[comp.order]) : null,
      comp.comment ? el("small", {}, comp.comment) : null].filter(Boolean);
    return el("div", { class: "sgr-ai" }, head,
      el("div", { class: "sgr-head sgr-" + tone },
        el("div", { class: "sgr-pct", title: "оценка ИИ" }, x.overall == null ? "—" : `${x.overall}%`),
        el("div", {}, el("b", {}, x.levelText ? x.levelText.charAt(0).toUpperCase() + x.levelText.slice(1) + " по смыслу" : "Не оценено"),
          el("p", { class: "hint" }, `${x.overall == null ? (x.scoreNote || "ИИ не дал оценку") + " · " : x.capped ? `оценка ИИ ${x.overall}%, категория ограничена · ` : "оценка ИИ · "}${ai.model}${ai.cost != null ? `, $${(+ai.cost).toFixed(3)}` : ""}`))),
      x.summary ? el("p", { class: "sgr-quote" }, x.summary) : null,
      ag.total ? el("p", { class: "hint" }, `Замечания программы (${ag.total}): ИИ подтверждает ${ag.confirmed}, по смыслу не отличие — ${ag.falseAlarm}` +
        (ag.unsure ? `, не уверен — ${ag.unsure}` : "") + (ag.unrated ? `, без ответа — ${ag.unrated}` : "") + ". Отметки — у каждого замечания выше.") : null,
      x.truncated ? el("p", { class: "sgr-unv" }, "Ответ ИИ оборвался — показана только полученная часть. Повторите сверку, чтобы получить полный ответ.") : null,
      x.incomplete && !x.truncated ? el("p", { class: "sgr-unv" }, "ИИ не разобрал разделы или не оценил состав — «полное соответствие» по такому ответу не ставится. Повторите сверку.") : null,
      x.capped ? el("div", { class: "sgr-unv" }, el("p", {}, `ИИ поставил ${x.overall}%, но категория снижена до «${x.levelText}» — процент и категория здесь разные показатели. Причины:`),
        el("ul", {}, ...x.capReasons.map((r) => el("li", {}, r)))) : null,
      x.unverifiedQuotes ? el("p", { class: "sgr-unv" }, `В ${plural(x.unverifiedQuotes, "разделе", "разделах", "разделах")} ИИ привёл цитату, которой нет в тексте, — эти выводы проверьте особенно внимательно.`) : null,
      fa.length ? el("div", {}, el("p", { class: "reg-sub" }, `Не отличие по смыслу, по мнению ИИ (${fa.length})`),
        list(fa, (f) => li("info", `${f.id}. ${f.text}`, f.comment ? el("small", {}, "ИИ: ", f.comment) : null))) : null,
      x.missed.length ? el("div", {}, el("p", { class: "reg-sub" }, `ИИ нашёл отличия, которых нет в замечаниях программы (${x.missed.length})`),
        list(x.missed, (m) => li("warning", m))) : null,
      must.length ? el("div", {}, el("p", { class: "reg-sub" }, `Что исправить, по мнению ИИ (${must.length})`), list(must, (f) => li("warning", f.text)))
        : el("p", { class: "hint" }, "Обязательных исправлений ИИ не назвал."),
      opt.length ? el("details", { class: "sgr-minor", "data-k": "ai-opt" }, el("summary", {}, `По желанию — формулировки (${opt.length})`), list(opt, (f) => li("info", f.text))) : null,
      x.sections.length ? el("details", { class: "sgr-det", "data-k": "ai-sec" }, el("summary", {}, `Разделы по мнению ИИ (${x.sections.length})`),
        el("ul", { class: "sgr-rows" }, ...x.sections.map((s) => el("li", {}, el("div", {}, el("span", { class: "sgr-nm" }, s.title),
          ...(s.status === "same" && !s.noQuote && !s.numbers && s.sgrFound !== false && s.labelFound !== false ? []
            : [quote("СГР", s.sgr, s.sgrFound), quote("Этикетка", s.label, s.labelFound)]),
          s.numbers ? el("small", { class: "sgr-unv" }, `Числа отличаются: СГР «${s.numbers.sgr}», этикетка «${s.numbers.label}» — проверено программой`) : null,
          s.noQuote ? el("small", { class: "sgr-unv" }, "Нет цитаты из обоих текстов — совпадение не подтверждено") : null,
          s.comment ? el("small", {}, s.comment) : null), el("span", { class: "sgr-chip sgr-" + AI_SEC[s.status][1] }, AI_SEC[s.status][0]))))) : null,
      compRows.length || comp.status !== "differs" ? el("details", { class: "sgr-det", "data-k": "ai-comp" }, el("summary", {}, "Состав по мнению ИИ"),
        el("ul", { class: "sgr-rows" }, el("li", {}, el("div", {}, el("span", { class: "sgr-nm" }, "Состав"), ...compRows),
          el("span", { class: "sgr-chip sgr-" + AI_SEC[comp.status][1] }, AI_SEC[comp.status][0])))) : null,
      el("p", { class: "hint" }, "Мнение ИИ — подсказка: модель может ошибаться. Решение о расхождениях принимает специалист."),
      el("div", { class: "reg-actions" }, btn("Сверить ИИ ещё раз")));
  }
  /** Мнение ИИ — для отчёта (PDF, Word, текст). */
  function sgrAIFact(st) {
    const ai = aiSgrFor(st), x = ai && ai.data;
    if (!x) return null;
    return { overall: x.overall == null ? "—" : `${x.overall}%`, levelText: x.levelText || "не оценено", tone: x.level ? SGR_TONE[x.level] : "info",
      scoreNote: x.scoreNote || "", capped: !!x.capped, capReasons: x.capReasons || [],
      model: ai.model, summary: x.summary, agreement: x.agreement, unverified: x.unverifiedQuotes, truncated: x.truncated, incomplete: !!x.incomplete, conflict: x.conflict || "",
      falseAlarms: x.findings.filter((f) => f.verdict === "false_alarm"), unsure: x.findings.filter((f) => f.verdict === "unsure"),
      missed: x.missed, must: x.fixes.filter((f) => f.priority === "must").map((f) => f.text), optional: x.fixes.filter((f) => f.priority !== "must").map((f) => f.text),
      sections: x.sections.filter((s) => s.status !== "same" || s.noQuote || s.numbers).map((s) => ({ title: s.title, status: AI_SEC[s.status][0], sgr: s.sgr, label: s.label,
        comment: [s.numbers ? `числа отличаются: СГР «${s.numbers.sgr}», этикетка «${s.numbers.label}» (проверено программой)` : "",
          s.noQuote ? "нет цитаты из обоих текстов — совпадение не подтверждено" : "", s.comment].filter(Boolean).join("; ") })) };
  }
  /** Карточка «Этикетка и СГР»: насколько этикетка совпадает с утверждённой, где расхождения и что поправить. */
  function sgrLabelCard() {
    const st = regState;
    if (!st || st.report !== report || st.status !== "found" || !st.labelDiff) return null;
    const d = st.labelDiff, c = d.composition, tone = SGR_TONE[d.level];
    const chip = ([t, k]) => el("span", { class: "sgr-chip sgr-" + k }, t);
    const bar = ([title, v, note]) => el("div", { class: "sgr-bar sgr-" + (v == null ? "info" : v >= 0.97 ? "ok" : v >= 0.85 ? "info" : v >= 0.6 ? "warning" : "critical") },
      el("span", {}, title), el("b", {}, v == null ? "—" : sgrPct(v)),
      el("span", { class: "sgr-meter", "aria-hidden": "true" }, el("i", { style: `width:${v == null ? 0 : Math.round(v * 100)}%` })),
      el("small", {}, note));
    const fixes = d.fixes, must = fixes.filter((f) => f.level === "warning"), minor = fixes.filter((f) => f.level !== "warning");
    const ai = aiSgrFor(st), aiData = ai && ai.data;
    // мнение ИИ о замечании программы — по номеру в общем списке (как в запросе к модели)
    const aiMark = (f) => {
      const v = aiData && aiData.findings.find((x) => x.id === fixes.indexOf(f) + 1);
      return v ? el("small", { class: "sgr-aiv sgr-aiv-" + v.verdict }, AI_VERDICT[v.verdict], v.comment ? ` — ${v.comment}` : "") : null;
    };
    const fixList = (xs) => el("ol", { class: "label-list sgr-fixes" }, ...xs.map((f) => el("li", { class: "lv-" + f.level },
      el("span", { class: "dot", "aria-hidden": "true" }),
      el("span", {}, f.text, f.insert && f.area === "section" ? el("small", {}, "Текст СГР: ", f.insert) : null, aiMark(f)))));
    const copyBtn = (text, label) => el("button", { type: "button", class: "btn ghost small", onclick: async (e) => {
      try { await navigator.clipboard.writeText(text); e.target.textContent = "Скопировано"; } catch { e.target.textContent = "Не удалось скопировать"; } } }, label);
    const marked = (ops, keep) => ops.filter((o) => o.t === "same" || o.t === keep).flatMap((o, i) => [i ? " " : "",
      o.t === "same" ? o.text : el("mark", { class: keep === "del" ? "sgr-del" : "sgr-ins" }, o.text)]);
    const nodes = [el("h3", { class: "grp-title", id: "sec-sgrlabel", tabindex: "-1" }, "Этикетка и СГР: сверка")];
    nodes.push(el("div", { class: "sgr-cmp" },
      el("div", { class: "sgr-head sgr-" + tone },
        el("div", { class: "sgr-pct" }, sgrPct(d.overall)),
        el("div", {}, el("b", {}, d.levelText.charAt(0).toUpperCase() + d.levelText.slice(1)),
          el("p", { class: "hint" }, `утверждённой при регистрации этикетке (СГР ${st.record.data.NUMB_DOC}): ${sgrScope(d).what}`))),
      sgrScope(d).note ? el("p", { class: "hint sgr-note" }, sgrScope(d).note) : null,
      el("div", { class: "sgr-bars" }, ...sgrSummary(d).map(bar)),
      fixes.length ? el("div", {},
        ...(must.length ? [el("p", { class: "reg-sub" }, `Что поправить, чтобы этикетка совпадала с СГР (${must.length})`), fixList(must)]
          : [el("p", { class: "hint" }, "Обязательных исправлений нет.")]),
        minor.length ? el("details", { class: "sgr-minor", "data-k": "minor" }, el("summary", {}, `Другие отличия — по желанию, для полного совпадения (${minor.length})`), fixList(minor)) : null)
        : el("p", { class: "hint" }, "Отличий от утверждённой этикетки не найдено."),
      sgrAIBlock(st),
      c ? el("details", { class: "sgr-det", "data-k": "rows" }, el("summary", {}, `Состав по компонентам (${c.rows.length})`),
        el("ul", { class: "sgr-rows" }, ...c.rows.map((r) => el("li", { class: "d" + r.depth },
          el("div", {}, el("span", { class: "sgr-nm" }, r.sgr || r.label),
            r.status === "extra" ? el("small", {}, "есть только на этикетке")
              : r.label && r.label !== r.sgr ? el("small", {}, "на этикетке: ", r.label) : null,
            r.fn ? el("small", { class: "sgr-fn" }, r.fn.label ? `функция по СГР — «${r.fn.sgr}», на этикетке — «${r.fn.label}»` : `не указана функция «${r.fn.sgr}»`) : null,
            r.amount ? el("small", { class: "sgr-fn" }, amountNote(r.amount)) : null),
          chip(SGR_ROW[rowKind(r)])))),
        c.moved.length ? el("p", { class: "hint" }, "Не на своём месте: " + c.moved.map((m) => `«${m.name}» — ${m.sgrPos}-й по СГР, на этикетке ${m.labelPos}-й`).join("; ")) : null) : null,
      d.sections.length || d.phrases.length ? el("details", { class: "sgr-det", "data-k": "sections" }, el("summary", {}, `Разделы этикетки (${d.sections.length + d.phrases.length})`),
        el("ul", { class: "sgr-rows" },
          ...d.sections.map((x) => el("li", {}, el("div", {}, el("span", { class: "sgr-nm" }, x.title),
            ...(x.status === "same" ? []
              : x.diff ? [el("small", {}, "СГР: ", ...marked(x.diff, "del")), el("small", {}, "Этикетка: ", ...marked(x.diff, "ins"))]
              : [el("small", {}, "СГР: ", x.sgr), el("small", {}, "Этикетка: ", x.label || "—")]),
            x.note ? el("small", {}, x.note) : null,
            x.source === "record" ? el("small", {}, "из поля «Область применения» записи реестра — в тексте этикетки СГР раздела нет") : null), chip(SGR_SEC[x.status]))),
          ...d.phrases.map((x) => el("li", {}, el("div", {}, el("span", { class: "sgr-nm" }, `«${x.text}»`), el("small", {}, "фраза из СГР")),
            chip(x.found ? SGR_SEC.same : SGR_SEC.missing)))),
        el("p", { class: "hint" }, el("mark", { class: "sgr-del" }, "Выделено"), " в тексте СГР — нет на этикетке; ", el("mark", { class: "sgr-ins" }, "выделено"), " на этикетке — нет в СГР.")) : null,
      c ? el("details", { class: "sgr-det", "data-k": "sgrcomp" }, el("summary", {}, "Состав, как в СГР"),
        el("p", { class: "sgr-quote" }, c.sgrText), el("div", { class: "reg-actions" }, copyBtn(`Состав: ${c.sgrText}.`, "Скопировать состав"))) : null,
      el("p", { class: "hint" }, "Сравнение по тексту: «другая запись» — то же вещество, записанное иначе (допустимо). Решение о расхождениях принимает специалист.")));
    return nodes;
  }

  const SUP = "⁰¹²³⁴⁵⁶⁷⁸⁹";
  const fmtNum = (x) => {
    if (x >= 1e6) { const e = String(Math.trunc(x)).length - 1; return `${+(x / 10 ** e).toFixed(1)}×10${[...String(e)].map((d) => SUP[d]).join("")}`.replace(".", ","); }
    // как в тексте замечаний: половина — вверх (12,55 → 12,6)
    const k = x > 0 ? 10 ** (2 - Math.floor(Math.log10(x))) : 1;
    return (x >= 100 ? Math.floor(x + 0.5) : x > 0 ? Math.floor(x * k + 0.5) / k : x).toLocaleString("ru-RU");
  };

  // ---------- результат: вердикт → дозы → замечания по группам ------------------------------
  const ICONS = {
    critical: "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm3.5 12.1-1.4 1.4L12 13.4l-2.1 2.1-1.4-1.4 2.1-2.1-2.1-2.1 1.4-1.4 2.1 2.1 2.1-2.1 1.4 1.4-2.1 2.1z",
    warning: "M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z",
    ok: "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm-2 15-5-5 1.4-1.4 3.6 3.6 7.6-7.6L19 8l-9 9z",
    pdf: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm-1 7V3.5L18.5 9H13zM8 13h8v2H8v-2zm0 4h8v2H8v-2z",
    doc: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm-1 7V3.5L18.5 9H13zM7.5 12h1.6l.9 4 1.1-4h1.8l1.1 4 .9-4h1.6l-1.7 6h-1.6L12 14l-1.2 4H9.2l-1.7-6z",
    share: "M18 16a3 3 0 0 0-2.4 1.2l-6.7-3.4a3 3 0 0 0 0-1.6l6.7-3.4A3 3 0 1 0 15 7l-6.7 3.4a3 3 0 1 0 0 3.2L15 17a3 3 0 1 0 3-1z",
  };
  const icon = (kind) => {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("aria-hidden", "true"); svg.setAttribute("class", "ico");
    const p = document.createElementNS("http://www.w3.org/2000/svg", "path"); p.setAttribute("d", ICONS[kind]); svg.append(p);
    return svg;
  };
  // группы замечаний — по смыслу, а не по уровню
  const GROUPS = [
    ["composition", "Состав и дозы", /^(prohibited|additive|additive_not_for_bad|over_upper|over_upper_sex|low_content|child_|sport_only|form_not_allowed|compound_mass|salt_check|label_pct_salt|amount_check|amount_conflict|no_ingredients|bad_dose)/],
    ["claims", "Заявления на этикетке", /^medical_claim/],
    ["label", "Этикетка", /^(label_|composition_head|name_components|bav_amounts|tech_function|basis_dosing|warn_|allergens|rf_|manual_)/],
    ["sgr", "Государственная регистрация (СГР)", /^sgr_/],
  ];
  const groupOf = (f) => (f.level === "info" || f.level === "ok") ? "info" : (GROUPS.find(([, , re]) => re.test(f.code)) || ["composition"])[0];
  const plural = (n, one, few, many) => `${n} ${n % 10 === 1 && n % 100 !== 11 ? one : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? few : many}`;

  function findingCard(f) {
    return el("li", { class: "finding f-" + f.level },
      el("span", { class: "tag" }, BadEngine.LEVEL_LABEL[f.level]), " ", f.message,
      f.basis ? el("div", { class: "basis" }, "Основание: " + f.basis) : null, refLink(f.code));
  }

  // ---------- проверка этикетки: ✓ / ✗ / ? по каждому требованию, как исправить, исправленный текст ----------
  // ---------- правки корректора: решение по каждой ----------
  /** Решение по правке корректора (проверка текста ИИ) — с учётом текущей сверки с СГР:
      applied — внесена в черновик (в новом макете не подтверждена); blocked — не внесена: меняет число, единицу или смысл,
      либо по этому месту сверка с СГР предлагает другое написание (тогда в черновике исходный текст до решения
      специалиста); not_found — фрагмента нет в тексте. → { code, journal, text, sgr? } */
  function typoDecision(t) {
    if (!t.found) return { code: "not_found", journal: "rejected_not_found", text: "фрагмент не найден в тексте — в черновик не внесено, исправьте вручную" };
    if (t.amount) return { code: "blocked", journal: "manual_only", text: "не внесено: меняется число или единица — сверьте с рецептурой" };
    if (t.meaning) return { code: "blocked", journal: "manual_only", text: `не внесено: ${t.meaning} — это не опечатка, решает специалист` };
    const st = regState && regState.report === report && regState.status === "found" ? regState : null, d = st && st.labelDiff;
    const c = d && d.composition && BadLabelFix.sgrConflict(t, d.composition.rows);
    if (c) {
      // то же место в замечаниях сверки с СГР и мнение ИИ о нём — все предложения по месту рядом
      const k = d.fixes.findIndex((f) => f.text.includes(`«${c.sgr}»`) && f.text.includes(`«${c.label}»`));
      const ai = k >= 0 && aiSgrFor(st) && aiSgrFor(st).data ? aiSgrFor(st).data.findings.find((x) => x.id === k + 1) : null;
      return { code: "blocked", journal: "blocked_sgr_conflict", sgr: { ...c, program_fix_id: k >= 0 ? k + 1 : null, ai_verdict: ai ? ai.verdict : null },
        text: `не внесено: по сверке с СГР здесь «${c.sgr}»${k >= 0 ? ` (замечание программы № ${k + 1}${ai ? `; ${AI_VERDICT[ai.verdict]}` : ""})` : ""}` +
          " — предложения расходятся, в черновике исходный текст до решения специалиста" };
    }
    return { code: "applied", journal: "applied_to_draft", text: "внесено в черновик (в новом макете не проверено)" };
  }
  /** Правки корректора, внесённые в черновик. */
  const acceptedTypos = () => (aiText && aiText.data ? aiText.data.typos.filter((t) => typoDecision(t).code === "applied") : []);
  /** Сводка решений по правкам корректора — для ревизии журнала (решения зависят и от сверки с СГР). */
  function correctionSummary() {
    if (!aiText || !aiText.data) return null;
    const ds = aiText.data.typos.map((t) => ({ original: t.wrong, proposal: t.right, ...typoDecision(t) }));
    return { proposed: ds.length, applied: ds.filter((x) => x.code === "applied").length, blocked: ds.filter((x) => x.code === "blocked").length,
      not_found: ds.filter((x) => x.code === "not_found").length,
      items: ds.map((x) => ({ original: x.original, proposal: x.proposal, decision: x.journal, reason: x.code === "applied" ? null : x.text, sgr: x.sgr || null })) };
  }
  const LC_MARK = { fail: "✗", advice: "!", manual: "?", info: "i", ok: "✓" };
  // невыполненное требование к этикетке в итоге — «замечание» (уровень warning), поэтому и здесь «Замечание», а не «Нарушение»
  const LC_LABEL = { fail: "Замечание", advice: "Рекомендация", manual: "Нужно уточнить", info: "Справочно", ok: "Проверено без замечаний" };
  async function copyText(text, btn) {
    try { await navigator.clipboard.writeText(text); const t = btn.textContent; btn.textContent = "Скопировано"; setTimeout(() => (btn.textContent = t), 1600); }
    catch { showError("Не удалось скопировать — выделите текст и скопируйте вручную"); }
  }
  /** Пункт проверки этикетки: строка (статус, название, суть); исправление, основание и ответственность — по нажатию. */
  function lcItem(it) {
    const msg = it.status === "ok" ? (it.evidence ? "«" + it.evidence.replace(/\s+/g, " ").slice(0, 90) + "…»" : "") : it.message;
    const head = [el("span", { class: "lc-dot", "aria-hidden": "true" }),
      el("span", { class: "lc-head" }, el("p", { class: "lc-title" }, el("span", { class: "sr-only" }, LC_LABEL[it.status] + ": "), it.title),
        msg ? el("p", { class: "lc-msg" }, msg) : null)];
    const more = [
      it.fix ? el("div", { class: "lc-fix" }, el("span", { class: "lc-fix-h" }, "Как исправить"), el("q", {}, it.fix),
        el("button", { type: "button", class: "btn ghost small", onclick: (e) => copyText(it.fix, e.currentTarget) }, "Скопировать")) : null,
      it.basis ? el("p", { class: "lc-basis" }, "Основание: " + it.basis + (it.verify ? " · текст документа ещё не загружен в программу — пункт уточняется" : "")) : null,
      it.liability ? el("p", { class: "lc-basis lc-liab" }, "Ответственность: " + it.liability) : null].filter(Boolean);
    // выполненное и «проверьте вручную» без подробностей — просто строка
    if (!more.length || it.status === "ok") return el("li", { class: "lc-item lc-" + it.status }, el("div", { class: "lc-row lc-static" }, ...head));
    return el("li", { class: "lc-item lc-" + it.status },
      el("details", {},
        el("summary", { class: "lc-row" }, ...head, el("span", { class: "lc-chev", "aria-hidden": "true" })),
        el("div", { class: "lc-more" }, ...more)));
  }
  function labelSection(r, extra = []) {
    const all = (r.label_checks || []).filter((i) => i.status !== "na");
    if (!all.length) return [];
    const of = (st) => all.filter((i) => i.status === st);
    const fails = of("fail"), advice = of("advice"), manual = of("manual"), info = of("info"), ok = of("ok");
    const WORDS = { fail: ["замечание", "замечания", "замечаний"], advice: ["рекомендация", "рекомендации", "рекомендаций"], manual: ["вопрос к уточнению", "вопроса к уточнению", "вопросов к уточнению"], ok: ["пункт без замечаний", "пункта без замечаний", "пунктов без замечаний"] };
    const chip = (st, n) => n ? el("span", { class: "lc-chip lc-" + st }, plural(n, ...WORDS[st])) : null;
    const nodes = [el("h3", { class: "grp-title", id: "lc-h", tabindex: "-1" }, "Проверка этикетки"),
      el("p", { class: "lc-chips" }, chip("fail", fails.length), chip("advice", advice.length), chip("manual", manual.length), chip("ok", ok.length))];
    const main = [...fails, ...advice, ...info];
    if (extra.length) nodes.push(el("ul", { class: "findings lc-extra" }, ...extra.map(findingCard)));
    if (main.length) nodes.push(el("ul", { class: "lc-list" }, ...main.map(lcItem)));
    else if (!extra.length) nodes.push(el("p", { class: "hint" }, "По проверенным требованиям, которые можно оценить по предоставленному тексту, замечаний нет."));
    if (manual.length) nodes.push(el("details", { class: "info-box" }, el("summary", {}, `Нужно уточнить (${manual.length})`), el("ul", { class: "lc-list" }, ...manual.map(lcItem))));
    if (ok.length) nodes.push(el("details", { class: "info-box" }, el("summary", {}, `Проверено без замечаний (${ok.length})`), el("ul", { class: "lc-list" }, ...ok.map(lcItem))));
    nodes.push(fixedLabelBox(r));
    return nodes;
  }
  // ---------- проверка текста ИИ (rules.json → ai_textcheck): опечатки, перевод, неясные формулировки ----------
  let aiText = null;                         // { busy, data, error, cost, model }
  async function runAITextCheck() {
    const text = lastProduct ? lastProduct.label_text : "";
    const key = aiKey();
    if (!key) { showError("Для проверки текста нужен ключ OpenRouter: выберите «ИИ через OpenRouter» на шаге «Распознать» и вставьте ключ."); return; }
    if (!RULES) { await dataReady; RULES = window.BAD.data.rules; }
    const cfg = RULES.ai_textcheck, model = $("ai-model").value || RULES.ai_ocr.default_model;
    // ответ придёт через десятки секунд: если за это время запущена новая проверка — он относится к прежней этикетке
    const forProduct = lastProduct;
    aiText = { busy: true }; refreshFixedBox();
    const body = (strict) => ({ model, temperature: 0,
      messages: [{ role: "user", content: cfg.prompt + (strict ? "" : "\n\nОтветь ТОЛЬКО JSON-объектом по схеме:\n" + JSON.stringify(cfg.schema)) + "\n\nТекст этикетки:\n" + text }],
      ...(strict ? { response_format: { type: "json_schema", json_schema: { name: "label_text_check", strict: true, schema: cfg.schema } } } : {}) });
    dbg(`=== ИИ: проверка текста v${cfg.version}, модель ${model}, текст ${text.length} символов ===`);
    const run = curRun, call = auditAI(run, "text_corrector", { model, template: "ai_textcheck", version: cfg.version, prompt: cfg.prompt, schema: cfg.schema,
      expected: "опечатки, перевод, неясные формулировки" });
    let uiAfter = null;
    try {
      const onWait = waitIn("ai-text-wait");
      let r = await postAINoLimit(key, () => body(true), model, onWait, call);
      if (r.res.status === 400 && /schema|response_format|json/i.test(r.text)) {
        dbg(`Строгая схема не поддерживается (${r.text.slice(0, 160)}) — повторяю без неё`, "warn");
        r = await postAINoLimit(key, () => body(false), model, onWait, call, "strict_fallback_400");
      }
      if (!r.res.ok) throw new Error(r.res.status === 402 ? "на счёте OpenRouter недостаточно средств"
        : `OpenRouter: ошибка ${r.res.status} ${(r.data && r.data.error && r.data.error.message) || ""}`);
      const content = (r.data.choices && r.data.choices[0] && r.data.choices[0].message && r.data.choices[0].message.content) || "";
      const parsed = BadAIExtract.parseReply(content);
      const cost = r.data.usage ? r.data.usage.cost : null;
      dbg(`Проверка текста: HTTP ${r.res.status}, ${r.ms} мс, $${cost ?? "?"}; ответ: ${content.slice(0, 2000)}`);
      if (lastProduct !== forProduct) { dbg("Проверка текста: за время ожидания запущена новая проверка — ответ к ней не относится", "warn");
        if (call) call.end("discarded_stale", { target_run_id: run && run.id, reason_code: "NEW_CHECK" }); return; }
      if (!parsed.data) throw new Error("ИИ вернул ответ не в формате JSON: " + parsed.error);
      const d = parsed.data;
      d.translation = d.translation || []; d.unclear = d.unclear || [];
      // опечатку можно исправить в тексте, только если её фрагмент действительно есть в тексте
      d.typos = (d.typos || []).filter((t) => t && typeof t.wrong === "string" && typeof t.right === "string" && t.wrong && t.right && t.wrong !== t.right)
        .map((t) => ({ ...t, found: text.includes(t.wrong), amount: BadLabelFix.changesAmount(t.wrong, t.right), meaning: BadLabelFix.changesMeaning(t.wrong, t.right) }));
      // правка, меняющая число, единицу или смысл («не», знак, другое слово), или расходящаяся со сверкой с СГР,
      // в исправленный текст сама не попадает (typoDecision)
      // ответ оборвался по пределу длины — список замечаний может быть неполным
      const finish = r.data.choices && r.data.choices[0] && r.data.choices[0].finish_reason;
      if (finish === "length") { d.truncated = true; dbg("Проверка текста: ответ ИИ оборвался по пределу длины — замечания могут быть неполными", "warn"); }
      aiText = { data: d, cost, model: (r.data.model || model).split("/").pop() };
      if (call) {
        // фильтр смысла: правка, меняющая число, единицу, «не», знак или слово, в текст не вносится
        for (const t of d.typos) { const dec = typoDecision(t); run.add("corrections", { call_id: call.id, kind: "typo", original: t.wrong, proposal: t.right, found_in_text: t.found,
          detectors: { amount: t.amount || null, meaning: t.meaning || null, sgr_conflict: dec.sgr || null }, decision: dec.journal, reason: dec.code === "applied" ? null : dec.text,
          draft_state: dec.code === "applied" ? "suggested_in_fixed_text" : "unchanged", confirmed_in_new_file: "not_applicable" }); }
        for (const t of d.typos.filter((x) => x.found && (x.amount || x.meaning))) run.conflict({ type: "UNSAFE_EDIT", stage: "ai_text",
          left_ref: run.ref("corrections.jsonl"), right_ref: null, expected_relation: "spelling_only", observed: `«${t.wrong}» → «${t.right}»: ${t.meaning || t.amount}`,
          status: "confirmed", impact: { numeric: t.amount ? "would_change" : "none", verdict: "none", readiness: "none", wording: "blocked_from_fixed_text" },
          context: "правка не внесена в исправленный текст, показана для ручной проверки", resolution: "blocked", evidence_refs: [run.ref(call.dir + "/A1/request.json")] });
        call.stage("parse", finish === "length" ? "repaired" : "completed", { truncated: !!d.truncated, finish_reason: finish || null });
        const cs = correctionSummary();
        call.adoption({ data: d, accepted_typos: cs.applied, manual_only: d.typos.filter((t) => t.found && (t.amount || t.meaning)).length,
          blocked_sgr_conflict: cs.items.filter((x) => x.decision === "blocked_sgr_conflict").length, rejected_not_found: cs.not_found });
        call.end("applied");
        auditRevision(run, "ai_text", { report, readiness: readinessOf(report, aiDoubts(), reportGuess), registry: registryAxes(regState && regState.report === report ? regState : null),
          aiText: { typos: d.typos.length, accepted: cs.applied, truncated: !!d.truncated, call_id: call.id } });
        uiAfter = run;          // снимок экрана — после перерисовки черновика (ниже)
      }
    } catch (e) {
      if (call) call.end(lastProduct !== forProduct ? "discarded_stale" : "failed", { reason_code: "ERROR", message: e.message });
      if (lastProduct !== forProduct) return;
      dbg(`Проверка текста ИИ: ${e.message}`, "error");
      aiText = { error: e.message };
    }
    refreshFixedBox(); notifyHook();
    if (uiAfter && uiAfter === curRun) auditUI(uiAfter);   // что увидел пользователь в окончательной ревизии
  }
  function refreshFixedBox() {
    const old = document.querySelector(".lf-box");
    if (old && report) { const n = fixedLabelBox(report); n.open = true; old.replaceWith(n); }
    if (aiText && aiText.data) prefetchFiles();  // отчёт PDF/Word — с учётом найденных опечаток, заранее (iPhone)
  }
  function aiTextCheckButton() {
    if (aiText && aiText.busy) return el("span", { class: "hint", role: "status" }, el("span", { class: "spinner", "aria-hidden": "true" }), " ИИ проверяет текст…",
      el("span", { class: "ai-wait", id: "ai-text-wait", "aria-hidden": "true" }));
    return el("button", { type: "button", class: "btn ghost small", onclick: runAITextCheck,
      title: "Опечатки, перевод с иностранного текста, неясные формулировки (OpenRouter, около $0,01–0,03)" },
    aiText && aiText.data ? "Проверить текст ИИ ещё раз" : "Проверить текст ИИ: опечатки, перевод");
  }
  function aiTextResult() {
    if (!aiText) return null;
    if (aiText.error) return el("p", { class: "error" }, "Проверка текста ИИ не выполнена: " + aiText.error);
    if (!aiText.data) return null;
    const d = aiText.data, n = d.typos.length + d.translation.length + d.unclear.length;
    return el("div", { class: "lf-ai" },
      el("p", { class: "lc-title" }, `ИИ: проверка текста — ${n ? `замечаний ${n}` : "замечаний нет"}`,
        el("small", {}, ` (${aiText.model}${aiText.cost != null ? `, $${(+aiText.cost).toFixed(3)}` : ""})`)),
      d.typos.length ? el("div", {}, el("b", {}, "Опечатки"), el("ul", {}, ...d.typos.map((t) => { const dec = typoDecision(t);
        return el("li", { class: "typo-" + dec.code }, el("del", {}, t.wrong), " → ", el("ins", {}, t.right), t.reason ? ` — ${t.reason}` : "",
          el("small", { class: "typo-dec" }, ` (${dec.text})`)); }))) : null,
      d.translation.length ? el("div", {}, el("b", {}, "Перевод"), el("ul", {}, ...d.translation.map((x) => el("li", {}, x))),
        el("p", { class: "lc-basis" }, "Тексты на русском и иностранном языке должны быть идентичны по содержанию (Федеральный закон № 53-ФЗ, ст. 3, ч. 2)")) : null,
      d.unclear.length ? el("div", {}, el("b", {}, "Неясные формулировки"), el("ul", {}, ...d.unclear.map((x) => el("li", {}, x)))) : null,
      d.truncated ? el("p", { class: "sgr-unv" }, "Ответ ИИ оборвался по пределу длины — список замечаний может быть неполным. Повторите проверку.") : null,
      el("p", { class: "hint" }, "Замечания ИИ — подсказка: проверьте их сами."));
  }

  /** «Исправленный текст этикетки»: вставки подсвечены, удалённое зачёркнуто; копирование и файл .txt. */
  function fixedLabelBox(r) {
    const src = lastProduct ? lastProduct.label_text : "";
    const fx = BadLabelFix.build(src, r.label_checks, { ingredients: lastProduct ? lastProduct.ingredients : [], typos: acceptedTypos() });
    const text = el("div", { class: "lf-text", tabindex: "0", "aria-label": "Черновик исправлений этикетки" },
      ...fx.segments.map((g) => g.t === "ins" ? el("ins", {}, g.s) : g.t === "del" ? el("del", {}, g.s) : document.createTextNode(g.s)));
    // первая правка сразу видна: текст этикетки длинный, вставка может быть внизу
    const showFirst = () => { const ins = text.querySelector("ins"); if (ins && text.isConnected) text.scrollTop = Math.max(0, ins.offsetTop - text.offsetTop - 60); };
    requestAnimationFrame(showFirst);
    const box = el("details", { class: "info-box lf-box", open: fx.edits ? "" : null, ontoggle: showFirst },
      el("summary", {}, `Черновик исправлений этикетки${fx.edits ? ` (правок: ${fx.edits})` : ""}`),
      el("p", { class: "hint" }, fx.edits ? "Это предложения, а не готовый макет: вставленное выделено цветом, удалённое — зачёркнуто. Поля в [квадратных скобках] не заполнены — внесите значения из документов изготовителя (спецификация, СГР), не придумывайте их." :
        "Вставлять в текст нечего."),
      fx.edits ? text : null,
      fx.manual.length ? el("div", { class: "lf-manual" }, el("p", { class: "lc-title" }, `Нужны данные или решение специалиста (${fx.manual.length})`),
        el("ul", {}, ...fx.manual.map((m) => el("li", {}, el("b", {}, m.title + ": "), m.message)))) : null,
      el("div", { class: "lf-actions" },
        fx.edits ? el("button", { type: "button", class: "btn ghost small", onclick: (e) => copyText(fx.plain, e.currentTarget) }, "Скопировать текст") : null,
        fx.edits ? el("button", { type: "button", class: "btn ghost small", onclick: () => saveBlob(new Blob([fx.plain], { type: "text/plain;charset=utf-8" }),
          `Исправленная этикетка - ${(r.product || "БАД").replace(/[\\/:*?"<>|«»]+/g, " ").trim().slice(0, 50)}.txt`) }, "Скачать .txt") : null,
        aiTextCheckButton()),
      aiTextResult());
    return box;
  }

  /** Вывод одной фразой: «2 нарушения, 1 замечание. Норма превышена у 2 веществ». */
  function summaryOf(r) {
    const c = r.counts, over = r.nutrients.filter((n) => BadEngine.overState(n) === "over");
    return c.critical
      ? `${plural(c.critical, "нарушение", "нарушения", "нарушений")}${c.warning ? `, ${plural(c.warning, "замечание", "замечания", "замечаний")}` : ""}` +
        (over.length ? `. Норма превышена у ${plural(over.length, "вещества", "веществ", "веществ")}` : "")
      : c.warning ? `Нарушений нет, но есть ${plural(c.warning, "замечание", "замечания", "замечаний")} — проверьте их`
      : "Нарушений и замечаний по проверенным требованиям нет";
  }
  /** Повторная проверка: что стало с замечаниями прежней проверки этого товара. */
  function recheckBox({ base, diff }) {
    const when = new Date(base.date).toLocaleDateString("ru-RU");
    const part = (title, items, cls) => items.length ? [el("p", { class: "lc-title " + cls }, `${title} (${items.length})`),
      el("ul", {}, ...items.map((m) => el("li", {}, m)))] : [];
    const total = diff.fixed.length + diff.kept.length + diff.unknown.length + diff.added.length;
    return el("details", { class: "info-box recheck", open: "" },
      el("summary", {}, `Повторная проверка: сравнение с проверкой от ${when}`),
      total ? null : el("p", { class: "hint" }, "Замечаний не было и нет."),
      ...part("Устранено", diff.fixed, "rc-fixed"), ...part("Сохранилось", diff.kept, "rc-kept"),
      ...part("Невозможно перепроверить по новым данным", diff.unknown, "rc-unknown"), ...part("Новые замечания", diff.added, "rc-added"),
      el("p", { class: "hint" }, "Устранение подтверждается исправленной этикеткой: загрузите новую версию макета или фото."));
  }
  /** Отчёт из истории в исходном виде (до пересчёта по обновлённым правилам) — просмотр и выгрузка. */
  function oldReportMd(h) {
    const sn = h.snap, when = new Date(h.date).toLocaleString("ru-RU");
    const LV = { critical: "Нарушение", warning: "Нужно уточнить / проверить", info: "Справочно" };
    return [`# ${h.product || "Без названия"} — отчёт от ${when}`, "",  `Итог: **${sn.verdict}**`,
      ...(h.ready ? [`Готовность к печати: ${BadExport.readinessText(h.ready.left || [])}`] : []),
      `Версия правил: ${h.rules || "—"}, приложения: ${h.app || "—"}`,
      ...(h.editions && h.editions.length ? [`${BadExport.EDITIONS_TITLE}: ${h.editions.join("; ")}`] : []), "",
      "## Дозы", "", ...sn.doses.map(([nm, lo, hi, u, up, note]) => `- ${nm}: ${lo === hi ? fmtNum(hi) : fmtNum(lo) + "–" + fmtNum(hi)} ${u}/сут` +
        (up != null ? `, предел ${fmtNum(up)} ${u}` : "") + (note ? ` (${note})` : "")),
      "", "## Замечания", "", ...sn.findings.map(([lv, , msg, basis]) => `- **${LV[lv] || lv}.** ${msg}${basis ? ` _Основание: ${basis}_` : ""}`),
      "", "## Проверка этикетки", "", ...sn.label.map(([, st, title, msg]) => `- ${LC_LABEL[st] || st}: ${title}${msg ? ` — ${msg}` : ""}`), ""].join("\n");
  }
  function oldReportBox(h) {
    const when = new Date(h.date).toLocaleDateString("ru-RU");
    const save = () => { const a = el("a", { href: URL.createObjectURL(new Blob([oldReportMd(h)], { type: "text/markdown" })),
      download: `отчёт-${(h.product || "БАД").replace(/[\\/:*?"<>|]+/g, "_")}-${h.date.slice(0, 10)}.md` }); a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); };
    return el("details", { class: "info-box old-report" },
      el("summary", {}, `Отчёт от ${when} в исходном виде: «${h.snap.verdict}»`),
      el("p", { class: "hint" }, "Выше — результат по действующим правилам. Здесь — что было выдано тогда."),
      el("ul", {}, ...h.snap.findings.map(([lv, , msg]) => el("li", { class: "lv-" + lv }, msg))),
      el("button", { type: "button", class: "btn ghost small", onclick: save }, "Скачать прежний отчёт (.md)"));
  }
  function render() {
    const r = report, c = r.counts;
    const kind = c.critical ? "critical" : c.warning ? "warning" : "ok";
    // превышение ВДУ: несомненное (даже наименьшим возможным количеством) — отдельным разделом; возможное — в карточке дозы
    const over = r.nutrients.filter((n) => BadEngine.overState(n) === "over");
    const summary = summaryOf(r);
    lastSummary = summary + ".";
    const photoBtn = photoUrl ? el("button", { type: "button", class: "btn ghost small view-photo", onclick: openPhoto }, "Сверить с фото") : null;
    const pr = BadExport.printReadiness(r, { doubts: aiDoubts(), doseGuess: reportGuess });
    const nodes = [el("div", { class: "verdict v-" + kind, role: "status" }, icon(kind),
      el("div", {}, el("h2", { class: "verdict-title", tabindex: "-1", id: "verdict-title" }, r.verdict), el("p", {}, summary + "."))),
      el("div", { class: "print-note " + (pr.ready ? "ready" : "not-ready") }, el("p", { class: "print-status" }, pr.status), el("p", { class: "hint" }, pr.note))];
    if (photoBtn) nodes.push(el("div", { class: "photo-check" }, photoBtn, el("span", { class: "hint" }, "Цифры не совпадают с этикеткой? Исправьте их на шаге «Текст».")));
    if (recheck) nodes.push(recheckBox(recheck));
    if (openedEntry && openedEntry.snap && (openedEntry.verdict !== r.verdict || (openedEntry.rules && openedEntry.rules !== window.BAD.rulesHash)))
      nodes.push(oldReportBox(openedEntry));

    // превышение нормы показывается карточкой дозы — замечание о нём в «Состав и дозы» не дублируется
    const OVER_RE = /^over_upper(_sex)?:/;
    const overBasis = Object.fromEntries(r.findings.filter((f) => OVER_RE.test(f.code)).map((f) => [f.code.split(":")[1], f.basis]));
    const doseItem = (n) => {
        const st = BadEngine.overState(n), isOver = st === "over", noUpper = n.upper == null;
        const ranged = (n.daily_min ?? n.daily_amount) < n.daily_amount;
        return (el("li", { class: "dose" + (isOver ? " is-over" : st === "maybe" ? " is-maybe" : "") },
          el("a", { class: "nm", href: `#ref/n/${encodeURIComponent(n.nutrient_id)}`, title: "Нормы в справочнике" }, n.name),
          n.group ? el("div", { class: "src" }, n.group) : null,
          el("div", { class: "amt" }, BadEngine.doseText(n, fmtNum)),
          ranged ? el("div", { class: "src" }, "диапазон: доля вещества зависит от формы, не названной на этикетке") : null,
          n.regimen_min != null ? el("div", { class: "src" }, `при наименьшем приёме: ${fmtNum(n.regimen_min)} ${n.unit}/сут (нормы — по наибольшему)`) : null,
          // как написано на этикетке — только если отличается от названия нормы
          String(n.ingredient || "").toLowerCase() === String(n.name).toLowerCase() ? null : el("div", { class: "src" }, `на этикетке: ${n.ingredient}`),
          el("div", { class: "badge " + (isOver ? "over" : st === "maybe" ? "maybe" : n.unconfirmed || noUpper ? "none" : "fine") },
            isOver ? `Норма превышена ${BadEngine.times(n.ratio_upper_min ?? n.ratio_upper)}`
              : st === "maybe" ? `Норма может быть превышена: наибольшее количество выше ${BadEngine.times(n.ratio_upper)}`
              : n.unconfirmed ? "Число не подтверждено — вывод о норме не сделан"
              : noUpper ? "Верхний предел не установлен" : `${BadEngine.pctText(n)}% от допустимого предела`),
          noUpper ? null : el("div", { class: "meter", role: "img", "aria-label": `${Math.round(n.pct_upper)}% от верхнего допустимого уровня` },
            el("i", { class: isOver ? "over" : st === "maybe" ? "maybe" : "", style: `width:${Math.min(100, n.pct_upper)}%` })),
          el("div", { class: "sub" },
            (n.limit_note ? `Предел: ${BadEngine.limitText(n, fmtNum)} — ${n.limit_note} · потребность: `
              : `Предел (ВДУ): ${noUpper ? "не установлен" : fmtNum(n.upper) + " " + n.unit} · потребность (АУП): `) +
            (n.adequate == null ? "не установлена" : `${BadEngine.adequateText(n, fmtNum)} — ` +
              (n.ratio_adequate >= 1.05 && !n.adequate_max ? `выше ${BadEngine.times(n.ratio_adequate)}` : `${BadEngine.pctText(n, "adequate")}%`))),
          isOver && overBasis[n.nutrient_id] ? el("div", { class: "sub dose-basis" }, "Основание: " + overBasis[n.nutrient_id]) : null));
    };
    const sorted = [...r.nutrients].sort((a, b) => b.ratio_upper - a.ratio_upper);
    const restDoses = sorted.filter((n) => BadEngine.overState(n) !== "over");
    // замечания по группам; маркировка — компактным списком
    const by = Object.fromEntries([...GROUPS.map(([k]) => [k, []]), ["info", []]]);
    for (const f of r.findings) if (!(OVER_RE.test(f.code) && over.some((n) => f.code.endsWith(":" + n.nutrient_id)))) by[groupOf(f)].push(f);

    // сводка «Что исправить»: по разделам, с переходом к разделу (сначала главное, подробности — ниже)
    const lcSet = new Set((r.label_checks || []).map((i) => i.id));
    // замечание вне списка требований с тем же текстом, что у пункта списка (% АУП), — один пункт, а не два
    const lcMsgs = new Set((r.label_checks || []).filter((i) => i.status !== "na" && i.message).map((i) => i.message));
    const labelExtra = by.label.filter((f) => !lcSet.has(f.code) && !lcMsgs.has(f.message));
    const lcFails = (r.label_checks || []).filter((i) => i.status === "fail").length + labelExtra.filter((f) => f.level !== "info").length;
    const sumRows = [
      over.length ? ["crit", `Превышена норма: ${over.map((n) => n.name).join(", ")}`, "sec-doses"] : null,
      by.composition.length ? [by.composition.some((f) => f.level === "critical") ? "crit" : "warn", `Состав и дозы: ${plural(by.composition.length, "замечание", "замечания", "замечаний")}`, "sec-comp"] : null,
      by.claims.length ? ["crit", "Недопустимые заявления на этикетке", "sec-claims"] : null,
      lcFails ? ["warn", `Этикетка: ${plural(lcFails, "замечание", "замечания", "замечаний")}`, "lc-h"] : null,
      by.sgr.length ? ["warn", "Государственная регистрация (СГР): проверьте", "sec-sgr"] : null,
    ].filter(Boolean);
    if (sumRows.length) nodes.push(el("ul", { class: "fix-sum", "aria-label": "Что исправить" }, ...sumRows.map(([lv, t, id]) =>
      el("li", {}, el("button", { type: "button", class: "fix-row fix-" + lv, onclick: () => { const h = $(id); if (h) { scrollToEl(h); h.focus && h.focus({ preventScroll: true }); } } },
        el("span", { class: "lc-dot", "aria-hidden": "true" }), el("span", {}, t), el("span", { class: "fix-chev", "aria-hidden": "true" }))))));

    if (over.length) nodes.push(el("h3", { class: "grp-title", id: "sec-doses", tabindex: "-1" }, "Превышение норм"),
      el("ul", { class: "doses" }, ...over.sort((a, b) => b.ratio_upper - a.ratio_upper).map(doseItem)));
    for (const [key, title] of GROUPS) {
      const items = by[key];
      if (!items.length) continue;
      const head = el("h3", { class: "grp-title", id: { composition: "sec-comp", claims: "sec-claims", sgr: "sec-sgr", label: "sec-label" }[key], tabindex: "-1" }, title);
      if (key === "label") {
        // замечания по этикетке вне списка требований (сверка % АУП, язык…) — показываются в разделе «Проверка этикетки»
        if (!(r.label_checks || []).length) nodes.push(head, el("ul", { class: "findings" }, ...items.map(findingCard)));
      } else {
        nodes.push(head, el("ul", { class: "findings" }, ...items.map(findingCard)));
      }
    }
    nodes.push(...labelSection(r, labelExtra));
    const reg = registryCard();
    if (reg) nodes.push(...reg);
    const sgrL = sgrLabelCard();
    if (sgrL) nodes.push(...sgrL);
    if (currentAI) nodes.push(aiCard(currentAI));
    if (restDoses.length) {
      const maybe = restDoses.filter((n) => BadEngine.overState(n) === "maybe").length;
      nodes.push(el("details", { class: "info-box", open: maybe || (!over.length && !c.critical) ? "" : null },
        el("summary", {}, `${over.length ? "Остальные дозы" : "Суточные дозы"} (${restDoses.length})` +
          (maybe ? ` — у ${plural(maybe, "вещества", "веществ", "веществ")} возможно превышение`
            : restDoses.some((n) => n.unconfirmed) ? " — не все числа подтверждены" : " — в пределах нормы")),
        el("ul", { class: "doses" }, ...restDoses.map(doseItem))));
    }
    const LABEL_IDS = new Set((r.label_checks || []).map((i) => i.id));
    const infoList = by.info.filter((f) => f.level === "info" && !LABEL_IDS.has(f.code));
    const withAmt = r.ingredients.filter((i) => i.amount != null), listed = r.ingredients.filter((i) => i.amount == null);
    const more = [
      infoList.length ? [el("h4", {}, "Справочно"), el("ul", { class: "findings" }, ...infoList.map(findingCard))] : [],
      withAmt.length ? [el("h4", {}, "Количества на приём"), el("ul", { class: "plain-list" }, ...withAmt.map((i) => el("li", {}, `${i.name} — ${fmtNum(i.amount)} ${i.unit}` + (i.label_pct != null ? ` (${fmtNum(i.label_pct)}% АУП)` : ""))))] : [],
      listed.length ? [el("h4", {}, "Перечень компонентов на этикетке"), el("p", { class: "comp-plain" }, listed.map((i) => i.name).join(", ") + ".")] : [],
    ].flat();
    if (more.length) nodes.push(el("details", { class: "info-box more-box" }, el("summary", {}, "Подробности проверки"), ...more));
    nodes.push(el("div", { class: "export" },
      el("h3", {}, "Отчёт"),
      el("div", { class: "export-btns" },
        el("button", { type: "button", class: "btn primary", onclick: () => exportReport("pdf") }, icon("pdf"), "Скачать PDF"),
        el("button", { type: "button", class: "btn ghost", "aria-label": "Скачать отчёт в Word", onclick: () => exportReport("docx") }, icon("doc"), "Word"),
        el("button", { type: "button", class: "btn ghost", onclick: shareReport }, icon("share"), "Поделиться")),
      el("p", { class: "export-status hint", id: "export-status", role: "status", "aria-live": "polite" }),
      el("div", { class: "actions" },
        el("button", { type: "button", class: "btn ghost small", onclick: downloadReport }, "Текстом (.md)"),
        el("button", { type: "button", class: "btn ghost small", onclick: () => auditDialog({ kind: "single", runs: curRun ? [curRun.id] : [], related: true,
          title: `Проверка «${r.product || "Без названия"}» с прежними редакциями.` }) }, "Скачать для аудита (.zip)"),
        el("button", { type: "button", class: "btn ghost small", onclick: () => $("restart").click() }, "Новая проверка")),
      store.get("auditNoticeSeen", false) ? null : el("p", { class: "hint aud-notice" }, "Для аудита можно скачать журнал проверки: этапы, расчёты, проверки, обращения к ИИ и реестру, расхождения и ошибки. ",
        AUD.config.capture === "full" ? "Полный журнал включён: сохраняются и оригиналы с ответами ИИ." : "Оригиналы фото и необработанные ответы ИИ сохраняются, только если включить «Полный журнал для аудита» в настройках.")));
    nodes.push(el("p", { class: "disclaimer" }, r.disclaimer));
    // по каким редакциям нормативных документов сделан вывод — как в отчётах и XLSX
    const eds = BadExport.editions();
    if (eds.length) nodes.push(el("details", { class: "info-box editions" }, el("summary", {}, BadExport.EDITIONS_TITLE),
      el("ul", {}, ...eds.map((x) => el("li", {}, x)))));
    $("result").replaceChildren(...nodes);
    document.body.classList.add("has-report");
    prefetchFiles();
  }

  /** Ссылка из замечания в справочник: запрещённый компонент, добавка или вещество. */
  function refLink(code) {
    const m = /^(prohibited|additive|additive_level|additive_not_for_bad|over_upper|over_upper_sex|over_upper_possible|within|low_content|low|no_upper|child_over|child_over_possible|form_not_allowed|sport_only|amount_check|amount_conflict|low_possible|salt_check|label_pct_salt):(.+)$/.exec(code || "");
    if (!m) return null;
    const type = m[1] === "prohibited" ? "p" : m[1].startsWith("additive") ? "a" : "n";
    return el("a", { class: "ref-link", href: `#ref/${type}/${encodeURIComponent(m[2])}` }, "Требования в справочнике →");
  }

  let lastSource = "", lastSummary = "";
  const registryFact = (st = regState && regState.report === report ? regState : null) => {
    if (!st) return null;
    if (st.status === "found") { const d = st.record.data; return `${d.NUMB_DOC} — ${(d.STATUS && d.STATUS.name) || "статус не указан"}${d.DATE_DOC ? `, выдано ${d.DATE_DOC.split("-").reverse().join(".")}` : ""}`; }
    if (st.status === "not_found") return `${st.number} — не найдено в реестре`;
    if (st.status === "manual" || st.status === "error") return `${st.number || "—"} — сверка с реестром не выполнялась`;
    return null;
  };
  const exportMeta = () => ({ product: report.product, summary: lastSummary, source: lastSource.trim(), version: APP_VERSION, registry: registryFact(), sgrLabel: sgrLabelFact(),
    // приём — тот, с которым посчитан показанный отчёт, а не поле, которое могли изменить после проверки
    perDay: lastProduct ? lastProduct.units_per_day : num($("perday").value), perUnit: lastProduct ? lastProduct.amounts_per_unit : $("perunit").checked, groups: GROUPS, groupOf, fixed: fixedFor(report, lastProduct, acceptedTypos()),
    textCheck: aiText && aiText.data ? { ...aiText.data, typos: aiText.data.typos.map((t) => ({ ...t, decision: typoDecision(t) })), model: aiText.model } : null, doubts: aiDoubts(), doseGuess: reportGuess });
  /** Сомнения ИИ при распознавании («Проверьте по фото» на шаге «Текст»). */
  function aiDoubts() {
    // запись истории: ответа ИИ нет, сомнения сохранены вместе с проверкой — готовность та же, что была выдана
    if (!currentAI) return restoredDoubts ? [...restoredDoubts] : [];
    if (!currentAI.checks) return [];
    return [...new Set(currentAI.checks.filter((c) => c.level === "warning").map((c) => c.message.replace(/^ИИ сомневается:\s*/, "").replace(/\.+$/, "")))];
  }
  /** Исправленный текст этикетки для отчёта: отрезки (вставки, удаления) и «исправить вручную». */
  function fixedFor(r, product, typos = []) {
    if (!r || !product || !window.BadLabelFix) return null;
    return BadLabelFix.build(product.label_text, r.label_checks, { ingredients: product.ingredients, typos });
  }
  /** Исправленный текст этикетки для отчёта (если есть что исправить). */
  function fixedTextFor(r, product, typos = []) {
    if (!r || !product || !window.BadLabelFix) return "";
    const fx = BadLabelFix.build(product.label_text, r.label_checks, { ingredients: product.ingredients, typos });
    return fx.edits ? fx.plain : "";
  }
// ===== 70-export.js =====
  // ---------- отчёт: PDF / Word ---------------------------------------------------------
  // iPhone (особенно сайт, установленный на экран «Домой») не даёт скачать файл, если между нажатием
  // и сохранением прошло время. Поэтому файлы готовятся заранее, сразу после проверки, а по нажатию
  // отдаются без ожидания: на iPhone — через системное меню «Поделиться» (там «Сохранить в Файлы»),
  // на Android и компьютере — обычным скачиванием.
  const IS_IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const STANDALONE = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  const MIME = { pdf: "application/pdf", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" };
  let files = {};                         // kind → { promise, out: { blob, name, file, url } }
  function resetFiles() {
    for (const f of Object.values(files)) { f.dead = true; if (f.out) URL.revokeObjectURL(f.out.url); }
    files = {};
  }
  /** Снимок отчёта до генерации: реестр и ИИ дописывают в тот же объект, пока файл готовится в фоне. */
  function snapshot(o) {
    try { return structuredClone(o); } catch { return JSON.parse(JSON.stringify(o)); }
  }
  /** Ревизия, итог и состав замечаний — если что-то из этого сменилось, файл устарел. */
  const stamp = (rep, run) => JSON.stringify([run ? run.id : null, run ? run.meta.revision_id || null : null, rep && rep.verdict, rep && rep.counts,
    rep && (rep.findings || []).length, rep && (rep.nutrients || []).map((n) => [n.nutrient_id, n.daily_amount])]);
  class StaleFile extends Error {}
  /** Подготовить файл (один раз на результат). Готовый файл без изменений отдаётся, только если отчёт и ревизия
   *  те же, что были в начале: иначе он не записывается в журнал аудита и не показывается (D12). */
  function prepare(kind) {
    if (files[kind]) return files[kind].promise;
    const entry = files[kind] = {};
    const forReport = report, owner = curRun, t = performance.now();
    const rev = owner ? owner.meta.revision_id || null : null, before = stamp(report, owner);
    const frozen = snapshot(report), meta = exportMeta();
    const readiness = BadExport.printReadiness(frozen, { doubts: aiDoubts(), doseGuess: reportGuess }).status;
    entry.promise = (kind === "pdf" ? BadExport.toPdf : BadExport.toDocx)(frozen, meta).then(({ blob, name }) => {
      if (entry.dead || files[kind] !== entry || forReport !== report || owner !== curRun || stamp(report, owner) !== before)
        throw new StaleFile("Результат изменился, пока готовился файл — готовлю заново");
      const file = new File([blob], name, { type: MIME[kind] });
      entry.out = { blob, name, file, url: URL.createObjectURL(file) };
      auditOutput(owner, kind, blob, name, { readiness, revision_id: rev });
      dbg(`Отчёт ${kind.toUpperCase()} готов: ${name} (ревизия ${rev || "—"}), ${(blob.size / 1024).toFixed(0)} КБ за ${Math.round(performance.now() - t)} мс`);
      return entry.out;
    }).catch((e) => { if (files[kind] === entry) delete files[kind]; throw e; });
    return entry.promise;
  }
  /** Подготовить файл; если за время подготовки результат сменился — ещё раз уже для нового (до 3 попыток). */
  async function prepareCurrent(kind) {
    for (let i = 0; ; i++) {
      try { return await prepare(kind); } catch (e) { if (!(e instanceof StaleFile) || i >= 2 || !report) throw e; }
    }
  }
  /** Отдать готовый файл — вызывается прямо в обработчике нажатия, без ожидания. */
  const KIND_LABEL = { pdf: "PDF", docx: "Word", xlsx: "Excel", zip: "архив" };
  async function deliver(kind, out, viaShare, st = $("export-status")) {
    const canShareFile = navigator.canShare && navigator.share && navigator.canShare({ files: [out.file] });
    if (canShareFile && (viaShare || IS_IOS || STANDALONE)) {
      try {
        await navigator.share({ files: [out.file], title: out.name });
        dbg(`Отчёт ${kind.toUpperCase()} передан через «Поделиться»`);
        return showExportDone(kind, out, "", st);
      } catch (e) {
        if (e && e.name === "AbortError") return showExportDone(kind, out, "", st);   // пользователь закрыл меню
        dbg(`«Поделиться» недоступно (${e && e.name}): скачиваю обычным способом`, "warn");
      }
    }
    const a = el("a", { href: out.url, download: out.name });
    document.body.append(a); a.click(); a.remove();
    dbg(`Отчёт ${kind.toUpperCase()}: скачивание ${out.name}`);
    showExportDone(kind, out, `Сохранено: ${out.name}`, st);
  }
  /** Под кнопками — что произошло и запасная ссылка «Открыть», если файл не сохранился. */
  function showExportDone(kind, out, msg, st = $("export-status")) {
    const label = KIND_LABEL[kind] || "файл";
    st.replaceChildren(...[msg ? el("span", {}, msg + ". ") : null,
      el("a", { href: out.url, target: "_blank", rel: "noopener", download: IS_IOS ? null : out.name }, `Открыть ${label}`),
      el("span", {}, IS_IOS ? " — если файл не сохранился: откройте и нажмите «Поделиться» → «Сохранить в Файлы»." : " — если файл не скачался.")].filter(Boolean));
  }
  async function exportReport(kind, viaShare = false) {
    const st = $("export-status");
    const ready = files[kind] && files[kind].out;
    if (ready) return deliver(kind, ready, viaShare);              // файл уже готов — сразу, в рамках нажатия
    const btns = [...document.querySelectorAll(".export-btns button")];
    btns.forEach((b) => (b.disabled = true));
    st.textContent = kind === "pdf" ? "Готовлю PDF…" : "Готовлю документ Word…";
    try {
      const out = await prepareCurrent(kind);
      if (IS_IOS || STANDALONE) {
        // после ожидания iPhone уже не считает действие нажатием пользователя — нужна ещё одна кнопка
        st.replaceChildren(el("span", {}, "Файл готов. "), el("button", { type: "button", class: "btn primary small",
          onclick: () => deliver(kind, out, viaShare) }, kind === "pdf" ? "Сохранить PDF" : "Сохранить Word"));
        st.querySelector("button").focus();
      } else deliver(kind, out, viaShare);
    } catch (e) {
      dbg(`Отчёт не создан: ${e.stack || e.message}`, "error");
      st.textContent = ""; showError(e.message || String(e));
    } finally { btns.forEach((b) => (b.disabled = false)); }
  }
  /** Сразу после проверки — подготовить PDF и Word в фоне, чтобы нажатие сохраняло мгновенно. */
  function prefetchFiles() {
    resetFiles();
    const go = () => { if (!report) return; prepare("pdf").then(() => prepare("docx")).catch((e) => dbg(`Фоновая подготовка отчёта: ${e.message}`, e instanceof StaleFile ? "info" : "warn")); };
    (window.requestIdleCallback || ((f) => setTimeout(f, 400)))(go);
  }

  /** Отчёт текстом: как в приложении — исправленный текст, «исправить вручную», проверка текста ИИ, сомнения ИИ. */
  function reportMarkdown() {
    // готовность к печати — сразу под итогом, как на экране и в PDF/Word
    const pr = BadExport.printReadiness(report, { doubts: aiDoubts(), doseGuess: reportGuess });
    const md = BadEngine.toMarkdown(report).split("\n"), at = md.findIndex((l) => l.startsWith("**Итог:**"));
    md.splice(at + 1, 0, "", `**${pr.status}**`, "", `_${pr.note}_`);
    const out = [md.join("\n")];
    const sl = sgrLabelFact();
    if (sl) {
      out.push("", "## Сверка с этикеткой из СГР", "", `**${sl.overall}** — ${sl.levelText} утверждённой при регистрации этикетке (СГР ${sl.number})`, "",
        ...(sl.note ? [`_${sl.note}_`, ""] : []),
        ...sl.parts.map(([t, v, n]) => `- ${t}: **${v}** — ${n}`));
      const items = (xs) => xs.map((f, i) => `${i + 1}. ${f.text}${f.insert && f.area === "section" ? `  \n   _Текст СГР: ${f.insert}_` : ""}`);
      if (sl.fixes.length) out.push("", "### Что поправить, чтобы этикетка совпадала с СГР", "", ...items(sl.fixes));
      if (sl.minor.length) out.push("", "### Другие отличия — по желанию, для полного совпадения", "", ...items(sl.minor));
      if (sl.rows.length) out.push("", "### Отличия в составе", "", "| По СГР | На этикетке | Итог |", "|---|---|---|",
        ...sl.rows.map((r) => `| ${r.sgr.replace(/\|/g, "/")} | ${r.label.replace(/\|/g, "/")} | ${r.status} |`));
      if (sl.sgrComposition) out.push("", "### Состав, как в СГР", "", `Состав: ${sl.sgrComposition}.`);
      const a = sl.ai;
      if (a) {
        const ag = a.agreement, num = (xs) => xs.map((x, i) => `${i + 1}. ${x}`);
        out.push("", "### Сверка ИИ — по смыслу", "", `**${a.overall}** — ${a.levelText}${a.model ? ` (${a.model})` : ""}`);
        if (a.summary) out.push("", a.summary);
        if (ag.total) out.push("", `_Замечания программы (${ag.total}): ИИ подтверждает ${ag.confirmed}, по смыслу не отличие — ${ag.falseAlarm}` +
          (ag.unsure ? `, не уверен — ${ag.unsure}` : "") + (ag.unrated ? `, без ответа — ${ag.unrated}` : "") + "._");
        if (a.truncated) out.push("", "**Внимание:** ответ ИИ оборвался — показана только полученная часть.");
        if (a.incomplete && !a.truncated) out.push("", "**Внимание:** ИИ не разобрал разделы или не оценил состав — полное соответствие по такому ответу не ставится.");
        if (a.scoreNote) out.push("", `**Не оценено:** ${a.scoreNote}.`);
        if (a.conflict) out.push("", `**Внимание:** категория ограничена программой — ${a.conflict}.`);
        if (a.unverified) out.push("", `**Внимание:** в части разделов ИИ привёл цитаты, которых нет в тексте (${a.unverified}) — эти выводы проверьте особенно внимательно.`);
        if (a.falseAlarms.length) out.push("", "**Не отличие по смыслу, по мнению ИИ:**", "", ...num(a.falseAlarms.map((f) => `${f.text}${f.comment ? `  \n   _ИИ: ${f.comment}_` : ""}`)));
        if (a.missed.length) out.push("", "**Отличия, которых нет в замечаниях программы:**", "", ...num(a.missed));
        if (a.must.length) out.push("", "**Что исправить, по мнению ИИ:**", "", ...num(a.must));
        if (a.optional.length) out.push("", "**По желанию — формулировки:**", "", ...num(a.optional));
        if (a.sections.length) out.push("", "| Раздел | СГР | Этикетка | ИИ |", "|---|---|---|---|",
          ...a.sections.map((x) => `| ${[x.title, x.sgr || "—", x.label || "—", x.status + (x.comment ? `. ${x.comment}` : "")].map((v) => v.replace(/\|/g, "/").replace(/\n/g, " ")).join(" | ")} |`));
        out.push("", "_Мнение ИИ — подсказка: модель может ошибаться. Решение о расхождениях принимает специалист._");
      }
    }
    const fx = fixedFor(report, lastProduct, acceptedTypos());
    if (fx && fx.edits) out.push("", "## Черновик исправлений этикетки", "", "_**жирным** — добавить на этикетку, ~~зачёркнуто~~ — убрать_", "",
      fx.segments.map((g) => g.t === "ins" ? g.s.split("\n").map((x) => (x ? `**${x}**` : x)).join("\n") : g.t === "del" ? `~~${g.s}~~` : g.s).join(""));
    if (fx && fx.manual.length) out.push("", "### Нужны данные или решение специалиста", "", ...fx.manual.map((x) => `- **${x.title}:** ${x.message}${x.fix ? ` _Исправление: ${x.fix}_` : ""}`));
    if (aiText && aiText.data) {
      const d = aiText.data;
      out.push("", "## Проверка текста ИИ", "");
      if (d.typos.length) out.push("**Опечатки** (источник — корректор ИИ; решение по каждой):", ...d.typos.map((t) => `- ~~${t.wrong}~~ → **${t.right}**${t.reason ? ` — ${t.reason}` : ""} — _${typoDecision(t).text}_`), "");
      if (d.translation.length) out.push("**Перевод:**", ...d.translation.map((x) => `- ${x}`), "");
      if (d.unclear.length) out.push("**Неясные формулировки:**", ...d.unclear.map((x) => `- ${x}`), "");
      if (!d.typos.length && !d.translation.length && !d.unclear.length) out.push("Замечаний нет.");
    }
    const dbt = aiDoubts();
    if (dbt.length) out.push("", "## Сомнения ИИ при распознавании", "", ...dbt.map((x) => `- ${x}`));
    const eds = BadExport.editions();
    if (eds.length) out.push("", `## ${BadExport.EDITIONS_TITLE}`, "", ...eds.map((x) => `- ${x}`));
    return out.join("\n");
  }
  async function shareReport() {
    if (navigator.share && navigator.canShare) return exportReport("pdf", true);
    const md = reportMarkdown();
    try {
      await navigator.clipboard.writeText(md);
      showError(""); $("export-status").textContent = "Отчёт скопирован в буфер обмена.";
    } catch { downloadReport(); }
  }
  function downloadReport() {
    const blob = new Blob([reportMarkdown()], { type: "text/markdown" });
    auditOutput(curRun, "md", blob, "анализ-бад.md", { readiness: BadExport.printReadiness(report, { doubts: aiDoubts(), doseGuess: reportGuess }).status });
    const a = el("a", { href: URL.createObjectURL(blob), download: "анализ-бад.md" });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
// ===== 75-update.js =====
  // ---------- версия и обновления -----------------------------------------------------------
  // Две части. Файлы программы в браузере: сборка APP_BUILD против site/version.json (работает и на GitHub Pages).
  // Программа на своём сервере: установленный коммит git против GitHub (api/update). «Обновить» ставит новую версию
  // на сервер (если она есть и сервер это умеет), затем заново скачивает все файлы в браузер и перезагружает страницу.
  const upd = { site: null, server: null, caps: null, busy: false, lastCheck: 0, checking: null, noticeUntil: 0 };
  const updWhen = (iso) => {
    const d = new Date(iso);
    return isNaN(d) ? "" : d.toLocaleString("ru-RU", { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" });
  };
  const nChanges = (n) => plural(n, "изменение", "изменения", "изменений");

  async function checkSite() {
    const r = await fetch("version.json", { cache: "no-store" });
    if (!r.ok) throw new Error(r.status === 404 ? "на сайте нет version.json" : `HTTP ${r.status}`);
    const v = await r.json();
    return { version: v.version, build: v.build, available: !!v.build && v.build !== APP_BUILD };
  }
  async function checkServer(force) {
    if (!(upd.caps && upd.caps.check)) return null;
    const r = await fetch("api/update" + (force ? "?force=1" : ""), { cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }
  /** Проверить обе части; manual — по кнопке (показать «Проверка…», спросить GitHub заново, без кэша сервера). */
  function checkUpdates({ manual = false } = {}) {
    if (upd.busy) return Promise.resolve();
    if (upd.checking) return upd.checking;
    if (manual) setUpdStatus("Проверка обновлений…");
    return (upd.checking = (async () => {
      const [site, server] = await Promise.allSettled([checkSite(), checkServer(manual)]);
      upd.lastCheck = Date.now();
      upd.site = site.status === "fulfilled" ? site.value : { error: site.reason && site.reason.message || "нет связи" };
      upd.server = server.status === "fulfilled" ? server.value : { error: server.reason && server.reason.message || "нет связи", available: null };
      const s = upd.site, v = upd.server;
      dbg(`Обновления: сборка ${APP_BUILD}, на сайте ${s.build || "?"}${s.error ? ` (${s.error})` : s.available ? " — новая версия" : ""}` +
        (v ? `; сервер ${v.current ? v.current.short : "?"}, в GitHub ${v.latest ? v.latest.short : "?"}${v.error ? ` (${v.error})` : v.available ? " — новая версия" : ""}` : ""));
      renderUpd();
    })().finally(() => { upd.checking = null; }));
  }
  const serverUpdate = () => !!(upd.server && upd.server.available && upd.caps && upd.caps.apply);
  /** Новая версия, о которой стоит напомнить: ключ — чтобы «Позже» скрывало напоминание только об этой версии. */
  function pendingKey() {
    const parts = [];
    if (serverUpdate()) parts.push("srv:" + upd.server.latest.commit);
    if (upd.site && upd.site.available) parts.push("site:" + upd.site.build);
    return parts.join("|");
  }
  function setUpdStatus(text, tone = "") {
    $("upd-status").textContent = text;
    $("upd-status").dataset.tone = tone;
  }
  function setBanner(title, text, tone = "", actions = true) {
    $("upd-banner-title").textContent = title;
    $("upd-banner-text").textContent = text ? text[0].toUpperCase() + text.slice(1) : "";
    $("upd-banner-wrap").querySelector(".upd-banner").dataset.tone = tone;
    $("upd-banner-go").hidden = $("upd-banner-close").hidden = !actions;
    $("upd-banner-wrap").hidden = false;
  }
  function renderUpd() {
    const s = upd.site, v = upd.server, caps = upd.caps;
    $("upd-app").textContent = `Версия ${APP_VERSION}, сборка ${APP_BUILD}` +
      (s && s.available ? `. На сайте — ${s.version !== APP_VERSION ? "версия " + s.version + ", " : ""}сборка ${s.build}` : "");
    $("upd-srv-li").hidden = !(caps && caps.check);
    if (v && v.current) {
      $("upd-srv").textContent = `Версия ${v.current.short} от ${updWhen(v.current.date)}` +
        (v.available && v.latest ? `. В GitHub — ${v.latest.short}` : "");
    }
    const changes = (v && v.available && v.changes) || [];
    $("upd-changes-box").hidden = !changes.length;
    $("upd-changes").replaceChildren(...changes.map((c) => el("li", null, c.subject, " ", el("small", null, updWhen(c.date)))));
    $("upd-token-wrap").hidden = !(serverUpdate() && caps.token_required);
    if (upd.busy) return;
    if (serverUpdate()) {
      setUpdStatus(`Доступна новая версия программы${v.behind ? `: ${nChanges(v.behind)}` : ""}. Нажмите «Обновить» — сервер установит её и перезапустится.`, "new");
    } else if (v && v.available && !(caps && caps.apply)) {
      setUpdStatus("В GitHub есть новая версия, но установка с этой страницы на сервере не настроена — обратитесь к администратору.", "new");
    } else if (s && s.available) {
      setUpdStatus(`Доступна новая версия ${s.version}. Нажмите «Обновить», чтобы загрузить её.`, "new");
    } else if ((s && s.error) || (v && v.error)) {
      setUpdStatus(`Не удалось проверить обновления: ${[s && s.error, v && v.error].filter(Boolean).join("; ")}.`, "err");
    } else if (s) {
      setUpdStatus(`Установлена последняя версия (проверено в ${new Date(upd.lastCheck).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}).`, "ok");
    }
    const key = pendingKey();
    if (key && key !== store.get("updDismissed", "")) {
      setBanner("Доступна новая версия программы", serverUpdate() && v.behind ? `${nChanges(v.behind)}.` : s && s.available ? `Версия ${s.version}.` : "");
    } else if (Date.now() > upd.noticeUntil) $("upd-banner-wrap").hidden = true;   // «Программа обновлена» — 8 секунд
  }
  function updProgress(text) {
    setUpdStatus(text);
    if (!$("upd-banner-wrap").hidden) setBanner("Обновление программы", text, "", false);
    dbg(`Обновление: ${text}`);
  }

  /** Установка новой версии на сервере: запрос и ожидание итога (сервер перезапускается — ответы на время пропадают). */
  async function updateServer() {
    const headers = {};
    const token = $("upd-token").value.trim();
    if (token) headers["X-Update-Token"] = encodeURIComponent(token);   // в заголовке HTTP — только латиница
    updProgress("сервер загружает новую версию…");
    const r = await fetch("api/update", { method: "POST", headers });
    const j = await r.json().catch(() => ({}));
    if (r.status === 403) { $("upd-token-wrap").hidden = false; throw new Error(j.error || "нужен пароль обновления"); }
    if (!r.ok) throw new Error(j.error || `сервер ответил HTTP ${r.status}`);
    if (j.state === "uptodate") return dbg("Обновление: на сервере уже последняя версия");
    const t0 = Date.now();
    let lastOk = Date.now();
    for (;;) {
      await sleep(2000);
      if (Date.now() - t0 > 15 * 60e3) throw new Error("сервер не закончил обновление за 15 минут");
      let st;
      try {
        const rr = await fetch("api/update/status", { cache: "no-store" });
        if (!rr.ok) throw new Error(`HTTP ${rr.status}`);
        st = (await rr.json()).status || {};
        lastOk = Date.now();
      } catch {
        if (Date.now() - lastOk > 120e3) throw new Error("сервер не отвечает после перезапуска");
        updProgress("сервер перезапускается…");
        continue;
      }
      if (st.state === "queued") updProgress("обновление ждёт запуска на сервере…");
      else if (st.state === "running") updProgress(`сервер: ${st.message || "установка"}…`);
      else if (st.state === "done" || st.state === "uptodate") return dbg(`Обновление сервера: ${st.message || st.state}`);
      else if (st.state === "failed") throw new Error(st.message || "ошибка на сервере");
      else if (st.state === "disabled") throw new Error("установка обновлений на сервере не настроена");
    }
  }
  /** Заново скачать все файлы программы: новый service worker (если вышел) и все файлы мимо кэша браузера. */
  async function refreshFiles() {
    const reg = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration().catch(() => null) : null;
    if (!reg) return null;                                    // без service worker достаточно перезагрузки
    try { await reg.update(); } catch (e) { dbg(`Обновление: sw.js не проверен (${e.message})`, "warn"); }
    const w = reg.installing || reg.waiting;
    if (w) await new Promise((res) => {
      const t = setTimeout(res, 30000);
      const done = () => { if (w.state === "activated" || w.state === "redundant") { clearTimeout(t); res(); } };
      w.addEventListener("statechange", done); done();
    });
    if (!reg.active) return null;
    return new Promise((res) => {
      const ch = new MessageChannel();
      const t = setTimeout(() => { dbg("Обновление: service worker не ответил", "warn"); res(null); }, 30000);
      ch.port1.onmessage = (e) => { clearTimeout(t); res(e.data); };
      reg.active.postMessage({ type: "refresh" }, [ch.port2]);
    });
  }
  async function runUpdate() {
    if (upd.busy) return;
    upd.busy = true;
    for (const b of ["upd-apply", "upd-check", "upd-banner-go"]) $(b).disabled = true;
    try {
      if (serverUpdate()) await updateServer();
      updProgress("загрузка файлов программы…");
      const res = await refreshFiles();
      if (res) dbg(`Обновление: файлов загружено ${res.updated}${res.failed && res.failed.length ? `, не загрузились: ${res.failed.join(", ")}` : ""}`,
        res.failed && res.failed.length ? "warn" : "debug");
      // файл программы не скачался — не отмечаем обновление выполненным и не перезагружаем: повторите позже
      if (res && res.ok === false) throw new Error(res.failed && res.failed.length ? `не загрузились файлы программы (${res.failed.length}): ${res.failed.slice(0, 3).join(", ")}${res.failed.length > 3 ? "…" : ""}` : (res.error || "файлы программы не загрузились"));
      store.set("updDone", { from: APP_BUILD, t: Date.now() });
      updProgress("перезагрузка страницы…");
      location.reload();
    } catch (e) {
      upd.busy = false;
      for (const b of ["upd-apply", "upd-check", "upd-banner-go"]) $(b).disabled = false;
      dbg(`Обновление не выполнено: ${e.message}`, "error");
      setUpdStatus(`Обновление не выполнено: ${e.message}`, "err");
      setBanner("Обновление не выполнено", e.message, "err");
    }
  }
  function updOnSettings() {
    renderUpd();
    if (Date.now() - upd.lastCheck > 5 * 60e3) checkUpdates();
  }

  $("upd-check").addEventListener("click", () => checkUpdates({ manual: true }));
  $("upd-apply").addEventListener("click", runUpdate);
  $("upd-banner-go").addEventListener("click", runUpdate);
  $("upd-banner-close").addEventListener("click", () => {
    store.set("updDismissed", pendingKey());
    $("upd-banner-wrap").hidden = true;
    dbg("Обновление отложено до следующей версии");
  });
  {
    const done = store.get("updDone", null);
    if (done) {
      store.set("updDone", null);
      dbg(`Обновление: было ${done.from}, стало ${APP_BUILD}`);
      if (done.from !== APP_BUILD) {
        setBanner("Программа обновлена", `Версия ${APP_VERSION}, сборка ${APP_BUILD}.`, "ok", false);
        upd.noticeUntil = Date.now() + 8000;
        setTimeout(() => { if (!upd.busy && !pendingKey()) $("upd-banner-wrap").hidden = true; }, 8000);
      }
    }
  }
  // первая проверка — когда известно, есть ли свой сервер; дальше — раз в 6 часов и при возврате в приложение
  // (проверка, начатая раньше — например, при открытии настроек, — шла без сервера: после неё — ещё одна, полная)
  serverHealth.then((h) => { upd.caps = (h && h.update) || null; return (upd.checking || Promise.resolve()).then(() => checkUpdates()); });
  setInterval(() => { if (document.visibilityState === "visible" && Date.now() - upd.lastCheck > 6 * 3600e3) checkUpdates(); }, 10 * 60e3);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && upd.lastCheck && Date.now() - upd.lastCheck > 3600e3) checkUpdates();
  });
  renderUpd();
// ===== 76-auth.js =====
  // ---------- вход по паролю (только на своём сервере с BAD_PASSWORD_HASH) ----------
  // Пароль спрашивает сервер (страница входа) — сюда страница попадает уже после входа. Здесь только «Выйти».
  serverHealth.then((h) => {
    if (!h || !h.auth || !h.auth.enabled) return;
    $("auth-box").hidden = false;
    dbg(`Вход по паролю включён на сервере${h.auth.logged_in ? "; это устройство вошло" : ""}`);
  });
  $("auth-logout").addEventListener("click", async () => {
    if (!confirm("Выйти на этом устройстве? Чтобы открыть сайт снова, понадобится пароль.")) return;
    const btn = $("auth-logout");
    btn.disabled = true;
    try {
      const res = await fetch("api/logout", { method: "POST", cache: "no-store" });
      if (!res.ok) throw new Error(`ошибка ${res.status}`);
      dbg("Выход: вход на этом устройстве завершён");
      location.replace("./");
    } catch (e) {
      btn.disabled = false;
      showError(`Не удалось выйти: ${e.message}. Проверьте связь с сервером.`);
    }
  });
// ===== 78-audit-ui.js =====
  // ---------- выгрузка для аудита: окно, сборка архива, скачивание (js/auditexport.js) ----------
  // Сборка не вызывает ИИ, не меняет историю и не пишет в журнал запуска: та же ревизия → тот же архив и SHA-256.
  const AUDIT_EXPORTS = "auditExports";
  let auditDlg = null;
  const auditBatches = () => { try { return JSON.parse(localStorage.getItem("auditBatches") || "{}"); } catch { return {}; } };
  /** Что ещё выполняется: запуск без результата или ревизия с ожидающими этапами (реестр). */
  function auditPending(r) {
    const revs = r.files.filter((f) => /^revisions\/V\d+(\.\d+)?\.json$/.test(f.path)).map((f) => f.data)
      .sort((a, b) => Number(String(a.revision_id).slice(1)) - Number(String(b.revision_id).slice(1)));
    const last = revs[revs.length - 1];
    if (r.meta.run_status === "running" && !last) return [`${r.meta.run_id}: обработка`];
    return last && last.provisional && r.meta.run_status === "running" ? (last.pending || []).map((p) => `${r.meta.run_id}: ${p === "registry" ? "реестр СГР" : p}`) : [];
  }
  /** Запуски, вложения, пакеты и старые записи истории для выбранного охвата. */
  async function auditCollect(o) {
    await AUD.flush();
    const all = await AUD.list();
    const byId = new Map(all.map((m) => [m.run_id, m]));
    const ids = new Set((o.runs || []).filter((id) => byId.has(id)));
    if (o.batch && o.batch.batch_id) for (const m of all) if (m.batch_id === o.batch.batch_id) ids.add(m.run_id);
    if (o.period) for (const m of all) if (m.created_at >= o.period.from && m.created_at <= o.period.to) ids.add(m.run_id);
    if (o.related) for (const id of [...ids]) {          // прежние редакции: цепочка parent_run_id
      let m = byId.get(id), guard = 0;
      while (m && m.parent_run_id && guard++ < 30) { if (byId.has(m.parent_run_id)) ids.add(m.parent_run_id); m = byId.get(m.parent_run_id); }
    }
    const runs = [];
    for (const id of ids) { const r = await AUD.load(id); if (r) runs.push(r); }
    const blobs = {};
    for (const sha of new Set(runs.flatMap((r) => r.blobs))) { const b = await AUD.getBlob(sha); if (b) blobs[sha] = b; }
    // свой пакет — целиком; контекст пакета у отдельной позиции — без имён и источников других позиций
    const stored = auditBatches(), batches = [];
    if (o.batch) batches.push(o.batch);
    for (const bid of new Set(runs.map((r) => r.meta.batch_id).filter(Boolean))) {
      if (o.batch && o.batch.batch_id === bid) continue;
      const b = stored[bid];
      if (!b) continue;
      const mine = new Set(runs.filter((r) => r.meta.batch_id === bid).map((r) => r.meta.item_id));
      batches.push({ ...b, items: b.items.map((it) => (mine.has(it.item_id) ? it : { item_id: it.item_id, index: it.index, state: it.state, context_only: true })) });
    }
    const missing = (o.runs || []).filter((id) => !byId.has(id));
    return { runs, blobs, batches, legacy: o.legacy || [], missing, pending: runs.flatMap(auditPending) };
  }
  async function auditResources() {
    const resources = [], errors = [];
    for (const n of DATA_FILES) {
      try { const r = await fetch(`data/${n}.json`); if (!r.ok) throw new Error(`HTTP ${r.status}`); resources.push({ name: n, text: await r.text() }); }
      catch (e) { errors.push(`справочник ${n}: ${e.message}`); }
    }
    return { resources, errors };
  }
  /** Собрать архив: profile external|internal, snapshot — промежуточный снимок с перечнем ожидающего. */
  async function auditBuild(o, profile, snapshot) {
    const c = await auditCollect(o);
    if (!c.runs.length && !c.legacy.length && !c.batches.length) throw Object.assign(new Error("для выбранного нет записей журнала"), { empty: true });
    const { resources, errors } = await auditResources();
    const srv = window.BAD.server || null, appInfo = srv && srv.app ? srv.app : null;
    const key = [profile, "|", ...c.runs.map((r) => r.meta.run_id).sort(), "|", ...c.legacy.map((h) => h.id), "|", ...c.batches.map((b) => b.batch_id)].join(",");
    const journal = store.get(AUDIT_EXPORTS, []);
    const opts = { runs: c.runs, blobs: c.blobs, profile, legacy: c.legacy, batches: c.batches, resources, resourceErrors: errors, failures: AUD.failures,
      app: { version: APP_VERSION, build: APP_BUILD, git_commit: appInfo && appInfo.commit || null,
        git_commit_reason: appInfo ? (appInfo.commit ? null : "сервер не знает ревизию (установлен не из git)") : srv ? "сервер старой версии не сообщает ревизию" : "сервер программы недоступен" },
      server: srv ? { version: srv.version || (appInfo && appInfo.version) || null, commit: appInfo && appInfo.commit || null, registry: srv.registry ? srv.registry.ok ?? null : null } : null,
      client: (() => { const e = envSnapshot(); return { device_category: e.device_category, browser_engine: e.browser_engine, screen_class: e.screen_class, language: e.language,
        time_zone: e.time_zone, pwa_standalone: e.pwa_standalone, online: e.online, storage: AUD.storageKind() }; })(),
      // охват одиночной проверки и пакета — по ID (без подписи окна): кнопка «Скачать» и автокопирование дают один и тот же архив
      scope: { kind: o.kind || "single", title: /^(single|batch)$/.test(o.kind || "single") ? null : o.title || null, period: o.period || null,
        runs: (o.runs || []).slice() },
      snapshot: snapshot ? { mode: "snapshot", at: new Date().toISOString(), pending: c.pending } : null };
    let built = BadAuditExport.build(opts);
    // предыдущая выгрузка того же охвата; повторная выгрузка той же ревизии — тот же архив (и та же ссылка)
    const same = journal.find((x) => x.export_id === built.export_id);
    const prev = same ? same.previous_export_id : (journal.find((x) => x.key === key) || {}).export_id || null;
    if (prev) built = BadAuditExport.build({ ...opts, previous_export_id: prev });
    const fflate = await loadFflate();
    const zipBytes = BadAuditExport.zip(built, fflate.zipSync);
    const chk = BadAuditExport.check(fflate.unzipSync(zipBytes));
    const sha = await sha256Of(zipBytes);
    return { built, zipBytes, chk, sha, key, collected: c, prev };
  }
  function auditJournalAdd(b) {
    const list = store.get(AUDIT_EXPORTS, []).filter((x) => x.export_id !== b.built.export_id);
    list.unshift({ export_id: b.built.export_id, previous_export_id: b.prev, key: b.key, sha256: b.sha, name: b.built.name, at: new Date().toISOString(),
      profile: b.built.profile, completeness: b.built.completeness, runs: b.built.manifest.runs });
    store.set(AUDIT_EXPORTS, list.slice(0, 200));
  }
  let fflateP = null;
  const loadFflate = () => (window.fflate ? Promise.resolve(window.fflate) : (fflateP ||= new Promise((res, rej) => {
    const sc = document.createElement("script"); sc.src = "js/vendor/fflate.min.js";
    sc.onload = () => res(window.fflate); sc.onerror = () => { fflateP = null; rej(new Error("не загрузился модуль ZIP (js/vendor/fflate.min.js)")); };
    document.head.append(sc);
  })));
  const kb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} МБ` : `${Math.max(1, Math.round(n / 1024))} КБ`);

  /** Окно «Скачать для аудита»: охват, профиль, снимок или ожидание, сводка до скачивания, проверка целостности. */
  async function auditDialog(o = {}) {
    if (!auditDlg) { auditDlg = el("dialog", { class: "aud-dlg", "aria-labelledby": "aud-h" }); document.body.append(auditDlg); }
    const d = auditDlg;
    store.set("auditNoticeSeen", true);
    let profile = "external",   // полный внутренний — только явным выбором в этом окне (не запоминается)
        snapshot = false, ready = null, waitTimer = 0, scope = { ...o };
    const st = el("p", { class: "export-status hint", role: "status", "aria-live": "polite" });
    const summary = el("div", { class: "aud-sum" });
    const waitBox = el("div", { class: "aud-wait", hidden: "" });
    const dl = el("button", { type: "button", class: "btn primary", disabled: "" }, icon("share"), "Скачать для аудита (.zip)");
    const radio = (name, value, checked, text, note, on) => el("label", { class: "check" },
      el("input", { type: "radio", name, value, checked: checked ? "" : null, onchange: on }), el("span", {}, el("b", {}, text), note ? el("small", { class: "hint" }, " " + note) : null));
    const prof = el("fieldset", { class: "set-group" }, el("legend", {}, "Что включить"),
      radio("aud-prof", "external", profile === "external", "Для внешнего аудита", "— без секретов; телефоны, ИНН, ФИО ИП, имена файлов заменены псевдонимами; без оригиналов и необработанных ответов ИИ",
        () => { profile = "external"; rebuild(); }),
      radio("aud-prof", "internal", profile === "internal", "Полный внутренний", "— с сохранёнными оригиналами и ответами ИИ (если включён полный журнал). Секреты не включаются никогда",
        () => { profile = "internal"; rebuild(); }));
    // история: выбранные записи или период
    let histBox = null;
    if (o.kind === "history") {
      const hist = history(), sel = new Set();
      const fmt = (x) => new Date(x).toLocaleString("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
      const periodOf = (v) => { const to = new Date(), from = new Date(to); if (v === "day") from.setHours(0, 0, 0, 0); else from.setDate(from.getDate() - Number(v)); return { from: from.toISOString(), to: to.toISOString() }; };
      const apply = (v) => {
        if (v === "sel") {
          const picked = hist.filter((h) => sel.has(h.id));
          scope = { ...o, period: null, runs: picked.filter((h) => h.run_id).map((h) => h.run_id), legacy: picked.filter((h) => !h.run_id), related: true,
            title: `История: выбрано ${picked.length}` };
        } else if (v === "all") scope = { ...o, period: { from: "0000", to: "9999" }, legacy: hist.filter((h) => !h.run_id), runs: [], title: "Весь сохранённый журнал" };
        else { const p = periodOf(v); scope = { ...o, period: p, runs: [], legacy: hist.filter((h) => !h.run_id && h.date >= p.from && h.date <= p.to),
          title: `За период: ${fmt(p.from)} — ${fmt(p.to)}` }; }
        pick.hidden = v !== "sel"; rebuild();
      };
      let cur = "sel";
      const pick = el("ul", { class: "aud-pick" }, ...hist.slice(0, 150).map((h) => el("li", {}, el("label", { class: "check" },
        el("input", { type: "checkbox", onchange: (e) => { if (e.target.checked) sel.add(h.id); else sel.delete(h.id); if (cur === "sel") apply("sel"); } }),
        el("span", {}, `${h.product} · ${fmt(h.date)}${h.run_id ? "" : " · без журнала (старая запись)"}`)))));
      histBox = el("fieldset", { class: "set-group" }, el("legend", {}, "Охват"),
        ...[["sel", "Выбранные записи"], ["day", "Сегодня"], ["7", "7 дней"], ["30", "30 дней"], ["all", "Всё сохранённое"]].map(([v, t]) =>
          radio("aud-period", v, v === "sel", t, v === "sel" ? "— отметьте ниже; прежние редакции добавятся сами" : v === "all" ? "— включая неуспешные запуски" : "— все запуски периода, включая неуспешные",
            () => { cur = v; apply(v); })), pick);
      scope = { ...o, runs: [], legacy: [], title: "История: ничего не выбрано" };
    }
    async function rebuild() {
      ready = null; dl.disabled = true; clearInterval(waitTimer);
      summary.replaceChildren(el("p", { class: "hint" }, el("span", { class: "spinner", "aria-hidden": "true" }), " Собираю архив…"));
      st.textContent = "";
      try {
        const b = await auditBuild(scope, profile, snapshot);
        ready = b;
        const m = b.built.manifest, c = b.collected;
        const red = JSON.parse(new TextDecoder().decode(b.built.files.get("redactions.json").bytes)).items;
        const excluded = red.filter((x) => x.kind !== "pseudonymized").length;
        const origins = Object.values(c.blobs).filter((x) => x.bytes && /^original/.test(x.sensitivity || "")).length;
        const dates = c.runs.map((r) => r.meta.created_at).concat(c.legacy.map((h) => h.date)).filter(Boolean).sort();
        summary.replaceChildren(
          el("ul", { class: "plain-list" },
            el("li", {}, `Позиций: ${m.counts.rows} (запусков ${m.counts.runs}${m.counts.legacy ? `, старых записей истории ${m.counts.legacy}` : ""}${c.batches.length ? `, пакетов ${c.batches.length}` : ""})`),
            el("li", {}, `Файлов в архиве: ${m.files.length + 1}, объём ${kb(b.zipBytes.length)} (без сжатия ${kb(b.built.size)})`),
            el("li", {}, `Период: ${dates.length ? `${new Date(dates[0]).toLocaleString("ru-RU")} — ${new Date(dates[dates.length - 1]).toLocaleString("ru-RU")}` : "—"}`),
            el("li", {}, `Режим: ${profile === "external" ? "для внешнего аудита (обезличено)" : "полный внутренний"}; оригиналов в архиве: ${profile === "external" ? 0 : origins}`),
            el("li", {}, `Исключено или недоступно: ${excluded}; расхождений: ${m.counts.conflicts}; ошибок: ${m.counts.errors}`),
            el("li", {}, `Полнота: ${{ complete: "полный", partial: "неполный", legacy_partial: "старые записи — неполный" }[m.completeness] || m.completeness}${m.completeness_reasons.length ? ` — ${m.completeness_reasons.slice(0, 3).join("; ")}${m.completeness_reasons.length > 3 ? "…" : ""}` : ""}`),
            c.missing.length ? el("li", {}, `Журнал не найден для ${c.missing.length} запуск(ов) — удалён по сроку хранения или записан на другом устройстве`) : null,
            el("li", {}, b.chk.ok ? `Целостность проверена: ${b.chk.files} файлов, SHA-256 и ссылки сходятся` : `Проверка целостности: ${b.chk.problems.length} проблем — ${b.chk.problems.slice(0, 2).map((p) => `${p.path}: ${p.reason}`).join("; ")}`)),
          el("p", { class: "hint" }, `Архив ${b.built.name}. SHA-256: ${b.sha.slice(0, 16)}…`));
        waitBox.hidden = !c.pending.length;
        if (c.pending.length) waitBox.replaceChildren(el("p", {}, el("b", {}, "Проверка ещё выполняется: "), c.pending.join("; ")),
          radio("aud-wait", "snap", true, "Сохранить текущий снимок", "— с точным моментом отсечения и перечнем ожидающего", () => { snapshot = true; rebuild(); }),
          radio("aud-wait", "wait", false, "Дождаться завершения", "— не дольше 90 секунд, затем снимок", () => waitFinal()));
        if (c.pending.length && !snapshot) { snapshot = true; return rebuild(); }
        dl.disabled = false;
      } catch (e) {
        if (e.empty) { summary.replaceChildren(el("p", { class: "hint" }, "Нечего выгружать: отметьте записи выше или выберите период.")); return; }
        summary.replaceChildren(el("p", { class: "hint" }, `Архив не собран: ${e.message}`));
        dbg(`Выгрузка для аудита: ${e.stack || e.message}`, "error");
      }
    }
    function waitFinal() {
      const t0 = Date.now();
      dl.disabled = true;
      summary.replaceChildren(el("p", { class: "hint" }, el("span", { class: "spinner", "aria-hidden": "true" }), " Жду завершения проверки…"));
      clearInterval(waitTimer);
      waitTimer = setInterval(async () => {
        const c = await auditCollect(scope);
        if (!c.pending.length) { clearInterval(waitTimer); snapshot = false; return rebuild(); }
        if (Date.now() - t0 > 90000) { clearInterval(waitTimer); snapshot = true; st.textContent = "Ожидание прекращено через 90 с — сохранён снимок с перечнем ожидающего."; return rebuild(); }
      }, 1500);
    }
    dl.onclick = () => {
      if (!ready) return;
      const file = new File([ready.zipBytes], ready.built.name, { type: "application/zip" });
      const out = { blob: file, name: ready.built.name, file, url: URL.createObjectURL(file) };
      auditJournalAdd(ready);
      dbg(`Выгрузка для аудита: ${ready.built.name}, ${ready.built.export_id}, SHA-256 ${ready.sha}`);
      deliver("zip", out, false, st);
    };
    d.replaceChildren(
      el("h2", { id: "aud-h" }, "Скачать для аудита"),
      el("p", { class: "hint" }, o.title || "", " Архив читается без сервера и ключей: этапы, расчёты, проверки, обращения к ИИ, реестр, расхождения и ошибки."),
      histBox, prof, waitBox, summary, st,
      el("div", { class: "actions" }, dl, el("button", { type: "button", class: "btn ghost", onclick: () => { clearInterval(waitTimer); d.close(); } }, "Закрыть")));
    d.addEventListener("close", () => clearInterval(waitTimer), { once: true });
    if (typeof d.showModal === "function") d.showModal(); else d.setAttribute("open", "");
    rebuild();
  }

  /** Переключатель «Полный журнал»: при полном журнале на сервере — отмечен, заблокирован, с пояснением. */
  function auditFullView() {
    const full = $("set-audit-full"), note = $("set-audit-full-srv");
    if (!full) return;
    const pol = store.get("auditCapturePolicy", null) === "full";
    full.checked = AUD.config.capture === "full";
    full.disabled = pol;
    if (note) note.hidden = !pol;
  }
  // ---------- настройки журнала ----------
  {
    const full = $("set-audit-full"), days = $("set-audit-days");
    if (full) {
      auditFullView();
      full.addEventListener("change", () => {
        if (store.get("auditCapturePolicy", null) === "full") return auditFullView();      // решение сервера — не меняется на устройстве
        const c = full.checked ? "full" : "basic"; store.set("auditCapture", c); AUD.setCapture(c);
        dbg(`Журнал аудита: объём записи — ${c === "full" ? "полный (с оригиналами и ответами ИИ) для следующих проверок" : "основной"}`); });
    }
    if (days) {
      days.value = String(AUD.config.retentionDays);
      days.addEventListener("change", () => { const n = Number(days.value) || 30; store.set("auditDays", n); AUD.setRetention(n); });
    }
    const hb = $("hist-audit");
    if (hb) hb.addEventListener("click", () => auditDialog({ kind: "history", title: "Выберите записи истории или период." }));
  }
// ===== 79-audit-delivery.js =====
  // ---------- автокопирование для аудита (ТЗ §12): архив — на сервер программы, оттуда — в закрытое хранилище ----------
  // Без ручного скачивания: запуск регистрируется при старте; после завершения и после каждой новой ревизии (поздний реестр,
  // сверка ИИ, правка) архив той же формы, что по кнопке «Скачать», уходит на сервер. Профиль задаёт сервер: при полном
  // журнале (BAD_AUDIT_CAPTURE=full) — «Полный» с оригиналами и ответами ИИ, и все устройства ведут полный журнал;
  // архив больше лимита сервера — запасным профилем «Для внешнего аудита».
  // Очередь на устройстве (localStorage) переживает перезагрузку и офлайн. Ключей хранилища у браузера нет.
  // Отправка не меняет статусы проверки и печати и не запускает анализ.
  const AUD_OUTBOX = "auditOutbox", AUD_SENT = "auditSent";
  // undefined — сервер ещё не ответил; null — сервера программы нет (GitHub Pages) или он не знает об автокопировании
  const auditSrv = () => (window.BAD.server ? window.BAD.server.audit_delivery || null : window.BAD.serverChecked ? null : undefined);
  const deliveryOn = () => { const a = auditSrv(); return !!(a && a.enabled); };
  const outbox = () => store.get(AUD_OUTBOX, []);
  const saveOutbox = (l) => store.set(AUD_OUTBOX, l.filter((x) => Date.now() - x.at < 7 * 864e5).slice(-300));
  let outboxTimer = 0, outboxBusy = false;
  const scheduleOutbox = (ms) => { clearTimeout(outboxTimer); outboxTimer = setTimeout(processOutbox, Math.max(50, ms)); };
  function auditQueue(kind, id, extra = {}, delay = 4000) {
    if (auditSrv() === null || (auditSrv() && !auditSrv().enabled)) return;    // сервера нет или автокопирование выключено
    const l = outbox().filter((x) => !(x.kind === kind && x.id === id));
    l.push({ kind, id, at: Date.now(), attempts: 0, next_at: Date.now() + delay, ...extra });
    saveOutbox(l);
    scheduleOutbox(delay);
  }
  async function sendAudit(x) {
    if (x.kind === "register") {
      const r = await fetch("api/audit/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(x.meta || { run_id: x.id }) });
      return { status: r.status, body: await r.json().catch(() => ({})) };
    }
    const scope = x.kind === "batch" ? { kind: "batch", batch: auditBatches()[x.id] || null, runs: [] } : { kind: "single", runs: [x.id], related: true };
    if (x.kind === "batch" && !scope.batch) return { status: 410, body: { error: "сводка пакета не сохранена" } };
    const a = auditSrv() || {}, lim = a.max_zip || 50 * 1048576;
    const profs = (Array.isArray(a.profiles) && a.profiles.length ? a.profiles : ["external"]).filter((p) => p === "internal" || p === "external");
    if (!profs.length) profs.push("external");
    let b;
    for (let i = 0; i < profs.length; i++) {
      try { b = await auditBuild(scope, profs[i], false); }
      catch (e) { return { status: e.empty ? 410 : 500, body: { error: e.message } }; }
      if (b.zipBytes.length <= lim || i === profs.length - 1) break;
      dbg(`Автокопирование для аудита: архив профиля «${profs[i]}» ${(b.zipBytes.length / 1048576).toFixed(1)} МБ больше лимита сервера ` +
        `(${Math.round(lim / 1048576)} МБ) — отправляется профилем «${profs[i + 1]}»`, "warn");
    }
    if (b.collected.pending.length) return { status: 425, body: { error: "проверка ещё выполняется — отправится окончательная ревизия" } };
    if (!b.chk.ok) return { status: 422, body: { error: "архив не прошёл проверку целостности", problems: b.chk.problems.slice(0, 5) } };
    const r = await fetch("api/audit/deliver", { method: "POST", headers: { "Content-Type": "application/zip", "X-Audit-Filename": b.built.name }, body: b.zipBytes });
    const body = await r.json().catch(() => ({}));
    if (r.status === 200 || r.status === 202) {
      auditJournalAdd(b);              // кнопка «Скачать» той же ревизии вернёт этот же архив (та же ссылка на прежний)
      const sent = store.get(AUD_SENT, {});
      for (const id of b.built.manifest.runs) sent[id] = { export_id: b.built.export_id, sha256: b.sha, at: new Date().toISOString(), state: body.state || "queued" };
      store.set(AUD_SENT, Object.fromEntries(Object.entries(sent).slice(-500)));
    }
    return { status: r.status, body, export_id: b.built.export_id };
  }
  async function processOutbox(force = false) {
    if (outboxBusy) return;
    if (auditSrv() === undefined) return scheduleOutbox(5000);            // ждём ответа сервера (/api/health)
    if (!deliveryOn()) { if (outbox().length) saveOutbox([]); return; }
    outboxBusy = true;
    try {
      for (const x of outbox()) {
        if (!force && x.next_at > Date.now()) continue;
        if (!navigator.onLine) break;
        let res;
        try { res = await sendAudit(x); } catch (e) { res = { status: 0, body: { error: e.message } }; }
        const l = outbox(), cur = l.find((y) => y.kind === x.kind && y.id === x.id && y.at === x.at);
        if (!cur) continue;                                               // за время отправки поставлена новая ревизия
        const ok = res.status === 200 || res.status === 202, final = ok || [409, 410, 413, 422, 503].includes(res.status);
        if (final) {
          saveOutbox(l.filter((y) => y !== cur));
          if (!ok) dbg(`Автокопирование для аудита: ${x.kind} ${x.id} не отправлен — ${res.body.error || res.status}`, res.status === 503 || res.status === 410 ? "info" : "warn");
          else if (x.kind !== "register") dbg(`Автокопирование для аудита: ${x.kind === "batch" ? "пакет" : "запуск"} ${x.id} → ${res.export_id} (${res.body.state || "принят"})`);
        } else {
          cur.attempts++;
          cur.next_at = Date.now() + (res.status === 425 ? 30000 : Math.min(30000 * 2 ** (cur.attempts - 1), 3600000));
          cur.last_error = res.body.error || `HTTP ${res.status}`;
          if (res.status === 425 && cur.attempts > 40) saveOutbox(l.filter((y) => y !== cur));    // так и не завершился — отправит восстановление
          else saveOutbox(l);
        }
      }
    } finally {
      outboxBusy = false;
      const l = outbox();
      if (l.length) scheduleOutbox(Math.min(...l.map((x) => x.next_at)) - Date.now());
      auditDeliveryView();
    }
  }
  AUD.listen((type, id, meta) => {          // синтетические запуски тоже уходят — в индексе они отмечены source_kind и считаются отдельно
    if (type === "start") auditQueue("register", id, { meta: { run_id: id, started_at: meta.created_at, entry: meta.entry, batch_id: meta.batch_id,
      item_id: meta.item_id, source_kind: meta.source_kind, app_version: APP_VERSION } }, 300);
    else if (type === "settle") auditQueue("run", id, {}, 8000);     // пауза: отчёты PDF/Word готовятся сразу после результата — уйдут одной выгрузкой
  });
  /** Пакет завершён: сводный архив пакета (все позиции) — после архивов позиций. */
  const auditDeliverBatch = (batchId) => auditQueue("batch", batchId, {}, 12000);
  addEventListener("online", () => { clearTimeout(outboxTimer); outboxTimer = setTimeout(() => processOutbox(true), 1000); });   // связь вернулась — не ждать паузы
  /** Полный журнал по решению сервера — на всех устройствах. Без ответа сервера (офлайн) действует последняя известная политика. */
  function applyAuditPolicy() {
    if (!window.BAD.server) return auditFullView();
    const a = window.BAD.server.audit_delivery || null, full = !!(a && a.enabled && a.capture === "full");
    const was = store.get("auditCapturePolicy", null) === "full";
    if (full) {
      if (!was) store.set("auditCapturePolicy", "full");
      if (AUD.config.capture !== "full") { AUD.setCapture("full"); dbg("Журнал аудита: сервер включил полный журнал — оригиналы и ответы ИИ записываются для всех новых проверок"); }
    } else if (was) {
      store.set("auditCapturePolicy", null);
      AUD.setCapture(store.get("auditCapture", "basic"));
      dbg(`Журнал аудита: полный журнал на сервере выключен — объём записи по настройке устройства (${AUD.config.capture === "full" ? "полный" : "основной"})`);
    }
    auditFullView();
  }
  window.BAD.auditHealth = () => { applyAuditPolicy(); scheduleOutbox(500); };   // ответ /api/health пришёл — можно отправлять

  /** Состояние автокопирования в настройках: последняя доставка, очередь сервера и устройства, ошибка, «Повторить отправку». */
  async function auditDeliveryView() {
    const box = $("set-audit-delivery");
    if (!box) return;
    const a = auditSrv();
    if (!a) { box.hidden = true; return; }
    box.hidden = false;
    const txt = $("set-audit-delivery-text"), btn = $("set-audit-retry");
    if (!a.enabled) { txt.textContent = a.problem ? `Не настроено: ${a.problem}.` : "Не настроено на сервере (нет закрытого хранилища) — архивы скачиваются вручную."; btn.hidden = true; return; }
    let s = null;
    try { const r = await fetch("api/audit/status", { cache: "no-store" }); if (r.ok) s = await r.json(); } catch { /* офлайн */ }
    const local = outbox().filter((x) => x.kind !== "register").length;
    const fmt = (x) => (x ? new Date(x).toLocaleString("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "ещё не было");
    if (!s) { txt.textContent = `Включено (${a.repo || "закрытое хранилище"}). Сервер не ответил${local ? `; ждут отправки с этого устройства: ${local}` : ""}.`; btn.hidden = !local; return; }
    const acc = { untested: "не проверен", readable: "читается", partial_access: "частично", denied: "нет доступа" }[(s.auditor_access || {}).status] || "не проверен";
    const parts = [`Включено → ${s.repo} (${s.branch}).`, `Последняя доставка: ${fmt(s.last_success_at)}.`,
      `В очереди сервера: ${s.pending}${s.counts.blocked ? `, остановлено: ${s.counts.blocked}` : ""}${s.counts.failed ? `, не принято: ${s.counts.failed}` : ""}.`,
      local ? `Ждут отправки с этого устройства: ${local}.` : "", s.last_error && (s.counts.blocked || s.counts.retry_wait || s.counts.failed) ? `Ошибка: ${s.last_error}` : "",
      `Доступ аудитора (подключение GitHub в ChatGPT): ${acc}.`];
    txt.textContent = parts.filter(Boolean).join(" ");
    btn.hidden = !(local || s.counts.blocked || s.counts.retry_wait || s.counts.failed);
  }
  {
    const btn = $("set-audit-retry");
    if (btn) btn.addEventListener("click", async () => {
      btn.disabled = true;
      try { await fetch("api/audit/retry", { method: "POST" }); } catch { /* офлайн — останется в очереди устройства */ }
      await processOutbox(true);
      btn.disabled = false;
      auditDeliveryView();
    });
    addEventListener("hashchange", () => { if (location.hash === "#settings") auditDeliveryView(); });
  }
// ===== 80-api.js =====
  // ---------- для пакетной проверки (js/batch.js) -----------------------------------------
  /** Текст этикетки → продукт и результат проверки — тем же путём, что «Ввести текст → Проверить состав» по одному. */
  async function analyzeText(text, { name, layout = false, run = null } = {}) {
    await dataReady;
    if (!engine) throw new Error("справочники не загрузились");
    const prep = BadTextPrep.stripWebNoise(text);
    if (prep.removed.length) dbg(`«${name}»: убраны блоки сайта: ${prep.removed.join(", ")}`);
    if (run) {
      const ref = run.put("sources/parser_text.txt", prep.text, { purpose: "parser_input", sensitivity: "label_content" });
      run.add("transforms", { kind: "strip_web_noise", removed_blocks: prep.removed, input_sha256: BadAudit.sha256(String(text)), output_sha256: BadAudit.sha256(prep.text), output_ref: ref });
    }
    const f = fieldsFromText(text, { layout });
    const product = productFromFields(f);
    if (run) run.add("facts", { semantic_type: "dosing", subject: "приём", raw_value: f.dose.from || null, normalized_value: { per_day: f.dose.perDay ?? null, per_unit: !!f.dose.perUnit,
      found: f.dose.found !== false }, source_type: "rules_parser", note: f.dose.note || null, assumption: f.dose.found === false ? "принят 1 приём в сутки (doseGuess)" : null, adopted: true });
    const report = analyzeAIProduct(product, null, run);
    return { product, report, perDay: product.units_per_day, perUnit: f.perUnit, doseNote: f.dose.note,
      // «приём найден» — тем же правилом, что на экране: не найден, не связан с таблицей или без частоты — не найден
      doseFound: !doseGuessOf(f), doseWhy: f.doseUnverified || f.doseMinOnly || null, removed: prep.removed };
  }
  /** Проверка СГР по реестру для продукта пакета (null — сервер не подключён). */
  const registryCheck = (product, run = null) => registryUrl()
    ? BadRegistry.check({ engine, text: product.label_text, product, fetchJson: registryFetchFor(run), latinize: BadEngine.latinize, findSgr: BadEngine.findSgr })
    : Promise.resolve(null);
  /** Анкета ИИ → продукт — тем же путём, что «Распознать → Проверить состав» при проверке по одному (без правок). */
  async function productFromAIReview(ex) {
    await dataReady;
    if (!engine) throw new Error("справочники не загрузились");
    const f = fieldsFromAI(ex);
    return { product: productFromFields(f), fields: f };
  }
  APP.openPhotoFile = (file, source) => toTool(file, source);
  APP.batch = {
    extractWithAI, productFromAI, productFromAIReview, aiCard, factsFromAI, doseGuessOf,
    analyzeProduct: async (p, ex = null, run = null) => { await dataReady; return analyzeAIProduct(p, ex, run); },
    audit: AUD, newRun, auditFile, auditText, auditRevision, readinessOf, registryAxes, auditDialog: (o) => auditDialog(o), auditOutput, auditDeliverBatch,
    ocrToText, analyzeText, registryCheck, applyRegistry, registryError, saveHistory, compSnapshot, openEntry, summaryOf, registryFact, sgrLabelFact, deliver,
    dbg, showError, el, icon, plural, dataReady, IS_IOS, STANDALONE, version: APP_VERSION, groups: GROUPS, groupOf, fixedTextFor, fixedFor,
    recogMode, hasServerVision: () => !$("recog-server-wrap").hidden, backend,
    aiKey, ownKey,
    setAiKey: (k) => { $("ai-key").value = k; store.set("aiKey", k); },
  };

  // ---------- панель журнала ------------------------------------------------------
  $("debug-copy").addEventListener("click", async () => {
    const text = LOG.join("\n");
    try { await navigator.clipboard.writeText(text); $("debug-copy").textContent = "Скопировано"; }
    catch { const r = document.createRange(); r.selectNodeContents($("debug-log")); getSelection().removeAllRanges(); getSelection().addRange(r); }
    setTimeout(() => { $("debug-copy").textContent = "Скопировать журнал"; }, 1500);
  });
  $("debug-save").addEventListener("click", () => {
    const a = el("a", { href: URL.createObjectURL(new Blob([LOG.join("\n")], { type: "text/plain" })), download: `журнал-бад-${Date.now()}.txt` });
    document.body.append(a); a.click(); a.remove();
  });
  $("debug-clear").addEventListener("click", () => { LOG.length = 0; scheduleLogRender(); });
  $("debug").addEventListener("toggle", () => { store.set("debugOpen", $("debug").open); scheduleLogRender(); });
  if (store.get("debugOpen", false) || /debug/.test(location.hash)) $("debug").open = true;

  showStep(1);

  if ("serviceWorker" in navigator && location.protocol === "https:") {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
})();
