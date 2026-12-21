"""
Invoices sent in from a mailbox. A small script in the team's Gmail account posts each PDF
attachment with the team's email key; Stockroom never holds a Gmail password or token.
The key is shown once when it is made and only its hash is stored, like a password.
"""

import hashlib
import logging
import secrets
from dataclasses import dataclass
from datetime import datetime

from bson import ObjectId

from ..core import Actor, AppError, iso, now, stamp
from ..db import is_duplicate_key
from ..rules.invoice_check import check_invoice
from ..rules.pdf_text import has_text, pdf_text
from .files import FileStore, save_file, sniff

log = logging.getLogger("stockroom")
KEY_PREFIX = "sr_mail_"


def _hash(key: str) -> str:
    return hashlib.sha256(key.encode()).hexdigest()


def create_intake_key(db, actor: Actor) -> str:
    if actor.role != "owner":
        raise AppError("FORBIDDEN", "Only the team owner can set up invoices from email.")
    key = KEY_PREFIX + secrets.token_urlsafe(24)
    db.teams.update_one({"_id": actor.team_id}, {"$set": {"intake": {"keyHash": _hash(key), "created": stamp(actor), "lastAt": None, "lastFrom": ""}}})
    return key


def remove_intake_key(db, actor: Actor) -> None:
    if actor.role != "owner":
        raise AppError("FORBIDDEN", "Only the team owner can turn off invoices from email.")
    db.teams.update_one({"_id": actor.team_id}, {"$unset": {"intake": ""}})


def intake_view(team: dict | None) -> dict | None:
    intake = (team or {}).get("intake")
    if not intake:
        return None
    return {"createdAt": iso(intake["created"]["at"]), "lastAt": iso(intake.get("lastAt")), "lastFrom": intake.get("lastFrom", "")}


def team_for_key(db, key: str) -> dict | None:
    """The team a key belongs to, or None for a wrong or turned-off key."""
    if not key.startswith(KEY_PREFIX) or len(key) > 100:
        return None
    return db.teams.find_one({"intake.keyHash": _hash(key)})


@dataclass
class MailDetails:
    mail_key: str
    """The message and attachment, so the same attachment sent twice makes one invoice."""
    sender: str
    subject: str
    sent_at: datetime | None
    file_name: str
    trusted: bool
    """The sender is on the script's list of supplier addresses."""


def receive_invoice(db, store: FileStore, team: dict, data: bytes, mail: MailDetails) -> dict:
    """{status: "created", invoiceId, read} | {status: "duplicate", invoiceId} | {status: "skipped", reason}."""
    from .invoices import apply_invoice_reading, create_invoice

    # Work done for email is signed as "Email", so the history shows how the invoice arrived.
    actor = Actor(user_id=team["_id"], team_id=team["_id"], name="Email", role="member")
    same_mail = db.invoices.find_one({"teamId": team["_id"], "source.mailKey": mail.mail_key}, {"_id": 1})
    if same_mail:
        return {"status": "duplicate", "invoiceId": str(same_mail["_id"])}

    # Decided before storing anything, and nothing about a skipped mail is kept, so a personal
    # PDF leaves no trace here. The reason goes back to the script's own log only.
    def skip(reason: str) -> dict:
        return {"status": "skipped", "reason": reason}

    if sniff(data) != "application/pdf":
        return skip("Only PDF invoices are taken from email.")
    text, heading = "", ""
    try:
        text, heading = pdf_text(data)
    except Exception as error:  # noqa: BLE001
        if "password" in str(error).lower():
            return skip("It is password-protected, as bank and card statements are.")
        log.error("Couldn't read the text of an emailed PDF: %s", error)
    if has_text(text):
        verdict = check_invoice(text)
        if not verdict["ok"]:
            return skip(verdict["reason"])
    elif not mail.trusted:
        # A scan can't be checked, so it is only taken from a supplier on the script's list.
        return skip("It is a scan, and the sender isn't on the script's list of suppliers (ONLY_FROM).")

    # The same PDF forwarded or re-sent in another mail is still one invoice.
    sha256 = hashlib.sha256(data).hexdigest()
    copies = [c["_id"] for c in db.files.find({"teamId": team["_id"], "sha256": sha256}, {"_id": 1})]
    same_pdf = (
        db.invoices.find_one({"teamId": team["_id"], "fileId": {"$in": copies}, "status": {"$ne": "discarded"}}, {"_id": 1}) if copies else None
    )
    if same_pdf:
        return {"status": "duplicate", "invoiceId": str(same_pdf["_id"])}

    file = save_file(db, store, actor, data, mail.file_name)
    try:
        invoice_id = create_invoice(
            db, actor, ObjectId(file["id"]),
            {"kind": "email", "from": mail.sender, "subject": mail.subject, "mailKey": mail.mail_key, "sentAt": mail.sent_at},
        )
    except Exception as error:
        # Two runs of the script sent the same attachment at the same moment.
        if not is_duplicate_key(error):
            raise
        _remove_file(db, store, team, file["id"])
        winner = db.invoices.find_one({"teamId": team["_id"], "source.mailKey": mail.mail_key}, {"_id": 1})
        return {"status": "duplicate", "invoiceId": str(winner["_id"])}

    # Invoices made by billing software carry their text, so they are filled in now. Scanned
    # ones are read on the phone when someone opens them.
    read = False
    if has_text(text):
        try:
            apply_invoice_reading(db, actor, ObjectId(invoice_id), {"full": text, "heading": heading}, False)
            read = True
        except Exception as error:  # noqa: BLE001
            log.error("Couldn't fill in an emailed invoice: %s", error)
        # Suppliers often send a fresh copy of an invoice already here. Its PDF differs byte
        # for byte, but it reads as the same supplier and invoice number.
        same = _same_invoice(db, team, ObjectId(invoice_id)) if read else None
        if same:
            db.invoices.delete_one({"_id": ObjectId(invoice_id), "teamId": team["_id"]})
            _remove_file(db, store, team, file["id"])
            return {"status": "duplicate", "invoiceId": same}
    db.teams.update_one({"_id": team["_id"]}, {"$set": {"intake.lastAt": now(), "intake.lastFrom": mail.sender[:200]}})
    return {"status": "created", "invoiceId": invoice_id, "read": read}


def _remove_file(db, store: FileStore, team: dict, file_id: str) -> None:
    saved = db.files.find_one_and_delete({"_id": ObjectId(file_id), "teamId": team["_id"]})
    if saved:
        store.remove(saved["storageKey"])


def _same_invoice(db, team: dict, id: ObjectId) -> str | None:
    fresh = db.invoices.find_one({"_id": id}, {"identity": 1, "supplier": 1, "invoiceNumber": 1})
    if not fresh or not fresh.get("supplier") or not fresh.get("invoiceNumber"):
        return None
    other = db.invoices.find_one(
        {"teamId": team["_id"], "_id": {"$ne": id}, "identity": fresh["identity"], "status": {"$ne": "discarded"}}, {"_id": 1}
    )
    return str(other["_id"]) if other else None
