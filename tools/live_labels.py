"""Прогон этикеток через настоящий интерфейс программы (Chromium, Playwright) — все режимы, включая проверки ИИ.

Каждая проверка — обычный запуск программы: журнал аудита ведёт сам сайт и сам отправляет архив на сервер
(автокопирование в закрытое хранилище). Скрипт только нажимает кнопки, ждёт окончания и записывает, что увидел.

    python tools/live_labels.py URL КАТАЛОГ_С_PDF_И_ФОТО КАТАЛОГ_ОТЧЁТА [режимы] < пароль

Берутся файлы .pdf, .jpg, .jpeg, .png. Фото этикеток проходят режимы photo, package и пакетные; режимы layout,
layout_ai и text для фото не применимы (нет макета и текстового слоя) — в журнале пропуск с причиной.

Режимы (через запятую, по умолчанию все): layout, layout_ai, photo, text, package, batch_ai_all, batch_ai.
Пароль сайта читается со stdin (пусто — сайт без пароля). Переменные: LABELS — подстроки имён файлов через запятую,
CHROME — путь к Chromium, NO_AI_CHECKS=1 — без сверки ИИ с СГР и проверки текста ИИ (отладка без затрат).
"""
import json
import os
import pathlib
import subprocess
import sys
import time
import traceback

from playwright.sync_api import sync_playwright

BASE = sys.argv[1].rstrip("/")
SRC = pathlib.Path(sys.argv[2])
OUT = pathlib.Path(sys.argv[3])
MODES = (sys.argv[4] if len(sys.argv) > 4 else "layout,layout_ai,photo,text,package,batch_ai_all,batch_ai").split(",")
ONLY = [x for x in os.environ.get("LABELS", "").split(",") if x]
AI_CHECKS = os.environ.get("NO_AI_CHECKS") != "1"
PASSWORD = sys.stdin.read().strip() if not sys.stdin.isatty() else ""
OUT.mkdir(parents=True, exist_ok=True)
LOG = open(OUT / "log.jsonl", "a", encoding="utf-8")


def log(**kw):
    kw["at"] = time.strftime("%Y-%m-%dT%H:%M:%S")
    LOG.write(json.dumps(kw, ensure_ascii=False) + "\n"); LOG.flush()
    print(json.dumps(kw, ensure_ascii=False)[:600], flush=True)


def pdf_text(p):
    try:
        return subprocess.run(["pdftotext", "-layout", str(p), "-"], capture_output=True, text=True, timeout=60).stdout.strip()
    except Exception:
        return ""


IMAGES = (".jpg", ".jpeg", ".png")


def pdf_png(p):
    """Страница макета как фото: 200 точек на дюйм (наклейка 70×90 мм ≈ 550×710 точек). Фото — как есть."""
    if p.suffix.lower() in IMAGES:
        return p
    dst = OUT / "png" / p.stem
    dst.parent.mkdir(exist_ok=True)
    subprocess.run(["pdftoppm", "-r", "200", "-png", "-f", "1", "-l", "1", "-singlefile", str(p), str(dst)], check=True, timeout=120)
    return dst.with_suffix(".png")


JS_CLICK = """(prefix) => {
  const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim().startsWith(prefix) && !x.disabled);
  if (!b) return false;
  const d = b.closest('details'); if (d) d.open = true;
  b.scrollIntoView({block: 'center'}); b.click(); return true;
}"""
JS_STATE = """() => {
  const t = (s) => [...document.querySelectorAll(s)].map(x => x.textContent.replace(/\\s+/g, ' ').trim()).filter(Boolean);
  const vis = (id) => { const e = document.getElementById(id); return !!e && !e.hidden; };
  let outbox = [], sent = {};
  try { outbox = JSON.parse(localStorage.getItem('auditOutbox') || '[]'); sent = JSON.parse(localStorage.getItem('auditSent') || '{}'); } catch (e) {}
  return {
    step: [1, 2, 3].find(n => vis('step-' + n)) || null,
    verdict: t('#verdict-title')[0] || null,
    summary: t('.verdict p')[0] || null,
    print: t('.print-status')[0] || null,
    registry_wait: !!document.querySelector('.reg-wait'),
    registry: t('.reg-box').slice(0, 2).map(x => x.slice(0, 400)),
    sgr_label: t('#sec-sgrlabel .sgr-head, .sgr-label .sgr-head').slice(0, 1),
    sgr_ai_button: !!document.querySelector('.sgr-ai button'),
    sgr_ai_busy: !!document.getElementById('sgr-ai-wait'),
    sgr_ai: t('.sgr-ai .sgr-head').slice(0, 1).concat(t('.sgr-ai .error')),
    sgr_ai_notes: t('.sgr-ai > .sgr-unv').slice(0, 6).map(x => x.slice(0, 300)),
    text_ai_busy: !!document.getElementById('ai-text-wait'),
    text_ai: t('.lf-ai li').slice(0, 30).map(x => x.slice(0, 200)),
    text_ai_error: t('p.error').filter(x => /Проверка текста ИИ/.test(x)),
    errors: t('#err').concat(t('.error')).slice(0, 6),
    status: t('#ocr-status')[0] || null,
    fixes: t('.fix-sum li').slice(0, 40).map(x => x.slice(0, 220)),
    outbox: outbox.map(x => ({kind: x.kind, id: x.id, attempts: x.attempts, last_error: x.last_error || null})),
    sent_count: Object.keys(sent).length,
    batch_running: vis('batch-stop') && !document.getElementById('batch-stop').hidden,
    batch_done: vis('batch-result'),
    batch_stats: t('#batch-stats')[0] || null,
  };
}"""
# Шаг «Текст»: поля состава как их увидел пользователь — с пометками (расхождение с текстом, повторное чтение строки)
JS_REVIEW = """() => [...document.querySelectorAll('#comp-list .comp-row')].map(r => {
  const v = (s) => { const e = r.querySelector(s); return e ? (e.value || '').trim() : null; };
  const a = r.querySelector('.c-amount');
  let rr = null; try { rr = r.dataset.reread ? JSON.parse(r.dataset.reread) : null; } catch (e) {}
  return {name: v('.c-name'), amount: v('.c-amount'), unit: v('.c-unit'), flag: !!(a && a.classList.contains('c-flag')),
          title: a && a.title ? a.title.slice(0, 300) : null, reread: rr ? {status: rr.status, first: rr.first, second: rr.second} : null};
})"""
# Итог: замечания по уровням (текст карточки)
JS_FINDINGS = """() => [...document.querySelectorAll('#result li.finding')].map(f =>
  (f.className.match(/f-(\\w+)/) || [])[1] + ': ' + f.textContent.replace(/\\s+/g, ' ').trim().slice(0, 260))"""


def state(page):
    return page.evaluate(JS_STATE)


def wait_for(page, cond, timeout, what):
    t0 = time.time()
    while time.time() - t0 < timeout:
        s = state(page)
        if cond(s):
            return s
        time.sleep(2)
    raise TimeoutError(f"не дождался: {what} ({timeout} с)")


def drain_outbox(page, timeout=600):
    """Ждём, пока устройство отправит архивы на сервер (очередь автокопирования пуста)."""
    try:
        return wait_for(page, lambda s: not s["outbox"], timeout, "отправка архива для аудита")
    except TimeoutError:
        s = state(page); log(event="outbox_left", outbox=s["outbox"]); return s


def fresh(page, view="check"):
    page.goto(f"{BASE}/#{view}", wait_until="domcontentloaded")
    page.reload(wait_until="domcontentloaded")
    page.wait_for_function("() => window.BAD && window.BAD.serverChecked === true", timeout=60000)
    time.sleep(1.5)


def to_review(page, timeout=420):
    """После загрузки: шаг 2 (картинка) — нажать «Распознать» и дождаться шага 3; шаг 3 — сразу."""
    clicked = False
    t0 = time.time()
    while time.time() - t0 < timeout:
        s = state(page)
        if s["step"] == 3:
            return s
        err = [e for e in s["errors"] if e]
        if err and (clicked or any("Не удалось" in e or "не найден" in e for e in err)) and not page.is_visible("#ocr-progress"):
            raise RuntimeError("; ".join(err))
        # с ключом на сервере распознавание ИИ стартует само — кнопка скрыта; жмём только видимую
        if s["step"] == 2 and not clicked and page.is_visible("#recognize-btn") and page.is_enabled("#recognize-btn"):
            try:
                page.click("#recognize-btn", timeout=5000)
            except Exception:
                pass
            clicked = True; time.sleep(3)
        time.sleep(2)
    raise TimeoutError("распознавание не закончилось")


def check_and_ai(page, tag):
    """«Проверить состав» → реестр → сверка ИИ с СГР → проверка текста ИИ. Возвращает увиденное."""
    review = page.evaluate(JS_REVIEW)
    page.click("#go")
    s = wait_for(page, lambda s: s["verdict"], 180, "результат")
    s = wait_for(page, lambda s: not s["registry_wait"], 240, "ответ реестра")
    res = {"verdict": s["verdict"], "summary": s["summary"], "print": s["print"], "registry": s["registry"], "fixes": s["fixes"],
           "review": review, "findings": page.evaluate(JS_FINDINGS)}
    if AI_CHECKS:
        if page.evaluate(JS_CLICK, "Сверить с помощью ИИ"):
            s = wait_for(page, lambda s: not s["sgr_ai_busy"] and (s["sgr_ai"] or s["sgr_ai_button"]), 600, "сверка ИИ с СГР")
            time.sleep(1); s = state(page)
            res["sgr_ai"], res["sgr_ai_notes"] = s["sgr_ai"], s["sgr_ai_notes"]
        else:
            res["sgr_ai"] = ["нет кнопки — запись СГР не найдена или не сопоставлена"]
        if page.evaluate(JS_CLICK, "Проверить текст ИИ"):
            time.sleep(2)
            s = wait_for(page, lambda s: not s["text_ai_busy"], 600, "проверка текста ИИ")
            time.sleep(2); s = state(page)
            res["text_ai"], res["text_ai_error"] = s["text_ai"], s["text_ai_error"]
        else:
            res["text_ai"] = ["нет кнопки"]
    page.screenshot(path=str(OUT / "shots" / f"{tag}.png"), full_page=True)
    s = drain_outbox(page)
    res["outbox_left"], res["sent_total"] = s["outbox"], s["sent_count"]
    return res


def run_single(page, pdf, mode):
    tag = f"{pdf.stem[:40]}__{mode}"
    if pdf.suffix.lower() in IMAGES and mode in ("layout", "layout_ai", "text"):
        return {"skipped": "фото этикетки: макета PDF и текстового слоя нет — режим не применим"}
    fresh(page)
    if mode in ("layout", "layout_ai"):
        page.set_input_files("#gallery", str(pdf))
        to_review(page)
        if mode == "layout_ai":
            page.click("#reparse-ai")
            time.sleep(2)
            wait_for(page, lambda s: page.is_enabled("#reparse-ai"), 420, "разбор текста ИИ")
            to_review(page, 60)
    elif mode == "photo":
        page.set_input_files("#gallery", str(pdf_png(pdf)))
        to_review(page)
    elif mode == "text":
        txt = pdf_text(pdf)
        if not txt:
            return {"skipped": "в PDF нет текстового слоя — вставлять нечего"}
        page.fill("#paste-zone", txt)
        page.click("#text-next")
        to_review(page, 60)
    elif mode == "package":
        page.click("#pkg-btn")
        page.wait_for_selector("#pkg-box:not([hidden])")
        # наклейка 70×90 — одна этикетка без отдельных сторон: одно и то же изображение как лицевая и оборотная
        png = pdf_png(pdf)
        sides = []
        (OUT / "pkg").mkdir(exist_ok=True)
        for side in ("front", "back"):
            q = OUT / "pkg" / f"{png.stem}_{side}{png.suffix}"; q.write_bytes(png.read_bytes()); sides.append(str(q))
        page.set_input_files("#pkg-gallery", sides)
        time.sleep(1)
        to_review(page)
    return check_and_ai(page, tag)


def run_batch(page, pdfs, mode):
    fresh(page, "batch")
    page.select_option("#batch-mode", mode)
    page.set_input_files("#batch-files", [str(p) for p in pdfs])
    page.wait_for_selector("#batch-queue:not([hidden])", timeout=120000)
    time.sleep(3)
    page.click("#batch-start")
    t0 = time.time()
    s = wait_for(page, lambda s: s["batch_done"] and not s["batch_running"], 18000, "пакет")
    page.screenshot(path=str(OUT / "shots" / f"batch_{mode}.png"), full_page=True)
    tiles = page.evaluate("() => [...document.querySelectorAll('#batch-tiles > *')].map(x => x.textContent.replace(/\\s+/g,' ').trim().slice(0, 300))")
    items = page.evaluate("() => [...document.querySelectorAll('#batch-list > li')].map(x => x.textContent.replace(/\\s+/g,' ').trim().slice(0, 400))")
    s = drain_outbox(page, 1800)
    return {"stats": s["batch_stats"], "tiles": tiles, "items": items, "seconds": round(time.time() - t0), "outbox_left": s["outbox"], "sent_total": s["sent_count"]}


def main():
    (OUT / "shots").mkdir(exist_ok=True)
    pdfs = sorted(p for p in SRC.iterdir() if p.is_file() and p.suffix.lower() in (".pdf",) + IMAGES
                  and not p.name.startswith(".") and (not ONLY or any(o in p.name for o in ONLY)))
    log(event="start", base=BASE, labels=len(pdfs), modes=MODES, ai_checks=AI_CHECKS)
    with sync_playwright() as pw:
        b = pw.chromium.launch(executable_path=os.environ.get("CHROME") or None, args=["--no-sandbox"])
        ctx = b.new_context(viewport={"width": 1366, "height": 1000}, locale="ru-RU", accept_downloads=True)
        page = ctx.new_page()
        page.on("console", lambda m: m.type in ("error",) and log(event="console", type=m.type, text=m.text[:400]))
        page.goto(f"{BASE}/login", wait_until="domcontentloaded")
        if page.query_selector("input[name=password]"):
            page.fill("input[name=password]", PASSWORD)
            page.click("button[type=submit], input[type=submit]")
            page.wait_for_load_state("domcontentloaded")
            time.sleep(2)
        fresh(page)
        app = page.evaluate("() => window.BAD.server && window.BAD.server.app")
        log(event="app", app=app, audit=page.evaluate("() => window.BAD.server && window.BAD.server.audit_delivery"),
            model=page.evaluate("() => document.getElementById('ai-model').value"))
        for mode in [m for m in MODES if not m.startswith("batch")]:
            for pdf in pdfs:
                t0 = time.time()
                try:
                    r = run_single(page, pdf, mode)
                    log(event="single", mode=mode, label=pdf.name, seconds=round(time.time() - t0), **r)
                except Exception as e:
                    try: page.screenshot(path=str(OUT / "shots" / f"{pdf.stem[:40]}__{mode}__ERR.png"), full_page=True)
                    except Exception: pass
                    log(event="single", mode=mode, label=pdf.name, seconds=round(time.time() - t0), error=f"{type(e).__name__}: {e}",
                        trace=traceback.format_exc()[-800:], state=state(page) if not page.is_closed() else None)
                    try: drain_outbox(page, 120)
                    except Exception: pass
        for mode in [m for m in MODES if m.startswith("batch")]:
            t0 = time.time()
            try:
                r = run_batch(page, pdfs, mode[len("batch_"):])
                log(event="batch", mode=mode, labels=len(pdfs), **r)
            except Exception as e:
                log(event="batch", mode=mode, error=f"{type(e).__name__}: {e}", seconds=round(time.time() - t0), trace=traceback.format_exc()[-800:])
        log(event="end")
        b.close()


if __name__ == "__main__":
    main()
