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
    File: class { constructor(parts, name) { this.name = name; } }, MIME: { pdf: "application/pdf" }, aiDoubts: () => [], reportGuess: null,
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

/** D03/D04/D08/D09: строки таблицы — доля у носителя, заголовок на порцию, итог и части группы, соседняя строка. */
const TABLE_TEXTS = {
  oil: "Биологически активная добавка к пище «Масло Тест». Не является лекарством.\nОбласть применения: в качестве биологически активной добавки к пище – источника ментола и лимонена.\n" +
    "Состав: масло подсолнечное, эвкалиптовое масло, мятное масло.\nРекомендации по применению: взрослым по 4 капли (1 мл) 2 раза в день. " +
    "При употреблении БАД в рекомендуемой дозировке в организм будет поступать:\nСостав 8 капель (2 мл)\nМасло подсолнечное | 800 мг | АУП не установлен\n" +
    "Эвкалиптовое масло (лимонен 12,15%) | 269 мг (32,68 мг) | 653,6% от АУП**\nРозмариновое масло (лимонен 7,89%) | 134 мг (10,57 мг) | 211,4% от АУП**\n" +
    "Мятное масло (ментол 41,25%) | 72 мг (29,7 мг) | 148,5% от АУП*\nПротивопоказания: индивидуальная непереносимость компонентов.",
  scope_only: "Биологически активная добавка к пище «Масло Тест». Не является лекарством.\nОбласть применения: в качестве биологически активной добавки к пище – источника ментола и лимонена.\n" +
    "Состав: масло подсолнечное, эвкалиптовое масло, мятное масло.\nРекомендации по применению: взрослым по 4 капли 2 раза в день.",
  omega_total: "БАД «Тест Омега». Состав: рыбий жир.\nПри употреблении БАД в рекомендуемой дозировке в организм будет поступать:\nСостав 1 капсулы: | Масса | % от АУП*\n" +
    "Всего Омега-3 ПНЖК | 781 мг | 39% *\nЭйкозапентаеновая кислота (ЭПК) | 396 мг | 66% *\nДокозагексаеновая кислота (ДГК) | 264 мг | 38% *\nДругие Омега-3 ПНЖК | 121 мг | 6% *\n" +
    "Рекомендации по применению: взрослым по 1 капсуле в день.",
  omega_flat: "БАД «Тест Омега 2». Состав: рыбий жир. Рекомендации по применению: взрослым по 1 капсуле в день. При употреблении БАД в рекомендуемой дозировке в организм будет поступать: " +
    "Биологически активные вещества | Содержание в 1 капсуле | % (Дети 15-17 лет юноши | девушки; Взрослые (в том числе беременные и кормящие женщины)). ПНЖК Омега 3 | 1050 мг | — | 52². " +
    "Эйкозапентаеновая кислота (ЭПК) | 580 мг | 388 | 97². Докозагексаеновая кислота (ДГК) | 390 мг | 388 | 56². Другие Омега-3 жирные кислоты | 80 мг | — | —. Противопоказания: нет.",
  omega_incl: "БАД «Тест Омега 3». Состав: рыбий жир.\nРекомендации по применению: взрослым по 1 капсуле 2 раза в день.\nПри употреблении БАД в рекомендуемой дозировке в организм будет поступать:\n" +
    "Содержание в 2 капсулах\nПНЖК Омега-3, в том числе | 320 мг | 16\n– эйкозапентаеновая кислота | 180 мг | 30\n– докозагексаеновая кислота | 120 мг | 17\nСрок годности: 2 года.",
  omega_general: "БАД «Тест Омега 4». Состав: рыбий жир.\nПри употреблении БАД в рекомендуемой дозировке в организм будет поступать:\nСостав 1 капсулы: | Масса | % от АУП* | Состав 1 капсулы: | Масса | % от АУП*\n" +
    "Общая Омега-3 | 780 мг | 39% | DHA | 252 мг | 36%\nEPA | 384 мг | 64% | Другие омега-3 жирные кислоты | 144 мг | 7%\nРекомендации по применению: взрослым по 1-2 капсуле в день.",
  neighbour: "БАД «Тест Коллаген». Состав: коллаген, таурин, аргинин.\nПри употреблении БАД в рекомендуемой дозировке в организм будет поступать:\nСодержание в 1 саше\n" +
    "Коллаген | 5000 мг\nТаурин | 100 мг | 3%\nАргинин | 100 мг | 2%\nРекомендации по применению: взрослым по 1 саше в день.",
};
S.tables = async () => Object.fromEntries(Object.entries(TABLE_TEXTS).map(([k, t]) => {
  const d = T.dosing(t), p = { ...engine.productFromText(t), units_per_day: d.perDay || 1, amounts_per_unit: !!d.perUnit, label_text: t };
  const r = engine.analyze(p);
  return [k, { text: t, units_per_day: p.units_per_day, amounts_per_unit: p.amounts_per_unit, ingredients: p.ingredients.map((i) => [i.name, i.amount, i.block || 0]),
    findings: r.findings.map((f) => ({ level: f.level, code: f.code, message: f.message })),
    nutrients: Object.fromEntries(r.nutrients.map((n) => [n.nutrient_id, n.daily_amount])) }];
}));
/** D03/D08: ИИ перевёл название без доли и без метки «всего/другие» — метки сохраняются из названия на этикетке. */
S.ai_names = async () => {
  const data = { dosing: { units_per_intake: 1, intakes_per_day: 1, unit_name: "капсула" }, amount_basis: { kind: "per_unit", units: 1 }, transcript: "",
    actives: [
      { name: "Эвкалиптовое масло (лимонен 12,15%)", name_ru: "эвкалиптовое масло (лимонен)", amount: 269, unit: "мг", percent: 653.6, percent_basis: "АУП", evidence: "Эвкалиптовое масло (лимонен 12,15%) | 269 мг (32,68 мг)" },
      { name: "Мятное масло (ментол 41,25%)", name_ru: "мятное масло", amount: 72, unit: "мг", percent: 148.5, percent_basis: "АУП", evidence: "Мятное масло (ментол 41,25%) | 72 мг" },
      { name: "Всего Омега-3 ПНЖК", name_ru: "омега-3 ПНЖК", amount: 781, unit: "мг", percent: 39, percent_basis: "АУП", evidence: "Всего Омега-3 ПНЖК 781 мг" },
      { name: "Эйкозапентаеновая кислота (ЭПК)", name_ru: "эйкозапентаеновая кислота (ЭПК)", amount: 396, unit: "мг", evidence: "ЭПК 396 мг" },
      { name: "Докозагексаеновая кислота (ДГК)", name_ru: "докозагексаеновая кислота (ДГК)", amount: 264, unit: "мг", evidence: "ДГК 264 мг" },
      { name: "Other omega-3 fatty acids", name_ru: "омега-3 жирные кислоты", amount: 121, unit: "мг", evidence: "Other omega-3 fatty acids 121 mg" },
    ] };
  const p = X.toProduct(data, rules.ai_extract, engine), r = engine.analyze(p);
  return { names: p.ingredients.map((i) => i.name), product: p,
    nutrients: Object.fromEntries(r.nutrients.map((n) => [n.nutrient_id, n.daily_amount])), codes: r.findings.map((f) => f.code) };
};

/** D10/D11/D19: «устранено» только с положительной проверкой того же критерия, группы и нормы; одинаковые коды — по строкам. */
S.recheck = async () => {
  const recheck = vm.runInNewContext("(" + range(read("site/js/app/30-history.js"), "function recheckDiff(", "  function deleteHistory(").trim() + ")");
  const adult = "Взрослые (2 в сутки)", child = "Дети с 4 лет (1 в сутки)";
  const mg = { nutrient_id: "magnesium", name: "Магний", daily_amount: 300, daily_min: 300, unit: "мг", upper: 350, adequate: 400 };
  const base = (findings, extra = {}) => ({ text: "Текст 1", snap: { findings, doses: [], label: [] }, ...extra });
  const pack = (d) => ({ fixed: d.fixed, kept: d.kept, unknown: d.unknown, added: d.added, items: d.items.map((i) => [i.code, i.group, i.state, i.proof && i.proof.kind]) });
  return {
    sameText: pack(recheck(base([["critical", "over_upper:magnesium", "превышение", "", "", "Магний"]]),
      { findings: [{ level: "ok", code: "within:magnesium", message: "в норме" }], nutrients: [mg], label_checks: [] }, "Текст 1")),
    noProof: pack(recheck(base([["warning", "unknown_ingredient", "«Экстракт А» нет в справочнике", "", "", "Экстракт А"]]),
      { findings: [], nutrients: [], label_checks: [] }, "Текст 2")),
    scopes: pack(recheck(base([
      ["critical", "over_upper:iron", "Взрослые: превышение железа", "", adult, "железо"],
      ["critical", "child_over:iron", "Дети: превышение железа", "", child, "железо"],
      ["warning", "unknown_ingredient", "«Экстракт А» нет в справочнике", "", "", "Экстракт А"],
      ["warning", "unknown_ingredient", "«Экстракт Б» нет в справочнике", "", "", "Экстракт Б"]]),
      { findings: [{ level: "critical", code: "child_over:iron", message: "Дети: превышение железа 8,5 мг", group: "Дети с 4 лет (1 в сутки)", ingredient: "железо" },
        { level: "warning", code: "unknown_ingredient", message: "«Экстракт А» нет в справочнике", ingredient: "Экстракт А" }],
      nutrients: [{ nutrient_id: "iron", name: "Железо", daily_amount: 17, unit: "мг", upper: 40, adequate: 14, group: "Взрослые (2 в сутки)" },
        { nutrient_id: "iron", name: "Железо", daily_amount: 8.5, unit: "мг", upper: 40, adequate: 14, group: child }], label_checks: [] }, "Текст 2")),
    normChanged: pack(recheck(base([["critical", "over_upper:magnesium", "превышение", "", "", "Магний"]], { snap: { findings: [["critical", "over_upper:magnesium", "превышение", "", "", "Магний"]], doses: [["Магний", 500, 500, "мг", 250, ""]], label: [] } }),
      { findings: [], nutrients: [mg], label_checks: [] }, "Текст 2")),
    lowFixed: pack(recheck(base([["info", "x", "x"], ["warning", "low:magnesium", "мало магния", "", "", "Магний"]]),
      { findings: [], nutrients: [mg], label_checks: [] }, "Текст 2")),
  };
};

/** D14: номер СГР без точки перед литерой — кандидат «вероятный номер», не «номера нет». */
S.sgr_gap = async () => {
  const t = "Не является лекарством. СГР AM.01.01.01.003 R.000235.04.24 от 02.05.2024. Состав: витамин C 60 мг.";
  const r = engine.analyze({ name: "Т", label_text: t, ingredients: [{ name: "витамин C", amount: 60, unit: "мг", raw: "витамин C 60 мг" }], units_per_day: 1 });
  return { found: E.findSgr(t).map((n) => ({ raw: n.raw, candidate: !!n.candidate, printed: n.printed || "" })), codes: r.findings.map((f) => f.code),
    label_sgr: (r.label_checks.find((x) => x.id === "label_sgr") || {}).status, text: t };
};
/** D15/D16: текст обрезан — «надписи нет» не доказано; сняты не все стороны — «знака нет» не доказано. */
const LABEL_ONLY = "Состав: витамин C (аскорбиновая кислота) 60 мг. Рекомендации по применению: взрослым по 1 таблетке в день.";
const partialAI = (extra) => ({ dosing: { units_per_intake: 1, intakes_per_day: 1, unit_name: "таблетка" }, amount_basis: { kind: "per_unit", units: 1 },
  actives: [{ name: "Витамин C", name_ru: "витамин C", amount: 60, unit: "мг", evidence: "витамин C 60 мг" }], ingredients: [], ...extra });
const lc = (r) => Object.fromEntries(r.label_checks.map((x) => [x.id, [x.status, x.unproven || ""]]));
const runP = (p) => { const r = engine.analyze(p); return { product: p, codes: r.findings.map((f) => f.code), levels: Object.fromEntries(r.findings.map((f) => [f.code, f.level])),
  label: lc(r), messages: Object.fromEntries(r.findings.filter((f) => /text_partial|pkg_coverage/.test(f.code)).map((f) => [f.code, f.message])) }; };
S.partial = async () => ({
  doubts: runP(X.toProduct(partialAI({ transcript: LABEL_ONLY, doubts: ["Изображение обрезано справа и снизу, текст неполный"] }), rules.ai_extract, engine)),
  frags: runP(X.toProduct(partialAI({ transcript: LABEL_ONLY + " Хранить в сух... Срок годн... ", doubts: [] }), rules.ai_extract, engine)),
  whole: runP(X.toProduct(partialAI({ transcript: LABEL_ONLY, doubts: ["цифра в строке витамина C читается неуверенно"] }), rules.ai_extract, engine)),
});
const sideP = (facts) => ({ name: "Т", label_text: LABEL_ONLY + " Не является лекарством.", units_per_day: 1,
  ingredients: [{ name: "витамин C", amount: 60, unit: "мг", raw: "витамин C 60 мг" }], facts });
S.sides = async () => ({
  two: runP(sideP({ eac: "нет", datamatrix: "нет", pack: "не видно", mode: "package", slots: ["front", "back"] })),
  all: runP(sideP({ eac: "нет", datamatrix: "нет", pack: "не видно", mode: "package", slots: ["front", "back", "side1", "bottom"] })),
  label: runP(sideP({ eac: "нет", datamatrix: "нет", pack: "не видно" })),
});

(async () => {
  for (const [k, f] of Object.entries(S)) {
    if (ONLY && !ONLY.has(k)) continue;
    try { OUT[k] = await f(); } catch (e) { OUT[k] = { error: String(e && e.stack || e) }; }
  }
  process.stdout.write(JSON.stringify(OUT));
})();
