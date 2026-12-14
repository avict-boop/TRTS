/* Пакетная проверка: разбор загруженного в список продуктов.
   Один файл — один продукт; в ZIP-архиве или выбранной папке одна подпапка — один продукт (например, фото лицевой
   и оборотной стороны). Текст с несколькими составами делится строкой «---».
   Источник продукта: { kind: "image", file } — распознаётся; { kind: "text", text } — проверяется сразу. */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.BadIntake = api;
})(typeof self !== "undefined" ? self : this, function (root) {
  "use strict";
  const IMAGE = /\.(jpe?g|png|webp|gif|bmp|heic|heif|tiff?)$/i, TEXT = /\.(txt|md|csv|tsv|text)$/i;
  const JUNK = /(^|\/)(__MACOSX|\.DS_Store|Thumbs\.db|desktop\.ini)(\/|$)|(^|\/)\.[^/]+$/i;
  const MAX_ITEMS = 300, MAX_PDF_PAGES = 8;
  const SPLIT = /^\s*(?:-{3,}|={3,}|_{3,})\s*$/m;
  const MIME = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", bmp: "image/bmp",
    heic: "image/heic", heif: "image/heif", tif: "image/tiff", tiff: "image/tiff" };

  const base = (path) => String(path).split("/").pop();
  const stem = (path) => base(path).replace(/\.[^.]+$/, "") || base(path);
  const ext = (path) => (/\.([^.\/]+)$/.exec(path) || [, ""])[1].toLowerCase();
  const decodeText = (bytes) => {
    const utf = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    // файлы из Windows часто в cp1251: много «�» — пробуем её
    if ((utf.match(/�/g) || []).length > 3) { try { return new TextDecoder("windows-1251").decode(bytes); } catch { /* нет кодировки */ } }
    return utf.replace(/^﻿/, "");
  };
  /** Несколько составов в одном тексте, разделённых строкой «---». */
  const splitTexts = (text) => String(text).split(SPLIT).map((t) => t.trim()).filter((t) => t.length >= 10);

  /** Текст документа Word (.docx): абзацы — строками, ячейки таблиц — через «|». */
  function docxText(bytes, fflate) {
    const files = fflate.unzipSync(bytes, { filter: (f) => f.name === "word/document.xml" });
    const xml = files["word/document.xml"] ? new TextDecoder().decode(files["word/document.xml"]) : "";
    if (!xml) throw new Error("в документе Word не найден текст");
    const unesc = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
    return unesc(xml
      .replace(/<w:(instrText|delText)[^>]*>[\s\S]*?<\/w:\1>/g, "")            // коды полей и удалённый при правке текст
      .replace(/<w:tc[ >][\s\S]*?<\/w:tc>/g, (cell) => cell.replace(/<\/w:p>/g, " "))   // ячейка таблицы — одной строкой
      .replace(/<w:tab\/>/g, "\t").replace(/<w:br[^>]*\/>/g, "\n")
      .replace(/<\/w:tc>/g, " | ").replace(/<\/w:tr>/g, "\n").replace(/<\/w:p>/g, "\n")
      .replace(/<[^>]+>/g, ""))
      .replace(/[ \t]*\|[ \t]*\n/g, "\n").replace(/ {2,}/g, " ").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  /** Текст страницы PDF по координатам: куски одной высоты — в строку слева направо (в PDF они идут не по порядку),
      большой промежуток — граница столбца таблицы «|». */
  function pageText(items) {
    const parts = items.filter((it) => it.str && it.str.trim()).map((it) => ({ s: it.str, x: it.transform[4], y: it.transform[5],
      w: it.width || 0, h: Math.hypot(it.transform[0], it.transform[1]) || 10 }));
    parts.sort((a, b) => b.y - a.y || a.x - b.x);
    const lines = [];
    for (const p of parts) {
      const line = lines[lines.length - 1];
      if (line && Math.abs(line.y - p.y) <= Math.max(2, p.h * 0.35)) line.parts.push(p); else lines.push({ y: p.y, parts: [p] });
    }
    return lines.map((l) => {
      l.parts.sort((a, b) => a.x - b.x);
      let out = "", end = null;
      for (const p of l.parts) {
        if (end !== null) { const gap = p.x - end; out += gap > p.h * 1.8 ? " | " : gap > p.h * 0.12 ? " " : ""; }
        out += p.s; end = p.x + p.w;
      }
      return out.replace(/\s+/g, " ").trim();
    }).join("\n");
  }

  /** PDF: текстовый слой — текстом; страницы без текста (скан, картинка, текст в кривых) — изображениями для распознавания.
      В смешанном PDF растровая страница не теряется; страницы сверх предела перечисляются в «пропущено». */
  async function renderPage(doc, i, name) {
    const page = await doc.getPage(i), vp0 = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: Math.min(3, 2000 / Math.max(vp0.width, vp0.height)) });
    const c = document.createElement("canvas"); c.width = vp.width; c.height = vp.height;
    await page.render({ canvasContext: c.getContext("2d"), viewport: vp }).promise;
    const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.9));
    return new File([blob], `${stem(name)}-стр${i}.jpg`, { type: "image/jpeg" });
  }
  /** Текст страницы PDF, которого не видно: невидимый слой (режим отрисовки 3 — так сканер кладёт распознанный текст
      под картинку) или текст под картинкой, нарисованной позже всего текста (в макете остался старый слой).
      → "invisible" | "covered" | null. Белые прямоугольники поверх текста не распознаются. */
  async function hiddenText(page, items, OPS) {
    if (!OPS || typeof page.getOperatorList !== "function") return null;
    const { fnArray, argsArray } = await page.getOperatorList();
    const SHOW = new Set([OPS.showText, OPS.showSpacedText, OPS.nextLineShowText, OPS.nextLineSetSpacingShowText]);
    const IMG = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageXObjectRepeat, OPS.paintInlineImageXObjectGroup]);
    const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
      m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
    let mode = 0, ctm = [1, 0, 0, 1, 0, 0], shown = 0, invisible = 0;
    const stack = [], over = [];     // over — рамки картинок, нарисованных после последнего текста
    for (let i = 0; i < fnArray.length; i++) {
      const fn = fnArray[i], a = argsArray[i] || [];
      if (fn === OPS.save || fn === OPS.paintFormXObjectBegin) {
        stack.push([mode, ctm]);
        if (fn === OPS.paintFormXObjectBegin && Array.isArray(a[0]) && a[0].length === 6) ctm = mul(ctm, a[0]);
      } else if (fn === OPS.restore || fn === OPS.paintFormXObjectEnd) { const s = stack.pop(); if (s) [mode, ctm] = s; }
      else if (fn === OPS.transform && a.length === 6) ctm = mul(ctm, a);
      else if (fn === OPS.setTextRenderingMode) mode = a[0];
      else if (SHOW.has(fn)) {
        const glyphs = a[a.length - 1];
        const n = Array.isArray(glyphs) ? glyphs.filter((g) => g && typeof g === "object").length : 0;
        shown += n;
        if (mode === 3 || mode === 7) invisible += n;
        if (n) over.length = 0;      // текст поверх картинки виден
      } else if (IMG.has(fn) && shown) {
        const xs = [0, ctm[0], ctm[2], ctm[0] + ctm[2]].map((x) => x + ctm[4]), ys = [0, ctm[1], ctm[3], ctm[1] + ctm[3]].map((y) => y + ctm[5]);
        over.push([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
      }
    }
    if (shown && invisible / shown >= 0.5) return "invisible";
    if (!over.length) return null;
    let all = 0, under = 0;
    for (const it of items) {
      const n = ((it.str || "").match(/\p{L}/gu) || []).length;
      if (!n) continue;
      all += n;
      const x = it.transform[4], y = it.transform[5];
      if (over.some(([x0, y0, x1, y1]) => x >= x0 - 1 && x <= x1 + 1 && y >= y0 - 1 && y <= y1 + 1)) under += n;
    }
    return all && under / all >= 0.5 ? "covered" : null;
  }
  /** Предупреждение о скрытом тексте PDF для пользователя: [{page, kind}] → строка или "". */
  function hiddenNote(hidden) {
    if (!hidden || !hidden.length) return "";
    const pages = (k) => hidden.filter((h) => h.kind === k).map((h) => h.page);
    const inv = pages("invisible"), cov = pages("covered"), st = (p) => `стр. ${p.join(", ")}`;
    return "Внимание: " + [
      inv.length ? `на ${st(inv)} текст — невидимый слой распознавания под изображением (так сохраняют сканы): он мог устареть или содержать ошибки распознавания` : "",
      cov.length ? `на ${st(cov)} текст закрыт изображением, нарисованным поверх: в макете мог остаться старый слой` : "",
    ].filter(Boolean).join("; ") + ". Сверьте числа с изображением страницы или распознайте её ИИ как фото.";
  }
  const pdfAssets = () => typeof document === "undefined" ? {} : {
    wasmUrl: new URL("js/vendor/pdfjs-wasm/", document.baseURI).href, iccUrl: new URL("js/vendor/pdfjs-iccs/", document.baseURI).href };
  /** opts.preview — страницы с текстом тоже как изображения (previews): сверить текстовый слой с видимым макетом. */
  async function pdfSources(bytes, name, pdfjs, skipped = [], opts = {}) {
    // pdf.js 6: шрифты PDF не компилируются в код (CVE-2024-4367 закрыта); wasm — картинки JBIG2/JPEG 2000 и цвет ICC
    const doc = await pdfjs.getDocument({ data: bytes, ...pdfAssets() }).promise;
    const texts = [], hidden = [];
    const letters = (t) => (t.match(/\p{L}/gu) || []).length;
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i), items = (await page.getTextContent()).items, text = pageText(items);
      texts.push(text);
      const kind = letters(text) >= 40 ? await hiddenText(page, items, pdfjs.OPS).catch(() => null) : null;
      if (kind) hidden.push({ page: i, kind });
    }
    const hasText = letters(texts.join("")) >= 40;
    const raster = texts.map((t, i) => i + 1).filter((n) => !hasText || letters(texts[n - 1]) < 40);
    const out = hasText ? [{ kind: "text", text: texts.join("\n\n").trim(), name, layout: true,
      pages: texts.map((t, i) => i + 1).filter((n) => letters(texts[n - 1]) >= 40), hidden }] : [];
    for (const i of raster.slice(0, MAX_PDF_PAGES))
      out.push({ kind: "image", file: await renderPage(doc, i, name), name: `${name}, стр. ${i}`, page: i });
    if (opts.preview && hasText) {
      out[0].previews = [];
      for (const i of out[0].pages.slice(0, MAX_PDF_PAGES)) out[0].previews.push({ file: await renderPage(doc, i, name), page: i });
    }
    if (raster.length > MAX_PDF_PAGES)
      skipped.push(`${name}: страницы без текста ${raster.slice(MAX_PDF_PAGES).join(", ")} не обработаны (не более ${MAX_PDF_PAGES} страниц-изображений из одного файла)`);
    return out;
  }

  /** Один файл (или запись архива) → источники. Неизвестные типы пропускаются с пометкой. */
  async function fileSources(name, getBytes, file, libs, skipped, opts = {}) {
    const e = ext(name);
    if (IMAGE.test(name)) return [{ kind: "image", file: file || new File([await getBytes()], base(name), { type: MIME[e] || "image/jpeg" }), name: base(name) }];
    if (TEXT.test(name)) return splitTexts(decodeText(await getBytes())).map((text, i, all) => ({ kind: "text", text, name: base(name), part: all.length > 1 ? i + 1 : 0 }));
    if (e === "docx") return [{ kind: "text", text: docxText(await getBytes(), await libs.fflate()), name: base(name), layout: true }];
    if (e === "pdf") return pdfSources(await getBytes(), base(name), await libs.pdfjs(), skipped, opts);
    skipped.push(`${base(name)} — формат не поддерживается`);
    return [];
  }

  /** Сгруппировать пути: файлы верхнего уровня — каждый отдельно, подпапка первого уровня — один продукт. */
  function groupPaths(paths) {
    const parts = paths.map((p) => p.split("/").filter(Boolean));
    // общая корневая папка (архив «Этикетки/…») — не считаем её продуктом
    while (parts.length && parts.every((p) => p.length > 1 && p[0] === parts[0][0])) parts.forEach((p) => p.shift());
    const groups = new Map();
    paths.forEach((path, i) => {
      const p = parts[i], key = p.length > 1 ? "dir:" + p[0] : "file:" + path;
      if (!groups.has(key)) groups.set(key, { name: p.length > 1 ? p[0] : stem(path), paths: [] });
      groups.get(key).paths.push(path);
    });
    return [...groups.values()];
  }

  /** Список загруженных файлов (выбор, перетаскивание, папка) → продукты { name, sources }. */
  async function fromFiles(fileList, libs, opts = {}) {
    const items = [], skipped = [];
    const files = [...fileList].filter((f) => !JUNK.test(f.webkitRelativePath || f.name));
    const loose = [], foldered = [];
    for (const f of files) (f.webkitRelativePath && f.webkitRelativePath.includes("/") ? foldered : loose).push(f);
    for (const f of loose) {
      if (ext(f.name) === "zip") { const r = await fromZip(new Uint8Array(await f.arrayBuffer()), libs, stem(f.name)); items.push(...r.items); skipped.push(...r.skipped); continue; }
      const src = await fileSources(f.name, async () => new Uint8Array(await f.arrayBuffer()), f, libs, skipped, opts).catch((e) => { skipped.push(`${f.name} — ${e.message}`); return []; });
      items.push(...splitItem(stem(f.name), src));
    }
    if (foldered.length) {
      const byPath = new Map(foldered.map((f) => [f.webkitRelativePath, f]));
      for (const g of groupPaths([...byPath.keys()])) {
        const src = [];
        for (const p of g.paths.sort()) src.push(...await fileSources(p, async () => new Uint8Array(await byPath.get(p).arrayBuffer()), byPath.get(p), libs, skipped)
          .catch((e) => { skipped.push(`${base(p)} — ${e.message}`); return []; }));
        if (src.length) items.push({ name: g.name, sources: src });
      }
    }
    return { items: items.slice(0, MAX_ITEMS), skipped, truncated: items.length > MAX_ITEMS };
  }

  /** Текстовый файл с несколькими составами («---») — несколько продуктов. */
  function splitItem(name, src) {
    if (src.length > 1 && src.every((s) => s.kind === "text" && s.part)) return src.map((s) => ({ name: `${name} — ${s.part}`, sources: [s] }));
    return src.length ? [{ name, sources: src }] : [];
  }

  async function fromZip(bytes, libs, zipName) {
    const fflate = await libs.fflate(), skipped = [];
    let entries;
    try { entries = fflate.unzipSync(bytes); } catch (e) { throw new Error(`архив «${zipName}» не открылся: ${e.message}`); }
    const paths = Object.keys(entries).filter((p) => !p.endsWith("/") && !JUNK.test(p) && entries[p].length);
    const items = [];
    for (const g of groupPaths(paths)) {
      const src = [];
      for (const p of g.paths.sort()) {
        if (ext(p) === "zip") { skipped.push(`${base(p)} — архив внутри архива не открывается`); continue; }
        src.push(...await fileSources(p, async () => entries[p], null, libs, skipped).catch((e) => { skipped.push(`${base(p)} — ${e.message}`); return []; }));
      }
      if (g.paths.length === 1) items.push(...splitItem(g.name, src));
      else if (src.length) items.push({ name: g.name, sources: src });
    }
    return { items, skipped };
  }

  /** Вставленный текст: несколько составов, разделённых строкой «---». */
  const fromText = (text) => splitTexts(text).map((t, i) => ({ name: `Текст ${i + 1}`, sources: [{ kind: "text", text: t, name: "вставленный текст" }] }));

  return { fromFiles, fromZip, fromText, splitTexts, docxText, pageText, groupPaths, decodeText, hiddenText, hiddenNote };
});
