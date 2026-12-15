/* Проверка СГР по Единому реестру свидетельств о государственной регистрации ЕАЭС (nsi.eaeunion.org, справочник 1995).
   Запрос идёт через сервер (/api/registry) или прокси — из браузера реестр недоступен (CORS).
   Здесь — поиск записи и сверка её с этикеткой: статус, название, изготовитель, получатель, состав и дозы;
   полная сверка с утверждённой при регистрации этикеткой (состав по компонентам, порядок, разделы) — sgrlabel.js. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.BadRegistry = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const BASIS = "ТР ТС 021/2011, ст. 24; Решение Коллегии ЕЭК от 30.06.2017 № 80 (реестр СГР)";
  const REGISTRY_URL = "https://nsi.eaeunion.org/portal/1995";
  const BAD_STATUS = /не\s*действ|прекращ|аннулир|отозван|приостанов|недействит|ист[её]к|утратил/i;
  // действующим считается только однозначный статус («подписан и действует»); «статус действия уточняется» — нет
  const OK_STATUS = /(^|[\s,;])действует([\s,.;]|$)/i, DOUBT_STATUS = /уточня|провер|рассматрива|ожида|приостан|до\s+\d/i;
  const TECH = /(агент|регулятор|носител|эмульгатор|подсластител|антиокислител|стабилизатор|загустител|краситель|консервант|наполнител|глазировател|разрыхлител|влагоудерж|пеногасител|уплотнител)/i;
  const SUGARS = /^(Моносахариды|Дисахариды|Моно- и дисахариды)/;
  const LEGAL = new Set(["ооо", "оао", "зао", "пао", "ао", "ип", "тоо", "одо", "чуп", "llc", "ltd", "inc", "co", "corp", "gmbh", "ag", "sa", "as", "a.s", "s.a", "srl", "bv", "plc", "limited", "company"]);

  const norm = (s) => String(s || "").toLowerCase().replace(/ё/g, "е").replace(/[«»"“”„'`’]/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const fmtDate = (iso) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || ""); return m ? `${m[3]}.${m[2]}.${m[1]}` : ""; };
  const quoted = (s) => [...String(s || "").matchAll(/«([^»]{2,80})»/g)].map((m) => m[1].trim());

  /** Ключевое слово организации: название в кавычках или первое слово, не являющееся формой собственности. */
  function orgKey(name) {
    const q = quoted(name)[0] || String(name || "").match(/"([^"]{2,60})"/)?.[1];
    if (q) return norm(q);
    const words = norm(name).split(" ").filter((w) => w.length >= 3 && !LEGAL.has(w));
    return words[0] || "";
  }

  /** Состав из утверждённой этикетки (DOC_LABEL): в реестре это один абзац «Состав: А, Б (В, Г), регулятор – Д…».
      Режем по запятым, «;» и скобкам; фрагменты с технологической функцией отбрасываются при сверке. */
  function compositionSegments(docLabel) {
    const m = /(?:^|\n)\s*Состав[^:\n]{0,40}:\s*([\s\S]*?)(?=\n\s*[А-ЯЁA-Z][^:\n]{2,60}:|$)/.exec(String(docLabel || ""));
    return m ? m[1].split(/[,;()]/).map((x) => x.trim()).filter((x) => x.length >= 3) : [];
  }

  /** Номер СГР с этикетки → запись реестра. Поиск по «хвосту» номера: буквы в реестре бывают и латиницей, и кириллицей. */
  async function lookup(number, fetchJson, latinize) {
    const want = latinize(number).replace(/\s+/g, "").toUpperCase();
    const tail = want.split(".").slice(-3).join(".");
    const res = await fetchJson("NUMB_DOC", tail, 50);
    const match = (res.elements || []).find((e) => latinize(e.data.NUMB_DOC || "").replace(/\s+/g, "").toUpperCase() === want);
    return { record: match || null, similar: (res.elements || []).filter((e) => e !== match) };
  }

  const SgrLabel = () => (typeof BadSgrLabel !== "undefined" ? BadSgrLabel : typeof require === "function" ? require("./sgrlabel.js") : null);
  const LABEL_BASIS = "ТР ТС 021/2011, ст. 24 (этикетка — как при государственной регистрации); ТР ТС 022/2011, ст. 4.4 " +
    "(состав — в порядке убывания массовой доли); ТР ТС 029/2012, ст. 9 (функциональный класс и название добавки)";
  const pct = (x) => `${Math.floor(x * 100 + 0.5)}%`;
  const listQ = (xs, n = 5) => xs.slice(0, n).map((x) => `«${x}»`).join(", ") + (xs.length > n ? ` и ещё ${xs.length - n}` : "");

  /** Сверка с утверждённой при регистрации этикеткой (DOC_LABEL) → итог в процентах и замечания в отчёт. */
  function labelFindings(diff, num, already) {
    const out = [];
    const add = (level, code, message) => out.push({ level, code, message, basis: LABEL_BASIS });
    if (!diff || diff.overall == null) return out;
    const c = diff.composition;
    if (c) {
      const rows = c.rows, skip = (r) => r.nid && already.has(r.nid);    // вещество уже названо в замечании о составе выше
      // недостающий сложный компонент называется один раз, без каждой составляющей
      const rootMissing = new Set(rows.filter((r) => r.depth === 0 && r.status === "missing").map((r) => r.top));
      const miss = rows.filter((r) => r.status === "missing" && !skip(r) && !(r.depth && rootMissing.has(r.top)));
      const extra = rows.filter((r) => r.status === "extra" && !skip(r));
      const spell = rows.filter((r) => r.status === "spelling" || (r.status === "partial" && r.longer === "sgr"));
      const fn = rows.filter((r) => r.fn);
      const parts = [
        miss.length ? `нет на этикетке — ${listQ(miss.map((r) => r.sgr))}` : "",
        extra.length ? `нет в СГР — ${listQ(extra.map((r) => r.label))}` : "",
        spell.length ? `написано иначе — ${spell.slice(0, 4).map((r) => `«${r.labelMatch || r.labelName}» (в СГР «${r.sgrMatch || r.sgrName}»)`).join(", ")}${spell.length > 4 ? ` и ещё ${spell.length - 4}` : ""}` : "",
        fn.length ? `функциональный класс — ${fn.slice(0, 3).map((r) => `«${r.sgrName}»: ${r.fn.label ? `«${r.fn.label}» вместо «${r.fn.sgr}»` : `не указан «${r.fn.sgr}»`}`).join(", ")}` : "",
      ].filter(Boolean);
      if (parts.length) add("warning", "sgr_label_composition", `Состав на этикетке совпадает с составом по СГР ${num} на ${pct(c.score)}: ${parts.join("; ")}`);
      if (c.moved.length) add("warning", "sgr_label_order", `Порядок компонентов отличается от СГР ${num} (указываются по убыванию массовой доли): ` +
        c.moved.slice(0, 5).map((m) => `«${m.name}» — ${m.sgrPos}-й по СГР, на этикетке ${m.labelPos}-й`).join("; ") + (c.moved.length > 5 ? ` и ещё ${c.moved.length - 5}` : ""));
    } else if (diff.compositionMissing) add("warning", "sgr_label_composition", `На этикетке не найден перечень «Состав:», а в СГР ${num} он есть — сверить состав не удалось`);
    const secs = diff.sections.filter((s) => s.level === "warning" && s.status !== "same" && s.status !== "manual" && !(s.key === "maker" && s.note && /та же/.test(s.note)));
    const phrases = diff.phrases.filter((p) => !p.found);
    const sp = [
      ...secs.map((s) => s.status === "missing" ? `нет раздела «${s.title}»` : s.key === "shelf" ? `срок годности (по СГР «${s.sgr}», на этикетке ${s.label})`
        : `${s.title.toLowerCase()}${s.note ? ` (${s.note})` : s.diff && s.diff.some((o) => o.t === "del") ? ` (нет «${s.diff.filter((o) => o.t === "del").map((o) => o.text).join(" … ").slice(0, 120)}»)` : ""}`),
      ...phrases.map((p) => `нет фразы «${p.text.replace(/\.$/, "")}»`),
    ];
    if (sp.length) add("warning", "sgr_label_sections", `Отличия от утверждённой при регистрации этикетки (СГР ${num}): ${sp.join("; ")}`);
    const info = diff.sections.filter((s) => s.level === "info" && s.status !== "same" && s.status !== "close" && s.note);
    // организация для претензий из СГР не упомянута — об этом уже есть замечание о получателе СГР
    for (const s of info) if (!(s.key === "claims" && already.has("recipient")))
      add("info", `sgr_label_${s.key}`, `${s.title}: ${s.note}. Если организация сменилась — это допустимо при достоверных сведениях`);
    if (!out.some((f) => f.level === "warning")) add("ok", "sgr_label_match", `Этикетка соответствует утверждённой при регистрации (СГР ${num}) на ${pct(diff.overall)}: состав, порядок компонентов и разделы`);
    return out;
  }

  /** Сверка записи реестра с этикеткой. */
  function compare(record, ctx) { return compareAll(record, ctx).findings; }
  function compareAll(record, ctx) {
    const d = record.data, out = [], text = norm(ctx.text);
    const add = (level, code, message, basis = BASIS) => out.push({ level, code, message, basis });
    const num = d.NUMB_DOC, status = (d.STATUS && d.STATUS.name) || "";
    const country = d.N_ALFA_NAME && d.N_ALFA_NAME.name ? d.N_ALFA_NAME.name.charAt(0) + d.N_ALFA_NAME.name.slice(1).toLowerCase() : "";

    if (BAD_STATUS.test(status))
      add("critical", "sgr_registry_status", `По Единому реестру ЕАЭС свидетельство ${num} — «${status}». ` +
        "Продукция без действующего СГР не может находиться в обращении");
    // статус не указан или незнаком: сам по себе он не доказывает, что свидетельство недействительно
    else if (!OK_STATUS.test(status) || DOUBT_STATUS.test(status))
      add("warning", "sgr_registry_status_unknown", `Запись ${num} в реестре ЕАЭС есть, но статус ${status ? `«${status}» не распознан` : "не указан"}. ` +
        "Откройте карточку записи и проверьте, действует ли свидетельство");
    else add("ok", "sgr_registry_ok", `СГР ${num} есть в Едином реестре ЕАЭС: ${status}` +
      `${d.DATE_DOC ? `, выдано ${fmtDate(d.DATE_DOC)}` : ""}${country ? ` (${country})` : ""}`);

    if (d.OKP_PROD && !/бад|биологически\s+активн/i.test(d.OKP_PROD))
      add("warning", "sgr_registry_type", `По реестру СГР ${num} выдано на продукцию вида «${d.OKP_PROD}», а не на БАД`);

    const names = quoted(d.NAME_PROD);
    if (names.length && !names.some((n) => norm(n) && text.includes(norm(n))))
      add("warning", "sgr_registry_name", `Название в СГР: ${names.map((n) => `«${n}»`).join(" / ")} — на этикетке не найдено. ` +
        "Проверьте, что свидетельство выдано именно на этот продукт");

    const maker = orgKey(d.FIRMMADE_NAME);
    if (maker && !text.includes(maker))
      add("warning", "sgr_registry_maker", `Изготовитель по СГР — ${d.FIRMMADE_NAME}` +
        `${d.FIRMMADE_COUNTRY_NAME && d.FIRMMADE_COUNTRY_NAME.name ? ` (${d.FIRMMADE_COUNTRY_NAME.name.toLowerCase()})` : ""}; на этикетке он не найден`);

    const getter = orgKey(d.FIRMGET_NAME);
    if (getter && !text.includes(getter))
      add("info", "sgr_registry_recipient", `Получатель СГР — ${d.FIRMGET_NAME}; на этикетке не упомянут. ` +
        "Если импортёр (организация для претензий) другой — уточните у поставщика, кто отвечает за продукцию");

    // область применения: детская продукция по СГР ↔ на этикетке (рекомендации детям)
    if (d.DOC_USEAREA) {
      const kids = (t) => /(?<![а-я])(дет(ям|ей|ск)|ребен|подростк)/u.test(t);
      // на этикетке «детям с 3 лет…», «для детей от 7 лет» — но не «в недоступном для детей месте»
      const regKids = kids(norm(d.DOC_USEAREA));
      // рекомендация детям — «детям с 3 лет», «для детей от 7 лет», «детям старше 3 лет»; не «не рекомендуется детям до 14 лет»
      const labKids = /(?<![а-я])(?<!не рекомендуется )(?<!противопоказано )(детям|для детей) (с|от|старше) \d/u.test(text);
      if (regKids && !labKids) add("warning", "sgr_registry_scope", `По СГР ${num} область применения — для детей («${d.DOC_USEAREA.trim().slice(0, 140)}»), а на этикетке рекомендации для детей не найдены`);
      else if (!regKids && labKids) add("warning", "sgr_registry_scope", `На этикетке есть рекомендации детям, а по СГР ${num} область применения детей не упоминает («${d.DOC_USEAREA.trim().slice(0, 140)}»)`);
    }

    // состав и дозы: этикетка ↔ утверждённая при регистрации этикетка (DOC_LABEL)
    if (d.DOC_LABEL && ctx.engine) {
      const actives = (ings) => {
        const m = new Map();
        for (const i of ings) {
          if (TECH.test(i.name)) continue;
          const n = ctx.engine.findNutrient(i.name);
          if (n && SUGARS.test(n.group || "")) continue;     // сахара — носители (сахароза в премиксе D3), не активные компоненты
          if (n && !(m.has(n.id) && m.get(n.id).ing.amount != null)) m.set(n.id, { n, ing: i });
        }
        return m;
      };
      const reg = actives([...compositionSegments(d.DOC_LABEL).map((name) => ({ name, amount: null, unit: null })),
        ...ctx.engine.productFromText(d.DOC_LABEL).ingredients.filter((i) => i.amount != null)]);
      const lab = actives(ctx.product.ingredients);
      if (reg.size) {
        for (const [id, { n }] of lab) if (!reg.has(id))
          add("warning", `sgr_registry_extra:${id}`, `«${n.name}» есть на этикетке, но не указан в составе по СГР ${num}`);
        for (const [id, { n }] of reg) if (!lab.has(id))
          add("warning", `sgr_registry_missing:${id}`, `В составе по СГР ${num} указан «${n.name}», на этикетке он не найден`);
        for (const [id, r] of reg) {
          const l = lab.get(id);
          if (!l || r.ing.amount == null || l.ing.amount == null || r.ing.unit !== l.ing.unit) continue;
          if (Math.abs(l.ing.amount - r.ing.amount) / r.ing.amount > 0.1)
            add("warning", `sgr_registry_dose:${id}`, `${r.n.name}: на этикетке ${l.ing.amount} ${l.ing.unit}, ` +
              `а при регистрации заявлено ${r.ing.amount} ${r.ing.unit}`);
        }
      }
    }
    // полная сверка с утверждённой этикеткой: все компоненты, порядок, разделы, что поправить
    let labelDiff = null;
    const SL = d.DOC_LABEL && SgrLabel();
    if (SL) {
      labelDiff = SL.compare(d.DOC_LABEL, ctx.text, { engine: ctx.engine, additiveName: ctx.engine && ctx.engine.additiveName });
      const already = new Set(out.map((f) => /^sgr_registry_(?:missing|extra):(.+)$/.exec(f.code)).filter(Boolean).map((m) => m[1]));
      if (out.some((f) => f.code === "sgr_registry_recipient")) already.add("recipient");
      out.push(...labelFindings(labelDiff, num, already));
      if (labelDiff.overall == null) labelDiff = null;
    }
    return { findings: out, labelDiff };
  }

  /** Полная проверка: номер с этикетки → реестр → сверка; без номера — поиск по названию. */
  async function check(ctx) {
    const { engine, text, product, fetchJson, latinize, findSgr } = ctx;
    const nums = [...new Set(findSgr(text).map((n) => n.raw))];
    if (!nums.length) {
      const name = (quoted(product.name)[0] || product.name || "").trim();
      if (!name || name === "Без названия" || name.length < 3) return { status: "no_number", findings: [] };
      const res = await fetchJson("NAME_PROD", name, 10);
      const cands = (res.elements || []).filter((e) => /бад|биологически/i.test(`${e.data.OKP_PROD} ${e.data.NAME_PROD}`)).slice(0, 3);
      return { status: "no_number", candidates: cands, findings: cands.length ? [{ level: "info", code: "sgr_registry_by_name", basis: BASIS,
        message: `На этикетке нет номера СГР. В реестре ЕАЭС по названию «${name}» найдено: ` +
          cands.map((e) => `${e.data.NUMB_DOC} (${(e.data.STATUS && e.data.STATUS.name) || "статус не указан"})`).join("; ") }] : [] };
    }
    // на этикетке может быть несколько номеров (например, старый и новый) — проверяются все
    const one = async (number) => {
      const { record, similar } = await lookup(number, fetchJson, latinize);
      if (!record) return { status: "not_found", number, similar, findings: [{ level: "warning", code: "sgr_registry_not_found", basis: BASIS,
        message: `СГР ${number} не найдено в Едином реестре ЕАЭС. Сверьте номер с фото — ошибка распознавания одной цифры даёт ` +
          "другой номер. Если номер верный, продукция без действующего СГР не может находиться в обращении" }] };
      const c = compareAll(record, { engine, text, product });
      return { status: "found", number, record, findings: c.findings, labelDiff: c.labelDiff };
    };
    const all = [], LIMIT = 4;
    for (const n of nums.slice(0, LIMIT)) all.push(await one(n));
    const skipped = nums.slice(LIMIT);
    const active = (r) => r.status === "found" && !r.findings.some((f) => f.level === "critical" || f.code === "sgr_registry_status_unknown");
    const main = all.find(active) || all.find((r) => r.status === "found") || all[0];
    const stamp = (r) => ({ ...r, checked_at: new Date().toISOString(), card_id: r.record ? r.record.id || null : null });
    const skipNote = skipped.length ? [{ level: "warning", code: "sgr_registry_skipped", basis: BASIS,
      message: `На этикетке ${nums.length} номеров СГР; по реестру проверены первые ${LIMIT}. Не проверены: ${skipped.join(", ")} — ` +
        "проверьте их в реестре вручную" }] : [];
    if (all.length < 2) return stamp({ ...main, findings: [...main.findings, ...skipNote], skipped });
    const findings = [...main.findings, ...all.filter((r) => r !== main).flatMap((r) =>
      // по другому номеру — предупреждение: какое свидетельство относится к продукту, решает человек
      r.findings.filter((f) => f.level !== "ok").map((f) => ({ ...f, level: f.level === "critical" ? "warning" : f.level, code: `${f.code}:${r.number}` })))];
    findings.push({ level: "warning", code: "sgr_registry_ambiguous", basis: BASIS,
      message: `На этикетке ${all.length} номера СГР: ${all.map((r) => `${r.number} — ${r.status === "found" ? ((r.record.data.STATUS && r.record.data.STATUS.name) || "статус не указан") : "не найден"}`).join("; ")}. ` +
        "Уточните, какое свидетельство относится к продукту, и оставьте на этикетке его номер" });
    return stamp({ ...main, findings: [...findings, ...skipNote], others: all.filter((r) => r !== main), skipped });
  }

  return { check, compare, compareAll, lookup, orgKey, norm, compositionSegments, REGISTRY_URL, BASIS };
});
