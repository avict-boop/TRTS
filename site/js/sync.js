/* Синхронизация истории проверок между устройствами.
   Ключ синхронизации (128 бит, случайный) знает только пользователь. Из него выводятся:
   — номер хранилища: SHA-256("bad-sync-id:" + ключ) — по нему сервер находит запись;
   — ключ шифрования AES-GCM: SHA-256("bad-sync-enc:" + ключ).
   История сжимается (gzip, если браузер умеет) и шифруется на устройстве, сервер хранит только шифротекст
   и номер версии.
   Устройства объединяют записи (по id), удаления передаются «надгробиями». */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.BadSync = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  const subtle = () => globalThis.crypto.subtle;
  const enc = new TextEncoder(), dec = new TextDecoder();
  // байты → base64url частями: String.fromCharCode(...bytes) на десятках килобайт падает («Maximum call stack size
  // exceeded» — в Safari уже с 64 КБ, то есть с нескольких проверок в истории)
  const b64u = (bytes) => {
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x2000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x2000));
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };
  const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
  const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const KEY_RE = /^[A-Za-z0-9_-]{22}$/;
  const TOMBSTONE_DAYS = 120;

  const newKey = () => b64u(globalThis.crypto.getRandomValues(new Uint8Array(16)));
  const validKey = (k) => KEY_RE.test(String(k || "").trim());
  const idFor = async (key) => hex(await subtle().digest("SHA-256", enc.encode("bad-sync-id:" + key)));
  const aesKey = async (key) => subtle().importKey("raw", await subtle().digest("SHA-256", enc.encode("bad-sync-enc:" + key)),
    { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);

  // сжатие: текст истории (состав, протокол) ужимается в 5–8 раз — меньше трафика и запас до предела сервера
  const canZip = () => typeof CompressionStream === "function" && typeof DecompressionStream === "function";
  const pipe = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());

  /** Объект → { v, iv, ct }: v 2 — JSON сжат gzip, v 1 — без сжатия (браузер не умеет сжимать). */
  async function encrypt(key, obj, { zip = canZip() } = {}) {
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    let pt = enc.encode(JSON.stringify(obj));
    if (zip) pt = await pipe(pt, new CompressionStream("gzip"));
    const ct = await subtle().encrypt({ name: "AES-GCM", iv }, await aesKey(key), pt);
    return { v: zip ? 2 : 1, iv: b64u(iv), ct: b64u(new Uint8Array(ct)) };
  }
  async function decrypt(key, blob) {
    let pt = new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: unb64u(blob.iv) }, await aesKey(key), unb64u(blob.ct)));
    if (blob.v === 2) {
      if (!canZip()) throw Object.assign(new Error("История на сервере сжата, а этот браузер не умеет её распаковать — обновите браузер"), { unsupported: true });
      pt = await pipe(pt, new DecompressionStream("gzip"));
    }
    return JSON.parse(dec.decode(pt));
  }

  /** Фото: байты → iv (12 байт) + шифротекст AES-GCM; тот же ключ, что у истории. */
  async function encryptBytes(key, bytes) {
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv }, await aesKey(key), bytes));
    const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
    return out;
  }
  async function decryptBytes(key, buf) {
    const b = new Uint8Array(buf);
    return new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: b.slice(0, 12) }, await aesKey(key), b.slice(12)));
  }
  /** Номер фото — по содержимому (одинаковое фото не загружается дважды). */
  const fileIdFor = async (bytes) => hex(await subtle().digest("SHA-256", bytes)).slice(0, 32);
  const fileUrl = async (base, key, fid) => `${base.replace(/\/$/, "")}/sync/${await idFor(key)}/files/${fid}`;
  async function putFile({ base, key, fid, bytes, fetchFn = fetch }) {
    const res = await fetchFn(await fileUrl(base, key, fid), { method: "PUT", headers: { "Content-Type": "application/octet-stream" },
      body: await encryptBytes(key, bytes) });
    if (!res.ok) throw new Error(`фото не сохранено на сервере (${res.status})`);
  }
  async function getFile({ base, key, fid, fetchFn = fetch }) {
    const res = await fetchFn(await fileUrl(base, key, fid), { cache: "no-store" });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`фото не получено с сервера (${res.status})`);
    return decryptBytes(key, await res.arrayBuffer());
  }
  async function deleteFile({ base, key, fid, fetchFn = fetch }) {
    await fetchFn(await fileUrl(base, key, fid), { method: "DELETE" }).catch(() => {});
  }

  /** Объединить два состояния { entries, deleted }: записи по id (новее — по date), удалённые — нигде. */
  // время последнего изменения записи: saved — содержание изменилось без новой проверки (ответил реестр, подтверждён приём)
  const changedAt = (e) => (e.saved && String(e.saved) > String(e.date) ? String(e.saved) : String(e.date));
  function merge(a, b, max = 50, now = Date.now()) {
    const deleted = { ...(a.deleted || {}), ...(b.deleted || {}) };
    for (const [id, ts] of Object.entries(deleted)) if (now - ts > TOMBSTONE_DAYS * 864e5) delete deleted[id];
    const byId = new Map();
    for (const e of [...(a.entries || []), ...(b.entries || [])]) {
      if (deleted[e.id] && deleted[e.id] >= Date.parse(changedAt(e))) continue;   // удалено позже, чем проверено
      const cur = byId.get(e.id);
      if (!cur || changedAt(e) > changedAt(cur)) byId.set(e.id, e);
    }
    const entries = [...byId.values()].sort((x, y) => String(y.date).localeCompare(String(x.date))).slice(0, max);
    return { entries, deleted };
  }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  /** Получить состояние с сервера, объединить с локальным, при изменениях — записать. Возвращает итог. */
  async function syncNow({ base, key, local, fetchFn = fetch, max = 50 }) {
    const url = `${base.replace(/\/$/, "")}/sync/${await idFor(key)}`;
    for (let attempt = 0; attempt < 4; attempt++) {
      const res = await fetchFn(url, { cache: "no-store" });
      let rev = 0, remote = { entries: [], deleted: {} };
      if (res.status === 200) {
        const body = await res.json();
        rev = body.rev;
        try { remote = await decrypt(key, body.data); }
        catch (e) { throw new Error(e && e.unsupported ? e.message : "Не удалось расшифровать историю — проверьте ключ синхронизации"); }
      } else if (res.status !== 404) throw new Error(`сервер синхронизации ответил ${res.status}`);
      const merged = merge(local, remote, max);
      if (res.status === 200 && same(merged, merge(remote, { entries: [], deleted: {} }, max))) return { state: merged, rev, pushed: false };
      const put = await fetchFn(url, { method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rev, data: await encrypt(key, merged) }) });
      if (put.status === 409) { local = merged; continue; }      // кто-то записал раньше — объединить ещё раз
      if (!put.ok) throw new Error(`сервер синхронизации ответил ${put.status}`);
      return { state: merged, rev: (await put.json()).rev, pushed: true };
    }
    throw new Error("не удалось записать историю: слишком много одновременных изменений");
  }

  return { newKey, validKey, idFor, encrypt, decrypt, merge, syncNow, encryptBytes, decryptBytes, fileIdFor, putFile, getFile, deleteFile };
});
