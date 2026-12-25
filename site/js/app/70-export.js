  // ---------- отчёт: PDF / Word ---------------------------------------------------------
  // iPhone (особенно сайт, установленный на экран «Домой») не даёт скачать файл, если между нажатием
  // и сохранением прошло время. Поэтому файлы готовятся заранее, сразу после проверки, а по нажатию
  // отдаются без ожидания: на iPhone — через системное меню «Поделиться» (там «Сохранить в Файлы»),
  // на Android и компьютере — обычным скачиванием.
  const IS_IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const STANDALONE = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  const MIME = { pdf: "application/pdf", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" };
  let files = {};                         // kind → { promise, out: { blob, name, file, url } }
  function resetFiles() {
    for (const f of Object.values(files)) { f.dead = true; if (f.out) URL.revokeObjectURL(f.out.url); }
    files = {};
  }
  /** Снимок отчёта до генерации: реестр и ИИ дописывают в тот же объект, пока файл готовится в фоне. */
  function snapshot(o) {
    try { return structuredClone(o); } catch { return JSON.parse(JSON.stringify(o)); }
  }
  /** Ревизия, итог и состав замечаний — если что-то из этого сменилось, файл устарел. */
  const stamp = (rep, run) => JSON.stringify([run ? run.id : null, run ? run.meta.revision_id || null : null, rep && rep.verdict, rep && rep.counts,
    rep && (rep.findings || []).length, rep && (rep.nutrients || []).map((n) => [n.nutrient_id, n.daily_amount])]);
  class StaleFile extends Error {}
  /** Подготовить файл (один раз на результат). Готовый файл без изменений отдаётся, только если отчёт и ревизия
   *  те же, что были в начале: иначе он не записывается в журнал аудита и не показывается (D12). */
  function prepare(kind) {
    if (files[kind]) return files[kind].promise;
    const entry = files[kind] = {};
    const forReport = report, owner = curRun, t = performance.now();
    const rev = owner ? owner.meta.revision_id || null : null, before = stamp(report, owner);
    const frozen = snapshot(report), meta = exportMeta();
    const readiness = BadExport.printReadiness(frozen, { doubts: aiDoubts(), doseGuess: reportGuess }).status;
    entry.promise = (kind === "pdf" ? BadExport.toPdf : BadExport.toDocx)(frozen, meta).then(({ blob, name }) => {
      if (entry.dead || files[kind] !== entry || forReport !== report || owner !== curRun || stamp(report, owner) !== before)
        throw new StaleFile("Результат изменился, пока готовился файл — готовлю заново");
      const file = new File([blob], name, { type: MIME[kind] });
      entry.out = { blob, name, file, url: URL.createObjectURL(file) };
      auditOutput(owner, kind, blob, name, { readiness, revision_id: rev });
      dbg(`Отчёт ${kind.toUpperCase()} готов: ${name} (ревизия ${rev || "—"}), ${(blob.size / 1024).toFixed(0)} КБ за ${Math.round(performance.now() - t)} мс`);
      return entry.out;
    }).catch((e) => { if (files[kind] === entry) delete files[kind]; throw e; });
    return entry.promise;
  }
  /** Подготовить файл; если за время подготовки результат сменился — ещё раз уже для нового (до 3 попыток). */
  async function prepareCurrent(kind) {
    for (let i = 0; ; i++) {
      try { return await prepare(kind); } catch (e) { if (!(e instanceof StaleFile) || i >= 2 || !report) throw e; }
    }
  }
  /** Отдать готовый файл — вызывается прямо в обработчике нажатия, без ожидания. */
  const KIND_LABEL = { pdf: "PDF", docx: "Word", xlsx: "Excel", zip: "архив" };
  async function deliver(kind, out, viaShare, st = $("export-status")) {
    const canShareFile = navigator.canShare && navigator.share && navigator.canShare({ files: [out.file] });
    if (canShareFile && (viaShare || IS_IOS || STANDALONE)) {
      try {
        await navigator.share({ files: [out.file], title: out.name });
        dbg(`Отчёт ${kind.toUpperCase()} передан через «Поделиться»`);
        return showExportDone(kind, out, "", st);
      } catch (e) {
        if (e && e.name === "AbortError") return showExportDone(kind, out, "", st);   // пользователь закрыл меню
        dbg(`«Поделиться» недоступно (${e && e.name}): скачиваю обычным способом`, "warn");
      }
    }
    const a = el("a", { href: out.url, download: out.name });
    document.body.append(a); a.click(); a.remove();
    dbg(`Отчёт ${kind.toUpperCase()}: скачивание ${out.name}`);
    showExportDone(kind, out, `Сохранено: ${out.name}`, st);
  }
  /** Под кнопками — что произошло и запасная ссылка «Открыть», если файл не сохранился. */
  function showExportDone(kind, out, msg, st = $("export-status")) {
    const label = KIND_LABEL[kind] || "файл";
    st.replaceChildren(...[msg ? el("span", {}, msg + ". ") : null,
      el("a", { href: out.url, target: "_blank", rel: "noopener", download: IS_IOS ? null : out.name }, `Открыть ${label}`),
      el("span", {}, IS_IOS ? " — если файл не сохранился: откройте и нажмите «Поделиться» → «Сохранить в Файлы»." : " — если файл не скачался.")].filter(Boolean));
  }
  async function exportReport(kind, viaShare = false) {
    const st = $("export-status");
    const ready = files[kind] && files[kind].out;
    if (ready) return deliver(kind, ready, viaShare);              // файл уже готов — сразу, в рамках нажатия
    const btns = [...document.querySelectorAll(".export-btns button")];
    btns.forEach((b) => (b.disabled = true));
    st.textContent = kind === "pdf" ? "Готовлю PDF…" : "Готовлю документ Word…";
    try {
      const out = await prepareCurrent(kind);
      if (IS_IOS || STANDALONE) {
        // после ожидания iPhone уже не считает действие нажатием пользователя — нужна ещё одна кнопка
        st.replaceChildren(el("span", {}, "Файл готов. "), el("button", { type: "button", class: "btn primary small",
          onclick: () => deliver(kind, out, viaShare) }, kind === "pdf" ? "Сохранить PDF" : "Сохранить Word"));
        st.querySelector("button").focus();
      } else deliver(kind, out, viaShare);
    } catch (e) {
      dbg(`Отчёт не создан: ${e.stack || e.message}`, "error");
      st.textContent = ""; showError(e.message || String(e));
    } finally { btns.forEach((b) => (b.disabled = false)); }
  }
  /** Сразу после проверки — подготовить PDF и Word в фоне, чтобы нажатие сохраняло мгновенно. */
  function prefetchFiles() {
    resetFiles();
    const go = () => { if (!report) return; prepare("pdf").then(() => prepare("docx")).catch((e) => dbg(`Фоновая подготовка отчёта: ${e.message}`, e instanceof StaleFile ? "info" : "warn")); };
    (window.requestIdleCallback || ((f) => setTimeout(f, 400)))(go);
  }

  /** Отчёт текстом: как в приложении — исправленный текст, «исправить вручную», проверка текста ИИ, сомнения ИИ. */
  function reportMarkdown() {
    // готовность к печати — сразу под итогом, как на экране и в PDF/Word
    const pr = BadExport.printReadiness(report, { doubts: aiDoubts(), doseGuess: reportGuess });
    const md = BadEngine.toMarkdown(report).split("\n"), at = md.findIndex((l) => l.startsWith("**Итог:**"));
    md.splice(at + 1, 0, "", `**${pr.status}**`, "", `_${pr.note}_`);
    const out = [md.join("\n")];
    const sl = sgrLabelFact();
    if (sl) {
      out.push("", "## Сверка с этикеткой из СГР", "", `**${sl.overall}** — ${sl.levelText} утверждённой при регистрации этикетке (СГР ${sl.number})`, "",
        ...(sl.note ? [`_${sl.note}_`, ""] : []),
        ...sl.parts.map(([t, v, n]) => `- ${t}: **${v}** — ${n}`));
      const items = (xs) => xs.map((f, i) => `${i + 1}. ${f.text}${f.insert && f.area === "section" ? `  \n   _Текст СГР: ${f.insert}_` : ""}`);
      if (sl.fixes.length) out.push("", "### Что поправить, чтобы этикетка совпадала с СГР", "", ...items(sl.fixes));
      if (sl.minor.length) out.push("", "### Другие отличия — по желанию, для полного совпадения", "", ...items(sl.minor));
      if (sl.rows.length) out.push("", "### Отличия в составе", "", "| По СГР | На этикетке | Итог |", "|---|---|---|",
        ...sl.rows.map((r) => `| ${r.sgr.replace(/\|/g, "/")} | ${r.label.replace(/\|/g, "/")} | ${r.status} |`));
      if (sl.sgrComposition) out.push("", "### Состав, как в СГР", "", `Состав: ${sl.sgrComposition}.`);
      const a = sl.ai;
      if (a) {
        const ag = a.agreement, num = (xs) => xs.map((x, i) => `${i + 1}. ${x}`);
        out.push("", "### Сверка ИИ — по смыслу", "", `**${a.overall}** — ${a.levelText}${a.model ? ` (${a.model})` : ""}`);
        if (a.summary) out.push("", a.summary);
        if (ag.total) out.push("", `_Замечания программы (${ag.total}): ИИ подтверждает ${ag.confirmed}, по смыслу не отличие — ${ag.falseAlarm}` +
          (ag.unsure ? `, не уверен — ${ag.unsure}` : "") + (ag.unrated ? `, без ответа — ${ag.unrated}` : "") + "._");
        if (a.truncated) out.push("", "**Внимание:** ответ ИИ оборвался — показана только полученная часть.");
        if (a.incomplete && !a.truncated) out.push("", "**Внимание:** ИИ не разобрал разделы или не оценил состав — полное соответствие по такому ответу не ставится.");
        if (a.scoreNote) out.push("", `**Не оценено:** ${a.scoreNote}.`);
        if (a.conflict) out.push("", `**Внимание:** категория ограничена программой — ${a.conflict}.`);
        if (a.unverified) out.push("", `**Внимание:** в части разделов ИИ привёл цитаты, которых нет в тексте (${a.unverified}) — эти выводы проверьте особенно внимательно.`);
        if (a.falseAlarms.length) out.push("", "**Не отличие по смыслу, по мнению ИИ:**", "", ...num(a.falseAlarms.map((f) => `${f.text}${f.comment ? `  \n   _ИИ: ${f.comment}_` : ""}`)));
        if (a.missed.length) out.push("", "**Отличия, которых нет в замечаниях программы:**", "", ...num(a.missed));
        if (a.must.length) out.push("", "**Что исправить, по мнению ИИ:**", "", ...num(a.must));
        if (a.optional.length) out.push("", "**По желанию — формулировки:**", "", ...num(a.optional));
        if (a.sections.length) out.push("", "| Раздел | СГР | Этикетка | ИИ |", "|---|---|---|---|",
          ...a.sections.map((x) => `| ${[x.title, x.sgr || "—", x.label || "—", x.status + (x.comment ? `. ${x.comment}` : "")].map((v) => v.replace(/\|/g, "/").replace(/\n/g, " ")).join(" | ")} |`));
        out.push("", "_Мнение ИИ — подсказка: модель может ошибаться. Решение о расхождениях принимает специалист._");
      }
    }
    const fx = fixedFor(report, lastProduct, acceptedTypos());
    if (fx && fx.edits) out.push("", "## Черновик исправлений этикетки", "", "_**жирным** — добавить на этикетку, ~~зачёркнуто~~ — убрать_", "",
      fx.segments.map((g) => g.t === "ins" ? g.s.split("\n").map((x) => (x ? `**${x}**` : x)).join("\n") : g.t === "del" ? `~~${g.s}~~` : g.s).join(""));
    if (fx && fx.manual.length) out.push("", "### Нужны данные или решение специалиста", "", ...fx.manual.map((x) => `- **${x.title}:** ${x.message}${x.fix ? ` _Исправление: ${x.fix}_` : ""}`));
    if (aiText && aiText.data) {
      const d = aiText.data;
      out.push("", "## Проверка текста ИИ", "");
      if (d.typos.length) out.push("**Опечатки** (источник — корректор ИИ; решение по каждой):", ...d.typos.map((t) => `- ~~${t.wrong}~~ → **${t.right}**${t.reason ? ` — ${t.reason}` : ""} — _${typoDecision(t).text}_`), "");
      if (d.translation.length) out.push("**Перевод:**", ...d.translation.map((x) => `- ${x}`), "");
      if (d.unclear.length) out.push("**Неясные формулировки:**", ...d.unclear.map((x) => `- ${x}`), "");
      if (!d.typos.length && !d.translation.length && !d.unclear.length) out.push("Замечаний нет.");
    }
    const dbt = aiDoubts();
    if (dbt.length) out.push("", "## Сомнения ИИ при распознавании", "", ...dbt.map((x) => `- ${x}`));
    const eds = BadExport.editions();
    if (eds.length) out.push("", `## ${BadExport.EDITIONS_TITLE}`, "", ...eds.map((x) => `- ${x}`));
    return out.join("\n");
  }
  async function shareReport() {
    if (navigator.share && navigator.canShare) return exportReport("pdf", true);
    const md = reportMarkdown();
    try {
      await navigator.clipboard.writeText(md);
      showError(""); $("export-status").textContent = "Отчёт скопирован в буфер обмена.";
    } catch { downloadReport(); }
  }
  function downloadReport() {
    const blob = new Blob([reportMarkdown()], { type: "text/markdown" });
    auditOutput(curRun, "md", blob, "анализ-бад.md", { readiness: BadExport.printReadiness(report, { doubts: aiDoubts(), doseGuess: reportGuess }).status });
    const a = el("a", { href: URL.createObjectURL(blob), download: "анализ-бад.md" });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
