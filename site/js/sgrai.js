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
    try { return { data: JSON.parse(t), truncated: false }; } catch (e) {
      const a = t.indexOf("{"), b = t.lastIndexOf("}");
      if (!cut && a >= 0 && b > a) { try { return { data: JSON.parse(t.slice(a, b + 1)), truncated: false }; } catch { /* ниже — как обрезанный */ } }
      const fixed = repairTruncated(t);
      if (fixed) { try { const data = JSON.parse(fixed); if (data && typeof data === "object") return { data, truncated: true }; } catch { /* не удалось */ } }
      return { error: cut ? "ответ ИИ оборвался по лимиту длины — повторите сверку" : `ответ ИИ не в формате JSON (${e.message})` };
    }
  }

  // ---------- проверка ответа ----------
  const words = (s) => String(s || "").toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ").filter(Boolean);
  /** Есть ли цитата в тексте: дословно (без учёта регистра и знаков) или почти — 80% её слов подряд не обязательно. */
  function quoteFound(quote, text, set) {
    const q = words(quote);
    if (!q.length) return null;
    const hay = ` ${words(text).join(" ")} `;
    if (hay.includes(` ${q.join(" ")} `)) return true;
    const have = set || new Set(hay.trim().split(" "));
    return q.filter((w) => have.has(w)).length / q.length >= 0.8;
  }
  const str = (x) => (typeof x === "string" ? x.trim() : x == null ? "" : String(x).trim());
  const strs = (xs) => (Array.isArray(xs) ? xs.map(str).filter(Boolean) : []);
  const pick = (x, list, def) => (list.includes(x) ? x : def);

  /** Ответ модели → проверенный итог. Неизвестные значения отбрасываются, цитаты сверяются с текстами,
      вердикты привязываются к замечаниям программы по номеру. */
  function normalize(data, { record, labelText, diff, truncated = false }) {
    const t = texts(record, labelText), sgrSet = new Set(words(t.sgr)), labSet = new Set(words(t.label));
    const fixes = (diff && diff.fixes) || [];
    const n = Number(data && data.overall);
    const overall = Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : null;
    const lv = overall == null ? null : LEVELS.find(([min]) => overall >= min);
    const sections = (Array.isArray(data && data.sections) ? data.sections : []).filter((s) => s && str(s.title)).map((s) => {
      const sgr = str(s.sgr), label = str(s.label);
      return { title: str(s.title), status: pick(s.status, SECTION_STATUS, "differs"), sgr, label, comment: str(s.comment),
        sgrFound: quoteFound(sgr, t.sgr, sgrSet), labelFound: quoteFound(label, t.label, labSet) };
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
    return {
      truncated: !!truncated,                // ответ оборвался по длине — показана часть
      overall, level: lv && lv[1], levelText: lv && lv[2], summary: str(data && data.summary),
      sections, composition, findings,
      agreement: { total: fixes.length, confirmed: count("confirmed"), falseAlarm: count("false_alarm"), unsure: count("unsure"), unrated: fixes.length - findings.length },
      missed: strs(data && data.missed),
      fixes: (Array.isArray(data && data.fixes) ? data.fixes : []).filter((f) => f && str(f.text)).map((f) => ({ text: str(f.text), priority: pick(f.priority, PRIORITY, "must") })),
      // цитаты, которых нет в исходных текстах, — повод не доверять соответствующему выводу
      unverifiedQuotes: sections.filter((s) => s.sgrFound === false || s.labelFound === false).length,
    };
  }

  return { buildRequest, parseReply, repairTruncated, normalize, quoteFound, texts, SECTION_STATUS, VERDICT, LEVELS };
});
