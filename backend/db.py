"""The MongoDB collections, their indexes, and transactions. Documents keep the TypeScript version's shapes."""

import threading
from typing import Any, Callable, TypeVar

import gridfs
from pymongo import ASCENDING, DESCENDING, MongoClient
from pymongo.client_session import ClientSession
from pymongo.errors import DuplicateKeyError, OperationFailure
from pymongo.read_concern import ReadConcern
from pymongo.read_preferences import ReadPreference
from pymongo.write_concern import WriteConcern

T = TypeVar("T")

COLLECTIONS = {
    "teams": "teams",
    "users": "users",
    "sessions": "sessions",
    "files": "files",
    "invoices": "invoices",
    "batches": "receivingBatches",
    "photos": "receivingPhotos",
    "receipts": "receipts",
    "suppliers": "suppliers",
    "products": "products",
    "stock": "stock",
    "stock_moves": "stockMoves",
    "challans": "challans",
    "challan_imports": "challanImports",
    "dispatches": "dispatches",
    "bills": "bills",
    "activity": "activity",
    "signins": "signins",
}


class Collections:
    """Every collection by name, and `transaction`. Services take one of these."""

    def __init__(self, client: MongoClient, db_name: str):
        self.client = client
        self.db = client[db_name]
        for attr, name in COLLECTIONS.items():
            setattr(self, attr, self.db[name])

    def transaction(self, work: Callable[[ClientSession], T]) -> T:
        """
        Runs `work` as one transaction: every write in it lands, or none does. Pass `session` to
        every read and write inside. It is retried from the start on a write conflict, so it must
        read what it needs again rather than rely on values from outside.
        """
        with self.client.start_session() as session:
            return session.with_transaction(
                work,
                read_concern=ReadConcern("snapshot"),
                write_concern=WriteConcern("majority"),
                read_preference=ReadPreference.PRIMARY,
            )

    def file_bucket(self) -> gridfs.GridFSBucket:
        """Holds file contents when FILE_STORE is "mongodb"."""
        return gridfs.GridFSBucket(self.db, bucket_name="fileContents")


def create_indexes(c: Any) -> None:
    """Safe to run repeatedly: existing indexes are left alone. The same indexes the TypeScript version made."""
    c.teams.create_index([("inviteCode", ASCENDING)], unique=True)
    c.users.create_index([("email", ASCENDING)], unique=True)
    c.sessions.create_index([("expiresAt", ASCENDING)], expireAfterSeconds=0)
    c.sessions.create_index([("userId", ASCENDING)])
    c.files.create_index([("teamId", ASCENDING), ("sha256", ASCENDING)])
    c.invoices.create_index([("teamId", ASCENDING), ("status", ASCENDING), ("updatedAt", DESCENDING)])
    c.invoices.create_index([("teamId", ASCENDING), ("invoiceNumber", ASCENDING)])
    c.invoices.create_index([("teamId", ASCENDING), ("lines.productCode", ASCENDING)])
    c.invoices.create_index(
        [("teamId", ASCENDING), ("identity", ASCENDING)],
        unique=True,
        partialFilterExpression={"status": "confirmed"},
        name="one_confirmed_copy_per_invoice",
    )
    c.batches.create_index([("teamId", ASCENDING), ("createdAt", DESCENDING)])
    c.suppliers.create_index([("teamId", ASCENDING), ("key", ASCENDING)], unique=True)
    # The same email attachment, sent twice by the mailbox script, makes one invoice.
    c.invoices.create_index(
        [("teamId", ASCENDING), ("source.mailKey", ASCENDING)], unique=True, partialFilterExpression={"source.mailKey": {"$exists": True}}
    )
    c.teams.create_index([("intake.keyHash", ASCENDING)], unique=True, partialFilterExpression={"intake.keyHash": {"$exists": True}})
    c.batches.create_index([("teamId", ASCENDING), ("invoiceId", ASCENDING)])
    c.photos.create_index([("teamId", ASCENDING), ("batchId", ASCENDING), ("createdAt", ASCENDING)])
    c.photos.create_index([("teamId", ASCENDING), ("sha256", ASCENDING)])
    c.photos.create_index(
        [("teamId", ASCENDING), ("seedKey", ASCENDING)],
        unique=True,
        partialFilterExpression={"seedKey": {"$type": "string"}},
        name="one_sample_per_team",
    )
    c.receipts.create_index([("teamId", ASCENDING), ("invoiceId", ASCENDING), ("invoiceLineId", ASCENDING), ("status", ASCENDING)])
    c.receipts.create_index([("teamId", ASCENDING), ("batchId", ASCENDING)])
    # The guarantee behind "confirming twice never counts twice", even for simultaneous taps.
    c.receipts.create_index(
        [("photoId", ASCENDING)], unique=True, partialFilterExpression={"status": "confirmed"}, name="one_active_receipt_per_photo"
    )
    c.products.create_index([("teamId", ASCENDING), ("key", ASCENDING)], unique=True)
    c.products.create_index([("teamId", ASCENDING), ("codes", ASCENDING)])
    c.stock.create_index([("teamId", ASCENDING), ("productKey", ASCENDING), ("locationId", ASCENDING)], unique=True)
    # The guarantee behind "stock never counts the same event twice".
    c.stock_moves.create_index([("teamId", ASCENDING), ("sourceKey", ASCENDING)], unique=True, name="one_entry_per_event")
    c.stock_moves.create_index([("teamId", ASCENDING), ("productKey", ASCENDING), ("at.at", DESCENDING)])
    # Uploading the register again updates each challan instead of adding it twice.
    c.challans.create_index([("teamId", ASCENDING), ("identity", ASCENDING)], unique=True)
    c.challans.create_index([("teamId", ASCENDING), ("date", DESCENDING)])
    c.challan_imports.create_index([("teamId", ASCENDING), ("at.at", DESCENDING)])
    # One dispatch per challan, so two phones packing the same challan add to the same one.
    c.dispatches.create_index([("teamId", ASCENDING), ("challanId", ASCENDING)], unique=True, name="one_dispatch_per_challan")
    c.dispatches.create_index([("status", ASCENDING), ("photos.fileId", ASCENDING)])
    # The trials still out, those to be billed, and the challans a person has to tell apart.
    c.challans.create_index([("teamId", ASCENDING), ("trial.state", ASCENDING)], partialFilterExpression={"trial.state": {"$exists": True}})
    c.challans.create_index([("teamId", ASCENDING), ("ask", ASCENDING)], partialFilterExpression={"ask": True})
    # The guarantee behind "a bill's goods go out once": the same number in the same year is one bill.
    c.bills.create_index([("teamId", ASCENDING), ("identity", ASCENDING)], unique=True, partialFilterExpression={"identity": {"$type": "string"}}, name="one_copy_per_bill")
    c.bills.create_index([("teamId", ASCENDING), ("sha256", ASCENDING)])
    c.bills.create_index([("teamId", ASCENDING), ("kind", ASCENDING), ("_id", DESCENDING)])
    c.bills.create_index([("fileId", ASCENDING)])
    c.bills.create_index([("packing.photos.fileId", ASCENDING)], partialFilterExpression={"packing.started": {"$exists": True}})
    c.stock_moves.create_index([("teamId", ASCENDING), ("source.dispatchId", ASCENDING)], partialFilterExpression={"source.dispatchId": {"$exists": True}})
    # The owner's logs, deleted by MongoDB once they're old, to keep the free database small.
    c.activity.create_index([("teamId", ASCENDING), ("_id", DESCENDING)])
    c.activity.create_index([("teamId", ASCENDING), ("userId", ASCENDING), ("_id", DESCENDING)])
    c.activity.create_index("at", expireAfterSeconds=400 * 24 * 3600, name="forget_old_activity")
    c.signins.create_index([("teamId", ASCENDING), ("_id", DESCENDING)])
    c.signins.create_index("at", expireAfterSeconds=180 * 24 * 3600, name="forget_old_signins")
    c.stock_moves.create_index(
        [("teamId", ASCENDING), ("source.challanId", ASCENDING)], partialFilterExpression={"source.challanId": {"$exists": True}}
    )


class Database:
    """One pooled client for the whole process; requests share it."""

    def __init__(self, uri: str, db_name: str):
        self.db_name = db_name
        # Without the last three, a database that stops answering would hold every request for ever.
        self.client: MongoClient = MongoClient(
            uri, appname="stockroom", tz_aware=True, serverSelectionTimeoutMS=5000, connectTimeoutMS=10_000, socketTimeoutMS=45_000, waitQueueTimeoutMS=15_000
        )
        self.collections = Collections(self.client, db_name)
        self._ready = False
        self._lock = threading.Lock()

    def ready(self) -> Collections:
        """Connected with indexes in place. A failed attempt is retried on the next call."""
        if not self._ready:
            with self._lock:
                if not self._ready:
                    create_indexes(self.collections)
                    self._ready = True
        return self.collections

    def ping(self) -> None:
        self.client[self.db_name].command("ping")

    def close(self) -> None:
        self.client.close()


def is_duplicate_key(error: BaseException, index: str | None = None) -> bool:
    if not isinstance(error, (DuplicateKeyError, OperationFailure)) or getattr(error, "code", None) != 11000:
        return False
    return index is None or index in str(error)
