#!/bin/bash
# Установка обновления анализатора БАД на своём сервере (из GitHub, только «вперёд» — fast-forward).
#
# Запускается от root службой bad-checker-update.service, когда веб-интерфейс («Обновить» в настройках) пишет
# запрос в $BAD_UPDATE_DIR/update-request; можно запустить и вручную: sudo bad-checker-update.
# Шаги: забрать новые коммиты → при изменении requirements.txt доустановить пакеты → самопроверка новой версии →
# перезапуск службы → проверка /api/health. Самопроверка или запуск не прошли — возврат прежней версии.
# Ход и итог — в $BAD_UPDATE_DIR/update-status.json (его показывает веб-интерфейс), подробный журнал — update.log.
set -u

APP=${BAD_APP_DIR:-/opt/bad-checker/app}
VENV=${BAD_VENV:-/opt/bad-checker/venv}
STATE=${BAD_UPDATE_DIR:-/var/lib/bad-checker}
SERVICE=${BAD_SERVICE:-bad-checker}
RESTART=${BAD_RESTART_CMD:-systemctl restart "$SERVICE"}
HEALTH=${BAD_HEALTH_URL-http://127.0.0.1:8000/api/health}
# самопроверка: пример с нарушениями должен получить «НЕ СООТВЕТСТВУЕТ» (код выхода 2)
SELFTEST=${BAD_SELFTEST:-'"$VENV/bin/python" -m bad_checker examples/fatburner_bad.txt -o /dev/null; test $? -eq 2'}
HELPER_DEST=${BAD_HELPER_DEST-/usr/local/sbin/bad-checker-update}
PY=${BAD_PYTHON:-python3}
LOG="$STATE/update.log"

git_() { git -c safe.directory="$APP" -C "$APP" "$@"; }

# статус для веб-интерфейса: state, сообщение, версии; запись атомарная (через временный файл)
status() {
  STARTED=${STARTED:-} FROM=${OLD:-} TO=${NEW:-} "$PY" - "$STATE/update-status.json" "$1" "${2:-}" "$LOG" <<'PY'
import json, os, sys, time
path, state, message, log = sys.argv[1:5]
tail = []
if state == "failed":
    try:
        tail = open(log, encoding="utf-8", errors="replace").read().splitlines()[-15:]
    except OSError:
        pass
st = {"state": state, "message": message, "started_at": float(os.environ["STARTED"] or time.time()),
      "updated_at": time.time(), "from": os.environ["FROM"] or None, "to": os.environ["TO"] or None, "log": tail}
if state in ("done", "failed", "uptodate"):
    st["finished_at"] = time.time()
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as f:
    json.dump(st, f, ensure_ascii=False)
os.chmod(tmp, 0o644)
os.replace(tmp, path)
PY
}

say() { echo "$(date '+%F %T') $*"; }

fail() {
  say "ОШИБКА: $1"
  sleep 0.3                                  # tee дописывает журнал — в статус попадут последние строки
  status failed "$1"
  exit 1
}

# откат к прежней версии (после неудачной самопроверки или запуска)
rollback() {
  say "Возврат к прежней версии ${OLD:0:7}"
  git_ reset -q --hard "$OLD" || say "не удалось вернуть файлы программы"
  if [ "${REQ_CHANGED:-0}" = 1 ]; then "$VENV/bin/pip" install -q -r "$APP/requirements.txt" || true; fi
}

wait_health() {
  [ -z "$HEALTH" ] && return 0
  for _ in $(seq 1 30); do
    if "$PY" -c "import json,sys,urllib.request; sys.exit(0 if json.load(urllib.request.urlopen(sys.argv[1], timeout=3)).get('ok') else 1)" "$HEALTH" 2>/dev/null; then
      return 0
    fi
    sleep 1
  done
  return 1
}

main() {
  mkdir -p "$STATE"
  exec 9>"$STATE/.update.lock"
  flock -n 9 || { echo "Обновление уже идёт"; exit 0; }
  exec > >(tee "$LOG") 2>&1
  STARTED=$("$PY" -c 'import time; print(time.time())')
  OLD=$(git_ rev-parse HEAD) || fail "каталог $APP — не клон git"
  NEW=""
  status running "загрузка изменений из GitHub"
  say "Установлена версия ${OLD:0:7}"

  BRANCH=$(git_ symbolic-ref --short HEAD) || fail "программа установлена не с ветки"
  if [ -n "$(git_ status --porcelain --untracked-files=no)" ]; then
    fail "в каталоге программы есть изменённые вручную файлы — обновите вручную (git status)"
  fi
  GIT_TERMINAL_PROMPT=0 git_ fetch -q origin "$BRANCH" || fail "не удалось загрузить изменения из GitHub (git fetch)"
  NEW=$(git_ rev-parse FETCH_HEAD)
  if [ "$NEW" = "$OLD" ]; then
    say "Установлена последняя версия"
    status uptodate "установлена последняя версия"
    exit 0
  fi
  say "Новая версия ${NEW:0:7}:"
  git_ log --format='  %h %s' "$OLD..$NEW" | head -20
  status running "установка версии ${NEW:0:7}"
  git_ merge -q --ff-only FETCH_HEAD || fail "история в GitHub расходится с установленной — обновите вручную"

  REQ_CHANGED=0
  if ! git_ diff --quiet "$OLD" "$NEW" -- requirements.txt; then
    REQ_CHANGED=1
    say "Изменился requirements.txt — установка пакетов"
    status running "установка пакетов Python"
    "$VENV/bin/pip" install -q -r "$APP/requirements.txt" || { rollback; fail "не удалось установить пакеты Python — оставлена прежняя версия"; }
  fi

  status running "самопроверка новой версии"
  say "Самопроверка: $SELFTEST"
  if ! (cd "$APP" && "$VENV/bin/python" -c "import bad_checker.web.server" && eval "$SELFTEST"); then
    rollback
    fail "новая версия не прошла самопроверку — оставлена прежняя ${OLD:0:7}"
  fi
  "$VENV/bin/python" -m compileall -q "$APP/bad_checker" >/dev/null || true

  status running "перезапуск программы"
  say "Перезапуск: $RESTART"
  if ! eval "$RESTART" || ! wait_health; then
    rollback
    eval "$RESTART" || true
    wait_health || true
    fail "новая версия не запустилась — возвращена прежняя ${OLD:0:7}"
  fi

  # сам скрипт обновления — тоже из новой версии (через переименование: работающий bash читает старый файл)
  if [ -n "$HELPER_DEST" ] && [ -f "$APP/deploy/server/update.sh" ] && ! cmp -s "$APP/deploy/server/update.sh" "$HELPER_DEST"; then
    install -m 0755 "$APP/deploy/server/update.sh" "$HELPER_DEST.new" && mv -f "$HELPER_DEST.new" "$HELPER_DEST" \
      && say "Скрипт обновления заменён новым"
  fi
  say "Готово: ${OLD:0:7} → ${NEW:0:7}"
  status done "обновлено до версии ${NEW:0:7}"
}

# весь скрипт читается до запуска: замена файла во время работы ему не мешает
main "$@"
exit $?
