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

## Настройки

- `BAD_UPDATE_TOKEN` — пароль на запуск обновления из браузера. Задаётся в `bad-checker.service`
  (`Environment=BAD_UPDATE_TOKEN=…`), тогда в настройках приложения появляется поле для пароля. Без пароля
  обновить сервер может любой посетитель сайта. Но поставить он может только последнюю версию из GitHub, не чаще
  раза в 30 секунд, и только когда новая версия действительно есть.
- Без `BAD_UPDATE_DIR` (или без `bad-checker-update.path`) кнопка только проверяет и сообщает о новой версии.
- Если на сервере файлы программы изменены вручную, обновление отказывается их перезаписывать. Оно отказывается
  и тогда, когда история в GitHub переписана. В обоих случаях нужно обновить вручную: `git -C /opt/bad-checker/app status`.
