// Журнал аудита (site/js/audit.js) и выгрузка (site/js/auditexport.js) без браузера: память вместо IndexedDB,
// фиксированные часы. Печатает JSON с результатами сценариев — их проверяет tests/test_audit_export.py.
const path = require("path");
const fs = require("fs");
const ROOT = path.join(__dirname, "..");
const BadAudit = require(path.join(ROOT, "site/js/audit.js"));
globalThis.BadAudit = BadAudit;
const X = require(path.join(ROOT, "site/js/auditexport.js"));
const fflate = require(path.join(ROOT, "site/js/vendor/fflate.min.js"));
const dec = new TextDecoder();

function clock(start = Date.parse("2026-12-17T08:00:00Z")) {
  let t = start;
  return { now: () => new Date((t += 1000)), mono: () => t };
}
function rnd(seed = 1) { let s = seed; return () => ((s = (s * 16807) % 2147483647) / 2147483647); }
const OUT = {};
const rules = fs.readFileSync(path.join(ROOT, "bad_checker/data/rules.json"), "utf8");
const DATA = ["prohibited", "nutrients", "additives", "rules", "special"].map((n) => ({ name: n, text: fs.readFileSync(path.join(ROOT, `bad_checker/data/${n}.json`), "utf8") }));

/** Типичный запуск: текст → ИИ (400 → повтор без strict → 200) → факты → расчёт → проверки → ревизия → реестр не ответил. */
async function scenario(aud, o = {}) {
  const run = aud.start({ entry: o.entry || "single", requested_mode: o.mode || "ai", config_hash: "cfg1", batch_id: o.batch_id || null, item_id: o.item_id || null, item_index: o.item_index ?? null,
    source_kind: o.source_kind || "real" });
  run.put("environment.json", { app_version: "t", data_files: Object.fromEntries(DATA.map((d) => [d.name, { sha256: BadAudit.sha256(d.text) }])) }, { purpose: "environment" });
  const text = o.text || "Витамин D3 12,5 мкг. ИП Иванов И.И., ИНН 771234567890, тел. +7 (912) 345-67-89, почта shop@example.ru. Ключ sk-or-v1-0123456789abcdef0123456789abcdef";
  const ref = run.put("sources/input-1.txt", text, { media_type: "text/plain; charset=utf-8", purpose: "input_text", sensitivity: "label_content" });
  run.add("inputs", { kind: "text", origin: "manual_input", chars: text.length, sha256: BadAudit.sha256(text), ref });
  run.set({ input_set_hash: BadAudit.sha256(text), product_revision_id: "P:" + BadAudit.sha256(text).slice(0, 12) });
  run.ev("input", "completed", { output_refs: [ref] });
  if (o.file) {
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3, 4, 5]);
    const b = run.blob(bytes, { media_type: "image/jpeg", purpose: "original", sensitivity: "original_file" });
    run.add("inputs", { kind: "file", origin: "photo", name: "IMG_4889.jpg", bytes: bytes.length, sha256: b.sha256, blob_ref: b.ref, stored: b.stored });
  }
  if (!o.noAI) {
    const call = run.aiCall({ purpose: "extract", model_requested: "test/model", route: "openrouter_direct", observation: "client_only" });
    const body = { model: "test/model", messages: [{ role: "user", content: [{ type: "text", text }, { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } }] }],
      response_format: { type: "json_schema" } };
    const a1 = call.attempt(body, { reason: "initial", headers: { Authorization: "Bearer sk-or-v1-secret", "Content-Type": "application/json" } });
    a1.done({ status: 400, data: { error: { message: "strict не поддерживается" } }, text: '{"error":"strict"}' });
    const a2 = call.attempt({ ...body, response_format: undefined }, { reason: "retry_without_strict" });
    a2.done({ status: 200, data: { id: "gen-1", model: "test/model", choices: [{ finish_reason: "stop", message: { content: '{"actives":[]}' } }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.001 } },
      text: '{"choices":[{"message":{"content":"{\\"actives\\":[]}"}}]}' });
    call.stage("parse", "completed", {});
    call.adoption({ data: { actives: [{ name: "D3", amount: 12.5 }] } });
    call.end("applied");
    run.add("facts", { semantic_type: "amount", subject: "D3", normalized_value: 12.5, unit: "мкг", source_type: "ai_structured", evidence_refs: [`${run.ref(call.dir + "/adoption.json")}#/data/actives/0`] });
  }
  run.add("calculations", { subject_id: "vitamin_d", formula: "daily = amount × units", result: { daily_max: 12.5, unit: "мкг" }, norm: { upper: 15 }, comparison: { state: "within" } });
  run.put("analysis/product-1.json", { product: { name: "Тест", label_text: text, units_per_day: 1, amounts_per_unit: true, ingredients: [{ name: "Витамин D3", amount: 12.5, unit: "мкг" }] } },
    { purpose: "analyzer_input" });
  const rep = { product: { name: "Тест" }, verdict: "ТРЕБУЕТ ПРОВЕРКИ", counts: { critical: 0, warning: 1, info: 0, ok: 1 }, findings: [{ level: "warning", code: "x", message: "m" }],
    label_checks: [{ id: "sgr", status: "manual" }], nutrients: [{ nutrient_id: "vitamin_d", daily_amount: 12.5, unit: "мкг", upper: 15 }] };
  const v1 = run.revision("core", { provisional: true, pending: ["registry"], verdict: rep.verdict, counts: rep.counts, report: rep,
    readiness: { ready: false, status: "not_ready", left: 2 }, registry: { network: "not_requested", search: "not_requested" } });
  run.add("checks", { check_id: `label:sgr:${v1}`, rule_id: "sgr", revision_id: v1, kind: "label", status: "unknown", app_status: "manual" });
  if (o.recheckRef) run.add("history", { kind: "recheck", ref_check: `${run.ref("checks.jsonl")}#label:sgr:${v1}` });
  run.add("outputs", { channel: "pdf", revision_id: v1, readiness: o.outputReadiness || "not_ready", sha256: "0".repeat(64) });
  if (o.registryError) {
    run.error({ code: "REGISTRY_ERROR", stage: "registry", message: "реестр не ответил: Bearer abcdefabcdef1234567890" });
    run.conflict({ type: "REGISTRY_STATE", stage: "registry", left_ref: run.ref("registry_numbers.jsonl"), right_ref: null, expected_relation: "registry_answered",
      observed: "нет ответа", status: "insufficient_data", impact: { numeric: "none" }, context: "сервис недоступен", evidence_refs: [run.ref("registry_requests.jsonl")] });
    run.revision("registry_error", { verdict: rep.verdict, counts: rep.counts, report: rep, readiness: { ready: false, status: "not_ready" }, registry: { network: "failed", search: "unknown" } });
    if (!o.keepRunning) run.finish("partial", { reason_code: "REGISTRY_ERROR" });
  } else if (!o.keepRunning) run.finish("succeeded");
  return run;
}
async function buildZip(aud, ids, opts = {}) {
  const runs = [];
  for (const id of ids) runs.push(await aud.load(id));
  const blobs = {};
  for (const r of runs) for (const sha of r.blobs) blobs[sha] = await aud.getBlob(sha);
  const built = X.build({ runs, blobs, resources: DATA, app: { version: "2026-12-17.1", build: "abcdef123456", git_commit: null, git_commit_reason: "тест" }, ...opts });
  const zip = X.zip(built, fflate.zipSync);
  return { built, zip, entries: fflate.unzipSync(zip), sha: BadAudit.sha256(zip) };
}
const SAVE = process.env.AUDIT_OUT || null;
const save = (name, bytes) => { if (SAVE) fs.writeFileSync(path.join(SAVE, name), bytes); };
const rezip = (entries) => fflate.zipSync(Object.fromEntries(Object.entries(entries).map(([p, b]) => [p, [b, { level: 0 }]])));
const text = (entries) => Object.entries(entries).map(([p, b]) => p + "\n" + dec.decode(b)).join("\n");

(async () => {
  // 0) воспроизведение (tools/audit_replay.js): настоящий движок → архив → повторный прогон без сети; подмена входа → первый разошедшийся этап
  {
    const RP = require(path.join(ROOT, "tools/audit_replay.js"));
    const { createEngine } = require(path.join(ROOT, "site/js/engine.js"));
    const data = Object.fromEntries(DATA.map((d) => [d.name, JSON.parse(d.text)]));
    const engine = createEngine(data), app = RP.appFunctions(), hash = RP.rulesHash(data);
    const c = clock(), aud = BadAudit.create({ storage: "memory", now: c.now, mono: c.mono, random: rnd(11), app: { version: "t", build: "b" } });
    const run = aud.start({ entry: "single", requested_mode: "text", config_hash: hash });
    const txt = "Витамин D3 Тест\nСостав: витамин D3 25 мкг, цинк 10 мг.\nСГР RU.77.99.88.003.R.001234.01.24";
    run.put("sources/input-1.txt", txt, { media_type: "text/plain; charset=utf-8", purpose: "input_text", sensitivity: "label_content" });
    const product = engine.productFromText(txt, { units_per_day: 1, label_text: txt });
    const rep = engine.analyze(product);
    run.put("analysis/product-1.json", { product, ai_data_for_textfindings: null, engine: "js", rules_hash: hash }, { purpose: "analyzer_input", sensitivity: "label_content" });
    run.revision("core", { provisional: true, pending: ["registry"], verdict: rep.verdict, counts: rep.counts, report: rep });
    const reg = { status: "not_found", number: "RU.77.99.88.003.R.001234.01.24", labelDiff: null,
      findings: [{ level: "critical", code: "sgr_registry_not_found", message: "номер не найден в реестре" }] };
    const rep2 = JSON.parse(JSON.stringify(rep)); app.applyRegistry(rep2, reg);
    run.put("registry/result-2.json", reg, { purpose: "registry_result", sensitivity: "public_registry" });
    run.revision("registry", { verdict: rep2.verdict, counts: rep2.counts, report: rep2 });
    run.finish("succeeded");
    const z = await buildZip(aud, [run.id], { profile: "internal" });
    save("replay_ok.zip", z.zip);
    const ok = RP.replay(z.zip);
    // подмена: цинк 10 → 100 мг во входе движка, manifest пересчитан (целостность цела — различие находит только воспроизведение)
    const e = { ...z.entries }, pp = `runs/${run.id}/analysis/product-1.json`;
    const pj = JSON.parse(dec.decode(e[pp])); pj.product.ingredients.find((i) => /цинк/.test(i.name)).amount = 100;
    e[pp] = new TextEncoder().encode(JSON.stringify(pj, null, 2) + "\n");
    const m = JSON.parse(dec.decode(e["manifest.json"])), fe = m.files.find((f) => f.path === pp);
    fe.bytes = e[pp].length; fe.sha256 = BadAudit.sha256(e[pp]);
    e["manifest.json"] = new TextEncoder().encode(JSON.stringify(m, null, 2) + "\n");
    const tz = rezip(e); save("replay_tampered.zip", tz);
    const bad = RP.replay(tz);
    OUT.replay = { ok: ok.ok, summary: ok.summary, net: ok.network_attempts, kinds: ok.runs[0].steps.map((s) => [s.revision_id, s.kind, s.result]),
      registry_changed_verdict: rep.verdict !== rep2.verdict, drift: ok.runs[0].config_drift,
      tampered_ok: bad.ok, tampered_first: bad.runs[0].steps.map((s) => s.first_diff && { stage: s.first_diff.stage, items: (s.first_diff.items || []).map((x) => x.id) }) };
  }
  // 1) один запуск, внешний профиль: детерминизм, целостность, секреты, обезличивание
  {
    const c = clock(), aud = BadAudit.create({ storage: "memory", now: c.now, mono: c.mono, random: rnd(7), app: { version: "t", build: "b" } });
    const run = await scenario(aud, { registryError: true, file: true });
    const a = await buildZip(aud, [run.id], { profile: "external" });
    const b = await buildZip(aud, [run.id], { profile: "external" });
    const i = await buildZip(aud, [run.id], { profile: "internal" });
    const all = text(a.entries), allI = text(i.entries);
    save("single_external.zip", a.zip); save("single_internal.zip", i.zip);
    const man = JSON.parse(dec.decode(a.entries["manifest.json"]));
    const chk = X.check(a.entries), chkI = X.check(i.entries);
    const runJson = JSON.parse(dec.decode(a.entries[`runs/${run.id}/run.json`]));
    const req1 = JSON.parse(dec.decode(a.entries[`runs/${run.id}/ai/Q1/A1/request.json`]));
    const resp2 = JSON.parse(dec.decode(a.entries[`runs/${run.id}/ai/Q1/A2/response.json`]));
    const idx = dec.decode(a.entries["index.csv"]);
    OUT.single = {
      name: a.built.name, same_sha: a.sha === b.sha, internal_differs: a.sha !== i.sha && a.built.export_id !== i.built.export_id,
      check_ok: chk.ok, check_problems: chk.problems, check_internal_ok: chkI.ok, files: Object.keys(a.entries).sort(),
      manifest_keys: Object.keys(man), manifest_signature: man.signature, completeness: man.completeness, source_kind: man.source_kind,
      no_secret: !/sk-or-v1-0123|sk-or-v1-secret|abcdefabcdef1234567890/.test(all) && !/sk-or-v1-0123|sk-or-v1-secret/.test(allI),
      no_phone: !all.includes("345-67-89"), no_inn: !all.includes("771234567890"), no_person: !all.includes("Иванов"), no_email: !all.includes("shop@example.ru"),
      no_filename: !all.includes("IMG_4889"), internal_keeps_person: allI.includes("Иванов"),
      pseudo_phone: all.includes("+7 (000) 000-00-01"), pseudo_person: all.includes("Фамилия1 И.О."),
      run_status: runJson.run_status, run_null_reasons: Object.keys(runJson.null_reasons), archive_quality: runJson.archive_quality, replayability: runJson.replayability,
      auth_header_redacted: !JSON.stringify(req1.headers).includes("secret") && !("Authorization" in req1.headers) && !("authorization" in req1.headers),
      image_by_hash: JSON.stringify(req1.body).includes("blob:sha256:") && !JSON.stringify(req1.body).includes("iVBORw0KGgo"),
      resp_cost: resp2.usage.cost, resp_currency: resp2.usage.currency, resp_content_excluded: resp2.content === null && resp2.raw_capture !== "full",
      csv_bom: a.entries["index.csv"][0] === 0xef && a.entries["index.csv"][1] === 0xbb && a.entries["index.csv"][2] === 0xbf, csv_header: idx.split("\r\n")[0],
      conflict_types: dec.decode(a.entries["conflicts.jsonl"]).trim().split("\n").map((l) => JSON.parse(l).type),
      error_codes: dec.decode(a.entries["errors.jsonl"]).trim().split("\n").map((l) => JSON.parse(l).code),
      redaction_kinds: JSON.parse(dec.decode(a.entries["redactions.json"])).items.map((x) => x.kind),
      readme_has_profile: dec.decode(a.entries["00_README_RU.md"]).includes("Для внешнего аудита"),
      summary_head: dec.decode(a.entries["01_SUMMARY_RU.md"]).split("\n").slice(0, 3),
    };
  }
  // 2) полный объём записи: оригинал в «Полном внутреннем», во внешнем — исключён
  {
    const c = clock(), aud = BadAudit.create({ storage: "memory", now: c.now, mono: c.mono, random: rnd(9), capture: "full" });
    const run = await scenario(aud, { file: true });
    const e = await buildZip(aud, [run.id], { profile: "external" });
    const i = await buildZip(aud, [run.id], { profile: "internal" });
    const blobsE = Object.keys(e.entries).filter((p) => p.startsWith("blobs/")), blobsI = Object.keys(i.entries).filter((p) => p.startsWith("blobs/"));
    const respI = JSON.parse(dec.decode(i.entries[`runs/${run.id}/ai/Q1/A2/response.json`])), respE = JSON.parse(dec.decode(e.entries[`runs/${run.id}/ai/Q1/A2/response.json`]));
    save("full_internal.zip", i.zip); save("full_external.zip", e.zip);
    OUT.full = { blobs_external: blobsE, blobs_internal: blobsI, internal_raw: respI.content, external_raw: respE.content, check_e: X.check(e.entries).ok, check_i: X.check(i.entries).ok };
  }
  // 3) пакет: позиции без запуска, ошибка, отмена — все в индексе; контекст пакета
  {
    const c = clock(), aud = BadAudit.create({ storage: "memory", now: c.now, mono: c.mono, random: rnd(11) });
    const r1 = await scenario(aud, { entry: "batch", batch_id: "B1", item_id: "I1", item_index: 1, noAI: true });
    const r2 = aud.start({ entry: "batch", batch_id: "B1", item_id: "I2", item_index: 2 });
    r2.error({ code: "ITEM_FAILED", stage: "batch_item", message: "Сеть недоступна" }); await r2.finish("failed", { reason_code: "ITEM_FAILED" });
    const batch = { batch_id: "B1", created_at: "2026-12-17T08:00:00Z", updated_at: "2026-12-17T08:10:00Z", items: [
      { item_id: "I1", index: 1, name: "a.jpg", state: "done", run_id: r1.id }, { item_id: "I2", index: 2, name: "b.pdf", state: "error", run_id: r2.id, error: "Сеть недоступна" },
      { item_id: "I3", index: 3, name: "c.txt", state: "wait", run_id: null }, { item_id: "I4", index: 4, name: "d.txt", state: "cancelled", run_id: null }] };
    const z = await buildZip(aud, [r1.id, r2.id], { profile: "external", batches: [batch], scope: { kind: "batch", title: "Пакет" } });
    const rows = dec.decode(z.entries["index.csv"]).trim().split("\r\n");
    save("batch.zip", z.zip);
    OUT.batch = { rows: rows.length - 1, statuses: rows.slice(1).map((r) => r.split(";")[6]), check: X.check(z.entries).ok, problems: X.check(z.entries).problems,
      has_manifest: !!z.entries["batches/B1.json"], names_hidden: !text(z.entries).includes("b.pdf"),
      run_failed_error: dec.decode(z.entries["errors.jsonl"]).includes("RUN_FAILED") };
  }
  // 4) прерванный запуск (страница закрыта): восстановление → interrupted, архив partial; снимок во время обработки
  {
    const c = clock(), store = BadAudit.memoryStore();
    const aud1 = BadAudit.create({ storage: store, now: c.now, mono: c.mono, random: rnd(3), owner: "page-a" });
    const run = await scenario(aud1, { keepRunning: true, noAI: true });
    await aud1.flush();
    const snap = await (async () => { const z = await buildZip(aud1, [run.id], { profile: "external", snapshot: { mode: "snapshot", at: "2026-12-17T09:00:00.000Z", pending: [`${run.id}: реестр СГР`] } });
      return JSON.parse(dec.decode(z.entries["manifest.json"])); })();
    const later = clock(Date.parse("2026-12-17T10:00:00Z"));
    const aud2 = BadAudit.create({ storage: store, now: later.now, mono: later.mono, random: rnd(4), owner: "page-b" });
    const rec = await aud2.recover(45000);
    const z = await buildZip(aud2, [run.id], { profile: "external" });
    const rj = JSON.parse(dec.decode(z.entries[`runs/${run.id}/run.json`]));
    save("interrupted.zip", z.zip);
    OUT.interrupted = { recovered: rec, status: rj.run_status, quality: rj.archive_quality, completeness: JSON.parse(dec.decode(z.entries["manifest.json"])).completeness,
      snapshot_mode: snap.snapshot_mode, snapshot_pending: snap.pending, snapshot_completeness: snap.completeness,
      error_codes: dec.decode(z.entries["errors.jsonl"]).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).code) };
  }
  // 5) более 20000 событий и отказ накопителя → TRACE_GAP, архив partial (а не «полный»)
  {
    const c = clock();
    let fail = false;
    const mem = BadAudit.memoryStore();
    const store = { ...mem, kind: "memory", addOps: async (l) => { if (fail) throw new Error("QuotaExceededError"); return mem.addOps(l); } };
    const aud = BadAudit.create({ storage: store, now: c.now, mono: c.mono, random: rnd(5) });
    const run = aud.start({ entry: "single" });
    run.ev("before", "completed"); await aud.flush();
    fail = true; run.ev("lost", "completed"); await aud.flush(); fail = false;
    for (let k = 0; k < 20010; k++) run.ev("noise", "completed");
    await aud.flush();
    const z = await buildZip(aud, [run.id], { profile: "external" });
    save("gaps.zip", z.zip);
    const gaps = dec.decode(z.entries[`runs/${run.id}/trace_gaps.jsonl`]).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).reason_code);
    OUT.gaps = { gaps, quality: JSON.parse(dec.decode(z.entries[`runs/${run.id}/run.json`])).archive_quality, failures: aud.failures.length,
      conflicts: dec.decode(z.entries["conflicts.jsonl"]).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).type) };
  }
  // 6) подмена байта / удаление файла / разрыв ссылки → проверка называет путь и причину
  {
    const c = clock(), aud = BadAudit.create({ storage: "memory", now: c.now, mono: c.mono, random: rnd(13) });
    const run = await scenario(aud, {});
    const z = await buildZip(aud, [run.id], { profile: "external" });
    const e1 = { ...z.entries }; const p1 = `runs/${run.id}/facts.jsonl`; e1[p1] = new Uint8Array(e1[p1]); e1[p1][3] ^= 1;
    const e2 = { ...z.entries }; delete e2[`runs/${run.id}/events.jsonl`];
    const e3 = { ...z.entries }; delete e3[`runs/${run.id}/ai/Q1/adoption.json`];
    save("tamper_byte.zip", rezip(e1)); save("tamper_removed.zip", rezip(e2)); save("tamper_ref.zip", rezip(e3));
    const e4 = { ...z.entries, "../evil.txt": new Uint8Array([1]) };
    save("tamper_path.zip", rezip(e4));
    const e5 = { ...z.entries }; e5["notes.txt"] = new TextEncoder().encode("key sk-or-v1-0123456789abcdef0123456789abcdef");
    save("tamper_secret.zip", rezip(e5));
    OUT.tamper = { byte: X.check(e1).problems.slice(0, 2), removed: X.check(e2).problems.slice(0, 2), broken: X.check(e3).problems.slice(0, 3) };
  }
  // 7) одинаковые входы одиночным и пакетным маршрутом: ключ сопоставимости и сравнение
  {
    const c = clock(), aud = BadAudit.create({ storage: "memory", now: c.now, mono: c.mono, random: rnd(17) });
    const a = await scenario(aud, { noAI: true });
    const b = await scenario(aud, { noAI: true, entry: "batch", batch_id: "B2", item_id: "I1", item_index: 1 });
    const z = await buildZip(aud, [a.id, b.id], { profile: "external" });
    const cov = JSON.parse(dec.decode(z.entries["coverage.json"]));
    OUT.route = { comparisons: cov.comparisons };
  }
  // 8) CSV: формулы не исполняются
  OUT.csv = { cells: ["=1+1", "+7", "-3", "@x", "a;b", 'say "hi"', "обычный"].map(X.csvCell) };
  // 9) несовпадение готовности в выданном файле → OUTPUT_PARITY
  {
    const c = clock(), aud = BadAudit.create({ storage: "memory", now: c.now, mono: c.mono, random: rnd(19) });
    const run = await scenario(aud, { noAI: true, outputReadiness: "ready" });
    const z = await buildZip(aud, [run.id], { profile: "external" });
    OUT.output_parity = dec.decode(z.entries["conflicts.jsonl"]).includes("OUTPUT_PARITY");
  }
  // 10) автокопирование (§12, tests/test_audit_delivery.py): успешный с поздним ответом СГР (две ревизии), ошибочный, отменённый;
  //     пакет с разными режимами — снимок до ответа СГР и окончательная выгрузка (ссылка на предыдущую)
  {
    const c = clock(), aud = BadAudit.create({ storage: "memory", now: c.now, mono: c.mono, random: rnd(23), app: { version: "t", build: "b" } });
    const a = await scenario(aud, { entry: "batch", batch_id: "B7", item_id: "I1", item_index: 1, keepRunning: true, noAI: true, text: "Цинк 10 мг. СГР RU.77.99.88.003.R.001234.01.24" });
    const d = await scenario(aud, { entry: "batch", batch_id: "B7", item_id: "I2", item_index: 2, mode: "text", noAI: true, text: "Витамин C 60 мг." });
    const b = aud.start({ entry: "single", requested_mode: "ai", source_kind: "real" });
    b.error({ code: "AI_HTTP_500", stage: "ai", message: "модель не ответила" }); await b.finish("failed", { reason_code: "AI_HTTP_500" });
    const x = aud.start({ entry: "single", requested_mode: "ai", source_kind: "real" });
    await x.finish("cancelled", { reason_code: "USER_STOP" });
    const batch = (st) => ({ batch_id: "B7", created_at: "2026-12-17T08:00:00Z", updated_at: "2026-12-17T08:05:00Z", items: [
      { item_id: "I1", index: 1, name: "a.jpg", state: st, run_id: a.id, mode: "ai" }, { item_id: "I2", index: 2, name: "b.txt", state: "done", run_id: d.id, mode: "text" }] });
    await aud.flush();
    const snapAt = "2026-12-17T08:01:00.000Z", pending = [`${a.id}: реестр СГР`];
    const a1 = await buildZip(aud, [a.id], { profile: "external", snapshot: { mode: "snapshot", at: snapAt, pending } });
    const p1 = await buildZip(aud, [a.id, d.id], { profile: "external", batches: [batch("work")], scope: { kind: "batch" }, snapshot: { mode: "snapshot", at: snapAt, pending } });
    const fb = await buildZip(aud, [b.id], { profile: "external" }), fx = await buildZip(aud, [x.id], { profile: "external" });
    // поздний ответ реестра: новая ревизия, запуск завершён
    a.revision("registry", { verdict: "ТРЕБУЕТ ПРОВЕРКИ", counts: { critical: 0, warning: 1, info: 0, ok: 1 }, readiness: { ready: false, status: "not_ready" },
      registry: { network: "ok", search: "found" } });
    await a.finish("succeeded");
    const a2 = await buildZip(aud, [a.id], { profile: "external", previous_export_id: a1.built.export_id });
    const p2 = await buildZip(aud, [a.id, d.id], { profile: "external", batches: [batch("done")], scope: { kind: "batch" }, previous_export_id: p1.built.export_id });
    save("dl_a_v1.zip", a1.zip); save("dl_a_v2.zip", a2.zip); save("dl_failed.zip", fb.zip); save("dl_cancelled.zip", fx.zip);
    save("dl_batch_v1.zip", p1.zip); save("dl_batch_v2.zip", p2.zip);
    OUT.delivery = { runs: { ok: a.id, text: d.id, failed: b.id, cancelled: x.id }, exports: { a1: a1.built.export_id, a2: a2.built.export_id, p1: p1.built.export_id,
      p2: p2.built.export_id, failed: fb.built.export_id, cancelled: fx.built.export_id }, checks: [a1, a2, p1, p2, fb, fx].map((z) => X.check(z.entries).ok) };
  }
  // 11) отчёт за период (A30): повтор той же редакции, тестовый запуск отдельно, режимы без наблюдений
  {
    const c = clock(), aud = BadAudit.create({ storage: "memory", now: c.now, mono: c.mono, random: rnd(29) });
    const r1 = await scenario(aud, { noAI: true, text: "Цинк 10 мг." }), r2 = await scenario(aud, { noAI: true, text: "Цинк 10 мг." });
    const r3 = await scenario(aud, { source_kind: "synthetic", text: "Магний 100 мг." });
    const z = await buildZip(aud, [r1.id, r2.id, r3.id], { profile: "external", scope: { kind: "history", title: "Период", period: { from: "2026-12-17", to: "2026-12-18" } } });
    const sm = dec.decode(z.entries["01_SUMMARY_RU.md"]);
    OUT.period = { check: X.check(z.entries).ok, section: sm.slice(sm.indexOf("## Отчёт за период"), sm.indexOf("## Запуск ")) };
  }
  // IP, записанный через дефисы в адресе сайта (заголовок HTTP-Referer в запросе к ИИ), — тем же псевдонимом, что и с точками
  OUT.pseudo_ip = X.pseudonymizer().text("https://77-216-195-115.sslip.io/ и 77.216.195.115; партия 12-34-56-78, дата 2026-12-16");
  process.stdout.write(JSON.stringify(OUT, null, 1));
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
