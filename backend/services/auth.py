"""Accounts, teams and sign-in sessions."""

import base64
import hashlib
import hmac
import secrets
import threading
import time
import unicodedata
from contextlib import contextmanager
from datetime import timedelta

from bson import ObjectId

from ..core import Actor, AppError, conflict, invalid, iso, not_found, now, stamp
from ..db import is_duplicate_key
from ..rules.js import re
from . import audit
from .stock import STOCK_VERSION

SESSION_DAYS = 30
INVITE_DAYS = 7
"""An invite code stops working after this long, so one passed around by mistake isn't a way in for good."""
RESET_HOURS = 24

# The same settings as the TypeScript version, so existing passwords keep working.
_SCRYPT = {"n": 2**15, "r": 8, "p": 1, "maxmem": 64 * 1024 * 1024, "dklen": 32}


def _derive(password: str, salt: bytes) -> bytes:
    return hashlib.scrypt(unicodedata.normalize("NFKC", password).encode(), salt=salt, **_SCRYPT)


# Checking one password takes 32 MB of memory on purpose, to make guessing slow. Only a few are
# checked at once and only a few wait, so a burst of sign-ins can't use up a small server.
_AT_ONCE = threading.BoundedSemaphore(2)
_MAX_WAITING = 10
_waiting = 0
_BUSY = "Too many people are signing in at once. Try again in a few seconds."


@contextmanager
def _hashing():
    global _waiting
    with _lock:
        if _waiting >= _MAX_WAITING:
            raise AppError("TOO_MANY_REQUESTS", _BUSY)
        _waiting += 1
    try:
        if not _AT_ONCE.acquire(timeout=30):
            raise AppError("TOO_MANY_REQUESTS", _BUSY)
        try:
            yield
        finally:
            _AT_ONCE.release()
    finally:
        with _lock:
            _waiting -= 1


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    return f"scrypt${base64.b64encode(salt).decode()}${base64.b64encode(_derive(password, salt)).decode()}"


def _password_matches(password: str, stored: str) -> bool:
    _, salt, key = stored.split("$")
    return hmac.compare_digest(_derive(password, base64.b64decode(salt)), base64.b64decode(key))


# Compared against when the email is unknown, so timing does not reveal who has an account.
_DECOY = hash_password(secrets.token_hex(16))


def token_id(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _spoken_code(length: int) -> str:
    """No 0/O or 1/I/L: these codes get read out loud across a warehouse."""
    alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
    return "".join(secrets.choice(alphabet) for _ in range(length))


def _plain_code(typed: str) -> str:
    return "".join(ch for ch in typed.upper() if ch.isascii() and ch.isalnum())


def _new_invite() -> dict:
    return {"inviteCode": _spoken_code(10), "inviteExpiresAt": now() + timedelta(days=INVITE_DAYS)}


def date_old_invites(db) -> None:
    """Invite codes made before codes expired work for one more week, counted from the first start of this version."""
    db.teams.update_many({"inviteExpiresAt": {"$exists": False}}, {"$set": {"inviteExpiresAt": now() + timedelta(days=INVITE_DAYS)}})


def _start_session(db, user_id: ObjectId) -> str:
    token = secrets.token_urlsafe(32)
    db.sessions.insert_one({"_id": token_id(token), "userId": user_id, "expiresAt": now() + timedelta(days=SESSION_DAYS)})
    return token


def _to_actor(u: dict) -> Actor:
    return Actor(user_id=u["_id"], team_id=u["teamId"], name=u["name"], role=u["role"])


def _email_taken() -> AppError:
    return conflict("An account with this email already exists. Sign in instead.")


# Slows down guessing. Kept in memory, so it is per server process.
_failures: dict[str, dict] = {}
_lock = threading.Lock()
_WINDOW = 15 * 60


def _limits(kind: str, email: str, ip: str) -> list[tuple[str, int]]:
    """
    How many wrong tries are allowed in 15 minutes: for one account from one address, for
    everything from one address (one password tried on many accounts), and for one account from
    anywhere (many addresses trying one account). A whole warehouse can share one address, so
    that limit is higher.
    """
    return [(f"{kind}|{email}|{ip}", 10), (f"address|{ip}", 40), (f"{kind}|{email}", 100)]


def _refuse_if_locked(limits: list[tuple[str, int]], message: str) -> None:
    t = time.time()
    for key, most in limits:
        past = _failures.get(key)
        if past and past["until"] > t and past["count"] >= most:
            raise AppError("TOO_MANY_REQUESTS", message)


def _count_failure(limits: list[tuple[str, int]]) -> None:
    t = time.time()
    with _lock:
        if len(_failures) > 10_000:
            for k in [k for k, f in _failures.items() if f["until"] < t]:
                del _failures[k]
        for key, _ in limits:
            past = _failures.get(key)
            if past and past["until"] > t:
                past["count"] += 1
            else:
                _failures[key] = {"count": 1, "until": t + _WINDOW}


_EASY = {"password", "passw0rd", "qwerty", "qwertyuiop", "asdfghjkl", "welcome", "admin", "administrator", "iloveyou", "letmein", "stockroom", "warehouse", "abcdefghij", "changeme", "india", "krishna", "jaishreeram", "jaimatadi", "testing", "test", "user"}


def _refuse_easy(password: str, *about: str) -> None:
    """
    Turns away the passwords guessed first: numbers alone (often a phone number), a common word, or
    the person's own name, email or team, with digits and symbols around it ("Ravi@12345").
    """
    plain = re.sub(r"[^a-z0-9]", "", unicodedata.normalize("NFKC", password).lower())
    core = plain.strip("0123456789")
    own = {re.sub(r"[^a-z]", "", w) for text in about for w in [text.lower(), *re.split(r"[^a-z]+", text.lower())]}
    if password.isascii() and (plain.isdigit() or len(set(plain)) < 4 or core in _EASY or (len(core) >= 3 and core in own)):
        raise invalid("That password is too easy to guess. Use three or four unrelated words, or a longer mix of letters and numbers.")


def _same_text(a: str, b: str) -> bool:
    return hmac.compare_digest(hashlib.sha256(a.encode()).digest(), hashlib.sha256(b.encode()).digest())


def register(db, data: dict, required_code: str | None, ip: str, agent: str = "") -> str:
    """data: {name, email, password, teamName, inviteCode, signupCode}. Returns a session token."""
    from .receiving import ensure_sample

    # Per address, so someone guessing codes can't lock everyone else out of signing up.
    guesses = [(f"signup|{ip}", 10)]
    _refuse_if_locked(guesses, "Too many wrong codes. Wait 15 minutes, then try again.")
    code = _plain_code(data["inviteCode"])
    joining = db.teams.find_one({"inviteCode": code}) if code else None
    if code and not joining:
        _count_failure(guesses)
        raise invalid("That invite code doesn't match a team. Check it with the person who sent it.")
    if joining and joining.get("inviteExpiresAt") and joining["inviteExpiresAt"] < now():
        raise invalid("That invite code has expired. Ask your team owner for a new one, from the Team page.")
    if not joining and required_code and not _same_text(data["signupCode"], required_code):
        _count_failure(guesses)
        raise invalid("That setup code isn't right. It was chosen by whoever set up this Stockroom.")
    _refuse_easy(data["password"], data["name"], data["email"].split("@")[0], joining["name"] if joining else data["teamName"])
    with _hashing():
        password_hash = hash_password(data["password"])

    user = {
        "_id": ObjectId(),
        "teamId": joining["_id"] if joining else ObjectId(),
        "role": "member" if joining else "owner",
        "name": data["name"],
        "email": data["email"],
        "passwordHash": password_hash,
        "createdAt": now(),
    }
    if not joining:
        if db.users.find_one({"email": data["email"]}, {"_id": 1}):
            raise _email_taken()
        # Built with today's rules from its first receipt, so the server has nothing to bring up to date when it next starts.
        up_to_date = {"stockVersion": STOCK_VERSION, "dispatchSince": now()}
        db.teams.insert_one({"_id": user["teamId"], "name": data["teamName"] or f"{data['name']}'s team", **_new_invite(), **up_to_date, "createdAt": now()})
    try:
        db.users.insert_one(user)
    except Exception as error:
        if not joining:
            db.teams.delete_one({"_id": user["teamId"]})
        if is_duplicate_key(error):
            raise _email_taken() from error
        raise
    ensure_sample(db, user["teamId"])
    db.users.update_one({"_id": user["_id"]}, {"$set": {"lastSignInAt": now()}})
    audit.sign_in_event(db, user, "joined", ip, agent)
    return _start_session(db, user["_id"])


def login(db, data: dict, ip: str, agent: str = "") -> str:
    """data: {email, password}. Returns a session token."""
    from .receiving import ensure_sample

    limits = _limits("login", data["email"], ip)
    locked = "Too many wrong passwords. Wait 15 minutes, then try again."
    _refuse_if_locked(limits, locked)
    user = db.users.find_one({"email": data["email"]})
    with _hashing():
        # Again, now that it's this one's turn: guesses sent all at once can't slip past together.
        _refuse_if_locked(limits, locked)
        ok = _password_matches(data["password"], user["passwordHash"] if user else _DECOY)
        if not user or not ok:
            _count_failure(limits)
    if not user or not ok:
        if user:
            audit.sign_in_event(db, user, "wrong_password", ip, agent)
        raise AppError("UNAUTHORIZED", "That email and password don't match.")
    _failures.pop(limits[0][0], None)
    if user.get("blocked"):
        audit.sign_in_event(db, user, "blocked", ip, agent)
        raise AppError("FORBIDDEN", "This account is blocked. Ask your team owner.")
    ensure_sample(db, user["teamId"])
    db.users.update_one({"_id": user["_id"]}, {"$set": {"lastSignInAt": now()}})
    audit.sign_in_event(db, user, "signed_in", ip, agent)
    return _start_session(db, user["_id"])


def actor_from_token(db, token: str | None) -> Actor | None:
    if not token:
        return None
    session = db.sessions.find_one({"_id": token_id(token), "expiresAt": {"$gt": now()}})
    user = db.users.find_one({"_id": session["userId"]}) if session else None
    return _to_actor(user) if user and not user.get("blocked") else None


def logout(db, token: str | None, ip: str = "", agent: str = "") -> None:
    if token:
        session = db.sessions.find_one_and_delete({"_id": token_id(token)})
        user = db.users.find_one({"_id": session["userId"]}) if session else None
        if user:
            audit.sign_in_event(db, user, "signed_out", ip, agent)


# --------------------------------------------------------------- passwords


def change_password(db, actor: Actor, token: str | None, current: str, password: str, ip: str = "", agent: str = "") -> None:
    """Needs the current password. Signs the person out of every other device."""
    user = db.users.find_one({"_id": actor.user_id})
    limits = [(f"change|{actor.user_id}", 10)]
    locked = "Too many wrong passwords. Wait 15 minutes, then try again."
    _refuse_if_locked(limits, locked)
    with _hashing():
        _refuse_if_locked(limits, locked)
        if not _password_matches(current, user["passwordHash"]):
            _count_failure(limits)
            raise invalid("Your current password isn't right.")
    if current == password:
        raise invalid("That's the password you have now. Choose a new one.")
    _save_password(db, user, password)
    db.sessions.delete_many({"userId": user["_id"], "_id": {"$ne": token_id(token or "")}})
    audit.sign_in_event(db, user, "password_changed", ip, agent)


def _save_password(db, user: dict, password: str) -> None:
    team = db.teams.find_one({"_id": user["teamId"]}, {"name": 1})
    _refuse_easy(password, user["name"], user["email"].split("@")[0], (team or {}).get("name", ""))
    with _hashing():
        password_hash = hash_password(password)
    # Only the password just checked is replaced, so a reset code sent twice at once works once.
    changed = db.users.update_one({"_id": user["_id"], "passwordHash": user["passwordHash"]}, {"$set": {"passwordHash": password_hash}, "$unset": {"reset": ""}})
    if changed.matched_count == 0:
        raise conflict("This password was changed a moment ago. Sign in with the new one.")


def make_reset_code(db, user_id: ObjectId, by: dict) -> str:
    """
    A code to set a new password with, for someone who forgot theirs. Shown once; only its hash is
    kept. It works once, for a day, and only with that person's email.
    """
    code = _spoken_code(12)
    db.users.update_one({"_id": user_id}, {"$set": {"reset": {"hash": token_id(code), "expiresAt": now() + timedelta(hours=RESET_HOURS), "by": by}}})
    return "-".join(code[i : i + 4] for i in range(0, 12, 4))


def reset_code_for(db, actor: Actor, user_id: ObjectId) -> str:
    """For the owner, to give to a team member who forgot their password. The owner never sees a password."""
    _member(db, actor, user_id)
    return make_reset_code(db, user_id, stamp(actor))


def reset_password(db, data: dict, ip: str, agent: str = "") -> str:
    """data: {email, code, password}. Sets the new password, signs out every device, and returns a session token for this one."""
    limits = _limits("reset", data["email"], ip)
    _refuse_if_locked(limits, "Too many wrong codes. Wait 15 minutes, then try again.")
    user = db.users.find_one({"email": data["email"]})
    reset = (user or {}).get("reset")
    right = _same_text(token_id(_plain_code(data["code"])), reset["hash"] if reset else "")
    if not user or not reset or not right or reset["expiresAt"] < now():
        _count_failure(limits)
        raise invalid("That email and reset code don't match, or the code has expired. Ask your team owner for a new one.")
    if user.get("blocked"):
        raise AppError("FORBIDDEN", "This account is blocked. Ask your team owner.")
    _save_password(db, user, data["password"])
    db.sessions.delete_many({"userId": user["_id"]})
    _failures.pop(f"login|{data['email']}|{ip}", None)
    db.users.update_one({"_id": user["_id"]}, {"$set": {"lastSignInAt": now()}})
    audit.sign_in_event(db, user, "password_reset", ip, agent)
    return _start_session(db, user["_id"])


# -------------------------------------------------------------------- team


def account(db, actor: Actor) -> dict:
    from .intake import intake_view

    team = db.teams.find_one({"_id": actor.team_id})
    user = db.users.find_one({"_id": actor.user_id})
    members = list(db.users.find({"teamId": actor.team_id}).sort("createdAt", 1))
    return {
        "name": actor.name,
        "email": user["email"] if user else "",
        "role": actor.role,
        "teamName": team["name"] if team else "",
        "inviteCode": (team or {}).get("inviteCode") if actor.role == "owner" else None,
        "inviteExpires": iso((team or {}).get("inviteExpiresAt")) if actor.role == "owner" else None,
        "emailIntake": intake_view(team),
        "members": [
            {
                "id": str(m["_id"]),
                "name": m["name"],
                "role": m["role"],
                "you": m["_id"] == actor.user_id,
                # The owner manages the team, so only the owner sees these.
                "email": m["email"] if actor.role == "owner" else "",
                "joined": iso(m["createdAt"]) if actor.role == "owner" else None,
                "lastSignIn": iso(m["lastSignInAt"]) if actor.role == "owner" and m.get("lastSignInAt") else None,
                "blocked": bool(m.get("blocked")),
            }
            for m in members
        ],
    }


def _member(db, actor: Actor, user_id: ObjectId) -> dict:
    if actor.role != "owner":
        raise AppError("FORBIDDEN", "Only the team owner can change who is in the team.")
    if user_id == actor.user_id:
        raise invalid("You can't do that to your own account.")
    user = db.users.find_one({"_id": user_id, "teamId": actor.team_id})
    if not user:
        raise not_found("That person isn't in your team.")
    if user["role"] == "owner":
        raise invalid("The team owner can't be blocked or removed.")
    return user


def block(db, actor: Actor, user_id: ObjectId, blocked: bool) -> None:
    """
    A blocked member is signed out of every device and can't sign in until unblocked. The invite
    code changes too: they joined with it, so they could make another account with it.
    """
    _member(db, actor, user_id)
    db.users.update_one({"_id": user_id}, {"$set": {"blocked": blocked}, **({"$unset": {"reset": ""}} if blocked else {})})
    if blocked:
        db.sessions.delete_many({"userId": user_id})
        replace_invite_code(db, actor)


def remove(db, actor: Actor, user_id: ObjectId) -> None:
    """
    Deletes the account, and changes the invite code they joined with. What they did stays in the
    records and the activity log, under their name.
    """
    _member(db, actor, user_id)
    db.users.delete_one({"_id": user_id, "teamId": actor.team_id})
    db.sessions.delete_many({"userId": user_id})
    replace_invite_code(db, actor)


def replace_invite_code(db, actor: Actor) -> None:
    if actor.role != "owner":
        raise AppError("FORBIDDEN", "Only the team owner can change the invite code.")
    db.teams.update_one({"_id": actor.team_id}, {"$set": _new_invite()})
