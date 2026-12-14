// Прогоняет набор этикеток через JS-движок: stdin — JSON-массив кейсов, stdout — результаты.
const fs = require("fs");
const path = require("path");
const { createEngine } = require("../site/js/engine.js");
const dataDir = path.join(__dirname, "..", "bad_checker", "data");
const load = (n) => JSON.parse(fs.readFileSync(path.join(dataDir, n + ".json"), "utf8"));
const engine = createEngine({ prohibited: load("prohibited"), nutrients: load("nutrients"),
  additives: load("additives"), rules: load("rules"), special: load("special") });
const cases = JSON.parse(fs.readFileSync(0, "utf8"));
const out = cases.map((c) => {
  const text = c.ocr ? engine.fixOcrText(c.text) : c.text;
  const p = engine.productFromText(text, { units_per_day: c.units_per_day ?? 1,
    label_text: c.label_text ?? text });
  if (c.name) p.name = c.name;
  p.facts = c.facts || null;
  const r = engine.analyze(p);
  return { verdict: r.verdict, codes: r.findings.map((f) => f.code).sort(),
    fixed: text,
    ingredients: p.ingredients.map((i) => [i.name, i.amount, i.unit, i.label_pct ?? null, i.block || 0]),
    nutrients: r.nutrients.map((n) => [n.nutrient_id, +n.daily_amount.toFixed(6), +n.daily_min.toFixed(6), n.upper ?? null, n.upper_min ?? null, n.limit_note ?? null, n.adequate_max ?? null]),
    messages: r.findings.map((f) => f.message).sort(),
    label: r.label_checks.map((i) => [i.id, i.status, i.message, i.fix, i.missing, i.liability]) };
});
process.stdout.write(JSON.stringify(out));
