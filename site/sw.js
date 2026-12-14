// Кэш оболочки приложения: страница открывается без сети, справочники обновляются при наличии сети.
const CACHE = "bad-checker-v57";
const SHELL = ["./", "index.html", "css/palettes.css", "css/app.css", "js/theme.js", "js/engine.js", "js/registry.js", "js/sync.js", "js/textprep.js", "js/aiextract.js", "js/intake.js", "js/xlsx.js", "js/labelfix.js", "js/export.js", "js/app.js", "js/ref.js", "js/batch.js", "manifest.webmanifest",
  "icons/icon-192.png", "icons/logo.svg", "icons/apple-touch-icon.png", "data/prohibited.json", "data/nutrients.json", "data/additives.json", "data/rules.json", "data/special.json"];

// библиотеки выгрузки (PDF, Word, архив) и чтения PDF — грузятся по требованию; кэшируются заранее, чтобы первая
// выгрузка работала и без сети. Не загрузились — оболочка всё равно ставится (выгрузка без сети тогда недоступна).
const VENDOR = ["js/vendor/pdfmake.min.js", "js/vendor/vfs_fonts.js", "js/vendor/docx.min.js", "js/vendor/fflate.min.js",
  "js/vendor/pdf.min.mjs", "js/vendor/pdf.worker.min.mjs", "js/vendor/pdfjs-wasm/jbig2.wasm", "js/vendor/pdfjs-wasm/openjpeg.wasm",
  "js/vendor/pdfjs-wasm/qcms_bg.wasm", "js/vendor/pdfjs-iccs/CGATS001Compat-v2-micro.icc"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL).then(() =>
    // библиотеки — по одной: недоступный необязательный файл (worker чтения PDF) не лишает офлайн-выгрузки остальных
    Promise.allSettled(VENDOR.map((u) => c.add(u)))))
    .then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return; // CDN распознавания кэширует сам себя
  // Сначала сеть (свежие справочники и код), при отсутствии сети — кэш
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
    return res;
  }).catch(() => caches.match(e.request)));
});
