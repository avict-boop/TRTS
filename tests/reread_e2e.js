// D09 (аудит 17.12): повторное чтение спорной строки по координатам — сквозной прогон в браузере без OpenRouter.
// Синтетическая этикетка: «Таурин | 10 мг | 3», «Аргинин | 100 мг | 2». Первое чтение (подмена) даёт таурину 100 мг —
// число соседней строки. Проверяется: в повторный запрос уходит вырезка строки из исходного фото и только название вещества
// (без числа и цитаты первого ответа); расхождение видно на шаге «Текст» и в результате; совпадение — «подтверждено».
// Аргументы: сценарий conflict | confirmed | fixed (расхождение, пользователь исправил число). Вывод — JSON.
const http = require("http"), fs = require("fs"), path = require("path");
const { chromium } = require("playwright");
const SITE = path.join(__dirname, "..", "site"), DATA = path.join(__dirname, "..", "bad_checker", "data");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".json": "application/json", ".css": "text/css",
  ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json", ".txt": "text/plain; charset=utf-8" };
const scenario = process.argv[2] || "conflict";
const W = 1000, H = 700, ROWS = [["Таурин", "10 мг", "3"], ["Аргинин", "100 мг", "2"]], ROW_Y = [300, 360], ROW_H = 44;
const MODELS = { data: [{ id: "anthropic/claude-sonnet-5.5", name: "Claude Sonnet", top_provider: { max_completion_tokens: 64000 },
  architecture: { input_modalities: ["text", "image"] }, pricing: { prompt: "0.000003", completion: "0.000015" } }] };

const ctx_pages = (b) => b.contexts().flatMap((c) => c.pages()).filter((p) => !p.isClosed());
function serve() {
  return new Promise((ok) => {
    const s = http.createServer((req, res) => {
      let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
      if (p.endsWith("/")) p += "index.html";
      // справочники сайт берёт из data/ — на сервере это bad_checker/data
      const root = p.startsWith("/data/") ? DATA : SITE, f = path.join(root, p.startsWith("/data/") ? p.slice(5) : p);
      if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { "content-type": TYPES[path.extname(f)] || "application/octet-stream" });
      fs.createReadStream(f).pipe(res);
    }).listen(0, "127.0.0.1", () => ok(s));
  });
}
const box = (i) => [0.05, (ROW_Y[i] - ROW_H / 2) / H, 0.95, (ROW_Y[i] + ROW_H / 2) / H];
const TRANSCRIPT = "Биологически активная добавка к пище «Аминотест»\nПри употреблении 1 капсулы поступает:\nВещество | Количество | % от АУП\n" +
  "Таурин | 100 мг | 3\nАргинин | 100 мг | 2\nРекомендации по применению: взрослым по 1 капсуле в день.";
const EXTRACT = { page_type: "label", product: { name: "Аминотест" },
  dosing: { units_per_intake: 1, intakes_per_day: 1, unit_name: "капсула", audience: "взрослые", evidence: "взрослым по 1 капсуле в день" },
  amount_basis: { kind: "per_unit", units: 1, evidence: "При употреблении 1 капсулы поступает" },
  actives: [
    { name: "Таурин", name_ru: "таурин", amount: 100, unit: "мг", alt: "", percent: 3, percent_basis: "АУП", evidence: "Таурин | 100 мг | 3", image: 1, box: box(0) },
    { name: "Аргинин", name_ru: "аргинин", amount: 100, unit: "мг", alt: "", percent: 2, percent_basis: "АУП", evidence: "Аргинин | 100 мг | 2", image: 1, box: box(1) }],
  ingredients: [], sections: [], doubts: [], transcript: TRANSCRIPT,
  packaging: { eac_mark: "не видно", datamatrix: "не видно", pack_marks: "не видно", claims: [], images: [], legibility: [], names: [], date_printed: "не видно" } };
const REREAD = { fixed: { rows: [{ fragment: 1, found: true, row_text: "Таурин | 10 мг | 3", amounts: [{ amount: 10, unit: "мг" }], legible: true }] },
  conflict: { rows: [{ fragment: 1, found: true, row_text: "Таурин | 10 мг | 3", amounts: [{ amount: 10, unit: "мг" }], legible: true }] },
  confirmed: { rows: [{ fragment: 1, found: true, row_text: "Таурин | 100 мг | 3", amounts: [{ amount: 100, unit: "мг" }], legible: true }] },
  // рамка ИИ не попала на строку: в вырезке строки нет → повтор по всему изображению находит её
  box_miss: { rows: [{ fragment: 1, found: false, row_text: "", amounts: [], legible: true }] } };
let rereadN = 0;

(async () => {
  const server = await serve(), base = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch();
  const out = { scenario, errors: [] }, calls = [];
  try {
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 900 } });
    const draw = await ctx.newPage();
    const png = await draw.evaluate(({ W, H, ROWS, ROW_Y }) => {
      const c = document.createElement("canvas"); c.width = W; c.height = H;
      const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, W, H); g.fillStyle = "#111"; g.font = "28px sans-serif";
      g.fillText("Биологически активная добавка к пище «Аминотест»", 50, 90);
      g.fillText("При употреблении 1 капсулы поступает:", 50, 170);
      g.fillText("Вещество", 60, 240); g.fillText("Количество", 460, 240); g.fillText("% от АУП", 760, 240);
      ROWS.forEach(([a, b, p], i) => { g.fillText(a, 60, ROW_Y[i] + 10); g.fillText(b, 460, ROW_Y[i] + 10); g.fillText(p, 760, ROW_Y[i] + 10); });
      g.fillText("Рекомендации по применению: взрослым по 1 капсуле в день.", 50, 500);
      return c.toDataURL("image/png").split(",")[1];
    }, { W, H, ROWS, ROW_Y });
    await draw.close();
    await ctx.route("https://openrouter.ai/api/v1/models", () => {});
    await ctx.unroute("https://openrouter.ai/api/v1/models");
    await ctx.route("https://openrouter.ai/api/v1/models", (r) => r.fulfill({ status: 200, contentType: "application/json",
      headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(MODELS) }));
    await ctx.route("https://openrouter.ai/api/v1/chat/completions", (r) => {
      const body = JSON.parse(r.request().postData());
      const kind = body.response_format?.json_schema?.name || "other";
      calls.push({ kind, body });
      const content = kind === "bad_reread" ? (scenario === "box_miss" && ++rereadN > 1 ? REREAD.conflict : REREAD[scenario]) : kind === "bad_label" ? EXTRACT : null;
      r.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" },
        body: JSON.stringify({ model: "anthropic/claude-sonnet-5.5", choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 10, cost: 0 } }) });
    });
    const page = await ctx.newPage();
    page.on("pageerror", (e) => out.errors.push(e.message));
    await page.goto(base);
    await page.setInputFiles("#gallery", { name: "этикетка.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
    await page.waitForSelector("#step-2:not([hidden])");
    await page.click("label:has(#recog-ai)");
    await page.fill("#ai-key", "sk-or-v1-test"); await page.dispatchEvent("#ai-key", "change");
    await page.click("#recognize-btn");
    await page.waitForSelector("#step-3:not([hidden])", { timeout: 60000 });
    out.calls = calls.map((c) => c.kind);
    const rr = calls.find((c) => c.kind === "bad_reread");
    if (rr) {
      const parts = rr.body.messages[0].content;
      out.reread_texts = parts.filter((p) => p.type === "text").map((p) => p.text);
      const imgs = parts.filter((p) => p.type === "image_url").map((p) => p.image_url.url);
      out.reread_images = imgs.length;
      // размер вырезки: по ширине — всё изображение, по высоте — строка с полями (не всё фото)
      out.crop = await page.evaluate(async (u) => { const i = new Image(); i.src = u; await i.decode(); return [i.naturalWidth, i.naturalHeight]; }, imgs[0]);
    }
    out.rereads = [];
    for (const c of calls.filter((x) => x.kind === "bad_reread")) {
      const parts = c.body.messages[0].content, imgs = parts.filter((p) => p.type === "image_url").map((p) => p.image_url.url);
      out.rereads.push({ texts: parts.filter((p) => p.type === "text").map((p) => p.text), images: imgs.length,
        size: await page.evaluate(async (u) => { const i = new Image(); i.src = u; await i.decode(); return [i.naturalWidth, i.naturalHeight]; }, imgs[0]) });
    }
    out.flag = await page.$$eval("#comp-list .comp-row", (rows) => rows.map((r) => ({ name: r.querySelector(".c-name").value,
      amount: r.querySelector(".c-amount").value, flagged: r.querySelector(".c-amount").classList.contains("c-flag"),
      title: r.querySelector(".c-amount").title, reread: r.dataset.reread ? JSON.parse(r.dataset.reread).status : null })));
    if (scenario === "fixed") {        // пользователь сверил с фото и исправил число — отметка повторного чтения снимается
      const amt = page.locator("#comp-list .comp-row").first().locator(".c-amount");
      await amt.fill("10"); await amt.dispatchEvent("input");
      out.after_fix = await page.$eval("#comp-list .comp-row", (r) => ({ reread: r.dataset.reread || null, flagged: r.querySelector(".c-amount").classList.contains("c-flag") }));
    }
    await page.click("#go");
    await page.waitForSelector(".verdict", { timeout: 60000 });
    out.verdict = (await page.textContent(".verdict")).trim().slice(0, 80);
    out.result = await page.evaluate(() => document.querySelector("#result, #step-4, main").innerText);
  } catch (e) {
    out.errors.push(String(e && e.stack || e).split("\n")[0]);
    out.calls = out.calls || calls.map((c) => c.kind);
    const pg = ctx_pages(browser)[0];
    if (pg) { out.err_text = await pg.textContent("#err").catch(() => null); out.status = await pg.textContent("#ocr-status").catch(() => null);
      out.debug = (await pg.evaluate(() => (document.getElementById("debug-log") || {}).textContent || "").catch(() => "")).split("\n").slice(-40); }
  }
  finally { await browser.close(); server.close(); }
  process.stdout.write(JSON.stringify(out));
})();
