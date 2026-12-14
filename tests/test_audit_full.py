"""Полный аудит b935a6d: нормализация символов, соль с количеством 0, время разбора длинных чисел."""
import time

from bad_checker import analyze
from bad_checker.parser import normalize, product_from_text


def run(text, label=None):
    p = product_from_text(text, label_text=label if label is not None else text)
    p.facts = None
    return analyze(p)


def test_normalize_keeps_fractions_ellipsis_and_numero():
    # результат не зависит от того, есть ли в тексте латиница с диакритикой
    for tail in ("", " café"):
        t = normalize("Изготовитель: … № 5, по ½ таблетки, ﬁsh oil, Straße" + tail)
        assert "…" in t and "№ 5" in t and "по 1/2 таблетки" in t and "fish oil" in t and "strasse" in t
    assert normalize("Café Müller Ñandú") == "cafe muller nandu"


def test_placeholder_manufacturer_is_empty_with_or_without_accents():
    base = ("Состав: Витамин C 100 мг. Изготовитель: … Срок годности 2 года. Принимать по 1 таблетке в день. "
            "Хранить в сухом месте. Биологически активная добавка к пище. Не является лекарственным средством.")
    for label in (base, base + " Café"):
        r = run("Состав:\nВитамин C 100 мг", label)
        msgs = [f.message for f in r.findings]
        assert any("Изготовитель" in m and "сведения не заполнены" in m for m in msgs), msgs


def test_salt_with_zero_amount_does_not_crash():
    r = run("Состав:\nЦинка глюконат 0 мг\nНатрия монофторфосфат 0 мг")
    text = " ".join(f.message for f in r.findings)
    assert "nan" not in text.lower() and "доля 13,2%" in text


def test_long_digit_run_is_linear():
    t = time.time()
    run("1" * 20000 + " мг")
    assert time.time() - t < 3


def test_api_rejects_wrong_field_types_with_400():
    import pytest
    from bad_checker.web.server import handle_analyze
    for bad in ({"composition_text": 5}, {"label_text": 5}, {"name": {"a": 1}}, {"image": 123}):
        with pytest.raises(ValueError):
            handle_analyze({"composition_text": "Цинк 10 мг", **bad})


def _ocr_available():
    try:
        from bad_checker.ocr import _deps
        _deps()
        return True
    except Exception:
        return False


def test_api_non_image_is_400():
    import pytest
    from bad_checker.web.server import handle_analyze
    if not _ocr_available():
        pytest.skip("Tesseract не установлен")
    with pytest.raises(ValueError, match="изображение"):
        handle_analyze({"image": "aGVsbG8="})


def test_api_unexpected_error_gets_json_500():
    import http.client, json, threading
    from http.server import ThreadingHTTPServer
    from bad_checker.web import server
    srv = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        orig = server.handle_analyze
        server.handle_analyze = lambda payload: 1 / 0
        c = http.client.HTTPConnection("127.0.0.1", srv.server_address[1], timeout=10)
        c.request("POST", "/api/analyze", body=json.dumps({"composition_text": "x"}).encode())
        r = c.getresponse()
        assert r.status == 500 and "ZeroDivisionError" in json.loads(r.read())["error"]
    finally:
        server.handle_analyze = orig
        srv.shutdown()


def test_cli_input_errors_exit_4_not_1(tmp_path, capsys):
    from bad_checker.cli import main
    bad = tmp_path / "bad.json"
    bad.write_text("{not json", encoding="utf-8")
    raw = tmp_path / "raw.txt"
    raw.write_bytes(b"\xff\xfe\x00bad")
    for f in (bad, tmp_path / "missing.txt", raw):
        assert main([str(f)]) == 4
    assert "корректным JSON" in capsys.readouterr().err
