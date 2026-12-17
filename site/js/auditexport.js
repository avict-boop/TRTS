/* Выгрузка для независимого аудита: запуски журнала (js/audit.js) → автономный ZIP.
   Чистая сборка без сети и без записи в журнал: одинаковое содержимое и профиль → одинаковые байты и SHA-256.
   Формат описан в docs/audit_format.md; проверка — tools/verify_audit.py, воспроизведение — tools/audit_replay.js. */
(function (root) {
  "use strict";
  const A = root.BadAudit || (typeof require !== "undefined" ? require("./audit.js") : null);
  const SCHEMA_VERSION = "1.0";
  const enc = new TextEncoder();
  const REQUIRED_STREAMS = ["facts", "edits", "calculations", "checks"];
  // остальные потоки записываются всегда (пустые — пустым файлом), чтобы ссылки на них разрешались
  const KNOWN_STREAMS = ["inputs", "transforms", "ai_stages", "findings", "outputs", "history", "registry_numbers", "registry_requests", "corrections", "conflicts", "errors", "trace_gaps"];
  const STATUS_AXES = {
    processing: ["queued", "running", "succeeded", "partial", "failed", "cancelled", "interrupted"],
    stage: ["completed", "failed", "pending", "running", "partial", "skipped_by_user", "not_applicable", "not_requested", "unavailable", "fallback", "discarded_stale", "applied", "cancelled", "interrupted"],
    criterion: ["pass", "fail", "unknown", "not_run", "not_applicable"],
    archive: ["complete", "partial", "legacy_partial", "invalid"],
    conflict: ["open", "confirmed", "explained", "suspected", "insufficient_data", "resolved"],
  };
  const CONFLICT_TYPES = ["INPUT_TRANSCRIPT", "VALUE_BINDING", "GROUP_POLICY", "DUPLICATE_SCOPE", "ENGINE_PARITY", "ROUTE_PARITY", "AI_CONTRADICTION",
    "COVERAGE_GAP", "REGISTRY_STATE", "REVISION_DRIFT", "RECHECK_PROOF", "UNSAFE_EDIT", "OUTPUT_PARITY", "CONFIG_DRIFT", "TRACE_GAP"];
  // исходный статус пункта этикетки → критерий (таблица преобразования — в архиве, schemas/status_map.json)
  const LABEL_STATUS_MAP = { ok: "pass", fail: "fail", manual: "unknown", na: "not_applicable", advice: "pass", info: "pass" };
  const ROUTE_RU = { input: "вход", intake: "разбор файла", ocr: "OCR", ai_extract: "анкета ИИ", review: "шаг «Текст»", analyze: "расчёт и правила",
    registry: "реестр СГР", ai_sgr: "сверка СГР с ИИ", ai_text: "проверка текста ИИ", output: "выгрузка" };
  const PURPOSE_RU = { extract: "анкета по тексту", package_extract: "анкета по фото упаковки", ocr_transcribe: "распознавание фото", sgr_compare: "сверка с СГР",
    text_corrector: "проверка текста", reread: "повторное чтение строк по фото" };

  const json = (v) => JSON.stringify(A.clean(v), null, 2) + "\n";
  const jsonl = (list) => list.map((o) => JSON.stringify(A.clean(o))).join("\n") + (list.length ? "\n" : "");
  const bytesOf = (s) => (s instanceof Uint8Array ? s : enc.encode(String(s)));
  const deep = (v, f, key = null) => {
    if (typeof v === "string") return f(v, key);
    if (Array.isArray(v)) return v.map((x) => deep(x, f, key));
    if (v && typeof v === "object") { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = deep(x, f, k); return o; }
    return v;
  };

  // ---------- обезличивание: согласованные псевдонимы того же формата ----------
  /** Псевдонимы внутри одного архива: один и тот же телефон/ИНН/имя → один и тот же псевдоним. */
  function pseudonymizer() {
    const seen = new Map(), n = {}, counts = {};
    const get = (kind, orig, make) => {
      const k = kind + "\u0000" + orig;
      if (!seen.has(k)) { n[kind] = (n[kind] || 0) + 1; seen.set(k, make(n[kind])); }
      counts[kind] = (counts[kind] || 0) + 1;
      return seen.get(k);
    };
    const digitsLike = (s, k) => { const total = (s.match(/\d/g) || []).length, ks = String(k).padStart(total, "0").slice(-total); let i = 0; return s.replace(/\d/g, () => ks[i++]); };
    const files = [];
    const RULES = [
      [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (m) => get("email", m.toLowerCase(), (k) => `user${k}@example.invalid`)],
      [/(?<![\w+])(\+7|8)([\s (-]*\d{3}[\s )-]*\d{3}[\s -]*\d{2}[\s -]*\d{2})(?!\w)/g,
        (m, head, rest) => { const p = get("phone", rest.replace(/\D/g, ""), (k) => String(k).padStart(10, "0")); let i = 0; return head + rest.replace(/\d/g, () => p[i++]); }],
      [/(ИНН|КПП|ОГРНИП|ОГРН|ОКПО|INN|OGRN)(\s*[:№]?\s*)(\d{8,15})(?!\d)/gi, (m, label, sep, num) => label + sep + digitsLike(num, get("requisite", num, (k) => k))],
      [/(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g, (m) => get("ip", m, (k) => `192.0.2.${k % 255}`)],
      [/(?<!\d)(?:\d{1,3}-){3}\d{1,3}(?=\.[A-Za-z])/g, (m) => get("ip", m.replace(/-/g, "."), (k) => `192.0.2.${k % 255}`).replace(/\./g, "-")],
      [/(?<![А-Яа-яЁё])(ИП|Индивидуальный предприниматель)(\s+)([А-ЯЁ][а-яё-]+(?:\s+[А-ЯЁ]\.\s?[А-ЯЁ]\.|(?:\s+[А-ЯЁ][а-яё-]+){1,2})?)/g,
        (m, label, sp, name) => `${label}${sp}${get("person", name.replace(/\s+/g, " "), (k) => `Фамилия${k} И.О.`)}`],
    ];
    const SKIP_KEY = /(^|_)(sha256|hash|id|ids|ref|refs|path|run_id|trace_id|export_id)$|^(event_id|seq|media_type|purpose|sensitivity)$/;
    return {
      addFile(name) {
        if (!name || typeof name !== "string" || name.length < 3 || files.some((f) => f[0] === name)) return;
        const ext = (/\.([A-Za-z0-9]{1,5})$/.exec(name) || [])[1];
        files.push([name, `file-${files.length + 1}${ext ? "." + ext.toLowerCase() : ""}`]);
        files.sort((a, b) => b[0].length - a[0].length);
      },
      text(s) {
        let out = String(s);
        for (const [f, p] of files) if (out.includes(f)) { counts.file_name = (counts.file_name || 0) + 1; out = out.split(f).join(p); }
        for (const [re, fn] of RULES) out = out.replace(re, fn);
        return out;
      },
      value(v) { return deep(v, (s, key) => (key && SKIP_KEY.test(key) ? s : this.text(s))); },
      counts,
    };
  }

  // ---------- CSV для просмотра (UTF-8 BOM, «;», без исполнения формул) ----------
  function csvCell(v) {
    let s = v == null ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }
  const csv = (rows) => "﻿" + rows.map((r) => r.map(csvCell).join(";")).join("\r\n") + "\r\n";

  // ---------- схемы (JSON Schema 2020-12, сокращённые: обязательные поля и перечни) ----------
  const S = (title, required, props, extra = {}) => ({ $schema: "https://json-schema.org/draft/2020-12/schema", $id: `trts-audit/${SCHEMA_VERSION}/${title}`,
    title, type: "object", required, properties: props, additionalProperties: true, ...extra });
  const nstr = { type: ["string", "null"] }, str = { type: "string" }, arr = { type: "array" }, nint = { type: ["integer", "null"] };
  const SCHEMAS = {
    "manifest.schema.json": S("manifest", ["schema_version", "export_id", "created_at", "snapshot_at", "app_version", "build", "git_commit", "capture_profile",
      "source_kind", "completeness", "limitations", "runs", "files"], {
      schema_version: { const: SCHEMA_VERSION }, export_id: str, created_at: str, snapshot_at: str, app_version: nstr, build: nstr, git_commit: nstr,
      capture_profile: { enum: ["basic", "full", "mixed", "none"] }, export_profile: { enum: ["external", "internal"] },
      source_kind: { enum: ["real", "fixture", "synthetic", "mixed"] }, completeness: { enum: STATUS_AXES.archive }, limitations: arr, runs: arr,
      signature: { const: "unsigned" },
      files: { type: "array", items: { type: "object", required: ["path", "bytes", "sha256", "media_type", "purpose", "sensitivity", "run_ids"],
        properties: { path: str, bytes: { type: "integer" }, sha256: { type: "string", pattern: "^[0-9a-f]{64}$" }, media_type: str, purpose: str, sensitivity: str, run_ids: arr } } } }),
    "run.schema.json": S("run", ["run_id", "trace_id", "product_id", "product_revision_id", "input_set_hash", "batch_id", "item_id", "parent_run_id",
      "comparison_group_id", "requested_mode", "actual_route", "created_at", "ended_at", "run_status", "revision_id", "config_hash"], {
      run_id: str, run_status: { enum: STATUS_AXES.processing }, actual_route: arr, archive_quality: { enum: STATUS_AXES.archive } }),
    "event.schema.json": S("event", ["event_id", "run_id", "seq", "event_type", "stage", "status", "started_at", "ended_at", "duration_ms", "actor", "component",
      "version", "input_refs", "output_refs", "attempt", "parent_event_id", "request_id", "revision_id", "reason_code"], {
      event_id: str, seq: { type: "integer" }, duration_ms: { type: ["number", "null"] }, input_refs: arr, output_refs: arr, attempt: nint }),
    "conflict.schema.json": S("conflict", ["conflict_id", "type", "run_ids", "revision_ids", "stage_first_seen", "left_ref", "right_ref", "expected_relation",
      "observed", "impact", "context", "status", "resolution", "evidence_refs"], { type: { enum: CONFLICT_TYPES }, status: { enum: STATUS_AXES.conflict }, run_ids: arr, evidence_refs: arr }),
    "check.schema.json": S("check", ["check_id", "run_id", "rule_id", "revision_id", "kind", "status"], { status: { enum: STATUS_AXES.criterion }, app_status: nstr }),
    "fact.schema.json": S("fact", ["fact_id", "run_id", "semantic_type", "source_type"], { fact_id: str }),
    "calculation.schema.json": S("calculation", ["calc_id", "run_id", "subject_id", "formula", "result", "norm", "comparison"], { calc_id: str }),
    "error.schema.json": S("error", ["error_id", "code", "stage", "message"], { error_id: str }),
    "redactions.schema.json": S("redactions", ["profile", "items"], { items: { type: "array", items: { type: "object", required: ["ref", "kind", "reason", "impact"] } } }),
    "coverage.schema.json": S("coverage", ["runs"], { runs: arr }),
  };
  const COMPAT = { format: "trts-audit-export", schema_version: SCHEMA_VERSION, readers: "валидатор tools/verify_audit.py ≥ 1.0 читает 1.x; неизвестные поля допускаются",
    changes: [{ version: "1.0", date: "2026-12-16", note: "первая версия формата (программа 2026-12-16.4)" }],
    volatile_fields: ["created_at", "started_at", "ended_at", "at", "sent_at", "received_at", "updated_at", "duration_ms", "export_id", "event_id", "trace_id", "provider_request_id"],
    note: "при повторном запуске сравниваются нормализованные факты, результаты и статусы; поля volatile_fields не сравниваются" };

  // ---------- вспомогательные выборки по запуску ----------
  const lastRev = (r) => { const revs = revisionsOf(r); return revs.length ? revs[revs.length - 1] : null; };
  /** Название продукта: в отчётах движка product — строка, в старых/тестовых — объект {name}. */
  function productName(rep) {
    if (!rep || !rep.product) return "";
    return typeof rep.product === "string" ? rep.product : String(rep.product.name || "");
  }
  function revisionsOf(r) {
    return r.files.filter((f) => /^revisions\/V\d+(\.\d+)?\.json$/.test(f.path)).map((f) => ({ path: f.path, ...f.data }))
      .sort((a, b) => Number(String(a.revision_id).slice(1)) - Number(String(b.revision_id).slice(1)));
  }
  function stageStatus(r) {
    const st = {};
    for (const e of r.events) if (e.event_type !== "stage_start" || !st[e.stage]) st[e.stage] = { status: e.status, event_id: e.event_id, reason_code: e.reason_code || null };
    return st;
  }
  const aiCalls = (r) => r.files.filter((f) => /^ai\/Q\d+\/call\.json$/.test(f.path)).map((f) => {
    const dir = f.path.replace(/\/call\.json$/, "");
    const atts = r.files.filter((x) => x.path.startsWith(dir + "/A") && /\/response(\.\d+)?\.json$/.test(x.path)).map((x) => x.data);
    const res = (r.files.find((x) => x.path === dir + "/result.json") || {}).data || null;
    return { ...f.data, dir, attempts: atts, result: res };
  });

  /** Состояние архива по запуску: complete | partial | legacy_partial (+ причины). */
  function runQuality(r) {
    const why = [];
    if (r.meta.run_status === "running") why.push("запуск ещё выполняется — снимок промежуточный");
    if (r.meta.run_status === "interrupted") why.push("запуск прерван (страница закрыта) — дальнейшие этапы не записаны");
    for (const g of r.streams.trace_gaps || []) why.push(`пробел журнала: ${g.reason_code} — ${g.message}`);
    const legacy = (r.streams.trace_gaps || []).some((g) => g.reason_code === "LEGACY_ENTRY");
    return { quality: legacy ? "legacy_partial" : why.length ? "partial" : "complete", reasons: why };
  }
  function replayPlan(r) {
    const revs = revisionsOf(r), plan = [];
    let lastCore = null;
    for (const v of revs) {
      const n = String(v.revision_id).slice(1);
      const prod = r.files.find((f) => f.path === `analysis/product-${n}.json`);
      if (prod) lastCore = { ref: `runs/${r.meta.run_id}/${prod.path}`, rev: v.revision_id };
      const regRes = r.files.find((f) => f.path === `registry/result-${n}.json`);
      const exp = v.report ? { verdict: v.report.verdict, counts: v.report.counts, finding_codes: (v.report.findings || []).map((f) => f.code).sort(),
        label_checks: (v.report.label_checks || []).map((i) => [i.id, i.status]),
        nutrients: (v.report.nutrients || []).map((x) => ({ id: x.nutrient_id, daily_min: x.daily_min ?? x.daily_amount, daily: x.daily_amount, unit: x.unit, upper: x.upper ?? null })) } : null;
      const kind = v.kind;
      const step = { revision_id: v.revision_id, kind, analyzer_input_ref: lastCore ? lastCore.ref : null, base_revision_id: lastCore ? lastCore.rev : null,
        registry_result_ref: regRes ? `runs/${r.meta.run_id}/${regRes.path}` : null, expected: exp };
      step.replayable = !lastCore ? "no_analyzer_input" : kind === "core" ? "full" : /^registry/.test(kind) ? (regRes ? "registry_from_saved_responses" : "not_replayable_registry_error")
        : "not_replayable_ai_opinion";
      plan.push(step);
    }
    return plan;
  }

  // ---------- сборка ----------
  /** opts: { runs:[load()], blobs:{sha→{bytes|null,size,media_type,ext,excluded,purpose,sensitivity}}, profile:"external"|"internal",
      app:{version,build,git_commit,git_commit_reason}, server, resources:[{name,text}], legacy:[history], batches:[{batch_id,items,...}],
      scope:{kind,title,period}, snapshot:{mode,pending,at}, previous_export_id, failures:[] } */
  function build(opts) {
    const profile = opts.profile === "internal" ? "internal" : "external";
    const runs = (opts.runs || []).filter(Boolean).sort((a, b) => (a.meta.batch_id || "").localeCompare(b.meta.batch_id || "")
      || (a.meta.item_index ?? 0) - (b.meta.item_index ?? 0) || String(a.meta.created_at).localeCompare(String(b.meta.created_at)) || a.meta.run_id.localeCompare(b.meta.run_id));
    const ids = runs.map((r) => r.meta.run_id);
    const catalogSize = opts.catalogSize ?? (() => { const r = (opts.resources || []).find((x) => x.name === "rules");
      try { return r ? ((JSON.parse(r.text).label_check || {}).items || []).length || null : null; } catch { return null; } })();
    const ps = profile === "external" ? pseudonymizer() : null;
    const files = new Map();                      // path → { bytes, media_type, purpose, sensitivity, run_ids }
    const redactions = [], exportErrors = [];
    const P = (v) => (ps ? ps.value(v) : v);
    const T = (s) => A.scrubText(ps ? ps.text(s) : String(s));
    const put = (path, content, meta) => {
      if (!/^[A-Za-z0-9._/-]+$/.test(path) || path.includes("..") || path.startsWith("/")) throw new Error(`недопустимый путь в архиве: ${path}`);
      files.set(path, { bytes: bytesOf(content), media_type: meta.media_type || "application/json", purpose: meta.purpose || "data",
        sensitivity: meta.sensitivity || "metadata", run_ids: meta.run_ids || [] });
    };
    const putJson = (path, v, meta) => put(path, json(A.scrub(P(v))), { media_type: "application/json", ...meta });
    const putJsonl = (path, list, meta) => put(path, jsonl(list.map((x) => A.scrub(P(x)))), { media_type: "application/x-ndjson", ...meta });
    if (ps) {
      for (const r of runs) for (const i of r.streams.inputs || []) ps.addFile(i.name);
      for (const r of runs) for (const f of r.files) if (f.path === "sources/page_map.json" && f.data) ps.addFile(f.data.file);
      for (const b of opts.batches || []) for (const it of b.items || []) { ps.addFile(it.name); for (const x of it.sources || []) ps.addFile(x.name); }
      for (const h of opts.legacy || []) ps.addFile(h.file || null);
    }

    // момент снимка — по содержимому: та же ревизия → те же байты
    const snapAt = opts.snapshot && opts.snapshot.mode === "snapshot" && opts.snapshot.at ? opts.snapshot.at
      : [...runs.flatMap((r) => [r.meta.updated_at, r.meta.ended_at, ...r.events.map((e) => e.ended_at)]), ...(opts.legacy || []).map((h) => h.date),
        ...(opts.batches || []).map((b) => b.updated_at)].filter(Boolean).sort().pop() || "1980-01-01T00:00:00.000Z";
    const idSeed = A.canonical({ profile, runs: runs.map((r) => [r.meta.run_id, r.events.length, r.meta.revision_id, r.meta.run_status, r.files.length,
      Object.values(r.streams).reduce((s, l) => s + l.length, 0)]), legacy: (opts.legacy || []).map((h) => [h.id, h.date]),
      batches: (opts.batches || []).map((b) => [b.batch_id, b.updated_at, (b.items || []).map((i) => [i.item_id, i.state, i.run_id])]),
      snap: opts.snapshot || null, build: (opts.app || {}).build || null, scope: opts.scope || null });
    const exportId = "X" + A.sha256(idSeed).slice(0, 20);

    // запуски
    const allConflicts = [], allErrors = [], coverage = [], indexRows = [], perRunSummary = [];
    const blobRefs = new Map();                   // sha → [run_ids]
    for (const r of runs) {
      const id = r.meta.run_id, base = `runs/${id}`, rid = [id];
      const q = runQuality(r);
      const revs = revisionsOf(r), last = revs.length ? revs[revs.length - 1] : null;
      const plan = replayPlan(r);
      const m = r.meta;
      const runJson = { run_id: id, trace_id: m.trace_id, product_id: m.product_id, product_revision_id: m.product_revision_id ?? null,
        input_set_hash: m.input_set_hash ?? null, batch_id: m.batch_id ?? null, item_id: m.item_id ?? null, item_index: m.item_index ?? null,
        parent_run_id: m.parent_run_id ?? null, comparison_group_id: m.comparison_group_id ?? null,
        comparability_key: m.input_set_hash ? A.sha256(A.canonical([m.input_set_hash, m.config_hash, m.requested_mode, m.capture_profile])).slice(0, 24) : null,
        requested_mode: m.requested_mode ?? null, actual_route: m.actual_route || [], entry: m.entry, source_kind: m.source_kind || "real",
        created_at: m.created_at, ended_at: m.ended_at ?? null, tz_offset: m.tz_offset ?? null, run_status: m.run_status, revision_id: m.revision_id ?? null,
        config_hash: m.config_hash ?? null, app_version: m.app_version ?? null, build: m.build ?? null, capture_profile: m.capture_profile, storage: m.storage || null,
        history_id: m.history_id ?? null, reason_code: m.reason_code ?? null,
        null_reasons: { ...(m.null_reasons || {}), product_revision_id: m.product_revision_id ? null : "входы не записаны (запуск прерван до приёма входа)",
          input_set_hash: m.input_set_hash ? null : "входы не записаны", ended_at: m.ended_at ? null : "запуск не завершён на момент снимка",
          revision_id: m.revision_id ? null : "результат проверки не сформирован", config_hash: m.config_hash ? null : "справочники не загрузились к началу запуска" },
        revisions: revs.map((v) => ({ revision_id: v.revision_id, kind: v.kind, parent_revision_id: v.parent_revision_id ?? null, provisional: !!v.provisional,
          pending: v.pending || [], ref: `${base}/${v.path}` })),
        archive_quality: q.quality, archive_quality_reasons: q.reasons,
        replayability: plan.some((p) => p.replayable === "full") ? (plan.every((p) => p.replayable === "full" || p.replayable === "registry_from_saved_responses") ? "full" : "partial") : "not_replayable",
        counts: { events: r.events.length, ...Object.fromEntries(Object.entries(r.streams).map(([k, l]) => [k, l.length])) } };
      putJson(`${base}/run.json`, runJson, { purpose: "run", run_ids: rid });
      putJsonl(`${base}/events.jsonl`, r.events, { purpose: "events", run_ids: rid });
      const streams = { ...Object.fromEntries([...REQUIRED_STREAMS, ...KNOWN_STREAMS].map((s) => [s, []])), ...r.streams };
      for (const [s, list] of Object.entries(streams)) putJsonl(`${base}/${s}.jsonl`, list, { purpose: s, run_ids: rid, sensitivity: /facts|inputs|edits/.test(s) ? "label_content" : "metadata" });
      for (const f of r.files) {
        let data = f.data;
        const p = `${base}/${f.path}`;
        if (profile === "external" && /^ai\/Q\d+\/A\d+\/response(\.\d+)?\.json$/.test(f.path) && data && (data.content != null || data.raw_body != null)) {
          data = { ...data, content: null, raw_body: null, raw_capture: "excluded_external_profile" };
          redactions.push({ ref: p, field: "content, raw_body", kind: "redacted", reason: "необработанный ответ модели не входит во внешний профиль",
            impact: "текст ответа доступен по хешу content_sha256; разбор и принятые значения — в ai_stages.jsonl, adoption.json и facts.jsonl" });
        }
        if (typeof data === "string") put(p, T(data), { media_type: f.media_type || "text/plain; charset=utf-8", purpose: f.purpose || "text", sensitivity: f.sensitivity || "metadata", run_ids: rid });
        else putJson(p, data, { purpose: f.purpose || "data", sensitivity: f.sensitivity || "metadata", run_ids: rid });
      }
      for (const sha of r.blobs) blobRefs.set(sha, [...new Set([...(blobRefs.get(sha) || []), id])]);
      // конфликты и ошибки — в общий список с run_ids
      for (const c of r.streams.conflicts || []) allConflicts.push({ ...c, conflict_id: `${id}:${c.conflict_id}`, source_ref: `${base}/conflicts.jsonl#${c.conflict_id}`,
        run_ids: rid, revision_ids: c.revision_ids || (c.revision_id ? [c.revision_id] : []), resolution: c.resolution ?? null, left_ref: c.left_ref ?? null, right_ref: c.right_ref ?? null,
        expected_relation: c.expected_relation ?? null, observed: c.observed ?? null, impact: c.impact ?? null, context: c.context ?? null, evidence_refs: c.evidence_refs || [] });
      for (const g of r.streams.trace_gaps || []) allConflicts.push({ conflict_id: `${id}:${g.gap_id}`, type: "TRACE_GAP", run_ids: rid, revision_ids: [], stage_first_seen: "journal",
        left_ref: `${base}/trace_gaps.jsonl#${g.gap_id}`, right_ref: null, expected_relation: "complete_journal", observed: g.reason_code, status: g.reason_code === "LEGACY_ENTRY" ? "insufficient_data" : "confirmed",
        impact: { numeric: "unknown", verdict: "unknown", readiness: "unknown", wording: "none" }, context: g.message, resolution: null, evidence_refs: [`${base}/trace_gaps.jsonl#${g.gap_id}`] });
      for (const e of r.streams.errors || []) allErrors.push({ ...e, error_id: `${id}:${e.error_id}`, source_ref: `${base}/errors.jsonl#${e.error_id}`, run_ids: rid });
      if (["failed", "cancelled", "interrupted"].includes(m.run_status)) allErrors.push({ error_id: `${id}:RUN`, code: `RUN_${m.run_status.toUpperCase()}`, stage: "run",
        message: m.run_status === "interrupted" ? "запуск прерван: страница закрыта или перезагружена до завершения" : m.run_status === "cancelled" ? `запуск отменён (${m.reason_code || "без причины"})` : `запуск завершился ошибкой (${m.reason_code || "см. errors.jsonl"})`,
        run_ids: rid, kind: m.run_status === "cancelled" ? "cancellation" : m.run_status === "interrupted" ? "recovery" : "error", at: m.ended_at || null });
      // покрытие
      const st = stageStatus(r), calls = aiCalls(r);
      const chk = (last && revs.length) ? (r.streams.checks || []).filter((c) => c.revision_id === last.revision_id) : [];
      const byStatus = Object.fromEntries(STATUS_AXES.criterion.map((s) => [s, chk.filter((c) => c.status === s).length]));
      const outs = r.streams.outputs || [];
      const channels = ["ui", "pdf", "docx", "md", "xlsx", "zip"].map((ch) => ({ channel: ch, status: outs.some((o) => o.channel === ch) ? "issued" : "not_requested",
        revisions: [...new Set(outs.filter((o) => o.channel === ch).map((o) => o.revision_id))] }));
      const want = (name, cond, reason) => ({ stage: name, expected: cond ? "required" : "optional", status: st[name] ? st[name].status : cond ? "missing" : "not_requested",
        evidence_event: st[name] ? st[name].event_id : null, reason: st[name] ? st[name].reason_code : cond ? reason : null });
      const hasFile = (r.streams.inputs || []).some((i) => i.kind === "file");
      coverage.push({ run_id: id, requested_mode: m.requested_mode ?? null, actual_route: m.actual_route || [],
        stages: [want("input", true, "вход не записан"), want("intake", false), want("ocr", false), want("ai_call", hasFile && m.requested_mode === "ai", "обращение к ИИ ожидалось, но не записано"),
          want("prepare_text", false), want("review_form", false), want("analyze", m.run_status !== "failed", "расчёт не выполнялся"),
          want("registry", false), want("revision", m.run_status === "succeeded", "результат не сформирован")],
        ai_calls: calls.map((c) => ({ call_id: c.call_id, purpose: c.purpose, attempts: c.attempts.length, result: c.result ? c.result.status : "no_result",
          http: c.attempts.map((a) => a.http_status ?? null), finish: c.attempts.map((a) => a.finish_reason ?? null) })),
        criteria: { revision_id: last ? last.revision_id : null, ...byStatus, total: chk.length,
          catalog_items: catalogSize, coverage_claim: catalogSize ? `${chk.filter((c) => c.kind === "label" && c.status !== "not_run").length} из ${catalogSize} пунктов каталога вычислены` : "каталог правил не приложен — полнота не заявляется" },
        outputs: channels, archive_quality: q.quality, replay: plan.map((p) => ({ revision_id: p.revision_id, kind: p.kind, replayable: p.replayable })) });
      // план воспроизведения
      putJson(`replay/${id}/plan.json`, { run_id: id, rules_hash: m.config_hash ?? null, data_files: "resources/index.json", steps: plan,
        normalization: { ignored_fields: COMPAT.volatile_fields, compare: ["verdict", "counts", "finding_codes", "label_checks", "nutrients.daily_min", "nutrients.daily", "nutrients.unit"] } },
        { purpose: "replay_plan", run_ids: rid });
      // строка индекса
      const rep = last && last.report ? last.report : null, rd = last && last.readiness ? last.readiness : null, reg = last && last.registry ? last.registry : null;
      const row = { run_id: id, batch_id: m.batch_id ?? "", item_index: m.item_index ?? "", entry: m.entry, source_kind: m.source_kind || "real",
        name: productName(rep), run_status: m.run_status, revision_id: m.revision_id ?? "", verdict: rep ? rep.verdict || "" : (last && last.verdict) || "",
        critical: rep ? rep.counts.critical || 0 : "", warning: rep ? rep.counts.warning || 0 : "", assessment: last ? last.assessment || "" : "",
        print_status: rd ? (rd.ready ? "ready" : rd.status || "not_ready") : "", registry: reg ? `${reg.network}/${reg.search}` : "",
        ai_calls: calls.length, conflicts: (r.streams.conflicts || []).length + (r.streams.trace_gaps || []).length, errors: (r.streams.errors || []).length,
        archive_quality: q.quality, replayability: runJson.replayability, created_at: m.created_at };
      indexRows.push(row);
      perRunSummary.push({ r, runJson, last, rep, rd, reg, calls, chk, byStatus, q, st, plan });
    }

    // запуски пакетов: позиции без запуска (ожидают, отменены, ошибка до начала) — тоже в индекс
    for (const b of opts.batches || []) {
      putJson(`batches/${b.batch_id}.json`, b, { purpose: "batch_manifest", run_ids: (b.items || []).map((i) => i.run_id).filter(Boolean) });
      for (const it of b.items || []) if (!it.run_id || !ids.includes(it.run_id)) indexRows.push({ run_id: it.run_id || "", batch_id: b.batch_id, item_index: it.index ?? "",
        entry: "batch", source_kind: "real", name: it.name || "", run_status: it.state === "error" ? "failed" : it.state === "wait" ? "queued" : it.state === "cancelled" ? "cancelled" : it.state || "",
        revision_id: "", verdict: "", critical: "", warning: "", assessment: "", print_status: "", registry: "", ai_calls: "", conflicts: "", errors: it.error ? 1 : 0,
        archive_quality: it.run_id ? "partial" : "partial", replayability: "not_replayable", created_at: b.created_at || "",
        note: it.run_id ? "журнал запуска не найден (удалён по сроку хранения или записан на другом устройстве)" : `позиция без запуска: ${it.state || "нет данных"}${it.error ? " — " + it.error : ""}` });
    }
    // записи истории без журнала (до появления журнала аудита)
    for (const h of opts.legacy || []) {
      const lid = `L${A.sha256(String(h.id)).slice(0, 10)}`;
      putJson(`legacy/${lid}.json`, { legacy_id: lid, history_id: h.id, archive_quality: "legacy_partial", date: h.date || null, product: h.product || null, verdict: h.verdict || null,
        counts: { critical: h.critical || 0, warning: h.warning || 0 }, rules_hash: h.rules || null, app_version: h.app || null, units_per_day: h.perDay ?? null,
        amounts_per_unit: h.perUnit ?? null, label_text: h.text || null, composition: h.comp || null, snapshot: h.snap || null,
        missing: ["входы и их хеши", "обращения к ИИ", "правки на шаге «Текст»", "расчёты по веществам", "ответы реестра", "выданные файлы"],
        note: "запись сделана до журнала аудита: восстановлено только то, что хранилось в истории; недостающее не реконструируется" },
        { purpose: "legacy_history", sensitivity: "label_content" });
      indexRows.push({ run_id: "", batch_id: "", item_index: "", entry: "history_legacy", source_kind: "real", name: h.product || "", run_status: "succeeded", revision_id: "",
        verdict: h.verdict || "", critical: h.critical || 0, warning: h.warning || 0, assessment: "", print_status: "", registry: "", ai_calls: "", conflicts: "", errors: "",
        archive_quality: "legacy_partial", replayability: "not_replayable", created_at: h.date || "", legacy_ref: `legacy/${lid}.json` });
    }

    // сравнение одинаковых входов разными маршрутами (одиночный ↔ пакет): только при совпадении ключа сопоставимости
    const groups = new Map();
    for (const x of perRunSummary) { const k = x.runJson.comparability_key; if (k && x.rep) (groups.get(k) || groups.set(k, []).get(k)).push(x); }
    const comparisons = [];
    for (const [k, list] of groups) {
      if (list.length < 2) continue;
      const [a, ...rest] = list;
      for (const b of rest) {
        const same = a.rep.verdict === b.rep.verdict && A.canonical(a.rep.counts) === A.canonical(b.rep.counts);
        const routes = [a.r.meta.entry, b.r.meta.entry];
        comparisons.push({ key: k, runs: [a.r.meta.run_id, b.r.meta.run_id], entries: routes, revisions: [a.last.revision_id, b.last.revision_id],
          verdicts: [a.rep.verdict, b.rep.verdict], result: same ? "equal" : "differs" });
        if (!same) allConflicts.push({ conflict_id: `EXP:${comparisons.length}`, type: routes[0] !== routes[1] ? "ROUTE_PARITY" : "REVISION_DRIFT", run_ids: [a.r.meta.run_id, b.r.meta.run_id],
          revision_ids: [a.last.revision_id, b.last.revision_id], stage_first_seen: "result", left_ref: a.last ? `runs/${a.r.meta.run_id}/${a.last.path}` : null,
          right_ref: b.last ? `runs/${b.r.meta.run_id}/${b.last.path}` : null, expected_relation: "same_inputs_same_settings_same_result",
          observed: { left: [a.rep.verdict, a.rep.counts], right: [b.rep.verdict, b.rep.counts] }, status: "suspected",
          impact: { numeric: "unknown", verdict: "differs", readiness: "unknown", wording: "unknown" },
          context: "одинаковые входы, справочники и режим; итоги различаются — сравните ревизии (реестр мог ответить в одном запуске и не ответить в другом)", resolution: null,
          evidence_refs: [`runs/${a.r.meta.run_id}/run.json`, `runs/${b.r.meta.run_id}/run.json`] });
      }
    }
    // справочники в одном архиве по разным версиям
    const cfgs = [...new Set(runs.map((r) => r.meta.config_hash).filter(Boolean))];
    if (cfgs.length > 1) allConflicts.push({ conflict_id: "EXP:CONFIG", type: "CONFIG_DRIFT", run_ids: ids, revision_ids: [], stage_first_seen: "export", left_ref: "environment.json", right_ref: null,
      expected_relation: "same_rules_within_export", observed: cfgs, status: "explained", impact: { numeric: "unknown", verdict: "unknown", readiness: "none", wording: "none" },
      context: "в архиве запуски по разным версиям справочников — сравнивайте результаты только внутри одной версии (run.json → config_hash)", resolution: null, evidence_refs: ids.map((i) => `runs/${i}/run.json`) });
    // выдачи с иной готовностью, чем у ревизии
    for (const x of perRunSummary) for (const o of x.r.streams.outputs || []) {
      if (!o.readiness || !o.revision_id) continue;
      const v = revisionsOf(x.r).find((y) => y.revision_id === o.revision_id);
      const outSt = typeof o.readiness === "object" ? o.readiness.status : o.readiness;
      if (v && v.readiness && v.readiness.status !== outSt) allConflicts.push({ conflict_id: `${x.r.meta.run_id}:OUT:${o.output_id}`, type: "OUTPUT_PARITY",
        run_ids: [x.r.meta.run_id], revision_ids: [o.revision_id], stage_first_seen: "output", left_ref: `runs/${x.r.meta.run_id}/${v.path}`, right_ref: `runs/${x.r.meta.run_id}/outputs.jsonl#${o.output_id}`,
        expected_relation: "same_print_readiness", observed: { revision: v.readiness.status, output: outSt }, status: "confirmed",
        impact: { numeric: "none", verdict: "none", readiness: "differs", wording: "print_status" }, context: "статус готовности в выданном файле отличается от ревизии, на которую он ссылается", resolution: null,
        evidence_refs: [`runs/${x.r.meta.run_id}/outputs.jsonl#${o.output_id}`] });
    }
    for (const f of opts.failures || []) allErrors.push({ error_id: `EXP:STORE:${allErrors.length + 1}`, code: "JOURNAL_WRITE_FAILED", stage: "journal", message: f.message, at: f.at, run_ids: [], kind: "telemetry" });

    // вложения по SHA-256
    for (const [sha, rids] of [...blobRefs].sort((a, b) => a[0].localeCompare(b[0]))) {
      const b = (opts.blobs || {})[sha];
      const ext = b ? b.ext || "bin" : "bin", ref = `blobs/${sha}.${ext}`;
      const sens = b ? b.sensitivity || "original" : "unknown";
      const binaryReport = b && b.purpose === "report_output" && !/^text\//.test(b.media_type || "");
      const externalBlock = profile === "external" && (/^original/.test(sens) || sens === "original_image" || b && b.purpose === "ai_input_image" || binaryReport);
      if (!b) redactions.push({ ref, kind: "unavailable", reason: "вложение не найдено в хранилище браузера", impact: "сверка с оригиналом недоступна; хеш есть в записях" });
      else if (!b.bytes) redactions.push({ ref, kind: b.excluded === "expired" ? "expired" : "excluded", reason: b.excluded === "expired" ? "истёк срок хранения оригиналов" : "основной объём записи: байты оригиналов не сохраняются",
        impact: b.purpose === "ai_input_image" ? "что именно увидела модель, восстановить нельзя; есть SHA-256, размер и параметры подготовки (transforms.jsonl)" : "сверка с оригиналом по байтам недоступна; есть SHA-256 и размер", sha256: sha, bytes: b.size ?? null });
      else if (externalBlock) redactions.push({ ref, kind: "excluded", reason: binaryReport ? "двоичный файл отчёта не обезличивается — во внешний профиль не входит" : "оригиналы (фото, PDF, изображения для модели) не входят во внешний профиль",
        impact: "доступны SHA-256 и размер; для сверки по байтам нужен «Полный внутренний» профиль", sha256: sha, bytes: b.size ?? null });
      else if (profile === "external" && /^text\//.test(b.media_type || "")) {
        put(ref, T(new TextDecoder().decode(b.bytes)), { media_type: b.media_type, purpose: b.purpose || "blob", sensitivity: "pseudonymized", run_ids: rids });
        redactions.push({ ref, kind: "pseudonymized", reason: "текстовое вложение обезличено", impact: "SHA-256 в записях относится к выданным байтам, в архиве — обезличенная копия со своим хешем" });
      } else put(ref, b.bytes, { media_type: b.media_type || "application/octet-stream", purpose: b.purpose || "blob", sensitivity: sens, run_ids: rids });
    }

    // справочники
    const resIndex = [];
    const loaded = {};
    for (const r of runs) { const env = r.files.find((f) => f.path === "environment.json"); if (env && env.data && env.data.data_files) Object.assign(loaded, env.data.data_files); }
    for (const res of opts.resources || []) {
      const sha = A.sha256(res.text), path = `resources/data/${res.name}.json`;
      put(path, res.text, { media_type: "application/json", purpose: "reference_data", sensitivity: "public" });
      resIndex.push({ path, name: res.name, sha256: sha, bytes: bytesOf(res.text).length, loaded_by_runs_sha256: loaded[res.name] ? loaded[res.name].sha256 : null,
        same_as_runs: loaded[res.name] ? loaded[res.name].sha256 === sha : null });
      if (res.name === "rules") {
        try {
          const rules = JSON.parse(res.text);
          putJson("resources/label_check_catalog.json", (rules.label_check || {}).items || [], { purpose: "rule_catalog", sensitivity: "public" });
          putJson("resources/ai_templates.json", { ai_extract: rules.ai_extract || null, ai_sgrcheck: rules.ai_sgrcheck || null, ai_textcheck: rules.ai_textcheck || null, ai_ocr: rules.ai_ocr || null },
            { purpose: "ai_templates", sensitivity: "public" });
        } catch (e) { exportErrors.push({ code: "RESOURCE_PARSE", message: e.message }); }
      }
    }
    for (const res of opts.resourceErrors || []) exportErrors.push({ code: "RESOURCE_UNAVAILABLE", message: res });
    for (const x of resIndex) if (x.same_as_runs === false) allConflicts.push({ conflict_id: `EXP:RES:${x.name}`, type: "CONFIG_DRIFT", run_ids: ids, revision_ids: [], stage_first_seen: "export",
      left_ref: x.path, right_ref: "environment.json", expected_relation: "same_reference_data", observed: { export: x.sha256, runs: x.loaded_by_runs_sha256 }, status: "confirmed",
      impact: { numeric: "unknown", verdict: "unknown", readiness: "none", wording: "none" }, context: "приложенный справочник отличается от загруженного при проверке (обновление программы между проверкой и выгрузкой) — воспроизводите по версии запуска", resolution: null, evidence_refs: [x.path] });
    putJson("resources/index.json", { files: resIndex, note: resIndex.length ? "справочники — как получены при выгрузке; same_as_runs=false — проверка шла по другой версии" : "справочники не приложены", errors: opts.resourceErrors || [] },
      { purpose: "resource_index", sensitivity: "public" });
    for (const [name, sch] of Object.entries(SCHEMAS)) putJson(`schemas/${name}`, sch, { purpose: "schema", sensitivity: "public" });
    putJson("schemas/compatibility.json", COMPAT, { purpose: "schema", sensitivity: "public" });
    putJson("schemas/status_map.json", { axes: STATUS_AXES, label_status_to_criterion: LABEL_STATUS_MAP, conflict_types: CONFLICT_TYPES,
      counters: { critical: "число замечаний уровня critical в ревизии (report.findings)", warning: "число замечаний уровня warning", info: "справочные",
        criteria: "checks.jsonl той же ревизии: label:* — пункты этикетки, dose:* — суточные дозы против верхнего уровня" },
      verdict_terms: { "НЕ СООТВЕТСТВУЕТ": "есть critical", "ТРЕБУЕТ ПРОВЕРКИ": "есть warning, нет critical", "СООТВЕТСТВУЕТ (по проверенным критериям)": "нет critical и warning; ручные пункты и готовность к печати — отдельные оси" } },
      { purpose: "status_map", sensitivity: "public" });

    // общие файлы
    const kinds = [...new Set(runs.map((r) => r.meta.source_kind || "real"))];
    const sourceKind = kinds.length === 1 ? kinds[0] : kinds.length ? "mixed" : "real";
    const caps = [...new Set(runs.map((r) => r.meta.capture_profile))];
    const qualities = [...runs.map((r) => runQuality(r).quality), ...(opts.legacy || []).map(() => "legacy_partial"),
      ...(opts.batches || []).flatMap((b) => (b.items || []).filter((i) => !i.run_id || !ids.includes(i.run_id)).map(() => "partial"))];
    const snapshotMode = opts.snapshot && opts.snapshot.mode === "snapshot";
    const completeness = qualities.includes("legacy_partial") ? "legacy_partial" : qualities.includes("partial") || snapshotMode || exportErrors.length ? "partial" : "complete";
    const limitations = [
      profile === "external" ? "Профиль «Для внешнего аудита»: секреты удалены, телефоны, e-mail, ИНН/ОГРН, ФИО индивидуальных предпринимателей, IP и имена файлов заменены согласованными псевдонимами; оригиналы и необработанные ответы моделей исключены (redactions.json)." : "Профиль «Полный внутренний»: включены сохранённые оригиналы и ответы моделей; секреты не включаются никогда.",
      caps.includes("basic") ? "Основной объём записи: байты оригиналов, изображений для модели и необработанные ответы ИИ не сохранялись — есть SHA-256, размеры и разбор." : null,
      "Запросы к ИИ записаны в браузере перед отправкой (observation=client_only): при маршруте через сервер программы сервер добавляет ключ и пересылает тело без изменений.",
      "Расчёт коэффициентов солей и пересчёт МЕ↔масса — строками журнала движка (analysis/engine-log-*.txt), а не отдельными полями.",
      snapshotMode ? `Промежуточный снимок на ${opts.snapshot.at}: ещё выполнялось — ${(opts.snapshot.pending || []).join(", ") || "нет данных"}.` : null,
      opts.app && opts.app.git_commit ? null : `Ревизия кода (git) не сообщена сервером: ${(opts.app && opts.app.git_commit_reason) || "сервер программы недоступен"}; сопоставление с исходниками — по версии и build (SHA-256 файлов сайта).`,
      "Подпись доверенного сервера отсутствует (signature=unsigned): SHA-256 обнаруживают изменения, но не доказывают авторство.",
    ].filter(Boolean);
    const created = opts.createdAt || snapAt;
    const env = { app_version: (opts.app || {}).version || null, build: (opts.app || {}).build || null, git_commit: (opts.app || {}).git_commit || null,
      git_commit_reason: (opts.app || {}).git_commit ? null : (opts.app || {}).git_commit_reason || "не сообщён сервером",
      server: opts.server || null, export_profile: profile, client: opts.client || null,
      runs: runs.map((r) => ({ run_id: r.meta.run_id, app_version: r.meta.app_version, build: r.meta.build, config_hash: r.meta.config_hash, capture_profile: r.meta.capture_profile,
        environment_ref: r.files.some((f) => f.path === "environment.json") ? `runs/${r.meta.run_id}/environment.json` : null })) };
    putJson("environment.json", env, { purpose: "environment", run_ids: ids });
    putJson("coverage.json", { schema_version: SCHEMA_VERSION, runs: coverage, comparisons, not_compared: groups.size ? null : "в архиве нет запусков с одинаковым ключом сопоставимости",
      legacy: (opts.legacy || []).length, batches: (opts.batches || []).map((b) => ({ batch_id: b.batch_id, items: (b.items || []).length,
        states: Object.fromEntries([...new Set((b.items || []).map((i) => i.state))].map((s) => [s, (b.items || []).filter((i) => i.state === s).length])) })) },
      { purpose: "coverage", run_ids: ids });
    putJsonl("conflicts.jsonl", allConflicts, { purpose: "conflicts", run_ids: ids });
    putJsonl("errors.jsonl", [...allErrors, ...exportErrors.map((e, i) => ({ error_id: `EXP:${i + 1}`, stage: "export", run_ids: [], kind: "export", ...e }))], { purpose: "errors", run_ids: ids });
    const pc = ps ? ps.counts : {};
    if (ps) for (const [kind, n] of Object.entries(pc)) redactions.push({ ref: "*", field: kind, kind: "pseudonymized", count: n,
      reason: { phone: "телефоны", email: "адреса e-mail", requisite: "ИНН/КПП/ОГРН", ip: "IP-адреса", person: "ФИО индивидуальных предпринимателей", file_name: "имена файлов" }[kind] || kind,
      impact: "заменены согласованными псевдонимами того же формата; хеши sha256 исходных текстов в записях относятся к оригиналу и с обезличенным текстом не совпадут" });
    putJson("redactions.json", { profile, secrets: "удаляются всегда при записи и при выгрузке (ключи, Authorization, cookies, пароли, токены, ссылки синхронизации)", items: redactions },
      { purpose: "redactions" });
    const idxCols = ["run_id", "batch_id", "item_index", "entry", "source_kind", "name", "run_status", "revision_id", "verdict", "critical", "warning", "assessment",
      "print_status", "registry", "ai_calls", "conflicts", "errors", "archive_quality", "replayability", "created_at", "note"];
    put("index.csv", csv([idxCols, ...indexRows.map((row) => idxCols.map((c) => (c === "name" || c === "note") && row[c] ? T(row[c]) : row[c]))]),
      { media_type: "text/csv; charset=utf-8", purpose: "index", run_ids: ids });

    const meta = { export_id: exportId, previous_export_id: opts.previous_export_id || null, created_at: created, snapshot_at: snapAt, profile, completeness,
      source_kind: sourceKind, runs: ids, limitations, counts: { runs: runs.length, legacy: (opts.legacy || []).length, rows: indexRows.length,
        conflicts: allConflicts.length, errors: allErrors.length + exportErrors.length, redactions: redactions.length } };
    put("00_README_RU.md", T(readme(meta, opts, indexRows)), { media_type: "text/markdown; charset=utf-8", purpose: "readme" });
    put("01_SUMMARY_RU.md", T(summary(meta, opts, perRunSummary, allConflicts, allErrors, indexRows, redactions)), { media_type: "text/markdown; charset=utf-8", purpose: "summary", run_ids: ids });

    const list = [...files.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([path, f]) => ({ path, bytes: f.bytes.length, sha256: A.sha256(f.bytes),
      media_type: f.media_type, purpose: f.purpose, sensitivity: f.sensitivity, run_ids: f.run_ids }));
    const manifest = { schema_version: SCHEMA_VERSION, format: "trts-audit-export", export_id: exportId, previous_export_id: opts.previous_export_id || null,
      created_at: created, snapshot_at: snapAt, snapshot_mode: snapshotMode ? "snapshot" : "final", pending: snapshotMode ? opts.snapshot.pending || [] : [],
      app_version: env.app_version, build: env.build, git_commit: env.git_commit, git_commit_reason: env.git_commit_reason,
      capture_profile: caps.length === 1 ? caps[0] : caps.length ? "mixed" : "none", export_profile: profile, source_kind: sourceKind, completeness,
      completeness_reasons: [...new Set(perRunSummary.flatMap((x) => x.q.reasons)), ...(opts.legacy || []).length ? ["записи истории до журнала аудита (legacy_partial)"] : [],
        ...exportErrors.map((e) => e.message), ...snapshotMode ? ["промежуточный снимок"] : []],
      replayability: Object.fromEntries(perRunSummary.map((x) => [x.r.meta.run_id, x.runJson.replayability])),
      limitations, scope: opts.scope || null, runs: ids, batches: (opts.batches || []).map((b) => b.batch_id), legacy: (opts.legacy || []).map((h) => h.id),
      counts: meta.counts, signature: "unsigned", signature_note: "подпись доверенного сервера не формируется; SHA-256 — для обнаружения изменений",
      files: list };
    const manifestBytes = bytesOf(json(manifest));
    const ts = String(created).replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").replace("T", "_");
    const name = `TRTS_Audit_${ts}_${String(env.build || "nobuild").slice(0, 8)}_${exportId.slice(1, 9)}.zip`;
    return { name, export_id: exportId, manifest, manifestBytes, files, profile, completeness, snapshot_at: snapAt,
      size: list.reduce((s, f) => s + f.bytes, 0) + manifestBytes.length };
  }

  // ---------- тексты для человека ----------
  function readme(meta, opts, rows) {
    const L = [];
    L.push("# Архив для независимого аудита TRTS", "");
    L.push(`Формат ${SCHEMA_VERSION} · выгрузка ${meta.export_id}${meta.previous_export_id ? ` (предыдущая: ${meta.previous_export_id})` : ""} · снимок ${meta.snapshot_at}`);
    L.push(`Профиль: ${meta.profile === "external" ? "«Для внешнего аудита» (обезличено)" : "«Полный внутренний»"} · полнота архива: **${meta.completeness}** · источник: ${meta.source_kind}`, "");
    L.push("## Что внутри", "",
      "| Путь | Содержимое |", "|---|---|",
      "| 01_SUMMARY_RU.md | Читаемое резюме: итог, маршрут, расхождения, ошибки, ссылки на доказательства |",
      "| manifest.json | Паспорт выгрузки и SHA-256 каждого файла (кроме самого manifest.json) |",
      "| index.csv | Строка на каждую позицию, включая неуспешные (Excel: UTF-8, разделитель «;») |",
      "| environment.json | Версия программы, сборка, ревизия кода, сервер, справочники по запускам |",
      "| coverage.json | Какие этапы и критерии ожидались и выполнены; выдачи по каналам; воспроизводимость |",
      "| conflicts.jsonl | Расхождения (типы INPUT_TRANSCRIPT … TRACE_GAP) с левой и правой ссылкой |",
      "| errors.jsonl | Ошибки, тайм-ауты, отмены, прерывания, сбои записи журнала |",
      "| redactions.json | Что исключено или обезличено и как это влияет на проверку |",
      "| runs/{run_id}/ | Журнал запуска: run.json, events.jsonl, sources/, ai/, facts, edits, calculations, checks, registry/, revisions/, outputs/ |",
      "| blobs/ | Вложения по SHA-256 (если сохранены и разрешены профилем) |",
      "| resources/ | Справочники и шаблоны запросов ИИ — как при выгрузке, с хешами |",
      "| schemas/ | JSON Schema записей, таблица статусов, совместимость |",
      "| replay/ | План автономного повтора: вход анализатора и ожидаемые значения по ревизиям |", "");
    L.push("## Как найти нужную позицию", "", "1. Откройте index.csv: строка на запуск (run_id) или позицию пакета; одинаковые имена различаются run_id и хешем входа.",
      "2. Перейдите в runs/{run_id}/run.json: маршрут (actual_route), ревизии (revisions), качество записи (archive_quality).",
      "3. Хронология — events.jsonl; расчёт по веществу — calculations.jsonl; критерии — checks.jsonl (в т.ч. успешные и не выполненные).",
      "4. Обращения к ИИ — ai/Q*/: call.json, A*/request.json (тело как ушло), A*/response.json, adoption.json, result.json.", "");
    L.push("## Статусы", "", "- Обработка: queued, running, succeeded, partial, failed, cancelled, interrupted.",
      "- Этап: completed, failed, pending, skipped_by_user, not_applicable, not_requested, unavailable, fallback, discarded_stale.",
      "- Критерий: pass, fail, unknown (ручной пункт), not_run, not_applicable; исходный статус программы — app_status (таблица — schemas/status_map.json).",
      "- Итог программы (verdict), готовность к печати (readiness) и разрешение на печать (permission: not_implemented) — разные оси.",
      "- Качество архива: complete, partial, legacy_partial, invalid.", "");
    L.push("## Ограничения", "", ...meta.limitations.map((x) => `- ${x}`), "");
    L.push("## Проверка целостности", "", "`python3 tools/verify_audit.py <архив.zip>` — проверяет состав, SHA-256, JSON/JSONL, ссылки, перечни статусов и отсутствие секретов.",
      "`node tools/audit_replay.js <архив.zip>` — повторяет расчёт по сохранённым входам без сети и платных запросов и называет первый расходящийся этап.", "");
    L.push(`Позиций в индексе: ${rows.length}.`);
    return L.join("\n") + "\n";
  }
  // режимы, которые программа умеет записывать (requested_mode): в отчёте за период видно и те, что не встречались
  const MODES_RU = { ai: "фото/текст через ИИ", server: "фото — ИИ на сервере", rules: "текст без ИИ", manual: "ручная правка анкеты",
    package_ai: "анкета по фото упаковки", ai_saved: "повтор по сохранённому ответу ИИ", ai_all: "пакет: всё через ИИ" };
  /** Отчёт за период (A30): знаменатели, товары и повторы, реальные и тестовые запуски и вызовы ИИ раздельно, режимы без наблюдений. */
  function periodReport(list) {
    const md = (s) => String(s ?? "").replace(/[|\n\r]/g, " ").replace(/</g, "‹");
    const N = list.length, L = ["## Отчёт за период", ""], cnt = (arr) => arr.reduce((o, k) => ((o[k] = (o[k] || 0) + 1), o), {});
    const kind = (x) => x.r.meta.source_kind || "real", isTest = (x) => kind(x) !== "real";
    const real = list.filter((x) => !isTest(x)), test = list.filter(isTest);
    L.push(`Запусков: **${N}** — реальных ${real.length}, тестовых и синтетических ${test.length}${test.length ? ` (${Object.entries(cnt(test.map(kind))).map(([k, v]) => `${k}: ${v}`).join(", ")})` : ""}. ` +
      "Тестовые запуски считаются отдельно и в доли реальных не входят.", "");
    for (const [title, grp] of [["Реальные", real], ["Тестовые", test]]) {
      if (!grp.length) continue;
      const n = grp.length, prod = new Set(grp.map((x) => x.r.meta.product_id).filter(Boolean)), revs = cnt(grp.map((x) => x.r.meta.product_revision_id || x.r.meta.input_set_hash || x.r.meta.run_id));
      const repeats = Object.values(revs).reduce((a, v) => a + (v > 1 ? v - 1 : 0), 0);
      const st = cnt(grp.map((x) => x.r.meta.run_status)), calls = grp.flatMap((x) => x.calls), att = calls.reduce((a, c) => a + c.attempts.length, 0);
      const withRep = grp.filter((x) => x.rep), verdicts = cnt(withRep.map((x) => x.rep.verdict || "—"));
      L.push(`### ${title} запуски (знаменатель ${n})`, "");
      L.push(`- Товаров (разных product_id): ${prod.size}; редакций состава: ${Object.keys(revs).length}; повторных проверок той же редакции: ${repeats}.`);
      L.push(`- Статусы обработки: ${["succeeded", "partial", "failed", "cancelled", "interrupted", "running", "queued"].map((k) => `${k} ${st[k] || 0} из ${n}`).join(", ")}.`);
      L.push(`- Итог программы есть у ${withRep.length} из ${n}${withRep.length ? ": " + Object.entries(verdicts).map(([k, v]) => `«${md(k)}» ${v}`).join(", ") : ""}.`);
      L.push(`- Обращения к ИИ: ${calls.length} (попыток ${att}) в ${grp.filter((x) => x.calls.length).length} из ${n} запусков${title === "Тестовые" ? " — ответы тестовые, в расход и качество реальной работы ИИ не входят" : ""}.`);
      const modes = cnt(grp.map((x) => x.r.meta.requested_mode || "не записан"));
      const all = [...Object.keys(MODES_RU), ...Object.keys(modes).filter((k) => !(k in MODES_RU))];
      L.push(`- Режимы: ${all.map((k) => `${MODES_RU[k] || k} (${k}) — ${modes[k] ? `${modes[k]} из ${n}` : "нет наблюдений"}`).join("; ")}.`, "");
    }
    return L;
  }
  function summary(meta, opts, list, conflicts, errors, rows, redactions) {
    const L = [], md = (s) => String(s ?? "").replace(/[|\n\r]/g, " ").replace(/</g, "‹");
    L.push("# Сводка проверки для аудита", "");
    L.push(`Выгрузка ${meta.export_id} · снимок ${meta.snapshot_at} · полнота **${meta.completeness}** · запусков ${list.length}${meta.counts.legacy ? `, старых записей истории ${meta.counts.legacy}` : ""}`, "");
    const scopeKind = { single: "одна проверка с прежними редакциями", batch: "пакетная проверка", error: "ошибка проверки", history: "записи истории" };
    if (opts.scope && (opts.scope.title || scopeKind[opts.scope.kind]))
      L.push(`Охват: ${md(opts.scope.title || scopeKind[opts.scope.kind])}${opts.scope.period ? ` (период ${opts.scope.period.from} — ${opts.scope.period.to})` : ""}`, "");
    if (list.length > 1 || (opts.batches || []).length) {
      L.push("## Позиции", "", "| № | Продукт | Запуск | Статус | Итог | Крит./замеч. | Печать | Реестр | ИИ | Расхожд. | Архив |", "|---|---|---|---|---|---|---|---|---|---|---|");
      rows.forEach((r, i) => L.push(`| ${i + 1} | ${md(r.name || r.note || "—")} | ${r.run_id || "—"} | ${r.run_status} | ${md(r.verdict || "—")} | ${r.critical}/${r.warning} | ${r.print_status || "—"} | ${r.registry || "—"} | ${r.ai_calls} | ${r.conflicts} | ${r.archive_quality} |`));
      L.push("");
      const calls = list.flatMap((x) => x.calls);
      const byModel = {};
      for (const c of calls) for (const a of c.attempts) { const k = `${a.model || c.model_requested || "?"}`; const o = byModel[k] ||= { attempts: 0, ok: 0, retries: 0, truncated: 0, cost: 0, costKnown: 0 };
        o.attempts++; if (a.http_status >= 200 && a.http_status < 300) o.ok++; if (a.finish_reason === "length") o.truncated++; if (a.usage && a.usage.cost != null) { o.cost += a.usage.cost; o.costKnown++; } }
      for (const c of calls) if (c.attempts.length > 1) { const k = `${c.attempts[0].model || c.model_requested || "?"}`; if (byModel[k]) byModel[k].retries += c.attempts.length - 1; }
      if (calls.length) {
        L.push("### Обращения к моделям", "", "| Модель | Попыток | Успешных | Повторов | Обрывов (length) | Расход, USD |", "|---|---|---|---|---|---|");
        for (const [k, o] of Object.entries(byModel)) L.push(`| ${md(k)} | ${o.attempts} | ${o.ok} | ${o.retries} | ${o.truncated} | ${o.costKnown ? `${o.cost.toFixed(4)} (известен у ${o.costKnown} из ${o.attempts})` : "неизвестен (null)"} |`);
        L.push("", "Общая «точность ИИ» не вычисляется: независимой экспертной разметки (expert_review.jsonl) в архиве нет.", "");
      }
    }
    if (list.length > 1 || (opts.scope && opts.scope.period)) L.push(...periodReport(list));
    for (const x of list) {
      const m = x.r.meta, rep = x.rep;
      L.push(`## Запуск ${m.run_id}`, "");
      L.push(`- Продукт: ${md(productName(rep) || "название не записано в ревизии")} · товар ${m.product_id} · редакция ${m.product_revision_id || "—"}`);
      const inputs = (x.r.streams.inputs || []).map((i) => i.kind === "file" ? `файл (${i.detected_type || i.declared_type || "?"}, ${i.bytes} Б, ${i.stored ? "байты сохранены" : "только SHA-256"})` : `текст (${i.chars} симв., ${i.origin})`);
      L.push(`- Вход: ${inputs.join("; ") || "не записан"}`);
      L.push(`- Режим: ${m.requested_mode || "—"}; фактический маршрут: ${(m.actual_route || []).map((s) => ROUTE_RU[s] || s).join(" → ") || "—"}`);
      L.push(`- Статус обработки: ${m.run_status}${m.reason_code ? ` (${m.reason_code})` : ""}; ревизия ${m.revision_id || "—"}${x.last && x.last.provisional ? " (предварительная: ждём " + (x.last.pending || []).join(", ") + ")" : ""}`);
      if (rep) L.push(`- Итог программы: **${md(rep.verdict)}** — критичных ${rep.counts.critical || 0}, замечаний ${rep.counts.warning || 0}, справочных ${rep.counts.info || 0}`);
      if (x.reg) L.push(`- Реестр СГР: сеть ${x.reg.network}, поиск ${x.reg.search}${x.reg.number ? `, номер ${md(x.reg.number)}` : ""}${x.reg.document && x.reg.document.status ? `, статус документа «${md(x.reg.document.status)}»` : ""}${x.reg.scope ? `, сверка этикетки ${x.reg.scope.partial ? "частичная" : "полная"}` : ""}`);
      L.push(`- Критерии ревизии: прошли ${x.byStatus.pass}, нарушены ${x.byStatus.fail}, ручные/неизвестно ${x.byStatus.unknown}, не выполнялись ${x.byStatus.not_run}, неприменимы ${x.byStatus.not_applicable} (checks.jsonl)`);
      if (x.rd) L.push(`- Готовность к печати: ${x.rd.ready ? "готово" : "не готово"}${x.rd.status ? ` (${x.rd.status})` : ""}${x.rd.left != null ? `, осталось ${x.rd.left}` : ""}. Разрешение на печать программой не выдаётся (not_implemented).`);
      L.push(`- Архив по запуску: ${x.q.quality}${x.q.reasons.length ? " — " + x.q.reasons.map(md).join("; ") : ""}; воспроизведение: ${x.runJson.replayability}`);
      for (const c of x.calls) L.push(`- ИИ ${c.call_id} (${PURPOSE_RU[c.purpose] || c.purpose}): попыток ${c.attempts.length}, HTTP ${c.attempts.map((a) => a.http_status ?? "сбой").join(", ")}, итог ${c.result ? c.result.status : "нет"} — runs/${m.run_id}/${c.dir}/`);
      const mine = conflicts.filter((c) => (c.run_ids || []).includes(m.run_id));
      if (mine.length) {
        L.push("", "Расхождения (первое по ходу проверки — сверху):");
        for (const c of mine.slice(0, 20)) L.push(`- ${c.type} [${c.status}] на этапе ${c.stage_first_seen || "—"}: ${md(c.context || "")} — ${c.left_ref || c.source_ref || ""}`);
        if (mine.length > 20) L.push(`- … ещё ${mine.length - 20} (conflicts.jsonl)`);
      }
      const err = errors.filter((e) => (e.run_ids || []).includes(m.run_id));
      if (err.length) { L.push("", "Ошибки:"); for (const e of err.slice(0, 10)) L.push(`- ${e.code} (${e.stage || "—"}): ${md(e.message)}`); }
      const firstCalc = (x.r.streams.calculations || [])[0];
      if (firstCalc) L.push("", `Пример пути расчёта: runs/${m.run_id}/calculations.jsonl#${firstCalc.calc_id} — ${md(firstCalc.subject)}: ${md(firstCalc.formula)} → ${firstCalc.result ? `${firstCalc.result.daily_max} ${firstCalc.result.unit}` : "—"}`);
      L.push("");
    }
    if (redactions.length) {
      L.push("## Исключено и обезличено", "");
      for (const r of redactions.slice(0, 30)) L.push(`- ${r.kind}: ${r.ref}${r.field ? ` (${r.field})` : ""} — ${md(r.reason)}${r.count ? `, замен: ${r.count}` : ""}`);
      if (redactions.length > 30) L.push(`- … ещё ${redactions.length - 30} (redactions.json)`);
      L.push("");
    }
    L.push("Подробности и границы аудита — 00_README_RU.md.");
    return L.join("\n") + "\n";
  }

  // ---------- ZIP: детерминированный (порядок, время, сжатие фиксированы) ----------
  function zip(built, zipSync) {
    const d = new Date(built.snapshot_at);
    const ok = !Number.isNaN(d.getTime()) && d.getUTCFullYear() >= 1980;
    // DOS-время fflate берётся из локальных полей Date: собираем дату из полей UTC — архив не зависит от часового пояса
    const mtime = ok ? new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()) : new Date(1980, 0, 1);
    const entries = { "manifest.json": [built.manifestBytes, { mtime, level: 6 }] };
    for (const [p, f] of [...built.files.entries()].sort((a, b) => a[0].localeCompare(b[0]))) entries[p] = [f.bytes, { mtime, level: /^image\/|zip|pdf|octet/.test(f.media_type) ? 0 : 6 }];
    return zipSync(entries, {});
  }
  /** Проверка собранного: распаковать, сверить SHA-256 с manifest, разобрать JSON/JSONL, разрешить ссылки (кроме перечисленных в redactions). */
  function check(entries) {
    const out = { ok: true, problems: [], files: 0 };
    const bad = (path, why) => { out.ok = false; out.problems.push({ path, reason: why }); };
    const dec = new TextDecoder();
    const man = entries["manifest.json"];
    if (!man) { bad("manifest.json", "нет файла"); return out; }
    let m; try { m = JSON.parse(dec.decode(man)); } catch (e) { bad("manifest.json", `не JSON: ${e.message}`); return out; }
    const listed = new Set(m.files.map((f) => f.path));
    for (const f of m.files) {
      const b = entries[f.path];
      if (!b) { bad(f.path, "указан в manifest, но отсутствует"); continue; }
      out.files++;
      if (b.length !== f.bytes) bad(f.path, `размер ${b.length} ≠ ${f.bytes}`);
      if (A.sha256(b) !== f.sha256) bad(f.path, "SHA-256 не совпадает с manifest");
    }
    for (const p of Object.keys(entries)) if (p !== "manifest.json" && !listed.has(p)) bad(p, "файл не указан в manifest");
    const red = (() => { try { return JSON.parse(dec.decode(entries["redactions.json"])).items.map((x) => x.ref); } catch { return []; } })();
    const exists = (p) => p in entries || red.includes(p);
    const parsed = {};
    for (const p of Object.keys(entries)) {
      if (/\.json$/.test(p)) { try { parsed[p] = JSON.parse(dec.decode(entries[p])); } catch (e) { bad(p, `не JSON: ${e.message}`); } }
      else if (/\.jsonl$/.test(p)) {
        const lines = dec.decode(entries[p]).split("\n").filter(Boolean);
        try { parsed[p] = lines.map((l) => JSON.parse(l)); } catch (e) { bad(p, `строка JSONL не разбирается: ${e.message}`); }
      }
    }
    const refRe = /^(?:runs|blobs|resources|replay|schemas|legacy|batches)\/[A-Za-z0-9._/-]+(?:#.*)?$/;
    const seenRefs = new Set();
    const scan = (v, from) => {
      if (typeof v === "string") { if (refRe.test(v)) seenRefs.add(v + "\u0000" + from); }
      else if (Array.isArray(v)) v.forEach((x) => scan(x, from));
      else if (v && typeof v === "object") for (const x of Object.values(v)) scan(x, from);
    };
    for (const [p, v] of Object.entries(parsed)) if (p !== "manifest.json") scan(v, p);
    for (const key of seenRefs) {
      const [ref, from] = key.split("\u0000");
      const [path, frag] = ref.split("#");
      if (!exists(path)) { bad(from, `ссылка не разрешается: ${ref}`); continue; }
      if (frag == null || !(path in parsed)) continue;
      const doc = parsed[path];
      if (frag.startsWith("/")) {
        let cur = doc;
        for (const part of frag.slice(1).split("/").map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"))) { cur = cur == null ? undefined : cur[part]; }
        if (cur === undefined) bad(from, `JSON Pointer не разрешается: ${ref}`);
      } else if (Array.isArray(doc) && !doc.some((o) => o && Object.entries(o).some(([k, x]) => (k === "id" || /_id$/.test(k)) && x === frag))) bad(from, `запись не найдена: ${ref}`);
    }
    return out;
  }

  const api = { SCHEMA_VERSION, STATUS_AXES, CONFLICT_TYPES, LABEL_STATUS_MAP, build, zip, check, csv, csvCell, pseudonymizer };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.BadAuditExport = api;
})(typeof window !== "undefined" ? window : globalThis);
