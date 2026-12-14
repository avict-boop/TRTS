/* Схема и тема из «Настроек» — до отрисовки, чтобы страница не мигала другим цветом.
   Отдельный файл, а не встроенный скрипт: политика безопасности страницы (CSP) встроенные скрипты не пропускает. */
try {
  var d = document.documentElement, p = JSON.parse(localStorage.getItem("uiPalette") || "null"), t = JSON.parse(localStorage.getItem("uiTheme") || "null");
  if (p && p !== "navy") d.setAttribute("data-palette", p);
  if (t === "light" || t === "dark") d.setAttribute("data-theme", t);
} catch (e) {}
