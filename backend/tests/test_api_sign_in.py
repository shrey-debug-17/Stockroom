"""Signing in, passwords, codes and the limits on guessing them."""

import threading
import time
from datetime import timedelta

import pytest

from backend.core import now
from backend.services import auth

from .conftest import Refused


def test_guessing_is_stopped_for_one_account_one_address_and_one_password(server):
    owner = server.join()
    # One account from one address: ten tries.
    guesser = "203.0.113.10"
    for _ in range(10):
        with pytest.raises(Refused, match="don't match"):
            server.person(guesser).call("auth.login", email=owner.email, password="wrong wrong")
    with pytest.raises(Refused, match="Wait 15 minutes") as refused:
        server.person(guesser).call("auth.login", email=owner.email, password=owner.password)
    assert refused.value.status == 429
    # The person themselves, on their own address, isn't locked out by it.
    server.person("203.0.113.11").call("auth.login", email=owner.email, password=owner.password)

    # One password tried on many accounts from one address: stopped too, whoever it is tried on.
    sprayer = "203.0.113.12"
    for n in range(40):
        with pytest.raises(Refused, match="don't match"):
            server.person(sprayer).call("auth.login", email=f"nobody{n}@example.test", password="Welcome@123")
    with pytest.raises(Refused, match="Wait 15 minutes"):
        server.person(sprayer).call("auth.login", email="nobody99@example.test", password="Welcome@123")

    # Many addresses on one account: stopped at a hundred, and the limit runs out by itself.
    limits = auth._limits("login", "target@example.test", "x")
    for _ in range(100):
        auth._count_failure([limits[2]])
    with pytest.raises(Refused, match="Wait 15 minutes"):
        server.person().call("auth.login", email="target@example.test", password="wrong wrong")
    auth._failures[limits[2][0]]["until"] = time.time() - 1
    with pytest.raises(Refused, match="don't match"):
        server.person().call("auth.login", email="target@example.test", password="wrong wrong")


def test_guesses_sent_all_at_once_do_not_slip_past_the_limit(server, together):
    owner = server.join()
    before = auth._MAX_WAITING
    auth._MAX_WAITING = 100
    try:
        results = together(*[lambda: server.person("203.0.113.20").call("auth.login", email=owner.email, password="wrong wrong")] * 30)
    finally:
        auth._MAX_WAITING = before
    # Two are checked at a time, so at most one more than the limit gets through.
    assert sum("don't match" in str(r) for r in results) in (10, 11)
    assert sum("Wait 15 minutes" in str(r) for r in results) in (19, 20)


def test_a_burst_of_sign_ins_cannot_use_up_the_memory(server, together, monkeypatch):
    """Each check of a password takes 32 MB. Only two run at once, a few wait, and the rest are told to try again."""
    running, most, lock = 0, 0, threading.Lock()
    real = auth._derive

    def counted(*args):
        nonlocal running, most
        with lock:
            running += 1
            most = max(most, running)
        time.sleep(0.05)
        try:
            return real(*args)
        finally:
            with lock:
                running -= 1

    monkeypatch.setattr(auth, "_derive", counted)
    results = together(*[lambda n=n: server.person(f"203.0.114.{n}").call("auth.login", email=f"burst{n}@example.test", password="wrong wrong") for n in range(40)])
    assert most == 2
    assert any("Too many people are signing in" in str(r) for r in results)
    assert all(isinstance(r, Refused) and r.status in (401, 429) for r in results)
    assert auth._waiting == 0
    # And the server is fine afterwards.
    owner = server.join()
    server.person().call("auth.login", email=owner.email, password=owner.password)


@pytest.mark.parametrize("password", ["1234567890", "9876543210", "aaaaaaaaaaaa", "Password@123", "password1234", "Welcome@2026", "Stockroom@1", "Ravi@123456", "ravi.shah@1", "Shah Traders 1"])
def test_easy_passwords_are_turned_away(server, password):
    with pytest.raises(Refused, match="too easy|at least 10"):
        server.person().call("auth.register", name="Ravi Shah", email="ravi.shah@example.test", password=password, teamName="Shah Traders", inviteCode="")
    assert server.db.users.find_one({"email": "ravi.shah@example.test"}) is None


def test_changing_a_password_needs_the_old_one_and_signs_out_other_devices(server):
    owner = server.join()
    phone = server.person()
    phone.call("auth.login", email=owner.email, password=owner.password)
    with pytest.raises(Refused, match="current password isn't right"):
        phone.call("auth.changePassword", current="not this one", password="green river stone")
    with pytest.raises(Refused, match="password you have now"):
        phone.call("auth.changePassword", current=owner.password, password=owner.password)
    with pytest.raises(Refused, match="too easy"):
        phone.call("auth.changePassword", current=owner.password, password="0123456789")
    phone.call("auth.changePassword", current=owner.password, password="green river stone")
    assert phone.call("auth.me")  # this device stays signed in
    assert owner.call("auth.me") is None
    with pytest.raises(Refused, match="don't match"):
        server.person().call("auth.login", email=owner.email, password=owner.password)
    server.person().call("auth.login", email=owner.email, password="green river stone")
    events = [e["event"] for e in phone.call("team.signins")["entries"]]
    assert "password_changed" in events
    # Guessing the current password from a phone left unlocked is limited as well.
    for _ in range(9):
        with pytest.raises(Refused, match="isn't right"):
            phone.call("auth.changePassword", current="not this one", password="another green stone")
    with pytest.raises(Refused, match="Wait 15 minutes"):
        phone.call("auth.changePassword", current="green river stone", password="another green stone")


def test_the_owner_makes_a_reset_code_that_works_once(server):
    owner, member = server.team()
    id = next(m["id"] for m in owner.call("auth.account")["members"] if not m["you"])
    code = owner.call("team.resetCode", userId=id)
    stored = server.db.users.find_one({"email": member.email})["reset"]
    assert code not in str(stored) and code.replace("-", "") not in str(stored)
    fresh = "yellow boat harbour"
    for email, typed in ((member.email, "AAAA-BBBB-CCCC"), (owner.email, code), ("nobody@example.test", code), (member.email, "")):
        with pytest.raises(Refused, match="don't match, or the code has expired"):
            server.person().call("auth.resetPassword", email=email, code=typed, password=fresh)
    with pytest.raises(Refused, match="too easy"):
        server.person().call("auth.resetPassword", email=member.email, code=code, password="1234567890")
    # Typed the way people type: lower case, spaces for the dashes.
    device = server.person()
    device.call("auth.resetPassword", email=member.email.upper(), code=code.lower().replace("-", " "), password=fresh)
    assert device.call("auth.me")["role"] == "member"
    assert member.call("auth.me") is None  # signed out everywhere else
    with pytest.raises(Refused, match="expired"):
        server.person().call("auth.resetPassword", email=member.email, code=code, password="purple boat harbour")
    server.person().call("auth.login", email=member.email, password=fresh)
    assert owner.call("team.signins", userId=id)["entries"][1]["event"] == "password_reset"
    texts = [e["text"] for e in owner.call("team.activity")["entries"]]
    assert any(t.startswith("Made a password reset code for") for t in texts)
    assert not any(code in t for t in texts)

    # It runs out after a day, and a blocked person can't use one.
    code = owner.call("team.resetCode", userId=id)
    server.db.users.update_one({"email": member.email}, {"$set": {"reset.expiresAt": now() - timedelta(minutes=1)}})
    with pytest.raises(Refused, match="expired"):
        server.person().call("auth.resetPassword", email=member.email, code=code, password="purple boat harbour")
    code = owner.call("team.resetCode", userId=id)
    owner.call("team.block", userId=id, blocked=True)
    with pytest.raises(Refused):
        server.person().call("auth.resetPassword", email=member.email, code=code, password="purple boat harbour")


def test_a_reset_code_sent_twice_at_once_works_once(server, together):
    owner, member = server.team()
    id = next(m["id"] for m in owner.call("auth.account")["members"] if not m["you"])
    code = owner.call("team.resetCode", userId=id)
    results = together(*[lambda n=n: server.person().call("auth.resetPassword", email=member.email, code=code, password=f"boat harbour stone {n}x") for n in range(4)])
    assert sum(r is None for r in results) == 1


def test_a_blocked_or_removed_person_cannot_come_back_with_the_invite_code(server):
    owner, member = server.team()
    invite = owner.call("auth.account")["inviteCode"]
    id = next(m["id"] for m in owner.call("auth.account")["members"] if not m["you"])
    owner.call("team.block", userId=id, blocked=True)
    assert owner.call("auth.account")["inviteCode"] != invite
    with pytest.raises(Refused, match="doesn't match a team"):
        server.join(invite)
    # Unblocking doesn't need a new one.
    invite = owner.call("auth.account")["inviteCode"]
    owner.call("team.block", userId=id, blocked=False)
    assert owner.call("auth.account")["inviteCode"] == invite
    member.call("auth.login", email=member.email, password=member.password)
    owner.call("team.remove", userId=id)
    with pytest.raises(Refused, match="doesn't match a team"):
        server.join(invite)
    assert member.call("auth.me") is None


def test_an_invite_code_stops_working_after_a_week(server):
    owner = server.join()
    account = owner.call("auth.account")
    team = server.db.users.find_one({"email": owner.email})["teamId"]
    assert account["inviteExpires"] > now().isoformat()
    server.db.teams.update_one({"_id": team}, {"$set": {"inviteExpiresAt": now() - timedelta(minutes=1)}})
    with pytest.raises(Refused, match="has expired"):
        server.join(account["inviteCode"])
    owner.call("auth.replaceInviteCode")
    server.join(owner.call("auth.account")["inviteCode"])
    # A code from before codes expired gets one more week.
    server.db.teams.update_one({"_id": team}, {"$unset": {"inviteExpiresAt": ""}})
    server.join(owner.call("auth.account")["inviteCode"])
    auth.date_old_invites(server.db)
    assert server.db.teams.find_one({"_id": team})["inviteExpiresAt"] > now() + timedelta(days=6)


def test_sessions_end_and_cannot_be_forged(server):
    owner = server.join()
    name, token = owner.cookie.split("=")
    assert name == "stockroom_session" and len(token) >= 43
    assert server.db.sessions.find_one({"_id": token}) is None  # only its fingerprint is stored
    stored = server.db.sessions.find_one({"_id": auth.token_id(token)})
    thief = server.person()
    thief.cookie = f"stockroom_session={stored['_id']}"  # a stolen database doesn't open a session
    assert thief.call("auth.me") is None
    server.db.sessions.update_one({"_id": stored["_id"]}, {"$set": {"expiresAt": now() - timedelta(seconds=1)}})
    assert owner.call("auth.me") is None
    # Each sign-in gets a new one, and signing out ends it for good.
    a, b = server.person(), server.person()
    for p in (a, b):
        p.call("auth.login", email=owner.email, password=owner.password)
    assert a.cookie != b.cookie
    kept = a.cookie
    a.call("auth.logout")
    a.cookie = kept
    assert a.call("auth.me") is None and b.call("auth.me")


def test_the_cookie_and_every_answer_carry_their_protections(server):
    p = server.person()
    owner = server.join()
    response = p.send("POST", "/api/rpc/auth.login", json={"email": owner.email, "password": owner.password})
    cookie = response.headers["set-cookie"]
    assert "HttpOnly" in cookie and "SameSite=Lax" in cookie and "Path=/" in cookie
    for path in ("/api/health", "/api/rpc/auth.me", "/api/nothing-here", "/api/files/x"):
        headers = p.send("GET", path).headers
        assert headers["x-content-type-options"] == "nosniff"
        assert headers["x-frame-options"] == "SAMEORIGIN" and "frame-ancestors 'none'" in headers["content-security-policy"] or "sandbox" in headers["content-security-policy"]
        assert "camera=(self)" in headers["permissions-policy"]
        assert headers["strict-transport-security"].startswith("max-age=31536000")
        assert headers["referrer-policy"] == "no-referrer"
        assert "no-store" in headers["cache-control"]
        assert "script-src 'self' 'wasm-unsafe-eval'" in headers["content-security-policy"]
    assert "Secure" not in cookie  # this test server is plain http; the next test checks the real setting


def test_production_settings_are_the_safe_ones(monkeypatch):
    from backend.env import load_env

    for name in ("COOKIE_SECURE", "TRUST_PROXY", "NODE_ENV", "APP_ORIGIN", "PORT", "RENDER"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.setenv("MONGODB_URI", "mongodb+srv://user:very-secret@example.test/")
    env = load_env()
    assert env.production and env.cookie_secure and env.trust_proxy == 1 and env.ip_header is None
    monkeypatch.setenv("RENDER", "true")
    assert load_env().ip_header == "cf-connecting-ip"
    # A wrong setting is named, and its value never printed.
    monkeypatch.setenv("MONGODB_URI", "postgres://user:very-secret@example.test/")
    monkeypatch.setenv("SIGNUP_CODE", "short")
    with pytest.raises(RuntimeError) as error:
        load_env()
    assert "MONGODB_URI" in str(error.value) and "SIGNUP_CODE" in str(error.value)
    assert "very-secret" not in str(error.value) and "short" not in str(error.value)


@pytest.mark.parametrize(
    "origin, allowed",
    [("https://evil.example", False), ("http://testserver.evil.example", False), ("null", False), ("http://testserver:81", False), ("http://testserver", True), (None, True)],
)
def test_other_sites_cannot_send_changes(server, origin, allowed):
    owner = server.join()
    headers = {"origin": origin} if origin else {}
    status = owner.send("POST", "/api/rpc/receiving.createBatch", json={"name": "x", "invoiceId": None}, headers=headers).status_code
    assert status == (200 if allowed else 403)
    assert owner.send("POST", "/api/files", content=b"\x89PNG\r\n\x1a\n1234", headers=headers).status_code == (201 if allowed else 403)


def test_the_visitors_address_cannot_be_made_up(server):
    from starlette.requests import Request

    from backend.app import client_ip

    def ip(headers: dict, trust: int, header: str | None = None) -> str:
        return client_ip(Request({"type": "http", "headers": [(k.encode(), v.encode()) for k, v in headers.items()], "client": ("10.0.0.9", 1)}), trust, header)

    # On Render, Cloudflare writes the address, and what the visitor put in front is ignored.
    render = {"cf-connecting-ip": "203.0.113.7", "x-forwarded-for": "1.1.1.1, 203.0.113.7, 172.68.1.1, 10.20.1.1"}
    assert ip(render, 1, "cf-connecting-ip") == "203.0.113.7"
    assert ip({"cf-connecting-ip": "2001:db8::7"}, 1, "cf-connecting-ip") == "2001:db8::7"
    assert ip({"cf-connecting-ip": "<script>", "x-forwarded-for": "203.0.113.8"}, 1, "cf-connecting-ip") == "203.0.113.8"
    # Without that header set up, it isn't believed.
    assert ip({"cf-connecting-ip": "1.1.1.1", "x-forwarded-for": "9.9.9.9, 203.0.113.8"}, 1) == "203.0.113.8"
    assert ip({"x-forwarded-for": "9.9.9.9"}, 0) == "10.0.0.9"
    assert ip({"x-forwarded-for": "not an address"}, 1) == "10.0.0.9"
    assert ip({}, 1) == "10.0.0.9"
