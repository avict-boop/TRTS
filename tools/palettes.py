"""Цветовые схемы приложения: один источник → site/css/palettes.css.

Каждая схема — нейтрали + цвет бренда, светлая и тёмная тема. Цвета статусов (нарушение, замечание, норма)
общие для всех схем, чтобы их смысл не менялся при смене оформления. Контраст проверяет tests/test_palettes.py.

    python tools/palettes.py          # пересобрать site/css/palettes.css
"""
from pathlib import Path

OUT = Path(__file__).resolve().parents[1] / "site" / "css" / "palettes.css"
DEFAULT = "navy"

STATUS = {
    "light": dict(crit="#c42b2b", crit_bg="#fdeded", warn="#935f00", warn_bg="#fff4dc", ok="#157347", ok_bg="#e5f4ec",
                  info="#5b4fb0", info_bg="#efedfa"),
    "dark": dict(crit="#ff8a85", crit_bg="#3b1b1c", warn="#f2c15f", warn_bg="#33280f", ok="#6fd39c", ok_bg="#12281c",
                 info="#b3a9f5", info_bg="#221d3d"),
}
SHADOW = {
    "light": dict(shadow="0 1px 2px rgba(16, 26, 40, .06), 0 6px 20px rgba(16, 26, 40, .05)",
                  shadow_up="0 -1px 0 var(--line), 0 -6px 20px rgba(16, 26, 40, .05)"),
    "dark": dict(shadow="0 0 0 1px var(--line)", shadow_up="0 -1px 0 var(--line)"),
}

# название для настроек, светлая и тёмная тема (статусы добавляются из STATUS; info можно переопределить)
PALETTES = {
    "navy": ("Морской синий", "строгий, «официальный» — по умолчанию",
             dict(bg="#f2f5f9", surface="#ffffff", surface_2="#f6f8fb", text="#121a26", muted="#556172", line="#dfe5ee", line_strong="#c8d1dd",
                  ctl_line="#84909f", accent="#0d4a8c", accent_hover="#0a3b70", accent_ink="#ffffff", accent_soft="#e5eef8"),
             dict(bg="#0c1119", surface="#151c27", surface_2="#1b2431", text="#e4e9f0", muted="#98a4b5", line="#263142", line_strong="#364357",
                  ctl_line="#677589", accent="#7fb4f5", accent_hover="#9cc6f8", accent_ink="#081a33", accent_soft="#1a2c47")),
    "indigo": ("Индиго", "современный, яркий",
               dict(bg="#f3f4f7", surface="#ffffff", surface_2="#f7f8fa", text="#141824", muted="#586072", line="#e1e4ea", line_strong="#cbd0d9",
                    ctl_line="#878e9c", accent="#3c4bc4", accent_hover="#303da3", accent_ink="#ffffff", accent_soft="#eceefb",
                    info="#0f6a8a", info_bg="#e5f3f8"),
               dict(bg="#0e1016", surface="#171a22", surface_2="#1e222c", text="#e6e8ef", muted="#9ca2b0", line="#2a2f3b", line_strong="#3b414f",
                    ctl_line="#6c7383", accent="#9ba6ff", accent_hover="#b3bbff", accent_ink="#0f1442", accent_soft="#252b58",
                    info="#70c6e6", info_bg="#0f2732")),
    "graphite": ("Графит", "минимализм: цвет только у статусов",
                 dict(bg="#f4f4f5", surface="#ffffff", surface_2="#f8f8f9", text="#16171a", muted="#5c5f66", line="#e3e4e7", line_strong="#cdd0d5",
                      ctl_line="#8a8e96", accent="#1f2329", accent_hover="#000000", accent_ink="#ffffff", accent_soft="#ececee",
                      info="#2d5f9a", info_bg="#e9f0fa"),
                 dict(bg="#0f1012", surface="#18191c", surface_2="#202226", text="#ececee", muted="#a0a3aa", line="#2b2d32", line_strong="#3c3f45",
                      ctl_line="#70747c", accent="#ececee", accent_hover="#ffffff", accent_ink="#141518", accent_soft="#2b2d32",
                      info="#8cb8f2", info_bg="#14233a")),
    "green": ("Зелёный", "прежнее оформление",
              dict(bg="#f1f4f1", surface="#ffffff", surface_2="#f6f8f6", text="#17201b", muted="#5b6861", line="#e0e6e1", line_strong="#cbd4cd",
                   ctl_line="#858f89", accent="#2e6b4e", accent_hover="#255a41", accent_ink="#ffffff", accent_soft="#e2efe7",
                   info="#2d5f9a", info_bg="#e9f0fa"),
              dict(bg="#0f1411", surface="#18201b", surface_2="#1f2822", text="#e5ece7", muted="#9aa79f", line="#29332d", line_strong="#3a463f",
                   ctl_line="#69766e", accent="#74c49a", accent_hover="#8fd3ae", accent_ink="#0b1a12", accent_soft="#1c3226",
                   info="#8cb8f2", info_bg="#14233a")),
}


def tokens(key, mode):
    """Полный набор переменных схемы для темы mode ('light' | 'dark')."""
    _, _, light, dark = PALETTES[key]
    own = light if mode == "light" else dark
    return {**STATUS[mode], **own, **SHADOW[mode]}


def block(sel, t, mode):
    body = "".join(f"\n  --{k.replace('_', '-')}: {v};" for k, v in t.items())
    return f"{sel} {{{body}\n  color-scheme: {mode};\n}}\n"


def build():
    out = ["/* Сгенерировано tools/palettes.py — не править вручную.\n   Схема: <html data-palette=\"…\">, тема: data-theme=\"light|dark\" (без атрибута — как в системе). */\n"]
    for key in PALETTES:
        base = ":root" if key == DEFAULT else f':root[data-palette="{key}"]'
        out.append(block(base, tokens(key, "light"), "light"))
        out.append("@media (prefers-color-scheme: dark) {\n" + block(f'{base}:not([data-theme="light"])', tokens(key, "dark"), "dark") + "}\n")
        out.append(block(f'{base}[data-theme="dark"]', tokens(key, "dark"), "dark"))
    # образцы для экрана «Настройки»: каждая схема в текущей теме
    sw = lambda key, mode: {k: tokens(key, mode)[k] for k in ("bg", "surface", "text", "line", "accent", "accent_ink", "crit", "warn", "ok")}
    for key in PALETTES:
        out.append(block(f'.pal-swatch[data-p="{key}"]', {f"sw_{k}": v for k, v in sw(key, "light").items()}, "light"))
        out.append("@media (prefers-color-scheme: dark) {\n" + block(f':root:not([data-theme="light"]) .pal-swatch[data-p="{key}"]', {f"sw_{k}": v for k, v in sw(key, "dark").items()}, "dark") + "}\n")
        out.append(block(f':root[data-theme="dark"] .pal-swatch[data-p="{key}"]', {f"sw_{k}": v for k, v in sw(key, "dark").items()}, "dark"))
    return "\n".join(out)


if __name__ == "__main__":
    OUT.write_text(build(), encoding="utf-8")
    print(f"{OUT.relative_to(OUT.parents[2])}: {len(PALETTES)} схемы")
