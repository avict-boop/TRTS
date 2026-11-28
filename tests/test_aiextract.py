"""ИИ заполняет анкету (rules.json → ai_extract), программа проверяет по нормам: сохранённые ответы настоящей модели."""
import json
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).parent.parent


@pytest.fixture(scope="module")
def r():
    if not shutil.which("node"):
        pytest.skip("нет Node.js")
    res = subprocess.run(["node", str(ROOT / "tests" / "aiextract_runner.js")], capture_output=True, text=True, timeout=60)
    assert res.returncode == 0, res.stderr
    return json.loads(res.stdout)


def test_orzax_d3(r):
    d = r["ai_extract_orzax_d3"]
    assert d["name"] == "«Орзакс Оушен Витамин D3 500 МЕ»" and d["perDay"] == 1 and d["perUnit"] is True
    assert d["nutrients"] == {"vit_d": 12.5}
    assert d["verdict"].startswith("СООТВЕТСТВУЕТ")
    assert "label_pct" not in d["codes"]                       # «% от РУСП» — процент указан
    assert d["compare"] == ["  = vit_d: 12.5 мкг"]             # ИИ и разбор правилами совпали


def test_proceive(r):
    d = r["ai_extract_proceive"]
    assert d["nutrients"] == {"inositol": 2000, "magnesium": 100, "vit_c": 180, "coq10": 100, "vit_e": 12, "zinc": 15, "astaxanthin": 1,
                              "vit_b6": 5, "vit_d": 15, "folate": 400, "selenium": 50, "vit_b12": 25}
    assert {"over_upper:inositol", "over_upper:vit_b12", "label_pct_mismatch:vit_c"} <= set(d["codes"])
    assert all(line.startswith("  =") for line in d["compare"])    # все 13 веществ — как у правил


def test_helpers(r):
    assert r["parse"] == [{"a": 1}, {"a": 2}, True]
    assert r["units"] == ["мг", "мкг", "мкг", "МЕ", "МЕ", "мг", "КОЕ", None]
    assert r["request"] == ["json_schema", 3, True, True]


def test_schema_limits():
    """Ограничения провайдера (Anthropic через OpenRouter): не больше 16 полей с null, enum — без null."""
    cfg = json.loads((ROOT / "bad_checker" / "data" / "rules.json").read_text(encoding="utf-8"))["ai_extract"]
    unions, bad_enum = 0, []

    def walk(o, path=""):
        nonlocal unions
        if isinstance(o, dict):
            if isinstance(o.get("type"), list):
                unions += 1
                if "enum" in o:
                    bad_enum.append(path)
            if o.get("type") == "object":
                assert o.get("additionalProperties") is False and set(o["required"]) == set(o["properties"]), path
            for k, v in o.items():
                walk(v, f"{path}/{k}")
        elif isinstance(o, list):
            for v in o:
                walk(v, path)
    walk(cfg["schema"])
    assert unions <= 16 and not bad_enum
    assert cfg["version"]
