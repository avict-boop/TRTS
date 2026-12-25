/* Экспорт отчёта о проверке БАД в PDF (pdfmake) и Word .docx (docx).
   Обе библиотеки лежат в js/vendor и загружаются только при первом скачивании. */
(function (root) {
  "use strict";

  /** Решение по правке корректора для отчёта; запись без решения (старые данные) — по признаку «найдено в тексте». */
  const typoDecisionText = (t) => (t.decision ? t.decision.text : t.found ? "внесено в черновик (в новом макете не проверено)" : "фрагмент не найден в тексте — в черновик не внесено, исправьте вручную");

  const COLORS = { accent: "0D4A8C", text: "121A26", muted: "556172", line: "D3DAE4", head: "EEF2F7",
    critical: "C42B2B", criticalBg: "FDEDED", warning: "935F00", warningBg: "FFF4DC", ok: "157347", okBg: "E5F4EC",
    info: "5B4FB0", infoBg: "EFEDFA" };
  const LEVEL = { critical: "Нарушение", warning: "Замечание", info: "Справочно", ok: "В норме" };

  // d значащих цифр с округлением половины вверх — как в тексте замечаний движка (512,55 → 512,6, а не 512,5)
  const sig = (x, d) => { if (!x) return 0; const k = 10 ** (d - 1 - Math.floor(Math.log10(Math.abs(x)))); return Math.floor(x * k + 0.5) / k; };
  const num = (x, d = 4) => (x == null ? "—" : sig(+x, d).toLocaleString("ru-RU", { maximumFractionDigits: 3 }));
  const pct = (x) => (x == null ? "—" : Math.round(x).toLocaleString("ru-RU") + "%");
  const times = (r) => root.BadEngine.times(r);

  const PRINT_NOTE = "Предварительный отчёт программы — не является разрешением на печать. Решение о печати принимает ответственный специалист по утверждённому макету, фото этикетки и документам.";
  /** Готовность к печати: что ещё осталось сделать до решения о печати (по данным программы). */
  const OWN_LINE = new Set(["sgr_registry_error", "sgr_label_none", "sgr_label_partial"]);
  const LC_DONE = new Set(["ok", "na", "advice", "info"]);
  const LEVELS = new Set(["critical", "warning", "info", "ok"]);
  function printReadiness(r, meta = {}) {
    const c = r.counts || {}, left = [], fs = Array.isArray(r.findings) ? r.findings : [], lc = r.label_checks || [];
    // целостность отчёта (реоценка .17): нет списка замечаний, неизвестная важность, итог не «соответствует»,
    // неполный или повторяющийся список требований к этикетке — «готово» не выводится
    if (!Array.isArray(r.findings)) left.push("проверить снова: в отчёте нет списка замечаний");
    const odd = fs.filter((f) => !LEVELS.has(f.level)).length;
    if (odd) left.push(`разобрать замечания с неизвестной важностью (${odd})`);
    const want = ((root.BAD && root.BAD.data && root.BAD.data.rules && root.BAD.data.rules.label_check) || {}).items || [];
    if (lc.length) {
      const ids = lc.map((i) => i.id), miss = want.filter((w) => !ids.includes(w.id)).length, dup = ids.length - new Set(ids).size;
      if (miss) left.push(`проверить этикетку снова: в отчёте нет ${miss} пунктов списка требований`);
      if (dup) left.push(`проверить этикетку снова: пункты списка требований повторяются (${dup})`);
    }
    // счёт — и по сводке, и по самим замечаниям: отчёт со сводкой «0» и замечанием внутри не «готов»
    const count = (lv) => Math.max(c[lv] || 0, fs.filter((f) => f.level === lv).length);
    const has = (code) => fs.some((f) => f.code === code);
    // пункт с неизвестным статусом — как «уточнить вручную»; невыполненный пункт без своего замечания — тоже не готово
    const manual = lc.filter((i) => i.status === "manual" || (!LC_DONE.has(i.status) && i.status !== "fail")).length;
    const lcFail = lc.filter((i) => i.status === "fail" && !fs.some((f) => f.code === i.id || f.message === i.message)).length;
    // «реестр не ответил», «нет текста этикетки в реестре», «только часть» — отдельные пункты ниже, не в общем счёте
    const own = fs.filter((f) => f.level === "warning" && OWN_LINE.has(f.code)).length;
    const warn = Math.max(0, count("warning") - own) + lcFail;
    if (count("critical")) left.push(`устранить нарушения (${count("critical")})`);
    if (warn) left.push(`разобрать замечания (${warn})`);
    if (!lc.length) left.push("проверить этикетку по списку требований (текст этикетки не проверялся)");
    if (manual) left.push(`уточнить пункты этикетки вручную (${manual})`);
    if (meta.doseGuess) left.push("указать режим приёма (в тексте не найден или не установлен — проверьте число приёмов в сутки)");
    if (!r.registry_checked) left.push(has("sgr_registry_error") ? "сверить СГР с Единым реестром ЕАЭС (реестр не ответил — повторите проверку)"
      : "сверить СГР с Единым реестром ЕАЭС");
    else if (has("sgr_label_none") || r.sgr_label?.compared === false) left.push("сверить этикетку с утверждённой в СГР вручную (в реестре нет её текста)");
    else if (has("sgr_label_partial") || r.sgr_label?.partial === true) left.push("сверить состав с приложением к СГР вручную (в реестре только часть этикетки)");
    else if (!r.sgr_label) left.push("сверить этикетку с утверждённой в СГР (нет данных о сверке с записью реестра)");
    else if (r.sgr_label.composition_missing) left.push("сверить состав этикетки с СГР (на этикетке не найден перечень «Состав:» — состав не сравнивался)");
    else if (r.sgr_label.composition === false) left.push("сверить состав с приложением к СГР вручную (состав с записью реестра не сравнивался)");
    const doubts = (meta.doubts || []).length;
    if (doubts) left.push(`сверить с фото места, где ИИ сомневается (${doubts})`);
    // итог не «соответствует», а причина в списке не названа — «готово» всё равно не выводится
    if (!left.length && !/^СООТВЕТСТВУЕТ/.test(String(r.verdict || ""))) left.push(`итог проверки — «${r.verdict || "нет итога"}»: устранить причины`);
    return { ready: !left.length, left, note: PRINT_NOTE, status: readinessText(left) };
  }
  /** Строка готовности по списку оставшегося — одна формулировка для карточки, истории, отчётов и XLSX. */
  const readinessText = (left) => (left.length ? `Не готово к печати — осталось: ${left.join("; ")}.`
    : "Готово к печати по данным программы: замечаний нет, ручных пунктов нет, СГР сверено с реестром.");

  /** Редакции нормативных документов, по которым составлены справочники (rules.json → norm_editions): «ТР ТС 021/2011 — ред. от 22.04.2024». */
  function editions(rules = root.BAD && root.BAD.data && root.BAD.data.rules) {
    const items = rules && rules.norm_editions && Array.isArray(rules.norm_editions.items) ? rules.norm_editions.items : [];
    return items.map((i) => `${i.short} — ${i.edition ? `ред. от ${i.edition}` : "в тексте документа изменения не указаны"}`);
  }
  const EDITIONS_TITLE = "Редакции нормативных документов в справочниках программы";

  /** Единая модель отчёта для всех форматов. */
  function model(r, meta) {
    const c = r.counts;
    const kind = c.critical ? "critical" : c.warning ? "warning" : "ok";
    const doses = [...r.nutrients].sort((a, b) => b.ratio_upper - a.ratio_upper).map((n) => {
      const st = root.BadEngine.overState(n), over = st === "over";
      return { name: n.group ? `${n.name} — ${n.group}` : n.name, ingredient: n.ingredient !== n.name ? n.ingredient : "", daily: root.BadEngine.doseText(n, (x) => num(x)) + (n.regimen_min != null ? ` (при наименьшем приёме ${num(n.regimen_min)} ${n.unit})` : ""),
        adequate: n.adequate == null ? "не уст." : root.BadEngine.adequateText(n, (x) => num(x)),
        upper: n.upper == null ? "не уст." : root.BadEngine.limitText(n, (x) => num(x)) + (/^детям /.test(n.limit_note || "") ? " (дет.)" : ""),
        pctUpper: n.upper == null ? "—" : root.BadEngine.pctText(n) + "%", over, maybe: st === "maybe",
        status: (st ? (n.limit_note ? "Предел " : "ВДУ ") + root.BadEngine.overText(n) : n.unconfirmed ? "Число не подтверждено — вывод о норме не сделан"
          : n.upper == null ? "ВДУ не установлен" : "В пределах нормы")
          + (n.limit_note ? `; предел — ${n.limit_note}` : "") };
    });
    const LC = (r.label_checks || []).filter((i) => i.status !== "na");
    const LC_IDS = new Set(LC.map((i) => i.id)), LC_MSG = new Set(LC.map((i) => i.message).filter(Boolean));
    const groups = [];
    for (const [key, title] of meta.groups) {
      // замечание с тем же текстом, что у пункта проверки этикетки (% АУП), — один раз, в таблице этикетки
      const items = r.findings.filter((f) => meta.groupOf(f) === key && !LC_IDS.has(f.code) && !LC_MSG.has(f.message));
      if (items.length) groups.push({ title, items: items.sort((a, b) => (a.level === "critical" ? 0 : 1) - (b.level === "critical" ? 0 : 1)) });
    }
    const info = r.findings.filter((f) => f.level === "info" && !LC_IDS.has(f.code));  // «в норме» уже видно в таблице доз
    const LC_RES = { fail: "Замечание", advice: "Рекомендация", info: "Справочно", manual: "Нужно уточнить", ok: "Проверено без замечаний" };
    const lcOrder = ["fail", "advice", "info", "manual", "ok"];
    const label = LC.length ? {
      summary: [["Замечаний", "fail"], ["Рекомендаций", "advice"], ["Нужно уточнить", "manual"], ["Проверено без замечаний", "ok"]]
        .map(([t, st]) => [t, LC.filter((i) => i.status === st).length, st]),
      rows: [...LC].sort((a, b) => lcOrder.indexOf(a.status) - lcOrder.indexOf(b.status)).map((i) => ({
        title: i.title, status: i.status, result: LC_RES[i.status],
        note: i.status === "ok" ? "" : i.message, fix: i.fix || "",
        basis: (i.basis || "") + (i.verify ? " (текст документа не загружен — пункт уточняется)" : ""), liability: i.liability || "" })),
    } : null;
    const withAmount = r.ingredients.filter((i) => i.amount != null), listed = r.ingredients.filter((i) => i.amount == null);
    const date = meta.date || new Date();
    return {
      product: meta.product || "Без названия",
      date: date.toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }),
      fileDate: [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((x) => String(x).padStart(2, "0")).join("-"),
      verdict: r.verdict, kind, summary: meta.summary || "", print: printReadiness(r, meta),
      counts: [["Нарушений", c.critical || 0, "critical"], ["Замечаний", c.warning || 0, "warning"], ["Справочно", c.info || 0, "info"]],
      facts: [
        ["Приёмов в сутки", meta.perDay != null ? num(meta.perDay) : "—"],
        ["Количества на этикетке указаны", meta.perUnit ? "на 1 приём (таблетку, капсулу, порцию)" : "на суточную дозу"],
        ...(meta.registry ? [["СГР по Единому реестру ЕАЭС", meta.registry]] : []),
        ["Источник текста", (meta.source || "—").replace(/,?\s*\$[\d.,?]+/g, "").replace(/\s+\)/g, ")")],
        ["Состав на этикетке", [listed.length ? `${listed.length} в перечне компонентов` : "",
          withAmount.length ? `${withAmount.length} с указанным количеством` : ""].filter(Boolean).join(", ") || "—"],
      ],
      doses, groups, info, label,
      // как в приложении: исправленный текст (вставки и удаления), «исправить вручную», проверка текста ИИ, сомнения ИИ
      fixed: meta.fixed && meta.fixed.edits ? meta.fixed : null, fixManual: (meta.fixed && meta.fixed.manual) || [],
      textCheck: meta.textCheck || null, doubts: meta.doubts || [], sgrLabel: meta.sgrLabel || null,
      comps: withAmount.map((i) => ({ name: i.name, amount: `${num(i.amount)} ${i.unit}`, pct: i.label_pct != null ? num(i.label_pct) + "%" : "" })),
      compsNoAmount: r.ingredients.filter((i) => i.amount == null).map((i) => i.name),
      disclaimer: r.disclaimer, version: meta.version || "",
      // по какой редакции сделан вывод (ТЗ .20): запись истории передаёт сохранённый список, новая проверка — действующий
      editions: meta.editions || editions(),
    };
  }

  const fileName = (m, ext) => `Отчёт БАД - ${m.product.replace(/[\\/:*?"<>|«»„“”]+/g, " ").replace(/\s+/g, " ").slice(0, 60).trim()} - ${m.fileDate}.${ext}`;

  const loaded = {};
  function load(src) {
    return (loaded[src] ||= new Promise((res, rej) => {
      const s = document.createElement("script");
      s.src = src; s.onload = res;
      s.onerror = () => { delete loaded[src]; rej(new Error("Не удалось загрузить модуль отчёта. Проверьте интернет и повторите.")); };
      document.head.append(s);
    }));
  }

  // ------------------------------------------------------------------ PDF
  function pdfDefinition(m) {
    const hex = (k) => "#" + COLORS[k];
    const cell = (text, opt = {}) => ({ text, margin: [4, 4, 4, 4], ...opt });
    const head = (cols, right = (i) => i > 0) => cols.map((t, i) => cell(t, { bold: true, fontSize: 8.5, color: hex("muted"), fillColor: hex("head"), alignment: right(i) ? "right" : "left" }));
    const layout = { hLineWidth: (i, n) => (i === 0 || i === n.table.body.length ? 0.8 : 0.5), vLineWidth: () => 0,
      hLineColor: () => hex("line"), paddingLeft: () => 2, paddingRight: () => 2, paddingTop: () => 1, paddingBottom: () => 1 };
    const h2 = (t) => ({ text: t, style: "h2", headlineLevel: 1 });
    const finding = (f) => ({ margin: [0, 0, 0, 7], stack: [
      { text: [{ text: LEVEL[f.level].toUpperCase() + "  ", bold: true, fontSize: 8, color: hex(f.level === "ok" ? "ok" : f.level) }, f.message] },
      f.basis ? { text: "Основание: " + f.basis, fontSize: 8.5, color: hex("muted"), margin: [0, 2, 0, 0] } : null,
    ].filter(Boolean) });
    const box = (stack, kind) => ({ table: { widths: ["*"], body: [[{ stack, fillColor: hex(kind + "Bg"), margin: [10, 8, 10, 8] }]] },
      layout: { hLineWidth: () => 0, vLineWidth: (i) => (i === 0 ? 3 : 0), vLineColor: () => hex(kind), paddingLeft: () => 0, paddingRight: () => 0, paddingTop: () => 0, paddingBottom: () => 0 },
      margin: [0, 0, 0, 10] });

    const content = [
      { text: "Отчёт о проверке биологически активной добавки", style: "kicker" },
      { text: m.product, style: "h1" },
      { text: `Дата проверки: ${m.date}`, color: hex("muted"), fontSize: 9, margin: [0, 0, 0, 12] },
      box([{ text: m.verdict, bold: true, fontSize: 15, color: hex(m.kind === "ok" ? "ok" : m.kind) },
        m.summary ? { text: m.summary, margin: [0, 3, 0, 0] } : null,
        { margin: [0, 6, 0, 0], text: m.counts.flatMap(([t, n, k], i) => [i ? "     " : "", { text: `${t}: `, color: hex("muted") }, { text: String(n), bold: true, color: n && k !== "info" ? hex(k) : hex("text") }]) },
        { text: m.print.status, bold: true, fontSize: 9.5, color: hex(m.print.ready ? "ok" : "warning"), margin: [0, 6, 0, 0] },
        { text: m.print.note, fontSize: 8.5, color: hex("muted"), margin: [0, 2, 0, 0] },
      ].filter(Boolean), m.kind === "ok" ? "ok" : m.kind),
      h2("Исходные данные"),
      { table: { widths: [150, "*"], body: m.facts.map(([k, v]) => [cell(k, { color: hex("muted") }), cell(v)]) }, layout, margin: [0, 0, 0, 6] },
    ];
    if (m.doses.length) {
      content.push(h2("Суточные дозы и нормы"), { text: "АУП — адекватный уровень потребления, ВДУ — верхний допустимый уровень (Единые сан.-эпид. требования, прил. 5).", fontSize: 8.5, color: hex("muted"), margin: [0, 0, 0, 5] });
      content.push({ table: { headerRows: 1, dontBreakRows: true, widths: ["*", 54, 48, 52, 38, 104],
        body: [head(["Вещество", "В сутки", "АУП", "ВДУ", "% ВДУ", "Оценка"]),
          ...m.doses.map((d) => {
            const fill = d.over ? hex("criticalBg") : d.maybe ? hex("warningBg") : null;
            return [cell([{ text: d.name, bold: true }, d.ingredient ? { text: "\n" + d.ingredient, fontSize: 8, color: hex("muted") } : ""], { fillColor: fill }),
              cell(d.daily, { alignment: "right", fillColor: fill, bold: d.over }), cell(d.adequate, { alignment: "right", fillColor: fill }),
              cell(d.upper, { alignment: "right", fillColor: fill }), cell(d.pctUpper, { alignment: "right", fillColor: fill, bold: d.over, color: d.over ? hex("critical") : null }),
              cell(d.status, { alignment: "right", fillColor: fill, bold: d.over || d.maybe, color: d.over ? hex("critical") : d.maybe ? hex("warning") : hex("muted"), fontSize: 8.5 })];
          })] }, layout, margin: [0, 0, 0, 6] });
    }
    if (m.groups.length) {
      content.push(h2("Нарушения и замечания"));
      for (const g of m.groups) content.push({ text: `${g.title} (${g.items.length})`, style: "h3", headlineLevel: 1 }, ...g.items.map(finding));
    } else {
      content.push(h2("Нарушения и замечания"), { text: "По проверенным требованиям нарушений и замечаний нет.", margin: [0, 0, 0, 6] });
    }
    if (m.label) {
      const LCOL = { fail: "warning", advice: "info", info: "info", manual: "muted", ok: "ok" };
      const rows = (st) => m.label.rows.filter((x) => st.includes(x.status));
      const fixBox = (t) => ({ table: { widths: ["*"], body: [[{ stack: [{ text: "Как исправить", fontSize: 8, bold: true, color: hex("muted") }, { text: t, margin: [0, 1, 0, 0] }],
        fillColor: hex("head"), margin: [8, 5, 8, 6] }]] }, layout: "noBorders", margin: [0, 4, 0, 0] });
      const item = (x) => ({ margin: [0, 0, 0, 10], unbreakable: true, stack: [
        { text: [{ text: x.result.toUpperCase() + "  ", bold: true, fontSize: 8, color: hex(LCOL[x.status]) }, { text: x.title, bold: true }] },
        x.note ? { text: x.note, margin: [0, 2, 0, 0] } : null,
        x.fix ? fixBox(x.fix) : null,
        x.basis ? { text: "Основание: " + x.basis, fontSize: 8.5, color: hex("muted"), margin: [0, 3, 0, 0] } : null,
        x.liability ? { text: "Ответственность: " + x.liability, fontSize: 8.5, color: hex("warning"), margin: [0, 1, 0, 0] } : null,
      ].filter(Boolean) });
      content.push(h2("Проверка этикетки"), { margin: [0, 0, 0, 8], fontSize: 9.5,
        text: m.label.summary.flatMap(([t, n], i) => [i ? "     " : "", { text: `${t}: `, color: hex("muted") }, { text: String(n), bold: true }]) });
      const need = rows(["fail", "advice", "info"]);
      if (need.length) content.push({ text: `Нужно исправить (${need.length})`, style: "h3", headlineLevel: 1 }, ...need.map(item));
      const man = rows(["manual"]);
      if (man.length) content.push({ text: `Нужно уточнить (${man.length})`, style: "h3", headlineLevel: 1 },
        { ul: man.map((x) => ({ text: [{ text: x.title + ". ", bold: true }, x.note], margin: [0, 0, 0, 3] })), margin: [0, 0, 0, 6] });
      const ok = rows(["ok"]);
      if (ok.length) content.push({ text: [{ text: `Проверено без замечаний (${ok.length}): `, bold: true }, ok.map((x) => x.title).join("; ") + "."], fontSize: 9, color: hex("muted"), margin: [0, 2, 0, 8] });
    }
    if (m.sgrLabel) {
      const g = m.sgrLabel, tone = hex(g.tone === "info" ? "accent" : g.tone);
      content.push(h2("Сверка с этикеткой из СГР"),
        { text: [{ text: g.overall + "  ", bold: true, fontSize: 15, color: tone }, { text: g.levelText, bold: true },
          ` утверждённой при регистрации этикетке (СГР ${g.number})`], margin: [0, 0, 0, 6] },
        ...(g.note ? [{ text: g.note, fontSize: 9, color: hex("muted"), margin: [0, 0, 0, 6] }] : []),
        { table: { headerRows: 1, widths: [130, 62, "*"], body: [head(["Что сравнивалось", "Совпадение", "Подробно"], (i) => i === 1),
          ...g.parts.map(([t, v, n]) => [cell(t), cell(v, { alignment: "right", bold: true }), cell(n, { fontSize: 8.5, color: hex("muted") })])] },
          layout, margin: [0, 0, 0, 6] });
      const fixOl = (xs) => ({ ol: xs.map((f) => ({ text: [f.text, f.insert && f.area === "section" ? { text: `\nТекст СГР: ${f.insert}`, fontSize: 8.5, color: hex("muted") } : ""],
        margin: [0, 0, 0, 3] })), fontSize: 9.5, margin: [0, 0, 0, 6] });
      if (g.fixes.length) content.push({ text: `Что поправить, чтобы этикетка совпадала с СГР (${g.fixes.length})`, style: "h3", headlineLevel: 1 }, fixOl(g.fixes));
      if (g.minor.length) content.push({ text: `Другие отличия — по желанию, для полного совпадения (${g.minor.length})`, style: "h3", headlineLevel: 1 },
        { ...fixOl(g.minor), color: hex("muted") });
      if (g.rows.length) content.push({ text: `Отличия в составе (${g.rows.length})`, style: "h3", headlineLevel: 1 },
        { table: { headerRows: 1, widths: ["*", "*", 100], body: [head(["По СГР", "На этикетке", "Итог"], () => false),
          ...g.rows.map((r) => [cell(r.sgr, { fontSize: 8.5 }), cell(r.label, { fontSize: 8.5 }), cell(r.status, { fontSize: 8.5 })])] }, layout, margin: [0, 0, 0, 6] });
      if (g.sgrComposition) content.push({ text: "Состав, как в СГР", style: "h3" }, { text: `Состав: ${g.sgrComposition}.`, fontSize: 9, margin: [0, 0, 0, 6] });
      if (g.ai) {
        const a = g.ai, muted = { fontSize: 8.5, color: hex("muted") }, ol = (xs) => ({ ol: xs, fontSize: 9.5, margin: [0, 0, 0, 6] });
        content.push({ text: "Сверка ИИ — по смыслу", style: "h3", headlineLevel: 1 },
          { text: [{ text: a.overall + "  ", bold: true, fontSize: 13, color: hex(a.tone === "info" ? "accent" : a.tone) }, { text: a.levelText, bold: true }, a.model ? { text: `  (${a.model})`, ...muted } : ""], margin: [0, 0, 0, 4] },
          ...(a.summary ? [{ text: a.summary, fontSize: 9.5, margin: [0, 0, 0, 4] }] : []),
          ...(a.agreement.total ? [{ text: `Замечания программы (${a.agreement.total}): ИИ подтверждает ${a.agreement.confirmed}, по смыслу не отличие — ${a.agreement.falseAlarm}` +
            (a.agreement.unsure ? `, не уверен — ${a.agreement.unsure}` : "") + (a.agreement.unrated ? `, без ответа — ${a.agreement.unrated}` : "") + ".", ...muted, margin: [0, 0, 0, 4] }] : []),
          ...(a.truncated ? [{ text: "Ответ ИИ оборвался — показана только полученная часть.", fontSize: 9, color: hex("warning"), margin: [0, 0, 0, 4] }] : []),
          ...(a.incomplete && !a.truncated ? [{ text: "ИИ не разобрал разделы или не оценил состав — полное соответствие не ставится.", fontSize: 9, color: hex("warning"), margin: [0, 0, 0, 4] }] : []),
          ...(a.scoreNote ? [{ text: `Не оценено: ${a.scoreNote}.`, fontSize: 9, color: hex("warning"), margin: [0, 0, 0, 4] }] : []),
          ...(a.conflict ? [{ text: `Категория ограничена программой — ${a.conflict}.`, fontSize: 9, color: hex("warning"), margin: [0, 0, 0, 4] }] : []),
          ...(a.unverified ? [{ text: `В части разделов ИИ привёл цитаты, которых нет в тексте (${a.unverified}) — эти выводы проверьте особенно внимательно.`, fontSize: 9, color: hex("warning"), margin: [0, 0, 0, 4] }] : []));
        if (a.falseAlarms.length) content.push({ text: `Не отличие по смыслу, по мнению ИИ (${a.falseAlarms.length})`, bold: true, fontSize: 9.5, margin: [0, 2, 0, 2] },
          ol(a.falseAlarms.map((f) => ({ text: [`${f.text}`, f.comment ? { text: `\nИИ: ${f.comment}`, ...muted } : ""], margin: [0, 0, 0, 3] }))));
        if (a.missed.length) content.push({ text: `Отличия, которых нет в замечаниях программы (${a.missed.length})`, bold: true, fontSize: 9.5, margin: [0, 2, 0, 2] }, ol(a.missed));
        if (a.must.length) content.push({ text: `Что исправить, по мнению ИИ (${a.must.length})`, bold: true, fontSize: 9.5, margin: [0, 2, 0, 2] }, ol(a.must));
        if (a.optional.length) content.push({ text: `По желанию — формулировки (${a.optional.length})`, bold: true, fontSize: 9.5, margin: [0, 2, 0, 2] }, { ...ol(a.optional), color: hex("muted") });
        if (a.sections.length) content.push({ table: { headerRows: 1, widths: [90, "*", "*", 70], body: [head(["Раздел", "СГР", "Этикетка", "ИИ"], () => false),
          ...a.sections.map((x) => [cell(x.title, { fontSize: 8.5 }), cell(x.sgr || "—", { fontSize: 8.5 }), cell(x.label || "—", { fontSize: 8.5 }),
            cell(x.status + (x.comment ? `. ${x.comment}` : ""), { fontSize: 8.5 })])] }, layout, margin: [0, 2, 0, 4] });
        content.push({ text: "Мнение ИИ — подсказка: модель может ошибаться. Решение о расхождениях принимает специалист.", ...muted, margin: [0, 0, 0, 6] });
      }
    }
    if (m.fixed) {
      content.push(h2("Черновик исправлений этикетки"), { text: [
        { text: "вставлено", bold: true, color: hex("ok"), background: "#" + COLORS.okBg }, " — добавить на этикетку; ",
        { text: "зачёркнуто", decoration: "lineThrough", color: hex("critical") }, " — убрать. Это предложения: поля в [квадратных скобках] не заполнены — внесите значения из документов изготовителя."],
        fontSize: 8.5, color: hex("muted"), margin: [0, 0, 0, 6] },
        { table: { widths: ["*"], body: [[{ fillColor: "#FAFBFC", margin: [10, 8, 10, 8], fontSize: 9, lineHeight: 1.3,
          text: m.fixed.segments.map((g) => g.t === "ins" ? { text: g.s, bold: true, color: hex("ok"), background: "#" + COLORS.okBg }
            : g.t === "del" ? { text: g.s, decoration: "lineThrough", color: hex("critical") } : g.s) }]] }, layout: "noBorders", margin: [0, 0, 0, 6] });
    }
    if (m.fixManual.length) content.push({ text: `Нужны данные или решение специалиста (${m.fixManual.length})`, style: "h3", headlineLevel: 1 },
      { ul: m.fixManual.map((x) => ({ text: [{ text: x.title + ": ", bold: true }, x.message, x.fix ? { text: " Исправление: " + x.fix, italics: true } : ""], margin: [0, 0, 0, 3] })), margin: [0, 0, 0, 6] });
    if (m.textCheck) {
      const tc = m.textCheck, n = tc.typos.length + tc.translation.length + tc.unclear.length;
      content.push(h2("Проверка текста ИИ"), { text: n ? `Замечаний: ${n}${tc.model ? ` (${tc.model})` : ""}. Замечания ИИ — подсказка: проверьте их.` : "Опечаток, расхождений перевода и неясных формулировок не найдено.",
        fontSize: 9, color: hex("muted"), margin: [0, 0, 0, 6] });
      if (tc.typos.length) content.push({ text: `Опечатки (${tc.typos.length})`, style: "h3" },
        { text: "Источник — корректор ИИ. «Решение» — внесена ли правка в черновик выше; не внесённое переносить в макет нельзя без решения специалиста.", fontSize: 8, color: hex("muted"), margin: [0, 0, 0, 3] },
        { table: { headerRows: 1, widths: ["*", "*", "*", "*"],
        body: [head(["Было", "Стало", "Пояснение ИИ", "Решение"], () => false), ...tc.typos.map((t) => [cell({ text: t.wrong, decoration: "lineThrough", color: hex("critical") }),
          cell({ text: t.right, bold: t.decision ? t.decision.code === "applied" : true, color: hex(!t.decision || t.decision.code === "applied" ? "ok" : "muted") }),
          cell(t.reason || "", { fontSize: 8.5, color: hex("muted") }),
          cell(typoDecisionText(t), { fontSize: 8.5, bold: !!t.decision && t.decision.code !== "applied", color: hex(t.decision && t.decision.code !== "applied" ? "warning" : "ok") })])] }, layout, margin: [0, 0, 0, 6] });
      if (tc.translation.length) content.push({ text: `Перевод (${tc.translation.length})`, style: "h3" }, { ul: tc.translation, margin: [0, 0, 0, 3] },
        { text: "Тексты на русском и иностранном языке должны быть идентичны по содержанию (Федеральный закон № 53-ФЗ, ст. 3, ч. 2).", fontSize: 8, color: hex("muted"), margin: [0, 0, 0, 6] });
      if (tc.unclear.length) content.push({ text: `Неясные формулировки (${tc.unclear.length})`, style: "h3" }, { ul: tc.unclear, margin: [0, 0, 0, 6] });
    }
    if (m.doubts.length) content.push(h2(`Сомнения ИИ при распознавании (${m.doubts.length})`),
      { text: "Сверьте эти места с этикеткой — ИИ прочитал их неуверенно.", fontSize: 9, color: hex("muted"), margin: [0, 0, 0, 4] }, { ul: m.doubts, margin: [0, 0, 0, 6] });
    if (m.info.length) content.push(h2(`Справочно (${m.info.length})`), ...m.info.map(finding));
    if (m.comps.length || m.compsNoAmount.length) {
      content.push(h2("Состав, по которому выполнена проверка"));
      if (m.comps.length) content.push({ text: "Количества на приём — по таблице на этикетке.", fontSize: 8.5, color: hex("muted"), margin: [0, 0, 0, 5] });
      if (m.comps.length) content.push({ table: { headerRows: 1, widths: [22, "*", 70, 80],
        body: [head(["№", "Компонент", "На приём", "% АУП на этикетке"], (i) => i > 1),
          ...m.comps.map((c, i) => [cell(String(i + 1), { color: hex("muted") }), cell(c.name), cell(c.amount, { alignment: "right" }), cell(c.pct || "—", { alignment: "right", color: c.pct ? null : hex("muted") })])] },
        layout, margin: [0, 0, 0, 6] });
      if (m.compsNoAmount.length) content.push({ text: [{ text: "Перечень компонентов на этикетке: ", bold: true }, m.compsNoAmount.join(", ") + "."], fontSize: 9, margin: [0, 2, 0, 6] });
    }
    content.push({ text: m.disclaimer, fontSize: 8, color: hex("muted"), margin: [0, 14, 0, 0] });
    if (m.editions.length) content.push({ text: `${EDITIONS_TITLE}: ${m.editions.join("; ")}.`, fontSize: 7.5, color: hex("muted"), margin: [0, 4, 0, 0] });

    return {
      pageSize: "A4", pageMargins: [40, 46, 40, 50], content,
      // заголовок не остаётся один внизу страницы
      pageBreakBefore: (node, following) => node.headlineLevel === 1 &&
        (node.startPosition.top > 842 - 50 - 120 || following.filter((n) => !n.headlineLevel).length < 2),
      defaultStyle: { font: "Roboto", fontSize: 10, lineHeight: 1.2, color: hex("text") },
      styles: { kicker: { fontSize: 9, color: hex("accent"), bold: true, characterSpacing: 0.3 },
        h1: { fontSize: 20, bold: true, margin: [0, 2, 0, 2] },
        h2: { fontSize: 13, bold: true, color: hex("accent"), margin: [0, 12, 0, 6] },
        h3: { fontSize: 10.5, bold: true, margin: [0, 4, 0, 5] } },
      footer: (page, pages) => ({ margin: [40, 16, 40, 0], columns: [
        { text: `Анализатор БАД${m.version ? " · версия " + m.version : ""} · результат носит справочный характер`, fontSize: 7.5, color: hex("muted") },
        { text: `Стр. ${page} из ${pages}`, alignment: "right", fontSize: 7.5, color: hex("muted"), width: 70 }] }),
      info: { title: `Отчёт о проверке БАД — ${m.product}`, subject: m.verdict, creator: "Анализатор БАД" },
    };
  }

  async function toPdf(report, meta) {
    await load("js/vendor/pdfmake.min.js");
    await load("js/vendor/vfs_fonts.js");
    const m = model(report, meta);
    const blob = await new Promise((res) => root.pdfMake.createPdf(pdfDefinition(m)).getBlob(res));
    return { blob, name: fileName(m, "pdf") };
  }

  // ----------------------------------------------------------------- DOCX
  const XML_BAD = /[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu;
  /** Текст для XML 1.0: недопустимые символы (управляющие, одиночные суррогаты) — пробелом. */
  const xmlSafe = (text) => String(text ?? "").replace(XML_BAD, " ");
  function docxDocument(m) {
    const D = root.docx;
    const { Paragraph, TextRun, Table, TableRow, TableCell, WidthType, AlignmentType, BorderStyle, ShadingType, Footer, PageNumber, HeadingLevel } = D;
    // XML 1.0 не допускает управляющих символов (U+0007, U+0008 из текста PDF): Word не откроет файл (D13).
    // Фильтруем только при записи документа — исходный текст и отчёт не меняются.
    const run = (text, o = {}) => new TextRun({ ...o, text: xmlSafe(text) });
    const p = (children, o = {}) => new Paragraph({ children: [].concat(children).map((c) => (typeof c === "string" ? run(c) : c)), ...o });
    const none = { style: BorderStyle.NONE, size: 0, color: "FFFFFF" };
    const line = { style: BorderStyle.SINGLE, size: 4, color: COLORS.line };
    const borders = { top: line, bottom: line, left: none, right: none, insideHorizontal: line, insideVertical: none };
    const shade = (fill) => (fill ? { type: ShadingType.CLEAR, color: "auto", fill } : undefined);
    const FULL = 9906;   // ширина текста: A4 минус поля, в twips
    const dxa = (w) => Math.round((FULL * w) / 100);
    const tc = (children, o = {}) => new TableCell({ children: [].concat(children).map((c) => (c instanceof Paragraph ? c : p(c, { alignment: o.align }))),
      shading: shade(o.fill), width: o.w ? { size: dxa(o.w), type: WidthType.DXA } : undefined,
      margins: { top: 60, bottom: 60, left: 90, right: 90 } });
    const table = (rows, widths, header) => new Table({ width: { size: FULL, type: WidthType.DXA }, columnWidths: widths.map(dxa), layout: D.TableLayoutType.FIXED, borders,
      rows: rows.map((cells, ri) => new TableRow({ tableHeader: header && ri === 0, cantSplit: true,
        children: cells.map((c, i) => (c instanceof TableCell ? c : tc(c, { w: widths[i] }))) })) });
    const th = (t, w, right) => tc(run(t, { bold: true, size: 17, color: COLORS.muted }), { fill: COLORS.head, w, align: right ? AlignmentType.RIGHT : undefined });
    const h2 = (t) => p(run(t), { heading: HeadingLevel.HEADING_2 });
    const levelColor = (l) => COLORS[l === "ok" ? "ok" : l];
    const finding = (f) => [
      p([run(LEVEL[f.level].toUpperCase() + "  ", { bold: true, size: 16, color: levelColor(f.level) }), run(f.message)], { spacing: { after: f.basis ? 20 : 120 } }),
      f.basis ? p(run("Основание: " + f.basis, { size: 17, color: COLORS.muted }), { spacing: { after: 120 } }) : null,
    ].filter(Boolean);

    const kind = m.kind === "ok" ? "ok" : m.kind;
    const verdictBox = new Table({ width: { size: FULL, type: WidthType.DXA }, columnWidths: [FULL],
      borders: { top: none, bottom: none, right: none, insideHorizontal: none, insideVertical: none, left: { style: BorderStyle.SINGLE, size: 24, color: COLORS[kind] } },
      rows: [new TableRow({ children: [new TableCell({ width: { size: FULL, type: WidthType.DXA }, shading: shade(COLORS[kind + "Bg"]), margins: { top: 140, bottom: 140, left: 200, right: 200 }, children: [
        p(run(m.verdict, { bold: true, size: 30, color: COLORS[kind] })),
        ...(m.summary ? [p(run(m.summary), { spacing: { before: 60 } })] : []),
        p(m.counts.flatMap(([t, n, k], i) => [run((i ? "      " : "") + t + ": ", { color: COLORS.muted }),
          run(String(n), { bold: true, color: n && k !== "info" ? COLORS[k] : COLORS.text })]), { spacing: { before: 100 } }),
        p(run(m.print.status, { bold: true, size: 19, color: m.print.ready ? COLORS.ok : COLORS.warning }), { spacing: { before: 100 } }),
        p(run(m.print.note, { size: 17, color: COLORS.muted }), { spacing: { before: 40 } }),
      ] })] })] });

    const children = [
      p(run("ОТЧЁТ О ПРОВЕРКЕ БИОЛОГИЧЕСКИ АКТИВНОЙ ДОБАВКИ", { bold: true, size: 17, color: COLORS.accent })),
      p(run(m.product), { heading: HeadingLevel.TITLE }),
      p(run(`Дата проверки: ${m.date}`, { color: COLORS.muted, size: 18 }), { spacing: { after: 200 } }),
      verdictBox,
      h2("Исходные данные"),
      table(m.facts.map(([k, v]) => [run(k, { color: COLORS.muted }), v]), [35, 65]),
    ];
    if (m.doses.length) {
      children.push(h2("Суточные дозы и нормы"),
        p(run("АУП — адекватный уровень потребления, ВДУ — верхний допустимый уровень (Единые сан.-эпид. требования, прил. 5).", { size: 17, color: COLORS.muted }), { spacing: { after: 100 } }));
      const W = [31, 12, 11, 12, 10, 24];
      children.push(table([
        ["Вещество", "В сутки", "АУП", "ВДУ", "% ВДУ", "Оценка"].map((t, i) => th(t, W[i], i > 0)),
        ...m.doses.map((d) => {
          const fill = d.over ? COLORS.criticalBg : d.maybe ? COLORS.warningBg : undefined, R = AlignmentType.RIGHT;
          return [
            tc([p(run(d.name, { bold: true })), ...(d.ingredient ? [p(run(d.ingredient, { size: 16, color: COLORS.muted }))] : [])], { fill, w: W[0] }),
            tc(run(d.daily, { bold: d.over }), { fill, w: W[1], align: R }), tc(d.adequate, { fill, w: W[2], align: R }), tc(d.upper, { fill, w: W[3], align: R }),
            tc(run(d.pctUpper, { bold: d.over, color: d.over ? COLORS.critical : undefined }), { fill, w: W[4], align: R }),
            tc(run(d.status, { bold: d.over || d.maybe, size: 18, color: d.over ? COLORS.critical : d.maybe ? COLORS.warning : COLORS.muted }), { fill, w: W[5], align: R }),
          ];
        })], W, true));
    }
    children.push(h2("Нарушения и замечания"));
    if (m.groups.length) for (const g of m.groups) children.push(p(run(`${g.title} (${g.items.length})`), { heading: HeadingLevel.HEADING_3 }), ...g.items.flatMap(finding));
    else children.push(p("По проверенным требованиям нарушений и замечаний нет."));
    const h3 = (t) => p(run(t), { heading: HeadingLevel.HEADING_3 });
    const bullet = (runs) => p([run("•  ", { color: COLORS.muted }), ...[].concat(runs).map((r) => (typeof r === "string" ? run(r) : r))], { indent: { left: 240, hanging: 240 }, spacing: { after: 60 } });
    if (m.label) {
      const LCOL = { fail: COLORS.warning, advice: COLORS.info, info: COLORS.info, manual: COLORS.muted, ok: COLORS.ok };
      const rows = (st) => m.label.rows.filter((x) => st.includes(x.status));
      children.push(h2("Проверка этикетки"),
        p(m.label.summary.flatMap(([t, n], i) => [run((i ? "      " : "") + t + ": ", { color: COLORS.muted }), run(String(n), { bold: true })]), { spacing: { after: 160 } }));
      const need = rows(["fail", "advice", "info"]);
      if (need.length) children.push(h3(`Нужно исправить (${need.length})`));
      for (const x of need) {
        children.push(p([run(x.result.toUpperCase() + "  ", { bold: true, size: 16, color: LCOL[x.status] }), run(x.title, { bold: true })], { keepNext: true, spacing: { before: 120, after: 40 } }));
        if (x.note) children.push(p(run(x.note), { spacing: { after: 60 } }));
        if (x.fix) children.push(new Table({ width: { size: FULL, type: WidthType.DXA }, columnWidths: [FULL], borders: { top: none, bottom: none, left: none, right: none, insideHorizontal: none, insideVertical: none },
          rows: [new TableRow({ children: [new TableCell({ width: { size: FULL, type: WidthType.DXA }, shading: shade(COLORS.head), margins: { top: 80, bottom: 80, left: 140, right: 140 },
            children: [p(run("Как исправить", { bold: true, size: 16, color: COLORS.muted })), p(run(x.fix))] })] })] }));
        if (x.basis) children.push(p(run("Основание: " + x.basis, { size: 17, color: COLORS.muted }), { spacing: { before: 60, after: 20 } }));
        if (x.liability) children.push(p(run("Ответственность: " + x.liability, { size: 17, color: COLORS.warning }), { spacing: { after: 60 } }));
      }
      const man = rows(["manual"]);
      if (man.length) children.push(h3(`Нужно уточнить (${man.length})`), ...man.map((x) => bullet([run(x.title + ". ", { bold: true }), x.note])));
      const ok = rows(["ok"]);
      if (ok.length) children.push(p([run(`Проверено без замечаний (${ok.length}): `, { bold: true, color: COLORS.muted }), run(ok.map((x) => x.title).join("; ") + ".", { color: COLORS.muted, size: 18 })], { spacing: { before: 120 } }));
    }
    if (m.sgrLabel) {
      const g = m.sgrLabel, tone = COLORS[g.tone === "info" ? "accent" : g.tone];
      children.push(h2("Сверка с этикеткой из СГР"),
        p([run(g.overall + "  ", { bold: true, size: 30, color: tone }), run(g.levelText, { bold: true }), run(` утверждённой при регистрации этикетке (СГР ${g.number})`)], { spacing: { after: 120 } }));
      if (g.note) children.push(p(run(g.note, { size: 18, color: COLORS.muted }), { spacing: { after: 120 } }));
      const W = [34, 16, 50];
      children.push(table([[th("Что сравнивалось", W[0]), th("Совпадение", W[1], true), th("Подробно", W[2])],
        ...g.parts.map(([t, v, n]) => [tc(t, { w: W[0] }), tc(run(v, { bold: true }), { w: W[1], align: AlignmentType.RIGHT }), tc(run(n, { size: 18, color: COLORS.muted }), { w: W[2] })])], W, true));
      const fixPs = (xs, muted) => xs.map((f, i) => p([run(`${i + 1}. `, { color: COLORS.muted }), run(f.text, { color: muted ? COLORS.muted : undefined }),
        ...(f.insert && f.area === "section" ? [run(` Текст СГР: ${f.insert}`, { size: 17, color: COLORS.muted })] : [])], { indent: { left: 300, hanging: 300 }, spacing: { after: 60 } }));
      if (g.fixes.length) children.push(h3(`Что поправить, чтобы этикетка совпадала с СГР (${g.fixes.length})`), ...fixPs(g.fixes));
      if (g.minor.length) children.push(h3(`Другие отличия — по желанию, для полного совпадения (${g.minor.length})`), ...fixPs(g.minor, true));
      if (g.rows.length) {
        const V = [38, 38, 24];
        children.push(h3(`Отличия в составе (${g.rows.length})`), table([[th("По СГР", V[0]), th("На этикетке", V[1]), th("Итог", V[2])],
          ...g.rows.map((r) => [tc(run(r.sgr, { size: 18 }), { w: V[0] }), tc(run(r.label, { size: 18 }), { w: V[1] }), tc(run(r.status, { size: 18 }), { w: V[2] })])], V, true));
      }
      if (g.sgrComposition) children.push(h3("Состав, как в СГР"), p(run(`Состав: ${g.sgrComposition}.`, { size: 19 })));
      if (g.ai) {
        const a = g.ai, sub = (t) => p(run(t, { bold: true, size: 19 }), { spacing: { before: 80, after: 40 } });
        const num = (xs, muted) => xs.map((x, i) => p([run(`${i + 1}. `, { color: COLORS.muted }), ...(Array.isArray(x) ? x : [run(x, { color: muted ? COLORS.muted : undefined })])],
          { indent: { left: 300, hanging: 300 }, spacing: { after: 60 } }));
        children.push(h3("Сверка ИИ — по смыслу"),
          p([run(a.overall + "  ", { bold: true, size: 26, color: COLORS[a.tone === "info" ? "accent" : a.tone] }), run(a.levelText, { bold: true }),
            ...(a.model ? [run(`  (${a.model})`, { size: 17, color: COLORS.muted })] : [])], { spacing: { after: 80 } }));
        if (a.summary) children.push(p(run(a.summary, { size: 19 }), { spacing: { after: 80 } }));
        if (a.agreement.total) children.push(p(run(`Замечания программы (${a.agreement.total}): ИИ подтверждает ${a.agreement.confirmed}, по смыслу не отличие — ${a.agreement.falseAlarm}` +
          (a.agreement.unsure ? `, не уверен — ${a.agreement.unsure}` : "") + (a.agreement.unrated ? `, без ответа — ${a.agreement.unrated}` : "") + ".", { size: 18, color: COLORS.muted }), { spacing: { after: 80 } }));
        if (a.truncated) children.push(p(run("Ответ ИИ оборвался — показана только полученная часть.", { size: 18, color: COLORS.warning })));
        if (a.incomplete && !a.truncated) children.push(p(run("ИИ не разобрал разделы или не оценил состав — полное соответствие не ставится.", { size: 18, color: COLORS.warning })));
        if (a.scoreNote) children.push(p(run(`Не оценено: ${a.scoreNote}.`, { size: 18, color: COLORS.warning })));
        if (a.conflict) children.push(p(run(`Категория ограничена программой — ${a.conflict}.`, { size: 18, color: COLORS.warning })));
        if (a.unverified) children.push(p(run(`В части разделов ИИ привёл цитаты, которых нет в тексте (${a.unverified}) — эти выводы проверьте особенно внимательно.`, { size: 18, color: COLORS.warning })));
        if (a.falseAlarms.length) children.push(sub(`Не отличие по смыслу, по мнению ИИ (${a.falseAlarms.length})`),
          ...num(a.falseAlarms.map((f) => [run(f.text), ...(f.comment ? [run(` ИИ: ${f.comment}`, { size: 17, color: COLORS.muted })] : [])])));
        if (a.missed.length) children.push(sub(`Отличия, которых нет в замечаниях программы (${a.missed.length})`), ...num(a.missed));
        if (a.must.length) children.push(sub(`Что исправить, по мнению ИИ (${a.must.length})`), ...num(a.must));
        if (a.optional.length) children.push(sub(`По желанию — формулировки (${a.optional.length})`), ...num(a.optional, true));
        if (a.sections.length) {
          const S = [22, 30, 30, 18];
          children.push(table([[th("Раздел", S[0]), th("СГР", S[1]), th("Этикетка", S[2]), th("ИИ", S[3])],
            ...a.sections.map((x) => [tc(run(x.title, { size: 18 }), { w: S[0] }), tc(run(x.sgr || "—", { size: 18 }), { w: S[1] }), tc(run(x.label || "—", { size: 18 }), { w: S[2] }),
              tc(run(x.status + (x.comment ? `. ${x.comment}` : ""), { size: 18 }), { w: S[3] })])], S, true));
        }
        children.push(p(run("Мнение ИИ — подсказка: модель может ошибаться. Решение о расхождениях принимает специалист.", { size: 17, color: COLORS.muted }), { spacing: { before: 80 } }));
      }
    }
    if (m.fixed) {
      children.push(h2("Черновик исправлений этикетки"),
        p([run("вставлено", { bold: true, color: COLORS.ok, shading: { type: ShadingType.CLEAR, color: "auto", fill: COLORS.okBg } }), run(" — добавить на этикетку; ", { color: COLORS.muted, size: 18 }),
          run("зачёркнуто", { strike: true, color: COLORS.critical }), run(" — убрать. Это предложения: поля в [квадратных скобках] не заполнены — внесите значения из документов изготовителя.", { color: COLORS.muted, size: 18 })], { spacing: { after: 120 } }));
      // отрезки → абзацы (перевод строки начинает новый абзац), вставки подсвечены, удалённое зачёркнуто
      let line = [];
      const flush = () => { children.push(p(line.length ? line : [run("")], { spacing: { after: 20 } })); line = []; };
      for (const g of m.fixed.segments) {
        g.s.split("\n").forEach((piece, i) => {
          if (i) flush();
          if (!piece) return;
          line.push(g.t === "ins" ? run(piece, { bold: true, color: COLORS.ok, shading: { type: ShadingType.CLEAR, color: "auto", fill: COLORS.okBg }, size: 19 })
            : g.t === "del" ? run(piece, { strike: true, color: COLORS.critical, size: 19 }) : run(piece, { size: 19 }));
        });
      }
      if (line.length) flush();
    }
    if (m.fixManual.length) children.push(h3(`Нужны данные или решение специалиста (${m.fixManual.length})`),
      ...m.fixManual.map((x) => bullet([run(x.title + ": ", { bold: true }), x.message, ...(x.fix ? [run(" Исправление: " + x.fix, { italics: true })] : [])])));
    if (m.textCheck) {
      const t = m.textCheck, n = t.typos.length + t.translation.length + t.unclear.length;
      children.push(h2("Проверка текста ИИ"), p(run(n ? `Замечаний: ${n}${t.model ? ` (${t.model})` : ""}. Замечания ИИ — подсказка: проверьте их.` : "Опечаток, расхождений перевода и неясных формулировок не найдено.", { color: COLORS.muted, size: 18 }), { spacing: { after: 120 } }));
      if (t.typos.length) {
        const W = [22, 22, 26, 30];
        children.push(h3(`Опечатки (${t.typos.length})`),
          p(run("Источник — корректор ИИ. «Решение» — внесена ли правка в черновик выше; не внесённое переносить в макет нельзя без решения специалиста.", { size: 16, color: COLORS.muted })),
          table([[th("Было", W[0]), th("Стало", W[1]), th("Пояснение ИИ", W[2]), th("Решение", W[3])],
          ...t.typos.map((x) => { const ok = !x.decision || x.decision.code === "applied";
            return [tc(run(x.wrong, { strike: true, color: COLORS.critical }), { w: W[0] }), tc(run(x.right, { bold: ok, color: ok ? COLORS.ok : COLORS.muted }), { w: W[1] }),
              tc(run(x.reason || "", { size: 18, color: COLORS.muted }), { w: W[2] }), tc(run(typoDecisionText(x), { size: 18, bold: !ok, color: ok ? COLORS.ok : COLORS.warning }), { w: W[3] })]; })], W, true));
      }
      if (t.translation.length) children.push(h3(`Перевод (${t.translation.length})`), ...t.translation.map((x) => bullet(x)),
        p(run("Тексты на русском и иностранном языке должны быть идентичны по содержанию (Федеральный закон № 53-ФЗ, ст. 3, ч. 2).", { size: 16, color: COLORS.muted })));
      if (t.unclear.length) children.push(h3(`Неясные формулировки (${t.unclear.length})`), ...t.unclear.map((x) => bullet(x)));
    }
    if (m.doubts.length) children.push(h2(`Сомнения ИИ при распознавании (${m.doubts.length})`),
      p(run("Сверьте эти места с этикеткой — ИИ прочитал их неуверенно.", { size: 18, color: COLORS.muted })), ...m.doubts.map((x) => bullet(x)));
    if (m.info.length) children.push(h2(`Справочно (${m.info.length})`), ...m.info.flatMap(finding));
    if (m.comps.length || m.compsNoAmount.length) {
      children.push(h2("Состав, по которому выполнена проверка"));
      if (m.comps.length) children.push(p(run("Количества на приём — по таблице на этикетке.", { size: 17, color: COLORS.muted }), { spacing: { after: 100 } }));
      const W = [7, 55, 17, 21], R = AlignmentType.RIGHT;
      if (m.comps.length) children.push(table([
        [th("№", W[0]), th("Компонент", W[1]), th("На приём", W[2], true), th("% АУП на этикетке", W[3], true)],
        ...m.comps.map((c, i) => [tc(run(String(i + 1), { color: COLORS.muted }), { w: W[0] }), tc(c.name, { w: W[1] }),
          tc(c.amount, { w: W[2], align: R }), tc(run(c.pct || "—", { color: c.pct ? undefined : COLORS.muted }), { w: W[3], align: R })])], W, true));
      if (m.compsNoAmount.length) children.push(p([run("Перечень компонентов на этикетке: ", { bold: true }), run(m.compsNoAmount.join(", ") + ".")], { spacing: { before: 120 } }));
    }
    children.push(p(run(m.disclaimer, { size: 16, color: COLORS.muted }), { spacing: { before: 300 } }));
    if (m.editions.length) children.push(p(run(`${EDITIONS_TITLE}: ${m.editions.join("; ")}.`, { size: 15, color: COLORS.muted }), { spacing: { before: 80 } }));

    return new D.Document({
      creator: "Анализатор БАД", title: xmlSafe(`Отчёт о проверке БАД — ${m.product}`), description: xmlSafe(m.verdict),
      styles: {
        default: { document: { run: { font: "Calibri", size: 21, color: COLORS.text }, paragraph: { spacing: { after: 60, line: 264 } } } },
        paragraphStyles: [
          { id: "Title", name: "Title", basedOn: "Normal", next: "Normal", run: { size: 40, bold: true, color: COLORS.text }, paragraph: { spacing: { before: 40, after: 40 } } },
          { id: "Heading2", name: "Heading 2", basedOn: "Normal", next: "Normal", quickFormat: true, run: { size: 26, bold: true, color: COLORS.accent }, paragraph: { spacing: { before: 320, after: 120 }, keepNext: true } },
          { id: "Heading3", name: "Heading 3", basedOn: "Normal", next: "Normal", quickFormat: true, run: { size: 22, bold: true }, paragraph: { spacing: { before: 160, after: 80 }, keepNext: true } },
        ],
      },
      sections: [{
        properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 1000, bottom: 1000, left: 1000, right: 1000 } } },
        footers: { default: new Footer({ children: [p([
          run(`Анализатор БАД${m.version ? " · версия " + m.version : ""} · результат носит справочный характер      Стр. `, { size: 15, color: COLORS.muted }),
          new TextRun({ children: [PageNumber.CURRENT], size: 15, color: COLORS.muted }), run(" из ", { size: 15, color: COLORS.muted }),
          new TextRun({ children: [PageNumber.TOTAL_PAGES], size: 15, color: COLORS.muted })])] }) },
        children,
      }],
    });
  }

  async function toDocx(report, meta) {
    await load("js/vendor/docx.min.js");
    const m = model(report, meta);
    const blob = await root.docx.Packer.toBlob(docxDocument(m));
    return { blob: new Blob([blob], { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }), name: fileName(m, "docx") };
  }

  root.BadExport = { model, toPdf, toDocx, fileName, pdfDefinition, printReadiness, readinessText, editions, EDITIONS_TITLE, PRINT_NOTE };
})(typeof window !== "undefined" ? window : globalThis);
