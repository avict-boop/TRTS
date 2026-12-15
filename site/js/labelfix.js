/* Исправленный текст этикетки: в исходный текст вставляются готовые формулировки недостающих сведений
   (из проверки этикетки — report.label_checks), сокращение «БАД» заменяется полным названием,
   опечатки, найденные ИИ, — исправленным словом. Результат — отрезки для показа с подсветкой и чистый текст.

   Что вставить нельзя (сведения есть, но неверные: нет страны в адресе, нет функции у пищевой добавки…),
   собирается отдельным списком «Исправить вручную». */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.BadLabelFix = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const low = (s) => s.toLowerCase().replace(/ё/g, "е");
  const lineEnd = (text, pos) => { const i = text.indexOf("\n", pos); return i < 0 ? text.length : i; };

  /** Где в тексте состав: от надписи «Состав» (или первого компонента) до конца этой строки. */
  function compositionRange(text, ingredients = []) {
    const l = low(text);
    let start = -1;
    const m = /(?<![а-я])(состав|ингредиенты)(?![а-я])/u.exec(l);
    if (m) start = m.index;
    else for (const i of ingredients) {
      const k = l.indexOf(low(String(i.raw || i.name || "")).slice(0, 30));
      if (k >= 0 && (start < 0 || k < start)) start = k;
    }
    if (start < 0) return null;
    return { start, end: lineEnd(text, start) };
  }

  // числа и единицы фрагмента: «100 мкг» → «100|мкг»
  const amountSig = (s) => [...String(s).toLowerCase().matchAll(/\d+(?:[.,]\d+)?|мкг|мг|ме(?![а-яё])|кое|%|(?<![а-яё])г(?![а-яё])/gu)]
    .map((m) => m[0].replace(",", ".")).join("|");
  /** Меняет ли правка число или единицу. */
  const changesAmount = (a, b) => amountSig(a) !== amountSig(b);

  /**
   * @param {string} text исходный текст этикетки
   * @param {Array} items report.label_checks
   * @param {{ingredients?: Array, typos?: Array<{wrong: string, right: string}>}} opts
   * @returns {{segments: Array<{t: "text"|"ins"|"del", s: string}>, plain: string, edits: number, manual: Array}}
   */
  function build(text, items, opts = {}) {
    text = String(text || "");
    const edits = [], manual = [];
    // «после наименования» — после строки с видом продукции («БАД к пище»), иначе после первой строки
    const firstLineEnd = (() => {
      const m = /биологически активн|(?<=(?:^|\n)[ \t]*)БАД(?![А-Яа-яЁё])/iu.exec(text);   // вид продукции, а не «…употреблении БАД…»
      if (m && text.slice(0, m.index).split("\n").length <= 3) return lineEnd(text, m.index);
      const k = text.search(/\S/u); return k < 0 ? 0 : lineEnd(text, k);
    })();
    // одна и та же фраза не вставляется дважды («Содержит подсластитель» — и для подсластителей, и для сахароспиртов)
    const seen = new Set();
    const fresh = (fix) => fix.split(/(?<=[.!?])\s+/u).filter((x) => { const k = low(x).trim(); if (!k || seen.has(k)) return false; seen.add(k); return true; }).join(" ");
    const comp = compositionRange(text, opts.ingredients);
    for (const it of items || []) {
      if (it.status === "advice" && it.id === "label_bad_status") {
        // «БАД к пище» → «биологически активная добавка к пище» (без повтора «к пище»); в начале строки — с заглавной
        const m = /(?<=(?:^|\n)[ \t]*)БАД(?![А-Яа-яЁё])(\s+к\s+пище)?/u.exec(text);
        if (m) {
          const atStart = m.index === 0 || /[\n.!?]\s*$/u.test(text.slice(Math.max(0, m.index - 3), m.index));
          edits.push({ pos: m.index, len: m[0].length, s: (atStart ? "Б" : "б") + "иологически активная добавка к пище", order: edits.length });
          continue;
        }
        // «БАД» только внутри фразы («При употреблении БАД…») — вид продукции добавляется после наименования
        const f = fresh("Биологически активная добавка к пище.");
        const k = text.search(/\S/u);
        if (f) edits.push({ pos: k < 0 ? 0 : lineEnd(text, k), len: 0, s: "\n" + f, order: edits.length });
        continue;
      }
      if (it.status === "advice" && it.missing && it.fix && it.where !== "none") { /* вставить, как и ошибку */ }
      else if (it.status !== "fail") continue;
      if (!it.missing || !it.fix || it.where === "none") { manual.push({ title: it.title, message: it.message, fix: it.fix }); continue; }
      let pos, s = fresh(it.fix);
      if (!s) continue;
      if (it.where === "after_name") { pos = firstLineEnd; s = "\n" + s; }
      else if (it.where === "before_composition" && comp && !/^(состав|ингредиенты)/u.test(low(text.slice(comp.start)))) { pos = comp.start; }
      else if (it.where === "after_composition" && comp) { pos = comp.end; s = "\n" + s; }
      else { pos = text.length; s = "\n" + s; }
      edits.push({ pos, len: 0, s, order: edits.length });
    }
    for (const ty of opts.typos || []) {
      if (!ty || !ty.wrong || !ty.right || ty.wrong === ty.right) continue;
      // «опечатка», меняющая число или единицу («100 мкг» → «10 мкг»), — не опечатка, а другое количество: только вручную
      if (changesAmount(ty.wrong, ty.right)) {
        manual.push({ title: "Исправление числа или единицы", message: `ИИ предлагает заменить «${ty.wrong}» на «${ty.right}» — меняется количество`,
          fix: "Сверьте с рецептурой и документами; если это действительно опечатка — исправьте вручную" });
        continue;
      }
      const k = text.indexOf(ty.wrong);
      if (k >= 0 && !edits.some((e) => e.len && k < e.pos + e.len && e.pos < k + ty.wrong.length))
        edits.push({ pos: k, len: ty.wrong.length, s: ty.right, order: edits.length });
    }
    edits.sort((a, b) => a.pos - b.pos || a.order - b.order);
    const segments = [];
    let cur = 0, plain = "";
    const push = (t, s) => { if (!s) return; const last = segments[segments.length - 1]; if (last && last.t === t) last.s += s; else segments.push({ t, s }); };
    for (const e of edits) {
      if (e.pos < cur) continue;                         // пересекается с уже применённой правкой
      push("text", text.slice(cur, e.pos)); plain += text.slice(cur, e.pos);
      if (e.len) push("del", text.slice(e.pos, e.pos + e.len));
      push("ins", e.s); plain += e.s;
      cur = e.pos + e.len;
    }
    push("text", text.slice(cur)); plain += text.slice(cur);
    return { segments, plain, edits: edits.length, manual };
  }

  return { build, compositionRange, changesAmount };
});
