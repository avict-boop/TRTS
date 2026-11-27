/* Интерфейс анализатора БАД: фото → распознавание (Tesseract.js) → проверка (engine.js). */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const TESSERACT_URL = "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";
  const LANGS = [
    ["rus", "Русский"], ["eng", "English"], ["deu", "Deutsch"], ["fra", "Français"],
    ["spa", "Español"], ["ita", "Italiano"], ["tur", "Türkçe"], ["chi_sim", "中文"],
  ];
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* приватный режим */ } },
  };

  let engine = null, report = null, filter = "all";
  let worker = null, workerLangs = "";

  // ---------- журнал отладки ----------------------------------------------------
  // Пишется всегда (до 5000 строк); виден в панели «Журнал отладки» внизу формы и в консоли браузера.
  const APP_VERSION = "2026-11-28.1";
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
  dbg(`Анализатор БАД ${APP_VERSION}; ${navigator.userAgent}`);
  dbg(`Экран ${screen.width}×${screen.height} @${devicePixelRatio}x, окно ${innerWidth}×${innerHeight}, язык ${navigator.language}, ` +
    `${navigator.onLine ? "онлайн" : "ОФЛАЙН"}, адрес ${location.href}`);

  // ---------- справочники и движок --------------------------------------------
  const dataReady = Promise.all(["prohibited", "nutrients", "additives", "rules", "special"].map((n) =>
    fetch(`data/${n}.json`).then((r) => { if (!r.ok) throw new Error(n); return r.json(); })))
    .then(([prohibited, nutrients, additives, rules, special]) => {
      window.BAD.data = { prohibited, nutrients, additives, rules, special };   // для справочника (ref.js)
      engine = BadEngine.createEngine({ prohibited, nutrients, additives, rules, special }, { log: (m) => dbg(m) });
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
      if (k === "class") e.className = v;
      else if (k === "style") e.style.cssText = v;
      else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v);
    }
    for (const c of kids) if (c != null && c !== false) e.append(c);
    return e;
  }
  function showError(msg) { $("err").replaceChildren(msg ? el("div", { class: "error" }, msg) : ""); }

  // ---------- языки -----------------------------------------------------------
  const chosen = new Set(store.get("langs", ["rus", "eng"]));
  for (const [code, title] of LANGS) {
    const input = el("input", { type: "checkbox", value: code, id: "lang-" + code });
    input.checked = chosen.has(code);
    input.addEventListener("change", () => {
      input.checked ? chosen.add(code) : chosen.delete(code);
      if (!chosen.size) { chosen.add("rus"); $("lang-rus").checked = true; }
      store.set("langs", [...chosen]);
    });
    $("langs").append(el("label", { class: "chip", for: "lang-" + code }, input, el("span", {}, title)));
  }

  // ---------- распознавание фото ---------------------------------------------
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      if (window.Tesseract) return resolve();
      const s = el("script", { src });
      s.onload = resolve; s.onerror = () => reject(new Error("Не удалось загрузить модуль распознавания. Проверьте интернет."));
      document.head.append(s);
    });
  }
  const TARGET_WIDTH = 1700, MAX_SCALE = 2.5, MAX_PIXELS = 12e6, PSM = "4"; // как в Python-версии (ocr.py)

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

  /** Обрезать (box) и повернуть (rotate: 0/90/270), увеличить до рабочей ширины, серый цвет, растянуть контраст. */
  function prepareCanvas(img, box, rotate = 0) {
    const t = performance.now();
    box = box || [0, 0, imgW(img), imgH(img)];
    const cw = box[2] - box[0], ch = box[3] - box[1];
    const side = rotate % 180 ? ch : cw; // ширина текста после поворота
    let k = Math.min(MAX_SCALE, Math.max(1, TARGET_WIDTH / side));
    if (cw * ch * k * k > MAX_PIXELS) k = Math.sqrt(MAX_PIXELS / (cw * ch));
    const sw = Math.round(cw * k), sh = Math.round(ch * k);
    const c = el("canvas");
    [c.width, c.height] = rotate % 180 ? [sh, sw] : [sw, sh];
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.imageSmoothingQuality = "high";
    ctx.translate(c.width / 2, c.height / 2);
    ctx.rotate((rotate * Math.PI) / 180);
    ctx.drawImage(img, box[0], box[1], cw, ch, -sw / 2, -sh / 2, sw, sh);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const id = ctx.getImageData(0, 0, c.width, c.height), d = id.data;
    let lo = 255, hi = 0;
    for (let i = 0; i < d.length; i += 4) {
      const v = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      d[i] = v; if (v < lo) lo = v; if (v > hi) hi = v;
    }
    const span = Math.max(1, hi - lo);
    for (let i = 0; i < d.length; i += 4) { const v = ((d[i] - lo) * 255) / span; d[i] = d[i + 1] = d[i + 2] = v; }
    ctx.putImageData(id, 0, 0);
    dbg(`Подготовка: область ${cw}×${ch}, поворот ${rotate}°, масштаб ×${k.toFixed(2)} → ${c.width}×${c.height}, ` +
      `контраст ${Math.round(lo)}–${Math.round(hi)} → 0–255, ${Math.round(performance.now() - t)} мс`);
    return c;
  }
  const letters = (t) => (t.match(/\p{L}/gu) || []).length;
  const MIN_LETTERS = 80; // меньше — считаем, что текст не распознан, и пробуем по-другому

  const STAGES = {
    "loading tesseract core": "Загружаю модуль распознавания…",
    "initializing tesseract": "Запускаю распознавание…",
    "loading language traineddata": "Загружаю языковые данные (один раз)…",
    "loading language traineddata (from cache)": "Загружаю языковые данные из кэша…",
    "initializing api": "Готовлю языки…",
    "recognizing text": "Распознаю текст…",
  };
  async function recognize(file) {
    const status = $("ocr-status"), bar = $("ocr-progress"), fill = bar.firstElementChild;
    $("photo").hidden = false;
    $("photo-img").src = URL.createObjectURL(file);
    bar.hidden = false; fill.style.width = "0%";
    status.textContent = "Готовлю фото…";
    const langs = [...chosen].join("+");
    const t0 = performance.now();
    try {
      const mode = recogMode();
      if (mode !== "local") {
        bar.hidden = true;
        const r = mode === "ai" ? await recognizeAI(file, status) : await recognizeServer(file, status);
        dbg(`Распознано за ${Math.round(performance.now() - t0)} мс, ${r.text.length} символов`);
        dbg(`Текст от ИИ:\n${r.text}`);
        $("text").value = r.text;
        status.textContent = `${r.note} Проверьте текст и исправьте ошибки, если они есть.`;
        run();
        return;
      }
      dbg(`=== Распознавание фото на устройстве: языки ${langs}, режим разметки PSM ${PSM} ===`);
      await loadScript(TESSERACT_URL);
      if (!worker || workerLangs !== langs) {
        if (worker) await worker.terminate();
        let lastStage = "";
        worker = await Tesseract.createWorker([...chosen], 1, {
          logger: (m) => {
            status.textContent = STAGES[m.status] || "Распознаю…";
            if (typeof m.progress === "number") fill.style.width = Math.round(m.progress * 100) + "%";
            if (m.status !== lastStage) { lastStage = m.status; dbg(`Tesseract: ${m.status}`); }
          },
          errorHandler: (e) => dbg(`Tesseract ошибка: ${e}`, "error"),
        });
        workerLangs = langs;
        dbg(`Tesseract готов за ${Math.round(performance.now() - t0)} мс`);
      }
      await worker.setParameters({ tessedit_pageseg_mode: PSM, preserve_interword_spaces: "1" });
      const img = await loadBitmap(file);
      dbg(`Файл: ${file.name || "без имени"}, ${file.type || "тип неизвестен"}, ${(file.size / 1024).toFixed(0)} КБ`);
      const box = findLabelBox(img);
      // Попытки: обрезка → всё фото → повороты на 90° и 270° (фото боком); останавливаемся, как только текст найден
      const attempts = [[box, 0], ...(box ? [[null, 0]] : []), [box, 90], [box, 270]];
      let best = null;
      for (const [i, [b, rot]] of attempts.entries()) {
        status.textContent = i ? `Текста мало — пробую ${rot ? `повернуть на ${rot}°` : "без обрезки"}…` : "Распознаю текст…";
        const t1 = performance.now();
        const { data } = await worker.recognize(prepareCanvas(img, b, rot));
        const n = letters(data.text || "");
        dbg(`Попытка ${i + 1}/${attempts.length} (${b ? "обрезка" : "всё фото"}, ${rot}°): ${Math.round(performance.now() - t1)} мс, ` +
          `${n} букв, уверенность ${Math.round(data.confidence || 0)}%`);
        if (!best || n * (data.confidence || 1) > best.n * (best.data.confidence || 1)) best = { data, n, rot, b };
        if (n >= MIN_LETTERS && (data.confidence || 0) >= 50) break;
      }
      const data = best.data;
      const raw = data.text || "";
      dbg(`Выбран вариант: ${best.b ? "обрезка" : "всё фото"}, поворот ${best.rot}°, ${raw.length} символов, уверенность ${Math.round(data.confidence || 0)}%`);
      const weak = (data.words || []).filter((w) => w.confidence < 60).map((w) => `${w.text}(${Math.round(w.confidence)})`);
      if (weak.length) dbg(`Слова с низкой уверенностью (${weak.length}): ${weak.slice(0, 120).join(" ")}`);
      dbg(`Сырой текст OCR:\n${raw}`);
      await dataReady;
      const text = cleanOcr(raw);
      dbg(`Текст после исправлений:\n${text}`);
      if (letters(text) < 15) throw new Error(`Текст на фото не найден (распознано ${letters(text)} букв). Снимите этикетку ближе, ровно и при хорошем свете ` +
        "или выберите «ИИ через OpenRouter». Подробности — в «Журнале отладки» внизу.");
      $("text").value = text;
      status.textContent = `Распознано (${Math.round(data.confidence || 0)}% уверенности). Проверьте текст и исправьте ошибки, если они есть.`;
      fill.style.width = "100%";
      run();
    } catch (e) {
      status.textContent = "";
      dbg(`Распознавание не удалось: ${e && (e.stack || e.message) || e}`, "error");
      showError(e.message || String(e));
    } finally {
      setTimeout(() => { bar.hidden = true; }, 600);
    }
  }
  function cleanOcr(t) {
    t = t.replace(/­/g, "").replace(/-\n(?=[a-zа-яё])/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
    return engine ? engine.fixOcrText(t) : t;
  }
  // ---------- распознавание через ИИ (OpenRouter) ------------------------------------
  // Модель только переписывает текст этикетки (инструкция — rules.json → ai_ocr.prompt);
  // проверку делает engine.js по справочникам. Ключ хранится только в localStorage этого браузера.
  const OPENROUTER = "https://openrouter.ai/api/v1";
  let RULES = null, serverVision = null;
  dataReady.then(() => fetch("data/rules.json").then((r) => r.json()).then((r) => { RULES = r; initModels(); })).catch(() => {});

  function recogMode() { return document.querySelector('input[name="recog"]:checked')?.value || "local"; }
  function applyRecogMode() {
    const mode = recogMode();
    store.set("recog", mode);
    $("ai-settings").hidden = mode !== "ai";
    $("langs-box").hidden = mode !== "local";
    $("privacy").textContent = mode === "local"
      ? "Фото обрабатываются на вашем устройстве и никуда не отправляются."
      : "Фото отправляются для распознавания в OpenRouter (провайдеру выбранной модели ИИ).";
    dbg(`Способ распознавания: ${mode === "ai" ? "ИИ через OpenRouter" : mode === "server" ? "ИИ на сервере" : "на устройстве (Tesseract)"}`);
  }
  for (const r of document.querySelectorAll('input[name="recog"]')) r.addEventListener("change", applyRecogMode);
  $("ai-key").value = store.get("aiKey", "");
  // Ключ сохраняется сразу при вводе (не только при уходе из поля) — вводить его нужно один раз в браузере
  $("ai-key").addEventListener("input", () => store.set("aiKey", $("ai-key").value.trim()));
  $("ai-key").addEventListener("change", () => { store.set("aiKey", $("ai-key").value.trim()); dbg(`Ключ OpenRouter ${$("ai-key").value.trim() ? "сохранён" : "удалён"}`); });
  $("ai-model").addEventListener("change", () => { store.set("aiModel", $("ai-model").value); dbg(`Модель: ${$("ai-model").value}`); });
  {
    const saved = store.get("recog", store.get("aiKey", "") ? "ai" : "local");
    const radio = $("recog-" + saved) || $("recog-local");
    radio.checked = true;
    applyRecogMode();
  }
  // Свой сервер с ключом в OPENROUTER_API_KEY: на GitHub Pages /api отсутствует — пункт скрыт
  fetch("api/health").then((r) => (r.ok ? r.json() : null)).then((h) => {
    if (h && h.vision && h.vision.available) {
      serverVision = h.vision;
      $("recog-server-wrap").hidden = false;
      dbg(`Сервер умеет распознавать через ИИ (модель ${h.vision.model})`);
      if (store.get("recog", null) == null || store.get("recog") === "server") { $("recog-server").checked = true; applyRecogMode(); }
    }
  }).catch(() => {});

  async function initModels() {
    const cfg = RULES.ai_ocr, sel = $("ai-model");
    const wanted = store.get("aiModel", cfg.default_model);
    let models = [];
    try {
      const t = performance.now();
      const res = await fetch(`${OPENROUTER}/models`);
      const all = (await res.json()).data || [];
      models = all.filter((m) => (m.architecture?.input_modalities || []).includes("image") && !m.id.endsWith(":batch"));
      dbg(`OpenRouter: ${all.length} моделей, с поддержкой изображений ${models.length} (${Math.round(performance.now() - t)} мс)`);
    } catch (e) {
      dbg(`Список моделей OpenRouter не загрузился: ${e.message}`, "warn");
    }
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

  /** Цветное фото, обрезанное по этикетке и уменьшенное, — для модели ИИ. */
  async function prepareImageForAI(file, useCrop = true) {
    const img = await loadBitmap(file);
    dbg(`Файл: ${file.name || "без имени"}, ${file.type || "тип неизвестен"}, ${(file.size / 1024).toFixed(0)} КБ`);
    const found = useCrop ? findLabelBox(img) : null;
    const box = found || [0, 0, imgW(img), imgH(img)];
    const cw = box[2] - box[0], ch = box[3] - box[1];
    const side = RULES.ai_ocr.max_image_side, k = Math.min(1, side / Math.max(cw, ch));
    const c = el("canvas"); c.width = Math.round(cw * k); c.height = Math.round(ch * k);
    const ctx = c.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, box[0], box[1], cw, ch, 0, 0, c.width, c.height);
    const url = c.toDataURL("image/jpeg", RULES.ai_ocr.jpeg_quality);
    dbg(`Для ИИ: ${found ? "обрезка" : "всё фото"}, ${c.width}×${c.height}, ${Math.round((url.length * 3) / 4 / 1024)} КБ JPEG`);
    return { url, cropped: !!found };
  }

  const AI_ERRORS = {
    401: "Неверный или отозванный ключ OpenRouter.",
    402: "На счёте OpenRouter недостаточно средств.",
    403: "OpenRouter отказал в доступе: ключ ограничен или модель недоступна.",
    404: "Модель не найдена — выберите другую.",
    408: "OpenRouter: превышено время ожидания.",
    429: "Слишком много запросов к OpenRouter — повторите через минуту.",
  };

  async function recognizeAI(file, status) {
    await dataReady;
    if (!RULES) RULES = await fetch("data/rules.json").then((r) => r.json());
    const key = $("ai-key").value.trim();
    if (!key) throw new Error("Введите ключ OpenRouter (раздел «Как распознавать фото») или выберите «На устройстве».");
    const model = $("ai-model").value || RULES.ai_ocr.default_model;
    let img = await prepareImageForAI(file);
    let r = await callAI(key, model, img.url, status);
    if (letters(r.text) < MIN_LETTERS && img.cropped) {
      dbg(`ИИ вернул мало текста (${letters(r.text)} букв) — повторяю со всем фото`, "warn");
      status.textContent = "Мало текста — повторяю со всем фото…";
      img = await prepareImageForAI(file, false);
      const r2 = await callAI(key, model, img.url, status);
      if (letters(r2.text) > letters(r.text)) r = r2;
    }
    if (letters(r.text) < 15) throw new Error("ИИ не нашёл текста на фото. Проверьте, что этикетка в кадре и читается, или выберите другую модель.");
    return r;
  }

  async function callAI(key, model, image, status) {
    status.textContent = "Распознаю с помощью ИИ… (обычно 5–20 секунд)";
    dbg(`=== Распознавание ИИ: модель ${model} ===`);
    const t = performance.now();
    let res;
    try {
      res = await fetch(`${OPENROUTER}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`,
          "HTTP-Referer": location.origin + location.pathname, "X-Title": "BAD Checker (TRTS)" },
        body: JSON.stringify({ model, temperature: 0, max_tokens: RULES.ai_ocr.max_tokens, messages: [{ role: "user", content: [
          { type: "text", text: RULES.ai_ocr.prompt }, { type: "image_url", image_url: { url: image } }] }] }),
      });
    } catch (e) {
      throw new Error(`OpenRouter недоступен: ${e.message}. Проверьте интернет или выберите «На устройстве».`);
    }
    const bodyText = await res.text();
    dbg(`OpenRouter: HTTP ${res.status} за ${Math.round(performance.now() - t)} мс`);
    let data = null;
    try { data = JSON.parse(bodyText); } catch { /* не JSON */ }
    if (!res.ok || !data || data.error) {
      dbg(`Ответ OpenRouter с ошибкой: ${bodyText.slice(0, 600)}`, "error");
      throw new Error(AI_ERRORS[res.status] || `OpenRouter: ${data?.error?.message || `ошибка ${res.status}`}`);
    }
    const u = data.usage || {};
    dbg(`Модель ${data.model || model}: токены ${u.prompt_tokens} → ${u.completion_tokens}, стоимость $${u.cost ?? "?"}`);
    let text = (data.choices?.[0]?.message?.content || "").trim();
    const fence = text.match(/^```[\w-]*\n([\s\S]*?)\n?```$/);
    if (fence) text = fence[1].trim();
    dbg(`Ответ модели (${text.length} символов):\n${text}`);
    return { text, note: `Распознано ИИ (${(data.model || model).split("/").pop()}, $${u.cost != null ? (+u.cost).toFixed(3) : "?"}).` };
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
    $(id).addEventListener("change", (e) => {
      const f = e.target.files && e.target.files[0];
      dbg(`Выбран файл (${id === "camera" ? "камера" : "медиатека"}): ${f ? `${f.name || "без имени"}, ${f.type || "тип неизвестен"}, ${(f.size / 1024).toFixed(0)} КБ` : "НЕТ ФАЙЛА"}`);
      e.target.value = "";
      if (f) { showError(""); recognize(f); }
    });
  }

  // ---------- анализ -----------------------------------------------------------
  async function run() {
    showError("");
    await dataReady;
    if (!engine) return;
    const text = $("text").value;
    if (!text.trim()) { showError("Сфотографируйте этикетку или введите состав"); return; }
    const perDay = parseFloat(String($("perday").value).replace(",", "."));
    const product = engine.productFromText(text, {
      units_per_day: isFinite(perDay) ? perDay : 0, amounts_per_unit: $("perunit").checked,
    });
    dbg(`=== Проверка: ${text.length} символов, ${product.units_per_day} приёмов/сут ===`);
    const ta = performance.now();
    report = engine.analyze(product);
    dbg(`Проверка заняла ${Math.round(performance.now() - ta)} мс`);
    filter = "all";
    store.set("draft", { text, perDay: $("perday").value, perUnit: $("perunit").checked });
    render();
    if (matchMedia("(max-width: 899px)").matches) $("result").scrollIntoView({ behavior: "smooth", block: "start" });
  }
  $("go").addEventListener("click", run);

  const SUP = "⁰¹²³⁴⁵⁶⁷⁸⁹";
  const fmtNum = (x) => {
    if (x >= 1e6) { const e = String(Math.trunc(x)).length - 1; return `${+(x / 10 ** e).toFixed(1)}×10${[...String(e)].map((d) => SUP[d]).join("")}`.replace(".", ","); }
    return (x >= 100 ? Math.round(x) : +x.toPrecision(3)).toLocaleString("ru-RU");
  };

  function render() {
    const r = report, c = r.counts;
    const cls = c.critical ? "v-critical" : c.warning ? "v-warning" : "v-ok";
    const over = r.nutrients.filter((n) => n.ratio_upper > 1);
    const nodes = [el("div", { class: "verdict " + cls }, el("b", {}, r.verdict),
      el("small", {}, `Нарушений: ${c.critical} · предупреждений: ${c.warning} · компонентов: ${r.ingredients.length}` +
        (over.length ? ` · превышений нормы: ${over.length}` : "")))];

    if (r.nutrients.length) {
      nodes.push(el("h3", {}, "Суточные дозы"));
      const list = el("div", { class: "doses" });
      for (const n of [...r.nutrients].sort((a, b) => b.ratio_upper - a.ratio_upper)) {
        const isOver = n.ratio_upper > 1, noUpper = n.upper == null;
        list.append(el("div", { class: "dose" + (isOver ? " is-over" : "") },
          el("a", { class: "nm", href: `#ref/n/${encodeURIComponent(n.nutrient_id)}`, title: "Нормы в справочнике" }, n.name),
          el("div", { class: "amt" }, `${fmtNum(n.daily_amount)} ${n.unit}`),
          el("div", { class: "src" }, n.ingredient),
          el("div", { class: "badge " + (isOver ? "over" : noUpper ? "none" : "fine") },
            isOver ? `Норма превышена ${BadEngine.times(n.ratio_upper)}`
              : noUpper ? "Верхний предел не установлен" : `${Math.round(n.pct_upper)}% от допустимого предела`),
          noUpper ? null : el("div", { class: "meter", title: "Доля от верхнего допустимого уровня" },
            el("i", { class: isOver ? "over" : "", style: `width:${Math.min(100, n.pct_upper)}%` })),
          el("div", { class: "sub" },
            `Предел (ВДУ): ${noUpper ? "не установлен" : fmtNum(n.upper) + " " + n.unit} · потребность (АУП): ` +
            (n.adequate == null ? "не установлена" : `${fmtNum(n.adequate)} ${n.unit} — ` +
              (n.ratio_adequate >= 1.05 ? `выше ${BadEngine.times(n.ratio_adequate)}` : `${Math.round(n.pct_adequate)}%`)))));
      }
      nodes.push(list);
    }

    const filters = el("div", { class: "filters" });
    for (const [key, title] of [["all", "Все"], ["critical", "Нарушения"], ["warning", "Внимание"], ["info", "Инфо"], ["ok", "OK"]]) {
      const n = key === "all" ? r.findings.length : c[key];
      if (key !== "all" && !n) continue;
      filters.append(el("button", { type: "button", class: filter === key ? "on" : "",
        onclick: () => { filter = key; render(); } }, `${title} (${n})`));
    }
    nodes.push(el("h3", {}, "Результаты проверки"), filters);
    for (const f of r.findings.filter((f) => filter === "all" || f.level === filter)) {
      nodes.push(el("div", { class: "finding f-" + f.level },
        el("span", { class: "tag" }, BadEngine.LEVEL_LABEL[f.level]), f.message,
        f.basis ? el("div", { class: "basis" }, "Основание: " + f.basis) : null,
        refLink(f.code)));
    }
    if (r.ingredients.length) {
      const ul = el("ul");
      for (const i of r.ingredients) ul.append(el("li", {}, i.name + (i.amount != null ? ` — ${fmtNum(i.amount)} ${i.unit}` : "")));
      nodes.push(el("details", { class: "ingredients" }, el("summary", {}, `Распознанные компоненты (${r.ingredients.length})`), ul));
    }
    nodes.push(el("div", { class: "actions" },
      el("button", { type: "button", class: "btn ghost", onclick: shareReport }, "Поделиться отчётом"),
      el("button", { type: "button", class: "btn ghost", onclick: downloadReport }, "Скачать (.md)")));
    nodes.push(el("p", { class: "disclaimer" }, r.disclaimer));
    $("result").replaceChildren(...nodes);
  }

  /** Ссылка из замечания в справочник: запрещённый компонент, добавка или вещество. */
  function refLink(code) {
    const m = /^(prohibited|additive|additive_level|additive_not_for_bad|over_upper|over_upper_sex|within|low_content|low|no_upper|child_over|form_not_allowed|sport_only|amount_check):(.+)$/.exec(code || "");
    if (!m) return null;
    const type = m[1] === "prohibited" ? "p" : m[1].startsWith("additive") ? "a" : "n";
    return el("a", { class: "ref-link", href: `#ref/${type}/${encodeURIComponent(m[2])}` }, "Требования в справочнике →");
  }

  async function shareReport() {
    const md = BadEngine.toMarkdown(report);
    try {
      if (navigator.share) { await navigator.share({ title: "Анализ БАД", text: md }); return; }
      await navigator.clipboard.writeText(md);
      showError(""); $("err").replaceChildren(el("div", { class: "ocr-status" }, "Отчёт скопирован в буфер обмена"));
    } catch (e) { if (e && e.name !== "AbortError") downloadReport(); }
  }
  function downloadReport() {
    const a = el("a", { href: URL.createObjectURL(new Blob([BadEngine.toMarkdown(report)], { type: "text/markdown" })),
      download: "анализ-бад.md" });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // ---------- пример и очистка --------------------------------------------------
  $("example").addEventListener("click", () => {
    $("text").value = [
      "Supplement Facts", "Serving Size: 1 Capsule",
      "Vitamin D3 (as cholecalciferol) 5,000 IU", "Vitamin B6 (as pyridoxine HCl) 25 mg",
      "Zinc (as zinc picolinate) 30 mg", "Ma Huang (Ephedra sinica) extract 100 mg", "Caffeine anhydrous 200 mg",
      "Suggested use: Take 1 capsule daily with food.", "This product cures fatigue.",
    ].join("\n");
    $("perday").value = 1; $("perunit").checked = true;
    run();
  });
  $("clear").addEventListener("click", () => {
    $("text").value = ""; $("perday").value = 1; $("perunit").checked = true;
    $("photo").hidden = true; $("ocr-status").textContent = ""; showError("");
    report = null; store.set("draft", null);
    $("result").replaceChildren(el("div", { class: "empty" }, el("p", {}, "Сфотографируйте этикетку или вставьте состав текстом.")));
  });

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

  const draft = store.get("draft", null);
  if (draft && draft.text) {
    $("text").value = draft.text; $("perday").value = draft.perDay || 1; $("perunit").checked = draft.perUnit !== false;
    run();
  }

  if ("serviceWorker" in navigator && location.protocol === "https:") {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
})();
