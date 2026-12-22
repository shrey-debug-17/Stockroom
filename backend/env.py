"""Settings from the environment. Secrets are checked, never printed."""

import os
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

from .rules.js import re


@dataclass(frozen=True)
class Env:
    production: bool
    port: int
    mongo_uri: str
    mongo_db: str
    storage_dir: str
    file_store: str
    signup_code: str | None
    cookie_secure: bool
    trust_proxy: int
    ip_header: str | None
    app_origin: str | None


def load_env() -> Env:
    try:
        from dotenv import load_dotenv

        load_dotenv()
    except ImportError:
        pass

    def get(name: str) -> str | None:
        value = os.environ.get(name)
        return None if value is None or value == "" else value

    problems: list[str] = []
    node_env = get("NODE_ENV") or get("APP_ENV") or "development"
    if node_env not in ("development", "production", "test"):
        problems.append("  NODE_ENV must be development, production or test")
    port = get("PORT") or "3000"
    if not port.isdigit() or not 1 <= int(port) <= 65535:
        problems.append("  PORT must be a number from 1 to 65535")
    mongo_uri = get("MONGODB_URI")
    if mongo_uri is None:
        problems.append("  MONGODB_URI is missing. Copy .env.example to .env and add your MongoDB connection string.")
    elif not re.match(r"^mongodb(\+srv)?://", mongo_uri):
        problems.append("  MONGODB_URI must start with mongodb:// or mongodb+srv://")
    file_store = get("FILE_STORE") or "disk"
    if file_store not in ("disk", "mongodb"):
        problems.append("  FILE_STORE must be disk or mongodb")
    signup_code = (get("SIGNUP_CODE") or "").strip() or None
    if signup_code is not None and len(signup_code) < 8:
        problems.append("  SIGNUP_CODE must have at least 8 characters")
    cookie_secure = get("COOKIE_SECURE")
    if cookie_secure not in (None, "true", "false"):
        problems.append("  COOKIE_SECURE must be true or false")
    trust_proxy = get("TRUST_PROXY")
    if trust_proxy is not None and (not trust_proxy.isdigit() or int(trust_proxy) > 5):
        problems.append("  TRUST_PROXY must be a number from 0 to 5")
    app_origin = get("APP_ORIGIN")
    if app_origin is not None and not urlsplit(app_origin).netloc:
        problems.append("  APP_ORIGIN must be a web address")
    if problems:
        # Names and rules only: the value of a secret must never reach the log.
        raise RuntimeError("Configuration problem:\n" + "\n".join(problems))

    production = node_env == "production"
    origin = None
    if app_origin:
        parts = urlsplit(app_origin)
        origin = f"{parts.scheme}://{parts.netloc}"
    return Env(
        production=production,
        port=int(port),
        mongo_uri=mongo_uri or "",
        mongo_db=get("MONGODB_DB") or "stockroom",
        storage_dir=str(Path(get("STORAGE_DIR") or "./storage").resolve()),
        file_store=file_store,
        signup_code=signup_code,
        cookie_secure=cookie_secure == "true" if cookie_secure is not None else production,
        # Production is expected behind one HTTPS proxy, as on Render.
        trust_proxy=int(trust_proxy) if trust_proxy is not None else (1 if production else 0),
        # Render's visitors come through Cloudflare, which writes each one's address in this header.
        # The forwarded header there ends in Render's own addresses, shared by everybody.
        ip_header="cf-connecting-ip" if get("RENDER") == "true" else None,
        app_origin=origin,
    )
