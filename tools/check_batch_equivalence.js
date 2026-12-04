// Сверка: каждая позиция пакета = та же позиция, проверенная по одному.
// Ответ OpenRouter подменяется фикстурой (деньги не тратятся). Перехватывается вызов движка
// engine.analyze и сравниваются продукт на входе и отчёт (итог, находки, нормы).
//   python3 tools/build_site.py /tmp/site && (cd /tmp/site && python3 -m http.server 8771 &)
//   node tools/check_batch_equivalence.js <фото.png> ai_extract_proceive.json tests/fixtures/proceive_ocr.txt [http://127.0.0.1:8771/index.html]
// Три пути: фото через ИИ (одиночно «Распознать» ↔ пакет «Всё через ИИ»),
// текст через ИИ («Разобрать через ИИ» ↔ «Всё через ИИ»), текст правилами («Разобрать текст» ↔ «тексты — без ИИ»).
const { chromium } = require('playwright'); const fs = require('fs');
const path = require('path'); const FIX = path.join(__dirname, '..', 'tests', 'fixtures') + '/';
const IMG = process.argv[2], fixture = process.argv[3], TEXT = fs.readFileSync(process.argv[4], 'utf8');
const base = process.argv[5] || 'http://127.0.0.1:8771/index.html'; let bad = 0;
const strip = (r) => JSON.stringify({ v: r.verdict, f: r.findings.map((x) => [x.code, x.severity, x.message]), n: r.nutrients.map((x) => [x.nutrient_id, x.daily_amount, x.status]) });
const strip_p = (p) => JSON.stringify({ ...p, name: undefined });
async function page(b) {
  const ctx = await b.newContext(); const p = await ctx.newPage();
  p.on('pageerror', (e) => console.log('PAGEERR', e.message));
  await p.addInitScript(() => { window.__an = []; let E;
    Object.defineProperty(window, 'BadEngine', { configurable: true, get: () => E, set: (v) => { E = { ...v, createEngine: (...a) => { const e = v.createEngine(...a); const an = e.analyze.bind(e); e.analyze = (prod) => { const r = an(prod); window.__an.push({ prod: JSON.parse(JSON.stringify(prod)), rep: JSON.parse(JSON.stringify(r)) }); return r; }; return e; } }; } }); });
  await p.route('**/openrouter.ai/**', (r) => r.request().method() === 'POST' ? r.fulfill({ contentType: 'application/json', body: fs.readFileSync(FIX + fixture) }) : r.fulfill({ contentType: 'application/json', body: '{"data":[]}' }));
  await p.goto(base); await p.waitForFunction(() => window.BAD && window.BAD.data);
  return p;
}
async function batch(b, mode, add) {
  const p = await page(b); await p.goto(base + '#batch'); await p.waitForTimeout(500);
  await add(p);
  await p.selectOption('#batch-mode', mode);
  if (await p.isVisible('#batch-key')) await p.fill('#batch-key', 'sk-or-v1-proxy');
  await p.click('#batch-start');
  await p.waitForFunction(() => window.BadBatch._items().every((i) => i.report || i.error), null, { timeout: 60000 });
  const err = await p.evaluate(() => window.BadBatch._items().map((i) => i.error).filter(Boolean)); if (err.length) console.log('BATCH ERR', err);
  return (await p.evaluate(() => window.__an)).at(-1);
}
function cmp(label, a, b) {
  const same = strip(a.rep) === strip(b.rep), sp = strip_p(a.prod) === strip_p(b.prod);
  if (!same || !sp || a.prod.name !== b.prod.name) bad++;
  console.log(label, 'имя:', JSON.stringify(a.prod.name), '/', JSON.stringify(b.prod.name), 'отчёт совпал:', same, '| продукт совпал:', sp, '| находок', a.rep.findings.length, 'нутриентов', a.rep.nutrients.length);
  if (!sp) { console.log(' один:', strip_p(a.prod).slice(0, 1500)); console.log(' пакет:', strip_p(b.prod).slice(0, 1500)); }
  if (!same) { console.log(' один:', strip(a.rep).slice(0, 800)); console.log(' пакет:', strip(b.rep).slice(0, 800)); }
}
(async () => { const b = await chromium.launch();
  // 1) фото через ИИ
  let p = await page(b);
  await p.setInputFiles('#gallery', IMG); await p.waitForSelector('#recognize-btn:visible');
  await p.check('#recog-ai', { force: true }); await p.fill('#ai-key', 'sk-or-v1-proxy');
  await p.click('#recognize-btn'); await p.waitForSelector('#step-3:not([hidden])', { timeout: 30000 });
  await p.click('#go'); await p.waitForFunction(() => window.__an.length);
  const ind1 = (await p.evaluate(() => window.__an)).at(-1);
  const bat1 = await batch(b, 'ai_all', (q) => q.setInputFiles('#batch-files', IMG));
  cmp('ФОТО  ИИ:', ind1, bat1);
  // 2) текст через ИИ: одиночно «Разобрать через ИИ», пакет ai_all
  p = await page(b);
  await p.evaluate((k) => { document.getElementById('ai-key').value = k; }, 'sk-or-v1-proxy');
  await p.fill('#paste-zone', TEXT); await p.click('#text-next'); await p.waitForSelector('#step-3:not([hidden])');
  await p.click('#reparse-ai'); await p.waitForFunction(() => document.getElementById('reparse-ai').textContent === 'Разобрать через ИИ' && !document.getElementById('reparse-ai').disabled);
  await p.click('#go'); await p.waitForFunction(() => window.__an.length);
  const ind2 = (await p.evaluate(() => window.__an)).at(-1);
  const addText = async (q) => { await q.click('#batch-text-box summary'); await q.fill('#batch-text', TEXT); await q.click('#batch-text-add'); };
  const bat2 = await batch(b, 'ai_all', addText);
  cmp('ТЕКСТ ИИ:', ind2, bat2);
  // 3) текст правилами: одиночно «Разобрать текст», пакет ai
  p = await page(b); await p.fill('#paste-zone', TEXT); await p.click('#text-next'); await p.waitForSelector('#step-3:not([hidden])');
  await p.click('#go'); await p.waitForFunction(() => window.__an.length);
  const ind3 = (await p.evaluate(() => window.__an)).at(-1);
  const bat3 = await batch(b, 'ai', addText);
  cmp('ТЕКСТ правила:', ind3, bat3);
  await b.close(); if (bad) { console.log('РАСХОЖДЕНИЙ:', bad); process.exit(1); } console.log('OK: результаты совпадают'); })().catch((e) => { console.log('FAIL', e); process.exit(1); });
