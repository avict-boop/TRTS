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
