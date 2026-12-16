// Находки аудита v6 (2026-12-16): ложное «полностью» в сверке ИИ с СГР, числа в разделах, оценка ИИ без числа,
// правки корректора против сверки с СГР, повтор шагов ИИ по архиву, имя продукта в сводке выгрузки.
// Без сети и без OpenRouter: ответы моделей — фикстуры. Печатает JSON — его проверяет tests/test_audit_v6.py.
const fs = require("fs"), path = require("path");
const ROOT = path.join(__dirname, "..");
const A = require(path.join(ROOT, "site/js/sgrai.js"));
const SL = require(path.join(ROOT, "site/js/sgrlabel.js"));
const LF = require(path.join(ROOT, "site/js/labelfix.js"));
const BadAudit = require(path.join(ROOT, "site/js/audit.js"));
globalThis.BadAudit = BadAudit;
const X = require(path.join(ROOT, "site/js/auditexport.js"));
const RP = require(path.join(ROOT, "tools/audit_replay.js"));
const { createEngine } = require(path.join(ROOT, "site/js/engine.js"));
const fflate = require(path.join(ROOT, "site/js/vendor/fflate.min.js"));
const fix = (n) => path.join(__dirname, "fixtures", n);
const dec = new TextDecoder(), enc = new TextEncoder();
const OUT = {};

// ---------- 1) пробы аудитора: при каждом сомнении — не «полностью»; нет оценки — не 0% ----------
{
  const a = "Состав: цинк. Срок годности: 24 месяца.", b = a.replace("24 месяца", "12 месяцев");
  const same = { title: "Состав", status: "same", sgr: "цинк", label: "цинк", comment: "" };
  const warning = { level: "warning", text: "Срок годности отличается" };
  const cases = [
    ["control-match", 100, same, [], "same"],
    ["control-diff", 100, { title: "Срок годности", sgr: "24 месяца", label: "12 месяцев", status: "differs", comment: "" }, ["confirmed"], "same"],
    ["unsure", 100, same, ["unsure"], "same"],
    ["duplicate", 100, same, ["false_alarm", "confirmed"], "same"],
    ["reversed", 100, same, ["confirmed", "false_alarm"], "same"],
    ["order", 100, same, [], "differs"],
    ["empty-quotes", 100, { ...same, sgr: "", label: "" }, [], "same"],
    ["quantity", 100, { title: "Срок годности", sgr: "24 месяца", label: "12 месяцев", status: "same", comment: "" }, ["false_alarm"], "same"],
    ["null", null, same, [], "same"],
    ["blank", "", same, [], "same"],
    ["zero", 0, same, [], "same"],
    ["string", "73.6", same, [], "same"],
    ["over", 140, same, [], "same"],
  ];
  OUT.probes = cases.map(([id, score, section, verdicts, order]) => {
    const args = { record: { data: { DOC_LABEL: a } }, labelText: verdicts.length ? b : a, diff: { fixes: verdicts.length ? [warning] : [] } };
    const body = { overall: score, summary: "Сверка", sections: [section], composition: { status: "same", missing: [], extra: [], different: [], order, comment: "" },
      program_findings: verdicts.map((verdict) => ({ id: 1, verdict, comment: "" })), fixes: [], missed: [] };
    const d = A.normalize(A.parseReply(JSON.stringify(body), "stop").data, args);
    return { id, level: d.level, overall: d.overall, scoreNote: d.scoreNote || null, capped: !!d.capped, capReasons: d.capReasons || [],
      findings: (d.findings || []).map((f) => [f.id, f.verdict, !!f.contradictory]), section: { noQuote: !!d.sections[0].noQuote, numbers: d.sections[0].numbers || null },
      conflict: d.conflict || null };
  });
}

// ---------- 2) числа и оценка ----------
OUT.numbers = [
  ["24 месяца", "2 года"], ["3 года", "Годен до: 12.2029"], ["+25°С", "25 °C"], ["730 дней", "24 мес"], ["4,2 г", "4200 мг"],
  ["от 0 до 25 °C", "от 0 °C до +25 °C"], ["24 месяца", "12 месяцев"], ["15 мг", "10 мг"], ["25 мкг", "2,5 мкг"],
].map(([s, l]) => [s, l, !!A.numbersDiffer(s, l)]);
OUT.score = [null, "", "abc", 140, -5, 0, 100, "73.6", "85%", 64.4].map((v) => [v, A.score(v)]);

// ---------- 3) правка корректора против сверки с СГР ----------
{
  const rows = [{ status: "spelling", label: "DL-альфатокоферола ацетат", sgr: "DL-альфа-токоферила ацетат" },
    { status: "same", label: "цинка сульфат", sgr: "цинка сульфат" }];
  OUT.sgrConflict = [
    ["DL-альфатокоферола", "DL-альфа-токоферола"],              // корректор предлагает третье написание — конфликт
    ["DL-альфатокоферола ацетат", "DL-альфа-токоферила ацетат"], // совпадает с СГР — не конфликт
    ["цинка сульфат,", "цинка сульфат;"],                        // строка без расхождения с СГР
  ].map(([wrong, right]) => [wrong, right, LF.sgrConflict({ wrong, right }, rows)]);
}

// ---------- 4) повтор шагов ИИ по архиву ----------
function clock(start = Date.parse("2026-12-16T09:00:00Z")) { let t = start; return { now: () => new Date((t += 1000)), mono: () => t }; }
function rnd(seed = 1) { let s = seed; return () => ((s = (s * 16807) % 2147483647) / 2147483647); }
const DATA = ["prohibited", "nutrients", "additives", "rules", "special"].map((n) => ({ name: n, text: fs.readFileSync(path.join(ROOT, `bad_checker/data/${n}.json`), "utf8") }));
const data = Object.fromEntries(DATA.map((d) => [d.name, JSON.parse(d.text)]));
const engine = createEngine(data), app = RP.appFunctions(), hash = RP.rulesHash(data);
const record = JSON.parse(fs.readFileSync(fix("registry_proceive.json"), "utf8")).elements[0];
const LABEL = fs.readFileSync(fix("proceive_ai.txt"), "utf8");
const REPLY = JSON.parse(fs.readFileSync(fix("ai_sgr_compare_proceive.json"), "utf8"));
const TYPOS = [
  { wrong: "DL-альфатокоферола", right: "DL-альфа-токоферола", note: "дефис" },   // расходится с написанием в СГР
  { wrong: "4,2 г", right: "4,5 г", note: "масса" },                             // меняет число
  { wrong: "нет такого фрагмента", right: "другой", note: "?" },                 // фрагмента нет
  { wrong: "Не является лекарством", right: "Не является лекарством.", note: "точка" },
];
function decide(t, rows) {           // то же правило, что typoDecision в приложении (60-result.js)
  if (!LABEL.includes(t.wrong)) return "rejected_not_found";
  if (LF.changesAmount(t.wrong, t.right) || LF.changesMeaning(t.wrong, t.right)) return "manual_only";
  return LF.sgrConflict(t, rows) ? "blocked_sgr_conflict" : "applied_to_draft";
}
function aiResponse(call, content) {
  const body = { model: "test/model", messages: [{ role: "user", content: "…" }] };
  const a = call.attempt(body, { reason: "initial" });
  a.done({ status: 200, data: { id: "gen-1", model: "test/model", choices: [{ finish_reason: "stop", message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0 } },
    text: JSON.stringify({ choices: [{ message: { content } }] }) });
}
function buildRun(capture) {
  const c = clock(), aud = BadAudit.create({ storage: "memory", now: c.now, mono: c.mono, random: rnd(capture === "full" ? 31 : 37), capture, app: { version: "t", build: "b" } });
  const run = aud.start({ entry: "single", requested_mode: "text", config_hash: hash });
  run.put("sources/input-1.txt", LABEL, { media_type: "text/plain; charset=utf-8", purpose: "input_text", sensitivity: "label_content" });
  const product = engine.productFromText(LABEL, { units_per_day: 1, label_text: LABEL });
  const rep = engine.analyze(product);
  run.put("analysis/product-1.json", { product, ai_data_for_textfindings: null, engine: "js", rules_hash: hash }, { purpose: "analyzer_input", sensitivity: "label_content" });
  run.revision("core", { provisional: true, pending: ["registry"], verdict: rep.verdict, counts: rep.counts, report: rep });
  const labelDiff = SL.compare(record.data.DOC_LABEL, LABEL, { useArea: record.data.DOC_USEAREA });
  const reg = { status: "found", number: record.data.NUMB_DOC, record, labelDiff, findings: [] };
  const rep2 = JSON.parse(JSON.stringify(rep)); app.applyRegistry(rep2, reg);
  run.put("registry/result-2.json", reg, { purpose: "registry_result", sensitivity: "public_registry" });
  run.revision("registry", { verdict: rep2.verdict, counts: rep2.counts, report: rep2 });
  // сверка ИИ с СГР
  const c1 = run.aiCall({ purpose: "sgr_check", model_requested: "test/model", route: "server_proxy", observation: "client_only" });
  const content = JSON.stringify(REPLY);
  aiResponse(c1, content);
  const parsed = A.parseReply(content, "stop"), norm = A.normalize(parsed.data, { record, labelText: LABEL, diff: labelDiff });
  c1.adoption({ raw_data: parsed.data, normalized: norm, score_rejected: false, level_capped: !!norm.capped });
  c1.end("applied");
  run.revision("ai_sgr", { verdict: rep2.verdict, counts: rep2.counts, report: rep2,
    ai_sgr: { overall: norm.overall, level: norm.level, capped: !!norm.capped, cap_reasons: norm.capReasons || [], call_id: c1.id, from_revision: "V3" } });
  // проверка текста ИИ (корректор)
  const c2 = run.aiCall({ purpose: "text_check", model_requested: "test/model", route: "server_proxy", observation: "client_only" });
  aiResponse(c2, JSON.stringify({ typos: TYPOS }));
  const rows = labelDiff.composition.rows, decisions = TYPOS.map((t) => decide(t, rows));
  TYPOS.forEach((t, i) => run.add("corrections", { call_id: c2.id, kind: "typo", original: t.wrong, proposal: t.right, decision: decisions[i] }));
  c2.adoption({ data: { typos: TYPOS } });
  c2.end("applied");
  run.revision("ai_text", { verdict: rep2.verdict, counts: rep2.counts, report: rep2, ai_sgr: { call_id: c1.id, from_revision: "V3" },
    ai_text: { typos: TYPOS.length, call_id: c2.id, from_revision: "V4" } });
  run.finish("succeeded");
  return { aud, run, decisions, norm };
}
async function zipOf(aud, id) {
  const r = await aud.load(id), blobs = {};
  for (const sha of r.blobs) blobs[sha] = await aud.getBlob(sha);
  const built = X.build({ runs: [r], blobs, resources: DATA, profile: "internal", app: { version: "2026-12-16.7", build: "abcdef123456", git_commit: null, git_commit_reason: "тест" } });
  const zip = X.zip(built, fflate.zipSync);
  return { zip, entries: fflate.unzipSync(zip) };
}
const rezip = (entries) => fflate.zipSync(Object.fromEntries(Object.entries(entries).map(([p, b]) => [p, [b, { level: 0 }]])));
function patch(entries, p, fn) {
  const e = { ...entries }, j = JSON.parse(dec.decode(e[p])); fn(j);
  e[p] = enc.encode(JSON.stringify(j, null, 2) + "\n");
  const m = JSON.parse(dec.decode(e["manifest.json"])), fe = m.files.find((f) => f.path === p);
  fe.bytes = e[p].length; fe.sha256 = BadAudit.sha256(e[p]);
  e["manifest.json"] = enc.encode(JSON.stringify(m, null, 2) + "\n");
  return rezip(e);
}
const brief = (r) => ({ ok: r.ok, match: r.match, complete: r.complete, status: r.status, net: r.network_attempts, summary: r.summary,
  steps: r.runs[0].steps.map((s) => ({ rev: s.revision_id, kind: s.kind, result: s.result, partial: !!s.partial, note: s.note,
    ai: s.ai ? s.ai.stages.map((x) => [x.stage, x.result]) : null, first: s.first_diff ? s.first_diff.title : null })) });

(async () => {
  const SAVE = process.env.AUDIT_OUT || null;
  const full = buildRun("full"), zf = await zipOf(full.aud, full.run.id);
  OUT.decisions = full.decisions;
  OUT.norm = { overall: full.norm.overall, level: full.norm.level };
  OUT.replay_full = brief(RP.replay(zf.zip));
  // подмена: в adoption.json записан другой итог нормализации — повтор находит расхождение на этапе нормализации
  const dirOf = (kind) => Object.keys(zf.entries).find((p) => new RegExp(`^runs/${full.run.id}/ai/[^/]+/adoption\\.json$`).test(p)
    && (kind === "sgr" ? "normalized" in JSON.parse(dec.decode(zf.entries[p])) : !("normalized" in JSON.parse(dec.decode(zf.entries[p])))));
  OUT.replay_tampered_sgr = brief(RP.replay(patch(zf.entries, dirOf("sgr"), (j) => { j.normalized.level = "full"; })));
  // подмена решения корректора в corrections.jsonl
  {
    const e = { ...zf.entries }, p = `runs/${full.run.id}/corrections.jsonl`;
    e[p] = enc.encode(dec.decode(e[p]).replace('"decision":"blocked_sgr_conflict"', '"decision":"applied_to_draft"'));
    const m = JSON.parse(dec.decode(e["manifest.json"])), fe = m.files.find((f) => f.path === p);
    fe.bytes = e[p].length; fe.sha256 = BadAudit.sha256(e[p]);
    e["manifest.json"] = enc.encode(JSON.stringify(m, null, 2) + "\n");
    OUT.replay_tampered_text = brief(RP.replay(rezip(e)));
  }
  // сбор basic: текст ответа модели не сохранён → выполненное совпало, но повтор неполный
  const basic = buildRun("basic"), zb = await zipOf(basic.aud, basic.run.id);
  OUT.replay_basic = brief(RP.replay(zb.zip));
  if (SAVE) { fs.writeFileSync(path.join(SAVE, "ai_full.zip"), zf.zip); fs.writeFileSync(path.join(SAVE, "ai_basic.zip"), zb.zip); }

  // ---------- 5) имя продукта в сводке: в отчётах движка product — строка ----------
  {
    const c = clock(), aud = BadAudit.create({ storage: "memory", now: c.now, mono: c.mono, random: rnd(41), app: { version: "t", build: "b" } });
    const r1 = aud.start({ entry: "single", requested_mode: "text", config_hash: "cfg" });
    r1.revision("core", { verdict: "ТРЕБУЕТ ПРОВЕРКИ", counts: { critical: 0, warning: 1, info: 0 },
      report: { product: "Просеив Ф", verdict: "ТРЕБУЕТ ПРОВЕРКИ", counts: { critical: 0, warning: 1, info: 0 }, findings: [] } });
    r1.finish("succeeded");
    const r2 = aud.start({ entry: "single", requested_mode: "text", config_hash: "cfg" });
    r2.revision("core", { verdict: "СООТВЕТСТВУЕТ", counts: { critical: 0, warning: 0, info: 0 } });   // ревизия без отчёта
    r2.finish("succeeded");
    const runs = [await aud.load(r1.id), await aud.load(r2.id)];
    const built = X.build({ runs, blobs: {}, resources: DATA, profile: "internal", app: { version: "2026-12-16.7", build: "abcdef123456", git_commit: null, git_commit_reason: "тест" } });
    const e = fflate.unzipSync(X.zip(built, fflate.zipSync));
    const sum = dec.decode(e["01_SUMMARY_RU.md"]);
    OUT.summary = { lines: sum.split("\n").filter((l) => l.startsWith("- Продукт:")), index_csv: dec.decode(e["index.csv"]) };
  }
  process.stdout.write(JSON.stringify(OUT));
})().catch((e) => { console.error(e); process.exit(1); });
