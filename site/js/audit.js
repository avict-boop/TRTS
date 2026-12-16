/* Журнал аудита проверки: всё, что программа приняла, отправила, получила, посчитала и показала — по запуску (run).
   ТЗ «Экспорт полной истории проверки для независимого аудита», формат 1.x (см. docs/audit_format.md).

   Запуск — одна проверка одного набора входов: от принятия входа до результата, реестра, сверок ИИ и выгрузок.
   Повторная проверка (из истории, после правки) — новый run_id со ссылкой parent_run_id.
   Журнал пополняется событиями: смена статуса не стирает прежнюю запись; входы и выходы этапов — неизменяемые снимки.
   Хранится в IndexedDB (bad-audit) с первого шага: перезагрузка страницы не стирает сохранённые этапы, незавершённый
   запуск при следующем открытии помечается interrupted. Нет IndexedDB (приватный режим) — в памяти, с пометкой TRACE_GAP.

   Секреты (ключи провайдера, Authorization, пароли, cookie, токены, ключ синхронизации) не записываются никогда:
   заголовки — только из разрешённого списка, строки — через scrub(). Без DOM: работает и в Node (тесты, CLI-сборка). */
(function (root) {
  "use strict";
  const FORMAT = "1.0";
  const MAX_EVENTS = 20000, MAX_LINES = 50000;

  // ---------- SHA-256 (синхронно; для больших файлов в браузере — crypto.subtle) ----------
  const K = new Uint32Array([0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
    0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
    0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb,
    0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f,
    0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);
  const enc = new TextEncoder();
  const bytesOf = (x) => (x instanceof Uint8Array ? x : typeof x === "string" ? enc.encode(x) : x instanceof ArrayBuffer ? new Uint8Array(x)
    : enc.encode(canonical(x)));
  function sha256(input) {
    const m = bytesOf(input), l = m.length, n = ((l + 9 + 63) >> 6) << 6, b = new Uint8Array(n);
    b.set(m); b[l] = 0x80;
    const dv = new DataView(b.buffer);
    dv.setUint32(n - 8, Math.floor(l / 0x20000000)); dv.setUint32(n - 4, (l << 3) >>> 0);
    const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
    const W = new Uint32Array(64);
    for (let o = 0; o < n; o += 64) {
      for (let i = 0; i < 16; i++) W[i] = dv.getUint32(o + i * 4);
      for (let i = 16; i < 64; i++) {
        const a = W[i - 15], c = W[i - 2];
        const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
        const s1 = ((c >>> 17) | (c << 15)) ^ ((c >>> 19) | (c << 13)) ^ (c >>> 10);
        W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
      }
      let [a, bb, c, d, e, f, g, h] = H;
      for (let i = 0; i < 64; i++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const t1 = (h + S1 + ((e & f) ^ (~e & g)) + K[i] + W[i]) >>> 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const t2 = (S0 + ((a & bb) ^ (a & c) ^ (bb & c))) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = bb; bb = a; a = (t1 + t2) >>> 0;
      }
      H[0] += a; H[1] += bb; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
    }
    return [...H].map((x) => x.toString(16).padStart(8, "0")).join("");
  }

  // ---------- JSON: без NaN/Infinity, ключи по порядку вставки; canonical — с сортировкой ключей (для хешей) ----------
  function clean(v, seen = new WeakSet()) {
    if (v == null) return v === undefined ? undefined : null;
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    if (typeof v === "string" || typeof v === "boolean") return v;
    if (typeof v === "bigint") return String(v);
    if (typeof v === "function" || typeof v === "symbol") return undefined;
    if (v instanceof Date) return v.toISOString();
    if (v instanceof Uint8Array || v instanceof ArrayBuffer) return { $bytes: (v.byteLength ?? v.length) };
    if (typeof v === "object") {
      if (seen.has(v)) return "[cycle]";
      seen.add(v);
      let out;
      if (Array.isArray(v)) out = v.map((x) => { const c = clean(x, seen); return c === undefined ? null : c; });
      else {
        out = {};
        for (const [k, x] of Object.entries(v)) { const c = clean(x, seen); if (c !== undefined) out[k] = c; }
      }
      seen.delete(v);
      return out;
    }
    return String(v);
  }
  const json = (v) => JSON.stringify(clean(v));
  function canonical(v) {
    const c = clean(v);
    const walk = (x) => (Array.isArray(x) ? x.map(walk) : x && typeof x === "object"
      ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, walk(x[k])])) : x);
    return JSON.stringify(walk(c));
  }

  // ---------- секреты: никогда не записываются ----------
  const SECRET_KEYS = /^(authorization|proxy-authorization|cookie|set-cookie|password|passwd|pass|api[_-]?key|apikey|x-api-key|token|access[_-]?token|refresh[_-]?token|secret|client[_-]?secret|sync[_-]?key|synckey|private[_-]?key|session|sid)$/i;
  const SECRET_RES = [
    ["openrouter_key", /\bsk-or-(?:v\d-)?[A-Za-z0-9_-]{16,}/g],
    ["api_key", /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/g],
    ["github_token", /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g],
    ["aws_key", /\bAKIA[0-9A-Z]{16}\b/g],
    ["bearer", /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi],
    ["private_key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g],
    ["sync_link", /#sync=[A-Za-z0-9_-]{16,}/g],
    ["url_secret", /([?&](?:key|token|access_token|api_key|apikey|password|sig|signature|auth)=)[^&#\s"']+/gi],
    ["cookie_header", /\b(?:cookie|set-cookie):\s*[^\n\r]+/gi],
    ["password_field", /\b(password|пароль)\s*[:=]\s*\S+/gi],
  ];
  /** Строка без секретов → { text, hits: {вид: число} }. */
  function scrubText(s, hits = {}) {
    let t = String(s);
    for (const [kind, re] of SECRET_RES) {
      t = t.replace(re, (m, p1) => { hits[kind] = (hits[kind] || 0) + 1; return kind === "url_secret" ? `${p1}[REDACTED]` : kind === "password_field" ? `${p1}: [REDACTED]` : `[REDACTED:${kind}]`; });
    }
    return t;
  }
  /** Объект без секретов (ключи-секреты — значение заменено; строки — через scrubText). */
  function scrub(v, hits = {}) {
    if (typeof v === "string") return scrubText(v, hits);
    if (Array.isArray(v)) return v.map((x) => scrub(x, hits));
    if (v && typeof v === "object" && !(v instanceof Uint8Array)) {
      const out = {};
      for (const [k, x] of Object.entries(v)) {
        if (SECRET_KEYS.test(k) && x != null && x !== "") { hits.secret_field = (hits.secret_field || 0) + 1; out[k] = "[REDACTED]"; }
        else out[k] = scrub(x, hits);
      }
      return out;
    }
    return v;
  }
  // заголовки запроса к ИИ — только безопасные
  const HEADER_ALLOW = new Set(["content-type", "x-title", "http-referer", "accept"]);
  const safeHeaders = (h) => Object.fromEntries(Object.entries(h || {}).filter(([k]) => HEADER_ALLOW.has(k.toLowerCase()))
    .map(([k, v]) => [k, k.toLowerCase() === "http-referer" ? String(v).replace(/[?#].*$/, "") : v]));

  // ---------- data: URL → байты ----------
  function dataUrlBytes(u) {
    const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(u || "");
    if (!m) return null;
    const mt = m[1] || "application/octet-stream";
    if (!m[2]) return { media_type: mt, bytes: enc.encode(decodeURIComponent(m[3])) };
    const bin = typeof atob === "function" ? atob(m[3]) : Buffer.from(m[3], "base64").toString("binary");
    const b = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
    return { media_type: mt, bytes: b };
  }
  const EXT = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/heic": "heic", "application/pdf": "pdf",
    "text/plain": "txt", "application/json": "json", "text/markdown": "md",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx", "application/zip": "zip" };

  // ---------- хранилище ----------
  function memoryStore() {
    const runs = new Map(), ops = [], blobs = new Map();
    return {
      kind: "memory", durable: false,
      async putRun(m) { runs.set(m.run_id, JSON.parse(json(m))); },
      async addOps(list) { for (const o of list) ops.push(o); },
      async putBlob(b) { const old = blobs.get(b.sha256); blobs.set(b.sha256, old ? { ...old, runs: [...new Set([...old.runs, ...b.runs])], last_used: b.last_used } : b); },
      async getRun(id) { return runs.get(id) || null; },
      async listRuns() { return [...runs.values()]; },
      async getOps(id) { return ops.filter((o) => o.run_id === id); },
      async getBlob(sha) { return blobs.get(sha) || null; },
      async deleteRun(id) { runs.delete(id); for (let i = ops.length - 1; i >= 0; i--) if (ops[i].run_id === id) ops.splice(i, 1); },
      async listBlobs() { return [...blobs.values()]; },
      async deleteBlob(sha) { blobs.delete(sha); },
    };
  }
  function idbStore(name = "bad-audit") {
    let dbp = null;
    const open = () => (dbp ||= new Promise((res, rej) => {
      const r = indexedDB.open(name, 1);
      r.onupgradeneeded = () => {
        const db = r.result;
        if (!db.objectStoreNames.contains("runs")) db.createObjectStore("runs", { keyPath: "run_id" });
        if (!db.objectStoreNames.contains("ops")) db.createObjectStore("ops", { autoIncrement: true }).createIndex("run", "run_id");
        if (!db.objectStoreNames.contains("blobs")) db.createObjectStore("blobs", { keyPath: "sha256" });
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
      r.onblocked = () => rej(new Error("IndexedDB занята другой вкладкой"));
    }));
    const tx = async (stores, mode, fn) => {
      const db = await open();
      return new Promise((res, rej) => {
        const t = db.transaction(stores, mode); let out;
        Promise.resolve(fn(t)).then((v) => { out = v; });
        t.oncomplete = () => res(out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error || new Error("транзакция прервана"));
      });
    };
    const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    return {
      kind: "indexeddb", durable: true,
      putRun: (m) => tx(["runs"], "readwrite", (t) => { t.objectStore("runs").put(JSON.parse(json(m))); }),
      addOps: (list) => tx(["ops"], "readwrite", (t) => { const s = t.objectStore("ops"); for (const o of list) s.add(o); }),
      putBlob: (b) => tx(["blobs"], "readwrite", async (t) => {
        const s = t.objectStore("blobs"), old = await req(s.get(b.sha256));
        s.put(old ? { ...old, runs: [...new Set([...(old.runs || []), ...b.runs])], last_used: b.last_used, bytes: old.bytes || b.bytes } : b);
      }),
      getRun: (id) => tx(["runs"], "readonly", (t) => req(t.objectStore("runs").get(id))),
      listRuns: () => tx(["runs"], "readonly", (t) => req(t.objectStore("runs").getAll())),
      getOps: (id) => tx(["ops"], "readonly", (t) => req(t.objectStore("ops").index("run").getAll(id))),
      getBlob: (sha) => tx(["blobs"], "readonly", (t) => req(t.objectStore("blobs").get(sha))),
      deleteRun: (id) => tx(["runs", "ops"], "readwrite", async (t) => {
        t.objectStore("runs").delete(id);
        const keys = await req(t.objectStore("ops").index("run").getAllKeys(id));
        for (const k of keys) t.objectStore("ops").delete(k);
      }),
      listBlobs: () => tx(["blobs"], "readonly", (t) => req(t.objectStore("blobs").getAll())),
      deleteBlob: (sha) => tx(["blobs"], "readwrite", (t) => { t.objectStore("blobs").delete(sha); }),
    };
  }

  // ---------- регистратор ----------
  /** opts: { storage: "idb"|"memory"|объект, now(), mono(), random(), app: {version, build}, capture: "basic"|"full",
      retentionDays, fullRetentionDays, owner } */
  function create(opts = {}) {
    let store = opts.storage && typeof opts.storage === "object" ? opts.storage
      : opts.storage === "memory" || typeof indexedDB === "undefined" ? memoryStore() : idbStore(opts.dbName);
    const storageGap = [];                             // TRACE_GAP: хранилище недоступно, запись только в памяти
    if (!(opts.storage && typeof opts.storage === "object") && opts.storage !== "memory" && typeof indexedDB === "undefined")
      storageGap.push({ reason_code: "storage_unavailable", message: "IndexedDB недоступна — журнал хранится только до закрытия страницы" });
    const now = opts.now || (() => new Date());
    const mono = opts.mono || (() => (typeof performance !== "undefined" ? performance.now() : Date.now()));
    const rnd = opts.random || (() => Math.random());
    const owner = opts.owner || "page-" + Math.floor(rnd() * 1e12).toString(36);
    const cfg = { capture: opts.capture || "basic", retentionDays: opts.retentionDays || 30, fullRetentionDays: opts.fullRetentionDays || 7 };
    const app = opts.app || {};
    const iso = () => now().toISOString();
    const offset = () => { const m = -now().getTimezoneOffset(); const s = m >= 0 ? "+" : "-", a = Math.abs(m); return `${s}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`; };
    const uid = (p) => `${p}${now().getTime().toString(36)}${Math.floor(rnd() * 36 ** 6).toString(36).padStart(6, "0")}`;
    const live = new Map();                            // run_id → Run (в памяти этой страницы)
    // подписчики: start (запуск начат), settle (запуск завершён или получил новую ревизию после завершения) — для автокопирования
    const listeners = [];
    const notify = (type, id, meta) => { for (const fn of listeners) { try { fn(type, id, meta); } catch { /* подписчик не ломает запись */ } } };
    let queue = [], flushing = null, flushTimer = 0;
    const failures = [];                               // ошибки записи журнала — отдельно от ошибок проверки

    async function flush() {
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = 0; }
      if (flushing) await flushing;
      if (!queue.length) return;
      const batch = queue; queue = [];
      flushing = (async () => {
        const runs = new Map(), ops = [], blobs = [];
        for (const q of batch) {
          if (q.t === "run") runs.set(q.m.run_id, q.m);
          else if (q.t === "blob") blobs.push(q.b);
          else ops.push(q.o);
        }
        try {
          if (ops.length) await store.addOps(ops);
          for (const b of blobs) await store.putBlob(b);
          for (const m of runs.values()) await store.putRun(m);
        } catch (e) {
          failures.push({ at: iso(), message: String(e && e.message || e), ops: ops.length });
          const hit = new Set([...runs.keys(), ...ops.map((o) => o.run_id), ...blobs.flatMap((b) => b.runs || [])]);
          for (const id of hit) { const r = live.get(id); if (r) r._gap("storage_write_failed", `запись журнала не удалась: ${e && e.message || e}`, ops.filter((o) => o.run_id === id).length); }
        }
      })();
      await flushing; flushing = null;
    }
    const schedule = () => { if (!flushTimer) flushTimer = setTimeout(() => { flushTimer = 0; flush(); }, 60); };
    const push = (q) => { queue.push(q); schedule(); };

    class Call {
      constructor(run, meta) {
        this.run = run; this.id = `Q${++run.nCall}`; this.meta = meta; this.n = 0; this.dir = `ai/${this.id}`;
        run.put(`${this.dir}/call.json`, { call_id: this.id, run_id: run.id, started_at: iso(), ...meta });
        this.ev = run.span("ai_call", { request_id: this.id, component: meta.component || "openrouter", version: meta.template_version || null, reason_code: meta.purpose });
      }
      /** Попытка: тело запроса (как ушло) → { id, done(resp), fail(err) }. Картинки — в хранилище по SHA-256, не base64 в каждой записи. */
      attempt(body, meta = {}) {
        const run = this.run, id = `A${++this.n}`, dir = `${this.dir}/${id}`;
        const images = [];
        const b = clean(body);
        for (const m of (b && b.messages) || []) for (const part of Array.isArray(m.content) ? m.content : []) {
          if (part && part.type === "image_url" && part.image_url && /^data:/.test(part.image_url.url || "")) {
            const d = dataUrlBytes(part.image_url.url);
            const ref = run.blob(d.bytes, { media_type: d.media_type, purpose: "ai_input_image", sensitivity: "original_image" });
            images.push(ref.sha256);
            part.image_url = { url: `blob:sha256:${ref.sha256}`, media_type: d.media_type, bytes: d.bytes.length, blob_ref: ref.ref,
              reconstruct: `data:${d.media_type};base64,<base64 байтов ${ref.ref}>` };
          }
        }
        run.put(`${dir}/request.json`, { call_id: this.id, attempt_id: id, request_id: this.id, sent_at: iso(), reason: meta.reason || "initial",
          observation: meta.observation || this.meta.observation || "client_only", route: this.meta.route || null,
          headers: safeHeaders(meta.headers), body: b, images, max_tokens: b && b.max_tokens != null ? b.max_tokens : null,
          max_tokens_note: b && b.max_tokens != null ? "предел модели из списка OpenRouter" : "max_tokens не передан — предел модели", ...(meta.extra || {}) },
          { purpose: "ai_request", sensitivity: "label_content" });
        const t0 = mono();
        run.checkpoint();
        const att = {
          id,
          done: (r) => {
            const data = r.data || null, ch = data && data.choices && data.choices[0];
            const u = (data && data.usage) || {};
            const raw = typeof r.text === "string" ? r.text : null;
            const full = cfg.capture === "full";
            run.put(`${dir}/response.json`, { call_id: this.id, attempt_id: id, request_id: this.id, received_at: iso(), http_status: r.status ?? null,
              duration_ms: Math.round(mono() - t0), duration_basis: "device_wait",
              // сколько отвечала модель по часам сервера; паузы ожидания на устройстве (свёрнутое приложение, нет связи)
              model_ms: (r.timing && r.timing.server && Number.isFinite(r.timing.server.upstream_ms)) ? r.timing.server.upstream_ms : null,
              server_timing: (r.timing && r.timing.server) || null, client_wait: (r.timing && r.timing.client) || null,
              provider_request_id: data && data.id || null, model: data && data.model || null,
              provider: data && data.provider || null, finish_reason: ch && ch.finish_reason || null, refusal: ch && ch.message && ch.message.refusal || null,
              error: data && data.error ? data.error : (r.status >= 400 ? { http: r.status } : null),
              usage: { prompt_tokens: u.prompt_tokens ?? null, completion_tokens: u.completion_tokens ?? null,
                cached_tokens: (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) ?? null,
                cost: u.cost ?? null, currency: u.cost != null ? "USD" : null, cost_source: u.cost != null ? "provider_usage" : null },
              content: ch && ch.message && typeof ch.message.content === "string" ? (full ? ch.message.content : null) : null,
              content_sha256: ch && ch.message && typeof ch.message.content === "string" ? sha256(ch.message.content) : null,
              content_chars: ch && ch.message && typeof ch.message.content === "string" ? ch.message.content.length : null,
              raw_body: full ? raw : null, raw_body_sha256: raw != null ? sha256(raw) : null, raw_body_bytes: raw != null ? enc.encode(raw).length : null,
              raw_capture: full ? "full" : "excluded_capture_basic", streaming: false },
              { purpose: "ai_response", sensitivity: full ? "raw_model_output" : "metadata" });
            run.ev("ai_attempt", r.status >= 200 && r.status < 300 ? "completed" : "failed", { request_id: this.id, attempt: this.n, attempt_id: id,
              output_refs: [run.ref(`${dir}/response.json`)], reason_code: r.status >= 400 ? `HTTP_${r.status}` : meta.reason || "initial" });
            if (r.status >= 400) run.error({ code: `AI_HTTP_${r.status}`, stage: "ai_call", request_id: this.id, attempt_id: id,
              message: (data && data.error && data.error.message) || `HTTP ${r.status}`, ref: run.ref(`${dir}/response.json`) });
          },
          fail: (e) => {
            run.put(`${dir}/response.json`, { call_id: this.id, attempt_id: id, request_id: this.id, received_at: iso(), http_status: null,
              duration_ms: Math.round(mono() - t0), error: { message: scrubText(String(e && e.message || e)), kind: e && e.name || "Error" },
              usage: { prompt_tokens: null, completion_tokens: null, cost: null, currency: null, cost_source: null }, content: null });
            run.ev("ai_attempt", "failed", { request_id: this.id, attempt: this.n, attempt_id: id, reason_code: "NETWORK" });
            run.error({ code: "AI_NETWORK", stage: "ai_call", request_id: this.id, attempt_id: id, message: String(e && e.message || e) });
          },
        };
        return att;
      }
      /** Этап разбора ответа: unwrap/parse/repair/shape/validate/normalize/map/compare. */
      stage(name, status, detail = {}) { this.run.add("ai_stages", { stage_id: `${this.id}-${name}-${++this.run.nStage}`, call_id: this.id, stage: name, status, ...detail }); }
      /** Что принято, проигнорировано, под сомнением. */
      adoption(obj) { this.run.put(`${this.dir}/adoption.json`, { call_id: this.id, ...obj }); }
      /** Итог вызова: applied | discarded_stale | failed | fallback. */
      end(status, detail = {}) {
        this.run.put(`${this.dir}/result.json`, { call_id: this.id, ended_at: iso(), status, ...detail });
        this.ev.end(status === "applied" ? "completed" : status, { reason_code: detail.reason_code || status });
      }
    }

    class Run {
      constructor(meta, restored) {
        this.id = meta.run_id; this.meta = meta; this.seq = restored ? restored.seq : 0; this.nCall = restored ? restored.nCall : 0;
        this.nRev = restored ? restored.nRev : 0; this.nStage = 0; this.ids = {}; this.files = new Set(); this.lines = 0; this.dropped = 0;
        this.lastEvent = null;
      }
      ref(path) { return `runs/${this.id}/${path}`; }
      _meta(patch) { Object.assign(this.meta, patch, { updated_at: iso(), seq: this.seq, nCall: this.nCall, nRev: this.nRev }); push({ t: "run", m: this.meta }); }
      _op(o) { push({ t: "op", o: { run_id: this.id, at: iso(), ...o } }); }
      _gap(code, message, lost = null) {
        this._op({ op: "line", stream: "trace_gaps", data: { gap_id: `Z${++this.nStage}`, reason_code: code, message, lost } });
      }
      /** Событие журнала (дополняется; прежние не меняются). */
      ev(stage, status, extra = {}) {
        if (this.seq >= MAX_EVENTS) { this.dropped++; if (this.dropped === 1) this._gap("event_limit", `событий больше ${MAX_EVENTS} — дальнейшие не записаны`); return null; }
        const e = { event_id: `E${++this.seq}`, run_id: this.id, seq: this.seq, event_type: extra.event_type || "stage", stage, status,
          started_at: extra.started_at || iso(), ended_at: extra.ended_at || iso(), duration_ms: extra.duration_ms ?? 0,
          actor: extra.actor || "program", component: extra.component || "app", version: extra.version || app.version || null,
          input_refs: extra.input_refs || [], output_refs: extra.output_refs || [], attempt: extra.attempt ?? null, attempt_id: extra.attempt_id || null,
          parent_event_id: extra.parent_event_id || null, request_id: extra.request_id || null, revision_id: extra.revision_id || this.meta.revision_id || null,
          reason_code: extra.reason_code || null, message: extra.message ? scrubText(extra.message) : null };
        if (/failed|cancelled|interrupted/.test(status) && !extra.error_ref && !extra.reason_code) e.reason_code = "UNSPECIFIED";
        if (extra.error_ref) e.error_ref = extra.error_ref;
        this.lastEvent = e.event_id;
        this._op({ op: "event", data: e });
        return e;
      }
      /** Этап с длительностью по монотонным часам: span(stage) → .end(status, extra). */
      span(stage, extra = {}) {
        const t0 = mono(), started = iso(), start = this.ev(stage, "running", { ...extra, event_type: "stage_start" });
        return { event: start, end: (status = "completed", more = {}) => this.ev(stage, status, { ...extra, ...more, event_type: "stage_end",
          started_at: started, duration_ms: Math.round(mono() - t0), parent_event_id: start && start.event_id }) };
      }
      /** Неизменяемый снимок (JSON или текст) по пути внутри запуска. Повтор пути — новая версия с суффиксом. */
      put(path, value, o = {}) {
        let p = path;
        if (this.files.has(p)) { let k = 2; const m = /^(.*?)(\.[a-z]+)?$/.exec(path); while (this.files.has(`${m[1]}.${k}${m[2] || ""}`)) k++; p = `${m[1]}.${k}${m[2] || ""}`; }
        this.files.add(p);
        const text = typeof value === "string" && !/\.json$/.test(p) ? scrubText(value) : null;
        this._op({ op: "file", path: p, media_type: o.media_type || (text != null ? "text/plain" : "application/json"),
          purpose: o.purpose || null, sensitivity: o.sensitivity || "metadata", data: text != null ? text : scrub(clean(value)) });
        return this.ref(p);
      }
      /** Запись JSONL-потока: facts, edits, calculations, checks, errors, conflicts, transforms, history… → ссылка path#id. */
      add(stream, obj) {
        if (++this.lines > MAX_LINES) { if (this.lines === MAX_LINES + 1) this._gap("line_limit", `записей больше ${MAX_LINES} — дальнейшие не записаны`); return null; }
        const key = { facts: "fact_id", edits: "edit_id", calculations: "calc_id", checks: "check_id", errors: "error_id", conflicts: "conflict_id",
          transforms: "transform_id", history: "history_id", registry_requests: "request_id", outputs: "output_id", ai_stages: "stage_id", findings: "finding_id",
          inputs: "input_id", trace_gaps: "gap_id" }[stream] || "id";
        const pre = { facts: "F", edits: "D", calculations: "C", checks: "K", errors: "X", conflicts: "R", transforms: "T", history: "H", outputs: "O", findings: "N",
          inputs: "I", registry_requests: "G", trace_gaps: "Z" }[stream] || "L";
        if (obj[key] == null) { this.ids[stream] = (this.ids[stream] || 0) + 1; obj = { [key]: `${pre}${this.ids[stream]}`, ...obj }; }
        this._op({ op: "line", stream, data: scrub(clean({ run_id: this.id, ...obj })) });
        // отчёт выдан после завершения (PDF, Word, .md, XLSX) — архив изменился: автокопирование отправит новую выгрузку
        if (stream === "outputs" && this.meta.run_status !== "running") notify("settle", this.id, this.meta);
        return `${this.ref(stream + ".jsonl")}#${obj[key]}`;
      }
      /** Байты (фото, PDF, изображение для модели, файл отчёта): хеш всегда, сами байты — только при capture=full. */
      blob(bytes, o = {}) {
        const b = bytesOf(bytes), sha = o.sha256 || sha256(b);
        const ext = EXT[o.media_type] || "bin", keep = cfg.capture === "full" || o.always;
        push({ t: "blob", b: { sha256: sha, size: b.length, media_type: o.media_type || "application/octet-stream", ext, runs: [this.id], last_used: iso(),
          purpose: o.purpose || null, sensitivity: o.sensitivity || "original", bytes: keep ? b : null, excluded: keep ? null : "capture_basic" } });
        return { sha256: sha, size: b.length, ref: `blobs/${sha}.${ext}`, stored: keep };
      }
      error(obj) {
        const r = this.add("errors", { at: iso(), stage: obj.stage || null, code: obj.code || "ERROR", message: scrubText(String(obj.message || "")), ...obj });
        return r;
      }
      conflict(obj) { return this.add("conflicts", { stage_first_seen: obj.stage || null, status: obj.status || "open", ...obj }); }
      /** Ревизия результата: V1 — ядро; далее — реестр, сверки ИИ, правки, экспорт. */
      revision(kind, obj) {
        const id = `V${++this.nRev}`;
        const ref = this.put(`revisions/${id}.json`, { run_id: this.id, revision_id: id, parent_revision_id: this.meta.revision_id || null,
          kind, created_at: iso(), ...obj }, { purpose: "revision" });
        this._meta({ revision_id: id });
        this.ev("revision", "completed", { revision_id: id, output_refs: [ref], reason_code: kind });
        if (this.meta.run_status !== "running") notify("settle", this.id, this.meta);   // поздний реестр, сверка ИИ, правка
        return id;
      }
      route(step) { if (!this.meta.actual_route.includes(step)) this._meta({ actual_route: [...this.meta.actual_route, step] }); }
      set(patch) { this._meta(patch); }
      checkpoint() { return flush(); }
      finish(status = "succeeded", extra = {}) {
        if (this.meta.run_status !== "running" && !extra.force) return;
        this._meta({ run_status: status, ended_at: iso(), ...extra });
        this.ev("run", status === "succeeded" ? "completed" : status, { reason_code: extra.reason_code || status, event_type: "run_end" });
        const done = flush();
        done.then(() => notify("settle", this.id, this.meta), () => notify("settle", this.id, this.meta));
        return done;
      }
      aiCall(meta) { return new Call(this, meta); }
    }

    /** Новый запуск: entry — single|batch|history|api|cli; requested_mode — что выбрал пользователь. */
    function start(o = {}) {
      const id = o.run_id || uid("R");
      const meta = { format: FORMAT, run_id: id, trace_id: o.trace_id || uid("T"), product_id: o.product_id || uid("P"), product_revision_id: null,
        input_set_hash: null, batch_id: o.batch_id || null, item_id: o.item_id || null, item_index: o.item_index ?? null, parent_run_id: o.parent_run_id || null,
        comparison_group_id: o.comparison_group_id || null, entry: o.entry || "single", source_kind: o.source_kind || "real",
        requested_mode: o.requested_mode || null, actual_route: [], created_at: iso(), ended_at: null, run_status: "running", revision_id: null,
        config_hash: o.config_hash || null, tz_offset: offset(), capture_profile: cfg.capture, app_version: app.version || null, build: app.build || null,
        owner, alive_at: iso(), history_id: o.history_id || null, reasons: { ...(o.reasons || {}) }, storage: store.kind,
        null_reasons: { batch_id: o.batch_id ? null : "одиночная проверка", item_id: o.item_id ? null : "одиночная проверка",
          parent_run_id: o.parent_run_id ? null : "первичная проверка этого набора входов", comparison_group_id: o.comparison_group_id ? null : "сравнение способов не запускалось" } };
      const r = new Run(meta);
      live.set(id, r);
      r._meta({});
      r.ev("run", "running", { event_type: "run_start", reason_code: o.entry || "single" });
      for (const g of storageGap) r._gap(g.reason_code, g.message);
      notify("start", id, meta);
      return r;
    }
    const get = (id) => live.get(id) || null;

    /** Запуски прежних страниц, не завершённые при закрытии → interrupted (журнал до обрыва сохраняется). */
    async function recover(staleMs = 45000) {
      const out = [];
      for (const m of await store.listRuns()) {
        if (m.run_status !== "running" || m.owner === owner) continue;
        if (now().getTime() - Date.parse(m.alive_at || m.updated_at || 0) < staleMs) continue;
        const r = new Run(m, m); live.set(m.run_id, r);
        // Счётчики восстанавливаются по журналу: meta.seq пишется не на каждое событие.
        for (const o of await store.getOps(m.run_id)) {
          const d = o.data || {};
          if (o.op === "event" && d.seq > r.seq) r.seq = d.seq;
          else if (o.op === "line") {
            const n = (v) => +(/(\d+)$/.exec(String(v || "")) || [0, 0])[1];
            if (o.stream === "trace_gaps" || o.stream === "ai_stages") r.nStage = Math.max(r.nStage, n(d.gap_id || d.stage_id));
          }
        }
        r.ev("run", "interrupted", { event_type: "run_end", reason_code: "RECOVERED_UNFINISHED", message: "запуск не завершён — страница была закрыта или перезагружена" });
        r._meta({ run_status: "interrupted", ended_at: iso(), recovered_by: owner });
        out.push(m.run_id);
      }
      await flush();
      for (const id of out) notify("settle", id, live.get(id).meta);
      return out;
    }
    /** Отметка «страница жива» для своих незавершённых запусков (чтобы соседняя вкладка не сочла их прерванными). */
    function heartbeat() { for (const r of live.values()) if (r.meta.run_status === "running" && r.meta.owner === owner) r._meta({ alive_at: iso() }); }
    /** Удалить запуски старше срока хранения; байты оригиналов — по своему сроку. */
    async function prune(at = now()) {
      const cut = at.getTime() - cfg.retentionDays * 864e5, cutFull = at.getTime() - cfg.fullRetentionDays * 864e5;
      const gone = [];
      for (const m of await store.listRuns()) if (Date.parse(m.created_at) < cut && m.run_status !== "running") { await store.deleteRun(m.run_id); live.delete(m.run_id); gone.push(m.run_id); }
      const alive = new Set((await store.listRuns()).map((m) => m.run_id));
      for (const b of await store.listBlobs()) {
        if (!(b.runs || []).some((r) => alive.has(r))) await store.deleteBlob(b.sha256);
        else if (b.bytes && Date.parse(b.last_used) < cutFull) await store.putBlob({ ...b, bytes: null, excluded: "expired", runs: [] });
      }
      return gone;
    }
    /** Всё о запуске для выгрузки: meta, события, потоки, файлы, ссылки на байты. */
    async function load(id) {
      await flush();
      const meta = await store.getRun(id);
      if (!meta) return null;
      const ops = await store.getOps(id);
      const events = [], streams = {}, files = [], blobs = new Set();
      for (const o of ops) {
        if (o.op === "event") events.push(o.data);
        else if (o.op === "line") (streams[o.stream] ||= []).push(o.data);
        else if (o.op === "file") files.push({ path: o.path, media_type: o.media_type, purpose: o.purpose, sensitivity: o.sensitivity, data: o.data });
      }
      const scan = (v) => { if (typeof v === "string") { for (const m of v.matchAll(/blobs\/([0-9a-f]{64})\.[a-z0-9]+/g)) blobs.add(m[1]); } else if (v && typeof v === "object") for (const x of Object.values(v)) scan(x); };
      for (const f of files) scan(f.data);
      for (const s of Object.values(streams)) scan(s);
      events.sort((a, b) => a.seq - b.seq);
      return { meta, events, streams, files, blobs: [...blobs] };
    }
    const list = () => flush().then(() => store.listRuns());
    const getBlob = (sha) => store.getBlob(sha);

    return { FORMAT, listen: (fn) => listeners.push(fn), start, get, recover, heartbeat, prune, load, list, getBlob, flush, config: cfg, setCapture(c) { cfg.capture = c === "full" ? "full" : "basic"; },
      setRetention(days, fullDays) { if (days) cfg.retentionDays = days; if (fullDays) cfg.fullRetentionDays = fullDays; },
      storageKind: () => store.kind, failures, owner, iso };
  }

  const api = { FORMAT, create, sha256, canonical, json, clean, scrub, scrubText, safeHeaders, dataUrlBytes, memoryStore, EXT };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.BadAudit = api;
})(typeof window !== "undefined" ? window : globalThis);
