"""
What each API call answers with. The client's TypeScript types are generated from these
(python -m backend.api.typescript), and the tests check real answers against them.
"""

from typing import Literal, NotRequired, TypedDict


class Me(TypedDict):
    name: str
    role: Literal["owner", "member"]


class Signup(TypedDict):
    needsCode: bool


class EmailIntake(TypedDict):
    createdAt: str
    lastAt: str | None
    lastFrom: str


class Member(TypedDict):
    id: str
    name: str
    role: Literal["owner", "member"]
    you: bool
    email: str
    joined: str | None
    lastSignIn: str | None
    blocked: bool


class ActivityEntry(TypedDict):
    id: str
    at: str
    userId: str
    name: str
    text: str
    link: str


class ActivityPage(TypedDict):
    entries: list[ActivityEntry]
    more: str | None


class SignInEntry(TypedDict):
    id: str
    at: str
    userId: str
    name: str
    email: str
    event: Literal["signed_in", "wrong_password", "blocked", "signed_out", "joined", "password_changed", "password_reset"]
    ip: str
    device: str


class SignInPage(TypedDict):
    entries: list[SignInEntry]


class Account(TypedDict):
    name: str
    email: str
    role: Literal["owner", "member"]
    teamName: str
    inviteCode: str | None
    inviteExpires: str | None
    emailIntake: EmailIntake | None
    members: list[Member]


class Balance(TypedDict):
    ordered: float
    received: float
    pending: float
    excess: float


Progress = Literal["not-started", "partial", "complete", "excess"]


class InvoiceSummary(TypedDict):
    id: str
    status: Literal["draft", "confirmed"]
    supplier: str
    supplierKey: str
    fromEmail: bool
    invoiceNumber: str
    invoiceDate: str | None
    lineCount: int
    progress: Progress
    totals: Balance


class InvoiceList(TypedDict):
    more: bool
    invoices: list[InvoiceSummary]


class InvoiceLine(TypedDict):
    id: str
    productCode: str
    description: str
    orderedQty: float | None
    unit: str
    serials: list[str]
    balance: Balance


class FileRef(TypedDict):
    id: str
    mime: str
    name: str


class DuplicateFile(TypedDict):
    id: str
    invoiceNumber: str


class Printed(TypedDict):
    quantity: float
    unit: str


class ReadingLine(TypedDict):
    lineId: str
    productCode: str
    orderedQty: float | None
    printed: Printed | None


class Reading(TypedDict):
    supplier: str
    invoiceNumber: str
    invoiceDate: str | None
    lines: list[ReadingLine]
    total: float | None
    text: str


class FoundLine(TypedDict):
    productCode: str
    description: str
    orderedQty: float | None
    serials: list[str]


class Found(TypedDict):
    """What a text would be read as, before anything is saved."""

    supplier: str
    invoiceNumber: str
    invoiceDate: str | None
    lines: list[FoundLine]
    total: float | None


class StampView(TypedDict):
    name: str
    at: str


class HistoryEntry(TypedDict):
    action: Literal["confirmed", "reopened", "discarded"]
    name: str
    at: str


# "from" is a Python keyword, so this one is declared with the functional form.
FromEmail = TypedDict("FromEmail", {"from": str, "subject": str, "sentAt": str | None})


class Invoice(TypedDict):
    id: str
    status: Literal["draft", "confirmed"]
    version: int
    supplier: str
    invoiceNumber: str
    invoiceDate: str | None
    lines: list[InvoiceLine]
    file: FileRef | None
    duplicateFileOf: DuplicateFile | None
    reading: Reading | None
    created: StampView
    history: list[HistoryEntry]
    fromEmail: FromEmail | None


class Company(TypedDict):
    key: str
    name: str
    website: str | None
    logo: str | None
    invoiceCount: int
    toReview: int
    progress: Progress
    totals: Balance
    latest: str | None


class CompanyWithInvoices(Company):
    invoices: list[InvoiceSummary]


class LogoFound(TypedDict):
    logoFound: bool


class StockRow(TypedDict):
    key: str
    code: str
    name: str
    onHand: float
    reserved: float
    available: float
    onTrial: float
    supplier: str
    supplierKey: str
    otherSuppliers: int
    logo: str | None
    unitsPerBox: float
    lastReceivedAt: str


class StockList(TypedDict):
    products: list[StockRow]
    units: float


class Trial(TypedDict):
    id: str
    number: str
    date: str
    company: str
    status: str
    qty: float


class LinkRef(TypedDict):
    id: str
    number: str


class BatchRef(TypedDict):
    id: str
    name: str


class StockMove(TypedDict):
    id: str
    kind: Literal["received", "receipt_voided", "sent_out", "sent_out_changed", "dispatch_undone", "challan_removed"]
    qty: float
    at: StampView
    day: str | None
    reason: str
    party: str
    backfilled: bool
    invoice: LinkRef | None
    batch: BatchRef | None
    challan: LinkRef | None


class ProductStock(TypedDict):
    key: str
    code: str
    name: str
    codes: list[str]
    onHand: float
    reserved: float
    available: float
    unitsPerBox: float
    supplier: str
    supplierKey: str
    logo: str | None
    suppliers: int
    firstReceivedAt: str
    trials: list[Trial]
    moves: list[StockMove]


class StockCheck(TypedDict):
    ok: bool
    problems: list[str]
    receipts: int
    products: int
    unsynced: int


class StockFix(TypedDict):
    added: int
    removed: int


StatusKind = Literal["billed", "trial", "returned", "used", "other", "none"]
LineStock = Literal["out", "on-trial", "came-back", "awaiting-dispatch", "not-received", "before-stock", "unclear", "not-packed"]
DispatchState = Literal["register", "waiting", "packing", "dispatched"]


class ChallanRow(TypedDict):
    id: str
    number: str
    date: str
    company: str
    status: str
    statusKind: StatusKind
    salesPerson: str
    lines: int
    units: float
    out: float
    onTrial: float
    unclear: int
    models: str
    dispatch: DispatchState
    changed: bool
    cameBack: bool


class ChallanImport(TypedDict):
    at: StampView
    fileName: str
    challans: int
    added: int
    changed: int
    problems: list[str]


class ChallanList(TypedDict):
    challans: list[ChallanRow]
    lastImport: ChallanImport | None


class ChallanLine(TypedDict):
    key: str
    model: str
    qty: float | None
    serials: list[str]
    rows: list[int]
    note: str
    productKey: str | None
    stock: LineStock
    sent: float | None
    name: str
    supplier: str
    supplierKey: str
    logo: str | None


class Challan(TypedDict):
    id: str
    number: str
    date: str
    company: str
    status: str
    statusKind: StatusKind
    salesPerson: str
    updated: StampView
    dispatch: DispatchState
    changes: list[str]
    lines: list[ChallanLine]


class DispatchProduct(TypedDict):
    key: str
    model: str
    name: str
    required: float | None
    packed: float


class DispatchItem(TypedDict):
    key: str
    model: str
    qty: float


class DispatchBox(TypedDict):
    id: str
    items: list[DispatchItem]


class DispatchPhoto(TypedDict):
    id: str
    fileId: str
    removed: bool
    boxes: list[DispatchBox]


class DispatchUndo(TypedDict):
    confirmed: StampView
    by: StampView


class Dispatch(TypedDict):
    challanId: str
    state: DispatchState
    products: list[DispatchProduct]
    photos: list[DispatchPhoto]
    problems: list[str]
    ready: bool
    started: StampView | None
    confirmed: StampView | None
    undone: list[DispatchUndo]
    trial: bool
    changes: list[str]
    markedSent: StampView | None


class TrialLine(TypedDict):
    model: str
    name: str
    qty: float | None
    productKey: str | None


class TrialChallan(TypedDict):
    id: str
    number: str
    date: str
    status: str
    salesPerson: str
    dispatch: DispatchState
    since: str
    daysOut: int
    units: float
    lines: list[TrialLine]


class TrialCustomer(TypedDict):
    company: str
    units: float
    daysOut: int
    challans: list[TrialChallan]


class TrialList(TypedDict):
    customers: list[TrialCustomer]
    units: float
    challans: int


class RegisterImport(TypedDict):
    challans: int
    added: int
    changed: int
    unchanged: int
    problems: list[str]


class InvoiceRef(TypedDict):
    id: str
    invoiceNumber: str
    supplier: str
    totals: Balance


class BatchCount(TypedDict):
    id: str
    name: str
    items: int


class PickedInvoices(TypedDict):
    count: int
    shown: list[InvoiceRef]


class PickedBatches(TypedDict):
    count: int
    shown: list[BatchCount]


class Overview(TypedDict):
    toReview: PickedInvoices
    uncounted: PickedBatches
    waitingForInvoice: PickedBatches
    excess: PickedInvoices
    pending: PickedInvoices


class ProductRow(TypedDict):
    productCode: str
    description: str
    ordered: float
    received: float
    pending: float
    excess: float
    invoiceCount: int


class TrainingStats(TypedDict):
    marked: int
    stored: int
    keptForTraining: bool


class BatchInvoiceRef(TypedDict):
    id: str
    supplier: str
    invoiceNumber: str
    status: Literal["draft", "confirmed"]


class BatchRow(TypedDict):
    id: str
    name: str
    sample: bool
    createdAt: str
    invoice: BatchInvoiceRef | None
    items: int
    confirmed: int
    toReview: int


class LabelRect(TypedDict):
    x: float
    y: float
    w: float
    h: float
    angle: NotRequired[float]


class BoxesSeen(TypedDict):
    count: int
    by: Literal["labels", "qr", "text", "marked"]
    spots: list[LabelRect]
    turns: int


class Duplicate(TypedDict):
    countedAlready: bool


class Allocation(TypedDict):
    invoiceLineId: str
    qty: float


class Voided(TypedDict):
    name: str
    at: str
    reason: str


class Receipt(TypedDict):
    id: str
    status: Literal["confirmed", "voided"]
    total: float
    unit: str
    invoiceLineId: str
    allocations: list[Allocation]
    confirmed: StampView
    voided: Voided | None


class Item(TypedDict):
    id: str
    fileId: str | None
    photoRemoved: bool
    state: Literal["unread", "read", "edited"]
    sample: bool
    boxesSeen: BoxesSeen | None
    duplicate: Duplicate | None
    productCode: str
    productName: str
    manufacturer: str
    batchCode: str
    barcode: str
    unitsPerBox: float
    perBoxSource: Literal["printed", "assumed", "entered"]
    boxes: int
    total: float
    unit: str
    invoiceLineId: str | None
    readAs: str | None
    suggestedLineId: str | None
    receipt: Receipt | None
    voided: list[Receipt]


class BatchInvoice(BatchInvoiceRef):
    lines: list[InvoiceLine]


class Batch(TypedDict):
    id: str
    name: str
    sample: bool
    createdAt: str
    createdBy: str | None
    invoice: BatchInvoice | None
    items: list[Item]


class Confirmed(TypedDict):
    alreadyConfirmed: bool
    receipt: Receipt


class Storage(TypedDict):
    """How full the database is, for the owner. `limit` is the free plan's, in bytes."""

    used: int
    limit: int
    photos: int


class Upload(TypedDict):
    id: str
    mime: str
