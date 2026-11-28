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
  // фото: зашифрованный файл, номер — по содержимому
  const photo = new Uint8Array(5000).map((_, i) => (i * 7) % 251);
  const fid = await S.fileIdFor(photo);
  await S.putFile({ base, key, fid, bytes: photo });
  const back = await S.getFile({ base, key, fid });
  out.photo_roundtrip = !!back && back.length === photo.length && back.every((v, i) => v === photo[i]);
  const stored = new Uint8Array(await (await fetch(`${base}/sync/${id}/files/${fid}`)).arrayBuffer());
  out.photo_encrypted = stored.length === photo.length + 28 && !stored.slice(12, 40).every((v, i) => v === photo[i]);
  out.photo_other_key = await S.getFile({ base, key: S.newKey(), fid });
  await S.deleteFile({ base, key, fid });
  out.photo_deleted = (await S.getFile({ base, key, fid })) === null;
  process.stdout.write(JSON.stringify(out));
})().catch((err) => { console.error(err); process.exit(1); });
