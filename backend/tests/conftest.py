"""
Tests that need the whole server run it here, in this process, on a real MongoDB. They use
TEST_MONGODB_URI, which must be a replica set, and never MONGODB_URI. Without it they are skipped;
the reading rules' tests need no database.
"""

import io
import json
import os
import secrets
import sys
from concurrent.futures import ThreadPoolExecutor
from importlib import metadata
from pathlib import Path
from urllib.parse import quote

import pytest
from packaging.requirements import Requirement
from packaging.utils import canonicalize_name

URI = os.environ.get("TEST_MONGODB_URI")


def _not_on_the_server() -> set[str]:
    """Packages installed on this machine that requirements.txt doesn't bring in, itself or through another."""
    root = Path(__file__).resolve().parents[2]
    lines = [line for name in ("requirements.txt", "requirements-dev.txt") for line in (root / name).read_text(encoding="utf-8").splitlines()]
    todo = [Requirement(line).name for line in lines if line.strip() and line[0] not in "#-"]
    known: set[str] = set()
    while todo:
        name = canonicalize_name(todo.pop())
        if name in known:
            continue
        known.add(name)
        try:
            needs = [Requirement(r) for r in metadata.requires(name) or []]
        except metadata.PackageNotFoundError:
            continue
        todo += [r.name for r in needs if r.marker is None or r.marker.evaluate({"extra": ""})]
    return {module for module, owners in metadata.packages_distributions().items() if not known & {canonicalize_name(o) for o in owners}}


class _OnlyWhatTheServerHas:
    """
    openpyxl, pypdf and others behave differently when lxml, cryptography or numpy happen to be
    installed. The server doesn't have them, so here they can't be imported either: otherwise a
    fault could show only after deploying, as the damaged pictures in the Excel report once did.
    """

    extra = _not_on_the_server()

    @classmethod
    def find_spec(cls, name, path=None, target=None):
        if name.partition(".")[0] in cls.extra:
            raise ModuleNotFoundError(f"{name} isn't in requirements.txt, so the server doesn't have it", name=name)


sys.meta_path.insert(0, _OnlyWhatTheServerHas)


class Refused(Exception):
    def __init__(self, status: int, message: str, code: str = ""):
        super().__init__(f"{status}: {message}")
        self.status, self.message, self.code = status, message, code


class Person:
    """A browser stand-in: keeps its own cookie and calls the API over HTTP."""

    def __init__(self, server: "Server", address: str):
        self.server, self.address, self.cookie = server, address, ""

    def send(self, method: str, path: str, **kwargs):
        headers = {"x-forwarded-for": self.address, **kwargs.pop("headers", {})}
        if self.cookie:
            headers["cookie"] = self.cookie
        self.server.client.cookies.clear()
        response = self.server.client.request(method, path, headers=headers, **kwargs)
        if "set-cookie" in response.headers:
            self.cookie = response.headers["set-cookie"].split(";")[0]
        return response

    def raw(self, name: str, body: bytes | str):
        """A call with a body as it is, to send what no screen would."""
        from backend.api.procedures import PROCEDURES

        if PROCEDURES[name].kind == "query":
            return self.send("GET", f"/api/rpc/{name}?input={quote(body)}")
        return self.send("POST", f"/api/rpc/{name}", content=body, headers={"content-type": "application/json"})

    def call(self, procedure: str, /, **data):
        response = self.raw(procedure, json.dumps(data))
        body = response.json()
        if "error" in body:
            raise Refused(response.status_code, body["error"]["message"], body["error"]["code"])
        return body["data"]

    def upload(self, data: bytes, name: str = "photo.png") -> str:
        response = self.send("POST", "/api/files", content=data, headers={"x-file-name": quote(name)})
        if response.status_code != 201:
            raise Refused(response.status_code, response.json()["message"])
        return response.json()["id"]

    def register(self, rows: list[str], name: str = "register.csv"):
        head = "DATE,CHALLAN NO,COMPANY NAME,MODAL NO,LOT NO / S/N.: ,QTY,STATUS,SALES TEAM NAME"
        return self.send("POST", "/api/challans/register", content="\n".join([head, *rows]).encode(), headers={"x-file-name": quote(name)})


class Server:
    def __init__(self, client, database, store):
        self.client, self.database, self.store = client, database, store
        self.db = database.collections
        self.people = 0

    def person(self, address: str | None = None) -> Person:
        self.people += 1
        return Person(self, address or f"198.51.{self.people // 250}.{self.people % 250 + 1}")

    def join(self, invite: str = "", **form) -> Person:
        p = self.person()
        p.email = f"p{self.people}-{secrets.token_hex(3)}@example.test"
        p.password = "a long password"
        p.call("auth.register", **{"name": f"Person {self.people}", "email": p.email, "password": p.password, "teamName": "", "inviteCode": invite, **form})
        return p

    def team(self) -> tuple[Person, Person]:
        """An owner and a member of a new team."""
        owner = self.join()
        return owner, self.join(owner.call("auth.account")["inviteCode"])


@pytest.fixture(scope="session")
def server(tmp_path_factory):
    if not URI:
        pytest.skip("needs TEST_MONGODB_URI")
    from starlette.testclient import TestClient

    from backend.app import create_app
    from backend.db import Database
    from backend.services.files import LocalFileStore

    name = f"stockroom_pytest_{secrets.token_hex(5)}"
    database = Database(URI, name)
    store = LocalFileStore(str(tmp_path_factory.mktemp("files")))
    app = create_app(database=database, file_store=store, production=True, cookie_secure=False, fetch_logo=lambda domain: None, trust_proxy=1)
    database.ready()
    with TestClient(app, raise_server_exceptions=False) as client:
        yield Server(client, database, store)
    database.client.drop_database(name)
    database.close()


@pytest.fixture
def together():
    """Runs functions at the same moment, each on its own thread. Returns their results, or the errors they raised."""

    def run(*work):
        def one(f):
            try:
                return f()
            except Exception as error:  # noqa: BLE001
                return error

        with ThreadPoolExecutor(len(work)) as pool:
            return list(pool.map(one, work))

    return run


def png(seed: int, size: tuple[int, int] = (40, 30)) -> bytes:
    from PIL import Image

    out = io.BytesIO()
    Image.new("RGB", size, (seed % 251, seed // 251 % 251, 90)).save(out, "PNG")
    return out.getvalue()


def today() -> str:
    from backend.core import indian_day, now

    return "-".join(reversed(indian_day(now()).split("-")))


def item(photo_id: str, line_id: str | None, **change) -> dict:
    return {
        "photoId": photo_id, "invoiceLineId": line_id, "productCode": "B2PB-B1D", "productName": "", "manufacturer": "", "batchCode": "", "barcode": "",
        "unitsPerBox": 10, "perBoxSource": "printed", "boxes": 1, "total": 10, **change,
    }


def confirmed_invoice(p: Person, number: str, lines: list[dict] | None = None, supplier: str = "Acme Pvt. Ltd.") -> dict:
    id = p.call("invoices.create", fileId=None)
    lines = lines or [{"productCode": "B2PB-B1D", "description": "", "orderedQty": 20}]
    p.call("invoices.confirm", id=id, version=1, supplier=supplier, invoiceNumber=number, invoiceDate="2026-12-14", lines=lines)
    return p.call("invoices.get", id=id)


def receive(p: Person, invoice: dict, line: int = 0, **change) -> str:
    """Counts one item against an invoice's line, in a delivery of its own. Returns the item's id."""
    batch = p.call("receiving.createBatch", name="Dock", invoiceId=invoice["id"])
    photo = p.call("receiving.addItem", batchId=batch, fileId=None)
    p.call("receiving.confirm", **item(photo, invoice["lines"][line]["id"], productCode=invoice["lines"][line]["productCode"], **change), acceptDuplicate=False)
    return photo


def dispatch(p: Person, challan_id: str) -> None:
    """Packs a challan exactly as the register says and confirms it."""
    challan = p.call("challans.get", id=challan_id)
    photo = p.call("dispatch.addPhoto", challanId=challan_id, fileId=p.upload(png(secrets.randbelow(60_000))))
    box = p.call("dispatch.addBox", challanId=challan_id, photoId=photo)
    for l in challan["lines"]:
        p.call("dispatch.addItem", challanId=challan_id, photoId=photo, boxId=box, key=l["key"], qty=l["qty"])
    p.call("dispatch.confirm", challanId=challan_id)
