"""Checks the connection and creates the indexes: `python -m backend.init_db`. The app also does this when it starts."""

import sys

from .db import COLLECTIONS, Database
from .env import load_env


def main() -> None:
    try:
        env = load_env()
    except Exception as error:  # noqa: BLE001
        sys.exit(str(error))
    database = Database(env.mongo_uri, env.mongo_db)
    try:
        collections = database.ready()
        for attr in COLLECTIONS:
            collection = getattr(collections, attr)
            print(f"{collection.name}: {len(collection.index_information())} indexes")
        print(f'Database "{env.mongo_db}" is ready.')
    except Exception:  # noqa: BLE001
        sys.exit("Can't reach MongoDB. Check MONGODB_URI and, on Atlas, that your IP address is allowed.")
    finally:
        database.close()


if __name__ == "__main__":
    main()
