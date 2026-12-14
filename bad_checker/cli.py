"""Командная строка: python -m bad_checker <файл> [опции]."""
from __future__ import annotations

import argparse
import logging
import sys

from .analyzer import analyze
from .debuglog import setup_logging
from .models import Level
from .parser import load_product
from .report import FORMATTERS


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        prog="bad_checker",
        description="Анализ состава БАД на соответствие требованиям законодательства РФ/ЕАЭС",
        epilog="Код возврата: 0 — замечаний нет, 1 — есть предупреждения, 2 — есть нарушения, "
               "3 — фото не распознано, 4 — файл не прочитан или входные данные неверны.")
    ap.add_argument("file", help="JSON-описание продукта или текстовый файл с составом/этикеткой")
    ap.add_argument("-n", "--per-day", type=float, default=None,
                    help="сколько единиц (таблеток/капсул) принимается в сутки")
    ap.add_argument("-f", "--format", choices=FORMATTERS, default="text", help="формат отчёта")
    ap.add_argument("-o", "--output", help="сохранить отчёт в файл")
    ap.add_argument("--lang", default=None,
                    help="языки распознавания фото через «+», например rus+eng+tur (по умолчанию rus+eng)")
    ap.add_argument("--ai", action="store_true",
                    help="распознавать фото моделью ИИ через OpenRouter (ключ — переменная OPENROUTER_API_KEY)")
    ap.add_argument("--model", default=None, help="модель OpenRouter, например anthropic/claude-sonnet-5.5")
    ap.add_argument("-v", "--verbose", action="store_true", help="журнал основных шагов (в stderr)")
    ap.add_argument("--debug", action="store_true",
                    help="подробный журнал отладки: обработка фото, сырой текст OCR, разбор состава, "
                         "каждое совпадение со справочниками и каждая проверка")
    ap.add_argument("--log-file", help="дополнительно записать журнал в файл")
    args = ap.parse_args(argv)
    setup_logging(logging.DEBUG if args.debug else logging.INFO if args.verbose else logging.WARNING,
                  args.log_file)

    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")

    from .vision import VisionError
    from .ocr import OCRUnavailable
    from .parser import InputError
    try:
        product = load_product(args.file, units_per_day=args.per_day, langs=args.lang, ai=args.ai, model=args.model)
    except VisionError as e:
        print(f"Ошибка распознавания ИИ: {e}", file=sys.stderr)
        return 3
    except OCRUnavailable as e:
        print(f"Распознавание фото недоступно: {e}", file=sys.stderr)
        return 3
    except InputError as e:
        print(f"Ошибка во входном JSON: {e}", file=sys.stderr)
        return 4
    except (OSError, UnicodeDecodeError) as e:   # нет файла, нет доступа, не UTF-8, не изображение — не путать с кодом 1
        print(f"Не удалось прочитать файл «{args.file}»: {e}", file=sys.stderr)
        return 4
    report = analyze(product)
    text = FORMATTERS[args.format](report)
    if args.output:
        with open(args.output, "w", encoding="utf-8") as fh:
            fh.write(text + "\n")
        print(f"Отчёт сохранён: {args.output} — {report.verdict}")
    else:
        print(text)
    # Код возврата: 0 — ок, 1 — есть предупреждения, 2 — есть нарушения (3 и 4 — ошибки распознавания и входных данных, выше)
    if report.count(Level.CRITICAL):
        return 2
    return 1 if report.count(Level.WARNING) else 0


if __name__ == "__main__":
    sys.exit(main())
