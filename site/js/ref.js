/* Справочник: поиск и навигация по нормам, запрещённым компонентам, пищевым добавкам и растениям для детей.
 * Данные — те же справочники, что использует проверка (bad_checker/data/*.json).
 * Адреса: #check — проверка; #ref — справочник; #ref/n/<id> — вещество, #ref/p/<id> — запрещённый компонент,
 * #ref/a/<E-код> — пищевая добавка, #ref/c/<№> — растение для детей. Кнопка «Назад» работает. */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const norm = (s) => (window.BadEngine ? BadEngine.normalize(s) : String(s).toLowerCase());
  const PAGE = 60;

  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === "class") e.className = v;
      else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v);
    }
    for (const c of kids.flat()) if (c != null && c !== false) e.append(c);
    return e;
  }
  const fmt = (x) => {
    if (x == null) return "—";
    if (x >= 1e6) { const e = String(Math.trunc(x)).length - 1; return `${+(x / 10 ** e).toFixed(1)}×10^${e}`.replace(".", ","); }
    return (+x.toPrecision(4)).toLocaleString("ru-RU");
  };
  const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

  const CATS = [
    ["all", "Всё"], ["n", "Вещества и нормы"], ["p", "Запрещённое"], ["a", "Пищевые добавки"], ["c", "Растения для детей"],
  ];
  let DATA = null, INDEX = [], cat = "all", shown = PAGE;

  // ---------- индекс для поиска ---------------------------------------------------
  function buildIndex(d) {
    const out = [];
    const forms = d.special.forms_adult;
    for (const n of d.nutrients.items) {
      out.push({ type: "n", id: n.id, title: n.name, sub: n.group || "Без группы", group: n.group || "Прочее",
        terms: norm([n.name, n.official_name, ...(n.aliases || []), ...((forms[n.id] || {}).forms || [])].join(" | ")) });
    }
    const sev = { critical: "запрещено", warning: "ограничено", info: "проверить происхождение" };
    for (const p of d.prohibited.items) {
      const what = p.rule === "not_single_component" ? "не в однокомпонентных БАД" : sev[p.severity] || "запрещено";
      out.push({ type: "p", id: p.id, title: cap(p.names[0] || p.latin[0]), group: p.section ? `П. ${p.section}` : "Другие акты",
        sub: `${p.section ? "Прил. 7, п. " + p.section : "Единые требования, п. 55"} · ${what}${p.parts && p.parts !== "—" ? " · " + p.parts.toLowerCase() : ""}`,
        terms: norm([...p.names, ...p.latin, p.latin_source || ""].join(" | ")) });
    }
    for (const [code, name] of Object.entries(d.additives.permitted)) {
      const u = d.additives.usage[code];
      const status = !u ? "разрешена" : u.bad.length ? "разрешена в БАД" : u.general ? "разрешена (согласно ТД)" : "не предусмотрена для БАД";
      out.push({ type: "a", id: code, title: `${code} ${shortName(name)}`, group: "Пищевые добавки",
        sub: [status, ...(u ? [u.functions.join(", ")] : [])].join(" · "), terms: norm(`${code} ${code.replace("E", "е")} ${name}`) });
    }
    for (const [code, x] of Object.entries(d.additives.excluded || {})) {
      out.push({ type: "a", id: code, title: `${code} ${x.name}`, group: "Пищевые добавки", sub: "исключена из перечня разрешённых (2023)",
        terms: norm(`${code} ${code.replace("E", "е")} ${x.name}`) });
    }
    for (const b of d.additives.banned_names) {
      out.push({ type: "a", id: b.code, title: `${b.code} ${b.name}`, group: "Пищевые добавки", sub: "не разрешена (нет в прил. 2)",
        terms: norm(`${b.code} ${b.name} ${b.names.join(" ")}`) });
    }
    d.special.plants_children.forEach((p, i) => out.push({ type: "c", id: String(i + 1), title: p.ru, group: "Прил. 10",
      sub: `${p.latin} · ${p.parts}`, terms: norm(`${p.ru} ${p.latin} ${p.parts}`) }));
    return out;
  }
  const shortName = (s) => s.replace(/\s*\(.*$/s, "").replace(/\s+/g, " ").trim();

  /** Поиск по всем категориям: каждое слово запроса должно встретиться в названиях записи. */
  function searchAll(q) {
    const words = norm(q).split(" ").filter(Boolean);
    if (!words.length) return INDEX;
    const t0 = words.join(" ");
    const rank = (e) => { const t = norm(e.title); return t.startsWith(t0) ? 0 : t.includes(t0) ? 1 : 2; };
    return INDEX.filter((e) => words.every((w) => e.terms.includes(w)))
      .sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title, "ru"));
  }

  // ---------- список ---------------------------------------------------------------
  function renderList() {
    const q = $("ref-q").value;
    const all = searchAll(q);
    const res = cat === "all" ? all : all.filter((e) => e.type === cat);
    const counts = Object.fromEntries(CATS.map(([k]) => [k, 0]));
    for (const e of all) { counts[e.type]++; counts.all++; }
    $("ref-cats").replaceChildren(...CATS.map(([k, t]) => el("button", { type: "button", class: cat === k ? "on" : "",
      "aria-pressed": String(cat === k), onclick: () => { cat = k; shown = PAGE; renderList(); } }, `${t} (${counts[k]})`)));
    const list = el("ul", { class: "ref-list" });
    let group = null;
    for (const e of res.slice(0, shown)) {
      // без поиска — группы (витамины, макроэлементы, п. 1.1…) как оглавление
      if (!q.trim() && e.group !== group) { group = e.group; list.append(el("li", { class: "ref-group", role: "presentation" }, group)); }
      list.append(el("li", {}, el("a", { class: "ref-item", href: `#ref/${e.type}/${encodeURIComponent(e.id)}` },
        el("span", { class: "ref-title" }, e.title), q.trim() || e.sub !== group ? el("span", { class: "ref-sub" }, e.sub) : null)));
    }
    const extra = [];
    if (!res.length) extra.push(el("p", { class: "empty" }, "Ничего не найдено. Попробуйте другое написание, латинское название или E-код."));
    if (res.length > shown) extra.push(el("button", { type: "button", class: "btn ghost ref-more",
      onclick: () => { shown += PAGE * 3; renderList(); } }, `Показать ещё (${res.length - shown})`));
    $("ref-list").replaceChildren(list, ...extra);
    $("ref-status").textContent = q.trim() ? `Найдено: ${res.length}` : "";
  }

  // ---------- карточки --------------------------------------------------------------
  const row = (k, v) => (v == null || v === "" ? null : el("tr", {}, el("th", { scope: "row" }, k), el("td", {}, v)));
  const table = (...rows) => el("div", { class: "table-wrap" }, el("table", { class: "ref-table" }, el("tbody", {}, ...rows.filter(Boolean))));
  const section = (title, ...kids) => el("section", { class: "ref-sec" }, el("h3", {}, title), ...kids);
  const basis = (t) => el("p", { class: "ref-basis" }, "Основание: ", t);
  const list = (items) => el("ul", { class: "ref-ul" }, ...items.map((x) => el("li", {}, x)));

  function nutrientCard(n) {
    const d = DATA, u = n.unit;
    const bySex = (o) => o ? Object.entries(o).map(([k, v]) => `${fmt(v)} ${u} для ${k}`).join("; ") : null;
    const kids = [];
    kids.push(table(
      row("Группа", n.group),
      row("Адекватный уровень (АУП)", n.adequate_by_sex ? bySex(n.adequate_by_sex) : n.adequate != null ? `${fmt(n.adequate)} ${u} в сутки` : "не установлен"),
      row("Для % на этикетке (ТР ТС 022, прил. 2)", d.rules.label_reference && d.rules.label_reference.values[n.id] != null ? `${fmt(d.rules.label_reference.values[n.id])} ${u}` : null),
      row("Верхний допустимый уровень (ВДУ)", n.upper_by_sex ? bySex(n.upper_by_sex) : n.upper != null ? `${fmt(n.upper)} ${u} в сутки` : "не установлен"),
      row("ВДУ в СПП для спортсменов", n.upper_sport ? `${fmt(n.upper_sport)} ${u}` : null),
      row("Ограничение", n.sport_only ? "только в специализированной продукции для питания спортсменов" : null),
    ));
    if (n.min_15 && n.adequate) {
      kids.push(section("Допустимое содержание в суточной дозе БАД (взрослые)",
        el("p", { class: "ref-range" }, `от ${fmt(n.adequate * 0.15)} ${u}`, n.upper != null ? ` до ${fmt(n.upper_min ?? n.upper)} ${u}` : ""),
        el("p", { class: "hint" }, "Не менее 15% АУП и не более ВДУ" + (n.upper_min != null ? " (меньший из ВДУ для мужчин и женщин)" : "") + "."),
        basis("Единые сан.-эпид. требования, гл. II, разд. 1, п. 55 и прил. 5")));
    }
    const cn = d.special.child_norms[n.id];
    if (cn) {
      const lim = d.special.child_limits;
      const pct = lim.pct_100.includes(n.id) ? 100 : lim.pct_other;
      const ages = [["1-2", "1–2 года", lim.under3_pct], ["3-6", "3–6 лет", pct], ["7-10", "7–10 лет", pct],
        ["11-14m", "11–14 лет, мальчики", pct], ["11-14f", "11–14 лет, девочки", pct]];
      kids.push(section("БАД для детей",
        el("div", { class: "table-wrap" }, el("table", { class: "ref-table" },
          el("thead", {}, el("tr", {}, el("th", {}, "Возраст"), el("th", { class: "num" }, "Потребность"), el("th", { class: "num" }, "Не более в БАД"))),
          el("tbody", {}, ...ages.filter(([k]) => cn[k] != null).map(([k, t, p]) => el("tr", {}, el("td", {}, t),
            el("td", { class: "num" }, `${fmt(cn[k])} ${u}`), el("td", { class: "num" }, `${fmt(cn[k] * p / 100)} ${u} (${p}%)`)))))),
        el("p", { class: "hint" }, "До 3 лет — не более 50% потребности; 3–14 лет — 100% для витаминов A, D, селена, меди, цинка, йода, железа и 200% для остальных."),
        basis("Единые сан.-эпид. требования, гл. II, разд. 1, п. 55; МР 2.3.1.0253-21, табл. 21")));
    }
    const fa = d.special.forms_adult[n.id], fc = d.special.forms_child_under3[n.id];
    if (fa) kids.push(section("Разрешённые формы для БАД (взрослые)", list(fa.forms), basis("Единые сан.-эпид. требования, гл. II, разд. 1, прил. 7")));
    if (fc) kids.push(section("Формы для БАД для детей 1,5–3 лет", list(fc.forms), basis("Единые сан.-эпид. требования, гл. II, разд. 1, прил. 9")));
    const salts = (d.special.salts || []).filter((s) => s.nutrient === n.id);
    if (salts.length) {
      const share = (f) => String(Math.round(f * 1000) / 10).replace(".", ",");
      kids.push(section("Доля вещества в солях",
        el("div", { class: "table-wrap" }, el("table", { class: "ref-table" },
          el("thead", {}, el("tr", {}, el("th", {}, "Соль"), el("th", { class: "num" }, "Доля вещества"))),
          el("tbody", {}, ...salts.map((s) => el("tr", {}, el("td", {}, s.name),
            el("td", { class: "num" }, s.fraction ? (s.fraction[0] === s.fraction[1] ? share(s.fraction[0]) : `${share(s.fraction[0])}–${share(s.fraction[1])}`) + "%" : "непостоянна")))))),
        el("p", { class: "hint" }, "Нормы установлены для самого вещества. Если на этикетке указана масса соли, количество вещества считается по этой доле (в 100 мг соли с долей 16% — 16 мг вещества); "
          + "диапазон — от гидрата до безводной формы. «Непостоянна» — хелаты и комплексы: укажите количество вещества на этикетке."),
        basis("расчёт по химической формуле соли; нормы — Единые сан.-эпид. требования, прил. 5, п. 55")));
    }
    if (n.source_text) kids.push(section("Как в документе", table(row("АУП", n.source_text.adequate), row("ВДУ", n.source_text.upper)),
      basis(d.nutrients._meta.short_source)));
    if (n.note) kids.push(el("p", { class: "hint" }, n.note));
    if (n.aliases && n.aliases.length) kids.push(el("details", { class: "ref-aliases" },
      el("summary", {}, `Как ищется в составе (${n.aliases.length} названий)`), el("p", {}, n.aliases.join(", "))));
    return card(n.official_name || n.name, "Вещество", kids);
  }

  function prohibitedCard(p) {
    const what = p.rule === "not_single_component" ? "Не допускается в однокомпонентных БАД (в многокомпонентных — допустимо)"
      : p.severity === "info" ? "Требует подтверждения происхождения" : p.severity === "warning" ? "Ограничено" : "Запрещено для использования в БАД";
    const kids = [el("p", { class: "ref-status " + (p.severity === "critical" ? "bad" : "warn") }, what), table(
      row("Названия", p.names.join(", ")),
      row("Латинское название", p.latin_source || p.latin.slice(0, 4).join(", ")),
      row("Запрещённые части", p.parts && p.parts !== "—" ? p.parts : null),
      row("Категория", p.category),
      row("Пункт", p.section ? `Прил. 7, п. ${p.section}` : null),
      row("Исключения", p.exceptions ? p.exceptions.slice(0, 3).join(", ") : null),
    )];
    if (p.note) kids.push(el("p", {}, p.note));
    const other = p.latin.filter((l) => !(p.latin_source || "").toLowerCase().includes(l.toLowerCase()));
    if (other.length) kids.push(el("details", { class: "ref-aliases" }, el("summary", {}, `Другие названия (${other.length})`), el("p", {}, other.join(", "))));
    kids.push(basis(p.basis));
    return card(cap(p.names[0] || p.latin[0]), "Запрещённый или ограниченный компонент", kids);
  }

  function additiveCard(code) {
    const d = DATA.additives, name = d.permitted[code], banned = d.banned_names.find((b) => b.code === code);
    const excluded = (d.excluded || {})[code];
    if (excluded) {
      return card(`${code} ${excluded.name}`, "Пищевая добавка", [
        el("p", { class: "ref-status bad" }, "Исключена из перечня разрешённых — применение не допускается"),
        el("p", {}, `Пищевая добавка ${excluded.basis}.`), basis(d._meta.short_source)]);
    }
    if (!name) {
      return card(`${code} ${banned ? banned.name : ""}`, "Пищевая добавка", [
        el("p", { class: "ref-status bad" }, "Не входит в перечень разрешённых — применение не допускается"),
        basis(d._meta.short_source)]);
    }
    const u = d.usage[code];
    const kids = [table(row("Индекс", code), row("Наименование", name.replace(/\s+/g, " ")), row("Функции", u ? u.functions.join(", ") : null))];
    if (!u) kids.push(el("p", { class: "ref-status ok" }, "Разрешена; отдельных ограничений по видам продукции в приложениях 3–17 нет"));
    else if (u.bad.length) kids.push(el("p", { class: "ref-status ok" }, "Разрешена в БАД"), el("div", { class: "table-wrap" },
      el("table", { class: "ref-table" }, el("thead", {}, el("tr", {}, el("th", {}, "БАД"), el("th", { class: "num" }, "Максимальный уровень"))),
        el("tbody", {}, ...u.bad.filter((b) => b.level).map((b) => el("tr", {},
          el("td", {}, b.category.replace(/^Биологически активные добавки к пище:?\s*/i, "") || "все"), el("td", { class: "num" }, b.level)))))));
    else if (u.general) kids.push(el("p", { class: "ref-status ok" }, "Разрешена согласно технической документации (без отдельной нормы для БАД)"));
    else kids.push(el("p", { class: "ref-status warn" }, "Разрешена только в определённых видах продукции; БАД среди них нет"));
    if (d.notes[code]) kids.push(el("p", { class: "hint" }, d.notes[code]));
    kids.push(basis(`${d._meta.short_source}; прил. 3–17`));
    return card(`${code} ${shortName(name)}`, "Пищевая добавка", kids);
  }

  function plantCard(i) {
    const p = DATA.special.plants_children[i - 1];
    return card(p.ru, "Растение для БАД для детей 3–14 лет", [
      el("p", { class: "ref-status ok" }, "Допускается в БАД для детей от 3 до 14 лет"),
      table(row("Латинское название", p.latin), row("Части растительного сырья", p.parts)),
      el("p", { class: "hint" }, "Для детей до 3 лет из растений допускаются только укроп, фенхель и ромашка."),
      basis("Единые сан.-эпид. требования, гл. II, разд. 1, п. 55, прил. 10")]);
  }

  function card(title, kind, kids) {
    return el("article", { class: "ref-card" },
      el("a", { class: "ref-back", href: "#ref" }, "← К списку"),
      el("p", { class: "ref-kind" }, kind), el("h2", { tabindex: "-1" }, title), ...kids);
  }

  function renderDetail(type, id) {
    const d = DATA;
    let node = null;
    if (type === "n") { const n = d.nutrients.items.find((x) => x.id === id); if (n) node = nutrientCard(n); }
    else if (type === "p") { const p = d.prohibited.items.find((x) => x.id === id); if (p) node = prohibitedCard(p); }
    else if (type === "a") node = additiveCard(id);
    else if (type === "c" && d.special.plants_children[+id - 1]) node = plantCard(+id);
    $("ref-detail").replaceChildren(node || el("p", { class: "empty" }, "Запись не найдена."));
    $("view-ref").classList.toggle("has-detail", !!node);
    if (node) {
      if (matchMedia("(max-width: 899px)").matches) scrollTo({ top: 0 });
      node.querySelector("h2").focus({ preventScroll: true });
    }
    document.title = node ? `${node.querySelector("h2").textContent} — справочник БАД` : "Справочник — Анализатор БАД";
  }

  // ---------- маршрутизация ----------------------------------------------------------
  function route() {
    const h = decodeURIComponent(location.hash.slice(1));
    const view = h.startsWith("ref") ? "ref" : h.startsWith("history") ? "history" : h.startsWith("batch") ? "batch" : h.startsWith("settings") ? "settings" : "check";
    const changed = window.APP && window.APP.view !== view;
    for (const v of ["check", "batch", "ref", "history", "settings"]) {
      $("view-" + v).hidden = v !== view;
      $("tab-" + v).classList.toggle("on", v === view);
      $("tab-" + v).setAttribute("aria-current", v === view ? "page" : "false");
    }
    if (changed) scrollTo({ top: 0 });
    if (window.APP) window.APP.onView(view);
    const isRef = view === "ref";
    if (!isRef) { if (view === "check") document.title = "Анализатор БАД"; return; }
    if (!DATA) return;
    const [, type, id] = h.split("/");
    if (type && id) { renderDetail(type, id); window.APP?.setBar("Справочник", () => { location.hash = "#ref"; }); }
    else {
      window.APP?.setBar("Справочник", null); $("ref-detail").replaceChildren(el("p", { class: "empty" }, "Выберите запись в списке или найдите вещество по названию.")); $("view-ref").classList.remove("has-detail"); document.title = "Справочник — Анализатор БАД"; }
  }

  let t = 0;
  $("ref-q").addEventListener("input", () => { clearTimeout(t); t = setTimeout(() => { shown = PAGE; renderList(); }, 120); });
  window.addEventListener("hashchange", route);
  route();
  window.BAD.dataReady.then(() => {
    DATA = window.BAD.data;
    if (!DATA) return;
    INDEX = buildIndex(DATA);
    renderList();
    route();
  });
})();
