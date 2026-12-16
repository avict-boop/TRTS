  // ---------- выгрузка для аудита: окно, сборка архива, скачивание (js/auditexport.js) ----------
  // Сборка не вызывает ИИ, не меняет историю и не пишет в журнал запуска: та же ревизия → тот же архив и SHA-256.
  const AUDIT_EXPORTS = "auditExports";
  let auditDlg = null;
  const auditBatches = () => { try { return JSON.parse(localStorage.getItem("auditBatches") || "{}"); } catch { return {}; } };
  /** Что ещё выполняется: запуск без результата или ревизия с ожидающими этапами (реестр). */
  function auditPending(r) {
    const revs = r.files.filter((f) => /^revisions\/V\d+(\.\d+)?\.json$/.test(f.path)).map((f) => f.data)
      .sort((a, b) => Number(String(a.revision_id).slice(1)) - Number(String(b.revision_id).slice(1)));
    const last = revs[revs.length - 1];
    if (r.meta.run_status === "running" && !last) return [`${r.meta.run_id}: обработка`];
    return last && last.provisional && r.meta.run_status === "running" ? (last.pending || []).map((p) => `${r.meta.run_id}: ${p === "registry" ? "реестр СГР" : p}`) : [];
  }
  /** Запуски, вложения, пакеты и старые записи истории для выбранного охвата. */
  async function auditCollect(o) {
    await AUD.flush();
    const all = await AUD.list();
    const byId = new Map(all.map((m) => [m.run_id, m]));
    const ids = new Set((o.runs || []).filter((id) => byId.has(id)));
    if (o.batch && o.batch.batch_id) for (const m of all) if (m.batch_id === o.batch.batch_id) ids.add(m.run_id);
    if (o.period) for (const m of all) if (m.created_at >= o.period.from && m.created_at <= o.period.to) ids.add(m.run_id);
    if (o.related) for (const id of [...ids]) {          // прежние редакции: цепочка parent_run_id
      let m = byId.get(id), guard = 0;
      while (m && m.parent_run_id && guard++ < 30) { if (byId.has(m.parent_run_id)) ids.add(m.parent_run_id); m = byId.get(m.parent_run_id); }
    }
    const runs = [];
    for (const id of ids) { const r = await AUD.load(id); if (r) runs.push(r); }
    const blobs = {};
    for (const sha of new Set(runs.flatMap((r) => r.blobs))) { const b = await AUD.getBlob(sha); if (b) blobs[sha] = b; }
    // свой пакет — целиком; контекст пакета у отдельной позиции — без имён и источников других позиций
    const stored = auditBatches(), batches = [];
    if (o.batch) batches.push(o.batch);
    for (const bid of new Set(runs.map((r) => r.meta.batch_id).filter(Boolean))) {
      if (o.batch && o.batch.batch_id === bid) continue;
      const b = stored[bid];
      if (!b) continue;
      const mine = new Set(runs.filter((r) => r.meta.batch_id === bid).map((r) => r.meta.item_id));
      batches.push({ ...b, items: b.items.map((it) => (mine.has(it.item_id) ? it : { item_id: it.item_id, index: it.index, state: it.state, context_only: true })) });
    }
    const missing = (o.runs || []).filter((id) => !byId.has(id));
    return { runs, blobs, batches, legacy: o.legacy || [], missing, pending: runs.flatMap(auditPending) };
  }
  async function auditResources() {
    const resources = [], errors = [];
    for (const n of DATA_FILES) {
      try { const r = await fetch(`data/${n}.json`); if (!r.ok) throw new Error(`HTTP ${r.status}`); resources.push({ name: n, text: await r.text() }); }
      catch (e) { errors.push(`справочник ${n}: ${e.message}`); }
    }
    return { resources, errors };
  }
  /** Собрать архив: profile external|internal, snapshot — промежуточный снимок с перечнем ожидающего. */
  async function auditBuild(o, profile, snapshot) {
    const c = await auditCollect(o);
    if (!c.runs.length && !c.legacy.length && !c.batches.length) throw Object.assign(new Error("для выбранного нет записей журнала"), { empty: true });
    const { resources, errors } = await auditResources();
    const srv = window.BAD.server || null, appInfo = srv && srv.app ? srv.app : null;
    const key = [profile, "|", ...c.runs.map((r) => r.meta.run_id).sort(), "|", ...c.legacy.map((h) => h.id), "|", ...c.batches.map((b) => b.batch_id)].join(",");
    const journal = store.get(AUDIT_EXPORTS, []);
    const opts = { runs: c.runs, blobs: c.blobs, profile, legacy: c.legacy, batches: c.batches, resources, resourceErrors: errors, failures: AUD.failures,
      app: { version: APP_VERSION, build: APP_BUILD, git_commit: appInfo && appInfo.commit || null,
        git_commit_reason: appInfo ? (appInfo.commit ? null : "сервер не знает ревизию (установлен не из git)") : srv ? "сервер старой версии не сообщает ревизию" : "сервер программы недоступен" },
      server: srv ? { version: srv.version || (appInfo && appInfo.version) || null, commit: appInfo && appInfo.commit || null, registry: srv.registry ? srv.registry.ok ?? null : null } : null,
      client: (() => { const e = envSnapshot(); return { device_category: e.device_category, browser_engine: e.browser_engine, screen_class: e.screen_class, language: e.language,
        time_zone: e.time_zone, pwa_standalone: e.pwa_standalone, online: e.online, storage: AUD.storageKind() }; })(),
      // охват одиночной проверки и пакета — по ID (без подписи окна): кнопка «Скачать» и автокопирование дают один и тот же архив
      scope: { kind: o.kind || "single", title: /^(single|batch)$/.test(o.kind || "single") ? null : o.title || null, period: o.period || null,
        runs: (o.runs || []).slice() },
      snapshot: snapshot ? { mode: "snapshot", at: new Date().toISOString(), pending: c.pending } : null };
    let built = BadAuditExport.build(opts);
    // предыдущая выгрузка того же охвата; повторная выгрузка той же ревизии — тот же архив (и та же ссылка)
    const same = journal.find((x) => x.export_id === built.export_id);
    const prev = same ? same.previous_export_id : (journal.find((x) => x.key === key) || {}).export_id || null;
    if (prev) built = BadAuditExport.build({ ...opts, previous_export_id: prev });
    const fflate = await loadFflate();
    const zipBytes = BadAuditExport.zip(built, fflate.zipSync);
    const chk = BadAuditExport.check(fflate.unzipSync(zipBytes));
    const sha = await sha256Of(zipBytes);
    return { built, zipBytes, chk, sha, key, collected: c, prev };
  }
  function auditJournalAdd(b) {
    const list = store.get(AUDIT_EXPORTS, []).filter((x) => x.export_id !== b.built.export_id);
    list.unshift({ export_id: b.built.export_id, previous_export_id: b.prev, key: b.key, sha256: b.sha, name: b.built.name, at: new Date().toISOString(),
      profile: b.built.profile, completeness: b.built.completeness, runs: b.built.manifest.runs });
    store.set(AUDIT_EXPORTS, list.slice(0, 200));
  }
  let fflateP = null;
  const loadFflate = () => (window.fflate ? Promise.resolve(window.fflate) : (fflateP ||= new Promise((res, rej) => {
    const sc = document.createElement("script"); sc.src = "js/vendor/fflate.min.js";
    sc.onload = () => res(window.fflate); sc.onerror = () => { fflateP = null; rej(new Error("не загрузился модуль ZIP (js/vendor/fflate.min.js)")); };
    document.head.append(sc);
  })));
  const kb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} МБ` : `${Math.max(1, Math.round(n / 1024))} КБ`);

  /** Окно «Скачать для аудита»: охват, профиль, снимок или ожидание, сводка до скачивания, проверка целостности. */
  async function auditDialog(o = {}) {
    if (!auditDlg) { auditDlg = el("dialog", { class: "aud-dlg", "aria-labelledby": "aud-h" }); document.body.append(auditDlg); }
    const d = auditDlg;
    store.set("auditNoticeSeen", true);
    let profile = "external",   // полный внутренний — только явным выбором в этом окне (не запоминается)
        snapshot = false, ready = null, waitTimer = 0, scope = { ...o };
    const st = el("p", { class: "export-status hint", role: "status", "aria-live": "polite" });
    const summary = el("div", { class: "aud-sum" });
    const waitBox = el("div", { class: "aud-wait", hidden: "" });
    const dl = el("button", { type: "button", class: "btn primary", disabled: "" }, icon("share"), "Скачать для аудита (.zip)");
    const radio = (name, value, checked, text, note, on) => el("label", { class: "check" },
      el("input", { type: "radio", name, value, checked: checked ? "" : null, onchange: on }), el("span", {}, el("b", {}, text), note ? el("small", { class: "hint" }, " " + note) : null));
    const prof = el("fieldset", { class: "set-group" }, el("legend", {}, "Что включить"),
      radio("aud-prof", "external", profile === "external", "Для внешнего аудита", "— без секретов; телефоны, ИНН, ФИО ИП, имена файлов заменены псевдонимами; без оригиналов и необработанных ответов ИИ",
        () => { profile = "external"; rebuild(); }),
      radio("aud-prof", "internal", profile === "internal", "Полный внутренний", "— с сохранёнными оригиналами и ответами ИИ (если включён полный журнал). Секреты не включаются никогда",
        () => { profile = "internal"; rebuild(); }));
    // история: выбранные записи или период
    let histBox = null;
    if (o.kind === "history") {
      const hist = history(), sel = new Set();
      const fmt = (x) => new Date(x).toLocaleString("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
      const periodOf = (v) => { const to = new Date(), from = new Date(to); if (v === "day") from.setHours(0, 0, 0, 0); else from.setDate(from.getDate() - Number(v)); return { from: from.toISOString(), to: to.toISOString() }; };
      const apply = (v) => {
        if (v === "sel") {
          const picked = hist.filter((h) => sel.has(h.id));
          scope = { ...o, period: null, runs: picked.filter((h) => h.run_id).map((h) => h.run_id), legacy: picked.filter((h) => !h.run_id), related: true,
            title: `История: выбрано ${picked.length}` };
        } else if (v === "all") scope = { ...o, period: { from: "0000", to: "9999" }, legacy: hist.filter((h) => !h.run_id), runs: [], title: "Весь сохранённый журнал" };
        else { const p = periodOf(v); scope = { ...o, period: p, runs: [], legacy: hist.filter((h) => !h.run_id && h.date >= p.from && h.date <= p.to),
          title: `За период: ${fmt(p.from)} — ${fmt(p.to)}` }; }
        pick.hidden = v !== "sel"; rebuild();
      };
      let cur = "sel";
      const pick = el("ul", { class: "aud-pick" }, ...hist.slice(0, 150).map((h) => el("li", {}, el("label", { class: "check" },
        el("input", { type: "checkbox", onchange: (e) => { if (e.target.checked) sel.add(h.id); else sel.delete(h.id); if (cur === "sel") apply("sel"); } }),
        el("span", {}, `${h.product} · ${fmt(h.date)}${h.run_id ? "" : " · без журнала (старая запись)"}`)))));
      histBox = el("fieldset", { class: "set-group" }, el("legend", {}, "Охват"),
        ...[["sel", "Выбранные записи"], ["day", "Сегодня"], ["7", "7 дней"], ["30", "30 дней"], ["all", "Всё сохранённое"]].map(([v, t]) =>
          radio("aud-period", v, v === "sel", t, v === "sel" ? "— отметьте ниже; прежние редакции добавятся сами" : v === "all" ? "— включая неуспешные запуски" : "— все запуски периода, включая неуспешные",
            () => { cur = v; apply(v); })), pick);
      scope = { ...o, runs: [], legacy: [], title: "История: ничего не выбрано" };
    }
    async function rebuild() {
      ready = null; dl.disabled = true; clearInterval(waitTimer);
      summary.replaceChildren(el("p", { class: "hint" }, el("span", { class: "spinner", "aria-hidden": "true" }), " Собираю архив…"));
      st.textContent = "";
      try {
        const b = await auditBuild(scope, profile, snapshot);
        ready = b;
        const m = b.built.manifest, c = b.collected;
        const red = JSON.parse(new TextDecoder().decode(b.built.files.get("redactions.json").bytes)).items;
        const excluded = red.filter((x) => x.kind !== "pseudonymized").length;
        const origins = Object.values(c.blobs).filter((x) => x.bytes && /^original/.test(x.sensitivity || "")).length;
        const dates = c.runs.map((r) => r.meta.created_at).concat(c.legacy.map((h) => h.date)).filter(Boolean).sort();
        summary.replaceChildren(
          el("ul", { class: "plain-list" },
            el("li", {}, `Позиций: ${m.counts.rows} (запусков ${m.counts.runs}${m.counts.legacy ? `, старых записей истории ${m.counts.legacy}` : ""}${c.batches.length ? `, пакетов ${c.batches.length}` : ""})`),
            el("li", {}, `Файлов в архиве: ${m.files.length + 1}, объём ${kb(b.zipBytes.length)} (без сжатия ${kb(b.built.size)})`),
            el("li", {}, `Период: ${dates.length ? `${new Date(dates[0]).toLocaleString("ru-RU")} — ${new Date(dates[dates.length - 1]).toLocaleString("ru-RU")}` : "—"}`),
            el("li", {}, `Режим: ${profile === "external" ? "для внешнего аудита (обезличено)" : "полный внутренний"}; оригиналов в архиве: ${profile === "external" ? 0 : origins}`),
            el("li", {}, `Исключено или недоступно: ${excluded}; расхождений: ${m.counts.conflicts}; ошибок: ${m.counts.errors}`),
            el("li", {}, `Полнота: ${{ complete: "полный", partial: "неполный", legacy_partial: "старые записи — неполный" }[m.completeness] || m.completeness}${m.completeness_reasons.length ? ` — ${m.completeness_reasons.slice(0, 3).join("; ")}${m.completeness_reasons.length > 3 ? "…" : ""}` : ""}`),
            c.missing.length ? el("li", {}, `Журнал не найден для ${c.missing.length} запуск(ов) — удалён по сроку хранения или записан на другом устройстве`) : null,
            el("li", {}, b.chk.ok ? `Целостность проверена: ${b.chk.files} файлов, SHA-256 и ссылки сходятся` : `Проверка целостности: ${b.chk.problems.length} проблем — ${b.chk.problems.slice(0, 2).map((p) => `${p.path}: ${p.reason}`).join("; ")}`)),
          el("p", { class: "hint" }, `Архив ${b.built.name}. SHA-256: ${b.sha.slice(0, 16)}…`));
        waitBox.hidden = !c.pending.length;
        if (c.pending.length) waitBox.replaceChildren(el("p", {}, el("b", {}, "Проверка ещё выполняется: "), c.pending.join("; ")),
          radio("aud-wait", "snap", true, "Сохранить текущий снимок", "— с точным моментом отсечения и перечнем ожидающего", () => { snapshot = true; rebuild(); }),
          radio("aud-wait", "wait", false, "Дождаться завершения", "— не дольше 90 секунд, затем снимок", () => waitFinal()));
        if (c.pending.length && !snapshot) { snapshot = true; return rebuild(); }
        dl.disabled = false;
      } catch (e) {
        if (e.empty) { summary.replaceChildren(el("p", { class: "hint" }, "Нечего выгружать: отметьте записи выше или выберите период.")); return; }
        summary.replaceChildren(el("p", { class: "hint" }, `Архив не собран: ${e.message}`));
        dbg(`Выгрузка для аудита: ${e.stack || e.message}`, "error");
      }
    }
    function waitFinal() {
      const t0 = Date.now();
      dl.disabled = true;
      summary.replaceChildren(el("p", { class: "hint" }, el("span", { class: "spinner", "aria-hidden": "true" }), " Жду завершения проверки…"));
      clearInterval(waitTimer);
      waitTimer = setInterval(async () => {
        const c = await auditCollect(scope);
        if (!c.pending.length) { clearInterval(waitTimer); snapshot = false; return rebuild(); }
        if (Date.now() - t0 > 90000) { clearInterval(waitTimer); snapshot = true; st.textContent = "Ожидание прекращено через 90 с — сохранён снимок с перечнем ожидающего."; return rebuild(); }
      }, 1500);
    }
    dl.onclick = () => {
      if (!ready) return;
      const file = new File([ready.zipBytes], ready.built.name, { type: "application/zip" });
      const out = { blob: file, name: ready.built.name, file, url: URL.createObjectURL(file) };
      auditJournalAdd(ready);
      dbg(`Выгрузка для аудита: ${ready.built.name}, ${ready.built.export_id}, SHA-256 ${ready.sha}`);
      deliver("zip", out, false, st);
    };
    d.replaceChildren(
      el("h2", { id: "aud-h" }, "Скачать для аудита"),
      el("p", { class: "hint" }, o.title || "", " Архив читается без сервера и ключей: этапы, расчёты, проверки, обращения к ИИ, реестр, расхождения и ошибки."),
      histBox, prof, waitBox, summary, st,
      el("div", { class: "actions" }, dl, el("button", { type: "button", class: "btn ghost", onclick: () => { clearInterval(waitTimer); d.close(); } }, "Закрыть")));
    d.addEventListener("close", () => clearInterval(waitTimer), { once: true });
    if (typeof d.showModal === "function") d.showModal(); else d.setAttribute("open", "");
    rebuild();
  }

  /** Переключатель «Полный журнал»: при полном журнале на сервере — отмечен, заблокирован, с пояснением. */
  function auditFullView() {
    const full = $("set-audit-full"), note = $("set-audit-full-srv");
    if (!full) return;
    const pol = store.get("auditCapturePolicy", null) === "full";
    full.checked = AUD.config.capture === "full";
    full.disabled = pol;
    if (note) note.hidden = !pol;
  }
  // ---------- настройки журнала ----------
  {
    const full = $("set-audit-full"), days = $("set-audit-days");
    if (full) {
      auditFullView();
      full.addEventListener("change", () => {
        if (store.get("auditCapturePolicy", null) === "full") return auditFullView();      // решение сервера — не меняется на устройстве
        const c = full.checked ? "full" : "basic"; store.set("auditCapture", c); AUD.setCapture(c);
        dbg(`Журнал аудита: объём записи — ${c === "full" ? "полный (с оригиналами и ответами ИИ) для следующих проверок" : "основной"}`); });
    }
    if (days) {
      days.value = String(AUD.config.retentionDays);
      days.addEventListener("change", () => { const n = Number(days.value) || 30; store.set("auditDays", n); AUD.setRetention(n); });
    }
    const hb = $("hist-audit");
    if (hb) hb.addEventListener("click", () => auditDialog({ kind: "history", title: "Выберите записи истории или период." }));
  }
