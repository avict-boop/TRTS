"""Выгрузка полной истории проверки для независимого аудита (формат 1.x, docs/audit_format.md).

Сценарии собираются настоящим кодом сайта (site/js/audit.js + site/js/auditexport.js) в Node: одиночная проверка,
полный захват, пакет с ошибкой/отменой, прерванный запуск, разрывы журнала, сравнение путей, подмена файлов.
Готовые ZIP проверяются независимым валидатором bad_checker.auditverify (тот же, что tools/verify_audit.py)."""
import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

from bad_checker.auditverify import verify, main as verify_main

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture(scope="module")
def out(tmp_path_factory):
    if not shutil.which("node"):
        pytest.skip("нет Node.js")
    d = tmp_path_factory.mktemp("audit")
    res = subprocess.run(["node", str(ROOT / "tests" / "audit_export_runner.js")], capture_output=True, text=True, timeout=180,
                         env={**os.environ, "AUDIT_OUT": str(d)})
    assert res.returncode == 0, res.stderr[-3000:]
    return json.loads(res.stdout), d


def test_single_deterministic_and_complete(out):
    o = out[0]["single"]
    assert o["same_sha"] and o["internal_differs"]
    assert o["check_ok"] and o["check_internal_ok"], o["check_problems"]
    assert o["name"].startswith("TRTS_Audit_") and o["name"].endswith(".zip")
    for f in ["00_README_RU.md", "01_SUMMARY_RU.md", "manifest.json", "index.csv", "environment.json", "coverage.json",
              "conflicts.jsonl", "errors.jsonl", "redactions.json"]:
        assert f in o["files"]
    assert any(f.startswith("replay/") for f in o["files"]) and any(f.startswith("schemas/") for f in o["files"])
    assert o["manifest_signature"] == "unsigned" and o["source_kind"] == "real"
    assert {"export_id", "previous_export_id", "snapshot_at", "git_commit", "files"} <= set(o["manifest_keys"])


def test_external_profile_hides_personal_data(out):
    o = out[0]["single"]
    for k in ["no_secret", "no_phone", "no_inn", "no_person", "no_email", "no_filename", "auth_header_redacted",
              "image_by_hash", "resp_content_excluded", "pseudo_phone", "pseudo_person", "internal_keeps_person"]:
        assert o[k], k
    assert "pseudonymized" in o["redaction_kinds"] and "excluded" in o["redaction_kinds"]
    assert o["resp_cost"] == 0.001 and o["resp_currency"] == "USD"
    f = out[0]["full"]
    assert f["blobs_external"] == [] and len(f["blobs_internal"]) == 2
    assert f["internal_raw"] and f["external_raw"] is None and f["check_e"] and f["check_i"]


def test_ip_in_site_address_pseudonymized(out):
    assert out[0]["pseudo_ip"] == "https://192-0-2-1.sslip.io/ и 192.0.2.1; партия 12-34-56-78, дата 2026-12-16"


def test_statuses_conflicts_errors(out):
    o = out[0]
    assert o["single"]["conflict_types"] == ["REGISTRY_STATE"]
    assert set(o["single"]["error_codes"]) == {"AI_HTTP_400", "REGISTRY_ERROR"}
    assert o["single"]["csv_bom"] and o["single"]["csv_header"].startswith("run_id;batch_id;item_index;")
    b = o["batch"]
    assert b["rows"] == 4 and b["statuses"] == ["succeeded", "failed", "queued", "cancelled"]
    assert b["check"] and b["names_hidden"] and b["run_failed_error"] and b["has_manifest"]
    i = o["interrupted"]
    assert i["status"] == "interrupted" and i["quality"] == "partial" and i["error_codes"] == ["RUN_INTERRUPTED"]
    assert i["snapshot_mode"] == "snapshot" and i["snapshot_pending"]
    g = o["gaps"]
    assert g["gaps"] == ["storage_write_failed", "event_limit"] and g["quality"] == "partial" and g["conflicts"] == ["TRACE_GAP"] * 2
    assert o["route"]["comparisons"][0]["result"] == "equal"
    assert o["output_parity"] is True
    assert o["csv"]["cells"][:4] == ["'=1+1", "'+7", "'-3", "'@x"]


def test_js_check_reports_path_and_reason(out):
    t = out[0]["tamper"]
    assert t["byte"] == [{"path": t["byte"][0]["path"], "reason": "SHA-256 не совпадает с manifest"}]
    assert t["removed"][0]["reason"] == "указан в manifest, но отсутствует"
    assert any("ссылка не разрешается" in p["reason"] for p in t["broken"])


@pytest.mark.parametrize("name", ["single_external", "single_internal", "full_external", "full_internal", "batch", "interrupted", "gaps"])
def test_python_validator_accepts(out, name):
    rep = verify((out[1] / f"{name}.zip").read_bytes())
    assert rep.ok, rep.problems
    assert rep.runs >= 1 and rep.files > 40


@pytest.mark.parametrize("name,needle", [
    ("tamper_byte", "SHA-256 не совпадает"),
    ("tamper_removed", "отсутствует"),
    ("tamper_ref", "ссылка не разрешается"),
    ("tamper_path", "недопустимое имя"),
    ("tamper_secret", "секрет"),
])
def test_python_validator_rejects(out, name, needle):
    rep = verify((out[1] / f"{name}.zip").read_bytes())
    assert not rep.ok
    assert any(needle in p["reason"] and p["path"] for p in rep.problems), rep.problems


def test_cli_exit_codes(out, capsys):
    assert verify_main([str(out[1] / "batch.zip"), "--json"]) == 0
    data = json.loads(capsys.readouterr().out)
    assert data["ok"] is True and data["problems"] == []
    assert verify_main([str(out[1] / "tamper_byte.zip")]) == 1


def test_replay_offline_same_engine(out):
    """A27: повторный прогон по сохранённым входам — без сети и платных запросов; совпадение ядра и шага реестра."""
    r = out[0]["replay"]
    assert r["ok"] and r["net"] == 0 and not r["drift"]
    assert r["kinds"] == [["V1", "core", "equal"], ["V2", "registry", "equal"]]


def test_replay_localizes_first_difference(out):
    r = out[0]["replay"]
    assert r["tampered_ok"] is False
    assert r["tampered_first"] == [{"stage": "nutrients", "items": ["zinc"]}] * 2


def test_replay_cli_exit_codes(out):
    run = lambda name: subprocess.run(["node", str(ROOT / "tools" / "audit_replay.js"), str(out[1] / name)], capture_output=True, text=True, timeout=60)
    ok, bad = run("replay_ok.zip"), run("replay_tampered.zip")
    assert ok.returncode == 0 and "попыток 0" in ok.stdout and "совпало 2" in ok.stdout, ok.stdout + ok.stderr
    assert bad.returncode == 1 and "первый этап: расчёт суточных доз" in bad.stdout, bad.stdout
    # архив с данными, которые не совпадают с использованными при проверке, — различие объяснено сменой справочников
    drift = run("single_internal.zip")
    assert drift.returncode == 1 and "справочники отличаются" in drift.stdout


def test_period_report_denominators(out):
    """A30: отчёт за период — знаменатели, повторы, реальные и тестовые запуски раздельно, режимы без наблюдений."""
    p = out[0]["period"]
    s = p["section"]
    assert p["check"] and s.startswith("## Отчёт за период")
    assert "Запусков: **3** — реальных 2, тестовых и синтетических 1 (synthetic: 1)" in s
    assert "### Реальные запуски (знаменатель 2)" in s and "### Тестовые запуски (знаменатель 1)" in s
    assert "Товаров (разных product_id): 2; редакций состава: 1; повторных проверок той же редакции: 1" in s and "succeeded 2 из 2" in s
    assert "ответы тестовые, в расход и качество реальной работы ИИ не входят" in s
    assert "(server) — нет наблюдений" in s and "(ai) — 2 из 2" in s
