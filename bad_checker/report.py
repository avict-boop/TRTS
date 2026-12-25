"""Форматирование отчёта: текст, Markdown, JSON."""
from __future__ import annotations

import json
from pathlib import Path

from .models import Level, NutrientResult, Report, pct, times

ORDER = [Level.CRITICAL, Level.WARNING, Level.INFO, Level.OK]
DISCLAIMER = ("Результат носит справочный характер и не заменяет экспертизу и государственную регистрацию (СГР). "
              "Нормы перенесены из ТР ТС 021/2011 (ред. 22.04.2024) и Единых сан.-эпид. требований "
              "(Решение № 299, ред. 28.07.2026).")


# редакции нормативных документов в справочниках (rules.json → norm_editions) — как в отчётах приложения (ТЗ .20)
_EDITIONS = json.loads((Path(__file__).parent / "data" / "rules.json").read_text(encoding="utf-8")).get("norm_editions", {}).get("items", [])
EDITIONS_TITLE = "Редакции нормативных документов в справочниках программы"


def editions() -> list[str]:
    return [f"{i['short']} — {'ред. от ' + i['edition'] if i.get('edition') else 'в тексте документа изменения не указаны'}" for i in _EDITIONS]


LC_MARK = {"fail": "✗", "advice": "!", "manual": "?", "info": "i", "ok": "✓"}
LC_NAME = {"fail": "замечание", "advice": "рекомендация", "manual": "проверить вручную", "info": "справочно", "ok": "выполнено"}


def _label_lines(report: Report, md: bool = False) -> list[str]:
    """Проверка этикетки: сначала ошибки (с исправлением), затем «проверить вручную», выполненное — одной строкой."""
    items = [i for i in report.label_checks if i["status"] != "na"]
    if not items:
        return []
    order = ["fail", "advice", "info", "manual"]
    out = ["## Проверка этикетки", ""] if md else ["Проверка этикетки:"]
    for st in order:
        for i in (x for x in items if x["status"] == st):
            title = f"**{i['title']}**" if md else i["title"]
            out.append(f"{'- ' if md else '  '}{LC_MARK[st]} {title} — {LC_NAME[st]}: {i['message']}")
            if i["fix"]:
                out.append(f"{'  ' if md else '      '}исправление: {i['fix']}")
            if i["basis"] and st != "manual":
                out.append(f"{'  ' if md else '      '}основание: {i['basis']}{' (уточняется)' if i['verify'] else ''}")
            if i.get("liability"):
                out.append(f"{'  ' if md else '      '}ответственность: {i['liability']}")
    ok = [i["title"] for i in items if i["status"] == "ok"]
    if ok:
        out.append(f"{'- ' if md else '  '}✓ выполнено ({len(ok)}): " + "; ".join(ok))
    return out + [""]


def over_state(n: NutrientResult) -> str | None:
    """"over" — ВДУ превышен даже наименьшим возможным количеством; "maybe" — только наибольшим; None — не превышен."""
    if not n.upper:
        return None
    return "over" if n.ratio_upper_min > 1 else "maybe" if n.ratio_upper > 1 else None


def dose_text(n: NutrientResult) -> str:
    """«80 мг», «52–81 мг», «до 500 мг» — как doseText в engine.js."""
    f = lambda x: f"{x:.4g}"
    lo, hi = n.low, n.daily_amount
    return (f"{f(lo)}–{f(hi)}" if lo > 0 else f"до {f(hi)}") + f" {n.unit}" if hi - lo > 1e-9 * max(hi, 1) else f"{f(hi)} {n.unit}"


def pct_text(n: NutrientResult, of: str = "upper") -> str:
    ref = n.upper if of == "upper" else n.adequate
    if not ref:
        return "—"
    a = pct(100 * n.low / ((n.adequate_max or ref) if of == "adequate" else ref))
    b = pct(100 * n.daily_amount / ((n.upper_min or ref) if of == "upper" else ref))
    return f"{b}" if a == b else f"{a}–{b}"


def over_text(n: NutrientResult) -> str:
    st = over_state(n)
    return (f"превышен {times(n.ratio_upper_min)}" if st == "over" else
            f"может быть превышен (наибольшее количество — выше {times(n.ratio_upper)})" if st == "maybe" else "")


def _sorted(report: Report):
    return sorted(report.findings, key=lambda f: ORDER.index(f.level))


def to_text(report: Report) -> str:
    p = report.product
    dose = (f"{p.units_per_day:g} × {p.unit_name}, количества на 1 {p.unit_name}"
            if p.amounts_per_unit else "количества указаны на суточную дозу")
    lines = [
        "=" * 72,
        f"Анализ БАД: {p.name}",
        f"Суточная доза: {dose}",
        f"Компонентов распознано: {len(p.ingredients)}",
        "=" * 72,
        f"ИТОГ: {report.verdict}",
        f"  нарушений: {report.count(Level.CRITICAL)}, предупреждений: {report.count(Level.WARNING)}",
        "",
    ]
    if report.nutrients:
        lines.append("Нормируемые вещества (в сутки):")
        lines.append(f"  {'Вещество':<28}{'Доза':>12}  {'% АУП':>7}  {'% ВДУ':>7}  {'Превышение ВДУ':<14}")
        for n in report.nutrients:
            lines.append(f"  {n.name[:27]:<28}{dose_text(n):>14}"
                         f"{pct_text(n, 'adequate') + '%':>9}  {'—' if n.upper is None else pct_text(n) + '%':>8}  {over_text(n) or ('не подтверждено' if n.unconfirmed else '—')}")
        lines.append("")
    label_ids = {i["id"] for i in report.label_checks}
    for f in _sorted(report):
        if f.code in label_ids:
            continue
        lines.append(f"[{f.level.label}] {f.message}")
        if f.basis:
            lines.append(f"    основание: {f.basis}")
    lines += [""] + _label_lines(report) + [DISCLAIMER]
    if editions():
        lines.append(f"{EDITIONS_TITLE}: {'; '.join(editions())}.")
    return "\n".join(lines)


def to_markdown(report: Report) -> str:
    p = report.product
    out = [f"# Анализ БАД: {p.name}", "", f"**Итог:** {report.verdict}", ""]
    if report.nutrients:
        out += ["| Вещество | Доза в сутки | % АУП | % ВДУ | Превышение ВДУ |", "|---|---:|---:|---:|---|"]
        for n in report.nutrients:
            over = f"**{over_text(n)}**" if over_text(n) else "число не подтверждено" if n.unconfirmed else "—"
            out.append(f"| {n.name}{f' ({n.group})' if n.group else ''} | {dose_text(n)} | {pct_text(n, 'adequate')}% | {'не уст.' if n.upper is None else pct_text(n) + '%'} | {over} |")
        out.append("")
    out.append("## Результаты проверки\n")
    label_ids = {i["id"] for i in report.label_checks}
    # замечание с тем же текстом, что у пункта проверки этикетки (% АУП), — только в разделе этикетки
    label_msgs = {i["message"] for i in report.label_checks if i["status"] != "na" and i.get("message")}
    for f in (f for f in _sorted(report) if f.code not in label_ids and f.message not in label_msgs):
        basis = f" _({f.basis})_" if f.basis else ""
        out.append(f"- **{f.level.label}** — {f.message}{basis}")
    out += [""] + _label_lines(report, md=True) + [f"> {DISCLAIMER}"]
    if editions():
        out += ["", f"_{EDITIONS_TITLE}: {'; '.join(editions())}._"]
    return "\n".join(out)


def to_dict(report: Report) -> dict:
    p = report.product
    return {
        "product": p.name,
        "verdict": report.verdict,
        "counts": {lvl.value: report.count(lvl) for lvl in ORDER},
        "ingredients": [{"name": i.name, "amount": i.amount, "unit": i.unit} for i in p.ingredients],
        "nutrients": [n.to_dict() for n in report.nutrients],
        "findings": [f.to_dict() for f in _sorted(report)],
        "label_checks": report.label_checks,
        "disclaimer": DISCLAIMER,
        **({"regimens": report.regimens} if report.regimens else {}),
    }


def to_json(report: Report) -> str:
    return json.dumps(to_dict(report), ensure_ascii=False, indent=2)


FORMATTERS = {"text": to_text, "md": to_markdown, "json": to_json}
