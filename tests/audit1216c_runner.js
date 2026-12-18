// Регрессии аудита сборки 27309b4fa698 (v2026-12-16.2): анкета ИИ сверяется с исходным текстом (а не с расшифровкой ИИ),
// количество подтверждается цитатой «число + единица», расхождения с разбором правилами — предупреждение и замечание в итог,
// приём по наибольшей группе, ответ не по схеме и оборванный ответ, сверка СГР ИИ без «100%» при расхождениях,
// корректор не меняет смысл, готовность к печати по самим данным, термины и дубль в блоке этикетки, выгрузки.
// Без сети и без OpenRouter: выводит JSON, проверки — в tests/test_audit_1216c.py.
const fs = require("fs"), path = require("path"), vm = require("vm");
const ROOT = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const E = require("../site/js/engine.js"), X = require("../site/js/aiextract.js"), T = require("../site/js/textprep.js");
const F = require("../site/js/labelfix.js"), AI = require("../site/js/sgrai.js");
const db = (n) => JSON.parse(read(`bad_checker/data/${n}.json`));
const rules = db("rules"), cfg = rules.ai_extract;
const engine = E.createEngine({ prohibited: db("prohibited"), nutrients: db("nutrients"), additives: db("additives"), rules, special: db("special") });
global.BadEngine = E;
require("../site/js/export.js");
const BX = global.BadExport;
const range = (src, a, b) => { const i = src.indexOf(a); if (i < 0) throw new Error("нет " + a); const j = src.indexOf(b, i + a.length); if (j < 0) throw new Error("нет " + b); return src.slice(i, j); };
const out = {};
const warn = (xs) => xs.filter((c) => c.level === "warning").map((c) => c.message);

// ---- анкета ИИ: контрольная (из сохранённого ответа Orzax D3) и искажённые варианты
const orzax = X.parseReply(JSON.parse(read("tests/fixtures/ai_extract_orzax_d3.json")).choices[0].message.content).data;
const d3 = orzax.actives.findIndex((a) => /D3/.test(a.name_ru || a.name));
const variant = (f) => { const d = structuredClone(orzax); f(d); return d; };
const check = (d) => {
  const p = X.toProduct(d, cfg, engine), parsed = engine.productFromText(d.transcript), dose = T.dosing(T.stripWebNoise(d.transcript).text);
  return { validate: warn(X.validate(d, cfg)), cross: warn(X.crossCheck(p, parsed, engine, dose, d)),
    codes: X.textFindings(p, parsed, engine, dose).map((f) => f.code), perDay: p.units_per_day };
};
out.variants = {
  normal: check(orzax),
  unit: check(variant((d) => { d.actives[d3].unit = "мг"; })),
  percent: check(variant((d) => { d.actives[d3].amount = 250; })),
  iu: check(variant((d) => { d.actives[d3].amount = 500; })),
  frequency: check(variant((d) => { d.dosing.intakes_per_day = 7; })),
  noProof: check(variant((d) => { d.actives[d3].evidence = ""; })),
};
// синтетика: группы, повтор вещества, процент вместо количества, 1/3 порции, капли
const base = { transcript: "Состав: цинк 10 мг. Рекомендации: взрослым по 1 капсуле в день, детям по 2 капсулы в день.",
  actives: [{ name: "цинк", name_ru: "цинк", amount: 10, unit: "мг", evidence: "цинк 10 мг" }], amount_basis: { kind: "per_unit" },
  dosing: { units_per_intake: 1, intakes_per_day: 1, evidence: "взрослым по 1 капсуле в день" }, doubts: [] };
const syn = (f) => { const d = structuredClone(base); f(d); return check(d); };
out.syn = {
  adults: syn(() => {}),
  maxGroup: syn((d) => { d.dosing = { units_per_intake: 2, intakes_per_day: 1, evidence: "детям по 2 капсулы в день" }; }),
  repeat: syn((d) => { d.transcript = d.transcript.replace("10 мг", "10 мг, цинк 5 мг"); d.dosing = { units_per_intake: 2, intakes_per_day: 1, evidence: "детям по 2 капсулы в день" }; }),
  pct: syn((d) => { d.transcript = "Состав: цинк 10 мг (50%). По одной капсуле ежедневно."; d.actives[0].amount = 50; d.actives[0].evidence = "цинк 10 мг (50%)"; d.dosing.evidence = "По одной капсуле ежедневно"; }),
  third: syn((d) => { d.amount_basis = { kind: "per_serving", units: 3 }; d.transcript = "Содержание в 3 капсулах: цинк 10 мг. Рекомендации по применению: по 1 капсуле в день."; d.dosing = { units_per_intake: 1, intakes_per_day: 1, evidence: "по 1 капсуле в день" }; }),
  english: syn((d) => { d.transcript = "Supplement Facts. Vitamin D3 2,500 mcg. Take 1 capsule daily."; d.actives = [{ name: "Vitamin D3", name_ru: "витамин D3", amount: 2500, unit: "mcg", evidence: "Vitamin D3 2,500 mcg" }]; d.dosing = { units_per_intake: 1, intakes_per_day: 1, evidence: "Take 1 capsule daily" }; }),
};
out.rules = {
  drops: T.dosing("Взрослым по 1 капле в день, детям по 2 капли в день."),
  third: T.dosing("Содержание в 3 капсулах: цинк 10 мг. Рекомендации по применению: по 1 капсуле в день."),
  thirdDose: engine.analyze({ ...engine.productFromText("Состав: цинк 10 мг."), units_per_day: 1 / 3, amounts_per_unit: true }).nutrients[0].daily_amount,
};
out.shape = { object: X.shapeError({ actives: {} }), itemString: X.shapeError({ actives: ["цинк"] }), ok: X.shapeError(orzax), notObject: X.shapeError([]) };
out.rewritten = X.numbersNotIn("Витамин D3 12,5 мкг (500 МЕ)", "Витамин D3 125 мкг (500 МЕ)");

// ---- вызов ИИ в приложении: исходный текст — источник истины, обрыв, ответ не по схеме
const rec = read("site/js/app/10-recognition.js"), review = read("site/js/app/50-review.js"), res = read("site/js/app/60-result.js");
function appContext(reply, finish = "stop") {
  const sent = [];
  const c = vm.createContext({ engine, BadEngine: E, BadAIExtract: X, BadTextPrep: T, UNITS: ["мг", "мкг", "г", "МЕ", "КОЕ"], console,
    dataReady: Promise.resolve(), RULES: rules, aiKey: () => "TEST", APP_VERSION: "test", $: () => ({ value: "mock" }), dbg: () => {},
    aiTimer: () => () => {}, aiNote: () => "", aiErrorText: () => "ошибка", currentAI: null, window: { BAD: { data: { rules } } },
    // журнал аудита выключен (запуска нет): проверяется сама логика ИИ
    curRun: null, auditAI: () => null, auditAnalyzeStart: () => null, auditAnalyzeEnd: () => {}, auditFactsAI: () => {},
    postAINoLimit: async (key, make) => { sent.push(make()); return { res: { status: 200, ok: true }, data: { choices: [{ finish_reason: finish, message: { content: reply } }] }, text: "" }; } });
  vm.runInContext(range(rec, "async function extractWithAI(", "  /** Анкета →"), c);
  vm.runInContext(range(rec, "function productFromAI(", "  async function recognizeServer("), c);
  vm.runInContext(range(review, "const HEADER_RE =", "  function compRow("), c);
  vm.runInContext(range(review, "  // число целиком", "  /** Собрать продукт"), c);
  vm.runInContext(range(review, "const fieldRow =", "  /** Шаг «Текст»"), c);
  vm.runInContext(range(read("site/js/app/40-wizard.js"), "function factsFromAI(", "  /** Шаг 2:"), c);
  vm.runInContext(range(res, "function mergeFindings(", "  /** Результат проверки по реестру"), c);
  vm.runInContext("RULES = this.RULES; var __x = { extractWithAI, productFromAI, fieldsFromAI, productFromFields, analyzeAIProduct, num, perDayText };", c);
  return { x: c.__x, sent };
}
const reply = JSON.stringify(orzax);
const changed = orzax.transcript.replace("12,5 мкг", "125 мкг");
(async () => {
  // 3.1: в поле вставлен текст со 125 мкг, ИИ вернул прежнюю расшифровку с 12,5 мкг
  {
    const { x } = appContext(reply);
    const ex = await x.extractWithAI({ texts: [changed] }, {});
    const product = x.productFromFields(x.fieldsFromAI(ex));
    const rep = x.analyzeAIProduct(product, ex);
    out.changed = { transcriptIsSource: ex.data.transcript === changed, kept: ex.data.transcript_ai === orzax.transcript,
      checks: warn(ex.checks), verdict: rep.verdict, codes: rep.findings.map((f) => f.code).filter((c) => c.startsWith("ai_text_mismatch")),
      amount: product.ingredients.find((i) => /D3/i.test(i.name)).amount };
    // пользователь исправил число на шаге «Текст» — расхождения нет
    product.ingredients.find((i) => /D3/i.test(i.name)).amount = 125;
    const rep2 = x.analyzeAIProduct(product, ex);
    out.changedFixed = rep2.findings.some((f) => f.code.startsWith("ai_text_mismatch"));
  }
  // тот же текст без изменений — ни предупреждений о переписывании, ни замечаний
  {
    const { x } = appContext(reply);
    const ex = await x.extractWithAI({ texts: [orzax.transcript] }, {});
    const product = x.productFromFields(x.fieldsFromAI(ex));
    const rep = x.analyzeAIProduct(product, ex);
    out.same = { checks: warn(ex.checks), verdict: rep.verdict, codes: rep.findings.map((f) => f.code).filter((c) => c.startsWith("ai_text_mismatch")) };
  }
  // обрыв по длине, JSON не по схеме, сломанный JSON
  {
    const { x } = appContext(reply, "length");
    const ex = await x.extractWithAI({ texts: [orzax.transcript] }, {});
    out.length = warn(ex.checks);
  }
  for (const [k, body] of [["invalid", '{"actives":{}}'], ["broken", "{"]]) {
    const { x } = appContext(body);
    try { await x.extractWithAI({ texts: ["Состав: цинк 10 мг. По 1 капсуле в день."] }, {}); out[k] = { error: null }; }
    catch (e) { out[k] = { error: e.message, parse: !!e.parse }; }
  }
  // поле «приёмов в сутки»: 1/3 — дробью, и читается обратно точно
  {
    const { x } = appContext(reply);
    out.perDay = { text: x.perDayText(1 / 3), back: x.num(x.perDayText(1 / 3)), half: x.perDayText(0.5), two: x.perDayText(2), bad: x.num("1/0") };
  }

  // ---- сверка с СГР через ИИ: 100% при расхождениях не «полностью»
  const args = { record: { data: { DOC_LABEL: "Состав: цинк 10 мг." } }, labelText: "Состав: цинк 20 мг.", diff: { fixes: [] } };
  const sgrIn = (status, extra = {}) => ({ overall: 100, summary: "Тест", missed: [], program_findings: [],
    sections: [{ title: "Состав", comment: "", status: status === "not_in_registry" ? "same" : status, sgr: "цинк 10 мг", label: "цинк 20 мг" }],
    composition: { status, comment: "", missing: [], extra: [], order: "unknown", different: status === "same" ? [] : [{ sgr: "10 мг", label: "20 мг", comment: "Доза отличается" }] },
    fixes: [{ priority: status === "same" ? "optional" : "must", text: "Проверить дозу" }], ...extra });
  const sgrOut = (x) => { const n = AI.normalize(x, args); return { level: n.level, conflict: n.conflict }; };
  out.sgrai = { differs: sgrOut(sgrIn("differs")), missing: sgrOut(sgrIn("missing")), notInRegistry: sgrOut(sgrIn("not_in_registry")),
    mustOnly: sgrOut({ ...sgrIn("same"), fixes: [{ priority: "must", text: "Указать изготовителя" }] }),
    clean: (() => { const x = sgrIn("same"); x.sections[0].label = "цинк 10 мг"; const n = AI.normalize(x, { ...args, labelText: "Состав: цинк 10 мг." }); return { level: n.level, conflict: n.conflict }; })() };

  // ---- корректор: смысл не меняется
  out.fix = Object.fromEntries([["neg", "не рекомендуется", "рекомендуется"], ["salt", "цитрат", "оксид"], ["num", "10 мг", "20 мг"], ["sign", "+5 °C", "-5 °C"],
    ["typo", "витмаин", "витамин"], ["ending", "цинка цитрат", "цинка цитрата"], ["insert", "добавка", "добавка к пище"],
    // живая проверка 16.12 (Rmxqhas7r9bzwic): расклейка — правописание; разделение запятой — вручную; расклейка на другие слова — замена
    ["hyphen", "DL-альфатокоферола ацетат", "DL-альфа-токоферола ацетат"], ["split", "альфатокоферола ацетат", "альфа токоферола ацетат"],
    ["join", "альфа токоферола ацетат", "альфатокоферола ацетат"], ["splitTypo", "альфатокоферла", "альфа-токоферола"],
    ["splitComma", "кислотаглюкозаминовая соль", "кислота, глюкозаминовая соль"], ["splitWrong", "кислотаглюкозаминовая соль", "кислота глюкоза соль"]]
    .map(([k, w, r]) => [k, { plain: F.build(w, [], { typos: [{ wrong: w, right: r }] }).plain, meaning: F.changesMeaning(w, r) }]));

  // ---- готовность к печати — по самим данным, а не только по сводке
  const sample = { registry_checked: true, counts: { critical: 0, warning: 0 }, sgr_label: { compared: true, partial: false, composition: true }, findings: [], verdict: "СООТВЕТСТВУЕТ" };
  out.gate = Object.fromEntries(["ok", "fail", "na", "unknown", "manual", "advice"].map((st) => [st, BX.printReadiness({ ...sample, label_checks: [{ id: "t", status: st, message: "м" }] }).ready]));
  out.gate.uncompared = BX.printReadiness({ ...sample, sgr_label:{compared:false}, label_checks:[{id:"t",status:"ok"}] }).ready;
  out.gate.partial = BX.printReadiness({ ...sample, sgr_label:{compared:true,partial:true}, label_checks:[{id:"t",status:"ok"}] }).ready;
  out.gate.hiddenCritical = BX.printReadiness({ ...sample, label_checks: [{ id: "t", status: "ok" }], findings: [{ level: "critical", code: "x", message: "y" }] }).ready;

  // ---- «Состав: цинк 10 мг.»: замечание о % АУП — один раз (не 11 при 10 в итоге)
  const r = engine.analyze(engine.productFromText("Состав: цинк 10 мг."));
  const md = E.toMarkdown(r);
  const meta = { groups: [["composition", "Состав", /./]], groupOf: () => "composition" };
  const m = BX.model(r, { ...meta, product: "Т", summary: "", source: "", version: "t" });
  const pctMsg = r.findings.find((f) => f.code === "label_pct").message;
  out.nodose = { warnings: r.counts.warning, lcFails: r.label_checks.filter((i) => i.status === "fail").length,
    mdPct: md.split(pctMsg).length - 1, mdFail: /— замечание:/.test(md), mdError: /— ошибка:/.test(md),
    modelExtra: m.groups.flatMap((g) => g.items).filter((f) => f.message === pctMsg).length, labelSummary: m.label && m.label.summary[0][0] };

  // ---- повторная проверка: то же название, другой СГР — не та же позиция
  const hist = read("site/js/app/30-history.js");
  const hc = vm.createContext({ BadEngine: E, replaceHistory: null, list: [] });
  vm.runInContext("const history = () => list;" + range(hist, "function recheckBaseFor(", "  /** Прежние замечания"), hc);
  const entry = (sgr) => ({ id: "h" + sgr, product: "«Витамин D3»", text: `Состав: витамин D3 10 мкг. СГР ${sgr}`, snap: { findings: [] } });
  hc.list = [entry("RU.77.99.11.003.R.000001.01.24")];
  const prod = (sgr) => ({ name: "«Витамин D3»", label_text: `Состав: витамин D3 10 мкг.${sgr ? ` СГР ${sgr}` : ""}` });
  out.recheck = { same: !!hc.recheckBaseFor(prod("RU.77.99.11.003.R.000001.01.24")), other: !!hc.recheckBaseFor(prod("RU.77.99.11.003.R.000002.01.24")),
    noNumber: !!hc.recheckBaseFor(prod(null)) };

  // ---- ревизии — полный снимок: сводки сверок переносятся из прежних ревизий (живая проверка 16.12: в V4 сверки были пусты)
  const aud = read("site/js/app/05-audit.js");
  const cc = vm.createContext({});
  vm.runInContext(range(aud, "const REG_KINDS", "  /** Ревизия результата:") + ";this.carryOver = carryOver;", cc);
  const run = { meta: { nRev: 0 } };
  const step = (kind, o = {}) => { const r = cc.carryOver(run, kind, o, `V${run.meta.nRev + 1}`); run.meta.nRev++; return JSON.parse(JSON.stringify(r)); };
  out.carry = [
    step("core"),
    step("registry", { sgrLabel: { overall: 0.83, partial: false }, recheck: { items: [] } }),
    step("ai_sgr", { aiSgr: { overall: 68, conflict: null, call_id: "Q3" } }),
    step("ai_text", { aiText: { typos: 3, accepted: 1, truncated: false, call_id: "Q2" } }),
    step("registry_error", {}),
    step("ai_text", { aiText: { typos: 1, accepted: 1, truncated: false, call_id: "Q4" } }),
  ];

  // ---- ожидание ответа ИИ: пауза свёрнутого приложения отдельно от времени модели (живая проверка 16.12: 7–9 мин «ответа»)
  const rec = read("site/js/app/10-recognition.js");
  const sc = vm.createContext({ dbg: () => {}, clock: 0, polls: 0 });
  vm.runInContext(`
    const Date = { now: () => clock };
    const sleep = async (ms) => { clock += ms + (polls === 1 ? 400000 : 0); };     // после первого опроса — 400 с в фоне
    const mk = (status, body, hdr = {}) => ({ status, headers: { get: (n) => hdr[n] ?? null }, json: async () => body, clone() { return this; } });
    async function fetch(url, opt) {
      if (opt && opt.method === "POST") return mk(202, { job: "a".repeat(32) });
      polls++; clock += 200;
      return polls < 3 ? mk(202, { pending: true }) : mk(200, { choices: [] }, { "X-AI-Job-Timing":
        JSON.stringify({ job_started_at: "2026-12-16T18:43:27.000Z", job_finished_at: "2026-12-16T18:43:35.000Z", upstream_ms: 8000 }) });
    }
  ` + range(rec, "async function serverAI(", "  /** «45 с»") + ";this.serverAI = serverAI; this.aiTiming = aiTiming;", sc);
  const aiRes = await sc.serverAI("{}", {});
  out.aiwait = { status: aiRes.status, timing: JSON.parse(JSON.stringify(sc.aiTiming(aiRes))),
    noHeader: JSON.parse(JSON.stringify(sc.aiTiming({ status: 410, headers: { get: () => null } }))) };

  // ---- строки приложения: термины, выгрузки, пакет
  const batch = read("site/js/batch.js"), exp = read("site/js/app/70-export.js"), html = read("site/index.html");
  out.strings = {
    lcLabel: /LC_LABEL = \{ fail: "Замечание"/.test(res),
    mdReadiness: /printReadiness\(report[^)]*\)[\s\S]{0,300}pr\.status/.test(range(exp, "function reportMarkdown(", "const items =")),
    ailogsBox: /id="batch-ailogs"(?![^>]*checked)/.test(html),
    ailogsOptIn: /\$\("batch-ailogs"\)\.checked\)[\s\S]{0,80}журналы ИИ\//.test(batch),
    finalAfterRegistry: range(batch, "async function finishItem(", "  async function start(").indexOf("log.final") > range(batch, "async function finishItem(", "  async function start(").indexOf("registryCheck"),
    noFinalBeforeFinish: !/ex\.log\.final =/.test(range(batch, "async function processItem(", "  /** Реестр СГР")),
    batchAnalyzeAI: /analyzeProduct\(product, ex(?:, run)?\)/.test(batch),
    xlsxNote: /BadExport\.PRINT_NOTE/.test(batch),
    textcheckLength: /finish === "length"/.test(res),
    promptMax: /НАИБОЛЬШИМ числом единиц в сутки/.test(cfg.prompt) && cfg.version === "6",   // v6 — рамки строк (D09)
  };
  console.log(JSON.stringify(out));
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
