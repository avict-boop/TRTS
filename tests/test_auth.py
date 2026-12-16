"""Вход по паролю на своём сервере, защита от перебора и ключ OpenRouter на сервере (без настоящего OpenRouter)."""
import http.client
import json
import subprocess
import sys
import threading
import time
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
    gate = None                                      # threading.Event: «модель» отвечает, только когда он установлен

    def do_POST(self):  # noqa: N802
        body = self.rfile.read(int(self.headers["Content-Length"]))
        FakeOpenRouter.seen.append({"path": self.path, "auth": self.headers.get("Authorization"), "body": json.loads(body)})
        if FakeOpenRouter.gate is not None:
            FakeOpenRouter.gate.wait(20)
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
    FakeOpenRouter.gate = None
    monkeypatch.setattr(aiproxy, "_jobs", {})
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
    assert sent["path"] == "/api/v1/chat/completions" and sent["auth"] == "Bearer sk-or-v1-test-key" and sent["body"] == {**req, "stream": True}
    for bad, code in ((b"not json", 400), (json.dumps({"model": "m"}).encode(), 400),
                      (json.dumps({**req, "stream": True}).encode(), 400)):
        assert call(site, "/api/openrouter/chat/completions", "POST", bad, {"Cookie": cookie})[0] == code


def test_openrouter_proxy_unreachable(site, monkeypatch):
    cookie = cookie_of(login(site, PASSWORD)[1])
    monkeypatch.setenv("OPENROUTER_BASE_URL", "http://127.0.0.1:9/api/v1")
    status, _, body = call(site, "/api/openrouter/chat/completions", "POST",
                           json.dumps({"model": "m", "messages": []}).encode(), {"Cookie": cookie})
    assert status == 502 and "OpenRouter недоступен" in json.loads(body)["error"]["message"]


def _ai_req(tag):
    return json.dumps({"model": "test/model", "messages": [{"role": "user", "content": f"Этикетка {tag}"}]}).encode()


def _poll(site, cookie, job, until=20):
    import time
    end = time.time() + until
    while True:
        status, h, body = call(site, f"/api/openrouter/jobs/{job}", headers={"Cookie": cookie})
        if status != 202 or time.time() > end:
            return status, h, body
        assert json.loads(body)["pending"] is True
        time.sleep(0.05)


def test_openrouter_jobs(site):
    """Запрос к модели — задачей: ответ сразу, затем опрос. Такой же запрос, пока ответ не получен, второй раз не оплачивается."""
    import time
    cookie = cookie_of(login(site, PASSWORD)[1])
    hdr = {"Cookie": cookie, "Content-Type": "application/json"}
    FakeOpenRouter.gate = threading.Event()
    assert call(site, "/api/openrouter/jobs", "POST", _ai_req("A"))[0] == 401                    # без входа — нельзя
    status, h, body = call(site, "/api/openrouter/jobs", "POST", _ai_req("A"), hdr)
    first = json.loads(body)
    assert status == 202 and first["reused"] is False and len(first["job"]) == 32 and h["cache-control"] == "no-store"
    status, h, body = call(site, f"/api/openrouter/jobs/{first['job']}", headers={"Cookie": cookie})
    assert status == 202 and json.loads(body)["pending"] is True                             # модель ещё отвечает
    assert "x-ai-job-timing" not in h
    assert call(site, f"/api/openrouter/jobs/{first['job']}")[0] == 401                       # ответ — тоже только после входа
    # повтор того же запроса (телефон оборвал связь и отправил снова) — та же задача, в OpenRouter не уходит
    status, _, body = call(site, "/api/openrouter/jobs", "POST", _ai_req("A"), hdr)
    assert status == 202 and json.loads(body) == {"job": first["job"], "reused": True}
    time.sleep(0.2)
    assert len(FakeOpenRouter.seen) == 1
    FakeOpenRouter.gate.set()
    status, h, body = _poll(site, cookie, first["job"])
    assert status == 200 and json.loads(body)["choices"][0]["message"]["content"] == "Состав: витамин C"
    assert h["cache-control"] == "no-store" and b"sk-or-v1-test-key" not in body
    # время модели по часам сервера (журнал аудита отделяет его от ожидания свёрнутого приложения)
    t = json.loads(h["x-ai-job-timing"])
    assert set(t) == {"job_started_at", "job_finished_at", "upstream_ms"} and t["upstream_ms"] >= 200
    assert t["job_started_at"].endswith("Z") and t["job_started_at"] < t["job_finished_at"]
    # ответ можно забрать ещё раз (пропал ответ на опрос), а новый такой же запрос после получения — уже новый
    assert _poll(site, cookie, first["job"])[0] == 200
    status, _, body = call(site, "/api/openrouter/jobs", "POST", _ai_req("A"), hdr)
    second = json.loads(body)
    assert status == 202 and second["job"] != first["job"] and second["reused"] is False
    assert _poll(site, cookie, second["job"])[0] == 200 and len(FakeOpenRouter.seen) == 2
    # неизвестная или испорченная задача — 410 с понятной причиной
    for job in ("0" * 32, "../../etc/passwd", "x"):
        status, _, body = call(site, f"/api/openrouter/jobs/{job}", headers={"Cookie": cookie})
        assert status in (404, 410), job
    status, _, body = call(site, "/api/openrouter/jobs/" + "f" * 32, headers={"Cookie": cookie})
    assert status == 410 and "запустите ещё раз" in json.loads(body)["error"]["message"]
    # неверный запрос — ошибка сразу, без задачи
    assert call(site, "/api/openrouter/jobs", "POST", b"not json", hdr)[0] == 400
    assert call(site, "/api/openrouter/jobs", "POST", json.dumps({"model": "m", "messages": [], "stream": True}).encode(), hdr)[0] == 400


def test_undelivered_answer_not_paid_twice(site, monkeypatch):
    # прежний адрес (ждёт ответа сам): посетитель отключился — ответ остаётся у задачи, повтор получает его бесплатно
    s1, out1, j1 = aiproxy.chat_job(_ai_req("B"))
    s2, out2, j2 = aiproxy.chat_job(_ai_req("B"))
    assert s1 == s2 == 200 and out1 == out2 and j1 == j2 and len(FakeOpenRouter.seen) == 1
    aiproxy.delivered(j2)
    assert aiproxy.chat_job(_ai_req("B"))[2] != j1 and len(FakeOpenRouter.seen) == 2
    # ошибку не повторяем из памяти: повтор — новая попытка
    monkeypatch.setenv("OPENROUTER_BASE_URL", "http://127.0.0.1:9/api/v1")
    e1, e2 = aiproxy.chat_job(_ai_req("C")), aiproxy.chat_job(_ai_req("C"))
    assert e1[0] == e2[0] == 502 and e1[2] != e2[2]
    # готовый ответ хранится JOB_TTL, потом — 410
    monkeypatch.setattr(aiproxy, "JOB_TTL", -1)
    assert aiproxy.result(j1)[0] == 410


def test_openrouter_jobs_limit(site, monkeypatch):
    monkeypatch.setattr(aiproxy, "MAX_RUNNING", 1)
    FakeOpenRouter.gate = threading.Event()
    try:
        assert aiproxy.submit(_ai_req("D"))[0] == 202
        status, out, job = aiproxy.submit(_ai_req("E"))
        assert status == 429 and job is None and "одновременных" in json.loads(out)["error"]["message"]
        assert aiproxy.submit(_ai_req("D"))[0] == 202                                        # тот же — присоединяется
    finally:
        FakeOpenRouter.gate.set()


def test_send_to_gone_client():
    # посетитель закрыл страницу, не дождавшись ответа: не ошибка сервера и не трассировка в журнале
    class Gone:
        def write(self, _):
            raise BrokenPipeError(32, "Broken pipe")
    h = Handler.__new__(Handler)
    h.wfile, h.request_version, h.requestline, h.command = Gone(), "HTTP/1.1", "POST /api/openrouter/jobs HTTP/1.1", "POST"
    h.path, h.client_address, h._extra, h._head = "/api/openrouter/chat/completions", ("127.0.0.1", 1), [], False
    assert h._send(200, b"{}", "application/json") is False and h.close_connection is True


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


# ---------- поток из OpenRouter: зависание и обрыв соединения повторяются ----------
class FakeStream(BaseHTTPRequestHandler):
    plan = []                                        # что делать на каждую попытку: ok | stall | reset | error
    seen = []

    def do_POST(self):  # noqa: N802
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        FakeStream.seen.append(body)
        mode = FakeStream.plan.pop(0) if FakeStream.plan else "ok"
        if mode == "reset":
            self.close_connection = True
            self.connection.shutdown(2)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        w = self.wfile.write
        w(b": OPENROUTER PROCESSING\n\n")
        if mode == "stall":
            time.sleep(1.5)                          # тишина дольше STALL — соединение «зависло»
            return
        if mode == "error":
            w(b'data: {"error": {"code": 429, "message": "rate limited"}}\n\n')
            return
        for part in ({"id": "gen-1", "model": "test/model", "provider": "P", "choices": [{"delta": {"role": "assistant", "content": "Состав: "}}]},
                     {"id": "gen-1", "choices": [{"delta": {"content": "витамин C"}, "finish_reason": "stop"}]},
                     {"id": "gen-1", "choices": [], "usage": {"cost": 0.002, "completion_tokens": 5}}):
            w(b"data: " + json.dumps(part, ensure_ascii=False).encode() + b"\n\n")
        w(b"data: [DONE]\n\n")

    def log_message(self, *a):
        pass


@pytest.fixture
def stream_or(monkeypatch):
    monkeypatch.setenv("BAD_PASSWORD_HASH", auth.hash_password(PASSWORD))
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or-v1-test-key")
    fake = ThreadingHTTPServer(("127.0.0.1", 0), FakeStream)
    threading.Thread(target=fake.serve_forever, daemon=True).start()
    monkeypatch.setenv("OPENROUTER_BASE_URL", f"http://127.0.0.1:{fake.server_address[1]}/api/v1")
    monkeypatch.setattr(aiproxy, "_jobs", {})
    monkeypatch.setattr(aiproxy, "STALL", 0.5)
    monkeypatch.setattr(aiproxy, "RETRY_PAUSE", 0)
    FakeStream.plan, FakeStream.seen = [], []
    yield
    fake.shutdown()


def test_openrouter_stream_assembled(stream_or):
    """Ответ берётся потоком, браузер получает обычный цельный ответ: текст, завершение, стоимость, модель."""
    status, out = aiproxy.chat(_ai_req("S1"))
    data = json.loads(out)
    assert status == 200 and data["choices"][0]["message"]["content"] == "Состав: витамин C"
    assert data["choices"][0]["finish_reason"] == "stop" and data["usage"]["cost"] == 0.002
    assert data["model"] == "test/model" and data["provider"] == "P" and data["id"] == "gen-1"
    assert FakeStream.seen[0]["stream"] is True and len(FakeStream.seen) == 1


@pytest.mark.parametrize("plan", [["stall"], ["reset"], ["stall", "reset"]])
def test_openrouter_stream_retry(stream_or, plan):
    """Зависшее (тишина дольше STALL) или оборванное соединение — запрос повторяется и получает ответ."""
    FakeStream.plan = list(plan)
    status, out = aiproxy.chat(_ai_req("S2" + "".join(plan)))
    assert status == 200 and json.loads(out)["choices"][0]["message"]["content"] == "Состав: витамин C"
    assert len(FakeStream.seen) == len(plan) + 1


def test_openrouter_stream_gives_up(stream_or):
    FakeStream.plan = ["stall"] * (aiproxy.RETRIES + 1)
    status, out = aiproxy.chat(_ai_req("S3"))
    assert status == 502 and "попыток: 3" in json.loads(out)["error"]["message"]
    assert len(FakeStream.seen) == aiproxy.RETRIES + 1


def test_openrouter_stream_error_midway(stream_or):
    """Ошибка OpenRouter посреди потока — ошибка с её кодом, без повтора (это не обрыв связи)."""
    FakeStream.plan = ["error"]
    status, out = aiproxy.chat(_ai_req("S4"))
    assert status == 429 and json.loads(out)["error"]["message"] == "rate limited" and len(FakeStream.seen) == 1
