"""Вход по паролю на своём сервере и защита от перебора.

Включается переменной BAD_PASSWORD_HASH (хеш пароля, см. ниже). Без неё сайт открыт, как раньше.

После верного пароля браузер получает подписанную куку на 400 дней (больше браузеры не хранят); при каждом заходе
старше 30 дней она продлевается, поэтому пароль спрашивается один раз на устройстве (и один раз в приложении на
экране «Домой» — у него своё хранилище). Смена пароля (новый хеш) завершает все входы: ключ подписи выводится из хеша.

Перебор: после 5 неверных паролей с одного адреса за 15 минут адрес блокируется на 15 минут, каждая следующая
блокировка — вдвое дольше (до суток); больше 100 неверных паролей со всех адресов за 10 минут — вход закрыт для всех
на 10 минут. Каждый неверный пароль отвечается с задержкой. Пароль хранится только как хеш scrypt.

Хеш пароля (пароль читается из стандартного ввода, в журнал и историю команд не попадает):

    python -m bad_checker.web.auth hash < файл-с-паролем
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import html
import logging
import os
import secrets
import sys
import threading
import time
from collections import deque

log = logging.getLogger("bad_checker.auth")
COOKIE = "bad_session"
SESSION_TTL = 400 * 86400        # браузеры не хранят куку дольше 400 дней
RENEW_AFTER = 30 * 86400         # куку старше 30 дней продлеваем при заходе
MIN_PASSWORD = 8
MAX_PASSWORD = 256
SCRYPT = (2 ** 14, 8, 1)         # n, r, p: ≈ 16 МБ памяти и ~50 мс на проверку


def _b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def _unb64(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def hash_password(password: str) -> str:
    """Хеш для BAD_PASSWORD_HASH: scrypt:n:r:p:соль:хеш (без $ и пробелов — безопасно для файлов окружения systemd)."""
    if not MIN_PASSWORD <= len(password) <= MAX_PASSWORD:
        raise ValueError(f"пароль — от {MIN_PASSWORD} до {MAX_PASSWORD} символов")
    n, r, p = SCRYPT
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(password.encode(), salt=salt, n=n, r=r, p=p, dklen=32)
    return f"scrypt:{n}:{r}:{p}:{_b64(salt)}:{_b64(dk)}"


def verify_password(password: str, stored: str) -> bool:
    try:
        kind, n, r, p, salt, dk = stored.split(":")
        if kind != "scrypt" or len(password) > MAX_PASSWORD:
            return False
        got = hashlib.scrypt(password.encode(), salt=_unb64(salt), n=int(n), r=int(r), p=int(p), dklen=len(_unb64(dk)))
        return hmac.compare_digest(got, _unb64(dk))
    except (ValueError, TypeError):
        return False


def password_hash() -> str:
    return os.environ.get("BAD_PASSWORD_HASH", "").strip()


def enabled() -> bool:
    return bool(password_hash())


def _key() -> bytes:
    """Ключ подписи входа: BAD_SESSION_SECRET или производный от хеша пароля (смена пароля завершает все входы)."""
    secret = os.environ.get("BAD_SESSION_SECRET", "").strip() or password_hash()
    return hashlib.sha256(b"bad-checker-session\0" + secret.encode()).digest()


def make_token(now: float | None = None) -> str:
    body = f"v1.{int(now if now is not None else time.time())}.{secrets.token_hex(8)}"
    return f"{body}.{_b64(hmac.new(_key(), body.encode(), hashlib.sha256).digest())}"


def check_token(token: str, now: float | None = None) -> int | None:
    """Время выдачи действительного входа (секунды) или None."""
    now = time.time() if now is None else now
    try:
        ver, issued, nonce, sig = token.split(".")
        body = f"{ver}.{issued}.{nonce}"
        if ver != "v1" or not hmac.compare_digest(_unb64(sig), hmac.new(_key(), body.encode(), hashlib.sha256).digest()):
            return None
        issued_at = int(issued)
    except (ValueError, TypeError):
        return None
    return issued_at if issued_at - 60 <= now < issued_at + SESSION_TTL else None


def cookie_header(token: str, secure: bool) -> str:
    return f"{COOKIE}={token}; Max-Age={SESSION_TTL}; Path=/; HttpOnly; SameSite=Lax" + ("; Secure" if secure else "")


def clear_cookie_header(secure: bool) -> str:
    return f"{COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax" + ("; Secure" if secure else "")


def token_from_cookies(header: str | None) -> str:
    for part in (header or "").split(";"):
        name, _, value = part.strip().partition("=")
        if name == COOKIE:
            return value
    return ""


class Throttle:
    """Ограничение попыток входа: по адресу (с нарастающей блокировкой) и общее для всех адресов."""

    def __init__(self, per_ip: int = 5, window: float = 900, lock: float = 900, max_lock: float = 86400,
                 global_max: int = 100, global_window: float = 600, global_lock: float = 600):
        self.per_ip, self.window, self.lock, self.max_lock = per_ip, window, lock, max_lock
        self.global_max, self.global_window, self.global_lock = global_max, global_window, global_lock
        self._ips: dict[str, dict] = {}
        self._global: deque[float] = deque()
        self._global_until = 0.0
        self._mx = threading.Lock()

    def wait(self, ip: str, now: float | None = None) -> float:
        """Сколько секунд вход для адреса закрыт (0 — можно пробовать)."""
        now = time.time() if now is None else now
        with self._mx:
            st = self._ips.get(ip)
            return max(0.0, (st["until"] if st else 0.0) - now, self._global_until - now)

    def failure(self, ip: str, now: float | None = None) -> float:
        """Неверный пароль. → на сколько секунд адрес заблокирован теперь (0 — ещё не заблокирован)."""
        now = time.time() if now is None else now
        with self._mx:
            st = self._ips.setdefault(ip, {"fails": deque(), "until": 0.0, "level": 0, "seen": now})
            st["seen"] = now
            st["fails"].append(now)
            while st["fails"] and now - st["fails"][0] > self.window:
                st["fails"].popleft()
            if len(st["fails"]) >= self.per_ip:
                st["until"] = now + min(self.lock * 2 ** st["level"], self.max_lock)
                st["level"] += 1
                st["fails"].clear()
                log.warning("Вход: адрес %s заблокирован на %d мин после %d неверных паролей",
                            ip, (st["until"] - now) // 60, self.per_ip)
            self._global.append(now)
            while self._global and now - self._global[0] > self.global_window:
                self._global.popleft()
            if len(self._global) >= self.global_max and self._global_until <= now:
                self._global_until = now + self.global_lock
                self._global.clear()
                log.warning("Вход: %d неверных паролей со всех адресов за %d мин — вход закрыт для всех на %d мин",
                            self.global_max, self.global_window // 60, self.global_lock // 60)
            self._prune(now)
            return max(0.0, st["until"] - now, self._global_until - now)

    def success(self, ip: str) -> None:
        with self._mx:
            self._ips.pop(ip, None)

    def _prune(self, now: float) -> None:
        if len(self._ips) > 10000:                   # не копить память на миллионах адресов
            for ip in [k for k, v in self._ips.items() if v["until"] < now and now - v["seen"] > self.window]:
                del self._ips[ip]


throttle = Throttle()
FAIL_DELAY = 1.0                 # задержка ответа на неверный пароль, секунд


def minutes(sec: float) -> str:
    m = max(1, int(sec // 60) + (1 if sec % 60 else 0))
    if m >= 60:
        h = round(m / 60)
        return f"{h} ч"
    return f"{m} мин"


def login_page(message: str = "", next_path: str = "/") -> bytes:
    """Страница входа (без встроенных скриптов и стилей — проходит политику безопасности)."""
    msg = f'<p class="login-msg" role="alert">{html.escape(message)}</p>' if message else ""
    return f"""<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; manifest-src 'self'; form-action 'self'; base-uri 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<title>Вход — Анализатор БАД</title>
<meta name="theme-color" content="#f2f5f9" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0c1119" media="(prefers-color-scheme: dark)">
<meta name="color-scheme" content="light dark">
<link rel="manifest" href="manifest.webmanifest">
<meta name="apple-mobile-web-app-title" content="Анализ БАД">
<link rel="icon" href="icons/logo.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="icons/apple-touch-icon.png">
<link rel="stylesheet" href="css/palettes.css">
<link rel="stylesheet" href="css/login.css">
<script src="js/theme.js"></script>
</head>
<body>
<main class="login">
  <form class="login-card" method="post" action="login">
    <img src="icons/logo.svg" alt="" width="64" height="64">
    <h1>Анализатор БАД</h1>
    <p class="login-sub">Введите пароль. На этом устройстве его спросят только один раз.</p>
    {msg}
    <label for="password">Пароль</label>
    <input type="password" id="password" name="password" autocomplete="current-password" enterkeyhint="go" required autofocus maxlength="{MAX_PASSWORD}">
    <input type="hidden" name="next" value="{html.escape(next_path)}">
    <button type="submit">Войти</button>
  </form>
</main>
</body>
</html>
""".encode()


def main(argv=None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if args[:1] != ["hash"]:
        print("Использование: python -m bad_checker.web.auth hash < файл-с-паролем", file=sys.stderr)
        return 2
    password = sys.stdin.read().rstrip("\r\n")
    try:
        print(hash_password(password))
    except ValueError as e:
        print(f"Ошибка: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
