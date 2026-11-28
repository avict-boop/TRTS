# Серверная часть для сайта на GitHub Pages (Cloudflare Worker)

На GitHub Pages у сайта нет своего сервера. Две функции без сервера не работают:

* **проверка СГР по Единому реестру ЕАЭС** — реестр (nsi.eaeunion.org) не отвечает
  на запросы из браузера с чужого сайта;
* **история на всех устройствах** — зашифрованную историю нужно где-то хранить.

Этот воркер делает и то и другое. На своём сервере (`python -m bad_checker.web`,
Dockerfile) он не нужен — там всё уже есть под `/api`.

Бесплатного тарифа Cloudflare хватает с большим запасом (100 000 запросов в сутки).

## Подключение (≈ 10 минут)

1. Зарегистрируйтесь на https://dash.cloudflare.com (бесплатно).
2. **Storage & Databases → KV → Create** — хранилище, например `bad-sync`.
3. **Workers & Pages → Create → Create Worker** — имя, например `bad-checker` → Deploy.
4. **Edit code** — замените код содержимым `worker.js` → Deploy.
5. **Settings → Bindings → Add → KV namespace**: имя переменной `SYNC`, хранилище `bad-sync`.
6. **Settings → Variables**: `ALLOWED_ORIGINS` = `https://avict-boop.github.io`
   (если сайт переедет на свой домен — добавьте его через запятую).
7. Адрес воркера (например `https://bad-checker.<имя>.workers.dev`) впишите в
   `bad_checker/data/rules.json` → `backend.url` и опубликуйте сайт.

Проверка: `https://bad-checker.<имя>.workers.dev/registry?field=NUMB_DOC&value=000097.02.24`
должен вернуть JSON со списком свидетельств.

## Что хранится

Только зашифрованная на устройстве история (AES-GCM; ключ — в ссылке синхронизации, у
сервера его нет) и номер версии. Фото не сохраняются. Номер хранилища — SHA-256 от ключа.
