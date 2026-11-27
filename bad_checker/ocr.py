"""Распознавание текста этикетки с фотографии (Tesseract OCR).

Требуются: системный пакет tesseract-ocr с русским языком (tesseract-ocr-rus)
и Python-пакеты pytesseract, pillow.
"""
from __future__ import annotations

import io
import logging
import re
import time
from pathlib import Path

log = logging.getLogger("bad_checker.ocr")

IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff"}


# Языки распознавания. По умолчанию — русский + английский (точнее и быстрее, чем все сразу);
# другие задаются явно: image_to_text(..., langs="rus+eng+tur"). Должны быть установлены (tesseract-ocr-tur и т. п.)
SUPPORTED_LANGS = ("rus", "eng", "deu", "fra", "spa", "ita", "tur", "chi_sim")
DEFAULT_LANGS = "rus+eng"
INSTALLED_LANGS: set[str] = set()


class OCRUnavailable(RuntimeError):
    pass


def _deps():
    try:
        import pytesseract
        from PIL import Image, ImageOps
    except ImportError as e:  # pragma: no cover
        raise OCRUnavailable(
            "Для распознавания фото установите: pip install pytesseract pillow "
            "и системный пакет tesseract-ocr-rus") from e
    try:
        langs = set(pytesseract.get_languages(config=""))
    except Exception as e:  # pragma: no cover
        raise OCRUnavailable("Не найден исполняемый файл tesseract (apt install tesseract-ocr tesseract-ocr-rus)") from e
    if "rus" not in langs:
        raise OCRUnavailable("В Tesseract нет русского языка (apt install tesseract-ocr-rus)")
    INSTALLED_LANGS.clear()
    INSTALLED_LANGS.update(langs)
    return pytesseract, Image, ImageOps


def resolve_langs(langs: str | list[str] | None) -> str:
    """Оставить только установленные языки; русский добавляется всегда."""
    wanted = langs.split("+") if isinstance(langs, str) else list(langs or DEFAULT_LANGS.split("+"))
    ok = [l for l in wanted if l in INSTALLED_LANGS]
    missing = [l for l in wanted if l not in INSTALLED_LANGS]
    if missing:
        log.warning("Языки OCR не установлены и пропущены: %s", ", ".join(missing))
    if "rus" not in ok:
        ok.insert(0, "rus")
    return "+".join(ok)


TARGET_WIDTH = 1700      # ширина области текста перед распознаванием, px
MAX_SCALE = 2.5
PSM = 4                  # «одна колонка текста разного размера» — лучше всего для этикеток с таблицами


def find_label_box(gray, Image) -> tuple[int, int, int, int] | None:
    """Найти светлую область с текстом (наклейку/этикетку) на фото с тёмным или цветным фоном.

    Берутся строки и столбцы, где больше 45% светлых пикселей. Если область занимает почти всё фото
    или слишком мала — обрезка не делается.
    """
    small = gray.copy()
    small.thumbnail((400, 400))
    w, h = small.size
    px = small.load()
    lo, hi = small.getextrema()
    thr = lo + (hi - lo) * 0.66
    rows = [y for y in range(h) if sum(px[x, y] > thr for x in range(w)) / w > 0.45]
    cols = [x for x in range(w) if sum(px[x, y] > thr for y in range(h)) / h > 0.45]
    if not rows or not cols:
        log.debug("Светлая область не найдена — обрезка не нужна")
        return None
    k = gray.width / w
    box = (int(cols[0] * k), int(rows[0] * k), int((cols[-1] + 1) * k), int((rows[-1] + 1) * k))
    share = (box[2] - box[0]) * (box[3] - box[1]) / (gray.width * gray.height)
    if not 0.12 < share < 0.92:
        log.debug("Светлая область %s занимает %.0f%% фото — обрезка не делается", box, share * 100)
        return None
    log.debug("Найдена этикетка: %s (%.0f%% площади фото)", box, share * 100)
    return box


def _preprocess(img, Image, ImageOps):
    log.debug("Фото: %dx%d, режим %s", img.width, img.height, img.mode)
    img = ImageOps.exif_transpose(img).convert("L")
    box = find_label_box(img, Image)
    if box:
        img = img.crop(box)
    k = min(MAX_SCALE, max(1.0, TARGET_WIDTH / img.width))
    if k > 1.01:
        img = img.resize((int(img.width * k), int(img.height * k)), Image.LANCZOS)
    log.debug("После обрезки и масштаба ×%.2f: %dx%d", k, img.width, img.height)
    return ImageOps.autocontrast(img)


def clean_ocr_text(text: str) -> str:
    from .parser import fix_ocr_text
    text = text.replace("­", "")
    text = re.sub(r"-\n(?=[а-яa-z])", "", text)        # переносы слов
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return fix_ocr_text(text.strip())


def image_to_text(source: str | Path | bytes, langs: str | list[str] | None = None) -> str:
    pytesseract, Image, ImageOps = _deps()
    lang = resolve_langs(langs)
    img = Image.open(io.BytesIO(source) if isinstance(source, bytes) else source)
    img = _preprocess(img, Image, ImageOps)
    t0 = time.time()
    text = pytesseract.image_to_string(img, lang=lang, config=f"--psm {PSM}")
    log.debug("Tesseract (%s, psm %d): %.1f с, %d символов", lang, PSM, time.time() - t0, len(text))
    log.debug("Сырой текст OCR:\n%s", text)
    cleaned = clean_ocr_text(text)
    log.debug("Текст после исправлений:\n%s", cleaned)
    return cleaned


def is_image(path: str | Path) -> bool:
    return Path(path).suffix.lower() in IMAGE_SUFFIXES
