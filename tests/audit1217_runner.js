// Аудит 17.12.2026 (D01–D19): сценарии без браузера. Печатает JSON — его проверяет tests/test_audit_1217.py.
// Аргумент 1 — папка для файлов (DOCX), аргумент 2 — список сценариев через запятую (по умолчанию все).
const fs = require("fs"), path = require("path"), vm = require("vm");
const ROOT = path.join(__dirname, "..");
const OUTDIR = process.argv[2] || fs.mkdtempSync(path.join(require("os").tmpdir(), "a1217-"));
const ONLY = process.argv[3] ? new Set(process.argv[3].split(",")) : null;
const E = require(path.join(ROOT, "site/js/engine.js")), X = require(path.join(ROOT, "site/js/aiextract.js"));
const db = (n) => JSON.parse(fs.readFileSync(path.join(ROOT, "bad_checker/data", n + ".json"), "utf8"));
const rules = db("rules");
const engine = E.createEngine(Object.fromEntries(["rules", "special", "nutrients", "additives", "prohibited"].map((n) => [n, db(n)])));
const OUT = {};
const S = {};

/** D13: управляющие символы в тексте отчёта — Word-документ всё равно корректный XML. */
S.docx_xml = async () => {
  global.BadEngine = E;
  const ctx = vm.createContext({ console, Blob, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, setTimeout, clearTimeout, Buffer });
  vm.runInContext(fs.readFileSync(path.join(ROOT, "site/js/vendor/docx.min.js"), "utf8"), ctx); global.docx = ctx.docx;
  global.pdfMake = { createPdf: () => ({}) };
  global.document = { createElement: () => ({}), head: { append: (s) => s.onload && s.onload() } };
  require(path.join(ROOT, "site/js/export.js"));
  const text = "Состав: витамин C\u0007 (аскорбиновая кислота) 60 мг\u0008. Не является лекарством.";
  const report = engine.analyze({ name: "Контроль\u0007номер\u0008образец", label_text: text, ingredients_text: text });
  const meta = { product: "Контроль\u0007номер\u0008образец", version: "t", source: "тест\u0007", groups: [["all", "Все замечания"]], groupOf: () => "all", doubts: ["сомнение\u0008"] };
  const { blob } = await BadExport.toDocx(report, meta);
  const file = path.join(OUTDIR, "control.docx");
  fs.writeFileSync(file, Buffer.from(await blob.arrayBuffer()));
  return { file, source_has_bell: report.product.includes("\u0007") || JSON.stringify(report).includes("\\u0007") };
};

const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const range = (src, a, b) => { const i = src.indexOf(a); if (i < 0) throw new Error("нет " + a); const j = src.indexOf(b, i + a.length); if (j < 0) throw new Error("нет " + b); return src.slice(i, j); };

/** D12: файл, начатый для V1, не записывается под V2 и не отдаётся; повторная подготовка — уже для V2. */
S.stale_pdf = async () => {
  const logged = [], resolvers = [];
  const c = vm.createContext({ console, structuredClone, JSON, performance: { now: () => 0 }, URL: { createObjectURL: () => "blob:x", revokeObjectURL: () => {} },
    File: class { constructor(parts, name) { this.name = name; } }, MIME: { pdf: "application/pdf" }, aiDoubts: () => [], doseGuess: null,
    exportMeta: () => ({}), dbg: () => {}, auditOutput: (run, kind, blob, name, extra) => logged.push({ kind, ...extra }),
    BadExport: { printReadiness: (r) => ({ status: r.counts.warning ? "Требует проверки" : "Можно печатать" }),
      toPdf: (r) => new Promise((res) => resolvers.push(() => res({ blob: { size: 1, verdict: r.verdict }, name: "a.pdf" }))) } });
  vm.runInContext("let report, curRun;" + range(read("site/js/app/70-export.js"), "  let files = {};", "  /** Отдать готовый файл") +
    ";this.prepare = prepare; this.prepareCurrent = prepareCurrent; this.setR = (r, run) => { report = r; curRun = run; }; this.reset = resetFiles;", c);
  const run = { id: "R1", meta: { revision_id: "V1" } };
  const rep = { verdict: "Соответствует по проверенным критериям", counts: { critical: 0, warning: 0 }, findings: [], nutrients: [] };
  c.setR(rep, run);
  const first = c.prepare("pdf").then(() => "delivered", (e) => "stale: " + e.message);
  // пока PDF готовится, пришёл ответ реестра: тот же объект отчёта, новая ревизия и новый итог
  rep.verdict = "Требует проверки"; rep.counts.warning = 1; rep.findings.push({ code: "registry_status" }); run.meta.revision_id = "V2";
  c.reset();                      // render() → prefetchFiles() → resetFiles()
  resolvers.shift()();
  const firstResult = await first;
  const again = c.prepareCurrent("pdf");
  await new Promise((r) => setTimeout(r, 0)); resolvers.shift()();
  const out = await again;
  // без reset(): та же гонка (ревизия сменилась внутри одной подготовки) — тоже не отдаётся
  const rep2 = { verdict: "ok", counts: { critical: 0, warning: 0 }, findings: [], nutrients: [] }, run2 = { id: "R2", meta: { revision_id: "V1" } };
  c.reset(); c.setR(rep2, run2); const p3 = c.prepare("pdf").then(() => "delivered", (e) => "stale");
  run2.meta.revision_id = "V2"; rep2.counts.warning = 1; resolvers.shift()();
  return { firstResult, logged, delivered_verdict: out.blob.verdict, same_object_race: await p3 };
};

const T = require(path.join(ROOT, "site/js/textprep.js"));
/** Анкета ИИ для синтетических случаев D01/D02 (числа — как на этикетках 1057 и 1019). */
function aiData(o) {
  return { transcript: o.text, product: { name: o.name || "Тест" }, page_type: "label", sections: [], ingredients: [], doubts: [], packaging: null,
    actives: o.actives, dosing: { audience: "", min_age_years: null, ...o.dosing }, amount_basis: o.basis };
}
const doseCase = (o) => {
  const data = aiData(o), p = X.toProduct(data, rules.ai_extract, engine), rep = engine.analyze(p);
  const rd = T.dosing(o.text), rp = engine.analyze({ ...engine.productFromText(o.text), units_per_day: rd.perDay, amounts_per_unit: rd.perUnit,
    label_text: o.text, ...(rd.unverified ? { dose_unverified: rd.unverified } : {}) });
  const dose = (r, id) => { const n = r.nutrients.find((x) => x.nutrient_id === id); return n ? n.daily_amount : null; };
  const codes = (r) => r.findings.filter((f) => f.level === "critical" || f.level === "warning").map((f) => f.code);
  return { ai: { perDay: p.units_per_day, unverified: p.dose_unverified, formula: p.dose_formula, dose: dose(rep, o.id), codes: codes(rep), verdict: rep.verdict },
    rules: { perDay: rd.perDay, unverified: rd.unverified || null, dose: dose(rp, o.id), codes: codes(rp) } };
};
const IRON = "Микрофер. Состав 1 мл раствора: железо 8,5 мг. Способ применения: взрослым по 1 мл (20 капель) 1 раз в день во время еды.";
const IRON_NO_EQ = "Микрофер. Состав 1 мл раствора: железо 8,5 мг. Способ применения: взрослым по 20 капель 1 раз в день во время еды.";
S.dose_volume = async () => ({
  // D01: таблица на 1 мл, приём 1 мл = 20 капель; ИИ вернул 20 капель
  iron: doseCase({ id: "iron", text: IRON, actives: [{ name: "железо", name_ru: "железо", amount: 8.5, unit: "мг", evidence: "железо 8,5 мг" }],
    dosing: { units_per_intake: 20, intakes_per_day: 1, unit_name: "капли", evidence: "по 1 мл (20 капель) 1 раз в день" },
    basis: { kind: "per_unit", units: 1, evidence: "Состав 1 мл раствора:" } }),
  iron_unknown_basis: doseCase({ id: "iron", text: IRON, actives: [{ name: "железо", name_ru: "железо", amount: 8.5, unit: "мг", evidence: "железо 8,5 мг" }],
    dosing: { units_per_intake: 20, intakes_per_day: 1, unit_name: "капли", evidence: "по 1 мл (20 капель) 1 раз в день" },
    basis: { kind: "unknown", units: null, evidence: "Состав 1 мл раствора:" } }),
  // соотношения на этикетке нет — превышение не «установлено»
  iron_no_ratio: doseCase({ id: "iron", text: IRON_NO_EQ, actives: [{ name: "железо", name_ru: "железо", amount: 8.5, unit: "мг", evidence: "железо 8,5 мг" }],
    dosing: { units_per_intake: 20, intakes_per_day: 1, unit_name: "капли", evidence: "по 20 капель 1 раз в день" },
    basis: { kind: "per_unit", units: 1, evidence: "Состав 1 мл раствора:" } }),
  // D02: таблица на 0,15 мл, приём 0,15 мл
  d3: doseCase({ id: "vit_d", text: "Спрей D3. Содержание в 0,15 мл: витамин D3 (холекальциферол) 15 мкг. Рекомендации: взрослым по 0,15 мл (1 впрыск) в день.",
    actives: [{ name: "витамин D3", name_ru: "витамин D3", amount: 15, unit: "мкг", evidence: "витамин D3 (холекальциферол) 15 мкг" }],
    dosing: { units_per_intake: 0.15, intakes_per_day: 1, unit_name: "мл", evidence: "по 0,15 мл (1 впрыск) в день" },
    basis: { kind: "per_serving", units: 0.15, evidence: "Содержание в 0,15 мл:" } }),
});

/** D05/D06: разный приём взрослых и детей — дозы по каждой группе со своими нормами. */
const GROUP_TEXTS = {
  iron: "Гаммис Железо. Биологически активная добавка к пище. Пастилка содержит: железо (фумарат железа) 8,5 мг. Рекомендации по применению: взрослым по 2 пастилки в день, детям с 4 лет — по 1 пастилке в день во время еды.",
  hepalex: "Гепалекс. БАД. Содержание в 1 капсуле: витамин Е 25 мг. Рекомендации: взрослым по 2 капсулы в день. Детям старше 14 лет, беременным и кормящим женщинам — по 1 капсуле в день.",
  adults14: "БАД. Содержание в 1 капсуле: витамин Е 25 мг. Взрослым и детям старше 14 лет по 1 капсуле 2 раза в день.",
};
S.groups = async () => Object.fromEntries(Object.entries(GROUP_TEXTS).map(([k, t]) => {
  const d = T.dosing(t), p = { ...engine.productFromText(t), units_per_day: d.perDay, label_text: t, ...(d.groups ? { regimens: d.groups } : {}) };
  const r = engine.analyze(p), single = engine.analyze({ ...p, regimens: null });
  return [k, { product: p, groups: d.groups || null, verdict: r.verdict, single_verdict: single.verdict,
    findings: r.findings.map((f) => ({ level: f.level, code: f.code, group: f.group || null })),
    nutrients: r.nutrients.map((n) => ({ id: n.nutrient_id, daily: n.daily_amount, group: n.group || null })),
    single_codes: single.findings.filter((f) => f.level === "critical").map((f) => f.code), regimens: r.regimens || null, md: E.toMarkdown(r) }];
}));

(async () => {
  for (const [k, f] of Object.entries(S)) {
    if (ONLY && !ONLY.has(k)) continue;
    try { OUT[k] = await f(); } catch (e) { OUT[k] = { error: String(e && e.stack || e) }; }
  }
  process.stdout.write(JSON.stringify(OUT));
})();
