// Дополнение к аудиту 57405a3: приём по группам (дети / взрослые / беременные и кормящие) и колонка таблицы.
// Анкета ИИ синтетическая (по образцу этикетки с двумя колонками «1 капсула | 2 капсулы»); без сети и без OpenRouter.
// Выводит JSON, проверки — в tests/test_dose_groups.py.
const fs = require("fs"), path = require("path"), vm = require("vm");
const ROOT = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const E = require("../site/js/engine.js"), X = require("../site/js/aiextract.js"), T = require("../site/js/textprep.js");
const db = (n) => JSON.parse(read(`bad_checker/data/${n}.json`));
const rules = db("rules");
const engine = E.createEngine({ prohibited: db("prohibited"), nutrients: db("nutrients"), additives: db("additives"), rules, special: db("special") });
const range = (src, a, b) => { const i = src.indexOf(a); if (i < 0) throw new Error("нет " + a); const j = src.indexOf(b, i + a.length); if (j < 0) throw new Error("нет " + b); return src.slice(i, j); };

const rec = read("site/js/app/10-recognition.js"), review = read("site/js/app/50-review.js"), res = read("site/js/app/60-result.js");
const c = vm.createContext({ engine, BadEngine: E, BadAIExtract: X, BadTextPrep: T, UNITS: ["мг", "мкг", "г", "МЕ", "КОЕ"], console,
  RULES: rules, dbg: () => {}, currentAI: null, reviewRegimens: null, curRun: null, auditAnalyzeStart: () => null, auditAnalyzeEnd: () => {},
  window: { BAD: { data: { rules } } } });
vm.runInContext(range(rec, "function productFromAI(", "  async function recognizeServer("), c);
vm.runInContext(range(review, "const HEADER_RE =", "  function compRow("), c);
vm.runInContext(range(review, "  // число целиком", "  /** Собрать продукт"), c);
vm.runInContext(range(review, "const fieldRow =", "  /** Шаг «Текст»"), c);
vm.runInContext(range(read("site/js/app/40-wizard.js"), "function factsFromAI(", "  /** Шаг 2:"), c);
vm.runInContext(range(res, "function mergeFindings(", "  /** Результат проверки по реестру"), c);
vm.runInContext("var __x = { fieldsFromAI, fieldsFromText, productFromFields, analyzeAIProduct, regimensFor };", c);
const x = c.__x;

const DOSE = "Рекомендации по применению: детям старше 14 лет, беременным и кормящим грудью женщинам по 1 капсуле в день во время еды, взрослым по 2 капсулы в день во время еды.";
const TRANSCRIPT = "Биологически активная добавка к пище «Тестогепа»\nСостав: масло подсолнечное, витамин Е, холин.\n" + DOSE + "\n" +
  "Вещество | Содержание в суточной порции 1 капсула | 2 капсулы | % от АУП\nВитамин Е | 25 мг ТЭ | 50 мг ТЭ | 167 | 333\nХолин | 82,5 мг | 165 мг | 17 | 33";
const act = (name, a2, unit, ev) => ({ name, name_ru: name.toLowerCase(), amount: a2, unit, alt: "", percent: null, percent_basis: "АУП", evidence: ev, image: 1, box: null });
const data = (dosing, basis) => ({ page_type: "label", product: { name: "Тестогепа" }, dosing, amount_basis: basis,
  actives: [act("Витамин Е", 50, "мг ТЭ", "Витамин Е | 25 мг ТЭ | 50 мг ТЭ"), act("Холин", 165, "мг", "Холин | 82,5 мг | 165 мг")],
  ingredients: [], sections: [], doubts: [], transcript: TRANSCRIPT });
const ADULT2 = { units_per_intake: 2, intakes_per_day: 1, unit_name: "капсула", audience: "взрослым", evidence: "взрослым по 2 капсулы в день во время еды" };
const PER_DAY = { kind: "per_day", units: 2, evidence: "Содержание в суточной порции (2 капсулы)" };

const run = (d) => {
  const ex = { data: d, checks: [], run: null, log: {} };
  const f = x.fieldsFromAI(ex), product = x.productFromFields(f), rep = engine.analyze(product);
  return { perDay: f.perDay, perUnit: f.perUnit, regimens: f.regimens, doseUnverified: f.doseUnverified,
    amounts: product.ingredients.filter((i) => i.amount != null).map((i) => [i.name, i.amount, i.unit]),
    groups: (rep.regimens || []).map((r) => r.label), verdict: rep.verdict,
    findings: rep.findings.filter((f) => f.level !== "info").map((f) => [f.level, f.code, f.message]), f };
};
const out = {};
// 1) количества «на суточную порцию» = 2 капсулы взрослых: группы из текста, ребёнку — половина порции (числа не меняются)
{ const r = run(data(ADULT2, PER_DAY)); out.bound = { ...r, f: undefined };
  // правка поля «приёмов в сутки» (1 → 2 порции): число капсул взрослых — в той же пропорции
  out.edited = x.regimensFor({ ...r.f, perDay: 2 }); }
// 2) суточный приём из анкеты не совпал с наибольшей группой — группы не связаны: доза не подтверждена
out.unbound = (({ f, ...r }) => r)(run(data({ ...ADULT2, units_per_intake: 1 }, PER_DAY)));
// 3) основа «на суточную порцию» из 3 капсул, а приём взрослых — 2: тоже не связаны
out.unboundBasis = (({ f, ...r }) => r)(run(data(ADULT2, { ...PER_DAY, units: 3 })));
// 4) разбор текста правилами: «в суточной дозе» и группы — не связаны; «в 2 капсулах» — связаны, в подписи капсулы
const textRun = (t) => { const f = x.fieldsFromText(t), rep = engine.analyze(x.productFromFields(f));
  return { doseUnverified: f.doseUnverified, groups: (rep.regimens || []).map((r) => r.label), codes: rep.findings.filter((f) => f.level !== "info").map((f) => f.code) }; };
out.textDaily = textRun("Состав: витамин C. Содержание в суточной дозе: витамин C 60 мг. Детям с 7 лет по 1 таблетке в день, взрослым по 2 таблетки в день.");
out.textTwo = textRun("Состав: витамин C. Содержание в 2 таблетках: витамин C 60 мг. Детям с 7 лет по 1 таблетке в день, взрослым по 2 таблетки в день.");
process.stdout.write(JSON.stringify(out));
