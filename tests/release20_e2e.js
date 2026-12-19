// ТЗ .20: одна оценка готовности для карточки результата, истории и пакета (XLSX).
// Синтетические этикетки, без сети и без OpenRouter. Для каждой: проверка → текст «Готовность к печати» на экране;
// та же проверка, открытая из истории, — тот же текст и тот же режим приёма (догадка, диапазон); пакетный путь
// (analyzeText → printReadiness, как в XLSX) — тот же список. Вывод — JSON, проверки — в tests/test_release20.py.
const http = require("http"), fs = require("fs"), path = require("path");
const { chromium } = require("playwright");
const SITE = path.join(__dirname, "..", "site"), DATA = path.join(__dirname, "..", "bad_checker", "data");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".json": "application/json", ".css": "text/css",
  ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json", ".txt": "text/plain; charset=utf-8" };
const CASES = {
  no_dose: "Биологически активная добавка к пище «Тест-один».\nСостав: витамин C 100 мг на 1 таблетку.\nУсловия хранения: в сухом месте.",
  range: "Биологически активная добавка к пище «Тест-два».\nСодержание в 1 капсуле: витамин C 600 мг.\n" +
    "Рекомендации по применению: взрослым по 1 капсуле 1–2 раза в день во время еды.",
  found: "Биологически активная добавка к пище «Тест-три».\nСодержание в 1 капсуле: витамин C 60 мг.\n" +
    "Рекомендации по применению: взрослым по 1 капсуле 2 раза в день во время еды.",
};
function serve() {
  return new Promise((ok) => {
    const s = http.createServer((req, res) => {
      let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
      if (p.endsWith("/")) p += "index.html";
      const root = p.startsWith("/data/") ? DATA : SITE, f = path.join(root, p.startsWith("/data/") ? p.slice(5) : p);
      if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { "content-type": TYPES[path.extname(f)] || "application/octet-stream" });
      fs.createReadStream(f).pipe(res);
    }).listen(0, "127.0.0.1", () => ok(s));
  });
}
const card = (page) => page.evaluate(() => ({
  status: (document.querySelector(".print-status") || {}).textContent || "",
  verdict: (document.querySelector(".verdict-title") || {}).textContent || "",
  doses: [...document.querySelectorAll("li.dose")].map((x) => x.innerText.replace(/\s+/g, " ")),
  editions: [...document.querySelectorAll("details.editions li")].map((x) => x.textContent),
}));

(async () => {
  const server = await serve(), base = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch();
  const out = { errors: [], cases: {} };
  try {
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 900 } });
    const page = await ctx.newPage();
    page.on("pageerror", (e) => out.errors.push(String(e)));
    await page.goto(base);
    await page.waitForFunction(() => window.BAD && window.BAD.data && window.APP && window.APP.batch);
    for (const [k, text] of Object.entries(CASES)) {
      const r = {};
      await page.evaluate(() => { location.hash = "#check"; });
      await page.evaluate((t) => window.APP.batch.openEntry({ text: t, name: "", note: "тест .20" }), text);
      await page.waitForSelector(".print-status");
      r.first = await card(page);
      // пакет (строка XLSX): тот же текст тем же путём
      r.batch = await page.evaluate(async (t) => {
        const a = await window.APP.batch.analyzeText(t, { name: "x" });
        return { doseFound: a.doseFound, status: BadExport.printReadiness(a.report, { doubts: [], doseGuess: a.doseFound === false }).status,
          xlsxEditions: BadExport.editions().length };
      }, text);
      // запись истории и её открытие
      await page.evaluate(() => { document.querySelector(".print-status").dataset.old = "1"; location.hash = "#history"; });
      await page.waitForSelector("#hist-list .hist-open");
      r.listLine = await page.evaluate(() => document.querySelector("#hist-list .hist-open small").textContent);
      await page.click("#hist-list .hist-open");
      await page.waitForSelector(".print-status:not([data-old])", { timeout: 30000 });
      r.reopened = await card(page);
      out.cases[k] = r;
    }
  } catch (e) { out.errors.push(String(e && e.stack || e)); }
  await browser.close(); server.close();
  process.stdout.write(JSON.stringify(out));
})();
