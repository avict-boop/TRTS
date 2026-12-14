"""Рекомендации полного аудита a5085e5: пустой запрос API — 400, единицы «㎎»/«㎍», лимит запросов воркера."""
import http.client
import json
import shutil
import subprocess
import threading
from http.server import ThreadingHTTPServer
from pathlib import Path

import pytest

from bad_checker.parser import parse_composition_text

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.parametrize("payload", [{}, {"composition_text": "  ", "label_text": "\n"}, {"name": "Только название"}])
def test_api_empty_request_is_400(payload):
    from bad_checker.web.server import handle_analyze
    with pytest.raises(ValueError, match="нет данных для анализа"):
        handle_analyze(payload)


def test_api_empty_request_http_400():
    from bad_checker.web import server
    srv = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=10)
        c.request("POST", "/api/analyze", body=b"{}", headers={"Content-Type": "application/json"})
        r = c.getresponse()
        assert r.status == 400 and "composition_text" in json.loads(r.read())["error"]
        c.request("POST", "/api/analyze", body=json.dumps({"composition_text": "Цинк 10 мг"}).encode(),
                  headers={"Content-Type": "application/json"})
        r = c.getresponse()
        assert r.status == 200 and json.loads(r.read())["nutrients"]
    finally:
        srv.shutdown()


def test_cjk_unit_symbols():
    got = [(n.name, n.amount, n.unit) for n in parse_composition_text("Витамин C 1,000㎎; Витамин D3 25㎍; Цинк 10 ㎎")]
    assert got == [("Витамин C", 1000.0, "мг"), ("Витамин D3", 25.0, "мкг"), ("Цинк", 10.0, "мг")]


@pytest.mark.skipif(not shutil.which("node"), reason="нет Node.js")
def test_worker_rate_limit():
    res = subprocess.run(["node", str(ROOT / "tests" / "worker_runner.js")], capture_output=True, text=True, timeout=60)
    assert res.returncode == 0, res.stderr
    r = json.loads(res.stdout)
    assert r["first300"] == [404] and r["after"] == 429           # 300 в минуту проходят, дальше — 429
    assert r["retryAfter"] == "60" and "повторите" in r["body429"] and r["cors429"]
    assert r["otherIp"] == 404 and r["options"] == 200             # другой адрес и CORS-предзапрос не затронуты
    assert r["limiter"] == [404, 404, 429] and r["limiterKey"] == "10.0.0.3"   # привязка LIMITER решает сама
    assert r["limiterBroken"] == 404                                 # привязка упала — счётчик в памяти
    assert r["put1"] == 200 and r["putConflict"] == 409 and r["get"]["rev"] == 1
    assert r["registry"] == 200 and r["upstream"] == 1


@pytest.mark.parametrize("name, lo, hi, note", [
    ("DL-альфа-токоферола ацетат", 45.55, 45.55, "синтетическая форма dl-"),
    ("all-rac-α-tocopheryl acetate", 45.55, 45.55, "синтетическая форма dl-"),
    ("D-альфа-токоферилацетат", 91.11, 91.11, "природная форма d-"),
    ("RRR-α-tocopheryl acetate", 91.11, 91.11, "природная форма d-"),
    ("токоферола ацетат", 45.55, 91.11, "не названа"),
])
def test_vitamin_e_ester_form_narrows_fraction(name, lo, hi, note):
    from bad_checker import analyze
    from bad_checker.parser import product_from_text
    r = analyze(product_from_text(f"Состав:\n{name} 100 мг", label_text=f"Состав: {name} 100 мг"))
    d = next(x for x in r.nutrients if x.nutrient_id == "vit_e")
    assert (round(d.daily_min if d.daily_min is not None else d.daily_amount, 2), round(d.daily_amount, 2)) == (lo, hi)
    assert any(f.code == "compound_mass" and note in f.message for f in r.findings)


def test_vitamin_e_fraction_rounded_once():
    import json
    salts = json.loads((ROOT / "bad_checker" / "data" / "special.json").read_text(encoding="utf-8"))["salts"]
    e = next(s for s in salts if s["nutrient"] == "vit_e")
    assert e["fraction"] == e["stereo"] == [0.4555, 0.9111]     # 0,911081 × 0,5 = 0,45554 → 0,4555


def test_folate_need_range_for_11_14():
    from bad_checker import analyze
    from bad_checker.parser import product_from_text
    from bad_checker.report import to_markdown
    t = "БАД для детей от 11 до 14 лет. Состав:\nФолиевая кислота 200 мкг"
    r = analyze(product_from_text(t, label_text=t))
    n = r.nutrients[0]
    assert (n.adequate, n.adequate_max) == (300, 350)
    assert any("57–67% потребности детей 11-14 лет (300–350 мкг)" in f.message for f in r.findings)
    assert "| 200 мкг | 57–67% |" in to_markdown(r)
    t = "БАД для детей от 7 до 10 лет. Состав:\nФолиевая кислота 100 мкг"         # потребность одним числом — без изменений
    n = analyze(product_from_text(t, label_text=t)).nutrients[0]
    assert n.adequate_max is None and n.adequate == 200


def test_iodine_over_limit_not_fixed_by_editing_label():
    """Превышение ВДУ: программа не предлагает напечатать «300 мкг» — только изменить рецептуру с технологом."""
    from bad_checker import analyze
    from bad_checker.parser import product_from_text
    t = "БАД к пище. Состав: Йод (калия йодид) 500 мкг"
    r = analyze(product_from_text(t, label_text=t))
    over = next(f for f in r.findings if f.code == "over_upper:iodine")
    assert "Исправляется рецептурой" in over.message and "технолог" in over.message
    # исправленный текст этикетки строится из label_checks — ни одна правка не касается дозы йода
    fixes = " ".join(str(c.get("fix") or "") + str(c.get("insert") or "") for c in r.label_checks).lower()
    assert "300 мкг" not in fixes and "йод" not in fixes
    t = "БАД для детей от 3 до 6 лет. Состав: Йод (калия йодид) 150 мкг"
    child = next(f for f in analyze(product_from_text(t, label_text=t)).findings if f.code == "child_over:iodine")
    assert "Исправляется рецептурой" in child.message


def test_registry_bad_limit_message():
    from bad_checker.web import server
    srv = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=10)
        c.request("GET", "/api/registry?field=NUMB_DOC&value=000097.02.24&limit=abc")
        r = c.getresponse()
        assert r.status == 400 and json.loads(r.read())["error"] == "limit — целое число от 1 до 50"
    finally:
        srv.shutdown()
