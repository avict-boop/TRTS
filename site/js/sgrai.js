/* Сверка этикетки с утверждённой при регистрации (СГР) с помощью ИИ — по смыслу, в дополнение к сверке программы (sgrlabel.js).
   ИИ получает: текст утверждённой этикетки из записи реестра, поля записи, текст этикетки и замечания программы (с номерами).
   Отвечает JSON: оценка по смыслу, разделы, состав, вердикт по каждому замечанию программы, что программа пропустила, что исправить.
   Здесь — запрос и проверка ответа (без сети): цитаты ИИ сверяются с исходными текстами, номера замечаний — со списком программы. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.BadSgrAI = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const SECTION_STATUS = ["same", "wording", "differs", "missing", "not_in_registry"];
  const ORDER = ["same", "differs", "unknown"];
  const VERDICT = ["confirmed", "false_alarm", "unsure"];
  const PRIORITY = ["must", "optional"];
  const LEVELS = [[97, "full", "полностью соответствует"], [85, "mostly", "в основном соответствует"], [60, "partial", "частично соответствует"], [0, "low", "существенно отличается"]];

  const SgrLabel = () => (typeof BadSgrLabel !== "undefined" ? BadSgrLabel : typeof require === "function" ? require("./sgrlabel.js") : null);
  // служебная разметка реестра в полях организаций: «[_НАЧАЛО_][_ОГРН_:_…_]», «(далее согласно приложению)»
  const org = (v) => String(v || "").replace(/\[_[^\]]*_\]/g, " ").replace(/\(\s*далее\s+согласно\s+приложению\s*\)/giu, " ").replace(/\s+/g, " ").trim();

  /** Тексты для сравнения: утверждённая этикетка — после той же очистки, что у программы («Донскои?» → «Донской»). */
  function texts(record, labelText) {
    const d = record.data || record, SL = SgrLabel();
    const sgr = SL ? SL.analyze(d.DOC_LABEL || "").text : String(d.DOC_LABEL || "");
    return { sgr, label: String(labelText || "") };
  }

  /** Тело запроса к модели (OpenRouter, формат chat/completions).
      cfg — rules.json → ai_sgrcheck; diff — итог сверки программы (sgrlabel.compare); strict — строгая JSON-схема;
      Тексты и замечания передаются целиком. Своего лимита длины ответа нет: предел самой модели подставляет приложение. */
  function buildRequest(cfg, { record, labelText, diff, model, strict = true }) {
    const d = record.data || record, t = texts(record, labelText);
    const fixes = (diff && diff.fixes) || [];
    const area = org(d.DOC_USEAREA);
    const parts = [
      cfg.prompt,
      strict ? "" : `\nОтветь ТОЛЬКО JSON-объектом по схеме:\n${JSON.stringify(cfg.schema)}`,
      `\n=== ЗАПИСЬ РЕЕСТРА: СГР ${d.NUMB_DOC || "—"} ===`,
      `Название продукции: ${org(d.NAME_PROD) || "—"}`,
      area ? `Область применения (отдельное поле записи): ${area}` : "",
      d.FIRMMADE_NAME ? `Изготовитель (поле записи): ${org(d.FIRMMADE_NAME)}` : "",
      d.FIRMGET_NAME ? `Получатель СГР (поле записи): ${org(d.FIRMGET_NAME)}` : "",
      diff && diff.partial ? "ВНИМАНИЕ: в реестре опубликована только часть утверждённой этикетки — состав, форма выпуска и остальное " +
        "в приложении к свидетельству, его текста нет. Разделы, которых нет в записи, помечай not_in_registry и не снижай за них оценку." : "",
      "Текст утверждённой этикетки (из записи реестра):", "<<<", t.sgr, ">>>",
      "\n=== ЭТИКЕТКА ПРОДУКТА (распознана с фото или взята из макета) ===", "<<<", t.label, ">>>",
      "\n=== ЗАМЕЧАНИЯ ПРОГРАММЫ (сравнение по тексту) ===",
      fixes.length ? fixes.map((f, i) => `${i + 1}. [${f.level === "warning" ? "обязательно" : "по желанию"}] ${f.text}`).join("\n") : "нет замечаний",
    ];
    const content = parts.filter((x) => x !== "").join("\n");
    return {
      model, temperature: 0,
      messages: [{ role: "user", content }],
      ...(strict ? { response_format: { type: "json_schema", json_schema: { name: "sgr_label_compare", strict: true, schema: cfg.schema } } } : {}),
    };
  }

  // ---------- разбор ответа ----------
  /** Обрезанный ответ (лимит длины): отрезать до последнего целого значения и закрыть скобки.
      → текст JSON или null. Резать можно только между полями ответа или между элементами списков —
      недописанный раздел, замечание или «состав» отбрасываются целиком (без статуса они бы читались как «отличается»). */
  function repairTruncated(text) {
    const t = String(text || ""), start = t.indexOf("{");
    if (start < 0) return null;
    const stack = [];
    // внутри объекта, кроме самого ответа, резать нельзя: элемент был бы неполным
    const cuttable = () => stack.length && stack.slice(1).every((c) => c === "]");
    let inStr = false, esc = false, safe = null;
    for (let i = start; i < t.length; i++) {
      const ch = t[i];
      if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true;
      else if (ch === "{" || ch === "[") stack.push(ch === "{" ? "}" : "]");
      else if (ch === "}" || ch === "]") {
        if (stack.pop() !== ch) return null;
        if (!stack.length) return t.slice(start, i + 1);       // ответ целый
        if (cuttable()) safe = { pos: i + 1, stack: stack.slice() };
      } else if (ch === "," && cuttable()) safe = { pos: i, stack: stack.slice() };
    }
    if (!safe) return null;
    const out = t.slice(start, safe.pos).replace(/[\s,]+$/, "");
    return out + safe.stack.reverse().join("");
  }
  /** Ответ модели → { data, truncated } или { error }. Обёртка ```json, лишний текст вокруг, обрезанный конец. */
  function parseReply(content, finishReason) {
    let t = String(content || "").trim();
    const fence = t.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    if (fence) t = fence[1];
    const cut = finishReason === "length";
    // finish_reason = length: даже если JSON разобрался, модель остановилась по лимиту — ответ мог быть не полным
    try { return { data: JSON.parse(t), truncated: cut }; } catch (e) {
      const a = t.indexOf("{"), b = t.lastIndexOf("}");
      if (!cut && a >= 0 && b > a) { try { return { data: JSON.parse(t.slice(a, b + 1)), truncated: false }; } catch { /* ниже — как обрезанный */ } }
      const fixed = repairTruncated(t);
      if (fixed) { try { const data = JSON.parse(fixed); if (data && typeof data === "object") return { data, truncated: true }; } catch { /* не удалось */ } }
      return { error: cut ? "ответ ИИ оборвался по лимиту длины — повторите сверку" : `ответ ИИ не в формате JSON (${e.message})` };
    }
  }

  // ---------- проверка ответа ----------
  // слова без знаков; минус перед числом сохраняется («от −5 °С» и «от +5 °С» — разные цитаты), «5–10» — не минус
  // латинские буквы, одинаковые на вид с русскими («витамины C, E» и «С, Е»; «B6» и «В6»), — одна буква; только в отдельной
  // букве, слове с цифрой или со смесью алфавитов (английское «he» не становится русским «не»)
  const HOMO = { a: "а", c: "с", e: "е", o: "о", p: "р", x: "х", y: "у", k: "к", m: "м", t: "т", b: "в", h: "н" };
  const homo = (w) => (w.length === 1 || /[\dЀ-ӿ]/.test(w) ? w.replace(/[aceopxykmtbh]/g, (ch) => HOMO[ch]) : w);
  const words = (s) => String(s || "").toLowerCase().replace(/ё/g, "е").replace(/~/g, " ")
    .replace(/(^|[^\p{L}\p{N}])[-−–](?=\d)/gu, "$1 ~").replace(/[^\p{L}\p{N}~]+/gu, " ").trim().split(" ").filter(Boolean).map(homo);
  const KEY = /^(?:~?\d.*|не|нет|ни|без)$/u;          // числа и отрицания: без них цитата значит другое
  /** Есть ли цитата в тексте: дословно (без учёта регистра и знаков) или почти — 85% её слов по порядку в одном месте
      текста, причём все числа и отрицания цитаты на месте, а лишнего отрицания нет. */
  function quoteFound(quote, text) {
    const q = words(quote);
    if (!q.length) return null;
    const hayW = words(text), hay = ` ${hayW.join(" ")} `;
    if (hay.includes(` ${q.join(" ")} `)) return true;
    const n = q.length, W = Math.min(hayW.length, Math.ceil(n * 1.3) + 2), need = Math.ceil(n * 0.85);
    const first = new Set(q);
    for (let s = 0; s + Math.min(W, hayW.length) <= hayW.length; s++) {
      if (!first.has(hayW[s])) continue;                // окно начинается со слова цитаты
      const win = hayW.slice(s, s + W);
      // LCS цитаты и окна; какие слова цитаты совпали
      const dp = Array.from({ length: n + 1 }, () => new Uint16Array(win.length + 1));
      for (let i = n - 1; i >= 0; i--) for (let j = win.length - 1; j >= 0; j--)
        dp[i][j] = q[i] === win[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      if (dp[0][0] < need) continue;
      let i = 0, j = 0, last = -1;
      const hit = new Array(n).fill(false);
      while (i < n && j < win.length) {
        if (q[i] === win[j]) { hit[i] = true; last = j; i++; j++; }
        else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
        else j++;
      }
      if (q.some((w, k) => !hit[k] && KEY.test(w))) continue;                       // пропущено число или «не»
      const used = new Set(q);
      if (win.slice(0, last + 1).some((w) => KEY.test(w) && !used.has(w))) continue;  // лишнее число или «не»
      return true;
    }
    return false;
  }
  /** Оценка ИИ: целое 0–100 — число или строка из цифр («73.6» → 74). null, пустая строка, не число, вне 0–100 —
      «не оценено» с причиной (не 0%: отсутствие оценки — не «существенно отличается»). */
  function score(x) {
    if (x == null || (typeof x === "string" && !x.trim())) return { value: null, note: "ИИ не дал числовую оценку" };
    let v = null;
    if (typeof x === "number") v = x;
    else if (typeof x === "string" && /^\s*\d{1,3}(?:[.,]\d+)?\s*%?\s*$/.test(x)) v = parseFloat(x.replace(",", "."));
    else return { value: null, note: `оценка ИИ не число (${String(JSON.stringify(x)).slice(0, 40)})` };
    if (!Number.isFinite(v) || v < 0 || v > 100) return { value: null, note: `оценка ИИ вне диапазона 0–100 (${String(x).slice(0, 20)})` };
    return { value: Math.round(v), note: "" };
  }

  // ---------- числа в цитатах ----------
  // ИИ может назвать раздел «совпадает», хотя в цитатах разные числа («24 месяца» и «12 месяцев»), — это проверяет код.
  // Единицы приводятся к одной (2 года = 24 месяца ≈ 730 дней; 1 г = 1000 мг); сравниваются значения одной величины,
  // найденные в обеих цитатах. Расхождение — когда у каждой цитаты есть значение, которого нет в другой
  // (цитата, перечисляющая больше значений, не противоречит более короткой).
  const UNITS = [
    [/^(?:лет|год|года|годов|years?)$/u, "time", 365.25], [/^(?:мес|месяц|месяца|месяцев|months?)$/u, "time", 30.4375],
    [/^(?:недел[яиюь]|недели|недель|weeks?)$/u, "time", 7], [/^(?:сут|сутки|суток|дн|день|дня|дней|days?)$/u, "time", 1],
    [/^(?:кг|kg)$/u, "mass", 1e6], [/^(?:г|гр|g)$/u, "mass", 1000], [/^(?:мг|mg)$/u, "mass", 1], [/^(?:мкг|mcg|µg|μg|ug)$/u, "mass", 0.001],
    [/^(?:л|l)$/u, "volume", 1000], [/^(?:мл|ml)$/u, "volume", 1], [/^(?:ме|iu)$/u, "iu", 1], [/^%$/u, "pct", 1],
    [/^(?:°[cс]?|градус(?:а|ов)?)$/u, "temp", 1],
  ];
  const DIM_RU = { time: "срок", mass: "масса", volume: "объём", iu: "МЕ", pct: "процент", temp: "температура" };
  const NUM = "[+\\-−]?\\d+(?:[.,]\\d+)?";
  const QTY = new RegExp(`(${NUM})(?:\\s*(?:-|–|—|до)\\s*(${NUM}))?\\s*(?:\\([^)]{1,20}\\)\\s*)?(°\\s*[cс]|°|%|[a-zа-яµμ]+)`, "gu");
  /** Значения с единицами из цитаты: [{ dim, v, raw }]; диапазон «2–25 °С» — оба конца. */
  function quantities(text) {
    const out = [], t = String(text || "").toLowerCase().replace(/ё/g, "е");
    for (const m of t.matchAll(QTY)) {
      const unit = m[3].replace(/\s+/g, "").replace(/\.$/, "");
      const u = UNITS.find(([re]) => re.test(unit));
      if (!u) continue;
      for (const n of [m[1], m[2]].filter(Boolean)) {
        let v = parseFloat(n.replace("−", "-").replace(",", "."));
        if (u[1] !== "temp") v = Math.abs(v);      // знак важен только у температуры
        out.push({ dim: u[1], v: v * u[2], raw: m[0].trim() });
      }
    }
    return out;
  }
  const close = (a, b) => Math.abs(a - b) <= 0.015 * Math.max(Math.abs(a), Math.abs(b)) + 1e-9;
  /** Противоречат ли числа двух цитат: { dim, sgr, label } — первое расхождение, или null. */
  function numbersDiffer(sgr, label) {
    const A = quantities(sgr), B = quantities(label);
    for (const dim of new Set(A.map((x) => x.dim))) {
      const a = A.filter((x) => x.dim === dim), b = B.filter((x) => x.dim === dim);
      if (!b.length) continue;
      const onlyA = a.filter((x) => !b.some((y) => close(x.v, y.v))), onlyB = b.filter((y) => !a.some((x) => close(x.v, y.v)));
      if (onlyA.length && onlyB.length) return { dim, sgr: onlyA[0].raw, label: onlyB[0].raw };
    }
    return null;
  }
  const str = (x) => (typeof x === "string" ? x.trim() : x == null ? "" : String(x).trim());
  const strs = (xs) => (Array.isArray(xs) ? xs.map(str).filter(Boolean) : []);
  const pick = (x, list, def) => (list.includes(x) ? x : def);
  const VERDICT_RU = { confirmed: "подтверждает", false_alarm: "не отличие", unsure: "не уверен" };
  const nums = (ids) => ids.join(", ");
  // разделы, где ИИ называет тексты равнозначными, — у них должны быть цитаты из обоих текстов (доказательство)
  const EQUAL_SEC = ["same", "wording"];

  /** Ответ модели → проверенный итог. Неизвестные значения отбрасываются, цитаты сверяются с текстами,
      вердикты привязываются к замечаниям программы по номеру. */
  function normalize(data, { record, labelText, diff, truncated = false }) {
    const t = texts(record, labelText);
    const fixes = (diff && diff.fixes) || [];
    const sc = score(data && data.overall), overall = sc.value;
    const lv = overall == null ? null : LEVELS.find(([min]) => overall >= min);
    const sections = (Array.isArray(data && data.sections) ? data.sections : []).filter((s) => s && str(s.title)).map((s) => {
      const sgr = str(s.sgr), label = str(s.label), status = pick(s.status, SECTION_STATUS, "differs");
      const eq = EQUAL_SEC.includes(status);
      return { title: str(s.title), status, sgr, label, comment: str(s.comment),
        sgrFound: quoteFound(sgr, t.sgr), labelFound: quoteFound(label, t.label),
        // «совпадает» без цитаты из какого-либо текста — совпадение не доказано
        noQuote: eq && (!sgr || !label),
        // «совпадает», а числа в цитатах разные (срок, доза, температура) — проверено кодом
        numbers: eq && sgr && label ? numbersDiffer(sgr, label) : null };
    });
    const c = (data && data.composition) || {};
    const composition = {
      status: pick(c.status, SECTION_STATUS, "differs"), order: pick(c.order, ORDER, "unknown"), comment: str(c.comment),
      missing: strs(c.missing), extra: strs(c.extra),
      different: (Array.isArray(c.different) ? c.different : []).filter((x) => x && (str(x.sgr) || str(x.label)))
        .map((x) => ({ sgr: str(x.sgr), label: str(x.label), comment: str(x.comment) })),
    };
    // вердикт по каждому замечанию программы — по номеру. Повторы номера сводятся независимо от порядка:
    // одинаковые — один ответ; разные — «не уверен» с отметкой противоречия (решает специалист)
    const answers = new Map();
    for (const v of Array.isArray(data && data.program_findings) ? data.program_findings : []) {
      const id = Number(v && v.id);
      if (!Number.isInteger(id) || id < 1 || id > fixes.length) continue;
      if (!answers.has(id)) answers.set(id, []);
      answers.get(id).push({ verdict: pick(v.verdict, VERDICT, "unsure"), comment: str(v.comment) });
    }
    const findings = [...answers].map(([id, vs]) => {
      const kinds = [...new Set(vs.map((x) => x.verdict))], contradictory = kinds.length > 1;
      return { id, verdict: contradictory ? "unsure" : kinds[0],
        comment: contradictory ? `ИИ ответил по этому замечанию по-разному (${kinds.map((k) => VERDICT_RU[k]).join(" и ")}) — решает специалист`
          : vs.map((x) => x.comment).find(Boolean) || "",
        text: fixes[id - 1].text, level: fixes[id - 1].level, contradictory };
    }).sort((a, b) => a.id - b.id);
    const count = (k) => findings.filter((f) => f.verdict === k).length;
    const unverified = sections.filter((s) => s.sgrFound === false || s.labelFound === false).length;
    const assessed = sections.length > 0 && SECTION_STATUS.includes(c.status);
    const fixList = (Array.isArray(data && data.fixes) ? data.fixes : []).filter((f) => f && str(f.text));
    // Почему не «полностью соответствует» — каждая причина отдельно. «Полностью» — только по полному ответу без
    // нерешённых вопросов: не оборван, разделы и состав разобраны, у равнозначных разделов есть цитаты из обоих текстов
    // и числа в них совпадают, все цитаты найдены, каждое замечание программы оценено одним ответом, по обязательным
    // замечаниям нет подтверждений, сомнений и отклонений (снять обязательное замечание может только специалист).
    const why = [];
    if (truncated) why.push("ответ ИИ оборвался");
    if (!assessed) why.push("ИИ не разобрал разделы или не оценил состав");
    if (unverified) why.push(`цитаты ИИ не найдены в текстах (разделов: ${unverified})`);
    const noQuote = sections.filter((s) => s.noQuote);
    if (noQuote.length) why.push(`совпадение не подтверждено цитатами из обоих текстов: ${noQuote.map((s) => s.title).slice(0, 4).join(", ")}`);
    const numSecs = sections.filter((s) => s.numbers);
    if (numSecs.length) why.push(`числа в цитатах отличаются, хотя ИИ считает раздел равнозначным: ${numSecs.slice(0, 3)
      .map((s) => `${s.title} — СГР «${s.numbers.sgr}», этикетка «${s.numbers.label}»`).join("; ")}`);
    const unrated = fixes.map((_, i) => i + 1).filter((id) => !answers.has(id));
    if (unrated.length) why.push(`ИИ не ответил по замечаниям программы № ${nums(unrated)}`);
    const contra = findings.filter((f) => f.contradictory).map((f) => f.id);
    if (contra.length) why.push(`противоречивые ответы ИИ по замечаниям № ${nums(contra)}`);
    const must = (k) => findings.filter((f) => f.level === "warning" && f.verdict === k && !f.contradictory).map((f) => f.id);
    if (must("confirmed").length) why.push(`ИИ подтверждает обязательные замечания программы № ${nums(must("confirmed"))}`);
    if (must("unsure").length) why.push(`ИИ не уверен по обязательным замечаниям программы № ${nums(must("unsure"))}`);
    if (must("false_alarm").length) why.push(`ИИ считает ложными обязательные замечания программы № ${nums(must("false_alarm"))} — снять их может только специалист`);
    // статус состава — как ответил ИИ (нет статуса — состав не оценён: это «неполный ответ», а не расхождение)
    const compBad = ["differs", "missing"].includes(c.status) || composition.different.length > 0 || composition.missing.length > 0 || composition.extra.length > 0;
    if (compBad) why.push("состав в записи СГР и на этикетке отличается");
    else if (c.status === "not_in_registry") why.push("состава нет в записи реестра");
    if (composition.order === "differs") why.push("порядок компонентов в СГР и на этикетке отличается");
    const badSecs = sections.filter((s) => s.status === "differs" || s.status === "missing");
    if (badSecs.length) why.push(`разделы отличаются или отсутствуют: ${badSecs.map((s) => s.title).slice(0, 4).join(", ")}`);
    if (fixList.some((f) => pick(f.priority, PRIORITY, "must") === "must")) why.push("ИИ указал обязательные правки");
    // категория не выше, чем позволяют детали ответа: любая причина — не выше «в основном»; состав отличается
    // (доза, вещество) — не выше «частично». Процент ИИ остаётся как есть (score) — меняется только категория.
    let lvl = lv && lv[1] === "full" && why.length ? LEVELS[1] : lv;
    if (lvl && compBad && LEVELS.indexOf(lvl) < 2) lvl = LEVELS[2];
    const capped = !!(lv && lvl !== lv);
    const conflictNote = capped ? `оценка ИИ ${overall}% — категория снижена до «${lvl[2]}»: ${why.join("; ")}` : "";
    return {
      truncated: !!truncated,                // ответ оборвался по длине — показана часть
      // overall — процент ИИ после проверки формата (null — «не оценено», причина в scoreNote); levelByScore — категория
      // по одному проценту; level — итоговая категория; capped — категория снижена, capReasons — почему не «полностью»
      overall, scoreNote: sc.note, levelByScore: lv ? lv[1] : null, capped, capReasons: why,
      level: lvl && lvl[1], levelText: lvl && lvl[2], summary: str(data && data.summary),
      sections, composition, findings,
      agreement: { total: fixes.length, confirmed: count("confirmed"), falseAlarm: count("false_alarm"), unsure: count("unsure"), unrated: fixes.length - findings.length },
      missed: strs(data && data.missed),
      fixes: (Array.isArray(data && data.fixes) ? data.fixes : []).filter((f) => f && str(f.text)).map((f) => ({ text: str(f.text), priority: pick(f.priority, PRIORITY, "must") })),
      // цитаты, которых нет в исходных текстах, — повод не доверять соответствующему выводу
      unverifiedQuotes: unverified,
      incomplete: !assessed,                 // ИИ не разобрал разделы или не оценил состав — 100% не принимается
      conflict: conflictNote,                // процент ИИ противоречит деталям ответа — категория снижена, причины
    };
  }

  return { buildRequest, parseReply, repairTruncated, normalize, quoteFound, quantities, numbersDiffer, score, texts, SECTION_STATUS, VERDICT, LEVELS };
});
