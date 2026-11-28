# Прокси к реестру СГР ЕАЭС для GitHub Pages

Сайт сверяет СГР с Единым реестром свидетельств о государственной регистрации ЕАЭС
(nsi.eaeunion.org, справочник 1995). Из браузера реестр недоступен — на запросы с чужого
сайта он отвечает 403. Поэтому нужен посредник:

* **свой сервер** (`python -m bad_checker.web`, Dockerfile) — ничего настраивать не нужно,
  сайт сам находит `/api/registry`;
* **GitHub Pages** — этот Cloudflare Worker (бесплатный тариф: 100 000 запросов в сутки).

## Как подключить (≈ 5 минут)

1. Зарегистрируйтесь на https://dash.cloudflare.com (бесплатно).
2. Workers & Pages → Create → Create Worker → имя, например `sgr-proxy` → Deploy.
3. Edit code → замените код содержимым `worker.js` → Deploy.
4. Settings → Variables → `ALLOWED_ORIGINS` = `https://avict-boop.github.io`
   (если сайт переедет на свой домен — добавьте его через запятую).
5. Скопируйте адрес воркера (например `https://sgr-proxy.<имя>.workers.dev`) и впишите его
   в `bad_checker/data/rules.json` → `registry.proxy_url`, затем опубликуйте сайт.

Проверка: откройте `https://sgr-proxy.<имя>.workers.dev/?field=NUMB_DOC&value=000097.02.24` —
должен прийти JSON со списком свидетельств.
