"""Starts Stockroom: `python -m backend.main`, or `uvicorn backend.main:app` with the settings in .env."""

import logging
import threading

from .app import create_app
from .db import Database
from .env import load_env
from .services.challans import start_dispatch_everywhere
from .services.cleanup import schedule_cleanup
from .services.files import LocalFileStore, MongoFileStore
from .services.stock import add_earlier_receipts
from .services.upgrade import upgrade_stock

logging.basicConfig(level=logging.INFO, format="%(message)s")
log = logging.getLogger("stockroom")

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
    app_origin=env.app_origin,
    client_dir="dist/client" if env.production else None,
)

if env.production and not env.signup_code:
    log.warning("SIGNUP_CODE is not set, so anyone who finds this address can start their own team on it.")


def _bring_stock_up_to_date() -> None:
    """The app still starts if the database is down; requests answer 503 and reconnect on their own."""
    try:
        db = database.ready()
    except Exception:  # noqa: BLE001
        log.error("Can't reach MongoDB yet. Check MONGODB_URI and, on Atlas, that your IP address is allowed.")
        return
    log.info('Connected to MongoDB, database "%s"', env.mongo_db)
    schedule_cleanup(database.ready, file_store)
    try:
        # Stock built with older rules is rebuilt once; then receipts not yet in stock are added.
        for summary in upgrade_stock(db):
            log.info("Stock rebuilt from %s.", summary)
        result = add_earlier_receipts(db)
        # Challans uploaded before dispatch existed already took their stock out.
        start_dispatch_everywhere(db)
        if result["added"] or result["removed"]:
            log.info("Stock: added %d earlier receipts, took out %d undone ones.", result["added"], result["removed"])
    except Exception as error:  # noqa: BLE001
        log.error("Stock couldn't be brought up to date: %s", error)


threading.Thread(target=_bring_stock_up_to_date, name="startup", daemon=True).start()

if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=env.port, proxy_headers=False, log_level="warning")
