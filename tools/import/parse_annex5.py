"""Приложение 5 (гл. II, разд. 1 Единых требований) → список {name, adequate_raw, upper_raw, group}."""
import json, re, sys
rows = [json.loads(l) for l in open(sys.argv[1])]
out, group = [], ""
started = False
for x in rows:
    if "p" in x:
        if x["p"].startswith("Рекомендуемые величины"):
            group = "Рекомендуемые величины (не содержащиеся в пищевом сырье)"
        continue
    r = x["row"]
    if not started:
        started = r and r[0].startswith("Пищевые и биологически")
        continue
    if len(r) <= 2:
        if r and r[0] and not r[0].startswith(("(в ред", "Примечание", "<", "Верхний")):
            group = r[0]
        continue
    name, a, u = r[0], r[-2], r[-1]
    if len(r) == 3:   # [name, источники, АУП] без ВДУ
        a, u = r[-1], ""
    out.append({"name": name, "group": group, "adequate_raw": a, "upper_raw": u})
json.dump(out, sys.stdout, ensure_ascii=False, indent=0)
