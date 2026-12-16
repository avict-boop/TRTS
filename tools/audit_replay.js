#!/usr/bin/env node
/* Повторный запуск проверки по архиву для аудита (формат 1.x) — без сети, без новых запросов к ИИ, без изменения истории.

   node tools/audit_replay.js TRTS_Audit_….zip [--data archive|site] [--run RUN_ID] [--json]

   Для каждой ревизии из replay/{run}/plan.json:
   • core — продукт на входе движка (runs/{run}/analysis/product-N.json) прогоняется движком site/js/engine.js этой копии TRTS,
     плюс сверка с текстом этикетки (aiextract.textFindings), как в приложении;
   • registry — к пересчитанному результату применяется сохранённый ответ реестра (runs/{run}/registry/result-N.json)
     той же функцией applyRegistry, что в приложении (берётся из site/js/app.js);
   • сверки ИИ и ошибки реестра не воспроизводятся (нужен внешний сервис) — помечаются причиной.
   Нормализованные факты (суточные дозы, проверки маркировки, коды замечаний, счётчики, итог) сравниваются с записанными;
   при различии называется первый разошедшийся этап. Временные метки и служебные ID не сравниваются (перечень — в plan.json).
   Справочники: по умолчанию — из архива (resources/data), --data site — из этой копии программы (bad_checker/data).
   Выход: 0 — всё воспроизводимое совпало; 1 — есть различия; 2 — архив не читается. */
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.resolve(__dirname, "..");
const SITE = path.join(ROOT, "site", "js");

// ---------- без сети: любая попытка — ошибка и счётчик ----------
const NET = { attempts: 0 };
const deny = (what) => () => { NET.attempts++; throw new Error(`воспроизведение без сети: попытка ${what} запрещена`); };
globalThis.fetch = deny("fetch");
for (const m of ["http", "https", "net", "tls", "dns"]) {
  const mod = require(m);
  for (const k of ["request", "get", "connect", "createConnection", "lookup", "resolve"]) if (typeof mod[k] === "function") mod[k] = deny(`${m}.${k}`);
}

const fflate = require(path.join(SITE, "vendor", "fflate.min.js"));
const { createEngine } = require(path.join(SITE, "engine.js"));
const BadAIExtract = require(path.join(SITE, "aiextract.js"));
const BadTextPrep = require(path.join(SITE, "textprep.js"));
const DATA_FILES = ["prohibited", "nutrients", "additives", "rules", "special"];

/** mergeFindings и applyRegistry — исходный текст из собранного приложения (тот же код, что дал результат). */
function appFunctions() {
  const src = fs.readFileSync(path.join(SITE, "app.js"), "utf8");
  const range = (a, b) => { const i = src.indexOf(a); if (i < 0) throw new Error(`в app.js нет «${a}»`); const j = src.indexOf(b, i + a.length); if (j < 0) throw new Error(`в app.js нет «${b}»`); return src.slice(i, j); };
  const ctx = vm.createContext({});
  vm.runInContext(range("function mergeFindings(", "/** Результат проверки по реестру"), ctx);
  vm.runInContext(range("function applyRegistry(", "/** «Как ИИ прочитал этикетку»"), ctx);
  return { mergeFindings: ctx.mergeFindings, applyRegistry: ctx.applyRegistry };
}
/** Отпечаток справочников — как window.BAD.rulesHash в приложении (FNV-1a по JSON.stringify). */
function rulesHash(data) {
  let h = 2166136261;
  for (const ch of JSON.stringify(data)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return h.toString(36);
}
const round = (x) => (typeof x === "number" ? +x.toPrecision(12) : x ?? null);
function normalize(rep) {
  return {
    nutrients: (rep.nutrients || []).map((x) => ({ id: x.nutrient_id, daily_min: round(x.daily_min ?? x.daily_amount), daily: round(x.daily_amount), unit: x.unit, upper: round(x.upper ?? null) })),
    label_checks: (rep.label_checks || []).map((i) => [i.id, i.status]),
    finding_codes: (rep.findings || []).map((f) => f.code).sort(),
    counts: rep.counts,
    verdict: rep.verdict,
  };
}
const normExpected = (e) => ({ ...e, nutrients: (e.nutrients || []).map((x) => ({ ...x, daily_min: round(x.daily_min), daily: round(x.daily), upper: round(x.upper) })) });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// порядок этапов: расчёт доз → проверки маркировки → замечания → счётчики → итог
const STAGES = [["nutrients", "расчёт суточных доз и сравнение с нормами"], ["label_checks", "проверки маркировки"],
  ["finding_codes", "замечания"], ["counts", "счётчики уровней"], ["verdict", "итог"]];
function firstDiff(exp, act) {
  for (const [k, title] of STAGES) {
    if (same(exp[k], act[k])) continue;
    const d = { stage: k, title };
    if (k === "finding_codes") { d.missing = exp[k].filter((c) => !act[k].includes(c)); d.extra = act[k].filter((c) => !exp[k].includes(c)); }
    else if (k === "nutrients" || k === "label_checks") {
      const key = (x) => (Array.isArray(x) ? x[0] : x.id);
      const em = new Map(exp[k].map((x) => [key(x), x])), am = new Map(act[k].map((x) => [key(x), x]));
      d.items = [...new Set([...em.keys(), ...am.keys()])].filter((id) => !same(em.get(id), am.get(id))).slice(0, 20)
        .map((id) => ({ id, expected: em.get(id) ?? null, actual: am.get(id) ?? null }));
    } else { d.expected = exp[k]; d.actual = act[k]; }
    return d;
  }
  return null;
}

function replay(zipBytes, opts = {}) {
  const files = fflate.unzipSync(zipBytes);
  const dec = new TextDecoder();
  const json = (p) => { if (!files[p]) throw new Error(`нет файла ${p}`); return JSON.parse(dec.decode(files[p])); };
  const manifest = json("manifest.json");
  const data = {};
  for (const n of DATA_FILES) {
    if (opts.data === "site") data[n] = JSON.parse(fs.readFileSync(path.join(ROOT, "bad_checker", "data", n + ".json"), "utf8"));
    else data[n] = json(`resources/data/${n}.json`);
  }
  const hash = rulesHash(data);
  const engine = createEngine(data);
  const app = appFunctions();
  const redactions = files["redactions.json"] ? json("redactions.json").items || [] : [];
  const pseudoRefs = new Set(redactions.filter((r) => r.kind === "pseudonymized").map((r) => String(r.ref || "").split("#")[0]));
  const out = { export_id: manifest.export_id, export_profile: manifest.export_profile || null, data_source: opts.data === "site" ? "site" : "archive",
    rules_hash: hash, network_attempts: 0, paid_requests: 0, history_changed: false, runs: [] };
  const plans = Object.keys(files).filter((p) => /^replay\/[^/]+\/plan\.json$/.test(p)).sort();
  for (const p of plans) {
    const plan = json(p);
    if (opts.run && plan.run_id !== opts.run) continue;
    const R = { run_id: plan.run_id, rules_hash_recorded: plan.rules_hash || null, config_drift: !!(plan.rules_hash && plan.rules_hash !== hash), steps: [] };
    const cores = new Map();     // analyzer_input_ref → пересчитанный отчёт ядра
    for (const s of plan.steps || []) {
      const st = { revision_id: s.revision_id, kind: s.kind, replayable: s.replayable, result: "skipped", note: null, first_diff: null };
      R.steps.push(st);
      if (!s.expected) { st.note = "в ревизии нет результата для сравнения"; continue; }
      if (s.replayable === "no_analyzer_input") { st.note = "вход движка не записан"; continue; }
      if (/^not_replayable/.test(s.replayable)) { st.note = s.replayable === "not_replayable_ai_opinion" ? "мнение ИИ: нужен внешний сервис — сравнивается по сохранённому ответу, не пересчитывается" : "реестр не ответил — нечего применять"; continue; }
      try {
        if (!cores.has(s.analyzer_input_ref)) {
          const inp = json(s.analyzer_input_ref.split("#")[0]);
          const product = inp.product;
          const rep = engine.analyze(product);
          const text = inp.ai_data_for_textfindings ? String(inp.ai_data_for_textfindings.transcript || "") : "";
          if (text) {
            const extra = BadAIExtract.textFindings(product, engine.productFromText(text), engine, BadTextPrep.dosing(BadTextPrep.stripWebNoise(text).text));
            if (extra.length) app.mergeFindings(extra, rep);
          }
          cores.set(s.analyzer_input_ref, rep);
        }
        const rep = JSON.parse(JSON.stringify(cores.get(s.analyzer_input_ref)));
        if (s.replayable === "registry_from_saved_responses") app.applyRegistry(rep, json(s.registry_result_ref.split("#")[0]));
        const act = normalize(rep), exp = normExpected(s.expected);
        st.first_diff = firstDiff(exp, act);
        st.result = st.first_diff ? "differs" : "equal";
        if (st.first_diff) {
          const why = [];
          if (R.config_drift) why.push(`справочники отличаются от использованных при проверке (${plan.rules_hash} → ${hash})`);
          if (pseudoRefs.has(s.analyzer_input_ref.split("#")[0])) why.push("вход движка обезличен (внешний профиль) — различие может быть вызвано заменой реквизитов");
          st.note = why.join("; ") || null;
        }
      } catch (e) { st.result = "error"; st.note = e.message; }
    }
    out.runs.push(R);
  }
  out.network_attempts = NET.attempts;
  const all = out.runs.flatMap((r) => r.steps);
  out.summary = { steps: all.length, equal: all.filter((s) => s.result === "equal").length, differs: all.filter((s) => s.result === "differs").length,
    skipped: all.filter((s) => s.result === "skipped").length, errors: all.filter((s) => s.result === "error").length };
  out.ok = !out.summary.differs && !out.summary.errors && !NET.attempts;
  return out;
}

function main(argv) {
  const args = argv.slice(2);
  const file = args.find((a) => !a.startsWith("--") && !/^(archive|site)$/.test(a) && args[args.indexOf(a) - 1] !== "--run");
  const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
  if (!file) { console.error("использование: node tools/audit_replay.js TRTS_Audit_….zip [--data archive|site] [--run RUN_ID] [--json]"); return 2; }
  let res;
  try { res = replay(new Uint8Array(fs.readFileSync(file)), { data: opt("--data") || "archive", run: opt("--run") }); }
  catch (e) { console.error(`Архив не воспроизводится: ${e.message}`); return 2; }
  if (args.includes("--json")) console.log(JSON.stringify(res, null, 1));
  else {
    console.log(`Выгрузка ${res.export_id} · профиль ${res.export_profile} · справочники: ${res.data_source === "site" ? "этой копии программы" : "из архива"} (${res.rules_hash})`);
    console.log(`Сеть: попыток ${res.network_attempts}; платных запросов: ${res.paid_requests}; история не изменялась.`);
    for (const r of res.runs) {
      console.log(`\nЗапуск ${r.run_id}${r.config_drift ? ` — справочники при проверке были другими (${r.rules_hash_recorded})` : ""}`);
      for (const s of r.steps) {
        const head = { equal: "СОВПАДАЕТ", differs: "РАЗЛИЧИЕ", skipped: "пропуск ", error: "ОШИБКА  " }[s.result];
        console.log(`  ${head} ${s.revision_id} (${s.kind})${s.first_diff ? ` — первый этап: ${s.first_diff.title}${s.first_diff.missing ? `; нет: ${s.first_diff.missing.join(", ") || "—"}; лишние: ${s.first_diff.extra.join(", ") || "—"}` : ""}${s.first_diff.items ? `; ${s.first_diff.items.map((x) => x.id).join(", ")}` : ""}${"expected" in s.first_diff ? `; было ${JSON.stringify(s.first_diff.expected)}, стало ${JSON.stringify(s.first_diff.actual)}` : ""}` : ""}${s.note ? ` — ${s.note}` : ""}`);
      }
    }
    const S = res.summary;
    console.log(`\nИтого: ревизий ${S.steps}, совпало ${S.equal}, различий ${S.differs}, не воспроизводится ${S.skipped}, ошибок ${S.errors}.`);
  }
  return res.ok ? 0 : 1;
}

if (require.main === module) process.exit(main(process.argv));
module.exports = { replay, rulesHash, normalize, firstDiff, appFunctions, NET };
