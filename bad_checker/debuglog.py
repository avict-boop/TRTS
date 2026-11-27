"""Журнал отладки: настройка вывода и сбор записей для API.

Все модули пишут в логгеры «bad_checker.*»:
  bad_checker.ocr      — обработка фото: размеры, обрезка, масштаб, языки, время, сырой и исправленный текст
  bad_checker.parser   — блок состава, разбиение на компоненты, исправления OCR
  bad_checker.analyzer — каждое совпадение со справочниками, пересчёт доз, проверки маркировки и СГР, итог
  bad_checker.web      — запросы к серверу
"""
from __future__ import annotations

import logging
import sys
from contextlib import contextmanager

FORMAT = "%(asctime)s.%(msecs)03d %(levelname)-7s %(name)s: %(message)s"
DATEFMT = "%H:%M:%S"


def setup_logging(level: int = logging.WARNING, log_file: str | None = None) -> None:
    """Включить журнал «bad_checker» (сторонние библиотеки остаются тихими)."""
    logger = logging.getLogger("bad_checker")
    logger.setLevel(level)
    logger.handlers.clear()
    handlers: list[logging.Handler] = [logging.StreamHandler(sys.stderr)]
    if log_file:
        handlers.append(logging.FileHandler(log_file, encoding="utf-8"))
    for h in handlers:
        h.setFormatter(logging.Formatter(FORMAT, DATEFMT))
        logger.addHandler(h)
    logger.propagate = False


class _ListHandler(logging.Handler):
    def __init__(self) -> None:
        super().__init__(logging.DEBUG)
        self.records: list[str] = []
        self.setFormatter(logging.Formatter("%(relativeCreated)7.0f мс %(name)s: %(message)s"))

    def emit(self, record: logging.LogRecord) -> None:
        self.records.append(self.format(record))


@contextmanager
def capture_logs():
    """Собрать все записи журнала внутри блока (для ответа API с debug=true)."""
    logger = logging.getLogger("bad_checker")
    handler = _ListHandler()
    old_level = logger.level
    logger.addHandler(handler)
    logger.setLevel(logging.DEBUG)
    try:
        yield handler.records
    finally:
        logger.removeHandler(handler)
        logger.setLevel(old_level)
