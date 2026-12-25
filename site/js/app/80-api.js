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
