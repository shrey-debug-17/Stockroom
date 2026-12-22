"""
A way back in for a team owner who forgot their password, for whoever runs Stockroom:

    python -m backend.reset_password owner@example.com

It uses MONGODB_URI, from .env or the environment, and prints a code. On the sign-in page the
owner taps "Forgot your password?" and types it with a new password. It works once, for a day.
A team member doesn't need this: their owner makes a code on the Team page.
"""

import sys

from .core import now
from .db import Database
from .env import load_env
from .services.auth import make_reset_code


def main() -> None:
    if len(sys.argv) != 2 or "@" not in sys.argv[1]:
        sys.exit("Usage: python -m backend.reset_password someone@example.com")
    try:
        env = load_env()
    except Exception as error:  # noqa: BLE001
        sys.exit(str(error))
    database = Database(env.mongo_uri, env.mongo_db)
    try:
        db = database.ready()
        user = db.users.find_one({"email": sys.argv[1].strip().lower()})
        if not user:
            sys.exit("No account has that email.")
        code = make_reset_code(db, user["_id"], {"userId": None, "name": "Whoever runs Stockroom", "at": now()})
    except SystemExit:
        raise
    except Exception:  # noqa: BLE001
        sys.exit("Can't reach MongoDB. Check MONGODB_URI and, on Atlas, that your IP address is allowed.")
    finally:
        database.close()
    print(f"Reset code for {user['name']} ({user['role']}): {code}")
    print('It works once, for 24 hours. On the sign-in page, tap "Forgot your password?".')


if __name__ == "__main__":
    main()
