/* Простая запись файла Excel (.xlsx): листы со строками, жирный заголовок, фильтр, закреплённая шапка,
   ширина столбцов, перенос текста и цвет ячеек. Архив собирает fflate. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.BadXlsx = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
  const col = (i) => { let s = ""; for (i++; i; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s; return s; };
  // стили: 0 — обычный, 1 — заголовок, 2 — перенос, 3/4/5 — красный/жёлтый/зелёный фон, 6 — число
  const FILLS = { critical: 3, warning: 4, ok: 5 };

  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="6"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFE2EFE7"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFFBECEB"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFFDF2DC"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFE4F1E9"/></patternFill></fill></fills>
<borders count="2"><border/><border><bottom style="thin"><color rgb="FFCBD4CD"/></bottom></border></borders>
<cellStyleXfs count="1"><xf/></cellStyleXfs>
<cellXfs count="7">
<xf applyAlignment="1"><alignment vertical="top"/></xf>
<xf fontId="1" fillId="2" borderId="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf fontId="1" fillId="3" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf fontId="1" fillId="4" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf fontId="1" fillId="5" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf applyAlignment="1"><alignment vertical="top" horizontal="right"/></xf>
</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

  /** Лист: { name, columns: [{ title, width, wrap?, num? }], rows: [[значение | { v, fill }]] }. */
  function sheetXml(sh) {
    const head = `<row r="1">${sh.columns.map((c, i) => `<c r="${col(i)}1" t="inlineStr" s="1"><is><t>${esc(c.title)}</t></is></c>`).join("")}</row>`;
    const body = sh.rows.map((row, r) => `<row r="${r + 2}">${row.map((cell, i) => {
      const v = cell && typeof cell === "object" ? cell.v : cell, c = sh.columns[i] || {};
      const s = cell && cell.fill ? FILLS[cell.fill] : c.num ? 6 : c.wrap ? 2 : 0, ref = `${col(i)}${r + 2}`;
      if (v == null || v === "") return `<c r="${ref}" s="${s}"/>`;
      if (typeof v === "number" && isFinite(v)) return `<c r="${ref}" s="${s}"><v>${v}</v></c>`;
      return `<c r="${ref}" t="inlineStr" s="${s}"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
    }).join("")}</row>`).join("");
    const last = `${col(sh.columns.length - 1)}${sh.rows.length + 1}`;
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
<cols>${sh.columns.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width || 14}" customWidth="1"/>`).join("")}</cols>
<sheetData>${head}${body}</sheetData><autoFilter ref="A1:${last}"/></worksheet>`;
  }

  /** Книга Excel из листов → байты .xlsx. */
  function build(sheets, fflate) {
    const enc = (s) => fflate.strToU8(s);
    const names = sheets.map((s, i) => esc(String(s.name || `Лист${i + 1}`).replace(/[\\/?*[\]:]/g, " ").slice(0, 31)));
    const files = {
      "[Content_Types].xml": enc(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("\n")}
</Types>`),
      "_rels/.rels": enc(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
      "xl/workbook.xml": enc(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>${names.map((n, i) => `<sheet name="${n}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets>
<definedNames>${names.map((n, i) => `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">'${n}'!$A$1:$${col(sheets[i].columns.length - 1)}$${sheets[i].rows.length + 1}</definedName>`).join("")}</definedNames></workbook>`),
      "xl/_rels/workbook.xml.rels": enc(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("\n")}
<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`),
      "xl/styles.xml": enc(styles),
    };
    sheets.forEach((sh, i) => { files[`xl/worksheets/sheet${i + 1}.xml`] = enc(sheetXml(sh)); });
    return fflate.zipSync(files, { level: 6 });
  }

  return { build, col };
});
