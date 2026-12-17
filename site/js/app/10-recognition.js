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

