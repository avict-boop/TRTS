  // ---------- автокопирование для аудита (ТЗ §12): архив — на сервер программы, оттуда — в закрытое хранилище ----------
  // Без ручного скачивания: запуск регистрируется при старте; после завершения и после каждой новой ревизии (поздний реестр,
  // сверка ИИ, правка) архив той же формы, что по кнопке «Скачать», уходит на сервер. Профиль задаёт сервер: при полном
  // журнале (BAD_AUDIT_CAPTURE=full) — «Полный» с оригиналами и ответами ИИ, и все устройства ведут полный журнал;
  // архив больше лимита сервера — запасным профилем «Для внешнего аудита».
  // Очередь на устройстве (localStorage) переживает перезагрузку и офлайн. Ключей хранилища у браузера нет.
  // Отправка не меняет статусы проверки и печати и не запускает анализ.
  const AUD_OUTBOX = "auditOutbox", AUD_SENT = "auditSent";
  // undefined — сервер ещё не ответил; null — сервера программы нет (GitHub Pages) или он не знает об автокопировании
  const auditSrv = () => (window.BAD.server ? window.BAD.server.audit_delivery || null : window.BAD.serverChecked ? null : undefined);
  const deliveryOn = () => { const a = auditSrv(); return !!(a && a.enabled); };
  const outbox = () => store.get(AUD_OUTBOX, []);
  const saveOutbox = (l) => store.set(AUD_OUTBOX, l.filter((x) => Date.now() - x.at < 7 * 864e5).slice(-300));
  let outboxTimer = 0, outboxBusy = false;
  const scheduleOutbox = (ms) => { clearTimeout(outboxTimer); outboxTimer = setTimeout(processOutbox, Math.max(50, ms)); };
  function auditQueue(kind, id, extra = {}, delay = 4000) {
    if (auditSrv() === null || (auditSrv() && !auditSrv().enabled)) return;    // сервера нет или автокопирование выключено
    const l = outbox().filter((x) => !(x.kind === kind && x.id === id));
    l.push({ kind, id, at: Date.now(), attempts: 0, next_at: Date.now() + delay, ...extra });
    saveOutbox(l);
    scheduleOutbox(delay);
  }
  async function sendAudit(x) {
    if (x.kind === "register") {
      const r = await fetch("api/audit/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(x.meta || { run_id: x.id }) });
      return { status: r.status, body: await r.json().catch(() => ({})) };
    }
    const scope = x.kind === "batch" ? { kind: "batch", batch: auditBatches()[x.id] || null, runs: [] } : { kind: "single", runs: [x.id], related: true };
    if (x.kind === "batch" && !scope.batch) return { status: 410, body: { error: "сводка пакета не сохранена" } };
    const a = auditSrv() || {}, lim = a.max_zip || 50 * 1048576;
    const profs = (Array.isArray(a.profiles) && a.profiles.length ? a.profiles : ["external"]).filter((p) => p === "internal" || p === "external");
    if (!profs.length) profs.push("external");
    let b;
    for (let i = 0; i < profs.length; i++) {
      try { b = await auditBuild(scope, profs[i], false); }
      catch (e) { return { status: e.empty ? 410 : 500, body: { error: e.message } }; }
      if (b.zipBytes.length <= lim || i === profs.length - 1) break;
      dbg(`Автокопирование для аудита: архив профиля «${profs[i]}» ${(b.zipBytes.length / 1048576).toFixed(1)} МБ больше лимита сервера ` +
        `(${Math.round(lim / 1048576)} МБ) — отправляется профилем «${profs[i + 1]}»`, "warn");
    }
    if (b.collected.pending.length) return { status: 425, body: { error: "проверка ещё выполняется — отправится окончательная ревизия" } };
    if (!b.chk.ok) return { status: 422, body: { error: "архив не прошёл проверку целостности", problems: b.chk.problems.slice(0, 5) } };
    const r = await fetch("api/audit/deliver", { method: "POST", headers: { "Content-Type": "application/zip", "X-Audit-Filename": b.built.name }, body: b.zipBytes });
    const body = await r.json().catch(() => ({}));
    if (r.status === 200 || r.status === 202) {
      auditJournalAdd(b);              // кнопка «Скачать» той же ревизии вернёт этот же архив (та же ссылка на прежний)
      const sent = store.get(AUD_SENT, {});
      for (const id of b.built.manifest.runs) sent[id] = { export_id: b.built.export_id, sha256: b.sha, at: new Date().toISOString(), state: body.state || "queued" };
      store.set(AUD_SENT, Object.fromEntries(Object.entries(sent).slice(-500)));
    }
    return { status: r.status, body, export_id: b.built.export_id };
  }
  async function processOutbox(force = false) {
    if (outboxBusy) return;
    if (auditSrv() === undefined) return scheduleOutbox(5000);            // ждём ответа сервера (/api/health)
    if (!deliveryOn()) { if (outbox().length) saveOutbox([]); return; }
    outboxBusy = true;
    try {
      for (const x of outbox()) {
        if (!force && x.next_at > Date.now()) continue;
        if (!navigator.onLine) break;
        let res;
        try { res = await sendAudit(x); } catch (e) { res = { status: 0, body: { error: e.message } }; }
        const l = outbox(), cur = l.find((y) => y.kind === x.kind && y.id === x.id && y.at === x.at);
        if (!cur) continue;                                               // за время отправки поставлена новая ревизия
        const ok = res.status === 200 || res.status === 202, final = ok || [409, 410, 413, 422, 503].includes(res.status);
        if (final) {
          saveOutbox(l.filter((y) => y !== cur));
          if (!ok) dbg(`Автокопирование для аудита: ${x.kind} ${x.id} не отправлен — ${res.body.error || res.status}`, res.status === 503 || res.status === 410 ? "info" : "warn");
          else if (x.kind !== "register") dbg(`Автокопирование для аудита: ${x.kind === "batch" ? "пакет" : "запуск"} ${x.id} → ${res.export_id} (${res.body.state || "принят"})`);
        } else {
          cur.attempts++;
          cur.next_at = Date.now() + (res.status === 425 ? 30000 : Math.min(30000 * 2 ** (cur.attempts - 1), 3600000));
          cur.last_error = res.body.error || `HTTP ${res.status}`;
          if (res.status === 425 && cur.attempts > 40) saveOutbox(l.filter((y) => y !== cur));    // так и не завершился — отправит восстановление
          else saveOutbox(l);
        }
      }
    } finally {
      outboxBusy = false;
      const l = outbox();
      if (l.length) scheduleOutbox(Math.min(...l.map((x) => x.next_at)) - Date.now());
      auditDeliveryView();
    }
  }
  AUD.listen((type, id, meta) => {          // синтетические запуски тоже уходят — в индексе они отмечены source_kind и считаются отдельно
    if (type === "start") auditQueue("register", id, { meta: { run_id: id, started_at: meta.created_at, entry: meta.entry, batch_id: meta.batch_id,
      item_id: meta.item_id, source_kind: meta.source_kind, app_version: APP_VERSION } }, 300);
    else if (type === "settle") auditQueue("run", id, {}, 8000);     // пауза: отчёты PDF/Word готовятся сразу после результата — уйдут одной выгрузкой
  });
  /** Пакет завершён: сводный архив пакета (все позиции) — после архивов позиций. */
  const auditDeliverBatch = (batchId) => auditQueue("batch", batchId, {}, 12000);
  addEventListener("online", () => { clearTimeout(outboxTimer); outboxTimer = setTimeout(() => processOutbox(true), 1000); });   // связь вернулась — не ждать паузы
  /** Полный журнал по решению сервера — на всех устройствах. Без ответа сервера (офлайн) действует последняя известная политика. */
  function applyAuditPolicy() {
    if (!window.BAD.server) return auditFullView();
    const a = window.BAD.server.audit_delivery || null, full = !!(a && a.enabled && a.capture === "full");
    const was = store.get("auditCapturePolicy", null) === "full";
    if (full) {
      if (!was) store.set("auditCapturePolicy", "full");
      if (AUD.config.capture !== "full") { AUD.setCapture("full"); dbg("Журнал аудита: сервер включил полный журнал — оригиналы и ответы ИИ записываются для всех новых проверок"); }
    } else if (was) {
      store.set("auditCapturePolicy", null);
      AUD.setCapture(store.get("auditCapture", "basic"));
      dbg(`Журнал аудита: полный журнал на сервере выключен — объём записи по настройке устройства (${AUD.config.capture === "full" ? "полный" : "основной"})`);
    }
    auditFullView();
  }
  window.BAD.auditHealth = () => { applyAuditPolicy(); scheduleOutbox(500); };   // ответ /api/health пришёл — можно отправлять

  /** Состояние автокопирования в настройках: последняя доставка, очередь сервера и устройства, ошибка, «Повторить отправку». */
  async function auditDeliveryView() {
    const box = $("set-audit-delivery");
    if (!box) return;
    const a = auditSrv();
    if (!a) { box.hidden = true; return; }
    box.hidden = false;
    const txt = $("set-audit-delivery-text"), btn = $("set-audit-retry");
    if (!a.enabled) { txt.textContent = a.problem ? `Не настроено: ${a.problem}.` : "Не настроено на сервере (нет закрытого хранилища) — архивы скачиваются вручную."; btn.hidden = true; return; }
    let s = null;
    try { const r = await fetch("api/audit/status", { cache: "no-store" }); if (r.ok) s = await r.json(); } catch { /* офлайн */ }
    const local = outbox().filter((x) => x.kind !== "register").length;
    const fmt = (x) => (x ? new Date(x).toLocaleString("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "ещё не было");
    if (!s) { txt.textContent = `Включено (${a.repo || "закрытое хранилище"}). Сервер не ответил${local ? `; ждут отправки с этого устройства: ${local}` : ""}.`; btn.hidden = !local; return; }
    const acc = { untested: "не проверен", readable: "читается", partial_access: "частично", denied: "нет доступа" }[(s.auditor_access || {}).status] || "не проверен";
    const parts = [`Включено → ${s.repo} (${s.branch}).`, `Последняя доставка: ${fmt(s.last_success_at)}.`,
      `В очереди сервера: ${s.pending}${s.counts.blocked ? `, остановлено: ${s.counts.blocked}` : ""}${s.counts.failed ? `, не принято: ${s.counts.failed}` : ""}.`,
      local ? `Ждут отправки с этого устройства: ${local}.` : "", s.last_error && (s.counts.blocked || s.counts.retry_wait || s.counts.failed) ? `Ошибка: ${s.last_error}` : "",
      `Доступ аудитора (подключение GitHub в ChatGPT): ${acc}.`];
    txt.textContent = parts.filter(Boolean).join(" ");
    btn.hidden = !(local || s.counts.blocked || s.counts.retry_wait || s.counts.failed);
  }
  {
    const btn = $("set-audit-retry");
    if (btn) btn.addEventListener("click", async () => {
      btn.disabled = true;
      try { await fetch("api/audit/retry", { method: "POST" }); } catch { /* офлайн — останется в очереди устройства */ }
      await processOutbox(true);
      btn.disabled = false;
      auditDeliveryView();
    });
    addEventListener("hashchange", () => { if (location.hash === "#settings") auditDeliveryView(); });
  }
