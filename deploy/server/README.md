# Свой сервер: установка и обновление кнопкой

Программа работает из клона репозитория в `/opt/bad-checker/app` под systemd, снаружи — Caddy с HTTPS.
Кнопка «Обновить» в настройках приложения устанавливает новую версию из GitHub прямо на сервер.

Как устроено обновление:

1. Веб-сервер (служба `bad-checker`, без прав на запись в каталог программы) по кнопке проверяет, есть ли новая
   версия, и пишет файл запроса `/var/lib/bad-checker/update-request`.
2. systemd замечает файл (`bad-checker-update.path`) и запускает от root `bad-checker-update.service`, то есть
   скрипт `update.sh` (установлен как `/usr/local/sbin/bad-checker-update`).
3. Скрипт забирает новые коммиты (только «вперёд», `git merge --ff-only`). Если изменился `requirements.txt`, он
   доустанавливает пакеты. Затем — самопроверка: пример с нарушениями должен получить «НЕ СООТВЕТСТВУЕТ».
   После этого скрипт перезапускает `bad-checker` и проверяет `/api/health`.
4. Если самопроверка или запуск не прошли, возвращается прежняя версия. Ход и итог записываются в
   `/var/lib/bad-checker/update-status.json`, и страница показывает их. Подробный журнал — в `update.log` рядом
   и в `journalctl -u bad-checker-update`.

Обновление можно запустить и вручную: `sudo bad-checker-update`.

## Установка (Ubuntu 24.04)

```bash
apt-get install -y git python3-venv tesseract-ocr tesseract-ocr-rus tesseract-ocr-eng caddy
```

```bash
git clone --depth 1 -b main https://github.com/avict-boop/TRTS.git /opt/bad-checker/app
```

```bash
python3 -m venv /opt/bad-checker/venv && /opt/bad-checker/venv/bin/pip install -r /opt/bad-checker/app/requirements.txt
```

```bash
cd /opt/bad-checker/app/deploy/server && install -m 0755 update.sh /usr/local/sbin/bad-checker-update && install -m 0644 bad-checker.service bad-checker-update.service bad-checker-update.path /etc/systemd/system/
```

```bash
systemctl daemon-reload && systemctl enable --now bad-checker.service bad-checker-update.path
```

Caddy (`/etc/caddy/Caddyfile`; сертификат получается автоматически):

```
bad.example.ru {
	encode gzip
	reverse_proxy 127.0.0.1:8000
}
```

## Пароль на вход и ключ OpenRouter на сервере

Пароль закрывает весь сайт и API (и кнопку «Обновить»). Пароль спрашивается один раз на устройстве: после входа
браузер хранит подписанную куку год, при каждом заходе она продлевается. Приложение на экране «Домой» спросит пароль
один раз отдельно — у него своё хранилище. Выйти можно в настройках («Вход на сайт»).

Защита от перебора: каждый неверный пароль отвечается с задержкой в секунду. После 5 неверных паролей с одного адреса
за 15 минут адрес блокируется на 15 минут, каждая следующая блокировка вдвое дольше (до суток). Больше 100 неверных
паролей со всех адресов за 10 минут — вход закрыт для всех на 10 минут. Попытки видны в `journalctl -u bad-checker`.

Хранится только хеш пароля (scrypt). Пароль читается из файла или стандартного ввода, а не из командной строки,
поэтому в истории команд его нет:

```bash
install -d -m 0700 /etc/bad-checker
```

```bash
printf 'BAD_PASSWORD_HASH=%s\n' "$(/opt/bad-checker/venv/bin/python -m bad_checker.web.auth hash < файл-с-паролем)" > /etc/bad-checker/auth.env && chmod 0600 /etc/bad-checker/auth.env
```

Ключ OpenRouter — в `/etc/bad-checker/secrets.env` (права 0600): строка `OPENROUTER_API_KEY=sk-or-v1-…`. Тогда
страница отправляет запросы к ИИ через сервер, сервер добавляет ключ, и вводить
его в браузере не нужно. Ключ не попадает ни в браузер, ни в код сайта.

Запрос к модели идёт до нескольких минут, поэтому он выполняется как задача: `POST /api/openrouter/jobs` сразу
возвращает номер задачи, страница опрашивает `GET /api/openrouter/jobs/<номер>` (202 — модель ещё отвечает).
Оборванная связь (свёрнутое на телефоне приложение, смена сети) не теряет оплаченный ответ: он хранится 15 минут,
а такой же запрос, пока ответ не получен, в OpenRouter второй раз не уходит. Прежний адрес
`/api/openrouter/chat/completions` тоже работает (ждёт ответа сам). Прокси работает только вместе с паролем:
иначе ключом пользовался бы любой посетитель. Сервер только в своей сети можно открыть без пароля явно —
`BAD_OPENROUTER_PUBLIC=1`.

```bash
systemctl restart bad-checker
```

Смена пароля (новый хеш в `auth.env` и перезапуск) завершает вход на всех устройствах.

## Настройки

- `BAD_UPDATE_TOKEN` — отдельный пароль на запуск обновления из браузера (`Environment=BAD_UPDATE_TOKEN=…` в
  `bad-checker.service`), тогда в настройках приложения появляется поле для него. С паролем на вход (выше) обычно не
  нужен. Без того и другого обновить сервер может любой посетитель сайта. Но поставить он может только последнюю
  версию из GitHub, не чаще раза в 30 секунд, и только когда новая версия действительно есть.
- Без `BAD_UPDATE_DIR` (или без `bad-checker-update.path`) кнопка только проверяет и сообщает о новой версии.
- Если на сервере файлы программы изменены вручную, обновление отказывается их перезаписывать. Оно отказывается
  и тогда, когда история в GitHub переписана. В обоих случаях нужно обновить вручную: `git -C /opt/bad-checker/app status`.

## Автокопирование для аудита

Каждая завершённая проверка (и каждая её новая ревизия — поздний ответ реестра, сверка ИИ, правка) сама уходит
обезличенным архивом «Для внешнего аудита» в **закрытый** репозиторий GitHub. Скачивать вручную не нужно. Формат
и структура хранилища — `docs/audit_format.md`, приёмка — `docs/audit_acceptance.md`.

Пишет только сервер, ключом развёртывания одного репозитория. Браузер ключей не знает. Перед каждой записью
(не реже раза в минуту) сервер проверяет три вещи:

1. репозиторий закрыт: анонимный запрос к API GitHub получает 404;
2. ключ даёт доступ;
3. корневой коммит совпадает с закреплённым при первой записи.

Если что-то не так, данные ждут в очереди (`blocked` или `retry_wait`) и не уходят. Репозиторий кода
(`avict-boop/TRTS`) назначением быть не может.

Автокопирование работает только вместе с паролем на вход (раздел выше). Без пароля писать в хранилище и скачивать
архивы мог бы любой посетитель сайта. Сервер только в своей сети можно открыть явно: `BAD_AUDIT_PUBLIC=1`.

### Настройка (один раз)

1. Создать закрытый репозиторий (например `TRTS-audit-private`), пустой, без README.
2. На сервере создать ключ (закрытая часть остаётся на сервере, права 0600):

```bash
ssh-keygen -t ed25519 -N "" -C trts-audit-delivery -f /etc/bad-checker/audit_deploy_key && chmod 0600 /etc/bad-checker/audit_deploy_key
```

3. Открытую часть (`/etc/bad-checker/audit_deploy_key.pub`) добавить в репозиторий: Settings → Deploy keys →
   Add deploy key, отметить «Allow write access». Ключ действует только для этого репозитория.
4. Назначение и включение службы:

```bash
printf 'BAD_AUDIT_REPO=%s\n' 'владелец/TRTS-audit-private' > /etc/bad-checker/audit.env
```

```bash
install -d /etc/systemd/system/bad-checker.service.d && install -m 0644 /opt/bad-checker/app/deploy/server/bad-checker-audit.conf /etc/systemd/system/bad-checker.service.d/audit.conf
```

```bash
systemctl daemon-reload && systemctl restart bad-checker
```

Ключ хоста github.com проверяется строго, по файлу `deploy/server/github_known_hosts`. Его отпечаток
SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU совпадает с опубликованным GitHub.

5. Проверка: в приложении «Настройки» → «Журнал для аудита» → «Автокопирование для аудита» показывает
   назначение, время последней доставки, очереди сервера и устройства и ошибку, если она есть. Подробно —
   `GET /api/audit/status` (нужен вход по паролю). В репозитории появятся `README.md`, затем `exports/…`,
   `index/latest.json` и ежедневная сверка `reconciliation/…`.

### Очередь и восстановление

- Очередь хранится на диске сервера (`/var/lib/bad-checker/audit`). Она переживает перезапуск и обновление
  программы. Архивы, которые ещё не дошли до сервера, ждут в браузере (7 дней) и уходят при появлении связи.
- Сбой сети или лимит API GitHub: `retry_wait`, повтор с растущей паузой (30 с … 1 ч).
- Закрытость не подтверждена, ключ отозван, репозиторий подменён или пересоздан: `blocked`, проверка
  причины раз в 15 минут.
- Архив не прошёл проверку: `failed`. В индекс попадает запись о пробеле с причиной (без содержимого).
- Повторить всё сразу: кнопка «Повторить отправку» в настройках или `POST /api/audit/retry`.
- Сверка за день: `POST /api/audit/reconcile`. Повреждённые в хранилище копии ставятся в очередь заново.
- Тот же архив, что ушёл в хранилище (в том числе слишком большой для Git): `GET /api/audit/export?run_id=R…`.
- Командная строка `python -m bad_checker.auditdelivery status|retry|process|reconcile|export|access-check|auditor-access`
  предназначена для установки без `DynamicUser`. На этом сервере очередь принадлежит пользователю службы,
  поэтому управлять ею нужно через API выше, а не командами от root.

### Отзыв доступа

- Остановить запись: удалить ключ в Settings → Deploy keys репозитория. Очередь сразу перейдёт в `blocked`.
  Можно и иначе: записать `BAD_AUDIT_ENABLED=0` в `/etc/bad-checker/audit.env` и перезапустить службу.
- Убрать ключ с сервера: удалить `/etc/bad-checker/audit_deploy_key*` и
  `/etc/systemd/system/bad-checker.service.d/audit.conf`, затем `systemctl daemon-reload && systemctl restart bad-checker`.
- Закрыть доступ аудитору (ChatGPT): GitHub → Settings → Applications → установленное приложение подключения →
  убрать репозиторий из списка доступных.

### Проверка чтения аудитором (A38, выполняет владелец)

1. В ChatGPT подключить GitHub (Settings → Connectors → GitHub) и разрешить доступ только к закрытому репозиторию.
2. В новом чате без вложений попросить открыть `index/latest.json`. Затем найти запуски за период по
   `index/YYYY/MM/index.json`, открыть запись дня (`delivery_path`, `run_path`) и прочитать запрос и ответ ИИ
   (`runs/R…/ai/Q1/A1/request.json`, `response.json`). Сопоставить их с расчётом (`calculations.jsonl`),
   реестром СГР (`registry_requests.jsonl`) и итогом (`revisions/V*.json`). Получить `archive.zip` и сверить его
   SHA-256 с `archive_sha256` в индексе.
3. Записать результат: `POST /api/audit/auditor-access` с телом `{"status": "readable" | "partial_access" | "denied", "note": "…"}`.
   Его видно в `index/latest.json` и в настройках приложения.
