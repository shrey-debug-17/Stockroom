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


TrialState = Literal["to-pack", "out", "part-returned", "part-sold", "bill", "returned", "sold", "unclear"]


class Trial(TypedDict):
    """A product out with a customer on trial."""

    id: str
    number: str
    date: str
    company: str
    status: str
    state: TrialState
    since: str
    qty: float


class LinkRef(TypedDict):
    id: str
    number: str


class BatchRef(TypedDict):
    id: str
    name: str


class StockMove(TypedDict):
    id: str
    kind: Literal[
        "received", "receipt_voided", "trial_out", "sent_out", "sent_out_changed", "trial_back", "trial_back_undone", "bill_out", "bill_undone", "dispatch_undone", "challan_removed"
    ]
    qty: float
    at: StampView
    day: str | None
    reason: str
    party: str
    backfilled: bool
    invoice: LinkRef | None
    batch: BatchRef | None
    challan: LinkRef | None
    bill: LinkRef | None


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


ChallanKind = Literal["trial", "rts", "bill", "other", "mixed", ""]
LineStock = Literal[
    "choose", "return-of", "not-received", "stays", "unclear", "awaiting-dispatch", "not-packed", "before-stock", "on-trial", "sold", "came-back", "out"
]
DispatchState = Literal["register", "waiting", "packing", "dispatched", "none"]


class TrialTotals(TypedDict):
    """Units of a challan that are, or were, on trial. `state` is empty for a challan that isn't a trial."""

    state: TrialState | Literal[""]
    sent: float
    back: float
    sold: float
    out: float
    toBill: float
    since: str
    unclear: int


class ChallanRow(TypedDict):
    id: str
    number: str
    date: str
    company: str
    status: str
    kind: ChallanKind
    ask: bool
    salesPerson: str
    lines: int
    units: float
    trial: TrialTotals
    unclear: int
    models: str
    dispatch: DispatchState
    changed: bool


class ChallanImport(TypedDict):
    at: StampView
    fileName: str
    challans: int
    added: int
    changed: int
    problems: list[str]


class ChallanList(TypedDict):
    challans: list[ChallanRow]
    toChoose: int
    lastImport: ChallanImport | None


class LineRemark(TypedDict):
    remark: str
    qty: float | None


class ChallanLine(TypedDict):
    key: str
    model: str
    qty: float | None
    serials: list[str]
    rows: list[int]
    note: str
    remarks: list[LineRemark]
    dropped: bool
    productKey: str | None
    stock: LineStock
    sent: float
    back: float
    sold: float
    out: float
    took: float
    put: float
    name: str
    supplier: str
    supplierKey: str
    logo: str | None


class KindOf(TypedDict):
    """What one remark on a challan was taken to mean, and by whom."""

    remark: str
    kind: Literal["trial", "rts", "bill", "other", ""]
    how: Literal["read", "chosen", "same"]
    goods: Literal["pack", "left", "stay", ""]
    note: str
    by: StampView | None


class MovedGoods(TypedDict):
    model: str
    qty: float


class ChallanEvent(TypedDict):
    what: Literal["added", "chosen", "dispatched", "marked", "left", "returned", "returned-register", "returned-challan", "sold"]
    at: StampView
    id: str
    items: list[MovedGoods]
    note: str
    number: str
    link: str
    undone: StampView | None


class Challan(TypedDict):
    id: str
    number: str
    date: str
    company: str
    status: str
    kind: ChallanKind
    ask: bool
    kinds: list[KindOf]
    salesPerson: str
    updated: StampView
    dispatch: DispatchState
    trial: TrialTotals
    returnOf: LinkRef | None
    changes: list[str]
    notes: list[str]
    history: list[ChallanEvent]
    lines: list[ChallanLine]


class ChoiceMatch(TypedDict):
    """A trial that a return can be of."""

    id: str
    number: str
    date: str
    company: str
    goods: list[str]


class ChoiceChallan(TypedDict):
    id: str
    number: str
    date: str
    company: str
    products: list[str]
    units: float
    matches: list[ChoiceMatch]


class ChoiceGroup(TypedDict):
    """Challans with the same remark, which a person has to say the meaning of."""

    remark: str
    hint: Literal["trial", "rts", "bill", "other", ""]
    goods: Literal["pack", "left", "stay", ""]
    why: str
    note: str
    which: bool
    challans: list[ChoiceChallan]


class Waiting(TypedDict):
    """Challans nobody has sorted yet, and billed trials whose bill isn't uploaded."""

    sort: int
    bills: int


class Choices(TypedDict):
    groups: list[ChoiceGroup]
    challans: int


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
    said: Literal["bill", "rts", ""]
    changes: list[str]
    markedSent: StampView | None


class TrialLine(TypedDict):
    model: str
    name: str
    productKey: str | None
    qty: float | None
    sent: float
    back: float
    sold: float
    out: float


class TrialRow(TypedDict):
    id: str
    number: str
    date: str
    company: str
    status: str
    salesPerson: str
    ask: bool
    dispatch: DispatchState
    daysOut: int
    trial: TrialTotals
    units: float
    bills: list[LinkRef]
    closedWithout: bool
    lines: list[TrialLine]


class TrialCounts(TypedDict):
    open: int
    toPack: int
    bill: int
    returned: int
    sold: int
    all: int


class TrialList(TypedDict):
    trials: list[TrialRow]
    more: bool
    counts: TrialCounts
    out: float
    toBill: float
    customers: int
    toChoose: int


class SortedAs(TypedDict):
    trial: int
    rts: int
    bill: int
    other: int
    mixed: int
    ask: int


class RegisterImport(TypedDict):
    challans: int
    added: int
    changed: int
    unchanged: int
    sorted: SortedAs
    toChoose: int
    problems: list[str]


BillState = Literal["unread", "check", "ready", "part", "done"]


class LabelRect(TypedDict):
    x: float
    y: float
    w: float
    h: float
    angle: NotRequired[float]


class BoxesSeen(TypedDict):
    count: int
    by: Literal["model", "labels", "qr", "text", "marked"]
    spots: list[LabelRect]
    turns: int


class BillAdded(TypedDict):
    id: str
    existing: bool


class BillRow(TypedDict):
    id: str
    number: str
    date: str | None
    customer: str
    state: BillState
    packing: bool
    products: int
    units: float
    left: float
    names: list[str]
    added: StampView
    last: StampView | None


class BillList(TypedDict):
    bills: list[BillRow]
    more: bool


class BillProduct(TypedDict):
    key: str
    code: str
    name: str
    onHand: float


class BillLine(TypedDict):
    """`codes`: folded codes its labels can carry, and `barcodes`: product numbers in their barcodes, for the phone to look for on a photo."""

    id: str
    code: str
    description: str
    qty: float | None
    printed: Printed | None
    serials: list[str]
    product: BillProduct | None
    chosen: bool
    codes: list[str]
    barcodes: list[str]
    sent: float
    used: float
    left: float
    found: float
    state: Literal["sent", "over", "matched", "short", "missing"]


class BillPhotoItem(TypedDict):
    line: str
    name: str
    qty: float
    boxes: int | None
    perBox: float | None
    perBoxFrom: Literal["printed", "known", "assumed", "entered"]


class UnsureLabel(TypedDict):
    """A label that is another product, or (`like`) one character away from a line of the bill."""

    read: str
    boxes: int
    qty: float
    like: str | None


class BillPhoto(TypedDict):
    """`unread` labels are in the quantity where `counted`, on a photo of one product."""

    id: str
    fileId: str
    removed: bool
    state: Literal["reading", "read", "checked"]
    items: list[BillPhotoItem]
    unknown: list[UnsureLabel]
    unread: int
    counted: bool
    spots: BoxesSeen | None


class SentLine(TypedDict):
    line: str
    name: str
    qty: float


class BillDispatch(TypedDict):
    id: str
    at: StampView
    undone: StampView | None
    items: list[SentLine]
    photos: list[BillPhoto]


class BillUse(TypedDict):
    """A trial that this bill closed."""

    id: str
    number: str
    at: StampView
    saleId: str
    units: float


class BillTrialRow(TypedDict):
    key: str
    model: str
    name: str
    sent: float
    out: float
    billed: float
    line: str | None
    sure: bool
    qty: float


class BillTrial(TypedDict):
    id: str
    number: str
    date: str
    company: str
    status: str
    state: TrialState
    sameCustomer: bool
    rows: list[BillTrialRow]


class Bill(TypedDict):
    id: str
    kind: Literal["trial", "direct"]
    status: Literal["unread", "check", "ready"]
    state: BillState
    version: int
    number: str
    date: str | None
    customer: str
    seller: str
    total: float | None
    file: FileRef | None
    locked: bool
    lines: list[BillLine]
    photos: list[BillPhoto]
    problems: list[str]
    ready: Literal["", "part", "all"]
    sent: list[BillDispatch]
    added: StampView
    uses: list[BillUse]
    trial: BillTrial | None
    maybeOnTrial: list[ChoiceMatch]
    notOurs: str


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


class ChallanRef(TypedDict):
    id: str
    number: str
    company: str


class PickedChallans(TypedDict):
    count: int
    shown: list[ChallanRef]


class Overview(TypedDict):
    """`toSort`: challans a person has to tell apart. `toBill`: trials whose bill isn't uploaded yet."""

    toReview: PickedInvoices
    uncounted: PickedBatches
    waitingForInvoice: PickedBatches
    toSort: int
    toBill: PickedChallans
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
