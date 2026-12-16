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
  const str = (x) => (typeof x === "string" ? x.trim() : x == null ? "" : String(x).trim());
  const strs = (xs) => (Array.isArray(xs) ? xs.map(str).filter(Boolean) : []);
  const pick = (x, list, def) => (list.includes(x) ? x : def);

  /** Ответ модели → проверенный итог. Неизвестные значения отбрасываются, цитаты сверяются с текстами,
      вердикты привязываются к замечаниям программы по номеру. */
  function normalize(data, { record, labelText, diff, truncated = false }) {
    const t = texts(record, labelText);
    const fixes = (diff && diff.fixes) || [];
    const n = Number(data && data.overall);
    const overall = Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : null;
    const lv = overall == null ? null : LEVELS.find(([min]) => overall >= min);
    const sections = (Array.isArray(data && data.sections) ? data.sections : []).filter((s) => s && str(s.title)).map((s) => {
      const sgr = str(s.sgr), label = str(s.label);
      return { title: str(s.title), status: pick(s.status, SECTION_STATUS, "differs"), sgr, label, comment: str(s.comment),
        sgrFound: quoteFound(sgr, t.sgr), labelFound: quoteFound(label, t.label) };
    });
    const c = (data && data.composition) || {};
    const composition = {
      status: pick(c.status, SECTION_STATUS, "differs"), order: pick(c.order, ORDER, "unknown"), comment: str(c.comment),
      missing: strs(c.missing), extra: strs(c.extra),
      different: (Array.isArray(c.different) ? c.different : []).filter((x) => x && (str(x.sgr) || str(x.label)))
        .map((x) => ({ sgr: str(x.sgr), label: str(x.label), comment: str(x.comment) })),
    };
    // вердикт по каждому замечанию программы — по номеру; повтор номера — первый ответ
    const verdicts = new Map();
    for (const v of Array.isArray(data && data.program_findings) ? data.program_findings : []) {
      const id = Number(v && v.id);
      if (!Number.isInteger(id) || id < 1 || id > fixes.length || verdicts.has(id)) continue;
      verdicts.set(id, { id, verdict: pick(v.verdict, VERDICT, "unsure"), comment: str(v.comment), text: fixes[id - 1].text, level: fixes[id - 1].level });
    }
    const findings = [...verdicts.values()].sort((a, b) => a.id - b.id);
    const count = (k) => findings.filter((f) => f.verdict === k).length;
    const unverified = sections.filter((s) => s.sgrFound === false || s.labelFound === false).length;
    // «полностью соответствует» — только по полному ответу: не оборван, есть разбор по разделам и оценка состава,
    // все цитаты найдены, все замечания программы оценены и ни одно обязательное не подтверждено
    const assessed = sections.length > 0 && SECTION_STATUS.includes(c.status);
    const blocked = truncated || !assessed || unverified > 0 || findings.length < fixes.length
      || findings.some((f) => f.verdict === "confirmed" && f.level === "warning");
    // оценка не может противоречить деталям ответа: состав отличается (доза, вещество) — не выше «частично»;
    // раздел отличается или отсутствует, есть обязательная правка — не выше «в основном»
    const fixList = (Array.isArray(data && data.fixes) ? data.fixes : []).filter((f) => f && str(f.text));
    const conflict = [];
    // статус состава — как ответил ИИ (нет статуса — состав не оценён: это «неполный ответ», а не расхождение)
    if (["differs", "missing"].includes(c.status) || composition.different.length || composition.missing.length || composition.extra.length)
      conflict.push("состав в записи СГР и на этикетке отличается");
    else if (c.status === "not_in_registry") conflict.push("состава нет в записи реестра");
    const badSecs = sections.filter((s) => s.status === "differs" || s.status === "missing");
    if (badSecs.length) conflict.push(`разделы отличаются или отсутствуют: ${badSecs.map((s) => s.title).slice(0, 4).join(", ")}`);
    if (fixList.some((f) => pick(f.priority, PRIORITY, "must") === "must")) conflict.push("ИИ указал обязательные правки");
    const compBad = conflict[0] === "состав в записи СГР и на этикетке отличается";
    let lvl = lv && lv[1] === "full" && (blocked || conflict.length) ? LEVELS[1] : lv;
    if (lvl && compBad && LEVELS.indexOf(lvl) < 2) lvl = LEVELS[2];
    const conflictNote = lv && lvl !== lv && conflict.length ? `оценка ИИ ${overall}% снижена до «${lvl[2]}»: ${conflict.join("; ")}` : "";
    return {
      truncated: !!truncated,                // ответ оборвался по длине — показана часть
      overall, level: lvl && lvl[1], levelText: lvl && lvl[2], summary: str(data && data.summary),
      sections, composition, findings,
      agreement: { total: fixes.length, confirmed: count("confirmed"), falseAlarm: count("false_alarm"), unsure: count("unsure"), unrated: fixes.length - findings.length },
      missed: strs(data && data.missed),
      fixes: (Array.isArray(data && data.fixes) ? data.fixes : []).filter((f) => f && str(f.text)).map((f) => ({ text: str(f.text), priority: pick(f.priority, PRIORITY, "must") })),
      // цитаты, которых нет в исходных текстах, — повод не доверять соответствующему выводу
      unverifiedQuotes: unverified,
      incomplete: !assessed,                 // ИИ не разобрал разделы или не оценил состав — 100% не принимается
      conflict: conflictNote,                // процент ИИ противоречит его же деталям — уровень снижен, причина
    };
  }

  return { buildRequest, parseReply, repairTruncated, normalize, quoteFound, texts, SECTION_STATUS, VERDICT, LEVELS };
});
