// Скрытый текстовый слой PDF (site/js/intake.js → hiddenText): PDF из argv — через pdf.js 6 в Node; печатает JSON
// { имя файла: { hidden: [{page, kind}], note, text, skipped } } — skipped: ошибки pdf.js (например, старый Node).
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const I = require("../site/js/intake.js");

(async () => {
  const pdfjs = await import(pathToFileURL(path.join(__dirname, "..", "site", "js", "vendor", "pdf.min.mjs")).href);
  pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(path.join(__dirname, "..", "site", "js", "vendor", "pdf.worker.min.mjs")).href;
  const libs = { pdfjs: async () => pdfjs, fflate: async () => { throw new Error("не нужен"); } };
  const out = {};
  for (const p of process.argv.slice(2)) {
    const f = new File([fs.readFileSync(p)], path.basename(p), { type: "application/pdf" });
    const r = await I.fromFiles([f], libs);
    const src = r.items.flatMap((i) => i.sources).find((s) => s.kind === "text");
    out[path.basename(p)] = { hidden: src ? src.hidden : null, note: I.hiddenNote(src ? src.hidden : []), text: src ? src.text.slice(0, 80) : null, skipped: r.skipped };
  }
  process.stdout.write(JSON.stringify(out));
})().catch((e) => { console.error(e); process.exit(1); });
