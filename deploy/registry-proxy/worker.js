// Прокси к Единому реестру СГР ЕАЭС для сайта на GitHub Pages (Cloudflare Worker).
// Реестр (nsi.eaeunion.org) отвечает 403 на запросы из браузера с чужого сайта, поэтому сайт
// обращается сюда, а воркер — к реестру. Тот же контракт, что у /api/registry в bad_checker/web/server.py:
//   GET /?field=NUMB_DOC|NAME_PROD&value=…&limit=1..50  →  { elements: [...] }
// Переменная окружения ALLOWED_ORIGINS — адреса сайта через запятую.

const BASE = "https://nsi.eaeunion.org/api/v1/dictionaries/1995/elements";
const FIELDS = new Set(["NUMB_DOC", "NAME_PROD"]);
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
      return new Response(null, { headers: { ...cors, "Access-Control-Allow-Methods": "GET", "Access-Control-Max-Age": "86400" } });
    if (request.method !== "GET") return json(405, { error: "только GET" });
    if (origin && !allowed.includes(origin)) return json(403, { error: "сайт не разрешён" });

    const u = new URL(request.url);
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
