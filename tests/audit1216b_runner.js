// Регрессии повторного аудита v2026-12-15.9: количества в сверке с СГР, неполная запись реестра, готовность к печати,
// повторная проверка (история), ответ ИИ без разделов, диапазон и минус в количестве, пакет, обновление файлов.
// Без сети и без OpenRouter: выводит JSON, проверки — в tests/test_audit_1216b.py.
const fs = require("fs"), path = require("path"), vm = require("vm");
const ROOT = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const E = require("../site/js/engine.js"), R = require("../site/js/registry.js"), AI = require("../site/js/sgrai.js");
const db = (n) => JSON.parse(read(`bad_checker/data/${n}.json`));
const engine = E.createEngine({ prohibited: db("prohibited"), nutrients: db("nutrients"), additives: db("additives"), rules: db("rules"), special: db("special") });
global.BadEngine = E;
require("../site/js/export.js");
const X = global.BadExport;
const range = (src, a, b) => src.slice(src.indexOf(a), src.indexOf(b, src.indexOf(a) + a.length));
const out = {};

// ---- сверка с записью реестра: количество из СГР должно быть и на этикетке тем же
const reg = (doc, label) => {
  const a = R.compareAll({ data: { NUMB_DOC: "TEST", STATUS: { name: "Подписан и действует" }, DOC_LABEL: doc } },
    { engine, text: label, product: engine.productFromText(label) });
  const d = a.labelDiff;
  return { level: d && d.level, overall: d && d.overall, partial: !!(d && d.partial), codes: a.findings.map((f) => f.code),
    messages: a.findings.map((f) => f.message), amount: d && d.composition ? d.composition.rows.map((r) => r.amount || null) : [], diff: d, findings: a.findings };
};
const cases = {
  missingAmount: reg("Состав: цинк 10 мг.", "Состав: цинк."),
  amountInTable: reg("Состав: цинк 10 мг.", "Состав: цинк.\nСодержание в 1 таблетке: цинк 10 мг."),
  negative: reg("Состав: цинк 10 мг.", "Состав: цинк -10 мг."),
  incompatible: reg("Состав: витамин D3 10 мкг.", "Состав: витамин D3 10 МЕ."),
  zincIU: reg("Состав: цинк 10 мг.", "Состав: цинк 10 МЕ."),
  vitdIU: reg("Состав: витамин D3 10 мкг.", "Состав: витамин D3 400 МЕ."),
  vitdOther: reg("Состав: витамин D3 10 мкг.", "Состав: витамин D3 500 МЕ."),
  mass: reg("Состав: цинк 10 мг.", "Состав: цинк 0,01 г."),
  partial: reg("Условия хранения: при комнатной температуре.", "Условия хранения: при комнатной температуре."),
  none: reg(null, "Состав: цинк 10 мг."),
  sections: reg("Состав: цинк. Условия хранения: при температуре не выше 25 °С.", "Состав: цинк. Условия хранения: при температуре не ниже 25 °С."),
};
out.sgr = Object.fromEntries(Object.entries(cases).map(([k, v]) => [k, { level: v.level, overall: v.overall, partial: v.partial, codes: v.codes, messages: v.messages, amount: v.amount }]));

// ---- applyRegistry: что именно сверено с СГР
const res = read("site/js/app/60-result.js");
const rc = vm.createContext({});
vm.runInContext(range(res, "function mergeFindings(", "  /** «Как ИИ"), rc);
const apply = (reg) => { const rep = { findings: [], label_checks: [] }; rc.applyRegistry(rep, reg); return rep; };
const full = (c) => ({ status: "found", findings: c.findings, labelDiff: c.diff });
const noDiff = (c) => ({ status: "found", findings: c.findings });
out.apply = {
  noNumber: apply({ status: "no_number", findings: [] }),
  error: apply({ status: "error", findings: [] }),
  notFound: apply({ status: "not_found", findings: [] }),
  partial: apply(full(cases.partial)).sgr_label, none: apply(full(cases.none)).sgr_label,
  sections: apply(full(cases.sections)).sgr_label, missing: apply(full(cases.missingAmount)).sgr_label,
  // без подробностей сверки — по кодам замечаний
  partialCodes: apply(noDiff(cases.partial)).sgr_label, noneCodes: apply(noDiff(cases.none)).sgr_label, sectionsCodes: apply(noDiff(cases.sections)).sgr_label,
};
out.apply.noNumber = { checked: out.apply.noNumber.registry_checked, sgr: out.apply.noNumber.sgr_label };
out.apply.error = { checked: out.apply.error.registry_checked };
out.apply.notFound = { checked: out.apply.notFound.registry_checked };

// ---- готовность к печати
const lc = [{ id: "label_manufacturer", status: "ok" }];
const pr = (rep, meta) => X.printReadiness(rep, meta);
out.print = {
  empty: pr({ registry_checked: true }),
  clean: pr({ registry_checked: true, findings: [], label_checks: lc, verdict: "СООТВЕТСТВУЕТ", sgr_label: { compared: true, partial: false, composition: true } }),
  noLabel: pr({ registry_checked: true, findings: [], label_checks: [] }),
  doseGuess: pr({ registry_checked: true, findings: [], label_checks: lc }, { doseGuess: true }),
  partial: pr({ registry_checked: true, findings: [{ level: "info", code: "sgr_label_partial", message: "часть" }], label_checks: lc }),
  noNumber: pr({ ...apply({ status: "no_number", findings: [] }), label_checks: lc }),
};

// ---- повторная проверка: «устранено» только то, что проверено заново
const history = read("site/js/app/30-history.js");
const recheck = vm.runInNewContext("(" + range(history, "function recheckDiff(", "  function deleteHistory(").trim() + ")");
const comp = { snap: { findings: [["warning", "sgr_label_composition", "состав"]] } };
const label = { snap: { findings: [["warning", "label_manufacturer", "изготовитель"]], label: [["label_manufacturer", "fail"]] } };
const dose = { snap: { findings: [["critical", "over_upper:magnesium", "превышение"]] } };
out.recheck = {
  noDose: recheck(dose, { findings: [], registry_checked: true, nutrients: [{ nutrient_id: "magnesium", daily_amount: null }] }),
  vanished: recheck(dose, { findings: [], registry_checked: true, nutrients: [] }),
  doseUnknown: recheck(dose, { findings: [], registry_checked: true, nutrients: [{ nutrient_id: "magnesium", daily_amount: 100 }] }),
  doseOk: recheck(dose, { findings: [], registry_checked: true, nutrients: [{ nutrient_id: "magnesium", daily_amount: 100, upper: 350 }] }),
  noLabel: recheck(label, { findings: [], label_checks: [], registry_checked: true }),
  labelOk: recheck(label, { findings: [], label_checks: [{ id: "label_manufacturer", status: "ok" }], registry_checked: true }),
  compPartial: recheck(comp, { findings: [], registry_checked: true, sgr_label: { compared: true, partial: true, composition: false } }),
  compNone: recheck(comp, { findings: [], registry_checked: true, sgr_label: { compared: false, partial: false, composition: false } }),
  compOk: recheck(comp, { findings: [], registry_checked: true, sgr_label: { compared: true, partial: false, composition: true } }),
};

// ---- ответ ИИ: без разделов и оценки состава — не «полностью»
const ctx = { record: { data: { DOC_LABEL: "Состав: цинк 10 мг." } }, labelText: "Состав: цинк 10 мг.", diff: { fixes: [] } };
const ok = { overall: 100, sections: [{ title: "Состав", status: "same", sgr: "цинк 10 мг", label: "цинк 10 мг" }], composition: { status: "same" }, program_findings: [] };
const ai = (d) => { const x = AI.normalize(d, ctx); return { level: x.level, incomplete: !!x.incomplete }; };
out.ai = { empty: ai({ overall: 100, sections: [], program_findings: [] }), noComp: ai({ ...ok, composition: {} }), full: ai(ok) };

// ---- количества: диапазон и минус (оба движка — см. test_audit_1216b.py)
out.amounts = Object.fromEntries(["Состав: Магний 100–900 мг", "Состав: Магний от 100 до 900 мг", "Состав: Магний -100 мг",
  "Состав: Магний - 100 мг", "Состав: Омега-3 - 500 мг", "Состав: Магний 100 мг, цинк 5-10 мг"].map((t) => {
  const p = engine.productFromText(t, { label_text: "" }), rep = engine.analyze(p);
  return [t, { ings: p.ingredients.map((i) => [i.name, i.amount, i.amount_min ?? null, !!i.negative]),
    doses: rep.nutrients.map((n) => [n.nutrient_id, n.daily_amount]), codes: rep.findings.map((f) => f.code).filter((c) => c.startsWith("amount_")) }];
}));

// ---- реестр не ответил (по одному и в пакете): замечание, итог «требует проверки», реестр не проверен
const batch = read("site/js/batch.js");
const kindOf = vm.runInNewContext("(" + range(batch, "(r) => (r.counts.critical", ";\n").trim() + ")");
vm.runInContext(range(res, "function registryError(", "  /** Добавить замечания"), rc);
const errRep = { findings: [], label_checks: lc, counts: { critical: 0, warning: 0, info: 0, ok: 0 } };
rc.applyRegistry(errRep, rc.registryError("сеть недоступна"));
const okAgain = JSON.parse(JSON.stringify(errRep));
rc.applyRegistry(okAgain, { status: "found", findings: [{ level: "ok", code: "sgr_registry_ok", message: "есть" }] });
out.regError = { kind: kindOf(errRep), verdict: errRep.verdict, codes: errRep.findings.map((f) => [f.level, f.code]), checked: errRep.registry_checked,
  print: X.printReadiness(errRep), after: { kind: kindOf(okAgain), verdict: okAgain.verdict, codes: okAgain.findings.map((f) => f.code), checked: okAgain.registry_checked } };
out.batch = { clean: kindOf({ counts: { critical: 0, warning: 0 } }) };

process.stdout.write(JSON.stringify(out));
