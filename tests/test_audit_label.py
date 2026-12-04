"""Сценарии аудита маркировки 04.12.2026 (L01–L34): ожидаемая классификация в обоих движках.

Статус берётся из label_checks (проверка этикетки) или из findings (по коду); «absent» — замечания нет."""
import json
import shutil
import subprocess
from pathlib import Path

import pytest

from bad_checker import analyze
from bad_checker.parser import product_from_text

ROOT = Path(__file__).parent.parent
NODE = shutil.which("node")
F = "Биологически активная добавка к пище.\n"

CASES = [
    ("L01", F + "Состав:\nВитамин С — 60 мг (100% от суточной потребности);\nМагний — 100 мг.\nРекомендации: по 1 таблетке в день.", {},
     {"label_pct": {"warning", "critical"}}),
    ("L02", F + "Состав:\nВитамин С — 60 мг (100% от суточной потребности).", {}, {"label_pct_mismatch:vit_c": {"absent"}}),
    ("L03", F + "Состав:\nВитамин С — 60 мг (0% от суточной потребности).", {}, {"label_pct_mismatch:vit_c": {"warning", "critical"}}),
    ("L04", F + "Состав: Витамин С — 60 мг.\nИзготовитель: Турция.\nИмпортер: нет данных.", {},
     {"label_manufacturer": {"manual", "fail"}, "label_importer": {"manual", "fail"}}),
    ("L05", F + "Состав: Витамин С — 60 мг.\nРекомендации: принимать по 2 капсулы в день.", {}, {"label_quantity": {"manual", "fail"}}),
    ("L06", F + "Состав: Витамин С — 60 мг.\nМакет: знак EAC не нанесен. Обозначение PET 01, иных знаков нет.",
     {"facts": {"mode": "package", "eac": "нет", "pack": "нет"}}, {"label_eac": {"manual", "fail"}, "package_marks": {"manual", "fail"}}),
    ("L07", F + "Состав: Витамин С — 60 мг.\nМатериал банки: PP.", {}, {"package_marks": {"manual"}}),
    ("L08", F + "Состав: сахар, подсластитель Е955, витамин С — 60 мг.\nСодержит подсластитель.", {}, {"warn_sweetener": {"manual", "fail"}}),
    ("L09", F + "Состав: подсластитель Е951, витамин С — 60 мг.\nНе содержит источника фенилаланина.", {}, {"warn_aspartame": {"manual", "fail"}}),
    ("L10", F + "Состав: влагоудерживающий агент сорбит Е420 (1%), витамин С — 60 мг.", {},
     {"warn_sweetener": {"manual", "na"}, "warn_polyol": {"manual", "na"}}),
    ("L11", F + "Состав: краситель Е150, витамин С — 60 мг.", {}, {"additive:E150": {"warning", "critical"}}),
    ("L13", F + "Состав: антислеживающий агент Е1503 (2000 мг/кг готового продукта), витамин С — 60 мг.", {},
     {"additive_level:E1503": {"warning", "critical"}}),
    ("L14", F + "Состав: краситель Е171, витамин С — 60 мг.", {}, {"additive:E171": {"info"}, "additive_not_for_bad:E171": {"absent"}}),
    ("L16", F + "БАД жидкая, раствор.\nСостав: подсластитель Е950 (400 мг/кг готового продукта), витамин С — 60 мг.\nСодержит подсластитель.", {},
     {"additive_level:E950": {"warning", "critical"}}),
    ("L17", F + "Наименование: «Витамин С в таблетках». Зарегистрированный товарный знак: Brandname.\nСостав: витамин С — 60 мг.",
     {"name": "Brandname"}, {"rf_russian_name": {"na", "ok"}}),
    ("L18", F + "Состав: цинк 15mg.", {}, {"units": {"advice", "fail"}}),
    ("L19", F + "Состав: витамин С 60 мг. Далее указаны рекомендации.", {}, {"units": {"ok"}}),
    ("L20", F + "Состав: витамин D3 — 5 мкг (витамин D3 — 200 МЕ).", {}, {"units": {"ok"}}),
    ("L24", F + "Состав: витамин С — 60 мг.\nНе является лекарством.", {}, {"label_not_drug": {"ok"}}),
    ("L25", F + "Состав: витамин С — 60 мг.\nИзготовитель: Example GmbH, Hauptstrasse 1, Berlin, Германия. "
                "Импортер: ООО «Пример», Россия, Москва, ул. Лесная, д. 1.", {}, {"label_manufacturer": {"ok"}, "label_importer": {"ok"}}),
    ("L26", F + "Состав: краситель Е102, витамин С — 60 мг.", {}, {"warn_colorant": {"fail"}}),
    ("L27", F + "Состав:\nВитамин С | 60 мг | 0%", {}, {"label_pct_mismatch:vit_c": {"warning", "critical"}}),
    ("L30", F + "Содержание в суточной порции:\nМагний | 100 мг | 25%", {"name": "Орбита"}, {"composition_head": {"manual", "fail"}}),
    ("L31", F + "Состав: витамин С 60 мг.\nСайт: клубника.рф", {"facts": {"mode": "package", "images": ["клубника"]}},
     {"pkg_images": {"manual", "advice", "fail"}}),
    ("L34", F + "Состав: Е300 (аскорбиновая кислота) — 60 мг.\nОбласть применения: источник витамина С.", {}, {"tech_function": {"manual", "na"}}),
]


def _statuses(checks, findings, key):
    lc = [c["status"] for c in checks if c["id"] == key]
    if lc:
        return set(lc)
    return {f["level"] for f in findings if f["code"] == key} or {"absent"}


def _py(text, extra):
    p = product_from_text(text, label_text=text)
    p.name = extra.get("name", p.name)
    p.facts = extra.get("facts")
    r = analyze(p)
    return r.label_checks, [{"code": f.code, "level": f.level.value} for f in r.findings]


@pytest.mark.parametrize("cid,text,extra,want", CASES, ids=[c[0] for c in CASES])
def test_audit_label_python(cid, text, extra, want):
    checks, findings = _py(text, extra)
    for key, allowed in want.items():
        assert _statuses(checks, findings, key) <= allowed, (cid, key)


@pytest.mark.skipif(NODE is None, reason="Node.js не установлен")
def test_audit_label_javascript():
    js = """
const fs = require('fs'), path = require('path'), root = process.argv[1];
const load = (n) => JSON.parse(fs.readFileSync(path.join(root, 'bad_checker/data', n + '.json'), 'utf8'));
const api = require(path.join(root, 'site/js/engine.js'));
const engine = api.createEngine(Object.fromEntries(['rules', 'special', 'prohibited', 'additives', 'nutrients'].map((n) => [n, load(n)])));
const out = JSON.parse(fs.readFileSync(0, 'utf8')).map(([text, extra]) => {
  const p = engine.productFromText(text, { label_text: text });
  if (extra.name) p.name = extra.name;
  p.facts = extra.facts || null;
  const r = engine.analyze(p);
  return [r.label_checks, r.findings.map((f) => ({ code: f.code, level: f.level }))];
});
process.stdout.write(JSON.stringify(out));"""
    res = subprocess.run([NODE, "-e", js, str(ROOT)], input=json.dumps([[c[1], c[2]] for c in CASES]),
                         capture_output=True, text=True, check=True)
    for (cid, _, _, want), (checks, findings) in zip(CASES, json.loads(res.stdout)):
        for key, allowed in want.items():
            assert _statuses(checks, findings, key) <= allowed, (cid, key)
