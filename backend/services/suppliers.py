"""The companies invoices come from: their usual name, totals, website and logo."""

import io
from urllib.parse import quote

from bson import Binary, ObjectId

from ..core import Actor, invalid, not_found, now, stamp
from ..rules.quantity import round_qty
from ..rules.reconcile import progress_of
from ..rules.supplier import supplier_key, website_domain
from .collate import text_key
from .files import FileStore, read_file_for
from .invoices import received_by_line, summarise

MAX_INVOICES = 2000


def google_favicon(domain: str) -> bytes | None:
    """
    A company's icon for its web address. The app only ever asks Google's public favicon service,
    never the company's own server, so a typed address can't make the server call somewhere it
    shouldn't.
    """
    import httpx

    response = httpx.get(f"https://www.google.com/s2/favicons?domain={quote(domain, safe='')}&sz=256", timeout=8, follow_redirects=True)
    if response.status_code >= 400 or not response.headers.get("content-type", "").startswith("image/"):
        return None
    data = response.content
    return data if 0 < len(data) < 2_000_000 else None


def _tidy_logo(data: bytes, minimum_side: int) -> bytes | None:
    """A square PNG on a transparent background, the same size for every company."""
    from PIL import Image

    try:
        image = Image.open(io.BytesIO(data))
        image.load()
        # Google answers an unknown site with a tiny generic globe, which is worse than initials.
        if min(image.size) < minimum_side:
            return None
        image = image.convert("RGBA")
        image.thumbnail((160, 160), Image.LANCZOS) if max(image.size) > 160 else None
        scale = min(160 / image.width, 160 / image.height)
        if scale != 1:
            image = image.resize((max(1, round(image.width * scale)), max(1, round(image.height * scale))), Image.LANCZOS)
        canvas = Image.new("RGBA", (160, 160), (0, 0, 0, 0))
        canvas.paste(image, ((160 - image.width) // 2, (160 - image.height) // 2), image)
        out = io.BytesIO()
        canvas.save(out, "PNG")
        return out.getvalue()
    except Exception:  # noqa: BLE001
        return None


def _team_invoices(db, actor: Actor) -> list[dict]:
    invoices = list(db.invoices.find({"teamId": actor.team_id, "status": {"$in": ["draft", "confirmed"]}}, {"reading": 0}).sort("updatedAt", -1).limit(MAX_INVOICES))
    received = received_by_line(db, actor, [i["_id"] for i in invoices])
    return [summarise(i, received) for i in invoices]


def _usual_name(invoices: list[dict]) -> str:
    """The spelling used on most of a company's invoices. On a tie, normal capitals beat ALL CAPS."""
    counts: dict[str, int] = {}
    for i in invoices:
        counts[i["supplier"].strip()] = counts.get(i["supplier"].strip(), 0) + 1

    def shouty(name: str) -> int:
        return 1 if name == name.upper() else 0

    best = ""
    for name, n in counts.items():
        m = counts.get(best, 0)
        if not best or n > m or (n == m and shouty(name) < shouty(best)):
            best = name
    return best or "Supplier not read yet"


def logo_url(key: str, logo: dict | None) -> str | None:
    # Changes whenever the logo does, so browsers fetch a new one.
    return f"/api/suppliers/{quote(key, safe='')}/logo?v={int(logo['at'].timestamp() * 1000)}" if logo else None


def _company_of(key: str, invoices: list[dict], doc: dict | None) -> dict:
    def total(k: str) -> float:
        return round_qty(sum(i["totals"][k] for i in invoices))

    confirmed = [i for i in invoices if i["status"] == "confirmed"]
    dates = sorted(i["invoiceDate"] for i in invoices if i["invoiceDate"])
    return {
        "key": key,
        "name": _usual_name(invoices),
        "website": (doc or {}).get("website"),
        "logo": logo_url(key, (doc or {}).get("logo")),
        "invoiceCount": len(invoices),
        "toReview": len(invoices) - len(confirmed),
        "progress": progress_of([dict(i["totals"]) for i in confirmed]),
        "totals": {"ordered": total("ordered"), "received": total("received"), "pending": total("pending"), "excess": total("excess")},
        "latest": dates[-1] if dates else None,
    }


def list_suppliers(db, actor: Actor) -> list[dict]:
    invoices = _team_invoices(db, actor)
    groups: dict[str, list[dict]] = {}
    for i in invoices:
        groups.setdefault(i["supplierKey"], []).append(i)
    docs = {d["key"]: d for d in db.suppliers.find({"teamId": actor.team_id}, {"logo.png": 0})}
    companies = [_company_of(key, items, docs.get(key)) for key, items in groups.items()]
    # Companies needing attention first, then the most recently invoiced.
    companies.sort(key=lambda c: (-c["toReview"], _Desc(c["latest"] or ""), text_key(c["name"])))
    return companies


class _Desc:
    """Sorts strings in reverse inside an otherwise ascending key."""

    def __init__(self, value: str):
        self.value = value

    def __lt__(self, other: "_Desc") -> bool:
        return self.value > other.value

    def __eq__(self, other: object) -> bool:
        return isinstance(other, _Desc) and self.value == other.value


def get_supplier(db, actor: Actor, key: str) -> dict:
    invoices = [i for i in _team_invoices(db, actor) if i["supplierKey"] == key]
    if not invoices:
        raise not_found("This supplier has no invoices in your team.")
    doc = db.suppliers.find_one({"teamId": actor.team_id, "key": key}, {"logo.png": 0})
    return {**_company_of(key, invoices, doc), "invoices": invoices}


def _save(db, actor: Actor, key: str, change: dict) -> None:
    on_insert = {"_id": ObjectId(), "teamId": actor.team_id, "key": key}
    if "website" not in change:
        on_insert["website"] = None
    if "logo" not in change:
        on_insert["logo"] = None
    db.suppliers.update_one({"teamId": actor.team_id, "key": key}, {"$set": {**change, "updated": stamp(actor)}, "$setOnInsert": on_insert}, upsert=True)


def _require_supplier(db, actor: Actor, key: str) -> None:
    if not any(i["supplierKey"] == key for i in _team_invoices(db, actor)):
        raise not_found("This supplier has no invoices in your team.")


def set_website(db, actor: Actor, key: str, website: str, fetch_logo) -> dict:
    """Saves the website and fetches its logo. A website without a findable logo is still saved."""
    _require_supplier(db, actor, key)
    if not website.strip():
        _save(db, actor, key, {"website": None})
        return {"logoFound": False}
    domain = website_domain(website)
    if not domain:
        raise invalid("Enter a web address like autonics.com.")
    try:
        raw = fetch_logo(domain)
        png = _tidy_logo(raw, 32) if raw else None
    except Exception:  # noqa: BLE001 - no network, or the service is down: keep the website, try again later
        png = None
    current = db.suppliers.find_one({"teamId": actor.team_id, "key": key}, {"logo.source": 1})
    # An uploaded logo is a person's choice and is never replaced by a fetched one.
    keep_upload = ((current or {}).get("logo") or {}).get("source") == "upload"
    change: dict = {"website": domain}
    if not keep_upload and png:
        change["logo"] = {"png": Binary(png), "source": "website", "at": now()}
    _save(db, actor, key, change)
    return {"logoFound": png is not None}


def set_logo_from_file(db, store: FileStore, actor: Actor, key: str, file_id: str) -> None:
    _require_supplier(db, actor, key)
    file = read_file_for(db, store, actor, file_id)
    if not file or not file["mime"].startswith("image/"):
        raise invalid("Choose a JPEG, PNG or WebP image for the logo.")
    png = _tidy_logo(file["bytes"], 1)
    if not png:
        raise invalid("That image couldn't be read. Try another one.")
    _save(db, actor, key, {"logo": {"png": Binary(png), "source": "upload", "at": now()}})


def remove_logo(db, actor: Actor, key: str) -> None:
    _require_supplier(db, actor, key)
    _save(db, actor, key, {"logo": None})


def logo_bytes(db, actor: Actor, key: str) -> bytes | None:
    doc = db.suppliers.find_one({"teamId": actor.team_id, "key": key})
    return bytes(doc["logo"]["png"]) if doc and doc.get("logo") else None
