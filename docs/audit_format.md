# Архив для независимого аудита TRTS — формат 1.0

Архив создаёт сайт программы (кнопки «Скачать для аудита (.zip)» в результате, истории, карточке ошибки и пакетной
проверке) и, если на сервере включено автокопирование, сервер кладёт тот же архив в закрытый репозиторий (§ 9 ниже).
Код: запись — `site/js/audit.js`, сборка и проверка в браузере — `site/js/auditexport.js`, связка с программой —
`site/js/app/05-audit.js`, `78-audit-ui.js`, `79-audit-delivery.js`; независимая проверка — `bad_checker/auditverify.py`
(`tools/verify_audit.py`); повтор без сети — `tools/audit_replay.js`; доставка — `bad_checker/auditdelivery.py`.

## 1. Версии

| Что | Где | Значение |
|---|---|---|
| Формат архива | `manifest.json` → `schema_version` | `1.0` (валидатор принимает `1.x`; новые поля в 1.x только добавляются) |
| Схемы записей | `schemas/*.schema.json`, `schemas/compatibility.json` | JSON Schema 2020-12 |
| Программа | `manifest.json` → `app_version`, `build`, `git_commit` (или `git_commit_reason`) | build — SHA-256 файлов сайта |
| Справочники | `resources/index.json`, `environment.json` | SHA-256 каждого файла `bad_checker/data/*.json` на момент выгрузки и на момент запуска |
| Индекс хранилища | `index/latest.json` → `format`, `version` | `trts-audit-index`, 1 |
| Опись доставки | `exports/…/delivery.json` → `format`, `version` | `trts-audit-delivery`, 1 |

## 2. Состав ZIP

```
00_README_RU.md      как читать архив (профиль, полнота, ограничения)
01_SUMMARY_RU.md     сводка: итог, маршрут, расхождения, ошибки; при нескольких запусках — «Отчёт за период»
manifest.json        паспорт и SHA-256/размер/назначение/чувствительность каждого файла (кроме себя)
index.csv            строка на запуск или позицию пакета, включая неуспешные (UTF-8 с BOM, «;», формулы обезврежены)
environment.json     версия, сборка, сервер, справочники по запускам
coverage.json        ожидаемые и выполненные этапы и критерии; выдачи по каналам; воспроизводимость
conflicts.jsonl      расхождения (раздел 5)
errors.jsonl         ошибки, тайм-ауты, отмены, прерывания, сбои записи журнала
redactions.json      что исключено или обезличено и как это влияет на проверку
runs/{run_id}/       журнал запуска (раздел 3)
batches/{batch_id}.json  сводка пакета: все позиции по исходному порядку, включая ожидающие и отменённые
blobs/sha256/…       байты оригиналов и изображений (только «Полный внутренний» и только если сохранялись)
resources/           справочники и шаблоны запросов ИИ с хешами
schemas/             JSON Schema, status_map.json (исходный статус программы → критерий), compatibility.json
replay/{run_id}/plan.json  вход анализатора и ожидаемые значения по ревизиям (для tools/audit_replay.js)
legacy/              записи истории, сделанные до журнала (качество legacy_partial)
```

Журнал запуска `runs/{run_id}/`: `run.json`, `events.jsonl`, `inputs.jsonl`, `sources/` (текст, `page_map.json`,
фрагменты), `transforms.jsonl`, `ai/Q*/` (`call.json`, `A*/request.json`, `A*/response.json`, `adoption.json`,
`result.json`), `ai_stages.jsonl`, `facts.jsonl`, `edits.jsonl`, `corrections.jsonl`, `analysis/` (вход анализатора,
строки журнала движка), `calculations.jsonl`, `checks.jsonl`, `findings.jsonl`, `registry_numbers.jsonl`,
`registry_requests.jsonl`, `revisions/V*.json`, `outputs.jsonl`, `history.jsonl`, `conflicts.jsonl`, `errors.jsonl`,
`trace_gaps.jsonl`, `environment.json`.

Время в `A*/response.json` (с версии 2026-12-16.6): `duration_ms` — ожидание на устройстве (`duration_basis: "device_wait"`);
`model_ms` и `server_timing` (`job_started_at`, `job_finished_at`, `upstream_ms`) — сколько отвечала модель по часам сервера;
`client_wait` (`polls`, `pauses`, `paused_ms`) — паузы опроса дольше 10 с (приложение свёрнуто, экран погашен, нет связи).
Ответ модели в это время ждёт на сервере; большое `duration_ms` при малом `model_ms` — пауза устройства, а не медленная модель.

Ссылка на доказательство — путь внутри архива с необязательным фрагментом: `runs/R…/calculations.jsonl#C3`,
`runs/R…/ai/Q1/adoption.json#/data/actives/0` (JSON Pointer), `blobs/sha256/…`. Валидатор проверяет, что каждая
ссылка ведёт на существующий файл, а строка JSONL с таким ID существует.

## 3. Идентификаторы

| ID | Вид | Смысл |
|---|---|---|
| `export_id` | `X` + 20 hex | выгрузка; детерминирован по содержимому (та же ревизия → тот же архив, те же байты) |
| `previous_export_id` | | прежняя выгрузка тех же запусков (ревизии не перезаписываются) |
| `run_id` | `R` + base36 | запуск проверки (одна попытка проверить один вход) |
| `revision_id` | `V1`, `V2`, … | ревизия результата внутри запуска (поздний реестр, сверка ИИ, правка — новая ревизия). Ревизия — полный снимок: сводки `sgr_label`, `recheck` (из ревизии реестра), `ai_sgr` (до нового ответа реестра) и `ai_text` переходят в следующие ревизии; `from_revision` — в какой ревизии сводка получена (с версии 2026-12-16.6; раньше сводка была только в своей ревизии) |
| `product_id`, `product_revision_id`, `input_set_hash` | | товар, редакция состава, хеш входа — сопоставимость повторов |
| `batch_id`, `item_id`, `item_index` | `B…`, `I…` | пакет и позиция в исходном порядке |
| `parent_run_id`, `comparison_group_id` | | перепроверка и группа сравнения маршрутов |
| `event_id` + `seq` | `E1…` | событие; `seq` строго возрастает без пропусков (пропуск → TRACE_GAP) |
| `call_id`/`request_id`, попытка | `Q1`, `A1` | обращение к ИИ и его попытки |
| `conflict_id`, `error_id`, `calc_id`, `check_id`, `fact_id` | | записи соответствующих потоков |

## 4. Статусы (раздельные оси)

- Обработка запуска (`run_status`): `queued`, `running`, `succeeded`, `partial`, `failed`, `cancelled`, `interrupted`.
- Этап (`events.jsonl` → `status`): `completed`, `failed`, `pending`, `running`, `partial`, `skipped_by_user`,
  `not_applicable`, `not_requested`, `unavailable`, `fallback`, `discarded_stale`, `applied`, `cancelled`, `interrupted`.
- Критерий (`checks.jsonl` → `status`): `pass`, `fail`, `unknown` (ручной пункт), `not_run`, `not_applicable`;
  исходный статус программы — `app_status` (`schemas/status_map.json`).
- Итог программы (`verdict`), готовность к печати (`readiness`) и разрешение на печать (`permission: not_implemented`) — разные поля.
- Качество архива (`archive_quality`, `completeness`): `complete`, `partial`, `legacy_partial`, `invalid`.
- Расхождение: `open`, `confirmed`, `explained`, `suspected`, `insufficient_data`, `resolved`.
- Источник (`source_kind`): `real`, `fixture`, `synthetic`, `mixed` — тестовые запуски считаются отдельно.
- Доставка (§ 9): `queued`, `uploading`, `verifying`, `verified`, `retry_wait`, `blocked`, `failed`.
- Доступ аудитора к хранилищу: `untested`, `readable`, `partial_access`, `denied`.

## 5. События

`event_type`: `run_start`, `run_end`, `stage_start`, `stage_end`, `stage` (одиночная отметка). Поля:
`event_id, run_id, seq, event_type, stage, status, started_at, ended_at, duration_ms` (по монотонным часам), `actor`
(`program` — алгоритм программы, `user` — действие человека; обращения к ИИ — отдельные события этапа `ai_call`
с `component: openrouter|server`), `component, version, input_refs, output_refs, attempt, parent_event_id,
request_id, revision_id, reason_code`.

Этапы (`stage`): `run`, `input`, `intake`, `ocr`, `ocr_retry`, `ai_extract`, `reparse_ai`, `review`, `analyze`,
`registry`, `ai_sgr`, `ai_text`, `ai_call` (каждая попытка), `output`. Этапы обработки ответа ИИ (`ai_stages.jsonl`):
`unwrap`, `parse`, `shape`, `strict_schema`, `validate`, `normalize`, `map`, `source_authority`, `compare_with_rules`.

Коды причин (`reason_code`, `errors.jsonl` → `code`): `NEW_INPUT`, `NEW_CHECK` (устаревший ответ отброшен),
`USER_STOP`, `NOT_FINISHED`, `ITEM_FAILED`, `RECOVERED_UNFINISHED` (страница закрыта до завершения),
`REGISTRY_ERROR`, `NETWORK`, `NO_SERVER`, `HTTP_400`, `AI_HTTP_<код>`, `AI_NETWORK`, `AI_PARSE_FAILED`, `OCR_FAILED`,
`NO_TEXT`, `FEW_LETTERS`, `INPUT_READ`, `LAYOUT_READ`, `RESOURCE_UNAVAILABLE`, `RESOURCE_PARSE`,
`JOURNAL_WRITE_FAILED`, `OUTPUT_HASH`, `UI_ERROR`, `LEGACY_ENTRY`, `USER_RERUN`, `USER_REPARSE`, `USER_REPARSE_AI`,
`FILLED_BY_AI`, `FILLED_BY_RULES`, `FILLED_REVIEW_FORM`, `BATCH_RETRY`, `RUN_FAILED`, `RUN_INTERRUPTED`, `ERROR`.

## 6. Расхождения (`conflicts.jsonl`)

Поля: `conflict_id, type, run_ids, revision_ids, stage_first_seen, left_ref, right_ref, expected_relation, observed,
impact, context, status, resolution, evidence_refs`. Расхождение — запись о наблюдении, а не приговор: правильно
зарегистрированная ошибка вычисления и правильность самого вычисления оцениваются отдельно.

| Тип | Когда | Где возникает |
|---|---|---|
| `INPUT_TRANSCRIPT` | ИИ переписал введённое число или текст (125 → 12,5) | при приёме ответа ИИ |
| `VALUE_BINDING` | количество или единица в анкете не совпадает с цитатой (мкг ↔ мг, 250 %, МЕ) | при приёме ответа ИИ |
| `GROUP_POLICY` | разные дозы для групп — какая выбрана и почему | при приёме ответа ИИ |
| `DUPLICATE_SCOPE` | одно вещество несколькими строками: суммировано, взят диапазон или противоречие | после расчёта |
| `ENGINE_PARITY` | расчёт браузера ≠ расчёт сервера | только при наличии ответа сервера; сайт считает одним движком, паритет движков проверяется тестами (`tests/test_js_parity.py`) |
| `ROUTE_PARITY` | одинаковый вход разными маршрутами (одиночно/пакетом) дал разный итог | при выгрузке |
| `AI_CONTRADICTION` | ответ ИИ противоречит сам себе (100 % при расхождениях) | сверка СГР с ИИ |
| `COVERAGE_GAP` | этап или страница не обработаны (растровые страницы без распознавания, нет реестра) | вход, распознавание |
| `REGISTRY_STATE` | реестр не ответил, неполон, не найден | реестр |
| `REVISION_DRIFT` | итог между ревизиями изменился | при выгрузке |
| `RECHECK_PROOF` | замечание исчезло при перепроверке без доказательства устранения | перепроверка |
| `UNSAFE_EDIT` | подсказка меняет смысл (отрицание, знак, вещество) | корректор текста |
| `OUTPUT_PARITY` | выданный файл (PDF/DOCX/MD/XLSX) расходится с ревизией по готовности или числам | при выгрузке |
| `CONFIG_DRIFT` | справочники запуска ≠ справочникам выгрузки | при выгрузке и повторе |
| `TRACE_GAP` | пропуск в журнале (переполнение, отказ накопителя, разрыв `seq`) | запись журнала |

## 7. Профили выгрузки и защита данных

- «Для внешнего аудита» (`external`, по умолчанию, единственный для автокопирования): ключи и токены удалены;
  телефоны, e-mail, ИНН/ОГРН, ФИО индивидуальных предпринимателей, IP и имена файлов заменены согласованными
  псевдонимами (`Фамилия1 И.О.`, `+7 (000) 000-00-01`); оригиналы, изображения для модели и необработанные ответы
  исключены; есть SHA-256 и размеры. Каждая замена — в `redactions.json`.
- «Полный внутренний» (`internal`) — только по явному выбору в окне выгрузки; сохраняет персональные данные и
  (если включён «Полный журнал») байты оригиналов на 7 дней.
- Заголовки авторизации в записях запросов к ИИ не сохраняются никогда.

## 8. Проверка и повтор

`python3 tools/verify_audit.py архив.zip [--json]` — без сети и без исполнения содержимого: состав, обязательные
поля, SHA-256 и размеры по `manifest.json`, JSON/JSONL, перечни статусов и типов, ссылки, безопасные имена путей,
`seq` без разрывов, секреты, ZIP-бомбы. Код выхода 0 — годен, 1 — найдены нарушения (путь и причина каждого), 2 —
файл не читается.

`node tools/audit_replay.js архив.zip [--data archive|site] [--run ID] [--json]` — повтор расчёта по сохранённым
входам и ответам без сети (сетевые модули заблокированы, попытки считаются) и без платных запросов. Сравниваются
нормализованные значения по этапам: суточные дозы и нормы → проверки маркировки → коды замечаний → счётчики → итог;
выводится первый разошедшийся этап.

Шаги ИИ (с версии 2026-12-16.7): ревизии `ai_sgr` и `ai_text` повторяются без обращения к модели — по сохранённому
ответу (`ai/{call}/A*/response.json → content`, только при сборе `full`) и `adoption.json`. Сверка с СГР: разбор ответа →
проверка ответа программой (`overall`, `level`, ответы по замечаниям, непроверенные цитаты, неполнота) против
`adoption.normalized`. Корректор: разбор → отбор правок (фрагмент в тексте, число и единица, смысл, расхождение с
написанием в СГР) против `corrections.jsonl`. Без текста ответа этап разбора пропускается — шаг помечается неполным.

Итог: `match` (выполненные шаги совпали, сеть не трогали) и `complete` (ничего не пропущено) — разные утверждения;
`status`: `match_complete` | `match_incomplete` | `mismatch`. Код выхода 0 — всё совпало и повтор полный, 3 — выполненное
совпало, но повтор неполный, 1 — расхождение или другие справочники, 2 — ошибка.

Сравниваются только нормализованные значения: `verdict`, `counts`, коды замечаний (без учёта порядка),
`label_checks` (пункт и статус), по веществам `daily_min`, `daily`, `unit`, `upper` (числа — 12 значащих цифр).
Тексты сообщений не сравниваются. Опубликованный перечень изменчивых полей, которые не сравниваются никогда, —
`schemas/compatibility.json` → `volatile_fields`: `created_at`, `started_at`, `ended_at`, `at`, `sent_at`,
`received_at`, `updated_at`, `duration_ms`, `export_id`, `event_id`, `trace_id`, `provider_request_id`.

## 9. Хранилище для аудита (автокопирование, ТЗ § 12)

Закрытый репозиторий GitHub (не репозиторий кода). Пишет только сервер программы ключом развёртывания; браузер ключей
не знает. Перед записью сервер проверяет: репозиторий закрыт (аноним получает 404 от API GitHub; не реже раза в минуту),
ключ даёт доступ, корневой коммит совпадает с закреплённым (подменённый или пересозданный репозиторий не примет данные).
Принимается только архив, прошедший `auditverify`, и только разрешённого профиля (`BAD_AUDIT_PROFILES`):

- по умолчанию — `external` («Для внешнего аудита», обезличенный, без оригиналов);
- `BAD_AUDIT_CAPTURE=full` — максимально полная копия по решению владельца: все устройства ведут полный журнал новых
  проверок (оригиналы фото и файлов, изображения для модели, необработанные ответы ИИ), в хранилище уходит `internal`
  («Полный»: без обезличивания, секреты удалены всегда), оригиналы `blobs/…` раскладываются ещё и отдельными файлами;
  архив больше лимита приёма (`BAD_AUDIT_MAX_ZIP`, 100 МБ) уходит запасным профилем `external`. Профиль каждой
  выгрузки — `delivery.json` → `profile` и `manifest.json` → `export_profile`; действующая политика —
  `index/latest.json` → `capture_policy`, `export_profiles`. Проверки, сделанные до включения, полными не станут
  (`completeness`: `legacy_partial` или `partial`).

```
README.md                         как читать (на русском)
index/latest.json                 время последней проверенной доставки, диапазон дат, месяцы, последние 50 записей, пробелы, очередь
index/YYYY/MM/index.json          месяц: дни → страницы, уникальные запуски и ревизии
index/YYYY/MM/DD/NNNN.jsonl       записи по дню начала запуска (до 500 на страницу)
index/YYYY/MM/updates.jsonl       изменения по времени доставки (поздние ревизии)
exports/YYYY/MM/DD/{export_id}/   archive.zip (≤ порога), manifest.json, 00_README_RU.md, 01_SUMMARY_RU.md, index.csv,
                                  conflicts.jsonl, errors.jsonl, coverage.json, redactions.json, environment.json,
                                  runs/{run_id}/… (текстовые файлы; JSONL > 1 МБ — частями .partNNN.jsonl), delivery.json;
                                  профиль «Полный» — ещё blobs/… (оригиналы и изображения отдельными файлами)
reconciliation/YYYY/MM/DD.json    сверка журнала запусков сервера с копиями, прочитанными заново
```

Запись индекса (`index/…/NNNN.jsonl`): `run_id, revision_id, export_id, batch_id, item_id, parent_run_id, started_at,
finished_at, updated_at, mode, source_kind, app_version, build, git_commit, run_status, assessment, print_status,
registry_state, ai_call_count, conflict_count, error_count, completeness, capture_profile, delivery_status,
archive_path, archive_sha256, archive_bytes, manifest_path, summary_path, limitations` + `delivery_path, run_path,
role (primary/context), is_latest_revision, is_final, previous_export_id, data_commit, access, null_reasons`.
Пустое значение всегда объяснено в `null_reasons`.

Флаги записи (с версии 2026-12-16.7): `is_latest_revision` — последняя ревизия среди копий запуска; `process_state` —
`terminal` (запуск завершён) или `in_progress`; `is_final_revision` — последняя ревизия завершённого запуска;
`has_conclusion` — есть итог программы и запуск не отменён, не прерван и не упал; `is_canonical` — одна запись на
запуск (последняя ревизия, не снимок, роль `primary`, последняя доставка); `is_final = is_final_revision и is_canonical`.
`index/latest.json → runs_summary`: `unique_runs`, `final`, `with_conclusion`, `in_progress`. Сверка
(`reconciliation/…`) за вчерашний день закрывается один раз (`last_closed_day`), за сегодняшний — обновляется вместе
с индексом после каждой доставки новых данных (`last_reconcile_day`). Пересчёт флагов по уже записанным копиям —
`python -m bad_checker.auditdelivery reindex`.

Сервер записывает выгрузку, отправляет, читает обратно отдельной копией и сверяет SHA-256 и размер каждого файла;
только после этого обновляет индекс. Архив больше `BAD_AUDIT_GIT_MAX` (20 МБ) в Git не кладётся: запись получает
`access: partial_access`, `unavailable` и путь к тексту; байты — `GET /api/audit/export?run_id=…` (тот же архив).

## 10. Что добавлено в записи с версии 2026-12-16.7

- `revisions/Vn.json → ai_sgr`: `overall` (`null`, если ИИ не дал число 0–100), `score_note`, `level`, `level_by_score`,
  `capped`, `cap_reasons` (почему категория ниже процента), `call_id`; `→ corrections` — решения по правкам корректора
  (внесено / только вручную / не внесено из-за расхождения с СГР / фрагмент не найден).
- `ai/{call}/adoption.json` сверки с СГР: `raw_data` (ответ модели как разобран) и `normalized` (после проверки
  программой), `score_rejected`, `level_capped`; корректора — `blocked_sgr_conflict`.
- `corrections.jsonl`: `decision`, `reason`, `detectors.sgr_conflict` (написание в СГР, номер замечания программы, ответ ИИ).
- `outputs/ui-Vn.json`: `ai_sgr` (заголовок с процентом и категорией, предупреждения, причины снижения) и `ai_text`
  (строки корректора с решением) — снимок после перерисовки экрана.
- `01_SUMMARY_RU.md` и `index.csv`: имя продукта (в отчётах движка — строка); итог ревизии без отчёта берётся из ревизии.
