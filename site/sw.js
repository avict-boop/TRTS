// Кэш оболочки приложения: страница открывается без сети, справочники обновляются при наличии сети.
const CACHE = "bad-checker-v79";
const SHELL = ["./", "index.html", "css/palettes.css", "css/app.css", "js/theme.js", "js/engine.js", "js/sgrlabel.js", "js/registry.js", "js/sgrai.js", "js/sync.js", "js/textprep.js", "js/aiextract.js", "js/intake.js", "js/xlsx.js", "js/labelfix.js", "js/export.js", "js/audit.js", "js/auditexport.js", "js/app.js", "js/ref.js", "js/batch.js", "manifest.webmanifest",
  "icons/icon-192.png", "icons/logo.svg", "icons/apple-touch-icon.png", "data/prohibited.json", "data/nutrients.json", "data/additives.json", "data/rules.json", "data/special.json"];

// библиотеки выгрузки (PDF, Word, архив) и чтения PDF — грузятся по требованию; кэшируются заранее, чтобы первая
// выгрузка работала и без сети. Не загрузились — оболочка всё равно ставится (выгрузка без сети тогда недоступна).
const VENDOR = ["js/vendor/pdfmake.min.js", "js/vendor/vfs_fonts.js", "js/vendor/docx.min.js", "js/vendor/fflate.min.js",
  "js/vendor/pdf.min.mjs", "js/vendor/pdf.worker.min.mjs", "js/vendor/pdfjs-wasm/jbig2.wasm", "js/vendor/pdfjs-wasm/openjpeg.wasm",
  "js/vendor/pdfjs-wasm/qcms_bg.wasm", "js/vendor/pdfjs-iccs/CGATS001Compat-v2-micro.icc"];

// cache: "reload" — мимо HTTP-кэша браузера: иначе новая версия могла бы собраться из старых файлов (GitHub Pages
// разрешает браузеру хранить файлы 10 минут)
const fresh = (u) => new Request(u, { cache: "reload" });
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map(fresh)).then(() =>
    // библиотеки — по одной: недоступный необязательный файл (worker чтения PDF) не лишает офлайн-выгрузки остальных
    Promise.allSettled(VENDOR.map((u) => c.add(fresh(u))))))
    .then(() => self.skipWaiting()));
});
// «Обновить» в настройках: заново скачать все файлы приложения (и в кэш браузера, и в офлайн-кэш), затем страница
// перезагружается. Ответ — сколько файлов обновлено и какие не загрузились.
self.addEventListener("message", (e) => {
  if (!e.data || e.data.type !== "refresh") return;
  const port = e.ports && e.ports[0];
  e.waitUntil(caches.open(CACHE).then((c) => Promise.allSettled(SHELL.concat(VENDOR).map((u) =>
    fetch(fresh(u)).then((res) => { if (!res.ok) throw new Error(`${u}: HTTP ${res.status}`); return c.put(u, res); }))))
    .then((rs) => {
      const failed = rs.filter((r) => r.status === "rejected").map((r) => String(r.reason && r.reason.message || r.reason));
      // не загрузился файл самой программы — обновление не удалось (библиотеки, как и при установке, необязательны)
      const shellFailed = rs.slice(0, SHELL.length).some((r) => r.status === "rejected");
      if (port) port.postMessage({ ok: !shellFailed, cache: CACHE, updated: rs.length - failed.length, failed });
    }, (err) => { if (port) port.postMessage({ ok: false, error: String(err) }); }));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return; // CDN распознавания кэширует сам себя
  // version.json и всё, что отвечает сервер программы (api/…): только сеть. Сохранённый ответ показал бы старую версию,
  // ход обновления, ответ ИИ — или прежнюю запись реестра СГР как свежую (СГР мог быть отозван). Без сети такой запрос
  // честно не выполняется, и программа так и пишет. По адресу, а не по cache: "no-store" — его видят не все браузеры.
  if (e.request.cache === "no-store" || /\/(?:version\.json$|api\/)/.test(url.pathname)) return;
  // Сначала сеть (свежие справочники и код), при отсутствии сети — кэш
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
    return res;
  }).catch(() => caches.match(e.request)));
});
