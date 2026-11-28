// Извлечение состава ИИ (site/js/aiextract.js) на сохранённых ответах настоящей модели: разбор, проверки, продукт, итог.
const fs = require("fs"), path = require("path");
const E = require("../site/js/engine.js"), X = require("../site/js/aiextract.js");
const load = (n) => JSON.parse(fs.readFileSync(path.join(__dirname, "..", "bad_checker", "data", n + ".json"), "utf8"));
const rules = load("rules"), cfg = rules.ai_extract;
const engine = E.createEngine({ prohibited: load("prohibited"), nutrients: load("nutrients"), additives: load("additives"), rules, special: load("special") });
const out = {};
for (const f of ["ai_extract_orzax_d3", "ai_extract_proceive"]) {
  const r = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", f + ".json"), "utf8"));
  const { data } = X.parseReply(r.choices[0].message.content);
  const checks = X.validate(data, cfg), p = X.toProduct(data, cfg, engine);
  const rep = engine.analyze({ name: p.name, ingredients: p.ingredients, units_per_day: p.units_per_day, amounts_per_unit: p.amounts_per_unit, label_text: p.label_text });
  out[f] = { name: p.name, perDay: p.units_per_day, perUnit: p.amounts_per_unit, checks: checks.map((c) => `${c.level}:${c.field}`),
    nutrients: Object.fromEntries(rep.nutrients.map((n) => [n.nutrient_id, n.daily_amount])), verdict: rep.verdict,
    codes: rep.findings.filter((x) => x.level !== "ok").map((x) => x.code).sort(), compare: X.compareWithParser(p, engine.productFromText(data.transcript), engine) };
}
// разбор ответа: обёртка ```json, лишний текст вокруг, мусор
out.parse = [X.parseReply('```json\n{"a":1}\n```').data, X.parseReply('Вот анкета: {"a":2} — готово').data, !!X.parseReply("нет json").error];
out.units = ["mg", "мкг", "µg", "IU", "МЕ", "мг ТЭ", "КОЕ", "ppm"].map((u) => X.normUnit(u, cfg));
// запрос: строгая схема; без неё — схема в тексте задания
const req = X.buildRequest(cfg, "m", { images: ["data:image/jpeg;base64,AA"], texts: ["Состав: цинк"] }, true), req2 = X.buildRequest(cfg, "m", {}, false);
out.request = [req.response_format.type, req.messages[0].content.length, !req2.response_format, req2.messages[0].content[0].text.includes('"actives"')];
process.stdout.write(JSON.stringify(out));
