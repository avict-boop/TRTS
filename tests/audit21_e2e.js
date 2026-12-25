// Аудит работоспособности (.21): режимы программы вместе — проверка по одному, пакет, история, синхронизация, экспорт.
// Настоящий сервер программы (python3 -m bad_checker.web), ответы ИИ и реестра подменены; этикетки синтетические, без трат.
// Вывод — JSON, проверки — tests/test_audit21.py. node tests/audit21_e2e.js [имя сценария …] — выбранные сценарии.
const fs = require("fs"), os = require("os"), path = require("path"), cp = require("child_process"), net = require("net");
const { chromium } = require("playwright");
const ROOT = path.join(__dirname, ".."), TMP = fs.mkdtempSync(path.join(os.tmpdir(), "a21-"));
const MODELS = { data: [{ id: "mock/model", name: "Mock", top_provider: { max_completion_tokens: 64000 },
  architecture: { input_modalities: ["text", "image"] }, pricing: { prompt: "0", completion: "0" } }] };
const DOSE = "Рекомендации по применению: взрослым по 1 капсуле в день во время еды.";
const label = (name, content, dose = DOSE) => `Биологически активная добавка к пище «${name}».\nСодержание в 1 капсуле: ${content}.\n${dose}`;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const answer = (o) => ({ page_type: "label", product: { name: o.name },
  dosing: { units_per_intake: 1, intakes_per_day: 1, unit_name: "капсула", audience: "взрослые", evidence: "взрослым по 1 капсуле в день", ...(o.dosing || {}) },
  amount_basis: { kind: "per_unit", units: 1, evidence: "Содержание в 1 капсуле" },
  actives: o.act.map(([name, amount, unit, evidence]) => ({ name, name_ru: name, amount, unit, alt: "", percent: null, percent_basis: "не указан",
    evidence: evidence || `${name} ${amount} ${unit}`, image: 1, box: [] })),
  ingredients: [], sections: [], doubts: [], transcript: o.text,
  packaging: { eac_mark: "не видно", datamatrix: "не видно", pack_marks: "не видно", claims: [], images: [], legibility: [], names: [], date_printed: "не видно" } });

async function start() {
  const port = await new Promise((ok) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => ok(p)); }); });
  const srv = cp.spawn("python3", ["-m", "bad_checker.web", "--port", String(port)],
    { cwd: ROOT, env: { ...process.env, BAD_SYNC_DIR: path.join(TMP, "sync"), HOME: TMP }, stdio: "ignore" });
  const base = `http://127.0.0.1:${port}/`;
  for (let i = 0; i < 80; i++) { try { if ((await fetch(base + "api/health")).ok) break; } catch { /* ещё не поднялся */ } await new Promise((r) => setTimeout(r, 200)); }
  // HOME подменён только у сервера: браузеру нужен настоящий
  return { base, srv, browser: await chromium.launch() };
}
async function open(env, st = {}) {
  const ctx = await env.browser.newContext({ viewport: { width: 1200, height: 900 }, acceptDownloads: true });
  const cors = { "access-control-allow-origin": "*" }, json = (r, status, o) => r.fulfill({ status, contentType: "application/json", headers: cors, body: JSON.stringify(o) });
  st.calls = [];
  await ctx.route("https://openrouter.ai/api/v1/models*", (r) => json(r, 200, MODELS));
  await ctx.route("https://openrouter.ai/api/v1/chat/completions", async (r) => {
    const kind = (JSON.parse(r.request().postData()).response_format?.json_schema || {}).name || "text"; st.calls.push(kind);
    const c = st.ai ? st.ai(kind) : null;
    return c ? json(r, 200, { model: "mock/model", choices: [{ message: { content: JSON.stringify(c) }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0 } })
      : json(r, 400, { error: { message: "нет ответа" } });
  });
  await ctx.route("**/api/registry*", (r) => { const e = st.reg ? st.reg() : []; return e ? json(r, 200, { elements: e }) : json(r, 502, { error: "нет связи" }); });
  const p = await ctx.newPage(); p.errs = [];
  p.on("pageerror", (e) => p.errs.push(String(e))); p.on("dialog", (d) => d.accept());
  await p.goto(env.base);
  await p.waitForFunction(() => window.BAD && window.BAD.data && window.APP && window.APP.batch);
  await p.evaluate(async () => { await window.APP.batch.dataReady; window.APP.batch.setAiKey("sk-or-v1-test"); });
  return p;
}
const view = (p, h) => p.evaluate((x) => { location.hash = x; }, h);
const mark = (p) => p.evaluate(() => { const s = document.querySelector(".print-status"); if (s) s.dataset.old = 1; });
const fresh = async (p) => { await p.waitForSelector(".print-status:not([data-old])", { timeout: 20000 }); await p.waitForFunction(() => !document.querySelector(".reg-wait")); await p.waitForTimeout(150); };
const text = async (p, t) => { await view(p, "#check"); if (await p.isHidden("#paste-zone")) await p.click("#restart"); await p.fill("#paste-zone", t); await p.click("#text-next"); await p.waitForSelector("#step-3:not([hidden]) .comp-row"); };
const photo = async (p) => { await view(p, "#check"); await p.setInputFiles("#gallery", { name: "e.png", mimeType: "image/png", buffer: PNG }); await p.waitForSelector("#step-3:not([hidden]) .comp-row", { timeout: 20000 }); };
const go = async (p) => { await mark(p); await p.click("#go"); await fresh(p); };
const reopen = async (p) => { await mark(p); await view(p, "#history"); await p.locator("#hist-list .hist-open").first().click(); await fresh(p); };
const card = (p) => p.evaluate(() => ({ verdict: document.querySelector(".verdict-title").textContent, ready: document.querySelector(".print-status").textContent,
  doses: [...document.querySelectorAll("li.dose")].map((x) => x.innerText.replace(/\s+/g, " ")),
  findings: [...document.querySelectorAll(".finding")].map((x) => x.innerText.replace(/\s+/g, " ")) }));
const items = (p) => p.evaluate(() => window.BadBatch._items().map((i) => ({ state: i.state, verdict: i.report && i.report.verdict, perDay: i.perDay, doseFound: i.doseFound,
  registry: i.registry && i.registry.status, same: !!i.registry && i.registry.report === i.report, textCheck: !!i.textCheck })));
const addText = async (p, t) => { await view(p, "#batch"); await p.evaluate(() => { document.getElementById("batch-text-box").open = true; }); await p.fill("#batch-text", t); await p.click("#batch-text-add"); };
const batchDone = (p) => p.waitForFunction(() => window.BadBatch._items().every((i) => i.state === "done" || i.state === "error") && !document.getElementById("batch-start").hidden, null, { timeout: 30000 });
const openItem = async (p) => { await mark(p); await view(p, "#batch"); await p.click("#batch-list .hist-open"); await fresh(p); };
const save = async (p, act) => { const [d] = await Promise.all([p.waitForEvent("download", { timeout: 25000 }), act()]); const f = path.join(TMP, Math.random().toString(36).slice(2)); await d.saveAs(f); return f; };

const S = {
  /** Картинка, вставленная на экране «Пакет» или «История», не запускает проверку по одному (платный запрос к ИИ). */
  async paste(env) {
    const st = { ai: () => answer({ name: "Т", act: [["Витамин C", 60, "мг"]], text: label("Т", "Витамин C 60 мг") }) }, p = await open(env, st), out = {};
    for (const h of ["#batch", "#history", "#settings"]) {
      await view(p, h); await p.waitForTimeout(150);
      await p.evaluate((b64) => { const u = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), dt = new DataTransfer();
        dt.items.add(new File([u], "p.png", { type: "image/png" })); document.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true })); }, PNG.toString("base64"));
      await p.waitForTimeout(400);
      out[h] = { calls: st.calls.length, step1: await p.evaluate(() => !document.getElementById("step-1").hidden) };
    }
    out.items = (await items(p)).length;
    return { ...out, errs: p.errs };
  },
  /** Диапазон количества и минус перед числом — в истории вместе с проверкой. */
  async hist_marks(env) {
    const p = await open(env), out = {};
    for (const [k, c] of Object.entries({ range: "витамин C 300–1200 мг", minus: "витамин C -100 мг, цинк 10 мг" })) {
      await text(p, label(k, c)); await go(p); const a = await card(p); await reopen(p); out[k] = { a, b: await card(p) };
    }
    return { ...out, errs: p.errs };
  },
  /** Проверка по ответу ИИ, открытая из истории, снова сверяется с текстом: итог тот же. */
  async hist_ai(env) {
    const out = {};
    for (const [k, n, t] of [["disputed", 60, 2], ["proven", 60, 50]]) {
      const p = await open(env, { ai: () => answer({ name: k, act: [["Витамин B6", n, "мг", `Витамин B6 ${t} мг`]], text: label(k, `Витамин B6 ${t} мг`) }) });
      await photo(p); await go(p); const a = await card(p); await reopen(p); out[k] = { a, b: await card(p) };
    }
    return out;
  },
  /** Исходный текст исправлен под число ИИ — расхождения больше нет. */
  async fix_text(env) {
    const p = await open(env, { ai: () => answer({ name: "Ф", act: [["Витамин B6", 2, "мг", "Витамин B6 20 мг"]], text: label("Ф", "Витамин B6 20 мг") }) });
    await photo(p); await go(p); const a = await card(p);
    await p.evaluate(() => { for (let e = document.getElementById("raw-text"); e; e = e.parentElement) if (e.tagName === "DETAILS") e.open = true; });
    await p.fill("#raw-text", label("Ф", "Витамин B6 2 мг")); await go(p);
    return { a, b: await card(p), errs: p.errs };
  },
  /** Спорный приём (ИИ 5 в сутки, в тексте 1): «возможно»; человек подтвердил приём — нарушение; журнал воспроизводится. */
  async disputed_dose(env) {
    const mk = (n) => ({ ai: () => answer({ name: "Д", dosing: { intakes_per_day: 5 }, act: [["Витамин B6", n, "мг"]], text: label("Д", `Витамин B6 ${n} мг`) }) });
    let p = await open(env, mk(3)); await photo(p); await go(p); const only = await card(p);
    await p.click("#result >> text=Скачать для аудита"); await p.waitForSelector("dialog[open]");
    const zip = await save(p, () => p.locator("dialog[open] button", { hasText: /zip/i }).first().click());
    const r = cp.spawnSync(process.execPath, [path.join(ROOT, "tools/audit_replay.js"), zip, "--json"], { encoding: "utf8" });
    let replay = null; try { const j = JSON.parse(r.stdout); replay = { match: j.match, summary: j.summary }; } catch { replay = { error: (r.stderr || r.stdout).slice(0, 400) }; }
    await p.keyboard.press("Escape"); await p.fill("#perday", "5"); await go(p); const confirmed = await card(p); await reopen(p); const confirmedHist = await card(p);
    p = await open(env, mk(60)); await photo(p); await go(p);
    return { only, replay, confirmed, confirmedHist, proven: await card(p) };
  },
  /** Приём исправлен до «Проверить заново» — отчёт и файл остаются с прежним расчётом. */
  async stale(env) {
    const p = await open(env); await text(p, label("С", "витамин C 100 мг", "")); await go(p); const a = await card(p);
    await p.fill("#perday", "3");
    const md = fs.readFileSync(await save(p, () => p.click("text=Текстом (.md)")), "utf8");
    await p.fill("#perday", ""); await p.click("#go"); await p.waitForTimeout(200);
    return { ready: a.ready, md, empty: await p.innerText("#err"), errs: p.errs };
  },
  /** Пакет: приём подтверждён в открытой позиции — строка и готовность те же, что на экране; реестр не ответил — тоже. */
  async batch_edit(env) {
    let down = false; const st = { reg: () => (down ? null : []) }, p = await open(env, st);
    await addText(p, label("П", "витамин C 100 мг", "СГР № AM.01.07.01.003.R.000001.01.26")); await p.selectOption("#batch-mode", "ai"); await p.click("#batch-start"); await batchDone(p);
    const before = (await items(p))[0]; await openItem(p); await p.fill("#perday", "2"); down = true; await go(p);
    return { before, after: (await items(p))[0], row: await p.evaluate(() => { location.hash = "#batch"; return document.querySelector("#batch-list").textContent; }), card: await card(p), errs: p.errs };
  },
  /** Пакет: правка числа в позиции, прочитанной ИИ, не теряется при втором открытии; проверка текста ИИ видна в строке. */
  async batch_twice(env) {
    const st = { ai: (k) => (k === "bad_label" ? answer({ name: "Дв", act: [["Витамин C", 60, "мг"]], text: label("Дв", "Витамин C 60 мг") }) : { typos: [], translation: [], unclear: [] }) };
    const p = await open(env, st); await view(p, "#batch"); await p.setInputFiles("#batch-files", { name: "a.png", mimeType: "image/png", buffer: PNG });
    await p.waitForFunction(() => window.BadBatch._items().length); await p.selectOption("#batch-mode", "ai"); await p.click("#batch-start"); await batchDone(p);
    await openItem(p); await p.fill("#comp-list .c-amount", "2500"); await go(p); const a = await card(p); await openItem(p);
    return { a, b: await card(p), item: (await items(p))[0], calls: st.calls.filter((k) => k === "bad_label").length, errs: p.errs };
  },
  /** Пакет: позиция, убранная во время проверки, не распознаётся. */
  async batch_removed(env) {
    const st = { ai: () => answer({ name: "У", act: [["Витамин C", 60, "мг"]], text: label("У", "Витамин C 60 мг") }) }, p = await open(env, st);
    await p.route("https://openrouter.ai/api/v1/chat/completions", async (r) => { await new Promise((f) => setTimeout(f, 700)); await r.fallback(); });
    await view(p, "#batch"); await p.setInputFiles("#batch-files", [1, 2, 3, 4, 5].map((i) => ({ name: `l${i}.png`, mimeType: "image/png", buffer: Buffer.concat([PNG, Buffer.from([i])]) })));
    await p.waitForFunction(() => window.BadBatch._items().length === 5); await p.selectOption("#batch-mode", "ai"); await p.click("#batch-start"); await p.waitForTimeout(150);
    await p.locator("#batch-list li").last().locator("button").last().click(); await batchDone(p);
    return { items: (await items(p)).length, rows: await p.locator("#batch-list li").count(), calls: st.calls.length, errs: p.errs };
  },
  /** Синхронизация: проверка, сохранённая во время обмена, не теряется и уходит следующим обменом. */
  async sync_race(env) {
    const p = await open(env); await text(p, label("Раз", "витамин C 100 мг")); await go(p);
    let puts = 0; await p.route("**/api/sync/**", async (r) => { if (r.request().method() === "PUT") puts++; await new Promise((f) => setTimeout(f, 900)); await r.continue(); });
    await view(p, "#history"); await p.click("text=Включить синхронизацию"); await p.waitForTimeout(200);
    await text(p, label("Два", "витамин C 200 мг")); await go(p); await p.waitForTimeout(6000);
    return { products: await p.evaluate(() => JSON.parse(localStorage[Object.keys(localStorage).find((x) => /history$/.test(x))]).map((e) => e.product)), puts, errs: p.errs };
  },
};

(async () => {
  const env = await start(), only = process.argv.slice(2), out = {};
  const queue = Object.entries(S).filter(([k]) => !only.length || only.includes(k));
  const worker = async () => { while (queue.length) { const [k, f] = queue.shift(); try { out[k] = await f(env); } catch (e) { out[k] = { FAIL: String((e && e.stack) || e).slice(0, 900) }; } } };
  try { await Promise.all([worker(), worker(), worker()]); }
  finally { await env.browser.close(); env.srv.kill(); fs.rmSync(TMP, { recursive: true, force: true }); }
  process.stdout.write(JSON.stringify(out));
})();
