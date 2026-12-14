"""Доля вещества в солях из прил. 7 Единых требований (Решение № 299) → bad_checker/data/special.json, ключ "salts".

Нормы (прил. 5) установлены для самого вещества: магния, цинка, витамина B6… Если на этикетке указана масса соли
(«Магния цитрат 500 мг»), количество вещества считается по химической формуле: доля = n·M(вещества) / M(соли).
У солей, которые выпускаются безводными и в виде гидратов, доля — диапазон (от гидрата с наибольшей водой
до безводной формы). Документы долей не приводят — это расчёт; атомные массы — ИЮПАК (округлённые).

    python tools/import/build_salts.py           # записать
    python tools/import/build_salts.py --check   # сверить с файлом (тест)

Запись: (вещество, название, шаблон, формулы, активная часть [, сколько её в формуле]).
  шаблон — регулярное выражение по названию (нижний регистр, ё→е) БЕЗ текста в скобках; первый совпавший побеждает,
           поэтому частные формы («гидроксид», «бикарбонат») стоят раньше общих («оксид», «карбонат»);
  формулы — пусто, если состав непостоянный (хелаты, «аминокислотные комплексы», дрожжи): доля неизвестна;
  активная часть — символ элемента (количество берётся из формулы) или формула витамина и число его частиц.
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "bad_checker" / "data" / "special.json"

MASS = {"H": 1.008, "B": 10.81, "C": 12.011, "N": 14.007, "O": 15.999, "F": 18.998, "Na": 22.990, "Mg": 24.305,
        "P": 30.974, "S": 32.06, "Cl": 35.45, "K": 39.098, "Ca": 40.078, "Cr": 51.996, "Mn": 54.938, "Fe": 55.845,
        "Cu": 63.546, "Zn": 65.38, "Se": 78.971, "Br": 79.904, "Mo": 95.95, "I": 126.904}


def atoms(formula: str) -> dict:
    """«Mg3(C6H5O7)2*9H2O» → {'Mg': 3, 'C': 12, …}; «*» — кристаллизационная вода и аддукты с коэффициентом."""
    total: dict = {}
    for part in formula.split("*"):
        k, part = re.fullmatch(r"(\d*)(.+)", part).groups()
        for el, n in _parse(part).items():
            total[el] = total.get(el, 0) + n * int(k or 1)
    return total


def _parse(s: str) -> dict:
    stack = [{}]
    for tok in re.findall(r"[A-Z][a-z]?\d*|\(|\)\d*", s):
        if tok == "(":
            stack.append({})
        elif tok.startswith(")"):
            k = int(tok[1:] or 1)
            inner = stack.pop()
            for el, n in inner.items():
                stack[-1][el] = stack[-1].get(el, 0) + n * k
        else:
            el, n = re.fullmatch(r"([A-Z][a-z]?)(\d*)", tok).groups()
            stack[-1][el] = stack[-1].get(el, 0) + int(n or 1)
    return stack[0]


def mass(formula: str) -> float:
    return sum(MASS[el] * n for el, n in atoms(formula).items())


def fraction(formula: str, active: str, n: int | None) -> float:
    if active in MASS:
        return atoms(formula)[active] * MASS[active] / mass(formula)
    return (n or 1) * mass(active) / mass(formula)


# частные формы — раньше общих; «неизвестно» (пустые формулы) — тоже раньше, чтобы не сработал общий шаблон
SALTS = [
    # --- магний ---
    ("magnesium", "магния-калия цитрат", r"кали|potassium", [], "Mg"),
    ("magnesium", "магниевая соль ацетил-тауриновой кислоты", r"ацетил.?таур|acetyl.?taur", ["Mg(C4H8NO4S)2"], "Mg"),
    ("magnesium", "магния таурат", r"таур|taur", ["Mg(C2H6NO3S)2"], "Mg"),
    ("magnesium", "магния глицерофосфат", r"глицерофосф|glycerophosph", ["MgC3H7O6P"], "Mg", {"also": [("phosphorus", "P")]}),
    ("magnesium", "магния гидроксид", r"гидроксид|hydroxid", ["Mg(OH)2"], "Mg"),
    ("magnesium", "магния оксид", r"оксид|окись|oxid|oksit", ["MgO"], "Mg"),
    ("magnesium", "магния карбонат", r"карбонат|углекисл|carbonat|karbonat", ["4MgCO3*Mg(OH)2*5H2O", "MgCO3"], "Mg"),
    ("magnesium", "магния L-аскорбат", r"аскорбат|ascorbat", ["Mg(C6H7O6)2"], "Mg", {"also": [("vit_c", "C6H8O6", 2)]}),
    ("magnesium", "магния бисглицинат", r"глицинат|glycinat|glisinat", ["Mg(C2H4NO2)2*2H2O", "Mg(C2H4NO2)2"], "Mg"),
    ("magnesium", "магния цитрат", r"цитрат|лимон|citrat|sitrat", ["Mg3(C6H5O7)2*14H2O", "Mg3(C6H5O7)2"], "Mg"),
    ("magnesium", "магния хлорид", r"хлорид|хлорист|chlorid", ["MgCl2*6H2O", "MgCl2"], "Mg"),
    ("magnesium", "магния глюконат", r"глюконат|gluconat", ["Mg(C6H11O7)2*2H2O", "Mg(C6H11O7)2"], "Mg"),
    ("magnesium", "магния лактат", r"лактат|молочнокисл|lactat", ["Mg(C3H5O3)2*2H2O", "Mg(C3H5O3)2"], "Mg"),
    ("magnesium", "магния малат", r"малат|яблочн|malat", ["MgC4H4O5*3H2O", "MgC4H4O5"], "Mg"),
    ("magnesium", "магния сульфат", r"сульфат|сернокисл|sulfat|sulphat", ["MgSO4*7H2O", "MgSO4"], "Mg"),
    ("magnesium", "магния ацетат", r"ацетат|уксуснокисл|acetat", ["Mg(C2H3O2)2*4H2O", "Mg(C2H3O2)2"], "Mg"),
    ("magnesium", "магния аспарагинат", r"аспарагинат|аспартат|aspartat", ["Mg(C4H6NO4)2*4H2O", "Mg(C4H6NO4)2"], "Mg"),
    ("magnesium", "магния L-пироглутамат (пидолат)", r"пидолат|пироглутамат|pidolat|pyroglutamat", ["Mg(C5H6NO3)2"], "Mg"),
    ("magnesium", "магния L-лизинат", r"лизин|lysin", ["Mg(C6H13N2O2)2"], "Mg"),
    ("magnesium", "магния пируват", r"пируват|pyruvat", ["Mg(C3H3O3)2"], "Mg"),
    ("magnesium", "магния сукцинат", r"сукцинат|янтарн|succinat", ["MgC4H4O4"], "Mg"),
    ("magnesium", "магния оротат", r"оротат|orotat", ["Mg(C5H3N2O4)2*2H2O", "Mg(C5H3N2O4)2"], "Mg", {"also": [("orotic_acid", "C5H4N2O4", 2)]}),
    ("magnesium", "магниевые соли ортофосфорной кислоты", r"фосфат|фосфорн|phosphat",
     ["Mg(H2PO4)2*4H2O", "Mg(H2PO4)2", "MgHPO4*3H2O", "MgHPO4", "Mg3(PO4)2*8H2O", "Mg3(PO4)2"], "Mg", {"also": [("phosphorus", "P")], "hydrate": False}),
    # --- кальций ---
    ("calcium", "кальция цитрат-малат", r"цитрат.?малат|citrate.?malate", [], "Ca"),
    ("calcium", "кальция глицерофосфат", r"глицерофосф|glycerophosph", ["CaC3H7O6P"], "Ca", {"also": [("phosphorus", "P")]}),
    ("calcium", "кальция гидроксид", r"гидроксид|hydroxid", ["Ca(OH)2"], "Ca"),
    ("calcium", "кальция оксид", r"оксид|окись|oxid", ["CaO"], "Ca"),
    ("calcium", "кальция карбонат", r"карбонат|углекисл|carbonat|karbonat", ["CaCO3"], "Ca"),
    ("calcium", "кальция цитрат", r"цитрат|лимон|citrat|sitrat", ["Ca3(C6H5O7)2*4H2O", "Ca3(C6H5O7)2"], "Ca"),
    ("calcium", "кальция хлорид", r"хлорид|хлорист|chlorid", ["CaCl2*6H2O", "CaCl2"], "Ca"),
    ("calcium", "кальция глюконат", r"глюконат|gluconat", ["Ca(C6H11O7)2*H2O", "Ca(C6H11O7)2"], "Ca"),
    ("calcium", "кальция лактат", r"лактат|молочнокисл|lactat", ["Ca(C3H5O3)2*5H2O", "Ca(C3H5O3)2"], "Ca"),
    ("calcium", "кальциевые соли ортофосфорной кислоты", r"фосфат|фосфорн|phosphat",
     ["Ca(H2PO4)2*H2O", "Ca(H2PO4)2", "CaHPO4*2H2O", "CaHPO4", "Ca3(PO4)2", "Ca5(PO4)3OH"], "Ca", {"also": [("phosphorus", "P")], "hydrate": False}),
    ("calcium", "кальция малат", r"малат|яблочн|malat", ["CaC4H4O5"], "Ca"),
    ("calcium", "кальция бисглицинат", r"глицинат|glycinat", ["Ca(C2H4NO2)2"], "Ca"),
    ("calcium", "кальция пируват", r"пируват|pyruvat", ["Ca(C3H3O3)2"], "Ca"),
    ("calcium", "кальция сукцинат", r"сукцинат|янтарн|succinat", ["CaC4H4O4"], "Ca"),
    ("calcium", "кальция аспарагинат", r"аспарагинат|аспартат|aspartat", ["Ca(C4H6NO4)2"], "Ca"),
    ("calcium", "кальция сульфат", r"сульфат|сернокисл|sulfat", ["CaSO4*2H2O", "CaSO4"], "Ca"),
    ("calcium", "кальция ацетат", r"ацетат|уксуснокисл|acetat", ["Ca(C2H3O2)2*H2O", "Ca(C2H3O2)2"], "Ca"),
    ("calcium", "кальция L-треонат", r"треонат|threonat", ["Ca(C4H7O5)2"], "Ca"),
    ("calcium", "кальция L-пироглутамат (пидолат)", r"пидолат|пироглутамат|pidolat", ["Ca(C5H6NO3)2"], "Ca"),
    ("calcium", "кальция L-лизинат", r"лизин|lysin", [], "Ca"),
    ("calcium", "кальция оротат", r"оротат|orotat", ["Ca(C5H3N2O4)2"], "Ca", {"also": [("orotic_acid", "C5H4N2O4", 2)]}),
    # --- цинк ---
    ("zinc", "цинка моно-L-метионинсульфат", r"метионин|methionin", [], "Zn"),
    ("zinc", "цинка ацетат", r"ацетат|acetat", ["Zn(C2H3O2)2*2H2O", "Zn(C2H3O2)2"], "Zn"),
    ("zinc", "цинка сульфат", r"сульфат|сернокисл|sulfat|sulphat", ["ZnSO4*7H2O", "ZnSO4"], "Zn"),
    ("zinc", "цинка хлорид", r"хлорид|chlorid", ["ZnCl2"], "Zn"),
    ("zinc", "цинка цитрат", r"цитрат|лимон|citrat|sitrat", ["Zn3(C6H5O7)2*2H2O", "Zn3(C6H5O7)2"], "Zn"),
    ("zinc", "цинка глюконат", r"глюконат|gluconat|glukonat", ["Zn(C6H11O7)2*3H2O", "Zn(C6H11O7)2"], "Zn"),
    ("zinc", "цинка лактат", r"лактат|lactat", ["Zn(C3H5O3)2*3H2O", "Zn(C3H5O3)2"], "Zn"),
    ("zinc", "цинка оксид", r"оксид|окись|oxid|oksit", ["ZnO"], "Zn"),
    ("zinc", "цинка карбонат", r"карбонат|carbonat", ["ZnCO3"], "Zn"),
    ("zinc", "L-аскорбат цинка", r"аскорбат|ascorbat", ["Zn(C6H7O6)2"], "Zn", {"also": [("vit_c", "C6H8O6", 2)]}),
    ("zinc", "L-аспартат цинка", r"аспарагинат|аспартат|aspartat", ["Zn(C4H6NO4)2"], "Zn"),
    ("zinc", "цинка бисглицинат", r"глицинат|glycinat|glisinat", ["Zn(C2H4NO2)2*H2O", "Zn(C2H4NO2)2"], "Zn"),
    ("zinc", "цинка малат", r"малат|malat", ["ZnC4H4O5"], "Zn"),
    ("zinc", "цинка пиколинат", r"пиколинат|picolinat|pikolinat", ["Zn(C6H4NO2)2*4H2O", "Zn(C6H4NO2)2"], "Zn"),
    ("zinc", "цинка L-пироглутамат", r"пидолат|пироглутамат|pidolat", ["Zn(C5H6NO3)2"], "Zn"),
    ("zinc", "цинка оротат", r"оротат|orotat", ["Zn(C5H3N2O4)2*2H2O", "Zn(C5H3N2O4)2"], "Zn", {"also": [("orotic_acid", "C5H4N2O4", 2)]}),
    ("zinc", "цинка L-лизинат", r"лизин|lysin", [], "Zn"),
    # --- железо ---
    ("iron", "железо (III) лимонно-аммонийное", r"аммони|ammoni", [], "Fe"),
    ("iron", "натрий-железа дифосфат", r"натри|sodium", [], "Fe"),
    ("iron", "железа (III) сахарат", r"сахарат|saccharat", [], "Fe"),
    ("iron", "железа (III) дифосфат (пирофосфат)", r"дифосфат|пирофосфат|pyrophosphat|diphosphat", ["Fe4(P2O7)3*9H2O", "Fe4(P2O7)3"], "Fe"),
    ("iron", "железа глюконат", r"глюконат|gluconat|glukonat", ["Fe(C6H11O7)2*2H2O", "Fe(C6H11O7)2"], "Fe"),
    ("iron", "железа карбонат", r"карбонат|carbonat", ["FeCO3"], "Fe"),
    ("iron", "железа сульфат", r"сульфат|sulfat|sulphat", ["FeSO4*7H2O", "FeSO4"], "Fe"),
    ("iron", "железа лактат", r"лактат|lactat", ["Fe(C3H5O3)2*3H2O", "Fe(C3H5O3)2"], "Fe"),
    ("iron", "железа фумарат", r"фумарат|fumarat", ["FeC4H2O4"], "Fe"),
    ("iron", "железа цитрат", r"цитрат|citrat", ["FeC6H5O7*5H2O", "FeC6H5O7"], "Fe"),
    ("iron", "железа сукцинат", r"сукцинат|янтарн|succinat", ["FeC4H4O4"], "Fe"),
    ("iron", "железа бисглицинат", r"глицинат|glycinat|glisinat", ["Fe(C2H4NO2)2*2H2O", "Fe(C2H4NO2)2"], "Fe"),
    # железо (II): Fe3(PO4)2 — не путать с FePO4 (железо III)
    ("iron", "железа (II) фосфат", r"(?<![a-z])\(?ii\)?\s*(?:орто)?фосфат|фосфат\w*\s+железа\s*\(?ii(?![a-z])|ferrous\s+phosphat", ["Fe3(PO4)2*8H2O", "Fe3(PO4)2"], "Fe"),
    ("iron", "железа фосфат", r"фосфат|phosphat", ["FePO4*2H2O", "FePO4"], "Fe"),
    ("iron", "железа (II) таурат", r"таур|taur", ["Fe(C2H6NO3S)2"], "Fe"),
    ("iron", "железа L-пироглутамат (пидолат)", r"пидолат|пироглутамат|pidolat", ["Fe(C5H6NO3)2"], "Fe"),
    # --- селен ---
    ("selenium", "обогащённые селеном дрожжи", r"дрожж|yeast", [], "Se"),
    ("selenium", "L-селенометионин", r"метионин|methionin", ["C5H11NO2Se"], "Se"),
    ("selenium", "натрия селенит однозамещённый", r"однозамещ|гидроселенит|hydrogen", ["NaHSeO3"], "Se"),
    ("selenium", "натрия селенит", r"селенит|selenit", ["Na2SeO3*5H2O", "Na2SeO3"], "Se"),
    ("selenium", "натрия селенат", r"селенат|selenat", ["Na2SeO4*10H2O", "Na2SeO4"], "Se"),
    ("selenium", "селенистая кислота", r"селенист|selenious", ["H2SeO3"], "Se"),
    # --- хром ---
    ("chromium", "хрома пиколинат", r"пиколинат|picolinat|pikolinat", ["Cr(C6H4NO2)3"], "Cr"),
    ("chromium", "хрома никотинат", r"никотинат|nicotinat", ["Cr(C6H4NO2)3"], "Cr"),
    ("chromium", "хрома (III) хлорид", r"хлорид|chlorid|klorur", ["CrCl3*6H2O", "CrCl3"], "Cr"),
    ("chromium", "хрома (III) лактат", r"лактат|lactat", ["Cr(C3H5O3)3*3H2O", "Cr(C3H5O3)3"], "Cr"),
    ("chromium", "хрома нитрат", r"нитрат|nitrat", ["Cr(NO3)3*9H2O", "Cr(NO3)3"], "Cr"),
    ("chromium", "хрома (III) сульфат", r"сульфат|sulfat", ["Cr2(SO4)3*18H2O", "Cr2(SO4)3"], "Cr"),
    # --- йод ---
    ("iodine", "йодказеин", r"казеин|casein", [], "I"),
    ("iodine", "калия йодат", r"калия йодат|йодат калия|potassium iodate|kaliumjodat", ["KIO3"], "I"),
    ("iodine", "натрия йодат", r"йодат|iodat|jodat", ["NaIO3"], "I"),
    ("iodine", "калия йодид", r"кали|potassium|kalium", ["KI"], "I"),
    ("iodine", "натрия йодид", r"йодид|iodid|jodid", ["NaI"], "I"),
    # --- медь ---
    ("copper", "меди карбонат", r"карбонат|carbonat", ["CuCO3*Cu(OH)2", "CuCO3"], "Cu"),
    ("copper", "меди цитрат", r"цитрат|citrat", ["Cu2C6H4O7*5H2O", "Cu2C6H4O7"], "Cu"),
    ("copper", "меди глюконат", r"глюконат|gluconat", ["Cu(C6H11O7)2"], "Cu"),
    ("copper", "меди сульфат", r"сульфат|sulfat", ["CuSO4*5H2O", "CuSO4"], "Cu"),
    ("copper", "меди бисглицинат", r"глицинат|glycinat", ["Cu(C2H4NO2)2*H2O", "Cu(C2H4NO2)2"], "Cu"),
    ("copper", "меди (II) оксид", r"оксид|oxid", ["CuO"], "Cu"),
    ("copper", "меди L-аспартат", r"аспарагинат|аспартат|aspartat", ["Cu(C4H6NO4)2"], "Cu"),
    ("copper", "меди лизиновый комплекс", r"лизин|lysin", [], "Cu"),
    # --- марганец ---
    ("manganese", "марганца глицерофосфат", r"глицерофосф|glycerophosph", ["MnC3H7O6P"], "Mn", {"also": [("phosphorus", "P")]}),
    ("manganese", "марганца карбонат", r"карбонат|carbonat", ["MnCO3"], "Mn"),
    ("manganese", "марганца хлорид", r"хлорид|chlorid", ["MnCl2*4H2O", "MnCl2"], "Mn"),
    ("manganese", "марганца цитрат", r"цитрат|citrat", ["Mn3(C6H5O7)2"], "Mn"),
    ("manganese", "марганца глюконат", r"глюконат|gluconat", ["Mn(C6H11O7)2*2H2O", "Mn(C6H11O7)2"], "Mn"),
    ("manganese", "марганца сульфат", r"сульфат|sulfat", ["MnSO4*7H2O", "MnSO4*5H2O", "MnSO4*4H2O", "MnSO4*H2O", "MnSO4"], "Mn"),
    ("manganese", "марганца L-аспартат", r"аспарагинат|аспартат|aspartat", ["Mn(C4H6NO4)2"], "Mn"),
    ("manganese", "марганца бисглицинат", r"глицинат|glycinat", ["Mn(C2H4NO2)2"], "Mn"),
    ("manganese", "марганца L-аскорбат", r"аскорбат|ascorbat", ["Mn(C6H7O6)2"], "Mn", {"also": [("vit_c", "C6H8O6", 2)]}),
    ("manganese", "марганца L-пироглутамат (пидолат)", r"пидолат|пироглутамат|pidolat", ["Mn(C5H6NO3)2"], "Mn"),
    # --- молибден ---
    ("molybdenum", "аммония молибдат (VI)", r"аммони|ammoni", ["(NH4)6Mo7O24*4H2O"], "Mo"),
    ("molybdenum", "калия молибдат (VI)", r"кали|potassium", ["K2MoO4"], "Mo"),
    ("molybdenum", "натрия молибдат (VI)", r"молибдат|molybdat", ["Na2MoO4*2H2O", "Na2MoO4"], "Mo"),
    # --- калий ---
    ("potassium", "калия бикарбонат", r"бикарбонат|гидрокарбонат|bicarbonat", ["KHCO3"], "K"),
    ("potassium", "калия глицерофосфат", r"глицерофосф|glycerophosph", ["K2C3H7O6P*3H2O", "K2C3H7O6P"], "K", {"also": [("phosphorus", "P")]}),
    ("potassium", "калия гидроксид", r"гидроксид|hydroxid", ["KOH"], "K"),
    ("potassium", "калия карбонат", r"карбонат|carbonat", ["K2CO3"], "K"),
    ("potassium", "калия цитрат", r"цитрат|citrat", ["K3C6H5O7*H2O", "K3C6H5O7"], "K"),
    ("potassium", "калия лактат", r"лактат|lactat", ["KC3H5O3"], "K"),
    ("potassium", "калия хлорид", r"хлорид|chlorid", ["KCl"], "K"),
    ("potassium", "калия глюконат", r"глюконат|gluconat", ["KC6H11O7"], "K"),
    ("potassium", "калия малат", r"малат|malat", ["K2C4H4O5"], "K"),
    ("potassium", "калиевые соли ортофосфорной кислоты", r"фосфат|фосфорн|phosphat", ["KH2PO4", "K2HPO4", "K3PO4"], "K",
     {"also": [("phosphorus", "P")], "hydrate": False}),
    ("potassium", "калия L-пироглутамат (пидолат)", r"пидолат|пироглутамат|pidolat", ["KC5H6NO3"], "K"),
    # --- фтор, бор ---
    ("fluorine", "натрия монофторфосфат", r"монофтор|monofluor", ["Na2PO3F"], "F"),
    ("fluorine", "калия фторид", r"кали|potassium", ["KF"], "F"),
    ("fluorine", "кальция фторид", r"кальци|calcium", ["CaF2"], "F"),
    ("fluorine", "натрия фторид", r"фторид|fluorid", ["NaF"], "F"),
    ("boron", "натрия борат", r"борат|borat", ["Na2B4O7*10H2O", "Na2B4O7"], "B"),
    ("boron", "борная кислота", r"борн|boric", ["H3BO3"], "B"),
    # --- витамины и витаминоподобные: доля самого витамина в соли ---
    ("pantothenic", "D-пантотенат кальция", r"пантотенат.*кальци|кальци.*пантотенат|calcium.*pantothenat|pantothenat.*calcium",
     ["Ca(C9H16NO5)2"], "C9H17NO5", 2, {"also": [("calcium", "Ca")]}),
    ("pantothenic", "D-пантотенат натрия", r"пантотенат.*натри|натри.*пантотенат|sodium.*pantothenat", ["NaC9H16NO5"], "C9H17NO5", 1),
    ("vit_c", "аскорбилпальмитат", r"пальмит|palmit", ["C22H38O7"], "C6H8O6", 1),
    ("vit_c", "L-аскорбат натрия", r"аскорбат.*натри|натри.*аскорбат|sodium.*ascorbat", ["NaC6H7O6"], "C6H8O6", 1, {"also": [("sodium", "Na")]}),
    ("vit_c", "L-аскорбат кальция", r"аскорбат.*кальци|кальци.*аскорбат|calcium.*ascorbat", ["Ca(C6H7O6)2*2H2O", "Ca(C6H7O6)2"], "C6H8O6", 2,
     {"also": [("calcium", "Ca")]}),
    ("vit_c", "L-аскорбат калия", r"аскорбат.*кали|кали.*аскорбат|potassium.*ascorbat", ["KC6H7O6"], "C6H8O6", 1, {"also": [("potassium", "K")]}),
    # прил. 7: оротат калия — форма оротовой кислоты (калий — второе вещество той же соли)
    ("orotic_acid", "калия оротат", r"кали\w*\s+оротат|оротат\w*\s+кали|potassium\s+orotat", ["KC5H3N2O4"], "C5H4N2O4", 1, {"also": [("potassium", "K")]}),
    ("vit_b1", "тиамина мононитрат", r"тиамин.*(мононитрат|нитрат)|thiamin.*nitrat", ["C12H17N5O4S"], "C12H17N4OS", 1),
    ("vit_b1", "тиамина гидрохлорид", r"тиамин.*(гидрохлорид|хлорид)|thiamin.*(hydrochlorid|chlorid|hcl)", ["C12H17ClN4OS*HCl"], "C12H17N4OS", 1),
    ("vit_b1", "тиамина бромида гидробромид", r"тиамин.*гидробромид|thiamin.*hydrobromid", ["C12H17BrN4OS*HBr"], "C12H17N4OS", 1),
    # «тиамина бромид» на этикетке — и бромид (C12H17BrN4OS), и бромида гидробромид (фармакопейный): доля — диапазон
    ("vit_b1", "тиамина бромид", r"тиамин.*бромид|thiamin.*bromid", ["C12H17BrN4OS*HBr", "C12H17BrN4OS"], "C12H17N4OS", 1, {"hydrate": False}),
    ("vit_b2", "натрия рибофлавин-5'-фосфат", r"рибофлавин.*фосфат|натри.*рибофлавин|флавинмононуклеотид|riboflavin.*phosphat",
     ["C17H20N4NaO9P*2H2O", "C17H20N4NaO9P"], "C17H20N4O6", 1),
    ("vit_b6", "пиридоксаль-5'-фосфат", r"пиридоксал\w*.?5.{0,3}фосфат|pyridoxal.?5.{0,3}phosphat|(?<![a-z])p5p(?![a-z])",
     ["C8H10NO6P*H2O", "C8H10NO6P"], "C8H11NO3", 1),
    ("vit_b6", "пиридоксина гидрохлорид", r"пиридоксин.*(гидрохлорид|hcl)|pyridoxin.*(hydrochlorid|hcl)|pyridoxinhydrochlorid",
     ["C8H11NO3*HCl"], "C8H11NO3", 1),
    # витамин A: нормы — в ретиноловом эквиваленте; масса эфира → ретинол (C20H30O)
    ("vit_a", "ретинола ацетат", r"ретинол\w*\s*ацетат|ретинил\w*\s*ацетат|retin\w*\s*acetat", ["C22H32O2"], "C20H30O", 1),
    ("vit_a", "ретинола пальмитат", r"ретинол\w*\s*пальмитат|ретинил\w*\s*пальмитат|retin\w*\s*palmitat", ["C36H60O2"], "C20H30O", 1),
    # витамин E: масса эфира → α-токоферол (C29H50O2, доля 0,911); нормы — в токофероловом эквиваленте:
    # RRR- (d-) — полностью, all-rac (dl-) — половина (2R-стереоизомеры). Форма названа на этикетке («DL-альфа-…»,
    # «RRR-…», «природный») — доля для неё (stereo: [dl-, d-]); не названа — диапазон
    ("vit_e", "токоферила ацетат", r"токофер\w*\s*ацетат|tocopher\w*\s*acetat", ["C31H52O3"], "C29H50O2", 1,
     {"hydrate": False, "activity": [0.5, 1.0]}),
    # L-метилфолат кальция: в эквиваленте фолиевой кислоты (C19H19N7O6) — по числу молей
    ("folate", "L-метилфолат кальция", r"метилфолат.*кальци|кальци.*метилфолат|метилтетрагидрофолат.*кальци|кальци.*метилтетрагидрофолат|calcium.*methylfolat|methylfolat.*calcium",
     ["C20H23CaN7O6"], "C19H19N7O6", 1),
    # трихолина цитрат — три катиона холина на цитрат; раньше «холина цитрата» (иначе совпадёт с ним)
    ("choline", "трихолина цитрат", r"трихолин\w*\s*цитрат|tricholin\w*\s*citrat", ["(C5H14NO)3*C6H5O7"], "C5H14NO", 3),
    ("choline", "холина битартрат", r"битартрат|bitartrat", ["C9H19NO7"], "C5H14NO", 1),
    ("choline", "холина хлорид", r"холин.?хлорид|холина хлорид|choline chlorid", ["C5H14ClNO"], "C5H14NO", 1),
    ("choline", "холина цитрат", r"холин.?цитрат|холина цитрат|choline.*citrat", ["C11H21NO8"], "C5H14NO", 1),
    ("carnitine", "L-карнитина тартрат", r"тартрат|tartrat", ["(C7H15NO3)2*C4H6O6"], "C7H15NO3", 2),
    ("carnitine", "L-карнитина гидрохлорид", r"гидрохлорид|hydrochlorid|hcl", ["C7H15NO3*HCl"], "C7H15NO3", 1),
]


H2O = "H2O"


def water(formula: str) -> int:
    """Число молекул кристаллизационной воды: «MgCl2*6H2O» → 6."""
    return sum(int(k or 1) for k in re.findall(r"\*(\d*)H2O(?=\*|$)", formula))


def anhydrous(formula: str) -> str:
    return re.sub(r"\*\d*H2O(?=\*|$)", "", formula)


def active_mass(formula: str, active: str, n: int | None) -> float:
    return atoms(formula)[active] * MASS[active] if active in MASS else (n or 1) * mass(active)


def build() -> list[dict]:
    out = []
    for row in SALTS:
        opts = row[-1] if isinstance(row[-1], dict) else {}
        row = row[:-1] if opts else row
        nid, name, pattern, formulas, active = row[:5]
        n = row[5] if len(row) > 5 else None
        re.compile(pattern)
        fr = sorted(round(fraction(f, active, n), 4) for f in formulas)
        e = {"nutrient": nid, "name": name, "pattern": pattern, "formulas": formulas,
             "fraction": [fr[0], fr[-1]] if fr else None}
        if formulas:
            # гидрат, названный на этикетке («гексагидрат», «·6H2O», «безводный»): доля по нему, а не диапазон
            e["forms"] = sorted([water(f), round(fraction(f, active, n), 4)] for f in formulas)
            if opts.get("hydrate", True):
                base = next((f for f in formulas if not water(f)), anhydrous(formulas[0]))
                e["base"] = [round(active_mass(base, active, n), 4), round(mass(base), 4)]
        if opts.get("activity"):
            # доля активности формы (стереоизомеры витамина E): диапазон, а не одно число
            # одно округление после умножения: 0,911081… × 0,5 = 0,45554 → 0,4555 (не 0,9111 × 0,5 → 0,4556)
            a = opts["activity"]
            raw = sorted(fraction(f, active, n) for f in formulas)
            e["fraction"] = [round(raw[0] * a[0], 4), round(raw[-1] * a[1], 4)]
            e["forms"] = [[0, e["fraction"][0]], [0, e["fraction"][1]]]
            e["stereo"] = list(e["fraction"])
        if opts.get("also"):
            # второе нормируемое вещество в той же соли (кальций в аскорбате кальция, фосфор в фосфатах)
            e["also"] = []
            for a in opts["also"]:
                fa = sorted(round(fraction(f, a[1], a[2] if len(a) > 2 else None), 4) for f in formulas)
                e["also"].append({"nutrient": a[0], "fraction": [fa[0], fa[-1]]})
        out.append(e)
    return out


if __name__ == "__main__":
    data = json.loads(OUT.read_text(encoding="utf-8"))
    salts = build()
    if "--check" in sys.argv:
        sys.exit(0 if data.get("salts") == salts and data.get("salt_not_source") else "special.json: доли солей устарели — запустите tools/import/build_salts.py")
    data["_meta"]["salts"] = ("Доля вещества в солях из прил. 7 (Решение № 299): расчёт по химической формуле "
                              "(n·M(вещества) / M(соли)); диапазон — от гидрата до безводной формы; null — состав непостоянный; "
                              "forms — [вода, доля] по формулам; base — [M(вещества), M(безводной соли)] для гидрата, названного "
                              "на этикетке; also — второе нормируемое вещество в той же соли; stereo — [доля dl-, доля d-] для формы, "
                              "названной на этикетке (витамин E)")
    data["salts"] = salts
    # соли жирных кислот — вспомогательные вещества (агенты антислёживающие), а не источник магния/кальция
    data["salt_not_source"] = r"стеарат|стеаринов|stearat"
    OUT.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"special.json: {len(salts)} солей")
