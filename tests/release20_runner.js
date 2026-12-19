// ТЗ .20 — модульные проверки без браузера, сети и OpenRouter (вывод — JSON, проверки — tests/test_release20.py):
// неполная запись реестра (нет перечня «Состав:») не считается сверкой состава; сверка ИИ с текстом не смягчает
// превышение, которое есть и по числу из текста; одно правило «режим приёма — догадка»; редакции норм.
const fs = require("fs"), path = require("path"), vm = require("vm");
const ROOT = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const E = require("../site/js/engine.js"), R = require("../site/js/registry.js"), T = require("../site/js/textprep.js"), X = require("../site/js/aiextract.js");
const db = (n) => JSON.parse(read(`bad_checker/data/${n}.json`));
const data = Object.fromEntries(["prohibited", "nutrients", "additives", "rules", "special"].map((n) => [n, db(n)]));
const engine = E.createEngine(data);
global.BadEngine = E;
global.BAD = { data };
require("../site/js/export.js");
const EX = global.BadExport;
const range = (src, a, b) => src.slice(src.indexOf(a), src.indexOf(b, src.indexOf(a) + a.length));
const out = {};

// ---- реестр: в СГР состав есть, на этикетке перечня «Состав:» нет
const reg = (doc, label) => R.compareAll({ data: { NUMB_DOC: "TEST", STATUS: { name: "Подписан и действует" }, DOC_LABEL: doc } },
  { engine, text: label, product: engine.productFromText(label) });
const rc = vm.createContext({});
vm.runInContext(range(read("site/js/app/60-result.js"), "function mergeFindings(", "  /** «Как ИИ"), rc);
const apply = (r) => { const rep = { findings: [], label_checks: [], counts: {}, verdict: "СООТВЕТСТВУЕТ (по проверенным критериям)" }; rc.applyRegistry(rep, r); return rep; };
const missing = reg("Состав: цинк 10 мг, витамин C 50 мг.", "Биологически активная добавка к пище. Цинк 10 мг. Условия хранения: в сухом месте.");
const full = reg("Состав: цинк 10 мг.", "Состав: цинк 10 мг.");
const repMissing = apply({ status: "found", findings: missing.findings, labelDiff: missing.labelDiff });
const repMissingOld = apply({ status: "found", findings: missing.findings });            // старая запись без подробностей сверки
const repFull = apply({ status: "found", findings: full.findings, labelDiff: full.labelDiff });
const lcAll = ((data.rules.label_check || {}).items || []).map((i) => ({ id: i.id, status: "ok" }));
const ready = (rep) => EX.printReadiness({ ...rep, label_checks: lcAll }, {}).left;
out.registry = {
  diffMissing: !!(missing.labelDiff && missing.labelDiff.compositionMissing),
  missing: repMissing.sgr_label, missingOld: repMissingOld.sgr_label, full: repFull.sgr_label,
  leftMissing: ready(repMissing), leftMissingOld: ready(repMissingOld), leftFull: ready(repFull),
};

// ---- сверка ИИ с текстом: превышение по спорному числу — «возможно», если по числу из текста его нет
const recon = (txt, ai, extraIng = null) => {
  const parsed = engine.productFromText(txt), dose = T.dosing(txt);
  const p = { ...parsed, units_per_day: 1, amounts_per_unit: true,
    ingredients: [...parsed.ingredients.map((i) => (/желез/.test(i.name) ? { ...i, amount: ai, raw: `железо ${ai} мг` } : i)), ...(extraIng ? [extraIng] : [])] };
  const extra = X.textFindings(p, parsed, engine, dose), rep = engine.analyze(p);
  const proven = X.provenByText(p, parsed, engine, extra);
  const n = X.demoteDisputed(rep.findings, extra, proven);
  return { n, proven: [...proven], crit: rep.findings.filter((f) => f.level === "critical").map((f) => f.code),
    possible: rep.findings.filter((f) => /_possible:/.test(f.code)).map((f) => f.code),
    msg: (rep.findings.find((f) => /iron/.test(f.code)) || {}).message || "" };
};
const TXT = (fe) => `Состав: железо ${fe} мг, цинк 5 мг. Рекомендации: взрослым по 1 капсуле 1 раз в день.`;
out.recon = {
  bothOver: recon(TXT(60), 80),         // 80 мг (ИИ) и 60 мг (текст) — оба выше предела: нарушение доказано
  onlyAI: recon(TXT(10), 80),           // 80 мг только у ИИ — «возможно»
  // спорное железо не трогает доказанное превышение другого вещества (цинк 100 мг — без расхождения с текстом)
  otherField: recon(`Состав: железо 10 мг, цинк 100 мг. Рекомендации: взрослым по 1 капсуле 1 раз в день.`, 80),
};
// без третьего аргумента — прежнее поведение (совместимость)
const legacy = [{ level: "critical", code: "over_upper:iron", message: "Железо: 80 мг/сут — превышен" }];
X.demoteDisputed(legacy, [{ code: "ai_text_mismatch:iron" }]);
out.recon.legacy = legacy[0].code;

// ---- одно правило «режим приёма — догадка» (экран, история, пакет)
const rev = read("site/js/app/50-review.js");
const gx = vm.createContext({});
vm.runInContext(range(rev, "  const doseGuessOf =", "  $(\"comp-add\")").replace("const doseGuessOf", "this.doseGuessOf"), gx);
out.guess = [
  gx.doseGuessOf({ dose: { found: false, note: "Режим приёма в тексте не найден" } }),
  gx.doseGuessOf({ dose: { found: false, note: "Количества указаны на суточную дозу" } }),
  gx.doseGuessOf({ dose: { found: true, note: "", unverified: "капли и мл" } }),
  gx.doseGuessOf({ dose: { found: true, note: "" }, doseMinOnly: "частота не указана" }),
  gx.doseGuessOf({ doseUnverified: "единицы не связаны" }),
  gx.doseGuessOf({ dose: { found: true, note: "" } }),
  gx.doseGuessOf({}),
];
// путь пакета использует то же правило
out.batchUsesRule = /doseFound: !A\(\)\.doseGuessOf\(fields\)/.test(read("site/js/batch.js")) && /doseFound: !doseGuessOf\(f\)/.test(read("site/js/app/80-api.js"));

// ---- редакции норм
out.editions = EX.editions(data.rules);
out.readinessText = [EX.readinessText([]), EX.readinessText(["a", "b"])];
out.disclaimer = engine.analyze(engine.productFromText("Состав: цинк 5 мг.")).disclaimer;
process.stdout.write(JSON.stringify(out));
