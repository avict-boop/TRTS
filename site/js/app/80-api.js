  // ---------- для пакетной проверки (js/batch.js) -----------------------------------------
  /** Текст этикетки → продукт и результат проверки (название — из «…» на этикетке или имени файла). */
  async function analyzeText(text, { name } = {}) {
    await dataReady;
    if (!engine) throw new Error("справочники не загрузились");
    const prep = BadTextPrep.stripWebNoise(text);
    if (prep.removed.length) { dbg(`«${name}»: убраны блоки сайта: ${prep.removed.join(", ")}`); text = prep.text; }
    const d = BadTextPrep.dosing(text), perDay = d.perDay;
    const product = engine.productFromText(text, { units_per_day: perDay, amounts_per_unit: d.perUnit, label_text: text });
    const nm = /«\s*([^»\n]{2,60}?)\s*»/.exec(text);
    product.name = nm ? `«${nm[1]}»` : name || "Без названия";
    return { product, report: engine.analyze(product), perDay, perUnit: d.perUnit, doseNote: d.note, removed: prep.removed };
  }
  /** Проверка СГР по реестру для продукта пакета (null — сервер не подключён). */
  const registryCheck = (product) => registryUrl()
    ? BadRegistry.check({ engine, text: product.label_text, product, fetchJson: registryFetch, latinize: BadEngine.latinize, findSgr: BadEngine.findSgr })
    : Promise.resolve(null);
  APP.openPhotoFile = (file, source) => toTool(file, source);
  APP.batch = {
    extractWithAI, productFromAI, aiCard, factsFromAI,
    analyzeProduct: async (p) => { await dataReady; return engine.analyze(p); },
    ocrToText, analyzeText, registryCheck, applyRegistry, saveHistory, openEntry, summaryOf, registryFact, deliver,
    dbg, showError, el, icon, plural, dataReady, IS_IOS, STANDALONE, version: APP_VERSION, groups: GROUPS, groupOf, fixedTextFor, fixedFor,
    recogMode, hasServerVision: () => !$("recog-server-wrap").hidden, backend,
    aiKey: () => $("ai-key").value.trim(),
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
