/* Пакетная проверка: очередь этикеток → распознавание → проверка по нормам и реестру → сводка, Excel, архив PDF.
   Разбор загруженного — js/intake.js; распознавание и проверка — те же, что у одиночной проверки (APP.batch). */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const A = () => window.APP.batch;
  const libs = {
    fflate: () => load("js/vendor/fflate.min.js").then(() => window.fflate),
    // pdf.js 6 — модуль ES (legacy-сборка: поддерживает и старые Safari); worker и wasm — рядом в js/vendor
    pdfjs: () => (loaded.pdfjs ||= import(new URL("js/vendor/pdf.min.mjs", document.baseURI).href).then((m) => {
      m.GlobalWorkerOptions.workerSrc = new URL("js/vendor/pdf.worker.min.mjs", document.baseURI).href;
      return m;
    }, (e) => { delete loaded.pdfjs; throw new Error("Не удалось загрузить модуль чтения PDF. Проверьте интернет."); })),
  };
  const loaded = {};
  function load(src) {
    return (loaded[src] ||= new Promise((res, rej) => {
      const s = document.createElement("script"); s.src = src; s.onload = res;
      s.onerror = () => { delete loaded[src]; rej(new Error("Не удалось загрузить модуль. Проверьте интернет.")); };
      document.head.append(s);
    }));
  }

  /** Очередь: { id, name, sources, state: wait|work|done|error, status, pct, text, product, report, registry, photo } */
  let items = [], running = false, stopFlag = false, seq = 0;
  // журнал аудита: очередь — один пакет (batch_id); позиция — свой запуск (run_id) со ссылкой на пакет
  let batchId = null, batchAt = null;
  const newBatchId = () => "B" + Date.now().toString(36) + Math.floor(Math.random() * 36 ** 4).toString(36).padStart(4, "0");
  /** Манифест пакета: все позиции по исходному порядку, включая ожидающие, отменённые и ошибочные. */
  function batchManifest() {
    if (!batchId) return null;
    return { batch_id: batchId, created_at: batchAt, updated_at: new Date().toISOString(), mode: $("batch-mode").value,
      items: items.map((it, i) => ({ item_id: "I" + it.id, index: i + 1, name: it.name, state: it.state, run_id: it.run ? it.run.id : null,
        sources: it.sources.map((s) => ({ kind: s.kind, name: s.name || null, page: s.page || null, layout: !!s.layout })),
        verdict: it.report ? it.report.verdict : null, error: it.error || null, registry: it.registry ? it.registry.status : null, history_id: it.histId || null,
        check_scope: it.scope || null })) };
  }
  function saveBatchManifest() {
    const m = batchManifest();
    if (!m) return;
    try {
      const all = JSON.parse(localStorage.getItem("auditBatches") || "{}");
      all[m.batch_id] = m;
      const keep = Object.values(all).sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at))).slice(0, 30);
      localStorage.setItem("auditBatches", JSON.stringify(Object.fromEntries(keep.map((x) => [x.batch_id, x]))));
    } catch { /* хранилище переполнено — манифест останется в памяти страницы */ }
  }
  const KIND_TEXT = { critical: "Не соответствует", warning: "Требует проверки", ok: "Соответствует" };
  const kindOf = (r) => (r.counts.critical ? "critical" : r.counts.warning ? "warning" : "ok");
  const today = () => { const d = new Date(); return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((x) => String(x).padStart(2, "0")).join("-"); };

  // ---------- приём файлов --------------------------------------------------------------
  async function addFiles(fileList) {
    const files = [...fileList];
    if (!files.length) return;
    setNote(`Разбираю ${A().plural(files.length, "файл", "файла", "файлов")}…`);
    try {
      const r = await BadIntake.fromFiles(files, libs);
      addItems(r.items);
      const notes = [];
      if (r.skipped.length) notes.push(`Пропущено: ${r.skipped.slice(0, 6).join("; ")}${r.skipped.length > 6 ? ` и ещё ${r.skipped.length - 6}` : ""}.`);
      if (r.truncated) notes.push("Взяты первые 300 продуктов.");
      setNote(notes.join(" "));
      A().dbg(`Пакет: добавлено ${r.items.length} продуктов из ${files.length} файлов; пропущено ${r.skipped.length}`);
    } catch (e) {
      setNote(""); A().showError(e.message || String(e));
      A().dbg(`Пакет: не удалось разобрать файлы: ${e.stack || e.message}`, "error");
    }
  }
  function setNote(t) { $("batch-skipped").textContent = t; $("batch-skipped").hidden = !t; }
  function addItems(list) {
    if (!batchId && list.length) { batchId = newBatchId(); batchAt = new Date().toISOString(); }
    for (const it of list) items.push({ id: ++seq, name: it.name, sources: it.sources, state: "wait", status: describe(it.sources), pct: 0 });
    saveBatchManifest();
    renderAll();
    if (list.length) $("batch-queue").scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
  const describe = (src) => {
    const img = src.filter((s) => s.kind === "image").length, txt = src.length - img;
    return [img ? A().plural(img, "фото", "фото", "фото") : "", txt ? A().plural(txt, "текст", "текста", "текстов") : ""].filter(Boolean).join(" + ");
  };

  // ---------- проверка одного продукта ---------------------------------------------------
  async function processItem(it, mode) {
    it.state = "work"; it.pct = 0; it.error = null; it.ai = null; it.note = null; it.warn = null; it.edited = false; it.textCheck = false; it.sgrAI = false; renderItem(it);
    const images = it.sources.filter((s) => s.kind === "image"), textSrc = it.sources.filter((s) => s.kind === "text");
    // новый запуск на каждую обработку позиции (повтор после ошибки — новый run_id со ссылкой на прежний)
    let run = null;
    try {
      run = A().newRun({ entry: "batch", batch_id: batchId, item_id: "I" + it.id, item_index: items.indexOf(it) + 1, requested_mode: mode,
        parent_run_id: it.run ? it.run.id : null });
      if (it.run && it.run.meta.run_status === "running") it.run.finish("cancelled", { reason_code: "BATCH_RETRY" });
      it.run = run;
      for (const s of it.sources) {
        if (s.kind === "image") await A().auditFile(run, s.file, s.page ? "batch_pdf_page" : "batch_file", { source_name: s.name || null, page: s.page || null });
        else A().auditText(run, s.text, s.layout ? "batch_layout_text" : "batch_text");
      }
      saveBatchManifest();
    } catch (e) { A().dbg(`Журнал аудита: позиция «${it.name}» не записана: ${e.message}`, "warn"); }
    // текст PDF из скрытого слоя (OCR скана, текст под картинкой) — предупреждение в строке пакета и в отчёте
    const hidden = BadIntake.hiddenNote(textSrc.flatMap((s) => s.hidden || []));
    const warn = () => { it.warn = hidden || null; if (hidden) it.note = [it.note, hidden].filter(Boolean).join(" "); };
    // «ai_all» — через ИИ и фото, и тексты; «ai» — фото через ИИ, продукт только из текстов — движком без ИИ (без ключа и сети)
    if ((mode === "ai" && images.length) || mode === "ai_all") {
      // все фото и тексты продукта — одним запросом: ИИ заполняет одну анкету. Только текст — одним текстом,
      // как кнопка «Разобрать ИИ» на шаге «Текст» при проверке по одному
      try {
        const ui = { set textContent(t) { it.status = t; renderItem(it); } };
        const texts = images.length ? textSrc.map((s) => s.text) : [textSrc.map((s) => s.text).join("\n\n").replace(/\r\n?/g, "\n").trim()];
        const ex = await A().extractWithAI({ files: images.map((s) => s.file), texts,
          sides: images.length > 1 && !it.joined && !images.every((s) => s.page) ? images.map((s) => s.name) : null, run }, ui);   // фото из одной папки — стороны упаковки
        if (images.length > 1 && !it.joined && !images.every((s) => s.page)) ex.pkg = { sides: images.map((s) => s.name), photos: images.length };
        // продукт — тем же путём, что «Распознать → Проверить состав» по одному: результат позиции = результат по одному
        const { product, fields } = await A().productFromAIReview(ex);
        if (!product.ingredients.length) throw Object.assign(new Error("ИИ не нашёл состав"), { aiLog: ex.log });
        const p = fields.p;
        it.status = "Проверяю состав…"; renderItem(it);
        const report = await A().analyzeProduct(product, ex, run);
        Object.assign(it, { ai: ex, note: ex.note, text: fields.rawText, product, report, perDay: product.units_per_day, perUnit: product.amounts_per_unit, doseNote: p.basisNote, doseFound: !A().doseGuessOf(fields), doseWhy: fields.doseUnverified || fields.doseMinOnly || null,   // приём не установлен — не «найден» (ТЗ 18.12)
         
          photo: images[0] ? images[0].file : null });
        warn();
        return finishItem(it, product, report, run);
      } catch (e) {
        if (e.needKey || !e.parse) throw e;
        if (run) run.ev("ai_extract", "fallback", { reason_code: "AI_PARSE_FAILED", message: e.message, component: "batch.js" });
        A().dbg(`Пакет: «${it.name}» — ИИ не вернул анкету, распознаю старым способом`, "warn");
      }
    }
    const texts = [];
    let k = 0;
    for (const src of it.sources) {
      if (src.kind === "text") { texts.push(src.text); continue; }
      k++;
      const label = images.length > 1 ? `Распознаю фото ${k} из ${images.length}` : "Распознаю фото";
      it.status = label + "…"; renderItem(it);
      const r = await A().ocrToText(src.file, mode, { run,
        status: (t) => { it.status = `${label}: ${String(t).replace(/…$/, "").toLowerCase()}…`; renderItem(it); },
        progress: (p) => { it.pct = p; renderItem(it); },
      });
      texts.push(r.text); it.note = r.note;
    }
    it.text = texts.join("\n\n");
    // короткий текст («Состав: Магний 900 мг») — как при проверке по одному: решает разбор состава, а не длина
    if (!/\p{L}/u.test(it.text)) throw new Error("текст этикетки не найден");
    it.status = "Проверяю состав…"; renderItem(it);
    // макет PDF/Word без фото — как «Загрузить макет» по одному (название — первая строка)
    const layout = !images.length && it.sources.length > 0 && it.sources.every((x) => x.layout);
    const { product, report, perDay, perUnit, doseNote, doseFound, doseWhy, removed } = await A().analyzeText(it.text, { name: it.name, layout, run });
    it.perUnit = perUnit; it.doseNote = doseNote; it.doseFound = doseFound; it.doseWhy = doseWhy; it.removed = removed;
    if (!product.ingredients.length) throw new Error("не найден состав — откройте и проверьте текст");
    it.product = product; it.report = report; it.perDay = perDay;
    it.photo = images[0] ? images[0].file : null;
    warn();
    return finishItem(it, product, report, run);
  }
  /** Реестр СГР, история, готово — общее для ИИ и старого способа. */
  /** D17: что выполнено для позиции пакета — одинаково на экране, в таблице и в журнале аудита.
   *  Проверка текста ИИ (корректор) и сверка с СГР с помощью ИИ в пакете не выполняются — только при открытии позиции. */
  function scopeOf(it) {
    const reg = it.registry ? it.registry.status : A().backend() ? "not_requested" : "no_server";
    return { recognition: it.ai ? "ai" : it.sources.some((s) => s.kind === "image") ? "ocr" : "text", rules: "done",
      registry: reg, text_check: it.textCheck ? "done" : "not_run", sgr_ai: it.sgrAI ? "done" : "not_run" };
  }
  const BATCH_SCOPE_NOTE = "В пакете выполняются: распознавание, проверка состава и маркировки по нормам, проверка номера СГР в реестре ЕАЭС " +
    "и сверка этикетки с записью реестра по правилам. Не выполняются: проверка текста ИИ (корректор) и сверка с СГР с помощью ИИ — " +
    "откройте продукт из очереди и запустите их, как при проверке по одному.";
  const REC_TEXT = { ai: "ИИ (анкета)", ocr: "фото без ИИ", text: "текст без ИИ" };
  const REG_TEXT = { found: "выполнена", not_found: "выполнена", no_number: "выполнена (номера нет)", error: "реестр не ответил",
    manual: "не выполнялась (нет сервера)", no_server: "не выполнялась (нет сервера)", not_requested: "не выполнялась" };
  function scopeText(s) {
    if (!s) return "";
    return [`распознавание — ${REC_TEXT[s.recognition] || s.recognition}`, "нормы и маркировка — выполнены",
      `сверка с реестром СГР — ${REG_TEXT[s.registry] || s.registry}`,
      `проверка текста ИИ (корректор) — ${s.text_check === "done" ? "выполнена" : "не выполнялась"}`,
      `сверка с СГР с помощью ИИ — ${s.sgr_ai === "done" ? "выполнена" : "не выполнялась"}`].join("; ");
  }
  async function finishItem(it, product, report, run = null) {
    const rd = () => A().readinessOf(report, aiDoubtsOf(it), it.doseFound === false);
    // ревизия ядра — предварительная, пока ждём реестр; итог журнала ИИ — ниже, после реестра
    if (run) A().auditRevision(run, "core", { report: JSON.parse(JSON.stringify(report)), readiness: rd(), pending: A().backend() ? ["registry"] : [], registry: A().registryAxes(null) });
    if (A().backend()) {
      it.status = "Проверяю СГР в реестре…"; renderItem(it);
      const sp = run && run.span("registry", { component: "registry.js" });
      if (run) for (const n of BadEngine.findSgr(product.label_text)) run.add("registry_numbers", { raw: n.raw, normalized: n.raw.replace(/\s+/g, "").toUpperCase(), origin: "label_text" });
      try {
        const reg = await A().registryCheck(product, run);
        if (reg) { A().applyRegistry(report, reg); it.registry = { report, ...reg }; }
        if (run) {
          const ref = run.put(`registry/result-${(run.meta.nRev || 0) + 1}.json`, reg ? { status: reg.status, number: reg.number || null, axes: A().registryAxes(reg), record: reg.record || null,
            labelDiff: reg.labelDiff || null, findings: reg.findings } : { status: "not_requested" }, { purpose: "registry_result", sensitivity: "public_registry" });
          sp.end("completed", { output_refs: [ref], reason_code: reg ? reg.status : "NO_RESULT" });
          A().auditRevision(run, "registry", { report, readiness: rd(), registry: A().registryAxes(reg) });
          run.route("registry");
        }
      } catch (e) {
        // реестр не ответил — замечание в отчёт: итог «требует проверки», а не «соответствует»
        it.registry = { report, status: "error", error: e.message }; A().applyRegistry(report, A().registryError(e.message));
        A().dbg(`Пакет: реестр для «${it.name}»: ${e.message}`, "warn");
        if (run) {
          sp.end("failed", { reason_code: "REGISTRY_ERROR", message: e.message });
          run.error({ code: "REGISTRY_ERROR", stage: "registry", message: e.message });
          run.conflict({ type: "REGISTRY_STATE", stage: "registry", left_ref: run.ref("registry_numbers.jsonl"), right_ref: null, expected_relation: "registry_answered",
            observed: `реестр не ответил: ${e.message}`, status: "insufficient_data", impact: { numeric: "none", verdict: "needs_review", readiness: "not_ready", wording: "sgr_registry_error" },
            context: "сервис недоступен — найденность документа, его действие и соответствие этикетки неизвестны", evidence_refs: [run.ref("registry_requests.jsonl")] });
          A().auditRevision(run, "registry_error", { report, readiness: rd(), registry: A().registryAxes(it.registry) });
        }
      }
    } else {
      const n = BadEngine.findSgr(product.label_text)[0];
      it.registry = n ? { report, status: "manual", number: n.raw } : null;
      if (run) run.ev("registry", "unavailable", { reason_code: "NO_SERVER", message: "сервер программы не подключён — реестр не запрашивался" });
    }
    // итог в журнале ИИ — после реестра: замечания реестра меняют итог, журнал должен совпадать с отчётом
    if (it.ai) it.ai.log.final = { verdict: report.verdict, counts: report.counts, registry: it.registry ? it.registry.status : null,
      findings: report.findings.filter((f) => f.level !== "ok").map((f) => `${f.level} ${f.code}: ${f.message}`) };
    if ($("batch-history").checked) it.histId = A().saveHistory(product, report, it.photo, run, { doubts: aiDoubtsOf(it), doseGuess: it.doseFound === false, ai: !!it.ai });
    it.scope = scopeOf(it);
    if (run) {
      run.set({ check_scope: it.scope });
      if (run.meta.revision_id) run.set({ final_verdict: report.verdict, final_counts: report.counts });
      run.finish(it.registry && it.registry.status === "error" ? "partial" : "succeeded", it.registry && it.registry.status === "error" ? { reason_code: "REGISTRY_ERROR" } : {});
    }
    it.state = "done"; it.status = ""; renderItem(it);
    saveBatchManifest();
  }

  async function start() {
    if (running) return;
    const todo = items.filter((i) => i.state === "wait" || i.state === "error");
    if (!todo.length) return;
    const mode = $("batch-mode").value;
    const needOcr = todo.some((i) => i.sources.some((s) => s.kind === "image"));
    const needKey = mode === "ai_all" ? todo.length > 0 : needOcr && mode === "ai";
    if (needKey && !A().aiKey()) {
      $("batch-key-wrap").hidden = false; $("batch-key").focus();
      A().showError("Вставьте ключ OpenRouter."); return;
    }
    A().showError("");
    running = true; stopFlag = false; setRunning(true); renderAll();
    const t0 = performance.now();
    A().dbg(`=== Пакет: ${todo.length} продуктов, распознавание: ${mode} ===`);
    // фото через ИИ — по два одновременно
    const pool = 2;
    const queue = [...todo];
    const worker = async () => {
      while (queue.length && !stopFlag) {
        const it = queue.shift();
        // убрали из очереди или уже проверили, открыв вручную, — не распознавать (и не платить за ИИ) ещё раз
        if (!items.includes(it) || (it.state !== "wait" && it.state !== "error")) continue;
        try { await processItem(it, mode); }
        catch (e) {
          it.state = "error"; it.error = e.message || String(e); it.status = ""; renderItem(it);
          if (it.run && it.run.meta.run_status === "running") {
            it.run.error({ code: e.needKey ? "NEED_KEY" : "ITEM_FAILED", stage: "batch_item", message: it.error });
            it.run.finish("failed", { reason_code: e.needKey ? "NEED_KEY" : "ITEM_FAILED" });
          }
          saveBatchManifest();
          A().dbg(`Пакет: «${it.name}» — ошибка: ${e.stack || e.message}`, "error");
          if (e.needKey) { stopFlag = true; A().showError(e.message); }
        }
        renderStats();
      }
    };
    await Promise.all(Array.from({ length: Math.min(pool, todo.length) }, worker));
    for (const it of queue) if (it.state === "work") { it.state = "wait"; renderItem(it); }
    // остановлено: незавершённые позиции — «отменено», запуски закрываются со статусом cancelled
    for (const it of items) if (it.run && it.run.meta.run_status === "running" && it.state !== "work") it.run.finish("cancelled", { reason_code: stopFlag ? "USER_STOP" : "NOT_FINISHED" });
    saveBatchManifest();
    // автокопирование для аудита (§12): манифест пакета уходит на сервер после завершения прогона
    if (batchId && A().auditDeliverBatch) A().auditDeliverBatch(batchId);
    running = false; setRunning(false);
    A().dbg(`Пакет завершён за ${Math.round((performance.now() - t0) / 1000)} с`);
    renderAll();
  }
  function setRunning(on) {
    $("batch-start").hidden = on; $("batch-stop").hidden = !on; $("batch-clear").disabled = on;
    $("batch-files").disabled = on; $("batch-progress").hidden = !on;
  }

  // ---------- отображение -----------------------------------------------------------------
  const thumbs = new WeakMap();
  function thumbFor(it) {
    const img = it.sources.find((s) => s.kind === "image");
    if (!img) return null;
    if (!thumbs.has(img.file)) thumbs.set(img.file, URL.createObjectURL(img.file));
    return thumbs.get(img.file);
  }
  function itemNode(it) {
    const { el, icon, plural } = A();
    const t = thumbFor(it);
    const lead = t ? el("span", { class: "hist-thumb" }, el("img", { src: t, alt: "" }), it.report ? icon(kindOf(it.report)) : null)
      : it.report ? icon(kindOf(it.report)) : el("span", { class: "b-doc", "aria-hidden": "true" }, "Т");
    let sub;
    if (it.state === "done") {
      const c = it.report.counts, over = it.report.nutrients.filter((n) => BadEngine.overState(n) === "over");
      sub = [KIND_TEXT[kindOf(it.report)].toLowerCase(),
        c.critical ? plural(c.critical, "нарушение", "нарушения", "нарушений") : "",
        c.warning ? plural(c.warning, "замечание", "замечания", "замечаний") : "",
        over.length ? `превышено: ${over.map((n) => `${n.name} ${BadEngine.times(n.ratio_upper_min ?? n.ratio_upper)}`).join(", ")}` : "",
        it.registry && it.registry.status === "error" ? "реестр не ответил — СГР не проверен" : "",
        it.warn ? "текст PDF из скрытого слоя — сверьте с изображением" : "",
        // D17: в пакете не выполнялись корректор и сверка с СГР моделью — итог не полный
        it.scope ? [[it.scope.text_check, "без проверки текста ИИ"], [it.scope.sgr_ai, "без сверки с СГР ИИ"]].filter(([s]) => s !== "done").map(([, t]) => t)
          .join(" и ").replace(" и без сверки", " и сверки") : "",
        // режим приёма не найден или взят наибольший из нескольких — пересчёт на сутки надо проверить
        it.doseFound === false ? (it.doseWhy ? `приём не установлен: ${it.doseWhy}` : "режим приёма не найден — принят 1 приём в сутки, проверьте") : /наибольш|предел/.test(it.doseNote || "") ? `приём: ${it.doseNote}` : ""].filter(Boolean).join(" · ");
    } else if (it.state === "error") sub = `Ошибка: ${it.error}`;
    else sub = it.status;
    const li = el("li", { class: `b-item b-${it.state}${it.report ? " k-" + kindOf(it.report) : ""}`, "data-id": it.id },
      el("button", { type: "button", class: "hist-open", disabled: it.state === "work" ? "" : null, onclick: () => openItem(it),
        "aria-label": `${it.name}: ${sub}` }, lead,
        el("span", { class: "hist-text" }, el("b", {}, it.report ? it.product.name !== "Без названия" ? it.product.name : it.name : it.name),
          el("small", {}, sub)),
        it.state === "work" ? el("span", { class: "spinner", "aria-hidden": "true" }) : null),
      it.state === "work" || running || items.indexOf(it) === 0 ? null : el("button", { type: "button", class: "b-join", title: "Объединить с предыдущим",
        "aria-label": `Объединить «${it.name}» с предыдущим продуктом (несколько скриншотов одного товара)`, onclick: () => joinPrev(it) }),
      it.state === "work" ? null : el("button", { type: "button", class: "hist-del", title: "Убрать", "aria-label": `Убрать «${it.name}» из очереди`,
        onclick: () => { items = items.filter((x) => x !== it); renderAll(); } }, "×"));
    if (it.state === "work" && it.pct) li.style.setProperty("--pct", it.pct + "%");
    return li;
  }
  /** Несколько скриншотов одного товара → один продукт: источники объединяются, проверка — заново. */
  function joinPrev(it) {
    const i = items.indexOf(it);
    if (i < 1 || running) return;
    const prev = items[i - 1];
    prev.sources = [...prev.sources, ...it.sources];
    Object.assign(prev, { state: "wait", status: describe(prev.sources), text: null, report: null, product: null, registry: null, error: null, pct: 0,
      joined: true });                             // склеенные скриншоты карточки товара — не стороны упаковки
    items.splice(i, 1);
    A().dbg(`Пакет: «${it.name}» объединён с «${prev.name}» (${prev.sources.length} источника)`);
    renderAll();
  }
  function renderItem(it) {
    const old = $("batch-list").querySelector(`[data-id="${it.id}"]`);
    if (old) old.replaceWith(itemNode(it)); else if (items.includes(it)) $("batch-list").append(itemNode(it));
    renderStats();
  }
  function renderAll() {
    $("batch-queue").hidden = !items.length;
    $("batch-list").replaceChildren(...items.map(itemNode));
    renderStats(); renderResult();
  }
  function renderStats() {
    const n = items.length, done = items.filter((i) => i.state === "done").length, err = items.filter((i) => i.state === "error").length;
    const left = items.filter((i) => i.state === "wait" || i.state === "error").length;
    $("batch-title").textContent = `Очередь: ${A().plural(n, "продукт", "продукта", "продуктов")}`;
    $("batch-stats").textContent = running ? `Готово ${done} из ${n}${err ? `, ошибок ${err}` : ""}` : done ? `Проверено ${done} из ${n}${err ? `, ошибок ${err}` : ""}` : "";
    $("batch-progress").firstElementChild.style.width = n ? `${Math.round((100 * (done + err)) / n)}%` : "0";
    const imgs = items.filter((i) => i.state === "wait" || i.state === "error").reduce((s, i) => s + i.sources.filter((x) => x.kind === "image").length, 0);
    $("batch-start").textContent = left ? `Проверить ${left === n ? "все" : "оставшиеся"} (${left})` : "Всё проверено";
    $("batch-start").disabled = !left;
    const m = $("batch-mode").value, aiItems = m === "ai_all" ? items.filter((i) => i.state !== "done").length : 0;
    $("batch-start").title = m === "ai_all" && aiItems ? `≈ ${A().plural(aiItems, "запрос", "запроса", "запросов")} к ИИ × $0,01–0,03 в OpenRouter`
      : imgs && m === "ai" ? `≈ ${A().plural(imgs, "фото", "фото", "фото")} × $0,01–0,03 в OpenRouter` : "";
    if (!running) renderResult();
  }
  function renderResult() {
    const done = items.filter((i) => i.state === "done");
    $("batch-result").hidden = !done.length;
    if (!done.length) return;
    const { el, plural } = A();
    const by = (k) => done.filter((i) => kindOf(i.report) === k).length;
    const err = items.filter((i) => i.state === "error").length;
    const tile = (cls, n, label) => el("div", { class: "b-tile " + cls }, el("b", {}, String(n)), el("span", {}, label));
    $("batch-tiles").replaceChildren(
      tile("t-critical", by("critical"), "не соответствуют"), tile("t-warning", by("warning"), "требуют проверки"),
      tile("t-ok", by("ok"), "соответствуют"), ...(err ? [tile("t-err", err, plural(err, "ошибка", "ошибки", "ошибок"))] : []));
  }

  /** Открыть продукт в мастере: текст, фото и результат; после правки — обновить строку пакета. */
  function openItem(it) {
    if (it.state === "work") return;
    const text = it.text || it.sources.filter((s) => s.kind === "text").map((s) => s.text).join("\n\n");
    const photo = it.sources.find((s) => s.kind === "image");
    if (!text && photo) {   // ещё не распознано — открыть фото на шаге «Распознать»
      location.hash = "#check"; window.APP.openPhotoFile(photo.file, "пакет"); return;
    }
    A().openEntry({ ai: it.ai, text, name: it.report ? it.product.name : it.name, perDay: it.perDay, perUnit: it.perUnit, note: `Из пакетной проверки: ${it.name}.${it.warn ? " " + it.warn : ""}`,
      photoFile: photo ? photo.file : null, historyId: it.histId, run: it.run || null,
      // правки прошлого открытия (состав, текст) — на месте, а не первый ответ ИИ
      ...(it.edited && it.product ? { edited: true, comp: A().compSnapshot(it.product) } : {}),
      // режим приёма позиции — как в строке пакета и XLSX (не «подтверждён» только потому, что число передано)
      dose: it.product ? { guess: it.doseFound === false, unverified: it.product.dose_unverified || null, minOnly: it.product.dose_min_only || null,
        regimens: it.product.regimens || null, perDayMin: it.product.units_per_day_min ?? null, confirmed: !!it.product.dose_confirmed } : null,
      // строка пакета, XLSX и архив — по тому же, что на экране: приём, сомнения ИИ, реестр, что выполнено
      onRun: (report, product, reg, ctx = {}) => {
        const sig = (p) => JSON.stringify([A().compSnapshot(p), p.label_text]);
        if (!it.product || sig(it.product) !== sig(product)) it.edited = true;
        if (it.perDay !== product.units_per_day) it.doseNote = "";
        Object.assign(it, { report, product, text: product.label_text, perDay: product.units_per_day, perUnit: product.amounts_per_unit,
          doseFound: !ctx.doseGuess, doseWhy: ctx.doseWhy || null, ai: ctx.ai || null, histId: ctx.historyId || it.histId,
          registry: reg || { report, status: "not_requested" }, textCheck: !!ctx.textCheck, sgrAI: !!ctx.sgrAI, state: "done", error: null });
        it.scope = scopeOf(it);
        renderItem(it); saveBatchManifest();
      } });
  }

  // ---------- выгрузка: Excel и архив PDF ---------------------------------------------------
  const levelName = { critical: "Нарушение", warning: "Замечание", info: "Справочно", ok: "В норме" };
  function regText(it) {
    const st = it.registry;
    if (!st || st.status === "no_number") {
      const cands = st && st.candidates && st.candidates.length ? `; по названию в реестре: ${st.candidates.map((c) => c.data.NUMB_DOC).join(", ")}` : "";
      return ["", `номер СГР на этикетке не найден${cands}`];
    }
    if (st.status === "found") { const d = st.record.data; return [d.NUMB_DOC, (d.STATUS && d.STATUS.name) || "статус не указан"]; }
    if (st.status === "not_found") return [st.number, "не найдено в реестре"];
    if (st.status === "manual") return [st.number, "не проверялось (нет сервера)"];
    if (st.status === "error") return [st.number || "", "реестр не ответил"];
    return [BadEngine.findSgr(it.product.label_text)[0]?.raw || "", ""];
  }
  const aiDoubtsOf = (it) => (it.ai ? [...new Set((it.ai.checks || []).filter((c) => c.level === "warning")
    .map((c) => c.message.replace(/^ИИ сомневается:\s*/, "").replace(/\.+$/, "")))] : []);
  /** Что осталось до печати — как в отчёте PDF (реестр не ответил, режим приёма не найден, сомнения ИИ…). */
  const readiness = (it) => BadExport.printReadiness(it.report, { doubts: aiDoubtsOf(it), doseGuess: it.doseFound === false }).status;
  function buildXlsx(fflate) {
    const done = items.filter((i) => i.state === "done"), groupName = Object.fromEntries(A().groups.map(([k, t]) => [k, t]));
    const files = (it) => [...new Set(it.sources.map((s) => s.name))].join(", ");
    const summary = done.map((it, n) => {
      const r = it.report, k = kindOf(r), [num, regStatus] = regText(it);
      const over = r.nutrients.filter((x) => BadEngine.overState(x)).map((x) => `${x.name}: ${BadEngine.doseText(x)} — ВДУ ${BadEngine.overText(x)}`);
      const prohibited = r.findings.filter((f) => /^prohibited/.test(f.code)).map((f) => f.ingredient || f.message.split(" — ")[0]);
      const crit = r.findings.filter((f) => f.level === "critical").map((f) => "• " + f.message);
      return [n + 1, it.product.name !== "Без названия" ? it.product.name : it.name, files(it), { v: KIND_TEXT[k], fill: k },
        r.counts.critical || 0, r.counts.warning || 0, over.join("\n"), prohibited.join("\n"), num, regStatus, crit.join("\n"), it.perDay,
        it.ai ? it.ai.checks.filter((c) => c.level === "warning").map((c) => "• " + c.message).join("\n") || "—" : "ИИ не применялся",
        readiness(it), scopeText(it.scope || scopeOf(it))];
    });
    // таблица — тоже предварительный отчёт: пометка «не разрешение на печать» дословно, как в PDF и на экране
    if (summary.length) summary.push([], [null, "Важно", null, null, null, null, null, null, null, null, null, null, null, BadExport.PRINT_NOTE]);
    // в пакете не выполняются проверка текста ИИ и сверка с СГР с помощью ИИ — сказать прямо, чтобы итог не выглядел полным
    if (summary.length) summary.push([null, "Состав проверки", null, null, null, null, null, null, null, null, null, null, null, BATCH_SCOPE_NOTE]);
    // по каким редакциям нормативных документов сделаны выводы (ТЗ .20)
    if (summary.length && BadExport.editions().length) summary.push([null, "Редакции норм", null, null, null, null, null, null, null, null, null, null, null,
      `${BadExport.EDITIONS_TITLE}: ${BadExport.editions().join("; ")}.`]);
    const findings = [];
    done.forEach((it) => it.report.findings.filter((f) => f.level !== "ok").forEach((f) => findings.push([
      it.product.name !== "Без названия" ? it.product.name : it.name, { v: levelName[f.level], fill: f.level === "info" ? null : f.level },
      f.level === "info" ? "Справочно" : groupName[A().groupOf(f)] || "", f.message, f.basis || ""])));
    const doses = [];
    done.forEach((it) => it.report.nutrients.forEach((x) => doses.push([
      it.product.name !== "Без названия" ? it.product.name : it.name, x.name, x.ingredient,
      +(x.daily_min ?? x.daily_amount).toPrecision(4), +x.daily_amount.toPrecision(4), x.unit,
      x.adequate_max ? BadEngine.adequateText(x) : x.adequate ?? "", x.upper == null ? "" : x.upper_min ? BadEngine.limitText(x) : x.upper, x.upper ? BadEngine.pctText(x) : "",
      BadEngine.overState(x) ? { v: BadEngine.overText(x), fill: BadEngine.overState(x) === "over" ? "critical" : "warning" }
        : x.upper ? "в норме" : "ВДУ не установлен"])));
    // проверка этикетки: ошибки, рекомендации и «проверить вручную» — с готовыми исправлениями
    const LC_RES = { fail: "Замечание", advice: "Рекомендация", info: "Справочно", manual: "Нужно уточнить" };
    const labelRows = [];
    done.forEach((it) => (it.report.label_checks || []).filter((x) => LC_RES[x.status]).forEach((x) => labelRows.push([
      it.product.name !== "Без названия" ? it.product.name : it.name, x.title,
      { v: LC_RES[x.status], fill: x.status === "fail" ? "warning" : null }, x.message, x.fix || "", x.basis + (x.verify ? " (уточняется)" : ""), x.liability || ""])));
    // в сводку не попавшие: с ошибкой и ещё не проверенные (очередь остановлена) — чтобы выгрузка не выглядела полной
    const errors = items.filter((i) => i.state !== "done").map((it) => [it.name, files(it), it.state === "error" ? it.error : "ещё не проверено"]);
    const sheets = [
      { name: "Сводка", rows: summary, columns: [{ title: "№", width: 5, num: true }, { title: "Продукт", width: 28, wrap: true }, { title: "Файлы", width: 24, wrap: true },
        { title: "Итог", width: 18 }, { title: "Нарушений", width: 11, num: true }, { title: "Замечаний", width: 11, num: true },
        { title: "Превышение норм", width: 42, wrap: true }, { title: "Запрещённые компоненты", width: 28, wrap: true },
        { title: "СГР", width: 30 }, { title: "Статус в реестре ЕАЭС", width: 24, wrap: true }, { title: "Нарушения", width: 70, wrap: true },
        { title: "Приёмов в сутки", width: 10, num: true }, { title: "Проверьте (ответ ИИ)", width: 60, wrap: true },
        { title: "Готовность к печати (не разрешение на печать)", width: 60, wrap: true }, { title: "Состав проверки", width: 60, wrap: true }] },
      { name: "Замечания", rows: findings, columns: [{ title: "Продукт", width: 28, wrap: true }, { title: "Уровень", width: 14 },
        { title: "Раздел", width: 24, wrap: true }, { title: "Замечание", width: 80, wrap: true }, { title: "Основание", width: 50, wrap: true }] },
      { name: "Дозы", rows: doses, columns: [{ title: "Продукт", width: 28, wrap: true }, { title: "Вещество", width: 22 }, { title: "Компонент на этикетке", width: 30, wrap: true },
        { title: "В сутки, от", width: 10, num: true }, { title: "В сутки, до", width: 10, num: true }, { title: "Ед.", width: 7 },
        { title: "АУП", width: 9, num: true }, { title: "ВДУ", width: 9, num: true },
        { title: "% ВДУ", width: 9 }, { title: "Оценка", width: 30, wrap: true }] },
      { name: "Этикетка", rows: labelRows, columns: [{ title: "Продукт", width: 28, wrap: true }, { title: "Требование", width: 34, wrap: true },
        { title: "Оценка", width: 16 }, { title: "Комментарий", width: 60, wrap: true }, { title: "Как исправить", width: 60, wrap: true }, { title: "Основание", width: 44, wrap: true }, { title: "Ответственность", width: 44, wrap: true }] },
    ];
    if (errors.length) sheets.push({ name: "Не проверены", rows: errors, columns: [{ title: "Продукт", width: 28 }, { title: "Файлы", width: 30, wrap: true }, { title: "Причина", width: 60, wrap: true }] });
    return BadXlsx.build(sheets, fflate);
  }
  const ready = {};
  async function exportBatch(kind) {
    const st = $("batch-export-status"), done = items.filter((i) => i.state === "done");
    if (!done.length) return;
    const btns = [$("batch-xlsx"), $("batch-zip")];
    btns.forEach((b) => (b.disabled = true));
    try {
      const fflate = await libs.fflate();
      let bytes, name, type;
      if (kind === "xlsx") {
        st.textContent = "Готовлю таблицу…";
        bytes = buildXlsx(fflate); name = `Пакетная проверка БАД - ${today()}.xlsx`;
        type = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
      } else {
        const files = {}, used = new Set();
        for (const [n, it] of done.entries()) {
          st.textContent = `Готовлю отчёты PDF: ${n + 1} из ${done.length}…`;
          const meta = { product: it.product.name !== "Без названия" ? it.product.name : it.name, summary: A().summaryOf(it.report) + ".",
            source: it.note || "Пакетная проверка", version: A().version, registry: A().registryFact(it.registry), sgrLabel: A().sgrLabelFact(it.registry),
            perDay: it.perDay, perUnit: it.perUnit !== false, groups: A().groups, groupOf: A().groupOf, fixed: A().fixedFor(it.report, it.product),
            doubts: aiDoubtsOf(it), doseGuess: it.doseFound === false };
          const { blob, name: fn } = await BadExport.toPdf(it.report, meta);
          let file = `${String(n + 1).padStart(3, "0")} ${fn.replace(/^Отчёт БАД - /, "")}`;
          while (used.has(file)) file = file.replace(/\.pdf$/, " (2).pdf");
          used.add(file); files[file] = new Uint8Array(await blob.arrayBuffer());
        }
        files["Сводка.xlsx"] = buildXlsx(fflate);
        // журнал ИИ — полный ответ модели и текст этикетки: для разбора ошибок, а не для передачи наружу — только по выбору
        if ($("batch-ailogs").checked)
          done.forEach((it, n) => { if (it.ai) files[`журналы ИИ/${String(n + 1).padStart(3, "0")} ${it.name.replace(/[\\/:*?"<>|«»]/g, " ").trim()}.json`] = fflate.strToU8(JSON.stringify(it.ai.log, null, 1)); });
        bytes = fflate.zipSync(files, { level: 0 }); name = `Отчёты БАД - ${today()}.zip`; type = "application/zip";
      }
      const file = new File([bytes], name, { type });
      const out = { file, name, url: URL.createObjectURL(file) };
      A().dbg(`Пакет: ${name}, ${(bytes.length / 1024).toFixed(0)} КБ`);
      if (A().IS_IOS || A().STANDALONE) {
        st.replaceChildren(document.createTextNode("Файл готов. "), A().el("button", { type: "button", class: "btn primary small",
          onclick: () => A().deliver(kind, out, false, st) }, kind === "xlsx" ? "Сохранить таблицу" : "Сохранить архив"));
        st.querySelector("button").focus();
      } else A().deliver(kind, out, false, st);
    } catch (e) {
      st.textContent = ""; A().showError(e.message || String(e));
      A().dbg(`Пакет: выгрузка не удалась: ${e.stack || e.message}`, "error");
    } finally { btns.forEach((b) => (b.disabled = false)); }
  }

  // ---------- события ----------------------------------------------------------------------
  function init() {
    // папку можно выбрать только на компьютере (на iPhone и iPad выбора папок нет)
    if (!("webkitdirectory" in document.createElement("input")) || A().IS_IOS || /Android/i.test(navigator.userAgent)) { $("batch-folder-label").hidden = true; $("batch-folder").hidden = true; }   // без кнопки поле не нужно (и без подписи)
    $("batch-files").addEventListener("change", (e) => { addFiles(e.target.files); e.target.value = ""; });
    $("batch-folder").addEventListener("change", (e) => { addFiles(e.target.files); e.target.value = ""; });
    const dz = $("batch-drop");
    for (const ev of ["dragenter", "dragover"]) dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add("over"); });
    for (const ev of ["dragleave", "drop"]) dz.addEventListener(ev, () => dz.classList.remove("over"));
    dz.addEventListener("drop", async (e) => {
      e.preventDefault();
      const files = await droppedFiles(e.dataTransfer);
      addFiles(files);
    });
    document.addEventListener("paste", (e) => {
      if (window.APP.view !== "batch" || e.target === $("batch-text")) return;
      const files = [...(e.clipboardData?.files || [])];
      if (files.length) { e.preventDefault(); addFiles(files); }
    });
    $("batch-text-add").addEventListener("click", () => {
      const list = BadIntake.fromText($("batch-text").value);
      if (!list.length) { A().showError("Вставьте хотя бы один состав (несколько — разделите строкой «---»)"); return; }
      A().showError(""); addItems(list); $("batch-text").value = "";
    });
    $("batch-start").addEventListener("click", start);
    $("batch-stop").addEventListener("click", () => { stopFlag = true; $("batch-stop").textContent = "Останавливаю…"; setTimeout(() => { $("batch-stop").textContent = "Остановить"; }, 4000); });
    $("batch-clear").addEventListener("click", () => {
      if (items.length && !confirm("Очистить очередь и результаты пакетной проверки? Сохранённое в истории останется.")) return;
      saveBatchManifest();
      items = []; batchId = null; batchAt = null; renderAll();
    });
    $("batch-mode").addEventListener("change", () => { try { localStorage.setItem("batchMode", $("batch-mode").value); } catch { /* приватный режим */ } syncKeyField(); renderStats(); });
    $("batch-key").addEventListener("change", () => A().setAiKey($("batch-key").value.trim()));
    $("batch-xlsx").addEventListener("click", () => exportBatch("xlsx"));
    $("batch-zip").addEventListener("click", () => exportBatch("zip"));
    // весь пакет для аудита: все позиции по исходному порядку, включая ожидающие и ошибочные (даже без успешных)
    const auditBatch = () => { saveBatchManifest(); const m = batchManifest();
      if (!m) { A().showError("Очередь пуста — выгружать нечего."); return; }
      A().auditDialog({ kind: "batch", batch: m, runs: [], title: `Пакетная проверка: ${A().plural(m.items.length, "позиция", "позиции", "позиций")}.` }); };
    $("batch-audit").addEventListener("click", auditBatch);
    $("batch-audit2").addEventListener("click", auditBatch);
  }
  function syncKeyField() { $("batch-key-wrap").hidden = !(/^ai/.test($("batch-mode").value) && !A().aiKey()); }
  /** Перетаскивание: файлы и папки целиком (с путями «папка/файл», как при выборе папки). */
  async function droppedFiles(dt) {
    const entries = [...(dt.items || [])].map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
    if (!entries.length || !entries.some((e) => e.isDirectory)) return [...dt.files];
    const out = [];
    const walk = async (entry, path) => {
      if (entry.isFile) {
        const f = await new Promise((res, rej) => entry.file(res, rej));
        if (path.includes("/")) Object.defineProperty(f, "webkitRelativePath", { value: path });
        out.push(f);
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        let batch;
        do {
          batch = await new Promise((res, rej) => reader.readEntries(res, rej));
          for (const e of batch) await walk(e, `${path}/${e.name}`);
        } while (batch.length);
      }
    };
    for (const e of entries) await walk(e, e.name);
    return out;
  }

  window.BadBatch = {
    onShow() {
      const a = A();
      $("batch-mode").querySelector('[value="server"]').hidden = !a.hasServerVision();
      if (!running && !items.length) {
        let saved = null;
        try { saved = localStorage.getItem("batchMode"); } catch { /* приватный режим */ }
        $("batch-mode").value = saved === "ai_all" || saved === "ai" ? saved : a.recogMode() === "server" && a.hasServerVision() ? "server" : "ai";
      }
      if (!$("batch-key").value) $("batch-key").value = a.ownKey();
      syncKeyField(); renderAll();
    },
    _items: () => items,
    libs,                                     // PDF и Word — для загрузки макета в обычной проверке
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
