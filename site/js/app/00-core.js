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
  const APP_VERSION = "2026-12-16.13";
  const APP_BUILD = "dev";                        // отпечаток сборки — вписывает tools/build_app.py (сверяется с version.json)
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
