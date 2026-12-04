  // ---------- шаг 3: распознанное в виде таблицы и разделов -------------------------------
  const UNITS = ["мг", "мкг", "г", "МЕ", "КОЕ"];
  const HEADER_RE = /^\s*([A-Za-zА-ЯЁа-яё][^:]{1,60}?)\s*:\s*(.*)$/u;

  /** Текст этикетки → разделы по заголовкам «Рекомендации: …», «Противопоказания: …» (без блока состава). */
  function splitSections(text, compositionBlock) {
    const skip = new Set(String(compositionBlock).split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
    const out = [];
    let cur = { title: "", body: [] };
    for (const line of String(text).split(/\r?\n/)) {
      const t = line.trim();
      if (!t || skip.has(t)) continue;
      const m = HEADER_RE.exec(t);
      if (m && !/\d\s*$/.test(m[1])) {
        if (cur.title || cur.body.length) out.push(cur);
        cur = { title: m[1], body: m[2] ? [m[2]] : [] };
      } else cur.body.push(t);
    }
    if (cur.title || cur.body.length) out.push(cur);
    return out.map((x) => ({ title: x.title, body: x.body.join("\n") }));
  }

  /** Приёмов в сутки по тексту: «по 2 капсулы 2 раза в день» → 4. */

  function compRow(c = {}) {
    const unit = el("select", { "aria-label": "Единица" }, el("option", { value: "" }, "ед."),
      ...UNITS.map((u) => { const o = el("option", { value: u }, u); if (u === c.unit) o.selected = true; return o; }));
    const row = el("div", { class: "comp-row" },
      el("input", { type: "text", class: "c-name", value: c.name || "", "aria-label": "Компонент", placeholder: "Название" }),
      el("input", { type: "text", class: "c-amount", value: c.amount != null ? String(c.amount).replace(".", ",") : "",
        inputmode: "decimal", "aria-label": "Количество", placeholder: "кол-во" }),
      unit,
      el("input", { type: "text", class: "c-pct", value: c.label_pct != null ? String(c.label_pct).replace(".", ",") : "",
        inputmode: "decimal", "aria-label": "% АУП на этикетке", placeholder: "—" }),
      el("button", { type: "button", class: "c-del", "aria-label": "Удалить компонент", title: "Удалить",
        onclick: () => { row.remove(); countComps(); } }, "×"));
    row.querySelector(".c-name").addEventListener("input", countComps);
    // раздел этикетки (0 — «Состав», 1+ — таблицы содержания): по нему строки суммируются или сверяются
    row.dataset.block = String(c.block || 0);
    if (c.role) row.dataset.role = c.role;
    return row;
  }
  /** Перечень состава («Состав: инозит; тримагния цитрат; …») — без количеств по определению: количества стоят в таблице.
      У каждого компонента — что с ним: количество есть в таблице / вспомогательное вещество / действительно не указано. */
  function annotateList() {
    if (!engine) return;
    // шаблон из rules.json написан для Python: \w и \b там понимают русские буквы, в JS — нет
    const tech = new RegExp(window.BAD.data.rules.tech_function.pattern.replace(/\\w/g, "[\\p{L}\\p{N}_]").replace(/\\b/g, "(?<![\\p{L}\\p{N}_])"), "iu");
    const head = (name) => name.replace(/\s*[([].*$/s, "").trim() || name;
    const nutrientOf = (name) => engine.findNutrient(head(name)) || engine.findNutrient(name);
    const inTable = new Map(), byName = new Map(), low = (x) => head(x).toLowerCase().replace(/ё/g, "е");
    for (const r of $("comp-list").children) {
      const name = r.querySelector(".c-name").value, n = nutrientOf(name);
      const line = `${name} ${r.querySelector(".c-amount").value} ${r.querySelector("select").value}`.trim();
      if (n && !inTable.has(n.id)) inTable.set(n.id, line);
      if (!byName.has(low(name))) byName.set(low(name), line);   // вещества вне справочника норм (глутатион)
    }
    let ok = 0, aux = 0, miss = 0;
    for (const r of $("comp-list-2").children) {
      r.querySelector(".c-note")?.remove();
      const name = r.querySelector(".c-name").value, n = nutrientOf(name);
      let note = null;
      if (r.dataset.role === "excipient" || tech.test(name) || (n && n.min_15 === false && !inTable.has(n.id))) { note = el("small", { class: "c-note aux" }, "вспомогательное вещество"); aux++; }
      else if (n && inTable.has(n.id)) { note = el("small", { class: "c-note ok" }, `✓ в таблице: ${inTable.get(n.id)}`); ok++; }
      else if (byName.has(low(name))) { note = el("small", { class: "c-note ok" }, `✓ в таблице: ${byName.get(low(name))}`); ok++; }
      else if (n) { note = el("small", { class: "c-note warn" }, `⚠ ${n.name}: количество не указано`); miss++; }
      if (note) r.append(note);
    }
    $("comp-more-sum").textContent = [ok ? `${ok} — количество в таблице` : "", aux ? `${aux} вспомогательных` : "",
      miss ? `${miss} без количества` : ""].filter(Boolean).join(", ") || "— строка «Состав:», количества — в таблице выше";
    if (miss) $("comp-more").open = true;
  }
  const countComps = () => {
    $("comp-count").textContent = `(${$("comp-list").children.length})`;
    $("comp-more-count").textContent = `(${$("comp-list-2").children.length})`;
    $("comp-more").hidden = !$("comp-list-2").children.length;
  };
  $("comp-add").addEventListener("click", () => { const r = compRow(); $("comp-list").append(r); r.querySelector("input").focus(); countComps(); });

  function secRow(sec) {
    const ta = el("textarea", { rows: String(Math.min(6, Math.max(1, Math.ceil(sec.body.length / 45)))), "aria-label": sec.title || "Текст" });
    ta.value = sec.body;
    return el("div", { class: "sec-row" }, el("input", { type: "text", class: "s-title", value: sec.title, placeholder: "Без заголовка", "aria-label": "Заголовок раздела" }), ta);
  }

  /** Текст без фото (буфер, ручной ввод, пример): прежнее фото к нему не относится. */
  function fromText(text, note) {
    layoutNote = ""; $("layout-note").hidden = true;
    setPkgMode(false);
    currentAI = null; restoredFacts = null;
    currentFile = null;
    if (photoUrl) URL.revokeObjectURL(photoUrl);
    photoUrl = null;
    return toReview(text, note);
  }

  /** Шаг 3: разобрать текст на компоненты и разделы, показать для проверки и правки. */
  async function toReview(text, note) {
    await dataReady;
    if (!engine) return;
    $("raw-text").value = text;
    lastSource = note || "";
    // скриншот сайта: блоки «Похожие товары», «Отзывы»… содержат чужие составы — разбираем без них
    const prep = BadTextPrep.stripWebNoise(text);
    if (prep.removed.length) dbg(`Убраны блоки сайта: ${prep.removed.join(", ")}`);
    text = prep.text;
    const nm = /«\s*([^»\n]{2,60}?)\s*»/.exec(text);
    if (!$("pname").value.trim() || toReview.autoName === $("pname").value) $("pname").value = toReview.autoName = nm ? `«${nm[1]}»` : "";
    const block = engine.extractComposition(text);
    const product = engine.productFromText(text);
    dbg(`Разбор для проверки: ${product.ingredients.length} компонентов`);
    // сначала — с количеством (это проверяется по нормам), остальные — свёрнутым списком
    $("comp-list").replaceChildren(...product.ingredients.filter((i) => i.amount != null).map(compRow));
    $("comp-list-2").replaceChildren(...product.ingredients.filter((i) => i.amount == null).map(compRow));
    $("comp-more").open = !$("comp-list").children.length;
    countComps();
    annotateList();
    const secs = splitSections(text, block === text ? "" : block);
    $("sec-list").replaceChildren(...(secs.length ? secs : [{ title: "", body: "" }]).map(secRow));
    $("sec-count").textContent = secs.length ? `(${plural(secs.length, "раздел", "раздела", "разделов")})` : "";
    reviewSecs.init = secsNow().join("\n"); reviewSecs.block = block === text ? "" : block;
    const d = BadTextPrep.dosing(text);
    $("perday").value = d.perDay; $("perunit").checked = d.perUnit;
    $("perday-hint").textContent = d.note ? `${d.note}. Проверьте.`
      : d.from ? `Определено по тексту: «${d.from.slice(0, 90)}». Проверьте.` : "Укажите, сколько таблеток/капсул/порций принимается в сутки.";
    const cleaned = prep.removed.length ? ` Убраны блоки сайта с другими товарами: ${prep.removed.join(", ")}.` : "";
    $("review-note").textContent = `${layoutNote ? layoutNote + " " : ""}${note || ""}${cleaned} Проверьте названия и числа — особенно количества и единицы. Исправьте прямо в полях, затем нажмите «Проверить состав».`;
    showError("");
    hasReview = true; dropReport();
    showStep(3);
    focusStep(3);
  }
  /** Шаг «Текст» из анкеты ИИ: вещества и дозы — от ИИ, текст этикетки — для проверки маркировки. */
  let currentAI = null;
  async function toReviewAI(ex) {
    await toReview(ex.data.transcript || "", ex.note);
    const p = productFromAI(ex);
    $("comp-list").replaceChildren(...p.ingredients.filter((i) => i.amount != null).map(compRow));
    $("comp-list-2").replaceChildren(...p.ingredients.filter((i) => i.amount == null).map((i) => {
      return compRow(i); }));   // роль (действующее/вспомогательное) — от ИИ
    $("comp-more").open = !$("comp-list").children.length;
    countComps(); annotateList();
    if (p.sections.length) $("sec-list").replaceChildren(...p.sections.map((x) => secRow({ title: x.title, body: x.text })));
    reviewSecs.init = secsNow().join("\n");
    if (p.name) $("pname").value = toReview.autoName = p.name;
    $("perday").value = p.units_per_day; $("perunit").checked = p.amounts_per_unit;
    const d = ex.data.dosing || {}, b = ex.data.amount_basis || {};
    $("perday-hint").textContent = `ИИ: ${p.basisNote.replace(/\.$/, "")}.${b.evidence ? ` «${b.evidence}».` : ""}${d.evidence ? ` Приём: «${d.evidence.slice(0, 120)}».` : ""} Проверьте.`;
    const warn = ex.checks.filter((c) => c.level === "warning");
    // сомнения ИИ — списком в заметном блоке, а не одним абзацем
    const msgs = [...new Set(warn.map((c) => c.message.replace(/^ИИ сомневается:\s*/, "").replace(/\.+$/, "")))];
    $("review-note").replaceChildren(document.createTextNode(`${layoutNote ? layoutNote + " " : ""}${ex.note} Сверьте названия и числа с фото и нажмите «Проверить состав».`),
      ...(msgs.length ? [el("div", { class: "doubts" }, el("strong", {}, `Проверьте по фото (${msgs.length})`),
        el("ul", {}, ...msgs.slice(0, 8).map((m) => el("li", {}, m))))] : []));
    currentAI = ex;
  }
  $("reparse").addEventListener("click", () => { currentAI = null; toReview($("raw-text").value, "Текст разобран заново правилами (без ИИ)."); });
  $("restart").addEventListener("click", () => {
    currentFile = null; hasReview = false; $("paste-zone").value = ""; $("pname").value = "";
    if (photoUrl) URL.revokeObjectURL(photoUrl);
    photoUrl = null; dropReport();
    showStep(1); focusStep(1);
  });

  const num = (v) => { const x = parseFloat(String(v).replace(/\s/g, "").replace(",", ".")); return isFinite(x) ? x : null; };

  /** Проценты суточной потребности, которые ИИ нашёл на этикетке (АУП, РУСП, НФП): таблица в разделы этикетки не входит,
      а для проверки маркировки («указан ли % суточной потребности») они нужны. */
  function aiPercentLines() {
    if (!currentAI) return [];
    const a = (currentAI.data.actives || []).filter((x) => x.percent != null && x.percent_basis && x.percent_basis !== "не указан");
    return a.length ? ["Процент суточной потребности на этикетке: " + a.map((x) => `${x.name_ru || x.name} — ${x.percent}% от ${x.percent_basis}`).join("; ")] : [];
  }
  /** Собрать продукт из отредактированных полей (а не из сырого текста). */
  // разделы текста на шаге «Текст»: какими были после разбора (чтобы понять, правил ли их пользователь)
  const reviewSecs = { init: null, block: "" };
  const secsNow = () => [...$("sec-list").children].map((r) => {
    const t = r.querySelector(".s-title").value.trim(), b = r.querySelector("textarea").value.trim();
    return t ? `${t}: ${b}` : b;
  }).filter(Boolean);
  function productFromReview() {
    const ingredients = [...$("comp-list").children, ...$("comp-list-2").children].map((r) => {
      const name = r.querySelector(".c-name").value.trim(), amount = num(r.querySelector(".c-amount").value);
      const unit = amount != null ? r.querySelector("select").value || null : null;
      return { name, amount: unit ? amount : null, unit, label_pct: num(r.querySelector(".c-pct").value),
        raw: `${name}${unit ? ` ${amount} ${unit}` : ""}`, block: +r.dataset.block || 0,
        ...(r.dataset.role ? { role: r.dataset.role } : {}) };
    }).filter((i) => i.name);
    const comp = "Состав:\n" + ingredients.map((i) => `${i.name}${i.unit ? ` — ${i.amount} ${i.unit}` : ""}` +
      `${i.label_pct != null ? ` (${i.label_pct}% от АУП)` : ""}`).join("\n");
    const secs = secsNow();
    const perDay = num($("perday").value);
    // текст для проверки этикетки — исходный (там видно, есть ли надпись «Состав», рядом ли функция у E-кода);
    // если разделы на шаге «Текст» исправлены — разделы + исходный состав
    const base = BadTextPrep.stripWebNoise($("raw-text").value).text.trim();
    const labelText = !base ? [...secs, comp] : secs.join("\n") !== reviewSecs.init ? [...secs, reviewSecs.block || comp] : [base];
    return { name: $("pname").value.trim() || "Без названия", ingredients, units_per_day: perDay ?? 0, amounts_per_unit: $("perunit").checked,
      // ИИ: маркировка — по полному тексту этикетки (разделы ИИ не включают заголовок, СГР, изготовителя), плюс правки разделов
      label_text: [...labelText, ...aiPercentLines()].join("\n"),
      // что ИИ увидел на изображении упаковки: знак ЕАС и код «Честный знак»
      facts: currentAI ? factsFromAI(currentAI) : restoredFacts };
  }

  // ---------- шаг 4: проверка -----------------------------------------------------------
  async function run() {
    showError("");
    await dataReady;
    if (!engine) return;
    const product = productFromReview();
    if (!product.ingredients.length) { showError("Добавьте хотя бы один компонент состава"); return; }
    dbg(`=== Проверка: ${product.ingredients.length} компонентов, ${product.units_per_day} приёмов/сут ===`);
    const ta = performance.now();
    report = engine.analyze(product); stale = false; labelTypos = []; aiText = null;
    lastProduct = product; regState = null;
    if (currentAI) currentAI.log.final = { note: "что проверено после правки на шаге «Текст»", verdict: report.verdict, counts: report.counts,
      product: { name: product.name, units_per_day: product.units_per_day, amounts_per_unit: product.amounts_per_unit,
        ingredients: product.ingredients.filter((i) => i.amount != null).map((i) => ({ name: i.name, amount: i.amount, unit: i.unit, label_pct: i.label_pct })) },
      findings: report.findings.filter((f) => f.level !== "ok").map((f) => `${f.level} ${f.code}: ${f.message}`) };
    saveHistory(product);
    if (runHook) runHook(report, product);
    dbg(`Проверка заняла ${Math.round(performance.now() - ta)} мс`);
    filter = "all";
    render();
    showStep(4);
    $("step-3").hidden = false;     // поля остаются доступны для правки и повторной проверки
    if (matchMedia("(max-width: 899px)").matches) scrollToEl($("result"));
    $("verdict-title").focus({ preventScroll: true });
    checkRegistry(report, product);
  }
  $("go").addEventListener("click", run);
