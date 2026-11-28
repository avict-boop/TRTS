// Сверка с реестром СГР (site/js/registry.js) на сохранённой записи реестра: stdin — кейсы, stdout — результаты.
const fs = require("fs"), path = require("path");
const E = require("../site/js/engine.js"), R = require("../site/js/registry.js");
const dataDir = path.join(__dirname, "..", "bad_checker", "data");
const load = (n) => JSON.parse(fs.readFileSync(path.join(dataDir, n + ".json"), "utf8"));
const engine = E.createEngine({ prohibited: load("prohibited"), nutrients: load("nutrients"), additives: load("additives"),
  rules: load("rules"), special: load("special") });
const base = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "registry_proceive.json"), "utf8")).elements[0];
(async () => {
  const out = [];
  for (const c of JSON.parse(fs.readFileSync(0, "utf8"))) {
    const rec = JSON.parse(JSON.stringify(base));
    Object.assign(rec.data, c.patch || {});
    const elements = c.empty ? [] : [rec];
    const fetchJson = async (field, value) => ({ elements: elements.filter((e) => String(e.data[field] || "").includes(value)) });
    const product = engine.productFromText(c.text, { units_per_day: 1, label_text: c.text });
    product.name = c.name || product.name;
    const r = await R.check({ engine, text: c.text, product, fetchJson, latinize: E.latinize, findSgr: E.findSgr });
    out.push({ status: r.status, codes: r.findings.map((f) => `${f.level}:${f.code}`).sort(), messages: r.findings.map((f) => f.message) });
  }
  process.stdout.write(JSON.stringify(out));
})();
