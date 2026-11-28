"""Форматирование отчёта: текст, Markdown, JSON."""
from __future__ import annotations

import json

from .models import Level, Report, times

ORDER = [Level.CRITICAL, Level.WARNING, Level.INFO, Level.OK]
DISCLAIMER = ("Результат носит справочный характер и не заменяет экспертизу и государственную регистрацию (СГР). "
              "Нормы перенесены из ТР ТС 021/2011 (ред. 22.04.2024) и Единых сан.-эпид. требований "
              "(Решение № 299, ред. 28.07.2026).")


LC_MARK = {"fail": "✗", "advice": "!", "manual": "?", "info": "i", "ok": "✓"}
LC_NAME = {"fail": "ошибка", "advice": "рекомендация", "manual": "проверить вручную", "info": "справочно", "ok": "выполнено"}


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
            over = times(n.ratio_upper) if n.ratio_upper > 1 else "—"
            lines.append(f"  {n.name[:27]:<28}{n.daily_amount:>9.4g} {n.unit:<3}"
                         f"{n.pct_adequate:>7.0f}%  {'—' if n.upper is None else f'{n.pct_upper:.0f}%':>7}  {over}")
        lines.append("")
    label_ids = {i["id"] for i in report.label_checks}
    for f in _sorted(report):
        if f.code in label_ids:
            continue
        lines.append(f"[{f.level.label}] {f.message}")
        if f.basis:
            lines.append(f"    основание: {f.basis}")
    lines += [""] + _label_lines(report) + [DISCLAIMER]
    return "\n".join(lines)


def to_markdown(report: Report) -> str:
    p = report.product
    out = [f"# Анализ БАД: {p.name}", "", f"**Итог:** {report.verdict}", ""]
    if report.nutrients:
        out += ["| Вещество | Доза в сутки | % АУП | % ВДУ | Превышение ВДУ |", "|---|---:|---:|---:|---|"]
        for n in report.nutrients:
            over = f"**{times(n.ratio_upper)}**" if n.ratio_upper > 1 else "—"
            out.append(f"| {n.name} | {n.daily_amount:.4g} {n.unit} | {n.pct_adequate:.0f}% | {'не уст.' if n.upper is None else f'{n.pct_upper:.0f}%'} | {over} |")
        out.append("")
    out.append("## Результаты проверки\n")
    label_ids = {i["id"] for i in report.label_checks}
    for f in (f for f in _sorted(report) if f.code not in label_ids):
        basis = f" _({f.basis})_" if f.basis else ""
        out.append(f"- **{f.level.label}** — {f.message}{basis}")
    out += [""] + _label_lines(report, md=True) + [f"> {DISCLAIMER}"]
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
    }


def to_json(report: Report) -> str:
    return json.dumps(to_dict(report), ensure_ascii=False, indent=2)


FORMATTERS = {"text": to_text, "md": to_markdown, "json": to_json}
