"""Starts Stockroom: `python -m backend.main`, or `uvicorn backend.main:app` with the settings in .env."""

import ctypes
import logging
import threading
import time

from .app import create_app
from .db import Database
from .env import load_env
from .services.auth import date_old_invites
from .services.challans import remember_what_was_packed, start_dispatch_everywhere
from .services.cleanup import schedule_cleanup
from .services.files import LocalFileStore, MongoFileStore
from .services.stock import add_earlier_receipts
from .services.upgrade import upgrade_stock


def _give_memory_back() -> None:
    """
    Large blocks go back to the system as soon as they're done with. Checking a password takes
    32 MB on purpose, and left to itself the C library keeps that for each thread that ever
    checked one: ten people signing in could fill a small server. Linux only; elsewhere it does nothing.
    """
    try:
        libc = ctypes.CDLL(None)
        libc.mallopt(-3, 1024 * 1024)  # M_MMAP_THRESHOLD: blocks over 1 MB are taken and given back on their own
        libc.mallopt(-8, 2)  # M_ARENA_MAX: threads share two pools instead of keeping one each
    except (AttributeError, OSError, TypeError):
        pass


_give_memory_back()
logging.basicConfig(level=logging.INFO, format="%(message)s")
log = logging.getLogger("stockroom")
# Each logo lookup would otherwise write its full address to the log.
logging.getLogger("httpx").setLevel(logging.WARNING)

env = load_env()
database = Database(env.mongo_uri, env.mongo_db)
file_store = MongoFileStore(database.collections.file_bucket) if env.file_store == "mongodb" else LocalFileStore(env.storage_dir)
app = create_app(
    database=database,
    file_store=file_store,
    production=env.production,
    cookie_secure=env.cookie_secure,
    signup_code=env.signup_code,
    trust_proxy=env.trust_proxy,
    ip_header=env.ip_header,
    app_origin=env.app_origin,
    client_dir="dist/client" if env.production else None,
)

if env.production and not env.signup_code:
    log.warning("SIGNUP_CODE is not set, so anyone who finds this address can start their own team on it.")


def _bring_stock_up_to_date() -> None:
    """
    The app still starts if the database is down; requests answer 503 and reconnect on their own.
    This work waits for the database, however long it takes, so it isn't left out until the next start.
    """
    wait = 5
    while True:
        try:
            db = database.ready()
            break
        except Exception:  # noqa: BLE001
            log.error("Can't reach MongoDB yet. Check MONGODB_URI and, on Atlas, that your IP address is allowed.")
            time.sleep(wait)
            wait = min(wait * 2, 300)
    log.info('Connected to MongoDB, database "%s"', env.mongo_db)
    schedule_cleanup(database.ready, file_store)
    try:
        # Challans uploaded before dispatch existed already took their stock out.
        start_dispatch_everywhere(db)
        remember_what_was_packed(db)
        # Stock worked out with older rules is brought up to date once; then receipts not yet in stock are added.
        for summary in upgrade_stock(db):
            log.info("Stock brought up to date: %s.", summary)
        result = add_earlier_receipts(db)
        date_old_invites(db)
        if result["added"] or result["removed"]:
            log.info("Stock: added %d earlier receipts, took out %d undone ones.", result["added"], result["removed"])
    except Exception as error:  # noqa: BLE001
        log.error("Stock couldn't be brought up to date: %s", error)


threading.Thread(target=_bring_stock_up_to_date, name="startup", daemon=True).start()

if __name__ == "__main__":
    import uvicorn

    # Connections are kept open longer than the host's proxy keeps them, or it now and then sends a
    # request down one that has just closed, and the visitor sees an error.
    uvicorn.run(app, host="0.0.0.0", port=env.port, proxy_headers=False, log_level="warning", timeout_keep_alive=120, server_header=False)
