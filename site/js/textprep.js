/* Подготовка распознанного текста перед разбором состава.
   1. Скриншоты сайтов и маркетплейсов: блоки «Похожие товары», «Вы смотрели», «Отзывы»… содержат составы ДРУГИХ
      товаров — их нужно убрать, иначе за состав принимается первый попавшийся «Состав:».
   2. Основа дозировки: «Содержание в 2 капсулах», «в суточной дозе», «Serving size: 2 capsules» — количества указаны
      не на одну капсулу; при «по 2 капсулы в день» умножать их ещё раз на 2 нельзя. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.BadTextPrep = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  // заголовок блока сайта, не относящегося к товару (строка целиком или с числом: «Отзывы 125»)
  const NOISE = new RegExp("^\\s*(?:" + [
    "похожие(?: товары)?", "вы (?:недавно )?смотрели", "недавно просмотренные", "с этим товаром (?:часто )?покупают",
    "покупают вместе", "часто покупают вместе", "рекомендуем", "рекомендуем (?:также|посмотреть)", "рекомендации для вас",
    "вам может понравиться", "вам также (?:может понравиться|понравится)", "отзывы(?: покупателей| о товаре)?", "вопросы(?: и ответы| о товаре)?",
    "реклама", "спонсорские товары", "товары (?:партн[её]ров|продавца)", "другие товары(?: продавца| бренда)?", "смотрите также",
    "аналоги", "ещё из категории", "популярное в категории", "similar (?:products|items)", "customers (?:also )?(?:bought|viewed)",
    "you may also like", "frequently bought together", "(?:customer )?reviews", "sponsored(?: products)?", "related products",
    "benzer ürünler", "değerlendirmeler", "yorumlar",
  ].join("|") + ")(?:\\s*[:(]?\\s*\\d[\\d\\s]*\\)?)?\\s*:?\\s*$", "i");
  // заголовок раздела самого товара — на нём блок «шума» заканчивается
  const PRODUCT = /^\s*(?:о товаре|описание|характеристики|информация о товаре|подробнее о товаре|состав|ингредиенты|способ применения|рекомендации по применению|применение|противопоказания|условия хранения|срок годности|изготовитель|производитель|product details|description|ingredients|supplement facts|directions|suggested use|açıklama|içindekiler|kullanım)(?![\p{L}])/iu;

  /** Убрать из текста скриншота блоки сайта с чужими товарами. → { text, removed: [заголовки] } */
  function stripWebNoise(text) {
    const out = [], removed = [];
    let skipping = false;
    for (const line of String(text).split(/\r?\n/)) {
      const t = line.trim();
      if (t.length <= 60 && NOISE.test(t)) { skipping = true; removed.push(t.replace(/\s*:?\s*$/, "")); continue; }
      // конец блока — отдельный заголовок раздела товара («О товаре», «Характеристики»), а не строка «Состав: … 500 мг» чужого товара
      if (skipping && PRODUCT.test(t) && t.replace(/[\s:|]+$/, "").length <= 40 && !/\d/.test(t)) skipping = false;
      if (!skipping) out.push(line);
    }
    return { text: out.join("\n").replace(/\n{3,}/g, "\n\n").trim(), removed };
  }

  const UNIT = "(таблет|капсул|саше|пакет|драже|порци|пастил|мерн|стик|флакон|ампул|tablet|capsule|softgel|serving|scoop|sachet|kaps[üu]l|tablet)";

  /** Приёмов (единиц) в сутки: «по 2 капсулы 2 раза в день» → 4. */
  function perDay(text) {
    for (const sent of String(text).split(/[.;\n]/)) {
      const s = sent.toLowerCase();
      if (!/(в день|в сутки|ежедневно|daily|per day|a day|günde)/.test(s)) continue;
      const m = s.match(new RegExp("(?:по|take|принимать)\\s*(\\d+)\\s*" + UNIT, "u"));
      const k = s.match(/(\d+)\s*(раз|раза|times|kez)/);
      if (m) return { n: (+m[1]) * (k ? +k[1] : 1), from: sent.trim() };
    }
    return null;
  }

  /** На сколько единиц указаны количества: «Содержание в 2 капсулах» → 2, «в суточной дозе» → daily. */
  function doseBasis(text) {
    const t = String(text);
    // «содержание в суточной дозе», «состав суточной дозы», «amount per daily serving» — но не «не превышать суточную дозу»
    let daily = null;
    for (const d of t.matchAll(/(?:в\s+)?суточн\p{L}+\s+доз\p{L}*|daily (?:dose|serving)/giu)) {
      const before = t.slice(Math.max(0, d.index - 30), d.index);
      if (/(содерж\p{L}*|состав\p{L}*|amount per|per)\s*(?:\S+\s+)?$/iu.test(before) || /^в\s/i.test(d[0])) { daily = d[0]; break; }
    }
    let m = t.match(new RegExp("(?:содержани\\p{L}*|содержится|состав\\s+содержимого|содержимое|в)\\s+(?:в\\s+)?(\\d+)\\s*" + UNIT + "\\p{L}*", "iu"))
      || t.match(new RegExp("serving size\\s*:?\\s*(\\d+)\\s*" + UNIT + "\\p{L}*", "iu"))
      || t.match(new RegExp("(?:per|in)\\s+(\\d+)\\s*" + UNIT + "\\p{L}*", "iu"))
      || t.match(new RegExp("(\\d+)\\s*" + UNIT + "\\p{L}*\\s*(?:içerir|de|da)(?![\\p{L}])", "iu"));
    if (m && +m[1] >= 1) return { n: +m[1], from: m[0].trim() };
    if (daily) return { daily: true, from: daily.trim() };
    return null;
  }

  /** Итог для проверки: приёмов в сутки с учётом основы дозировки. → { perDay, perUnit, note } */
  function dosing(text) {
    const g = perDay(text), b = doseBasis(text);
    if (b && b.daily) return { perDay: 1, perUnit: false, note: `Количества указаны на суточную дозу («${b.from}»)`, from: g && g.from };
    if (b && b.n > 1) {
      const per = g ? Math.max(1, Math.round((g.n / b.n) * 100) / 100) : 1;
      return { perDay: per, perUnit: true, note: `Количества указаны на ${b.n} ед. («${b.from}»)${g ? `; принимается ${g.n} в сутки → ${per} раз(а) по ${b.n}` : ""}`, from: g && g.from };
    }
    return { perDay: g ? g.n : 1, perUnit: true, note: "", from: g && g.from, found: !!g };
  }

  return { stripWebNoise, perDay, doseBasis, dosing };
});
