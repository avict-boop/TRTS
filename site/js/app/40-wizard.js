  // ---------- просмотр фото: сверить цифры с распознанным ---------------------------------
  let zoom = 1;
  function setZoom(z, cx = 0.5, cy = 0.5) {
    const v = $("pd-view"), img = $("pd-img");
    const fx = (v.scrollLeft + v.clientWidth * cx) / (img.offsetWidth || 1), fy = (v.scrollTop + v.clientHeight * cy) / (img.offsetHeight || 1);
    zoom = Math.max(1, Math.min(5, z));
    for (const im of v.querySelectorAll("img")) im.style.width = zoom * 100 + "%";
    v.scrollLeft = fx * img.offsetWidth - v.clientWidth * cx;
    v.scrollTop = fy * img.offsetHeight - v.clientHeight * cy;
  }
  let layoutPhotos = [];                       // страницы макета PDF (изображения) — для сверки с текстом из файла
  /** Несколько изображений для сверки: страницы макета или стороны упаковки; иначе null. */
  const multiPhotos = () => (layoutPhotos.length > 1 ? layoutPhotos : pkgPhotos.length > 1 && currentAI && currentAI.pkg ? pkgPhotos : null);
  function setLayoutPhotos(pages) {
    if (!pages.length) return;
    layoutPhotos = pages.map((x) => ({ url: URL.createObjectURL(x.file), title: `стр. ${x.page}` }));
    currentFile = pages[0].file;
    if (photoUrl) URL.revokeObjectURL(photoUrl);
    photoUrl = layoutPhotos[0].url; $("photo-img").src = photoUrl;
    if (curStep === 3) sidePhoto(3);
  }
  function openPhoto() {
    if (!photoUrl) return;
    const list = multiPhotos(), multi = !!list;
    $("pd-img").src = multi ? list[0].url : photoUrl;
    for (const x of $("pd-view").querySelectorAll(".pd-extra")) x.remove();
    if (multi) {
      $("pd-view").prepend(el("p", { class: "pd-extra pd-cap" }, list[0].title));
      for (const ph of list.slice(1)) $("pd-view").append(el("p", { class: "pd-extra pd-cap" }, ph.title), el("img", { class: "pd-extra", src: ph.url, alt: ph.title }));
    }
    $("photo-dlg-title").textContent = multi ? (list === layoutPhotos ? `Страницы макета (${list.length})` : `Фото упаковки (${list.length})`) : "Фото этикетки";
    $("photo-dlg").showModal();
    setZoom(1);
    dbg("Открыт просмотр фото");
  }
  $("photo-open-3").addEventListener("click", openPhoto);
  $("pd-close").addEventListener("click", () => $("photo-dlg").close());
  $("pd-in").addEventListener("click", () => setZoom(zoom * 1.6));
  $("pd-out").addEventListener("click", () => setZoom(zoom / 1.6));
  $("pd-view").addEventListener("dblclick", (e) => {
    const r = $("pd-view").getBoundingClientRect();
    setZoom(zoom > 1.5 ? 1 : 2.5, (e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
  });
  $("photo-dlg").addEventListener("click", (e) => { if (e.target === $("photo-dlg")) $("photo-dlg").close(); });
  /** Перенести фокус на заголовок шага: экранный диктор озвучит, где пользователь оказался. */
  function focusStep(n) {
    const h = document.querySelector(`#step-${n} .step-title`);
    if (!h) return;
    scrollToEl($("steps"));
    h.focus({ preventScroll: true });
  }

  // ---------- проверка упаковки: фото всех сторон — одна анкета ИИ, проверки по всей упаковке ----------
  const PKG_SLOTS = [
    ["front", "Лицевая сторона", "название, количество, знак ЕАС", true],
    ["back", "Оборотная сторона", "состав, таблица, рекомендации", true],
    ["side1", "Боковая сторона", "изготовитель, СГР, хранение", false],
    ["side2", "Другая боковая сторона", "", false],
    ["bottom", "Дно или крышка", "дата изготовления, срок годности, «Честный знак»", false],
    ["insert", "Вкладыш или другое фото", "если есть", false],
  ];
  const pkg = { active: false, files: {}, target: null, urls: new Map() };
  pkgPhotos = [];
  const pkgUrl = (f) => { if (!pkg.urls.has(f)) pkg.urls.set(f, URL.createObjectURL(f)); return pkg.urls.get(f); };
  const pkgList = () => PKG_SLOTS.flatMap(([id, title]) => (pkg.files[id] || []).map((f) => ({ f, id, title })));
  function setPkgMode(on) {
    pkg.active = on;
    $("pkg-box").hidden = !on; $("photo").hidden = on;
    $("step2-title").textContent = on ? "Фото упаковки со всех сторон" : "Чем распознать фото";
    $("back-1").textContent = on ? "Назад" : "Другое фото";
    // упаковку читает только ИИ: нужна одна анкета по всем сторонам (знак ЕАС, коды, изображения)
    if (!on) pkgPhotos = [];
  }
  function startPackage() {
    currentAI = null; currentFile = null;
    if (photoUrl) URL.revokeObjectURL(photoUrl);
    photoUrl = null; hasReview = false; dropReport();
    for (const u of pkg.urls.values()) URL.revokeObjectURL(u);
    pkg.files = {}; pkg.urls = new Map();
    setPkgMode(true); renderPkg(); showError(""); $("ocr-status").textContent = "";
    showStep(2); focusStep(2);
    dbg("Проверка упаковки: добавьте фото сторон");
  }
  function renderPkg() {
    $("pkg-slots").replaceChildren(...PKG_SLOTS.map(([id, title, hint, req]) => {
      const files = pkg.files[id] || [];
      return el("li", { class: "pkg-slot" + (files.length ? " has" : "") },
        el("div", { class: "pkg-thumbs" }, ...(files.length ? files.map((f, i) => el("span", { class: "pkg-thumb" },
          el("img", { src: pkgUrl(f), alt: `${title}, фото ${i + 1}` }),
          el("button", { type: "button", class: "pkg-del", "aria-label": `Убрать фото «${title}»`, onclick: () => { pkg.files[id].splice(i, 1); renderPkg(); } }, "×")))
          : [el("span", { class: "pkg-empty", "aria-hidden": "true" }, "+")])),
        el("div", { class: "pkg-info" }, el("b", {}, title, req ? el("span", { class: "pkg-req" }, " · обязательно") : null),
          hint ? el("small", {}, hint) : null,
          el("div", { class: "pkg-btns" },
            el("button", { type: "button", class: "btn ghost small", onclick: () => { pkg.target = id; $("pkg-camera").click(); } }, "Снять"),
            el("button", { type: "button", class: "btn ghost small", onclick: () => { pkg.target = id; $("pkg-gallery").click(); } }, files.length ? "Ещё фото" : "Выбрать"))));
    }));
    const n = pkgList().length, miss = PKG_SLOTS.filter(([id, , , req]) => req && !(pkg.files[id] || []).length).map(([, t]) => t.toLowerCase());
    $("pkg-count").textContent = `Фото: ${n}.` + (miss.length ? ` Нужно ещё: ${miss.join(", ")}.` : " Можно распознавать.");
  }
  function addPkgFiles(files, target) {
    files = [...files].filter((f) => /^image\//.test(f.type) || /\.(jpe?g|png|webp|heic|heif|gif|bmp)$/i.test(f.name || ""));
    if (!files.length) return;
    if (target) (pkg.files[target] ||= []).push(...files);
    else for (const f of files) {                 // «сразу несколько»: по порядку в пустые места, остальное — в последнее
      const free = PKG_SLOTS.find(([id]) => !(pkg.files[id] || []).length);
      (pkg.files[free ? free[0] : "insert"] ||= []).push(f);
    }
    dbg(`Упаковка: добавлено фото ${files.length} (${target || "по порядку"}), всего ${pkgList().length}`);
    showError("");
    renderPkg();
  }
  $("pkg-btn").addEventListener("click", startPackage);
  $("pkg-all").addEventListener("click", () => { pkg.target = null; $("pkg-gallery").click(); });
  for (const id of ["pkg-camera", "pkg-gallery"]) $(id).addEventListener("change", (e) => {
    const files = [...(e.target.files || [])]; e.target.value = "";
    addPkgFiles(files, pkg.target); pkg.target = null;
  });
  async function recognizePackage() {
    const list = pkgList();
    const miss = PKG_SLOTS.filter(([id, , , req]) => req && !(pkg.files[id] || []).length).map(([, t]) => t.toLowerCase());
    if (miss.length) { showError(`Добавьте фото: ${miss.join(", ")}`); return; }
    const status = $("ocr-status"), btn = $("recognize-btn");
    btn.disabled = true; btn.textContent = "Распознаю…"; showError("");
    const run = beginRun({ requested_mode: "package_ai" });
    for (const [k, x] of list.entries()) await auditFile(run, x.f, "package_photo", { side: x.title, side_index: k + 1 });
    try {
      const ex = await extractWithAI({ files: list.map((x) => x.f), sides: list.map((x) => x.title), run }, status);
      if (run !== curRun) { if (ex.call) ex.call.end("discarded_stale", { target_run_id: run.id, reason_code: "NEW_INPUT" }); return; }
      const sides = [...new Set(list.map((x) => x.title.toLowerCase()))];
      ex.pkg = { sides, photos: list.length, slots: [...new Set(list.map((x) => x.id))] };
      ex.note = `Проверка упаковки: ${list.length} фото (${sides.join(", ")}). ${ex.note}`;
      ex.log.package = { photos: list.map((x) => ({ side: x.title, file: x.f.name || "фото", size_kb: Math.round(x.f.size / 1024) })) };
      pkgPhotos = list.map((x) => ({ url: pkgUrl(x.f), title: x.title }));
      currentFile = list[0].f;
      if (photoUrl) URL.revokeObjectURL(photoUrl);
      photoUrl = URL.createObjectURL(currentFile);
      status.textContent = ex.note;
      await toReviewAI(ex);
    } catch (e) {
      if (e.parse) {
        dbg(`Проверка упаковки: анкета не получилась (${e.message}) — переписываю текст каждой стороны и проверяю по правилам`, "warn");
        try {
          const parts = [];
          for (const [k, x] of list.entries()) {
            status.textContent = `Анкета не получилась — читаю стороны по отдельности: ${k + 1} из ${list.length}…`;
            const r = await ocrToText(x.f, "ai", { run, status: () => {}, progress: () => {} });
            parts.push(`[${x.title}]\n${r.text}`);
          }
          pkgPhotos = list.map((x) => ({ url: pkgUrl(x.f), title: x.title }));
          currentFile = list[0].f;
          if (photoUrl) URL.revokeObjectURL(photoUrl);
          photoUrl = URL.createObjectURL(currentFile);
          const note = `Проверка упаковки: ${list.length} фото. ИИ не заполнил анкету — текст сторон переписан и разобран правилами; ` +
            "знак ЕАС, «Честный знак» и изображения проверьте по фото вручную.";
          status.textContent = note;
          await toReview(parts.join("\n\n"), note);
          return;
        } catch (e2) { e2.aiLog = e2.aiLog || e.aiLog; e = e2; }
      }
      status.textContent = "";
      dbg(`Проверка упаковки: распознавание не удалось: ${e && (e.stack || e.message) || e}`, "error");
      showError(e.message || String(e));
      // журнал запроса к ИИ — чтобы прислать разработчику (что вернула модель, сколько токенов, почему не разобрано)
      if (e.aiLog) $("err").firstElementChild.append(" ", el("button", { type: "button", class: "btn ghost small", onclick: () =>
        saveBlob(new Blob([JSON.stringify(e.aiLog, null, 1)], { type: "application/json" }), `журнал ИИ - упаковка - ${Date.now()}.json`) }, "Скачать журнал ИИ"));
      if (e.needKey) { $("ai-key").scrollIntoView({ block: "center" }); $("ai-key").focus({ preventScroll: true }); }
    } finally { btn.disabled = false; btn.textContent = "Распознать"; }
  }
  /** Что ИИ увидел на упаковке → факты для проверки этикетки (mode: package — фото всех сторон). */
  function factsFromAI(ex) {
    const f = ex && ex.data ? BadAIExtract.factsOf(ex.data) : null;
    const pk = ex && ex.data && ex.data.packaging;
    if (!f || !pk) return f;
    // slots — какие стороны сняты отдельными фото: без всех сторон «на упаковке нет» не утверждается (D16)
    if (ex.pkg) Object.assign(f, { mode: "package", date_printed: pk.date_printed, images: pk.images || [], legibility: pk.legibility || [], names: pk.names || [],
      slots: ex.pkg.slots || [] });
    return f;
  }

  /** Шаг 2: фото выбрано — показать его и выбор инструмента. Распознавание — только по кнопке. */
  let layoutNote = "";                         // макет PDF без текста — предупредить и на шаге «Текст»
  let currentPages = null;                      // все страницы многостраничного скана PDF — распознаются вместе
  function toTool(file, source, pages = null, keepRun = false) {
    if (!keepRun) { const run = beginRun({ requested_mode: recogMode() }); auditFile(run, file, source || "photo"); }
    else if (curRun && pages) curRun.set({ pages_for_ai: pages.length });
    layoutNote = ""; $("layout-note").hidden = true;
    currentPages = pages && pages.length > 1 ? pages : null; layoutPhotos = [];
    setPkgMode(false);
    currentAI = null;
    currentFile = file;
    if (photoUrl) URL.revokeObjectURL(photoUrl);
    photoUrl = URL.createObjectURL(file);
    $("photo-img").src = photoUrl;
    hasReview = false; dropReport();
    $("ocr-status").textContent = "";
    showError("");
    showStep(2);
    focusStep(2);
    // способ уже выбран раньше — распознаём сразу (сменить способ можно здесь же и распознать заново)
    const mode = recogMode();
    if (store.get("autoRec", true) && (mode !== "ai" || aiKey())) {
      dbg(`Распознаю сразу после выбора фото: ${mode === "server" ? "ИИ на сервере" : "ИИ"} (настройка «Распознавать сразу после фото»)`);
      $("ocr-status").textContent = "Распознаю с помощью ИИ…";
      recognize(file);
    }
  }
  $("recognize-btn").addEventListener("click", () => { if (pkg.active) recognizePackage(); else if (currentFile) recognize(currentFile); });
  $("back-1").addEventListener("click", () => showStep(1));

  // ---------- буфер обмена: картинка или текст ------------------------------------------
  $("paste-btn").addEventListener("click", async () => {
    showError("");
    try {
      if (navigator.clipboard && navigator.clipboard.read) {
        for (const item of await navigator.clipboard.read()) {
          const img = item.types.find((t) => t.startsWith("image/"));
          if (img) {
            const blob = await item.getType(img);
            dbg(`Из буфера: изображение ${img}, ${(blob.size / 1024).toFixed(0)} КБ`);
            return toTool(new File([blob], "буфер." + img.split("/")[1], { type: img }), "буфер обмена");
          }
          if (item.types.includes("text/plain")) {
            const text = await (await item.getType("text/plain")).text();
            dbg(`Из буфера: текст, ${text.length} символов`);
            return fromText(text, "Текст из буфера обмена.", { origin: "clipboard" });
          }
        }
        throw new Error("в буфере нет картинки или текста");
      }
      const text = await navigator.clipboard.readText();
      if (!text.trim()) throw new Error("буфер пуст");
      fromText(text, "Текст из буфера обмена.", { origin: "clipboard" });
    } catch (e) {
      dbg(`Буфер обмена недоступен: ${e.message || e}`, "warn");
      showError("Браузер не дал прочитать буфер обмена. Нажмите и удерживайте поле ниже и выберите «Вставить».");
      $("paste-zone").focus();
    }
  });
  // вставка долгим нажатием / Ctrl+V: картинка — на распознавание, текст — в поле
  $("paste-zone").addEventListener("paste", (e) => {
    const file = [...(e.clipboardData?.files || [])].find((f) => f.type.startsWith("image/"));
    if (file) { e.preventDefault(); dbg(`Вставлено изображение ${file.type}`); toTool(file, "буфер обмена"); }
  });
  document.addEventListener("paste", (e) => {
    // другие экраны (пакет, история, настройки) вставку обрабатывают сами: иначе та же картинка запускала бы и проверку по одному
    if (APP.view !== "check" || $("step-1").hidden || e.target === $("paste-zone")) return;
    const file = [...(e.clipboardData?.files || [])].find((f) => f.type.startsWith("image/"));
    if (file) { e.preventDefault(); toTool(file, "буфер обмена"); }
  });
  $("text-next").addEventListener("click", () => {
    const t = $("paste-zone").value;
    if (!t.trim()) { showError("Вставьте или введите текст состава"); return; }
    fromText(t, "Текст, введённый вручную.", { origin: "manual_input" });
  });
  $("example").addEventListener("click", () => {
    fromText(["Supplement Facts", "Serving Size: 1 Capsule",
      "Vitamin D3 (as cholecalciferol) 5,000 IU", "Vitamin B6 (as pyridoxine HCl) 25 mg",
      "Zinc (as zinc picolinate) 30 mg", "Ma Huang (Ephedra sinica) extract 100 mg", "Caffeine anhydrous 200 mg",
      "Suggested use: Take 1 capsule daily with food.", "Warning: This product cures fatigue."].join("\n"), "Пример иностранной этикетки.", { origin: "builtin_example", source_kind: "fixture" });
  });
