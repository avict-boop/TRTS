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
