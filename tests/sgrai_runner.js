// Сверка с СГР с помощью ИИ (site/js/sgrai.js) без сети: запрос к модели и проверка ответа.
// stdin — кейсы { num?, label?, reply?, strict?, model? } → { request, normalized }; { parse, finish } → разбор ответа.
const fs = require("fs"), path = require("path");
const SL = require("../site/js/sgrlabel.js"), A = require("../site/js/sgrai.js");
const fix = (n) => path.join(__dirname, "fixtures", n);
const rules = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "bad_checker", "data", "rules.json"), "utf8"));
const proceive = JSON.parse(fs.readFileSync(fix("registry_proceive.json"), "utf8")).elements[0];
const real = JSON.parse(fs.readFileSync(fix("registry_real.json"), "utf8")).elements;
const LABEL = fs.readFileSync(fix("proceive_ai.txt"), "utf8");
const REPLY = JSON.parse(fs.readFileSync(fix("ai_sgr_compare_proceive.json"), "utf8"));
const out = [];
for (const c of JSON.parse(fs.readFileSync(0, "utf8"))) {
  // разбор ответа: { parse: текст, finish } → { data, truncated } | { error }
  if (c.parse !== undefined) { out.push(A.parseReply(c.parse, c.finish)); continue; }
  const record = c.num ? real.find((e) => e.data.NUMB_DOC === c.num) : proceive;
  const labelText = c.label != null ? c.label : LABEL, d = record.data;
  const diff = SL.compare(d.DOC_LABEL, labelText, { useArea: d.DOC_USEAREA });
  const request = A.buildRequest(rules.ai_sgrcheck, { record, labelText, diff, model: c.model || "test/model", strict: c.strict !== false });
  const reply = c.reply === undefined ? REPLY : c.reply;
  out.push({ request, fixes: diff.fixes.map((f) => f.text), partial: !!diff.partial,
    normalized: A.normalize(reply, { record, labelText, diff }) });
}
out.push({ consts: { SECTION_STATUS: A.SECTION_STATUS, VERDICT: A.VERDICT } });
process.stdout.write(JSON.stringify(out));
