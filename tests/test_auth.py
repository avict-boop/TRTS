"""Вход по паролю на своём сервере, защита от перебора и ключ OpenRouter на сервере (без настоящего OpenRouter)."""
import http.client
import json
import subprocess
import sys
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from bad_checker.web import aiproxy, auth
from bad_checker.web.server import Handler

PASSWORD = "верный пароль 1"


# ---------- хеш пароля и подпись входа ----------
def test_hash_and_verify():
    h = auth.hash_password(PASSWORD)
    assert h.startswith("scrypt:") and "$" not in h and PASSWORD not in h
    assert auth.verify_password(PASSWORD, h)
    assert not auth.verify_password(PASSWORD + "x", h)
    assert not auth.verify_password("", h)
    assert not auth.verify_password(PASSWORD, "мусор") and not auth.verify_password(PASSWORD, "")
    assert auth.hash_password(PASSWORD) != h                                  # соль каждый раз новая
    with pytest.raises(ValueError):
        auth.hash_password("короткий"[:7])


def test_hash_cli():
    r = subprocess.run([sys.executable, "-m", "bad_checker.web.auth", "hash"], input=PASSWORD + "\n",
                       capture_output=True, text=True, check=True)
    assert auth.verify_password(PASSWORD, r.stdout.strip()) and PASSWORD not in r.stdout + r.stderr


def test_tokens(monkeypatch):
    monkeypatch.setenv("BAD_PASSWORD_HASH", auth.hash_password(PASSWORD))
    t = auth.make_token(now=1_000_000)
    assert auth.check_token(t, now=1_000_100) == 1_000_000
    assert auth.check_token(t, now=1_000_000 + auth.SESSION_TTL + 1) is None    # истёк
    assert auth.check_token(t[:-2] + ("AA" if t[-2:] != "AA" else "BB"), now=1_000_100) is None   # подделка подписи
    ver, issued, nonce, sig = t.split(".")
    assert auth.check_token(f"{ver}.{int(issued) + 10**6}.{nonce}.{sig}", now=1_000_100) is None  # подделка времени
    assert auth.check_token("", now=1) is None and auth.check_token("a.b.c", now=1) is None
    # новый пароль — все прежние входы недействительны
    monkeypatch.setenv("BAD_PASSWORD_HASH", auth.hash_password(PASSWORD + "2"))
    assert auth.check_token(t, now=1_000_100) is None


def test_cookie_parsing():
    assert auth.token_from_cookies("a=1; bad_session=v1.2.3.4; b=2") == "v1.2.3.4"
    assert auth.token_from_cookies(None) == "" and auth.token_from_cookies("x=1") == ""
    c = auth.cookie_header("tok", secure=True)
    assert "HttpOnly" in c and "SameSite=Lax" in c and "Secure" in c and f"Max-Age={auth.SESSION_TTL}" in c
    assert "Secure" not in auth.cookie_header("tok", secure=False)


# ---------- защита от перебора ----------
def test_throttle_per_ip_and_escalation():
    t = auth.Throttle(per_ip=3, window=60, lock=100, max_lock=250)
    now = 1000.0
    assert t.failure("1.1.1.1", now) == 0 and t.failure("1.1.1.1", now + 1) == 0
    assert t.failure("1.1.1.1", now + 2) == pytest.approx(100)                 # третья ошибка — блокировка
    assert t.wait("1.1.1.1", now + 50) == pytest.approx(52) and t.wait("2.2.2.2", now + 50) == 0
    assert t.wait("1.1.1.1", now + 103) == 0
    for i in range(3):
        locked = t.failure("1.1.1.1", now + 110 + i)
    assert locked == pytest.approx(200)                                        # следующая — вдвое дольше
    for i in range(3):
        locked = t.failure("1.1.1.1", now + 400 + i)
    assert locked == pytest.approx(250)                                        # но не дольше max_lock
    t.success("1.1.1.1")
    assert t.wait("1.1.1.1", now + 405) == 0


def test_throttle_window_and_global():
    t = auth.Throttle(per_ip=3, window=60, global_max=5, global_window=60, global_lock=30)
    assert t.failure("a", 0) == 0 and t.failure("a", 100) == 0 and t.failure("a", 200) == 0   # редкие ошибки не копятся
    t2 = auth.Throttle(per_ip=10, global_max=5, global_window=60, global_lock=30)
    for i in range(4):
        assert t2.failure(f"10.0.0.{i}", i) == 0
    assert t2.failure("10.0.0.9", 5) == pytest.approx(30)                      # много адресов — вход закрыт для всех
    assert t2.wait("10.0.0.200", 10) == pytest.approx(25)


# ---------- сервер: вход, страница, API ----------
class FakeOpenRouter(BaseHTTPRequestHandler):
    seen = []

    def do_POST(self):  # noqa: N802
        body = self.rfile.read(int(self.headers["Content-Length"]))
        FakeOpenRouter.seen.append({"path": self.path, "auth": self.headers.get("Authorization"), "body": json.loads(body)})
        out = json.dumps({"model": "test/model", "choices": [{"message": {"content": "Состав: витамин C"}}], "usage": {"cost": 0.001}}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def log_message(self, *a):
        pass


@pytest.fixture
def site(monkeypatch, tmp_path):
    monkeypatch.setenv("BAD_PASSWORD_HASH", auth.hash_password(PASSWORD))
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or-v1-test-key")
    monkeypatch.setenv("BAD_SYNC_DIR", str(tmp_path / "sync"))
    monkeypatch.setattr(auth, "throttle", auth.Throttle())
    monkeypatch.setattr(auth, "FAIL_DELAY", 0)
    fake = ThreadingHTTPServer(("127.0.0.1", 0), FakeOpenRouter)
    monkeypatch.setenv("OPENROUTER_BASE_URL", f"http://127.0.0.1:{fake.server_address[1]}/api/v1")
    FakeOpenRouter.seen = []
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    for s in (srv, fake):
        threading.Thread(target=s.serve_forever, daemon=True).start()
    yield srv.server_address[1]
    srv.shutdown()
    fake.shutdown()


def call(port, path, method="GET", body=None, headers=None):
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    c.request(method, path, body=body, headers=headers or {})
    r = c.getresponse()
    data = r.read()
    c.close()
    return r.status, dict((k.lower(), v) for k, v in r.getheaders()) | {"set-cookie-all": r.headers.get_all("Set-Cookie") or []}, data


def login(port, password, nxt="/", headers=None):
    form = urllib.parse.urlencode({"password": password, "next": nxt})
    return call(port, "/login", "POST", form, {"Content-Type": "application/x-www-form-urlencoded", **(headers or {})})


def cookie_of(headers):
    return next(c.split(";")[0] for c in headers["set-cookie-all"] if c.startswith(auth.COOKIE + "="))


def test_site_closed_without_login(site):
    status, h, body = call(site, "/")
    assert status == 401 and b'action="login"' in body and h["cache-control"] == "no-store"
    assert h["x-frame-options"] == "DENY" and "frame-ancestors 'none'" in h["content-security-policy"]
    assert "text/html" in h["content-type"] and b"<script>" not in body                        # без встроенных скриптов (CSP)
    # с этой страницы сайт добавляют на экран «Домой»: имя под значком — как в манифесте, не «Вход — …»
    assert 'name="apple-mobile-web-app-title" content="Анализ БАД"'.encode() in body and b'rel="apple-touch-icon"' in body
    assert call(site, "/index.html")[0] == 401
    status, _, body = call(site, "/api/registry?q=1")
    assert status == 401 and json.loads(body)["login"] is True
    for path in ("/js/app.js", "/data/rules.json", "/api/update", "/api/sync/abc"):
        assert call(site, path)[0] == 401, path
    status, _, body = call(site, "/api/analyze", "POST", b"{}", {"Content-Type": "application/json"})
    assert status == 401
    # страница входа, её оформление и всё для установки на экран «Домой» — без пароля
    for path in ("/login", "/manifest.webmanifest", "/css/palettes.css", "/css/login.css", "/js/theme.js",
                 "/icons/logo.svg", "/icons/apple-touch-icon.png", "/sw.js"):
        assert call(site, path)[0] == 200, path
    # открытый префикс /icons/ не открывает остальные файлы обходными путями
    for path in ("/icons/../index.html", "/icons/../js/app.js", "/icons/./../sw.js", "/icons/..\\index.html", "/sw.js/../index.html"):
        assert call(site, path)[0] in (401, 404), path
    health = json.loads(call(site, "/api/health")[2])
    assert health["auth"] == {"enabled": True, "logged_in": False} and health["openrouter"]["available"] is True
    assert "sk-or-v1-test-key" not in json.dumps(health)


def test_login_flow(site):
    status, h, body = login(site, "неверный")
    assert status == 401 and "Неверный пароль".encode() in body and not h["set-cookie-all"]
    status, h, _ = login(site, PASSWORD, "/index.html?a=1#history")
    assert status == 303 and h["location"] == "/index.html?a=1#history"
    cookie = cookie_of(h)
    assert "HttpOnly" in h["set-cookie-all"][0] and "Secure" not in h["set-cookie-all"][0]   # без https — без Secure
    status, h, body = call(site, "/", headers={"Cookie": cookie})
    assert status == 200 and b'id="main"' in body and not h["set-cookie-all"]                # свежий вход не продлевается
    assert call(site, "/js/app.js", headers={"Cookie": cookie})[0] == 200
    assert call(site, "/login", headers={"Cookie": cookie})[0] == 303                         # уже вошли — сразу в программу
    health = json.loads(call(site, "/api/health", headers={"Cookie": cookie})[2])
    assert health["auth"] == {"enabled": True, "logged_in": True}
    assert call(site, "/", headers={"Cookie": cookie + "x"})[0] == 401                       # испорченная кука
    # выход: кука стирается
    status, h, _ = call(site, "/api/logout", "POST", b"", {"Cookie": cookie})
    assert status == 200 and any("Max-Age=0" in c for c in h["set-cookie-all"])


def test_login_redirect_only_to_own_site(site):
    for bad in ("https://evil.example/", "//evil.example/", "/\\evil.example", "javascript:alert(1)",
                "/\r\nSet-Cookie: x=1", "/\x00", "/" + "a" * 600):
        status, h, _ = login(site, PASSWORD, bad)
        assert status == 303 and h["location"] == "/", bad


def test_login_behind_https_proxy(site):
    # Caddy на этом же сервере: адрес посетителя — из X-Forwarded-For, кука — только по https (Secure)
    status, h, _ = login(site, PASSWORD, headers={"X-Forwarded-Proto": "https", "X-Forwarded-For": "203.0.113.7"})
    assert status == 303 and "Secure" in h["set-cookie-all"][0]


def test_session_renewal(site, monkeypatch):
    old = auth.make_token(now=__import__("time").time() - auth.RENEW_AFTER - 10)
    status, h, _ = call(site, "/", headers={"Cookie": f"{auth.COOKIE}={old}"})
    assert status == 200 and h["set-cookie-all"] and cookie_of(h) != f"{auth.COOKIE}={old}"


def test_brute_force_lockout(site):
    ip = {"X-Forwarded-For": "198.51.100.1"}
    for i in range(4):
        status, _, body = login(site, f"неверный {i}", headers=ip)
        assert status == 401
    status, h, body = login(site, "неверный 5", headers=ip)
    assert status == 429 and "Слишком много попыток".encode() in body and int(h["retry-after"]) > 800
    # заблокированный адрес не может войти даже с верным паролем; другой адрес — может
    status, _, body = login(site, PASSWORD, headers=ip)
    assert status == 429 and "Попробуйте через".encode() in body
    assert login(site, PASSWORD, headers={"X-Forwarded-For": "198.51.100.2"})[0] == 303


def test_forwarded_for_last_hop(site):
    # за своим прокси (подключение с 127.0.0.1) адрес посетителя — последний в X-Forwarded-For (его ставит прокси),
    # а не первый, который посетитель может подставить сам: смена подставного адреса не обходит блокировку
    for i in range(5):
        login(site, "неверный", headers={"X-Forwarded-For": f"10.9.9.{i}, 192.0.2.50"})
    assert login(site, PASSWORD, headers={"X-Forwarded-For": "10.9.9.77, 192.0.2.50"})[0] == 429


def test_cross_site_post_refused(site):
    status, h, _ = login(site, PASSWORD)
    cookie = cookie_of(h)
    status, _, body = call(site, "/api/update", "POST", b"", {"Cookie": cookie, "Origin": "https://evil.example", "Host": f"127.0.0.1:{site}"})
    assert status == 403
    status, _, _ = login(site, PASSWORD, headers={"Origin": "https://evil.example", "Host": f"127.0.0.1:{site}"})
    assert status == 403
    status, _, _ = login(site, PASSWORD, headers={"Origin": f"http://127.0.0.1:{site}", "Host": f"127.0.0.1:{site}"})
    assert status == 303


def test_openrouter_proxy(site):
    cookie = cookie_of(login(site, PASSWORD)[1])
    req = {"model": "test/model", "temperature": 0, "messages": [{"role": "user", "content": "Привет"}]}
    status, _, _ = call(site, "/api/openrouter/chat/completions", "POST", json.dumps(req).encode())
    assert status == 401 and not FakeOpenRouter.seen                                         # без входа ключом не воспользоваться
    status, h, body = call(site, "/api/openrouter/chat/completions", "POST", json.dumps(req).encode(),
                           {"Cookie": cookie, "Content-Type": "application/json"})
    assert status == 200 and json.loads(body)["choices"][0]["message"]["content"] == "Состав: витамин C"
    assert h["cache-control"] == "no-store" and b"sk-or-v1-test-key" not in body
    sent = FakeOpenRouter.seen[-1]
    assert sent["path"] == "/api/v1/chat/completions" and sent["auth"] == "Bearer sk-or-v1-test-key" and sent["body"] == req
    for bad, code in ((b"not json", 400), (json.dumps({"model": "m"}).encode(), 400),
                      (json.dumps({**req, "stream": True}).encode(), 400)):
        assert call(site, "/api/openrouter/chat/completions", "POST", bad, {"Cookie": cookie})[0] == code


def test_openrouter_proxy_unreachable(site, monkeypatch):
    cookie = cookie_of(login(site, PASSWORD)[1])
    monkeypatch.setenv("OPENROUTER_BASE_URL", "http://127.0.0.1:9/api/v1")
    status, _, body = call(site, "/api/openrouter/chat/completions", "POST",
                           json.dumps({"model": "m", "messages": []}).encode(), {"Cookie": cookie})
    assert status == 502 and "OpenRouter недоступен" in json.loads(body)["error"]["message"]


def test_proxy_needs_login_enabled(monkeypatch):
    # ключ без пароля на сайте — прокси выключен: иначе ключом пользовался бы любой посетитель
    monkeypatch.delenv("BAD_PASSWORD_HASH", raising=False)
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or-v1-x")
    monkeypatch.delenv("BAD_OPENROUTER_PUBLIC", raising=False)
    assert not auth.enabled() and not aiproxy.available()
    assert aiproxy.chat(b"{}")[0] == 404
    monkeypatch.setenv("BAD_OPENROUTER_PUBLIC", "1")
    assert aiproxy.available()
    monkeypatch.delenv("OPENROUTER_API_KEY")
    assert not aiproxy.available()


def test_site_open_without_password(monkeypatch):
    monkeypatch.delenv("BAD_PASSWORD_HASH", raising=False)
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        port = srv.server_address[1]
        assert call(port, "/")[0] == 200
        assert json.loads(call(port, "/api/health")[2])["auth"] == {"enabled": False, "logged_in": False}
        assert call(port, "/login")[0] == 303
    finally:
        srv.shutdown()
