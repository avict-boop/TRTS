  // ---------- шаги: источник → инструмент → проверка текста → результат -----------------
  // ---------- оформление: цветовая схема и тема (css/palettes.css) -----------------------------
  const PALETTES = ["navy", "indigo", "graphite", "green"];
  const darkMq = matchMedia("(prefers-color-scheme: dark)");
  function applyLook() {
    const d = document.documentElement, p = store.get("uiPalette", "navy"), t = store.get("uiTheme", "auto");
    if (PALETTES.includes(p) && p !== "navy") d.dataset.palette = p; else delete d.dataset.palette;
    if (t === "light" || t === "dark") d.dataset.theme = t; else delete d.dataset.theme;
    // цвет системной панели телефона — по фону выбранной схемы и темы
    const bg = getComputedStyle(d).getPropertyValue("--bg").trim();
    let metas = document.querySelectorAll('meta[name="theme-color"]');
    if (metas.length !== 1) { metas.forEach((m) => m.remove()); const m = document.createElement("meta"); m.name = "theme-color"; document.head.append(m); metas = [m]; }
    if (bg) metas[0].content = bg;
  }
  function renderSettings() {
    $("set-autorec").checked = store.get("autoRec", true);
    $("set-debug").checked = store.get("showDebug", false);
    const p = store.get("uiPalette", "navy"), t = store.get("uiTheme", "auto");
    for (const r of document.querySelectorAll('input[name="ui-palette"]')) r.checked = r.value === (PALETTES.includes(p) ? p : "navy");
    for (const r of document.querySelectorAll('input[name="ui-theme"]')) r.checked = r.value === t;
    updOnSettings();
  }
  /** Журнал отладки — по переключателю в настройках (или по ссылке с #debug). */
  function applyDebug() { $("debug-wrap").hidden = !(store.get("showDebug", false) || /debug/.test(location.hash)); }
  $("view-settings").addEventListener("change", (e) => {
    if (e.target.id === "set-autorec") { store.set("autoRec", e.target.checked); dbg(`Распознавать сразу после фото: ${e.target.checked ? "да" : "нет"}`); return; }
    if (e.target.id === "set-debug") { store.set("showDebug", e.target.checked); applyDebug(); return; }
    if (e.target.name === "ui-palette") store.set("uiPalette", e.target.value);
    else if (e.target.name === "ui-theme") store.set("uiTheme", e.target.value);
    else return;
    applyLook(); dbg(`Оформление: схема ${store.get("uiPalette", "navy")}, тема ${store.get("uiTheme", "auto")}`);
  });
  darkMq.addEventListener?.("change", applyLook);
  applyLook(); applyDebug();

  // ---------- знакомство при первом запуске ----------
  let introPage = 0;
  function showIntroPage(i) {
    introPage = i;
    for (const sec of $("intro-pages").children) sec.hidden = +sec.dataset.i !== i;
    [...document.querySelectorAll(".intro-dots i")].forEach((d, k) => d.classList.toggle("on", k === i));
    $("intro-next").textContent = i === 2 ? "Начать" : "Далее";
    $("intro-skip").hidden = i === 2;
  }
  function openIntro() { showIntroPage(0); $("intro-dlg").showModal(); $("intro-next").focus(); }
  function closeIntro() { store.set("introSeen", true); $("intro-dlg").close(); }
  $("intro-next").addEventListener("click", () => (introPage < 2 ? showIntroPage(introPage + 1) : closeIntro()));
  $("intro-skip").addEventListener("click", closeIntro);
  $("intro-dlg").addEventListener("cancel", () => store.set("introSeen", true));
  $("set-intro").addEventListener("click", openIntro);
  // не в автотестах (браузер под управлением программы) и не по ссылке-приглашению синхронизации
  if (!store.get("introSeen", false) && !navigator.webdriver && !/sync=|debug/.test(location.hash)) setTimeout(openIntro, 400);
