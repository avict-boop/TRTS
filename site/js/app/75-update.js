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
