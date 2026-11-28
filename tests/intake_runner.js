// Разбор загруженного для пакетной проверки (site/js/intake.js) и запись Excel (site/js/xlsx.js) — в Node.
const fs = require("fs"), path = require("path");
const fflate = require("../site/js/vendor/fflate.min.js");
const I = require("../site/js/intake.js"), X = require("../site/js/xlsx.js");
const libs = { fflate: async () => fflate, pdfjs: async () => { throw new Error("PDF в Node не проверяется"); } };
const [docxPath, outXlsx] = process.argv.slice(2);
(async () => {
  const out = {};
  const enc = (s) => fflate.strToU8(s);
  const cp1251 = Buffer.from([0xD1, 0xEE, 0xF1, 0xF2, 0xE0, 0xE2, 0x3A, 0x20, 0xF6, 0xE8, 0xED, 0xEA, 0x20, 0x31, 0x30, 0x20, 0xEC, 0xE3]); // «Состав: цинк 10 мг»
  const zip = fflate.zipSync({
    "Этикетки/Просеив/лицевая.jpg": new Uint8Array([0xff, 0xd8, 0xff, 1]),
    "Этикетки/Просеив/оборот.png": new Uint8Array([0x89, 0x50, 1]),
    "Этикетки/Просеив/состав.txt": enc("Состав: инозит"),
    "Этикетки/два.txt": enc("Состав: цинк 10 мг\n---\nСостав: магний 100 мг"),
    "Этикетки/windows.txt": new Uint8Array(cp1251),
    "Этикетки/D3.docx": new Uint8Array(fs.readFileSync(docxPath)),
    "Этикетки/прайс.xls": enc("x"),
    "Этикетки/вложенный.zip": enc("x"),
    "Этикетки/.DS_Store": enc("x"),
    "__MACOSX/Этикетки/._лицевая.jpg": enc("x"),
  });
  const r = await I.fromZip(zip, libs, "архив");
  out.items = r.items.map((i) => [i.name, i.sources.map((s) => s.kind).join("+")]);
  out.skipped = r.skipped;
  out.windows = r.items.find((i) => i.name === "windows").sources[0].text;
  out.docx = r.items.find((i) => i.name === "D3").sources[0].text;
  out.pasted = I.fromText("Состав: цинк 10 мг\n---\nСостав: магний 100 мг\n---\n").map((i) => i.name);
  out.groups = I.groupPaths(["a.jpg", "Папка/b.jpg", "Папка/c.txt", "d.pdf"]).map((g) => [g.name, g.paths.length]);
  fs.writeFileSync(outXlsx, X.build([{ name: "Сводка", columns: [{ title: "Продукт", width: 30 }, { title: "Итог" }, { title: "Нарушений", num: true }],
    rows: [["«Просеив Ф»", { v: "Не соответствует", fill: "critical" }, 2], ["Цинк <&>", { v: "Соответствует", fill: "ok" }, 0]] }], fflate));
  process.stdout.write(JSON.stringify(out));
})().catch((e) => { console.error(e); process.exit(1); });
