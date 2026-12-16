  // ---------- для пакетной проверки (js/batch.js) -----------------------------------------
  /** Текст этикетки → продукт и результат проверки — тем же путём, что «Ввести текст → Проверить состав» по одному. */
  async function analyzeText(text, { name, layout = false } = {}) {
    await dataReady;
    if (!engine) throw new Error("справочники не загрузились");
    const prep = BadTextPrep.stripWebNoise(text);
    if (prep.removed.length) dbg(`«${name}»: убраны блоки сайта: ${prep.removed.join(", ")}`);
    const f = fieldsFromText(text, { layout });
    const product = productFromFields(f);
    return { product, report: engine.analyze(product), perDay: product.units_per_day, perUnit: f.perUnit, doseNote: f.dose.note,
      doseFound: f.dose.found !== false, removed: prep.removed };
  }
  /** Проверка СГР по реестру для продукта пакета (null — сервер не подключён). */
  const registryCheck = (product) => registryUrl()
    ? BadRegistry.check({ engine, text: product.label_text, product, fetchJson: registryFetch, latinize: BadEngine.latinize, findSgr: BadEngine.findSgr })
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
    extractWithAI, productFromAI, productFromAIReview, aiCard, factsFromAI,
    analyzeProduct: async (p, ex = null) => { await dataReady; return analyzeAIProduct(p, ex); },
    ocrToText, analyzeText, registryCheck, applyRegistry, registryError, saveHistory, openEntry, summaryOf, registryFact, sgrLabelFact, deliver,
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
