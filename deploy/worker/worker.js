// Серверная часть Анализатора БАД для сайта на GitHub Pages (Cloudflare Worker). Тот же контракт, что у
// bad_checker/web/server.py (там — под /api):
//   GET  /registry?field=NUMB_DOC|NAME_PROD&value=…&limit=1..50 → { elements: [...] }  — реестр СГР ЕАЭС
//        (nsi.eaeunion.org отвечает 403 на запросы из браузера с чужого сайта, поэтому — через воркер);
//   GET  /sync/<64 hex>  → { rev, data } | 404       — синхронизация истории: данные зашифрованы
//   PUT  /sync/<64 hex>  { rev, data } → { rev } | 409 { rev, data }   на устройстве, воркер их не читает.
//   GET|PUT|DELETE /sync/<64 hex>/files/<32 hex> — зашифрованные фото к записям истории (до 4 МБ).
// Настройки: ALLOWED_ORIGINS — адреса сайта через запятую; привязка KV-хранилища с именем SYNC;
// необязательно — привязка Rate Limiting с именем LIMITER (общий счётчик Cloudflare, см. README).

const BASE = "https://nsi.eaeunion.org/api/v1/dictionaries/1995/elements";
const FIELDS = new Set(["NUMB_DOC", "NAME_PROD"]);
// Не больше RATE запросов в минуту с одного адреса (ответ 429). С привязкой LIMITER лимит задаётся в ней и считается
// по всей сети Cloudflare; без неё — счётчик в памяти экземпляра воркера (приблизительный, но останавливает перебор).
const RATE = 300, WINDOW_MS = 60_000;
const hits = new Map();
async function overLimit(env, ip) {
  if (env.LIMITER && typeof env.LIMITER.limit === "function") {
    try { return !(await env.LIMITER.limit({ key: ip })).success; } catch { /* привязка не отвечает — считаем сами */ }
  }
  const now = Date.now(), h = hits.get(ip);
  if (!h || now >= h.reset) {
    if (hits.size >= 10_000) for (const [k, v] of hits) if (now >= v.reset) hits.delete(k);
    hits.set(ip, { n: 1, reset: now + WINDOW_MS });
    return false;
  }
  return ++h.n > RATE;
}

const KEEP = ["NUMB_DOC", "STATUS", "DATE_DOC", "NAME_PROD", "OKP_PROD", "DOC_LABEL", "DOC_USEAREA", "DOC_NORM",
  "FIRMMADE_NAME", "FIRMMADE_ADDR", "FIRMMADE_COUNTRY_NAME", "FIRMGET_NAME", "FIRMGET_ADDR", "N_ALFA_NAME", "DOC_GIGHARK"];

export default {
  async fetch(request, env, ctx) {
    const allowed = (env.ALLOWED_ORIGINS || "https://avict-boop.github.io").split(",").map((s) => s.trim());
    const origin = request.headers.get("Origin") || "";
    const cors = { "Access-Control-Allow-Origin": allowed.includes(origin) ? origin : allowed[0], Vary: "Origin" };
    const json = (status, data, extra = {}) => new Response(JSON.stringify(data), {
      status, headers: { "Content-Type": "application/json; charset=utf-8", ...cors, ...extra } });
    if (request.method === "OPTIONS")
      return new Response(null, { headers: { ...cors,
        "Access-Control-Allow-Methods": "GET, PUT, DELETE", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "86400" } });
    if (origin && !allowed.includes(origin)) return json(403, { error: "сайт не разрешён" });
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (await overLimit(env, ip)) return json(429, { error: "слишком много запросов — повторите через минуту" }, { "Retry-After": "60" });

    const u = new URL(request.url);
    const file = /^\/sync\/([0-9a-f]{64})\/files\/([0-9a-f]{32})$/.exec(u.pathname);
    if (file) return fileHandler(request, env, file[1], file[2], json, cors);
    const sync = /^\/sync\/([0-9a-f]{64})$/.exec(u.pathname);
    if (sync) return syncHandler(request, env, sync[1], json);
    if (u.pathname !== "/registry" && u.pathname !== "/") return json(404, { error: "не найдено" });
    if (request.method !== "GET") return json(405, { error: "только GET" });
    const field = u.searchParams.get("field") || "NUMB_DOC";
    const value = (u.searchParams.get("value") || "").replace(/\s+/g, " ").trim();
    const limit = Math.max(1, Math.min(50, parseInt(u.searchParams.get("limit") || "20", 10) || 20));
    if (!FIELDS.has(field)) return json(400, { error: "поиск только по NUMB_DOC или NAME_PROD" });
    if (value.length < 3 || value.length > 120) return json(400, { error: "строка поиска — от 3 до 120 символов" });

    const cache = caches.default;
    const key = new Request(`https://registry-cache/${field}/${encodeURIComponent(value.toLowerCase())}/${limit}`);
    const hit = await cache.match(key);
    if (hit) return json(200, await hit.json(), { "X-Cache": "HIT" });

    const q = new URLSearchParams({ "conditions[0].conditionType": "like", "conditions[0].code": field,
      "conditions[0].value": value, offset: "0", limit: String(limit) });
    let raw;
    try {
      const r = await fetch(`${BASE}?${q}`, { headers: { Accept: "application/json", "User-Agent": "bad-checker/1.0" } });
      if (!r.ok) return json(502, { error: `реестр ЕАЭС ответил ошибкой ${r.status}` });
      raw = await r.json();
    } catch (e) {
      return json(502, { error: `реестр ЕАЭС недоступен: ${e.message}` });
    }
    const out = { elements: (raw.elements || []).map((el) => ({
      id: el.id, dateTimeFrom: el.dateTimeFrom, dateTimeTo: el.dateTimeTo,
      card_url: `https://nsi.eaeunion.org/portal/1995/card/${el.id}`,
      data: Object.fromEntries(KEEP.map((k) => [k, (el.data || {})[k] ?? null])) })) };
    ctx.waitUntil(cache.put(key, new Response(JSON.stringify(out), { headers: { "Cache-Control": "max-age=43200" } })));
    return json(200, out, { "X-Cache": "MISS" });
  },
};

// Синхронизация истории: хранится только шифротекст и номер версии; запись — при совпадении версии.
async function syncHandler(request, env, id, json) {
  if (!env.SYNC) return json(503, { error: "хранилище SYNC не подключено к воркеру" });
  const cur = await env.SYNC.get(id, "json");
  if (request.method === "GET") return cur ? json(200, cur, { "Cache-Control": "no-store" }) : json(404, { error: "нет данных" });
  if (request.method !== "PUT") return json(405, { error: "только GET и PUT" });
  const text = await request.text();
  if (text.length > 1_000_000) return json(413, { error: "история больше 1 МБ" });
  let body;
  try { body = JSON.parse(text); } catch { return json(400, { error: "некорректный JSON" }); }
  if (!Number.isInteger(body.rev) || !body.data || typeof body.data.iv !== "string" || typeof body.data.ct !== "string")
    return json(400, { error: "ожидается {rev, data: {iv, ct}}" });
  const curRev = cur ? cur.rev : 0;
  if (body.rev !== curRev) return json(409, cur || { rev: 0 });
  const next = { rev: curRev + 1, updated: Math.floor(Date.now() / 1000), data: body.data };
  await env.SYNC.put(id, JSON.stringify(next));
  return json(200, { rev: next.rev });
}

// Фото к записям истории: зашифрованные на устройстве байты (iv + шифротекст), до 4 МБ.
async function fileHandler(request, env, id, fid, json, cors) {
  if (!env.SYNC) return json(503, { error: "хранилище SYNC не подключено к воркеру" });
  const key = `${id}/f/${fid}`;
  if (request.method === "GET") {
    const data = await env.SYNC.get(key, "arrayBuffer");
    return data ? new Response(data, { headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store", ...cors } })
      : json(404, { error: "нет файла" });
  }
  if (request.method === "DELETE") { await env.SYNC.delete(key); return json(200, { ok: true }); }
  if (request.method !== "PUT") return json(405, { error: "только GET, PUT и DELETE" });
  const data = await request.arrayBuffer();
  if (!data.byteLength || data.byteLength > 4_000_000) return json(413, { error: "файл пустой или больше 4 МБ" });
  await env.SYNC.put(key, data);
  return json(200, { ok: true });
}
