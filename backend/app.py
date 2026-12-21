"""The web server: the API the screens call, file uploads and downloads, and the built screens."""

import json
import logging
import math
from datetime import datetime
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote, unquote, urlsplit

from bson import ObjectId
from pymongo.errors import AutoReconnect, ConnectionFailure, NetworkTimeout, OperationFailure, ServerSelectionTimeoutError
from fastapi import FastAPI
from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.middleware import Middleware
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse, Response
from starlette.routing import Mount, Route
from starlette.staticfiles import StaticFiles

from .api.procedures import PROCEDURES, Context, call
from .core import AppError, iso, object_id
from .db import Database
from .rules.js import re
from .services import audit, auth, challans, documents, files, intake, reports, suppliers, training
from .services.auth import SESSION_DAYS, actor_from_token

log = logging.getLogger("stockroom")

COOKIE = "stockroom_session"
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
MB = 1024 * 1024
MAX_UPLOAD = 25 * MB
MAX_REGISTER = 10 * MB
MAX_RPC_BODY = 2 * MB
STORAGE_FULL = "The database is full, so this wasn't saved. Ask whoever runs Stockroom to add storage."
CANT_REACH = "Can't reach the database right now. Try again in a moment."
SERVER_FAILED = "Something went wrong on the server. Try again."


# --------------------------------------------------------------- helpers


def _json_default(value: Any) -> Any:
    if isinstance(value, ObjectId):
        return str(value)
    if isinstance(value, datetime):
        return iso(value)
    if isinstance(value, (set, tuple)):
        return list(value)
    if isinstance(value, bytes):
        return None
    raise TypeError(f"Can't send {type(value).__name__}")


def _clean(value: Any) -> Any:
    """Whole numbers as JavaScript writes them (5, not 5.0), and no NaN."""
    if isinstance(value, float):
        if math.isnan(value) or math.isinf(value):
            return None
        return int(value) if value.is_integer() and abs(value) < 2**53 else value
    if isinstance(value, dict):
        return {k: _clean(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_clean(v) for v in value]
    return value


def json_response(body: Any, status: int = 200, headers: dict | None = None) -> Response:
    text = json.dumps(_clean(body), default=_json_default, ensure_ascii=False, separators=(",", ":"))
    return Response(text, status_code=status, media_type="application/json", headers=headers)


def message(status: int, text: str) -> Response:
    return json_response({"message": text}, status)


def is_connection_problem(error: BaseException) -> bool:
    return isinstance(error, (ServerSelectionTimeoutError, AutoReconnect, NetworkTimeout, ConnectionFailure))


def is_storage_full(error: BaseException) -> bool:
    """Atlas refuses writes once a cluster reaches its storage limit."""
    return isinstance(error, OperationFailure) and "space quota" in str(error).lower()


def log_failure(where: str, error: BaseException) -> None:
    """Logs what failed and where, without request bodies, customer data or connection strings."""
    text = "database unreachable" if is_connection_problem(error) else re.sub(r"mongodb(\+srv)?://\S+", "mongodb://[hidden]", str(error))
    log.error("[stockroom] %s: %s: %s", where, type(error).__name__, text, exc_info=not is_connection_problem(error) and not isinstance(error, AppError))


def session_token(request: Request) -> str | None:
    for part in request.headers.get("cookie", "").split(";"):
        name, _, value = part.strip().partition("=")
        if name == COOKIE and value:
            return value
    return None


class TooLarge(Exception):
    pass


async def read_body(request: Request, limit: int) -> bytes:
    """The request body, refused as soon as it passes `limit` bytes."""
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > limit:
        raise TooLarge()
    chunks, size = [], 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > limit:
            raise TooLarge()
        chunks.append(chunk)
    return b"".join(chunks)


def header_text(request: Request, name: str, max_length: int) -> str:
    try:
        value = unquote(request.headers.get(name, ""), errors="strict")
    except UnicodeDecodeError:
        return ""
    return re.sub(r"[\x00-\x1f]", " ", value).strip()[:max_length]


def client_ip(request: Request, trust_proxy: int) -> str:
    """The visitor's address. Behind `trust_proxy` proxies, their forwarded header gives it."""
    direct = request.client.host if request.client else ""
    if trust_proxy <= 0:
        return direct
    chain = [a.strip() for a in request.headers.get("x-forwarded-for", "").split(",") if a.strip()] + [direct]
    return chain[max(len(chain) - 1 - trust_proxy, 0)]


def download(data: bytes, media_type: str, name: str) -> Response:
    # Reports are built on request from live data, so they are never cached.
    safe = name.replace('"', "")
    return Response(data, media_type=media_type, headers={"Content-Disposition": f"attachment; filename=\"{safe}\"; filename*=UTF-8''{quote(name, safe='')}"})


# -------------------------------------------------------------- security

CSP = "; ".join(
    [
        "default-src 'self'",
        "script-src 'self' 'wasm-unsafe-eval'",
        "worker-src 'self' blob:",
        "connect-src 'self' blob: data:",
        "img-src 'self' blob: data:",
        "style-src 'self' 'unsafe-inline'",
        "font-src 'self' data:",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
    ]
)

SECURITY_HEADERS = {
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Origin-Agent-Cluster": "?1",
    "Referrer-Policy": "no-referrer",
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    "X-Content-Type-Options": "nosniff",
    "X-DNS-Prefetch-Control": "off",
    "X-Download-Options": "noopen",
    "X-Frame-Options": "SAMEORIGIN",
    "X-Permitted-Cross-Domain-Policies": "none",
    "X-XSS-Protection": "0",
}


def _host_of(origin: str) -> str | None:
    try:
        return urlsplit(origin).netloc or None
    except ValueError:
        return None


class Guard(BaseHTTPMiddleware):
    """Security headers on every answer; for the API, no caching and no requests from other sites."""

    def __init__(self, app, production: bool, app_origin: str | None):
        super().__init__(app)
        self.production, self.app_origin = production, app_origin

    async def dispatch(self, request: Request, call_next: Callable) -> Response:
        api = request.url.path.startswith("/api")
        if api and request.method not in ("GET", "HEAD"):
            origin = request.headers.get("origin")
            if origin:
                allowed = origin == self.app_origin if self.app_origin else _host_of(origin) == request.headers.get("host")
                if not allowed:
                    response = message(403, "This request came from another site and was blocked.")
                    return self._secure(response, api)
        response = await call_next(request)
        return self._secure(response, api)

    def _secure(self, response: Response, api: bool) -> Response:
        for k, v in SECURITY_HEADERS.items():
            response.headers.setdefault(k, v)
        # The development server injects inline scripts, so the policy applies to real builds.
        if self.production:
            response.headers.setdefault("Content-Security-Policy", CSP)
        if api:
            response.headers.setdefault("Cache-Control", "private, no-store")
        return response


# ------------------------------------------------------------------- app


def create_app(
    *,
    database: Database,
    file_store,
    production: bool,
    cookie_secure: bool,
    signup_code: str | None = None,
    fetch_logo: Callable[[str], bytes | None] | None = None,
    trust_proxy: int = 0,
    app_origin: str | None = None,
    client_dir: str | None = None,
) -> Starlette:
    fetch_logo = fetch_logo or suppliers.google_favicon

    async def ready():
        return await run_in_threadpool(database.ready)

    async def who(request: Request):
        db = await ready()
        actor = await run_in_threadpool(actor_from_token, db, session_token(request))
        return db, actor

    def failure(where: str, error: BaseException) -> Response:
        if isinstance(error, TooLarge):
            limit = "10 MB. Save the register without pictures, or upload one year at a time" if where.startswith("POST /api/challans/") else "25 MB. Use a smaller one"
            return message(413, f"That file is larger than {limit}.")
        if isinstance(error, AppError):
            return message(error.status, error.message)
        if is_storage_full(error):
            return message(507, STORAGE_FULL)
        log_failure(where, error)
        if is_connection_problem(error):
            return message(503, CANT_REACH)
        return message(500, SERVER_FAILED)

    def guarded(handler):
        async def endpoint(request: Request) -> Response:
            try:
                return await handler(request)
            except Exception as error:  # noqa: BLE001
                return failure(f"{request.method} {request.url.path}", error)

        return endpoint

    # ------------------------------------------------------------ routes

    async def health(_: Request) -> Response:
        try:
            await ready()
            await run_in_threadpool(database.ping)
            return json_response({"ok": True, "database": "connected"})
        except Exception:  # noqa: BLE001
            return json_response({"ok": False, "database": "unreachable"}, 503)

    @guarded
    async def intake_invoice(request: Request) -> Response:
        # Invoices sent in by the mailbox script. It signs in with the team's email key, not a
        # cookie, and sends no Origin header, so the same-site check lets it through.
        db = await ready()
        bearer = re.match(r"^Bearer (.+)$", request.headers.get("authorization", ""))
        team = await run_in_threadpool(intake.team_for_key, db, bearer[1] if bearer else "")
        if not team:
            return message(401, "This email key isn't valid. Make a new one on the Team page.")
        data = await read_body(request, MAX_UPLOAD)
        mail_key = header_text(request, "x-mail-id", 200)
        if not mail_key:
            return message(400, "The mail's id is missing.")
        sent_at = _parse_mail_date(header_text(request, "x-mail-date", 40))
        mail = intake.MailDetails(
            mail_key=mail_key,
            sender=header_text(request, "x-mail-from", 200),
            subject=header_text(request, "x-mail-subject", 300),
            sent_at=sent_at,
            file_name=header_text(request, "x-file-name", 200) or "invoice.pdf",
            trusted=header_text(request, "x-mail-trusted", 5) == "1",
        )
        result = await run_in_threadpool(intake.receive_invoice, db, file_store, team, data, mail)
        return json_response(result, 201 if result["status"] == "created" else 200 if result["status"] == "duplicate" else 422)

    @guarded
    async def upload(request: Request) -> Response:
        # Who is asking is checked before a large body is accepted.
        db, actor = await who(request)
        if not actor:
            return message(401, "Sign in to continue.")
        data = await read_body(request, MAX_UPLOAD)
        try:
            name = unquote(request.headers.get("x-file-name", "upload"), errors="strict")
        except UnicodeDecodeError:
            name = "upload"  # a badly encoded name is not worth losing the upload over
        return json_response(await run_in_threadpool(files.save_file, db, file_store, actor, data, name), 201)

    @guarded
    async def get_file(request: Request) -> Response:
        db, actor = await who(request)
        if not actor:
            return message(401, "Sign in to continue.")
        file = await run_in_threadpool(files.read_file_for, db, file_store, actor, request.path_params["id"])
        if not file:
            return message(404, "File not found.")
        return Response(file["bytes"], media_type=file["mime"], headers={"Content-Disposition": "inline", "Content-Security-Policy": "default-src 'none'; sandbox"})

    @guarded
    async def invoice_report(request: Request) -> Response:
        db, actor = await who(request)
        if not actor:
            return message(401, "Sign in to continue.")
        kind, id = request.path_params["format"], object_id(request.path_params["id"])
        if kind not in ("pdf", "xlsx") or not id:
            return message(404, "Not found.")
        report = await run_in_threadpool(reports.invoice_report, db, actor, id)
        number = report["invoice"]["invoiceNumber"]
        if kind == "pdf":
            return download(await run_in_threadpool(documents.invoice_pdf, db, file_store, actor, report), "application/pdf", documents.report_name(number, "pdf"))
        return download(await run_in_threadpool(documents.invoice_workbook, db, file_store, actor, report), XLSX, documents.report_name(number, "xlsx"))

    @guarded
    async def packing_slip(request: Request) -> Response:
        db, actor = await who(request)
        if not actor:
            return message(401, "Sign in to continue.")
        id = object_id(request.path_params["id"])
        if not id:
            return message(404, "Not found.")
        data = await run_in_threadpool(documents.packing_slip, db, file_store, actor, id)
        if data is None:
            return message(404, "This challan isn't dispatched yet, so it has no packing slip.")
        number = (await run_in_threadpool(lambda: db.challans.find_one({"_id": id}, {"number": 1})))["number"]
        return download(data, "application/pdf", f"Packing slip {re.sub(r'[^A-Za-z0-9 ._-]+', '-', number)[:60]}.pdf")

    @guarded
    async def training_zip(request: Request) -> Response:
        db, actor = await who(request)
        if not actor:
            return message(401, "Sign in to continue.")
        if actor.role != "owner":
            return message(403, "Only the team owner can download the training data.")
        data, count = await run_in_threadpool(training.training_zip, db, file_store, actor)
        if count == 0:
            return message(404, "No photo with a hand-corrected box count is stored yet.")
        day = iso(datetime.now().astimezone())[:10]
        return Response(data, media_type="application/zip", headers={"Content-Disposition": f'attachment; filename="stockroom-box-training-{day}.zip"', "Cache-Control": "no-store"})

    @guarded
    async def supplier_logo(request: Request) -> Response:
        db, actor = await who(request)
        if not actor:
            return message(401, "Sign in to continue.")
        key = request.path_params["key"]
        png = await run_in_threadpool(suppliers.logo_bytes, db, actor, key) if re.fullmatch(r"[a-z0-9]{1,80}", key) else None
        if not png:
            return message(404, "No logo.")
        # The address changes with every new logo, so a browser may keep this one.
        return Response(png, media_type="image/png", headers={"Cache-Control": "private, max-age=604800, immutable"})

    @guarded
    async def challan_register(request: Request) -> Response:
        # The challan register finance keeps in Excel. Uploading it takes sent-out goods out of stock.
        db, actor = await who(request)
        if not actor:
            return message(401, "Sign in to continue.")
        data = await read_body(request, MAX_REGISTER)
        try:
            name = unquote(request.headers.get("x-file-name", "challans.xlsx"), errors="strict")
        except UnicodeDecodeError:
            name = "challans.xlsx"
        result = await run_in_threadpool(challans.import_register, db, actor, data, name)
        await run_in_threadpool(
            audit.write, db, actor, "challans.register",
            f"Uploaded the challan register “{name}”: {result.get('added', 0)} new, {result.get('changed', 0)} changed", "/stock/challans",
        )
        return json_response(result)

    @guarded
    async def summary(request: Request) -> Response:
        db, actor = await who(request)
        if not actor:
            return message(401, "Sign in to continue.")
        day = iso(datetime.now().astimezone())[:10]
        return download(await run_in_threadpool(documents.summary_workbook, db, actor), XLSX, f"Stockroom summary {day}.xlsx")

    async def rpc(request: Request) -> Response:
        name = request.path_params["name"]
        procedure = PROCEDURES.get(name)
        wanted = "query" if request.method == "GET" else "mutation"
        if not procedure or procedure.kind != wanted:
            return _rpc_error("NOT_FOUND", f'No "{name}" {wanted} here.', 404)
        cookies: list[str] = []

        def set_session(token: str | None) -> None:
            flags = f"Path=/; HttpOnly; SameSite=Lax{'; Secure' if cookie_secure else ''}"
            if token:
                cookies.append(f"{COOKIE}={token}; Max-Age={SESSION_DAYS * 86400}; {flags}")
            else:
                cookies.append(f"{COOKIE}=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; {flags}")

        try:
            if request.method == "GET":
                raw = request.query_params.get("input")
                data = json.loads(raw) if raw else None
            else:
                body = await read_body(request, MAX_RPC_BODY)
                data = json.loads(body) if body else None
        except TooLarge:
            return _rpc_error("PAYLOAD_TOO_LARGE", "That request is too large.", 413)
        except ValueError:
            return _rpc_error("BAD_REQUEST", "That request couldn't be read.", 400)
        try:
            db = await ready()
            token = session_token(request)
            actor = await run_in_threadpool(actor_from_token, db, token)
            ctx = Context(db, actor, token, client_ip(request, trust_proxy), signup_code, file_store, fetch_logo, set_session, request.headers.get("user-agent", "")[:400])
            result = await run_in_threadpool(call, procedure, ctx, data)
            response = json_response({"data": result})
        except AppError as error:
            response = _rpc_error(error.code, error.message, error.status)
        except Exception as error:  # noqa: BLE001
            log_failure(name, error)
            text = CANT_REACH if is_connection_problem(error) else STORAGE_FULL if is_storage_full(error) else SERVER_FAILED
            response = _rpc_error("INTERNAL_SERVER_ERROR", text, 500)
        for cookie in cookies:
            response.headers.append("set-cookie", cookie)
        return response

    async def api_not_found(_: Request) -> Response:
        return message(404, "Not found.")

    routes = [
        Route("/api/health", health, methods=["GET"]),
        Route("/api/intake/invoices", intake_invoice, methods=["POST"]),
        Route("/api/files", upload, methods=["POST"]),
        Route("/api/files/{id}", get_file, methods=["GET"]),
        Route("/api/reports/invoices/{id}/{format}", invoice_report, methods=["GET"]),
        Route("/api/training/boxes.zip", training_zip, methods=["GET"]),
        Route("/api/dispatch/{id}/slip.pdf", packing_slip, methods=["GET"]),
        Route("/api/suppliers/{key}/logo", supplier_logo, methods=["GET"]),
        Route("/api/challans/register", challan_register, methods=["POST"]),
        Route("/api/reports/summary.xlsx", summary, methods=["GET"]),
        Route("/api/rpc/{name}", rpc, methods=["GET", "POST"]),
        Route("/api/{rest:path}", api_not_found, methods=["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]),
    ]
    if client_dir and Path(client_dir).is_dir():
        routes += _client_routes(Path(client_dir))
    # FastAPI, without its generated docs pages: the API is only for Stockroom's own screens.
    return FastAPI(routes=routes, middleware=[Middleware(Guard, production=production, app_origin=app_origin)], docs_url=None, redoc_url=None, openapi_url=None)


def _rpc_error(code: str, text: str, status: int) -> Response:
    return json_response({"error": {"message": text, "code": code, "httpStatus": status}}, status)


def _parse_mail_date(text: str) -> datetime | None:
    """A date as the mailbox script sends it (JavaScript's toISOString or toString)."""
    from email.utils import parsedate_to_datetime

    if not text:
        return None
    try:
        return datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        pass
    try:
        return parsedate_to_datetime(text)
    except (TypeError, ValueError):
        return None


class _Assets(StaticFiles):
    """Built files with a content hash in their name never change, so browsers keep them a year."""

    async def get_response(self, path: str, scope) -> Response:
        response = await super().get_response(path, scope)
        if response.status_code == 200:
            response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        return response


def _client_routes(root: Path) -> list:
    index = root / "index.html"

    async def page(request: Request) -> Response:
        # A file that exists is sent; any other address is a screen, so the app's page is sent.
        relative = request.path_params.get("path", "")
        target = (root / relative).resolve()
        if relative and target.is_file() and root.resolve() in target.parents:
            return FileResponse(target)
        return FileResponse(index, headers={"Cache-Control": "no-cache"})

    return [Mount("/assets", app=_Assets(directory=root / "assets"), name="assets"), Route("/{path:path}", page, methods=["GET", "HEAD"])]


