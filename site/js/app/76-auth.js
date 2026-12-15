  // ---------- вход по паролю (только на своём сервере с BAD_PASSWORD_HASH) ----------
  // Пароль спрашивает сервер (страница входа) — сюда страница попадает уже после входа. Здесь только «Выйти».
  serverHealth.then((h) => {
    if (!h || !h.auth || !h.auth.enabled) return;
    $("auth-box").hidden = false;
    dbg(`Вход по паролю включён на сервере${h.auth.logged_in ? "; это устройство вошло" : ""}`);
  });
  $("auth-logout").addEventListener("click", async () => {
    if (!confirm("Выйти на этом устройстве? Чтобы открыть сайт снова, понадобится пароль.")) return;
    const btn = $("auth-logout");
    btn.disabled = true;
    try {
      const res = await fetch("api/logout", { method: "POST", cache: "no-store" });
      if (!res.ok) throw new Error(`ошибка ${res.status}`);
      dbg("Выход: вход на этом устройстве завершён");
      location.replace("./");
    } catch (e) {
      btn.disabled = false;
      showError(`Не удалось выйти: ${e.message}. Проверьте связь с сервером.`);
    }
  });
