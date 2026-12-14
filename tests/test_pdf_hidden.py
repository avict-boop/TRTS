"""Скрытый текстовый слой PDF: невидимый текст (OCR скана под картинкой) и текст, закрытый картинкой, — предупреждение."""
import json
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
TEXT = "Composition: zinc gluconate 10 mg, vitamin C 100 mg, selenium 50 mcg. Not a medicine."


def make_pdf(path: Path, content: str, with_image: bool = True) -> None:
    """Одностраничный PDF 200×200 pt: шрифт Helvetica, картинка 2×2 RGB (Im1), поток страницы — content."""
    objs = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >>"
        + (b" /XObject << /Im1 6 0 R >>" if with_image else b"") + b" >> >>",
    ]
    data = content.encode("latin-1")
    objs.append(b"<< /Length %d >>\nstream\n" % len(data) + data + b"\nendstream")
    objs.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    px = bytes([200, 30, 30] * 4)
    objs.append(b"<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length %d >>\nstream\n"
                % len(px) + px + b"\nendstream")
    out, offsets = bytearray(b"%PDF-1.4\n"), []
    for i, o in enumerate(objs, 1):
        offsets.append(len(out))
        out += b"%d 0 obj\n" % i + o + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1) + b"".join(b"%010d 00000 n \n" % o for o in offsets)
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, xref)
    path.write_bytes(bytes(out))


def text_ops(mode: int = 0) -> str:
    lines = [TEXT[i:i + 30] for i in range(0, len(TEXT), 30)]
    body = " ".join(f"({ln}) Tj 0 -12 Td" for ln in lines)
    return f"BT /F1 9 Tf {mode} Tr 10 170 Td {body} ET"


PAGES = {
    # скан с распознаванием: картинка на всю страницу, поверх — невидимый текст (Tr 3)
    "invisible.pdf": f"q 200 0 0 200 0 0 cm /Im1 Do Q {text_ops(3)}",
    # макет: видимый текст, а поверх — картинка на всю страницу (старый слой текста под новой картинкой)
    "covered.pdf": f"{text_ops()} q 200 0 0 200 0 0 cm /Im1 Do Q",
    # обычный макет: фон-картинка, на нём видимый текст
    "normal.pdf": f"q 200 0 0 200 0 0 cm /Im1 Do Q {text_ops()}",
    # видимый текст и маленький логотип после текста в углу — текст не закрыт
    "logo.pdf": f"{text_ops()} q 20 0 0 20 175 5 cm /Im1 Do Q",
    # картинка внутри сохранённого состояния с поворотом/масштабом — та же страница целиком поверх текста
    "covered_nested.pdf": f"{text_ops()} q 2 0 0 2 0 0 cm q 100 0 0 100 0 0 cm /Im1 Do Q Q",
}


def _node_major():
    try:
        out = subprocess.run(["node", "-p", "process.versions.node"], capture_output=True, text=True, timeout=30).stdout
        return int(out.split(".")[0])
    except (OSError, ValueError, subprocess.SubprocessError):
        return 0


@pytest.mark.skipif(not shutil.which("node"), reason="нет Node.js")
def test_pdf_hidden_text_layers(tmp_path):
    if _node_major() < 22:   # pdf.js 6 в Node: Promise.withResolvers и др. — только с Node 22; в браузере это закрывает legacy-сборка
        pytest.skip("pdf.js 6 в Node требует Node 22+")
    paths = []
    for name, content in PAGES.items():
        make_pdf(tmp_path / name, content)
        paths.append(str(tmp_path / name))
    res = subprocess.run(["node", str(ROOT / "tests" / "pdf_hidden_runner.js"), *paths], capture_output=True, text=True, timeout=120)
    assert res.returncode == 0, res.stderr
    r = json.loads(res.stdout)
    for name in PAGES:
        assert r[name]["text"] and r[name]["text"].startswith("Composition"), (name, r[name])   # текст по-прежнему берётся
    assert r["invisible.pdf"]["hidden"] == [{"page": 1, "kind": "invisible"}]
    assert "невидимый слой распознавания" in r["invisible.pdf"]["note"] and "стр. 1" in r["invisible.pdf"]["note"]
    assert r["covered.pdf"]["hidden"] == [{"page": 1, "kind": "covered"}]
    assert "закрыт изображением" in r["covered.pdf"]["note"]
    assert r["covered_nested.pdf"]["hidden"] == [{"page": 1, "kind": "covered"}]
    assert r["normal.pdf"]["hidden"] == [] and r["normal.pdf"]["note"] == ""
    assert r["logo.pdf"]["hidden"] == [] and r["logo.pdf"]["note"] == ""
