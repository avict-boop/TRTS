"""Распознавание через OpenRouter — без сети: urlopen подменяется."""
import io
import json
from pathlib import Path

import pytest

from bad_checker import analyze, vision
from bad_checker.models import Level
from bad_checker.parser import product_from_text

ROOT = Path(__file__).parent.parent
AI_TEXT = (ROOT / "tests" / "fixtures" / "proceive_ai.txt").read_text(encoding="utf-8")


class FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


@pytest.fixture
def fake_openrouter(monkeypatch):
    calls = []

    def fake_urlopen(req, timeout=None):
        body = json.loads(req.data)
        calls.append({"url": req.full_url, "headers": dict(req.header_items()), "body": body})
        return FakeResponse(json.dumps({"model": body["model"], "usage": {"prompt_tokens": 1, "completion_tokens": 2, "cost": 0.02},
                                        "choices": [{"message": {"content": "```\n" + AI_TEXT + "\n```"}}]}).encode())
    monkeypatch.setattr(vision.urllib.request, "urlopen", fake_urlopen)
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-test")
    return calls


def test_request_and_cleanup(fake_openrouter):
    text = vision.image_to_text_ai(ROOT / "examples" / "label_photo.png")
    assert text == AI_TEXT.strip()               # обёртка ``` убрана
    call = fake_openrouter[0]
    assert call["url"].endswith("/chat/completions")
    assert call["headers"]["Authorization"] == "Bearer sk-test"
    content = call["body"]["messages"][0]["content"]
    assert content[0]["type"] == "text" and "дословно" in content[0]["text"]
    assert content[1]["image_url"]["url"].startswith("data:image/jpeg;base64,")
    assert call["body"]["model"] == vision.default_model() and call["body"]["temperature"] == 0


def test_cli_ai(fake_openrouter, capsys):
    from bad_checker.cli import main
    code = main([str(ROOT / "examples" / "label_photo.png"), "--ai", "--model", "google/gemini-4-carbon", "-f", "json"])
    out = json.loads(capsys.readouterr().out)
    assert code == 2 and out["verdict"] == "НЕ СООТВЕТСТВУЕТ"   # инозит и B12 выше ВДУ (прил. 5)
    assert fake_openrouter[0]["body"]["model"] == "google/gemini-4-carbon"


def test_no_key(monkeypatch):
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    with pytest.raises(vision.VisionError, match="OPENROUTER_API_KEY"):
        vision.image_to_text_ai(b"x")


def test_http_errors(monkeypatch):
    import urllib.error
    def boom(req, timeout=None):
        raise urllib.error.HTTPError(req.full_url, 402, "Payment Required", {}, io.BytesIO(b'{"error":"credits"}'))
    monkeypatch.setattr(vision.urllib.request, "urlopen", boom)
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-test")
    with pytest.raises(vision.VisionError, match="недостаточно средств"):
        vision.image_to_text_ai(ROOT / "examples" / "label_photo.png")


def test_ai_transcript_of_real_label():
    """Текст, который вернула модель по фото «Просеив Ф»: все дозы таблицы прочитаны.

    По Приложению 5 Единых требований у продукта два превышения ВДУ: инозит 2000 мг (ВДУ 1500 мг)
    и витамин B12 25 мкг (ВДУ 9 мкг); остальное в норме.
    """
    r = analyze(product_from_text(AI_TEXT))
    crit = {f.code for f in r.findings if f.level == Level.CRITICAL}
    assert crit == {"over_upper:inositol", "over_upper:vit_b12"}, [f.code for f in r.findings]
    warn = [f.code for f in r.findings if f.level == Level.WARNING]
    # 225% на этикетке не сходится ни с прил. 2 ТР ТС 022 (60 мг), ни с АУП (90 мг); остальные % — от АУП, а не от прил. 2; стевиогликозиды без надписи «содержит подсластитель» (ТР ТС 029, ст. 9)
    # глутатион 50 мг — нет в справочнике норм, но на этикетке «не установлен»: справка norm_not_set (проверка по СГР),
    # а не предупреждение «неизвестное вещество»
    assert warn == ["label_pct_mismatch:vit_c", "label_pct_basis", "warn_sweetener"], warn
    assert any(f.code == "norm_not_set" and f.ingredient == "Глутатион" for f in r.findings)
    assert "no_amount" not in {f.code for f in r.findings}     # кальция фосфат — агент антислеживающий, не источник Ca
    pct = {i.name: i.label_pct for i in product_from_text(AI_TEXT).ingredients if i.amount is not None}
    assert pct["Витамин E"] == 80 and pct["Витамин D3"] == 150
    doses = {n.nutrient_id: n.daily_amount for n in r.nutrients}
    assert doses == {"inositol": 2000, "magnesium": 100, "vit_c": 180, "coq10": 100, "vit_e": 12, "zinc": 15,
                     "astaxanthin": 1, "vit_b6": 5, "vit_d": 15, "folate": 400, "selenium": 50, "vit_b12": 25}
    assert any(f.code == "sgr_found" for f in r.findings)  # «АМ.01…» кириллицей распознан


def test_server_health_reports_vision(monkeypatch):
    from bad_checker.web import server
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-test")
    assert vision.is_configured()
    monkeypatch.delenv("OPENROUTER_API_KEY")
    assert not vision.is_configured()


def test_ai_transcript_table_after_recommendations():
    """«Орзакс Оушен Витамин D3»: таблица «При употреблении БАД … будет поступать» стоит ПОСЛЕ «Рекомендаций по применению».
    Раньше блок состава заканчивался на «Рекомендациях» — витамин D3 12,5 мкг не проверялся, итог «соответствует» без проверки."""
    text = (Path(__file__).parent / "fixtures" / "orzax_d3_ai.txt").read_text(encoding="utf-8")
    p = product_from_text(text)
    assert [(i.name, i.amount, i.unit) for i in p.ingredients if i.amount is not None] == [("Витамин D3", 12.5, "мкг")]
    names = [i.name for i in p.ingredients]
    assert "оливковое масло нерафинированное" in names                       # перечень через запятую — по компонентам
    assert not [n for n in names if "% от" in n or n.startswith(("1 -", "Продолжительность"))]   # сноски и шапка — не состав
    r = analyze(p)
    assert {n.nutrient_id: n.daily_amount for n in r.nutrients} == {"vit_d": 12.5}
    codes = {f.code for f in r.findings}
    assert "label_pct" not in codes                                            # «% от РУСП» / «% от НФП» — процент указан
    assert "no_amount" not in codes                                            # «антиокислитель – альфа-токоферол» — не витамин E
    # колонки % «для взрослых» и «для детей старше 3 лет» — программа сверяет одну, остальные — вручную (аудит 22 пар)
    assert r.count(Level.CRITICAL) == 0 and [f.code for f in r.findings if f.level == Level.WARNING] == ["label_pct_groups"]
