// Cloudflare Worker (deploy/worker/worker.js) без Cloudflare: заглушки KV, кэша и fetch; печатает JSON с результатами.
// Модуль воркера — ESM; грузим его через data: URL, чтобы не зависеть от "type": "module" и версии Node.
const fs = require("fs");
const path = require("path");

const src = fs.readFileSync(path.join(__dirname, "..", "deploy", "worker", "worker.js"), "utf8");
globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
let upstream = 0;
globalThis.fetch = async () => { upstream++; return new Response(JSON.stringify({ elements: [] }), { status: 200 }); };

const kv = () => {
  const m = new Map();
  return {
    get: async (k, type) => (m.has(k) ? (type === "json" ? JSON.parse(m.get(k)) : m.get(k)) : null),
    put: async (k, v) => { m.set(k, typeof v === "string" ? v : v); },
    delete: async (k) => { m.delete(k); },
  };
};
const ID = "a".repeat(64);
const ctx = { waitUntil() {} };
const req = (ip, p = `/sync/${ID}`, init = {}) => new Request(`https://w.example${p}`,
  { ...init, headers: { "CF-Connecting-IP": ip, Origin: "https://avict-boop.github.io", ...(init.headers || {}) } });

(async () => {
  const W = (await import("data:text/javascript;base64," + Buffer.from(src).toString("base64"))).default;
  const out = {};
  // 1) счётчик в памяти: 300 запросов в минуту с адреса проходят, 301-й — 429; другой адрес не затронут
  let env = { SYNC: kv() };
  const codes = [];
  for (let i = 0; i < 301; i++) codes.push((await W.fetch(req("10.0.0.1"), env, ctx)).status);
  out.first300 = [...new Set(codes.slice(0, 300))];
  const r429 = await W.fetch(req("10.0.0.1"), env, ctx);
  out.after = codes[300];
  out.retryAfter = r429.headers.get("Retry-After");
  out.body429 = (await r429.json()).error;
  out.cors429 = r429.headers.get("Access-Control-Allow-Origin");
  out.otherIp = (await W.fetch(req("10.0.0.2"), env, ctx)).status;
  out.options = (await W.fetch(req("10.0.0.1", `/sync/${ID}`, { method: "OPTIONS" }), env, ctx)).status;
  // 2) привязка LIMITER: решает она; если она падает — работает счётчик в памяти
  const calls = [];
  env = { SYNC: kv(), LIMITER: { limit: async ({ key }) => { calls.push(key); return { success: calls.length <= 2 }; } } };
  out.limiter = [];
  for (let i = 0; i < 3; i++) out.limiter.push((await W.fetch(req("10.0.0.3"), env, ctx)).status);
  out.limiterKey = calls[0];
  env = { SYNC: kv(), LIMITER: { limit: async () => { throw new Error("нет связи"); } } };
  out.limiterBroken = (await W.fetch(req("10.0.0.4"), env, ctx)).status;
  // 3) синхронизация и реестр по-прежнему работают
  env = { SYNC: kv() };
  const body = (rev) => JSON.stringify({ rev, data: { iv: "x", ct: "y" } });
  out.put1 = (await W.fetch(req("10.0.0.5", `/sync/${ID}`, { method: "PUT", body: body(0) }), env, ctx)).status;
  out.putConflict = (await W.fetch(req("10.0.0.5", `/sync/${ID}`, { method: "PUT", body: body(0) }), env, ctx)).status;
  out.get = await (await W.fetch(req("10.0.0.5"), env, ctx)).json();
  out.registry = (await W.fetch(req("10.0.0.5", "/registry?field=NUMB_DOC&value=000097.02.24"), env, ctx)).status;
  out.upstream = upstream;
  console.log(JSON.stringify(out));
})().catch((e) => { console.error(e); process.exit(1); });
