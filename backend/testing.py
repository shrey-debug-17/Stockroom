"""
Runs the Python server for the API tests in tests/integration, with a few test-only routes to
reach what a test needs to check directly. Never used by the real server (backend.main).

    python -m backend.testing --mongo URI --db NAME [--storage DIR] [--file-store mongodb]
                              [--signup-code CODE] [--trust-proxy 1]

Prints "READY <address>" once it is listening.
"""

import argparse
import io
import json
import socket
import sys
import threading

import uvicorn
from bson import ObjectId
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

from .app import create_app
from .db import Database
from .services.cleanup import KEEP_CORRECTED_PHOTOS, remove_old_photos
from .services.files import LocalFileStore, MongoFileStore
from .services.upgrade import rebuild_stock


def fake_logo(domain: str) -> bytes:
    """Stands in for Google's favicon service: a real logo for one site, the tiny globe for others."""
    from PIL import Image

    size, colour = ((128, (230, 60, 30, 255)) if domain == "autonics.com" else (16, (120, 120, 120, 255)))
    out = io.BytesIO()
    Image.new("RGBA", (size, size), colour).save(out, "PNG")
    return out.getvalue()


def main() -> None:
    args = argparse.ArgumentParser()
    args.add_argument("--mongo", required=True)
    args.add_argument("--db", required=True)
    args.add_argument("--storage", default="")
    args.add_argument("--file-store", default="disk")
    args.add_argument("--signup-code", default=None)
    args.add_argument("--trust-proxy", type=int, default=0)
    options = args.parse_args()

    database = Database(options.mongo, options.db)
    store = MongoFileStore(database.collections.file_bucket) if options.file_store == "mongodb" else LocalFileStore(options.storage or "/tmp/stockroom-test")
    app = create_app(
        database=database, file_store=store, production=True, cookie_secure=False, signup_code=options.signup_code,
        fetch_logo=fake_logo, trust_proxy=options.trust_proxy,
    )

    async def rebuild(request: Request) -> Response:
        body = json.loads(await request.body())
        return JSONResponse(rebuild_stock(database.ready(), ObjectId(body["teamId"])))

    async def clean(_: Request) -> Response:
        return JSONResponse({"removed": remove_old_photos(database.ready(), store)})

    async def settings(_: Request) -> Response:
        return JSONResponse({"keepCorrectedPhotos": KEEP_CORRECTED_PHOTOS})

    async def stored(request: Request) -> Response:
        try:
            return Response(store.get(json.loads(await request.body())["key"]))
        except Exception:  # noqa: BLE001
            return Response(status_code=404)

    # Ahead of the app's own catch-all routes.
    app.router.routes[0:0] = [
        Route("/__test/rebuild-stock", rebuild, methods=["POST"]),
        Route("/__test/remove-old-photos", clean, methods=["POST"]),
        Route("/__test/settings", settings, methods=["GET"]),
        Route("/__test/stored", stored, methods=["POST"]),
    ]

    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(app, log_level="error", lifespan="off"))

    def announce() -> None:
        while not server.started:
            threading.Event().wait(0.05)
        print(f"READY http://127.0.0.1:{port}", flush=True)

    threading.Thread(target=announce, daemon=True).start()
    server.run(sockets=[sock])
    sys.exit(0)


if __name__ == "__main__":
    main()
