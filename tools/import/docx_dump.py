"""Пройти тело docx по порядку (абзацы и таблицы) между двумя заголовками; вывести JSON-строки."""
import json, sys
from docx import Document
from docx.table import Table
from docx.text.paragraph import Paragraph

path, start, stop = sys.argv[1], sys.argv[2], sys.argv[3]
skip = int(sys.argv[4]) if len(sys.argv) > 4 else 0  # сколько вхождений start пропустить
doc = Document(path)
body = doc.element.body
on = False; seen = 0
for child in body.iterchildren():
    tag = child.tag.split('}')[1]
    if tag == 'p':
        t = Paragraph(child, doc).text.strip()
        if t == start:
            if seen == skip: on = True
            seen += 1
        elif on and t == stop:
            break
        if on and t:
            print(json.dumps({"p": t}, ensure_ascii=False))
    elif tag == 'tbl' and on:
        tb = Table(child, doc)
        for r in tb.rows:
            cells = []
            for c in r.cells:
                v = c.text.strip()
                if not cells or cells[-1] != v: cells.append(v)
            print(json.dumps({"row": cells}, ensure_ascii=False))
