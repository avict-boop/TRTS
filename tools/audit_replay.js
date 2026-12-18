#!/usr/bin/env node
/* Повторный запуск проверки по архиву для аудита (формат 1.x) — без сети, без новых запросов к ИИ, без изменения истории.

   node tools/audit_replay.js TRTS_Audit_….zip [--data archive|site] [--run RUN_ID] [--json]

   Для каждой ревизии из replay/{run}/plan.json:
   • core — продукт на входе движка (runs/{run}/analysis/product-N.json) прогоняется движком site/js/engine.js этой копии TRTS,
     плюс сверка с текстом этикетки (aiextract.textFindings), как в приложении;
   • registry — к пересчитанному результату применяется сохранённый ответ реестра (runs/{run}/registry/result-N.json)
     той же функцией applyRegistry, что в приложении (берётся из site/js/app.js);
   • мнения ИИ (сверка с СГР, проверка текста) — без нового запроса к модели: сохранённый ответ модели разбирается заново,
     сверка СГР нормализуется (BadSgrAI.normalize), у корректора заново отбираются правки (число, смысл, расхождение с СГР);
     итог сравнивается с записанным (ai/Q…/adoption.json, corrections.jsonl). Нет текста ответа (сбор basic) — разбор
     пропускается, нормализация идёт по adoption.raw_data. Ошибка реестра — нечего применять (пропуск с причиной).
   Нормализованные факты (суточные дозы, проверки маркировки, коды замечаний, счётчики, итог) сравниваются с записанными;
   при различии называется первый разошедшийся этап. Временные метки и служебные ID не сравниваются (перечень — в plan.json).
   Справочники: по умолчанию — из архива (resources/data), --data site — из этой копии программы (bad_checker/data).
   Статусы раздельно: match — все выполненные шаги совпали; complete — выполнены все шаги (без пропусков).
   Выход: 0 — совпало и повторено полностью; 3 — выполненное совпало, но часть шагов не повторена (причины в выводе);
   1 — есть различия; 2 — архив не читается. */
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
const BadSgrAI = require(path.join(SITE, "sgrai.js"));
const BadLabelFix = require(path.join(SITE, "labelfix.js"));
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

/** JSON с упорядоченными ключами — сравнение без зависимости от порядка полей. */
const canon = (x) => JSON.stringify(x, (k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((q) => [q, v[q]])) : v));

/** Мнение ИИ по сохранённому ответу модели — без сети: этапы parse → normalize (сверка СГР) или parse → select (корректор).
    st — шаг воспроизведения; результат: equal | differs | skipped, этапы — в st.ai.stages. */
function replayAI(runId, s, st, json, has, lines) {
  const base = `runs/${runId}`, revPath = `${base}/revisions/${s.revision_id}.json`;
  if (!has(revPath)) { st.note = "ревизия не приложена — мнение ИИ не воспроизводится"; return; }
  const rev = json(revPath), sum = s.kind === "ai_sgr" ? rev.ai_sgr || rev.aiSgr : rev.ai_text || rev.aiText;
  if (!sum || !sum.call_id) { st.note = "в ревизии нет ссылки на вызов ИИ — мнение ИИ не воспроизводится"; return; }
  if (sum.from_revision && sum.from_revision !== s.revision_id) { st.note = `сводка перенесена из ${sum.from_revision} — воспроизводится там`; return; }
  const dir = `${base}/ai/${sum.call_id}`;
  if (!has(`${dir}/adoption.json`)) { st.note = `нет ${dir}/adoption.json — мнение ИИ не воспроизводится`; return; }
  const ad = json(`${dir}/adoption.json`);
  let resp = null;                                   // последняя успешная попытка
  for (let n = 1; has(`${dir}/A${n}/response.json`); n++) { const r = json(`${dir}/A${n}/response.json`); if (r.http_status >= 200 && r.http_status < 300) resp = r; }
  st.ai = { call_id: sum.call_id, stages: [] };
  const stage = (name, result, note, diff) => st.ai.stages.push({ stage: name, result, note: note || null, first_diff: diff || null });
  // входы: этикетка — из входа движка; запись реестра и сверка программы — последний ответ реестра до этой ревизии
  const inp = s.analyzer_input_ref ? json(s.analyzer_input_ref.split("#")[0]) : null;
  const labelText = inp && inp.product ? String(inp.product.label_text || "") : "";
  let reg = null;
  for (let k = +String(s.revision_id).slice(1); k >= 1 && !reg; k--) if (has(`${base}/registry/result-${k}.json`)) reg = json(`${base}/registry/result-${k}.json`);
  const content = resp && typeof resp.content === "string" ? resp.content : null;
  if (s.kind === "ai_sgr") {
    let raw = ad.raw_data, truncated = !!(ad.normalized && ad.normalized.truncated);
    if (content != null) {
      const pr = BadSgrAI.parseReply(content, resp.finish_reason);
      if (!pr.data) stage("parse", "differs", `сохранённый ответ не разбирается: ${pr.error}`);
      else {
        const eq = canon(pr.data) === canon(ad.raw_data);
        stage("parse", eq ? "equal" : "differs", null, eq ? null : { title: "разбор ответа модели", expected: "adoption.raw_data", actual: "разбор сохранённого ответа отличается" });
        raw = pr.data; truncated = pr.truncated;
      }
    } else stage("parse", "skipped", "текст ответа модели не сохранён (сбор basic) — нормализация по adoption.raw_data");
    if (!reg || !reg.record || !reg.labelDiff) stage("normalize", "skipped", "нет записи реестра или сверки программы в архиве");
    else {
      const nz = BadSgrAI.normalize(raw, { record: reg.record, labelText, diff: reg.labelDiff, truncated });
      const facts = (x) => ({ overall: x.overall ?? null, level: x.level ?? null, findings: (x.findings || []).map((f) => [f.id, f.verdict]),
        unverifiedQuotes: x.unverifiedQuotes ?? null, incomplete: !!x.incomplete });
      const e = facts(ad.normalized || {}), a = facts(nz), k = Object.keys(e).find((q) => canon(e[q]) !== canon(a[q]));
      stage("normalize", k ? "differs" : "equal", k ? "проверка ответа ИИ в этой копии программы даёт другой итог (изменились правила проверки ответа или вход)" : null,
        k ? { title: `нормализация ответа ИИ: ${k}`, expected: e[k], actual: a[k] } : null);
    }
  } else {
    // корректор: разбор → отбор правок (фрагмент в тексте, число и единица, смысл, расхождение с СГР) → сравнение с corrections.jsonl
    let typos = (ad.data && ad.data.typos) || [];
    if (content != null) {
      const pr = BadAIExtract.parseReply(content);
      if (!pr.data) stage("parse", "differs", `сохранённый ответ не разбирается: ${pr.error}`);
      else { typos = pr.data.typos || []; stage("parse", "equal", null); }
    } else stage("parse", "skipped", "текст ответа модели не сохранён (сбор basic) — отбор правок по adoption.json");
    const rows = reg && reg.labelDiff && reg.labelDiff.composition ? reg.labelDiff.composition.rows : null;
    const act = typos.filter((t) => t && typeof t.wrong === "string" && typeof t.right === "string" && t.wrong && t.right && t.wrong !== t.right).map((t) => {
      const found = labelText.includes(t.wrong), amount = BadLabelFix.changesAmount(t.wrong, t.right), meaning = BadLabelFix.changesMeaning(t.wrong, t.right);
      const dec = !found ? "rejected_not_found" : amount || meaning ? "manual_only" : rows && BadLabelFix.sgrConflict(t, rows) ? "blocked_sgr_conflict" : "applied_to_draft";
      return [t.wrong, t.right, dec];
    });
    const exp = lines(`${base}/corrections.jsonl`).filter((c) => c.call_id === sum.call_id).map((c) => [c.original, c.proposal, c.decision]);
    const k = exp.findIndex((x, i) => canon(x) !== canon(act[i]));
    const eq = exp.length === act.length && k < 0;
    stage("select", eq ? "equal" : "differs", eq ? null : "отбор правок корректора в этой копии программы даёт другое решение (изменились правила отбора или вход)",
      eq ? null : { title: "отбор правок корректора", expected: exp[k < 0 ? exp.length : k] ?? null, actual: act[k < 0 ? exp.length : k] ?? null });
  }
  const rs = st.ai.stages.map((x) => x.result);
  st.result = rs.includes("differs") ? "differs" : rs.every((x) => x === "skipped") ? "skipped" : "equal";
  st.partial = rs.includes("skipped");
  if (st.result === "differs") st.first_diff = (st.ai.stages.find((x) => x.result === "differs") || {}).first_diff
    || { title: `мнение ИИ: ${st.ai.stages.find((x) => x.result === "differs").stage}` };
  st.note = st.ai.stages.filter((x) => x.note).map((x) => `${x.stage}: ${x.note}`).join("; ") || null;
}

function replay(zipBytes, opts = {}) {
  const files = fflate.unzipSync(zipBytes);
  const dec = new TextDecoder();
  const json = (p) => { if (!files[p]) throw new Error(`нет файла ${p}`); return JSON.parse(dec.decode(files[p])); };
  const has = (p) => !!files[p];
  const lines = (p) => (files[p] ? dec.decode(files[p]).split("\n").filter((x) => x.trim()).map((x) => JSON.parse(x)) : []);
  const manifest = json("manifest.json");
  const data = {};
  for (const n of DATA_FILES) {
    if (opts.data === "site") data[n] = JSON.parse(fs.readFileSync(path.join(ROOT, "bad_checker", "data", n + ".json"), "utf8"));
    else data[n] = json(`resources/data/${n}.json`);
  }
  if (typeof data.rules?.additive_use_pattern !== "string") {
    throw new Error("Несовместимый справочник rules.json (additive_use_pattern). Для исторического повтора откройте сборку " + manifest.build + " / " + manifest.git_commit + ". Для сравнения с текущими правилами укажите --data site.");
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
      if (s.replayable === "not_replayable_ai_opinion") {
        if (s.kind === "ai_sgr" || s.kind === "ai_text") {
          try { replayAI(plan.run_id, s, st, json, has, lines); } catch (e) { st.result = "error"; st.note = e.message; }
        } else st.note = "мнение ИИ этого вида не воспроизводится";
        continue;
      }
      if (/^not_replayable/.test(s.replayable)) { st.note = "реестр не ответил — нечего применять"; continue; }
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
    skipped: all.filter((s) => s.result === "skipped").length, errors: all.filter((s) => s.result === "error").length,
    partial: all.filter((s) => s.partial).length };
  // совпадение выполненных шагов и полнота повтора — разные утверждения
  out.match = !out.summary.differs && !out.summary.errors && !NET.attempts;
  out.complete = !out.summary.skipped && !out.summary.partial;
  out.status = !out.match ? "mismatch" : out.complete ? "match_complete" : "match_incomplete";
  out.ok = out.match && out.complete;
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
        console.log(`  ${head} ${s.revision_id} (${s.kind})${s.partial && s.result === "equal" ? " (частично)" : ""}${s.first_diff ? ` — первый этап: ${s.first_diff.title}${s.first_diff.missing ? `; нет: ${s.first_diff.missing.join(", ") || "—"}; лишние: ${s.first_diff.extra.join(", ") || "—"}` : ""}${s.first_diff.items ? `; ${s.first_diff.items.map((x) => x.id).join(", ")}` : ""}${"expected" in s.first_diff ? `; было ${JSON.stringify(s.first_diff.expected)}, стало ${JSON.stringify(s.first_diff.actual)}` : ""}` : ""}${s.note ? ` — ${s.note}` : ""}`);
      }
    }
    const S = res.summary;
    console.log(`\nИтого: ревизий ${S.steps}, совпало ${S.equal}${S.partial ? ` (из них частично — ${S.partial})` : ""}, различий ${S.differs}, не воспроизводится ${S.skipped}, ошибок ${S.errors}.`);
    console.log(res.status === "match_complete" ? "Статус: всё совпало, повтор полный."
      : res.status === "match_incomplete" ? "Статус: выполненное совпало, но повтор неполный — пропущенные шаги не проверены (см. причины выше)."
      : "Статус: есть различия.");
  }
  return res.ok ? 0 : res.match ? 3 : 1;
}

if (require.main === module) process.exit(main(process.argv));
module.exports = { replay, rulesHash, normalize, firstDiff, appFunctions, NET };
