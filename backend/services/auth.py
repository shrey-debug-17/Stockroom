"""Accounts, teams and sign-in sessions."""

import base64
import hashlib
import hmac
import secrets
import threading
import time
import unicodedata
from datetime import timedelta

from bson import ObjectId

from ..core import Actor, AppError, conflict, invalid, iso, not_found, now
from ..db import is_duplicate_key
from . import audit

SESSION_DAYS = 30

# The same settings as the TypeScript version, so existing passwords keep working.
_SCRYPT = {"n": 2**15, "r": 8, "p": 1, "maxmem": 64 * 1024 * 1024, "dklen": 32}


def _derive(password: str, salt: bytes) -> bytes:
    return hashlib.scrypt(unicodedata.normalize("NFKC", password).encode(), salt=salt, **_SCRYPT)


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


def _new_invite_code() -> str:
    """No 0/O or 1/I/L: the code gets read out loud across a warehouse."""
    alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
    return "".join(secrets.choice(alphabet) for _ in range(10))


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
_failures_lock = threading.Lock()
_WINDOW = 15 * 60
_MAX_FAILURES = 10


def _refuse_if_locked(key: str, message: str) -> None:
    past = _failures.get(key)
    if past and past["until"] > time.time() and past["count"] >= _MAX_FAILURES:
        raise AppError("TOO_MANY_REQUESTS", message)


def _count_failure(key: str) -> None:
    t = time.time()
    with _failures_lock:
        if len(_failures) > 10_000:
            for k in [k for k, f in _failures.items() if f["until"] < t]:
                del _failures[k]
        past = _failures.get(key)
        _failures[key] = {"count": past["count"] + 1 if past and past["until"] > t else 1, "until": t + _WINDOW}


def _same_text(a: str, b: str) -> bool:
    return hmac.compare_digest(hashlib.sha256(a.encode()).digest(), hashlib.sha256(b.encode()).digest())


def register(db, data: dict, required_code: str | None, ip: str, agent: str = "") -> str:
    """data: {name, email, password, teamName, inviteCode, signupCode}. Returns a session token."""
    from .receiving import ensure_sample

    # Per address, so someone guessing codes can't lock everyone else out of signing up.
    guesses = f"signup|{ip}"
    _refuse_if_locked(guesses, "Too many wrong codes. Wait 15 minutes, then try again.")
    code = "".join(ch for ch in data["inviteCode"].upper() if ch.isascii() and ch.isalnum())
    joining = db.teams.find_one({"inviteCode": code}) if code else None
    if code and not joining:
        _count_failure(guesses)
        raise invalid("That invite code doesn't match a team. Check it with the person who sent it.")
    if not joining and required_code and not _same_text(data["signupCode"], required_code):
        _count_failure(guesses)
        raise invalid("That setup code isn't right. It was chosen by whoever set up this Stockroom.")

    user = {
        "_id": ObjectId(),
        "teamId": joining["_id"] if joining else ObjectId(),
        "role": "member" if joining else "owner",
        "name": data["name"],
        "email": data["email"],
        "passwordHash": hash_password(data["password"]),
        "createdAt": now(),
    }
    if not joining:
        if db.users.find_one({"email": data["email"]}, {"_id": 1}):
            raise _email_taken()
        db.teams.insert_one({"_id": user["teamId"], "name": data["teamName"] or f"{data['name']}'s team", "inviteCode": _new_invite_code(), "createdAt": now()})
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

    key = f"{data['email']}|{ip}"
    _refuse_if_locked(key, "Too many wrong passwords. Wait 15 minutes, then try again.")
    user = db.users.find_one({"email": data["email"]})
    ok = _password_matches(data["password"], user["passwordHash"] if user else _DECOY)
    if not user or not ok:
        _count_failure(key)
        if user:
            audit.sign_in_event(db, user, "wrong_password", ip, agent)
        raise AppError("UNAUTHORIZED", "That email and password don't match.")
    _failures.pop(key, None)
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
    """A blocked member is signed out of every device and can't sign in until unblocked."""
    _member(db, actor, user_id)
    db.users.update_one({"_id": user_id}, {"$set": {"blocked": blocked}})
    if blocked:
        db.sessions.delete_many({"userId": user_id})


def remove(db, actor: Actor, user_id: ObjectId) -> None:
    """Deletes the account. What they did stays in the records and the activity log, under their name."""
    _member(db, actor, user_id)
    db.sessions.delete_many({"userId": user_id})
    db.users.delete_one({"_id": user_id, "teamId": actor.team_id})


def replace_invite_code(db, actor: Actor) -> None:
    if actor.role != "owner":
        raise AppError("FORBIDDEN", "Only the team owner can change the invite code.")
    db.teams.update_one({"_id": actor.team_id}, {"$set": {"inviteCode": _new_invite_code()}})
