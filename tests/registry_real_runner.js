// Сверка с реальными записями реестра СГР (tests/fixtures/registry_real.json): stdin — кейсы, stdout — результаты.
// Кейс { parse: "<номер>" } — разбор утверждённой этикетки записи; { text } — полная проверка этикетки по реестру.
const fs = require("fs"), path = require("path");
const E = require("../site/js/engine.js"), R = require("../site/js/registry.js"), SL = require("../site/js/sgrlabel.js");
const dataDir = path.join(__dirname, "..", "bad_checker", "data");
const load = (n) => JSON.parse(fs.readFileSync(path.join(dataDir, n + ".json"), "utf8"));
const engine = E.createEngine({ prohibited: load("prohibited"), nutrients: load("nutrients"), additives: load("additives"),
  rules: load("rules"), special: load("special") });
const elements = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "registry_real.json"), "utf8")).elements;
// как поиск портала: подстрока поля (пробелы схлопнуты)
const fetchJson = async (field, value) => ({ elements: elements.filter((e) => String(e.data[field] || "").replace(/\s+/g, " ").includes(value)) });
(async () => {
  const out = [];
  for (const c of JSON.parse(fs.readFileSync(0, "utf8"))) {
    if (c.parse) {
      const d = elements.find((e) => e.data.NUMB_DOC === c.parse).data, A = SL.analyze(d.DOC_LABEL);
      out.push({ byKey: Object.fromEntries(Object.entries(A.byKey).map(([k, v]) => [k, v.value])), phrases: A.phrases, comps: A.comps, partial: A.partial });
      continue;
    }
    const product = engine.productFromText(c.text, { units_per_day: 1, label_text: c.text });
    const r = await R.check({ engine, text: c.text, product, fetchJson, latinize: E.latinize, findSgr: E.findSgr });
    const d = r.labelDiff;
    out.push({ status: r.status, codes: r.findings.map((f) => `${f.level}:${f.code}`).sort(), messages: r.findings.map((f) => f.message),
      diff: d && { overall: d.overall, partial: d.partial, sections: Object.fromEntries(d.sections.map((s) => [s.key, s.status])),
        sources: Object.fromEntries(d.sections.filter((s) => s.source).map((s) => [s.key, s.source])),
        phrases: d.phrases.map((p) => [p.text, p.found]), sgrCompositions: d.sgrCompositions,
        composition: d.composition && { score: d.composition.score, counts: d.composition.counts } } });
  }
  process.stdout.write(JSON.stringify(out));
})();
