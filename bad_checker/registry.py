"""Запрос к Единому реестру свидетельств о государственной регистрации (СГР) ЕАЭС.

Реестр — справочник 1995 на портале НСИ ЕАЭС (https://nsi.eaeunion.org), открытый API:
  GET https://nsi.eaeunion.org/api/v1/dictionaries/1995/elements
      ?conditions[0].conditionType=like&conditions[0].code=NUMB_DOC&conditions[0].value=…

Из браузера реестр не вызвать: на запросы с чужого сайта (заголовок Origin) портал отвечает 403.
Поэтому сайт обращается к нашему серверу (/api/registry), а он — к реестру. Сравнение записи
реестра с этикеткой делает сайт (js/registry.js), сервер только передаёт данные.
"""
from __future__ import annotations

import json
import logging
import time
import urllib.error
import urllib.parse
import urllib.request

log = logging.getLogger("bad_checker.registry")

BASE = "https://nsi.eaeunion.org/api/v1/dictionaries/1995/elements"
CARD_URL = "https://nsi.eaeunion.org/portal/1995/card/{id}"
FIELDS = {"NUMB_DOC", "NAME_PROD"}                 # по чему можно искать
KEEP = ("NUMB_DOC", "STATUS", "DATE_DOC", "NAME_PROD", "OKP_PROD", "DOC_LABEL", "DOC_USEAREA", "DOC_NORM",
        "FIRMMADE_NAME", "FIRMMADE_ADDR", "FIRMMADE_COUNTRY_NAME", "FIRMGET_NAME", "FIRMGET_ADDR",
        "N_ALFA_NAME", "DOC_GIGHARK")              # что отдаём сайту
TIMEOUT = 25
CACHE_TTL = 12 * 3600
MAX_LIMIT = 50
_cache: dict[tuple, tuple[float, dict]] = {}


class RegistryError(RuntimeError):
    pass


def _trim(el: dict) -> dict:
    data = el.get("data") or {}
    return {"id": el.get("id"), "dateTimeFrom": el.get("dateTimeFrom"), "dateTimeTo": el.get("dateTimeTo"),
            "card_url": CARD_URL.format(id=el.get("id")), "data": {k: data.get(k) for k in KEEP}}


# итог последнего обращения к порталу — для /api/health (None — обращений ещё не было)
status: dict = {"reachable": None, "checked_at": None, "error": None}


def _mark(ok: bool, error: str | None = None) -> None:
    status.update(reachable=ok, checked_at=time.strftime("%Y-%m-%dT%H:%M:%S"), error=error)


def query(field: str, value: str, limit: int = 20) -> dict:
    """Поиск в реестре по номеру (NUMB_DOC) или названию продукции (NAME_PROD), условие «содержит»."""
    if field not in FIELDS:
        raise ValueError(f"поиск возможен только по {', '.join(sorted(FIELDS))}")
    value = " ".join(str(value).split())
    if not (3 <= len(value) <= 120):
        raise ValueError("строка поиска — от 3 до 120 символов")
    limit = max(1, min(int(limit), MAX_LIMIT))
    key = (field, value.lower(), limit)
    hit = _cache.get(key)
    if hit and time.time() - hit[0] < CACHE_TTL:
        log.debug("Реестр СГР: %s «%s» — из кэша", field, value)
        return hit[1]
    params = {"conditions[0].conditionType": "like", "conditions[0].code": field, "conditions[0].value": value,
              "offset": 0, "limit": limit}
    url = BASE + "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "bad-checker/1.0"})
    t0 = time.time()
    last: Exception | None = None
    for attempt in range(2):                      # портал иногда обрывает соединение — одна повторная попытка
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
                raw = json.loads(r.read())
            break
        except urllib.error.HTTPError as e:
            _mark(False, f"ошибка {e.code}")
            raise RegistryError(f"реестр ЕАЭС ответил ошибкой {e.code}") from e
        except (urllib.error.URLError, TimeoutError, ConnectionError, json.JSONDecodeError) as e:
            last = e
            log.warning("Реестр СГР: попытка %d не удалась: %s", attempt + 1, e)
    else:
        _mark(False, str(last))
        raise RegistryError(f"реестр ЕАЭС недоступен: {last}")
    _mark(True)
    out = {"elements": [_trim(e) for e in raw.get("elements") or []]}
    log.debug("Реестр СГР: %s «%s» → %d записей за %.1f с", field, value, len(out["elements"]), time.time() - t0)
    _cache[key] = (time.time(), out)
    if len(_cache) > 500:
        _cache.pop(next(iter(_cache)))
    return out
