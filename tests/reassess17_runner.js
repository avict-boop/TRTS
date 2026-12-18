// Реоценка .17 (ТЗ 18.12): ядро JS на синтетических этикетках — для сверки с Python и метаморфных проверок.
// stdin — {engine: [кейсы], dosing: [тексты], meta: [тексты]}; stdout — JSON. Без сети.
const fs = require("fs"), path = require("path"), vm = require("vm");
const ROOT = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const E = require("../site/js/engine.js"), X = require("../site/js/aiextract.js"), T = require("../site/js/textprep.js");
const db = (n) => JSON.parse(read(`bad_checker/data/${n}.json`));
const rules = db("rules");
const engine = E.createEngine({ prohibited: db("prohibited"), nutrients: db("nutrients"), additives: db("additives"), rules, special: db("special") });
const range = (src, a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i + a.length); if (i < 0 || j < 0) throw new Error("нет " + a); return src.slice(i, j); };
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
vm.runInContext("var __x = { fieldsFromText, productFromFields };", c);
const x = c.__x;
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const rep = (r) => ({ verdict: r.verdict, codes: r.findings.map((f) => f.code).sort(), messages: r.findings.map((f) => f.message).sort(),
  nutrients: r.nutrients.map((n) => [n.nutrient_id, +n.daily_amount.toFixed(6), n.regimen_min == null ? null : +n.regimen_min.toFixed(6), !!n.unconfirmed]) });
const out = {
  engine: (input.engine || []).map((k) => {
    const p = engine.productFromText(k.text, { units_per_day: k.units_per_day ?? 1, amounts_per_unit: k.amounts_per_unit ?? true });
    for (const key of ["units_per_day_min", "dose_unverified", "dose_min_only"]) if (k[key] != null) p[key] = k[key];
    return rep(engine.analyze(p));
  }),
  dosing: (input.dosing || []).map((t) => { const d = T.dosing(t); return { perDay: d.perDay, perDayMin: d.perDayMin ?? null, found: d.found, minOnly: !!d.minOnly, unverified: !!d.unverified }; }),
  // текст этикетки → поля шага «Текст» → продукт → ядро (как на сайте)
  app: (input.app || []).map((t) => { const f = x.fieldsFromText(t), p = x.productFromFields(f), r = engine.analyze(p);
    return { ...rep(r), perDay: f.perDay, rows: p.ingredients.filter((i) => i.amount != null).map((i) => `${i.name}|${i.amount}|${i.unit}`).sort(),
      units_per_day_min: p.units_per_day_min ?? null, dose_min_only: !!p.dose_min_only }; }),
};
process.stdout.write(JSON.stringify(out));
