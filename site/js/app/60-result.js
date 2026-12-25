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
