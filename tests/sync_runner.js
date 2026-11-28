// Синхронизация истории (site/js/sync.js) между двумя «устройствами» через настоящий сервер: argv[2] — адрес API.
const S = require("../site/js/sync.js");
const base = process.argv[2];
const e = (id, date, product) => ({ id, date, product, verdict: "СООТВЕТСТВУЕТ", text: "Состав: " + product });
(async () => {
  const out = {};
  const key = S.newKey();
  out.validKey = S.validKey(key) && !S.validKey("short");
  // устройство A: две проверки
  let A = { entries: [e("a1", "2026-11-28T10:00:00Z", "Альфа"), e("a2", "2026-11-28T10:05:00Z", "Бета")], deleted: {} };
  A = (await S.syncNow({ base, key, local: A })).state;
  // устройство B: своя проверка → получает обе с A
  let B = { entries: [e("b1", "2026-11-28T11:00:00Z", "Гамма")], deleted: {} };
  B = (await S.syncNow({ base, key, local: B })).state;
  out.B_after_join = B.entries.map((x) => x.product);
  // B удаляет «Бета»; A синхронизируется — «Бета» исчезает и там, «Гамма» появляется
  B.deleted.a2 = Date.parse("2026-11-28T12:00:00Z");
  B = (await S.syncNow({ base, key, local: S.merge(B, {}) })).state;
  A = (await S.syncNow({ base, key, local: A })).state;
  out.A_after_delete = A.entries.map((x) => x.product);
  // повторная проверка удалённого текста позже удаления — снова видна
  A.entries.unshift(e("a2", "2026-11-28T13:00:00Z", "Бета"));
  A = (await S.syncNow({ base, key, local: A })).state;
  B = (await S.syncNow({ base, key, local: B })).state;
  out.B_after_recheck = B.entries.map((x) => x.product);
  // чужой ключ не расшифрует и не увидит данные
  out.other_key_empty = (await S.syncNow({ base, key: S.newKey(), local: { entries: [], deleted: {} } })).state.entries.length;
  // сервер хранит только шифротекст
  const id = await S.idFor(key);
  const raw = await (await fetch(`${base}/sync/${id}`)).text();
  out.server_has_plaintext = /Альфа|Гамма|Состав/.test(raw);
  out.rev = JSON.parse(raw).rev;
  process.stdout.write(JSON.stringify(out));
})().catch((err) => { console.error(err); process.exit(1); });
