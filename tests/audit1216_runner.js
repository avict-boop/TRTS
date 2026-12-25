// Регрессии внешнего аудита 16.12: сверка с СГР, режим приёма, правки текста, ИИ, реестр, история, офлайн, маркировка.
// Без сети и без OpenRouter: выводит JSON { id: результат }, проверки — в tests/test_audit_1216.py.
const fs = require("fs"), path = require("path"), vm = require("vm");
const ROOT = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const E = require("../site/js/engine.js"), SL = require("../site/js/sgrlabel.js"), R = require("../site/js/registry.js");
const AI = require("../site/js/sgrai.js"), X = require("../site/js/aiextract.js"), T = require("../site/js/textprep.js");
const F = require("../site/js/labelfix.js");
const db = (n) => JSON.parse(read(`bad_checker/data/${n}.json`));
const rules = db("rules");
const engine = E.createEngine({ prohibited: db("prohibited"), nutrients: db("nutrients"), additives: db("additives"), rules, special: db("special") });
const range = (src, a, b) => src.slice(src.indexOf(a), src.indexOf(b, src.indexOf(a) + a.length));
const out = {};

// ---- сверка этикетки с СГР
const cmp = (doc, lab) => {
  const r = SL.compare(doc, lab, { engine, additiveName: engine.additiveName });
  return { overall: r.overall, level: r.level, compositionMissing: !!r.compositionMissing,
    fixes: r.fixes.map((f) => [f.level, f.area, f.text]),
    rows: r.composition ? r.composition.rows.map((x) => [x.sgr, x.label, x.status, x.amount || null]) : [],
    sections: r.sections.map((s) => [s.key, s.status, s.sim, !!s.negation]) };
};
const DOC = "Состав: цинка глюконат, мальтодекстрин. Условия хранения: при температуре от +5 до +25 °С. Срок годности: 24 месяца.";
out.sgr = {
  same: cmp(DOC, DOC),
  sign: cmp(DOC, DOC.replace("+5", "-5")),
  noComposition: cmp(DOC, DOC.replace("Состав: цинка глюконат, мальтодекстрин. ", "")),
  negation: cmp("Состав: цинк. Противопоказания: беременность и кормление грудью.", "Состав: цинк. Противопоказания: не беременность и кормление грудью."),
  shelf: cmp("Состав: цинк. Срок годности: 24 месяца.", "Состав: цинк. Срок годности: 25 месяцев."),
  shelfManual: cmp("Состав: цинк. Срок годности: 24 месяца.", "Состав: цинк. Срок годности: см. упаковку."),
  amount: cmp("Состав: цинк 10 мг, мальтодекстрин.", "Состав: цинк 20 мг, мальтодекстрин."),
  unit: cmp("Состав: цинк 10 мг, мальтодекстрин.", "Состав: цинк 10 мкг, мальтодекстрин."),
  sameMass: cmp("Состав: цинк 10 мг, мальтодекстрин.", "Состав: цинк 10000 мкг, мальтодекстрин."),
  salt: cmp("Состав: магния цитрат.", "Состав: магния оксид."),
  maker: cmp("Состав: цинк. Изготовитель: Альфа Фарма, Москва.", "Состав: цинк. Изготовитель: Альфа Косметик, Казань."),
  makerSame: cmp("Состав: цинк. Изготовитель: ООО «Альфа Фарма», Москва.", "Состав: цинк. Изготовитель: Альфа Фарма, г. Москва."),
  onlyShelf: cmp("Состав: цинк.", "Срок годности: 2 года."),
};
const reg = (doc, label) => {
  const r = R.compareAll({ data: { NUMB_DOC: "TEST", STATUS: { name: "Подписан и действует" }, DOC_LABEL: doc } },
    { engine, text: label, product: engine.productFromText(label) });
  return r.findings.map((f) => [f.level, f.code, f.message]);
};
out.registry = {
  unit: reg("Состав: цинк 10 мг.", "Состав: цинк 10 мкг."),
  sameMass: reg("Состав: цинк 10 мг.", "Состав: цинк 10000 мкг."),
  salt: reg("Состав: магния цитрат.", "Состав: магния оксид."),
  noLabelDoc: R.compareAll({ data: { NUMB_DOC: "TEST", STATUS: { name: "Подписан и действует" } } },
    { engine, text: "Состав: цинк 10 мг.", product: engine.productFromText("Состав: цинк 10 мг.") }).findings.map((f) => [f.level, f.code, f.message]),
};

// ---- режим приёма
out.dosing = Object.fromEntries([
  ["regular", "Рекомендации по применению: по 2 капсулы 2 раза в день."],
  ["range", "Рекомендации по применению: по 1–3 капсулы в день."],
  ["half", "Содержание в 2 капсулах: цинк 10 мг. Рекомендации по применению: по 1 капсуле ежедневно."],
  ["fraction", "Рекомендации по применению: по ½ капсулы 2 раза в день."],
  ["decimal", "Рекомендации по применению: по 0,5 капсулы в день."],
  ["noPo", "Рекомендации по применению: 2 капсулы 2 раза в день."],
  ["en", "Take 2 capsules twice daily."],
  ["daily", "Содержание в суточной дозе: цинк 10 мг. Рекомендации: по 2 капсулы в день."],
  ["missing", "Состав: цинк 10 мг."],
  ["groups", "Рекомендации: взрослым по 1 капсуле в день, детям по 2 капсулы в день."],
  ["cap", "Рекомендации: не более 3 капсул в день."],
  ["capWithRegimen", "Рекомендации: по 1 капсуле 2 раза в день, не более 3 капсул в день."],
].map(([k, t]) => [k, T.dosing(t)]));

// ---- исправление текста: правка числа или единицы — только вручную
const fx = F.build("Состав: витамин D3 100 мкг, витамн C 50 мг.", [], { typos: [{ wrong: "100 мкг", right: "10 мкг" }, { wrong: "витамн", right: "витамин" }] });
out.labelfix = { plain: fx.plain, manual: (fx.manual || []).map((m) => m.title || m.text || JSON.stringify(m)),
  changes: [F.changesAmount("100 мкг", "10 мкг"), F.changesAmount("10 мг", "10 мкг"), F.changesAmount("витамн", "витамин"), F.changesAmount("D3 10", "D3 10")] };

// ---- сверка с СГР ИИ: обрыв ответа, цитаты, уровень
const ctx = { record: { data: { DOC_LABEL: DOC } }, labelText: DOC.replace("+5", "-5"), diff: { fixes: [{ level: "warning", text: "Температура хранения другая" }] } };
const trunc = AI.parseReply('{"overall":100,"summary":"совпадает"}', "length");
out.sgrai = {
  truncated: trunc.truncated === true,
  truncatedLevel: AI.normalize(trunc.data, { ...ctx, truncated: true }).level,
  emptyLevel: AI.normalize({ overall: 100, level: "full", sections: [], program_findings: [] }, ctx).level,
  quoteSign: AI.quoteFound("от +5 до +25 °С", "при температуре от -5 до +25 °С"),
  quoteNegation: AI.quoteFound("беременность не противопоказана", "беременность противопоказана не рекомендуется"),
  quoteExact: AI.quoteFound("от +5 до +25 °С", DOC),
  quoteSpacing: AI.quoteFound("при температуре от +5 до +25 °С", "при  температуре\nот +5 до +25 °С"),
  // латиница и кириллица, одинаковые на вид, — одна буква; другое число — нет
  quoteHomoglyph: AI.quoteFound("дополнительного источника витаминов C, E, D3, B6, B12", "дополнительного источника витаминов С, Е, D3, В6, B12."),
  quoteHomoglyphNum: AI.quoteFound("витаминов C, E, D3, B6", "витаминов С, Е, D3, В12"),
  quoteEnglishHe: AI.quoteFound("he can take it daily", "не can take it daily"),
};

// ---- анкета ИИ: число в цитате, 0 приёмов, пустые вещества, пропущенное вещество
const fixture = () => X.parseReply(JSON.parse(read("tests/fixtures/ai_extract_orzax_d3.json")).choices[0].message.content).data;
const cfg = rules.ai_extract;
const warn = (checks) => checks.filter((c) => c.level === "warning").map((c) => c.field);
out.aiextract = {
  normal: warn(X.validate(fixture(), cfg)),
  amount: (() => { const d = fixture(); d.actives[0].amount = 0.1; return warn(X.validate(d, cfg)); })(),
  empty: (() => { const d = fixture(); d.actives = []; return warn(X.validate(d, cfg)); })(),
  zero: (() => { const d = fixture(); d.dosing.units_per_intake = 0; return warn(X.validate(d, cfg)); })(),
  missed: (() => {
    const d = fixture(); d.actives = [];
    const ai = X.toProduct(d, cfg, engine), parsed = engine.productFromText(d.transcript);
    return X.missedActives(ai, parsed, engine);
  })(),
  missedNone: (() => { const d = fixture(); return X.missedActives(X.toProduct(d, cfg, engine), engine.productFromText(d.transcript), engine); })(),
};

// ---- повторная проверка: замечания реестра до ответа реестра — «не перепроверено», «возможно превышение» — не устранено
const history = read("site/js/app/30-history.js");
const recheck = vm.runInNewContext("(" + range(history, "function recheckDiff(", "  function deleteHistory(").trim() + ")");
const before = { snap: { findings: [["critical", "over_upper:magnesium", "превышение"], ["warning", "sgr_registry_name", "название другое"]] } };
const bucket = (d) => Object.fromEntries(Object.entries(d).map(([k, v]) => [k, v.map((x) => (typeof x === "string" ? x : JSON.stringify(x)))]));
out.recheck = {
  pending: bucket(recheck(before, { findings: [{ level: "warning", code: "over_upper_possible:magnesium", message: "возможно превышение" }], label_checks: [], nutrients: [] })),
  checked: bucket(recheck(before, { findings: [{ level: "warning", code: "over_upper_possible:magnesium", message: "возможно превышение" }], label_checks: [], nutrients: [], registry_checked: true })),
  // превышение пропало вместе с веществом — неизвестно; вещество есть и доза в норме — устранено
  vanished: bucket(recheck(before, { findings: [], label_checks: [], nutrients: [], registry_checked: true })),
  normal: bucket(recheck(before, { findings: [{ level: "ok", code: "within:magnesium", message: "в норме" }], label_checks: [],
    nutrients: [{ nutrient_id: "magnesium", daily_amount: 100, upper: 350 }], registry_checked: true })),
};

// ---- реестр: повторный ответ не удваивает замечания
const res = read("site/js/app/60-result.js");
const rc = vm.createContext({});
vm.runInContext(range(res, "function mergeFindings(", "  /** «Как ИИ"), rc);
const rep = { findings: [{ level: "warning", code: "label_x", message: "x" }] };
const rr = { status: "found", findings: [{ level: "warning", code: "sgr_registry_name", message: "название другое" }, { level: "info", code: "sgr_label_none", message: "нет текста" }] };
rc.applyRegistry(rep, rr); rc.applyRegistry(rep, rr);
out.applyRegistry = { counts: rep.counts, codes: rep.findings.map((f) => f.code), checked: rep.registry_checked === true };

// ---- проверка текста ИИ: ответ по прежней этикетке не попадает в новую
(async () => {
  let resolve;
  const state = { lastProduct: { label_text: "Продукт А: витамин D3 100 мкг." }, RULES: rules, aiText: null, aiKey: () => "sk-or-v1-proxy",
    $: () => ({ value: "mock/model" }), refreshFixedBox: () => {}, notifyHook: () => {}, dbg: () => {}, showError: () => {}, waitIn: () => () => {},
    BadAIExtract: X, BadLabelFix: F, postAINoLimit: () => new Promise((r) => { resolve = r; }),
    curRun: null, auditAI: () => null };   // журнал аудита выключен: эта проверка — о гонке ответов
  const tc = vm.createContext(state);
  vm.runInContext(range(res, "async function runAITextCheck(", "  function refreshFixedBox("), tc);
  // решение по правке — общая функция приложения (без сверки с СГР: regState нет)
  Object.assign(state, { regState: null, report: null, aiSgrFor: () => null, AI_VERDICT: {} });
  vm.runInContext(range(res, "  function typoDecision(", "  /** Сводка решений по правкам корректора"), tc);
  const accepted = () => vm.runInContext("acceptedTypos().map((t) => t.wrong)", tc);
  const reply = { res: { ok: true, status: 200 }, ms: 1, data: { model: "mock/model", choices: [{ message: { content: JSON.stringify({ typos: [{ wrong: "Продукт", right: "Продукты" }], translation: [], unclear: [] }) } }] } };
  const p = tc.runAITextCheck();
  const newer = { label_text: "Продукт Б: витамин D3 100 мкг." };
  tc.lastProduct = newer; tc.aiText = null;
  resolve(reply); await p;
  const raced = { aiText: tc.aiText, typos: accepted().length };
  // без смены этикетки ответ применяется; правка числа помечается и в исправленный текст не идёт
  tc.lastProduct = { label_text: "Продукт А: витамин D3 100 мкг." }; tc.aiText = null;
  const amountReply = { ...reply, data: { ...reply.data, choices: [{ message: { content: JSON.stringify({ typos: [{ wrong: "100 мкг", right: "10 мкг" }, { wrong: "Продукт", right: "Продукты" }], translation: [], unclear: [] }) } }] } };
  const p2 = tc.runAITextCheck(); resolve(amountReply); await p2;
  out.textRace = { raced, applied: { typos: tc.aiText && tc.aiText.data.typos.map((t) => [t.wrong, t.found, t.amount]), labelTypos: accepted() } };

  // ---- офлайн: ответы сервера (api/…) и version.json — только из сети
  const listeners = {};
  const sc = vm.createContext({ self: { addEventListener: (k, fn) => { listeners[k] = fn; }, skipWaiting: () => {}, clients: { claim: () => {} } },
    URL, location: { origin: "https://test.local" }, fetch: () => Promise.reject(new Error("offline")), caches: { match: async () => ({ stale: true }), open: async () => ({}) } });
  vm.runInContext(read("site/sw.js"), sc);
  const responded = (u) => { let used = false; listeners.fetch({ request: { url: u, method: "GET", cache: "default" }, respondWith: () => { used = true; } }); return used; };
  out.sw = { api: responded("https://test.local/api/registry?field=NUMB_DOC&value=1"), sub: responded("https://test.local/app/api/health"),
    version: responded("https://test.local/version.json"), page: responded("https://test.local/js/engine.js") };

  // ---- статус готовности к печати
  globalThis.BadEngine = E;
  require("../site/js/export.js");
  const BE = globalThis.BadExport;
  // полный отчёт: список замечаний, итог и сверка с записью реестра (готовность строже с реоценки .17)
  const okRep = { counts: { critical: 0, warning: 0, info: 1, ok: 3 }, label_checks: [{ id: "a", status: "ok" }], registry_checked: true,
    findings: [], verdict: "СООТВЕТСТВУЕТ", sgr_label: { compared: true, partial: false, composition: true } };
  out.print = {
    ready: BE.printReadiness(okRep, { doubts: [] }),
    notChecked: BE.printReadiness({ ...okRep, registry_checked: false }, {}),
    manual: BE.printReadiness({ ...okRep, label_checks: [{ id: "a", status: "manual" }] }, {}),
    doubts: BE.printReadiness(okRep, { doubts: ["доза D3"] }),
    warnings: BE.printReadiness({ ...okRep, counts: { critical: 1, warning: 2 } }, {}),
    noLabelDoc: BE.printReadiness({ ...okRep, findings: [{ level: "info", code: "sgr_label_none" }] }, {}),
  };
  process.stdout.write(JSON.stringify(out));
})().catch((e) => { console.error(e); process.exit(1); });
