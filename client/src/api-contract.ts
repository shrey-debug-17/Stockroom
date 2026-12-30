// Generated from backend/api/contract.py and backend/api/procedures.py by
// `python -m backend.api.typescript`. Don't edit it here: change the Python and run that again.
/* eslint-disable */

export interface Account {
  name: string;
  email: string;
  role: "owner" | "member";
  teamName: string;
  inviteCode: string | null;
  inviteExpires: string | null;
  emailIntake: EmailIntake | null;
  members: Member[];
}

export interface ActivityEntry {
  id: string;
  at: string;
  userId: string;
  name: string;
  text: string;
  link: string;
}

export interface ActivityPage {
  entries: ActivityEntry[];
  more: string | null;
}

export interface Allocation {
  invoiceLineId: string;
  qty: number;
}

export interface Balance {
  ordered: number;
  received: number;
  pending: number;
  excess: number;
}

export interface Batch {
  id: string;
  name: string;
  sample: boolean;
  createdAt: string;
  createdBy: string | null;
  invoice: BatchInvoice | null;
  items: Item[];
}

export interface BatchCount {
  id: string;
  name: string;
  items: number;
}

export interface BatchInvoice {
  id: string;
  supplier: string;
  invoiceNumber: string;
  status: "draft" | "confirmed";
  lines: InvoiceLine[];
}

export interface BatchInvoiceRef {
  id: string;
  supplier: string;
  invoiceNumber: string;
  status: "draft" | "confirmed";
}

export interface BatchRef {
  id: string;
  name: string;
}

export interface BatchRow {
  id: string;
  name: string;
  sample: boolean;
  createdAt: string;
  invoice: BatchInvoiceRef | null;
  items: number;
  confirmed: number;
  toReview: number;
}

export interface Bill {
  id: string;
  kind: "trial" | "direct";
  status: "unread" | "check" | "ready";
  state: "unread" | "check" | "ready" | "part" | "done";
  version: number;
  number: string;
  date: string | null;
  customer: string;
  seller: string;
  total: number | null;
  file: FileRef | null;
  locked: boolean;
  lines: BillLine[];
  photos: BillPhoto[];
  problems: string[];
  ready: "" | "part" | "all";
  sent: BillDispatch[];
  added: StampView;
  uses: BillUse[];
  trial: BillTrial | null;
  maybeOnTrial: ChoiceMatch[];
  notOurs: string;
}

export interface BillAdded {
  id: string;
  existing: boolean;
}

export interface BillDispatch {
  id: string;
  at: StampView;
  undone: StampView | null;
  items: SentLine[];
  photos: BillPhoto[];
}

export interface BillLine {
  id: string;
  code: string;
  description: string;
  qty: number | null;
  printed: Printed | null;
  serials: string[];
  product: BillProduct | null;
  chosen: boolean;
  codes: string[];
  barcodes: string[];
  sent: number;
  used: number;
  left: number;
  found: number;
  state: "sent" | "over" | "matched" | "short" | "missing";
}

export interface BillList {
  bills: BillRow[];
  more: boolean;
}

export interface BillPhoto {
  id: string;
  fileId: string;
  removed: boolean;
  state: "reading" | "read" | "checked";
  items: BillPhotoItem[];
  unknown: UnsureLabel[];
  unread: number;
  counted: boolean;
  spots: BoxesSeen | null;
}

export interface BillPhotoItem {
  line: string;
  name: string;
  qty: number;
  boxes: number | null;
  perBox: number | null;
  perBoxFrom: "printed" | "known" | "assumed" | "entered";
}

export interface BillProduct {
  key: string;
  code: string;
  name: string;
  onHand: number;
}

export interface BillRow {
  id: string;
  number: string;
  date: string | null;
  customer: string;
  state: "unread" | "check" | "ready" | "part" | "done";
  packing: boolean;
  products: number;
  units: number;
  left: number;
  names: string[];
  added: StampView;
  last: StampView | null;
}

export interface BillTrial {
  id: string;
  number: string;
  date: string;
  company: string;
  status: string;
  state: "to-pack" | "out" | "part-returned" | "part-sold" | "bill" | "returned" | "sold" | "unclear";
  sameCustomer: boolean;
  rows: BillTrialRow[];
}

export interface BillTrialRow {
  key: string;
  model: string;
  name: string;
  sent: number;
  out: number;
  billed: number;
  line: string | null;
  sure: boolean;
  qty: number;
}

export interface BillUse {
  id: string;
  number: string;
  at: StampView;
  saleId: string;
  units: number;
}

export interface BoxesSeen {
  count: number;
  by: "model" | "labels" | "qr" | "text" | "marked";
  spots: LabelRect[];
  turns: number;
}

export interface Challan {
  id: string;
  number: string;
  date: string;
  company: string;
  status: string;
  kind: "trial" | "rts" | "bill" | "other" | "mixed" | "";
  ask: boolean;
  kinds: KindOf[];
  salesPerson: string;
  updated: StampView;
  dispatch: "register" | "waiting" | "packing" | "dispatched" | "none";
  trial: TrialTotals;
  returnOf: LinkRef | null;
  changes: string[];
  notes: string[];
  history: ChallanEvent[];
  lines: ChallanLine[];
}

export interface ChallanEvent {
  what: "added" | "chosen" | "dispatched" | "marked" | "left" | "returned" | "returned-register" | "returned-challan" | "sold";
  at: StampView;
  id: string;
  items: MovedGoods[];
  note: string;
  number: string;
  link: string;
  undone: StampView | null;
}

export interface ChallanImport {
  at: StampView;
  fileName: string;
  challans: number;
  added: number;
  changed: number;
  problems: string[];
}

export interface ChallanLine {
  key: string;
  model: string;
  qty: number | null;
  serials: string[];
  rows: number[];
  note: string;
  remarks: LineRemark[];
  dropped: boolean;
  productKey: string | null;
  stock: "choose" | "return-of" | "not-received" | "stays" | "unclear" | "awaiting-dispatch" | "not-packed" | "before-stock" | "on-trial" | "sold" | "came-back" | "out";
  sent: number;
  back: number;
  sold: number;
  out: number;
  took: number;
  put: number;
  name: string;
  supplier: string;
  supplierKey: string;
  logo: string | null;
}

export interface ChallanList {
  challans: ChallanRow[];
  toChoose: number;
  lastImport: ChallanImport | null;
}

export interface ChallanRef {
  id: string;
  number: string;
  company: string;
}

export interface ChallanRow {
  id: string;
  number: string;
  date: string;
  company: string;
  status: string;
  kind: "trial" | "rts" | "bill" | "other" | "mixed" | "";
  ask: boolean;
  salesPerson: string;
  lines: number;
  units: number;
  trial: TrialTotals;
  unclear: number;
  models: string;
  dispatch: "register" | "waiting" | "packing" | "dispatched" | "none";
  changed: boolean;
}

export interface ChoiceChallan {
  id: string;
  number: string;
  date: string;
  company: string;
  products: string[];
  units: number;
  matches: ChoiceMatch[];
}

export interface ChoiceGroup {
  remark: string;
  hint: "trial" | "rts" | "bill" | "other" | "";
  goods: "pack" | "left" | "stay" | "";
  why: string;
  note: string;
  which: boolean;
  challans: ChoiceChallan[];
}

export interface ChoiceMatch {
  id: string;
  number: string;
  date: string;
  company: string;
  goods: string[];
}

export interface Choices {
  groups: ChoiceGroup[];
  challans: number;
}

export interface Company {
  key: string;
  name: string;
  website: string | null;
  logo: string | null;
  invoiceCount: number;
  toReview: number;
  progress: "not-started" | "partial" | "complete" | "excess";
  totals: Balance;
  latest: string | null;
}

export interface CompanyWithInvoices {
  key: string;
  name: string;
  website: string | null;
  logo: string | null;
  invoiceCount: number;
  toReview: number;
  progress: "not-started" | "partial" | "complete" | "excess";
  totals: Balance;
  latest: string | null;
  invoices: InvoiceSummary[];
}

export interface Confirmed {
  alreadyConfirmed: boolean;
  receipt: Receipt;
}

export interface Dispatch {
  challanId: string;
  state: "register" | "waiting" | "packing" | "dispatched" | "none";
  products: DispatchProduct[];
  photos: DispatchPhoto[];
  problems: string[];
  ready: boolean;
  started: StampView | null;
  confirmed: StampView | null;
  undone: DispatchUndo[];
  trial: boolean;
  said: "bill" | "rts" | "";
  changes: string[];
  markedSent: StampView | null;
}

export interface DispatchBox {
  id: string;
  items: DispatchItem[];
}

export interface DispatchItem {
  key: string;
  model: string;
  qty: number;
}

export interface DispatchPhoto {
  id: string;
  fileId: string;
  removed: boolean;
  boxes: DispatchBox[];
}

export interface DispatchProduct {
  key: string;
  model: string;
  name: string;
  required: number | null;
  packed: number;
}

export interface DispatchUndo {
  confirmed: StampView;
  by: StampView;
}

export interface Duplicate {
  countedAlready: boolean;
}

export interface DuplicateFile {
  id: string;
  invoiceNumber: string;
}

export interface EmailIntake {
  createdAt: string;
  lastAt: string | null;
  lastFrom: string;
}

export interface FileRef {
  id: string;
  mime: string;
  name: string;
}

export interface Found {
  supplier: string;
  invoiceNumber: string;
  invoiceDate: string | null;
  lines: FoundLine[];
  total: number | null;
}

export interface FoundLine {
  productCode: string;
  description: string;
  orderedQty: number | null;
  serials: string[];
}

export interface FromEmail {
  from: string;
  subject: string;
  sentAt: string | null;
}

export interface HistoryEntry {
  action: "confirmed" | "reopened" | "discarded";
  name: string;
  at: string;
}

export interface Invoice {
  id: string;
  status: "draft" | "confirmed";
  version: number;
  supplier: string;
  invoiceNumber: string;
  invoiceDate: string | null;
  lines: InvoiceLine[];
  file: FileRef | null;
  duplicateFileOf: DuplicateFile | null;
  reading: Reading | null;
  created: StampView;
  history: HistoryEntry[];
  fromEmail: FromEmail | null;
}

export interface InvoiceLine {
  id: string;
  productCode: string;
  description: string;
  orderedQty: number | null;
  unit: string;
  serials: string[];
  balance: Balance;
}

export interface InvoiceList {
  more: boolean;
  invoices: InvoiceSummary[];
}

export interface InvoiceRef {
  id: string;
  invoiceNumber: string;
  supplier: string;
  totals: Balance;
}

export interface InvoiceSummary {
  id: string;
  status: "draft" | "confirmed";
  supplier: string;
  supplierKey: string;
  fromEmail: boolean;
  invoiceNumber: string;
  invoiceDate: string | null;
  lineCount: number;
  progress: "not-started" | "partial" | "complete" | "excess";
  totals: Balance;
}

export interface Item {
  id: string;
  fileId: string | null;
  photoRemoved: boolean;
  state: "unread" | "read" | "edited";
  sample: boolean;
  boxesSeen: BoxesSeen | null;
  duplicate: Duplicate | null;
  productCode: string;
  productName: string;
  manufacturer: string;
  batchCode: string;
  barcode: string;
  unitsPerBox: number;
  perBoxSource: "printed" | "assumed" | "entered";
  boxes: number;
  total: number;
  unit: string;
  invoiceLineId: string | null;
  readAs: string | null;
  suggestedLineId: string | null;
  receipt: Receipt | null;
  voided: Receipt[];
}

export interface KindOf {
  remark: string;
  kind: "trial" | "rts" | "bill" | "other" | "";
  how: "read" | "chosen" | "same";
  goods: "pack" | "left" | "stay" | "";
  note: string;
  by: StampView | null;
}

export interface LabelRect {
  x: number;
  y: number;
  w: number;
  h: number;
  angle?: number;
}

export interface LineRemark {
  remark: string;
  qty: number | null;
}

export interface LinkRef {
  id: string;
  number: string;
}

export interface LogoFound {
  logoFound: boolean;
}

export interface Me {
  name: string;
  role: "owner" | "member";
}

export interface Member {
  id: string;
  name: string;
  role: "owner" | "member";
  you: boolean;
  email: string;
  joined: string | null;
  lastSignIn: string | null;
  blocked: boolean;
}

export interface MovedGoods {
  model: string;
  qty: number;
}

export interface Overview {
  toReview: PickedInvoices;
  uncounted: PickedBatches;
  waitingForInvoice: PickedBatches;
  toSort: number;
  toBill: PickedChallans;
  excess: PickedInvoices;
  pending: PickedInvoices;
}

export interface PickedBatches {
  count: number;
  shown: BatchCount[];
}

export interface PickedChallans {
  count: number;
  shown: ChallanRef[];
}

export interface PickedInvoices {
  count: number;
  shown: InvoiceRef[];
}

export interface Printed {
  quantity: number;
  unit: string;
}

export interface ProductRow {
  productCode: string;
  description: string;
  ordered: number;
  received: number;
  pending: number;
  excess: number;
  invoiceCount: number;
}

export interface ProductStock {
  key: string;
  code: string;
  name: string;
  codes: string[];
  onHand: number;
  reserved: number;
  available: number;
  unitsPerBox: number;
  supplier: string;
  supplierKey: string;
  logo: string | null;
  suppliers: number;
  firstReceivedAt: string;
  trials: Trial[];
  moves: StockMove[];
}

export interface Reading {
  supplier: string;
  invoiceNumber: string;
  invoiceDate: string | null;
  lines: ReadingLine[];
  total: number | null;
  text: string;
}

export interface ReadingLine {
  lineId: string;
  productCode: string;
  orderedQty: number | null;
  printed: Printed | null;
}

export interface Receipt {
  id: string;
  status: "confirmed" | "voided";
  total: number;
  unit: string;
  invoiceLineId: string;
  allocations: Allocation[];
  confirmed: StampView;
  voided: Voided | null;
}

export interface RegisterImport {
  challans: number;
  added: number;
  changed: number;
  unchanged: number;
  sorted: SortedAs;
  toChoose: number;
  problems: string[];
}

export interface SentLine {
  line: string;
  name: string;
  qty: number;
}

export interface SignInEntry {
  id: string;
  at: string;
  userId: string;
  name: string;
  email: string;
  event: "signed_in" | "wrong_password" | "blocked" | "signed_out" | "joined" | "password_changed" | "password_reset";
  ip: string;
  device: string;
}

export interface SignInPage {
  entries: SignInEntry[];
}

export interface Signup {
  needsCode: boolean;
}

export interface SortedAs {
  trial: number;
  rts: number;
  bill: number;
  other: number;
  mixed: number;
  ask: number;
}

export interface StampView {
  name: string;
  at: string;
}

export interface StockCheck {
  ok: boolean;
  problems: string[];
  receipts: number;
  products: number;
  unsynced: number;
}

export interface StockFix {
  added: number;
  removed: number;
}

export interface StockList {
  products: StockRow[];
  units: number;
}

export interface StockMove {
  id: string;
  kind: "received" | "receipt_voided" | "trial_out" | "sent_out" | "sent_out_changed" | "trial_back" | "trial_back_undone" | "bill_out" | "bill_undone" | "dispatch_undone" | "challan_removed";
  qty: number;
  at: StampView;
  day: string | null;
  reason: string;
  party: string;
  backfilled: boolean;
  invoice: LinkRef | null;
  batch: BatchRef | null;
  challan: LinkRef | null;
  bill: LinkRef | null;
}

export interface StockRow {
  key: string;
  code: string;
  name: string;
  onHand: number;
  reserved: number;
  available: number;
  onTrial: number;
  supplier: string;
  supplierKey: string;
  otherSuppliers: number;
  logo: string | null;
  unitsPerBox: number;
  lastReceivedAt: string;
}

export interface Storage {
  used: number;
  limit: number;
  photos: number;
}

export interface TrainingStats {
  marked: number;
  stored: number;
  keptForTraining: boolean;
}

export interface Trial {
  id: string;
  number: string;
  date: string;
  company: string;
  status: string;
  state: "to-pack" | "out" | "part-returned" | "part-sold" | "bill" | "returned" | "sold" | "unclear";
  since: string;
  qty: number;
}

export interface TrialCounts {
  open: number;
  toPack: number;
  bill: number;
  returned: number;
  sold: number;
  all: number;
}

export interface TrialLine {
  model: string;
  name: string;
  productKey: string | null;
  qty: number | null;
  sent: number;
  back: number;
  sold: number;
  out: number;
}

export interface TrialList {
  trials: TrialRow[];
  more: boolean;
  counts: TrialCounts;
  out: number;
  toBill: number;
  customers: number;
  toChoose: number;
}

export interface TrialRow {
  id: string;
  number: string;
  date: string;
  company: string;
  status: string;
  salesPerson: string;
  ask: boolean;
  dispatch: "register" | "waiting" | "packing" | "dispatched" | "none";
  daysOut: number;
  trial: TrialTotals;
  units: number;
  bills: LinkRef[];
  closedWithout: boolean;
  lines: TrialLine[];
}

export interface TrialTotals {
  state: "to-pack" | "out" | "part-returned" | "part-sold" | "bill" | "returned" | "sold" | "unclear" | "";
  sent: number;
  back: number;
  sold: number;
  out: number;
  toBill: number;
  since: string;
  unclear: number;
}

export interface UnsureLabel {
  read: string;
  boxes: number;
  qty: number;
  like: string | null;
}

export interface Upload {
  id: string;
  mime: string;
}

export interface Voided {
  name: string;
  at: string;
  reason: string;
}

export interface Waiting {
  sort: number;
  bills: number;
}

export interface Procedures {
  "auth.account": { kind: "query"; input: void; output: Account };
  "auth.changePassword": { kind: "mutation"; input: { current: string; password: string }; output: null };
  "auth.createEmailKey": { kind: "mutation"; input: void; output: string };
  "auth.login": { kind: "mutation"; input: { email: string; password: string }; output: null };
  "auth.logout": { kind: "mutation"; input: void; output: null };
  "auth.me": { kind: "query"; input: void; output: Me | null };
  "auth.register": { kind: "mutation"; input: { name: string; email: string; password: string; teamName: string; inviteCode: string; signupCode?: string }; output: null };
  "auth.replaceInviteCode": { kind: "mutation"; input: void; output: null };
  "auth.resetPassword": { kind: "mutation"; input: { email: string; code: string; password: string }; output: null };
  "auth.signup": { kind: "query"; input: void; output: Signup };
  "auth.turnOffEmail": { kind: "mutation"; input: void; output: null };
  "bills.addPhoto": { kind: "mutation"; input: { id: string; fileId: string }; output: string };
  "bills.applyReading": { kind: "mutation"; input: { id: string; text: { full: string; header?: string; items?: string; codes?: string; heading?: string } }; output: null };
  "bills.closeTrial": { kind: "mutation"; input: { id: string; version: number; challanId: string; items: { key: string; line: string; qty: number }[] }; output: null };
  "bills.confirm": { kind: "mutation"; input: { id: string; items: { line: string; qty: number }[]; part: boolean }; output: null };
  "bills.discard": { kind: "mutation"; input: { id: string }; output: null };
  "bills.dispatchRest": { kind: "mutation"; input: { id: string }; output: null };
  "bills.get": { kind: "query"; input: { id: string; challanId?: string | null }; output: Bill };
  "bills.list": { kind: "query"; input: { search: string }; output: BillList };
  "bills.readPhoto": { kind: "mutation"; input: { id: string; photoId: string; text: string; labels: { text: string; codes: string[] }[]; codes: string[]; boxesSeen?: { count: number; by: "model" | "labels" | "qr" | "text"; spots?: { x: number; y: number; w: number; h: number }[]; turns?: number } | null }; output: null };
  "bills.removePhoto": { kind: "mutation"; input: { id: string; photoId: string }; output: null };
  "bills.save": { kind: "mutation"; input: { id: string; version: number; number: string; date: string | null; customer: string; lines: ({ id?: string | null; code: string; description: string; qty: number | null; productKey: string | null; chosen: boolean })[] }; output: null };
  "bills.setPhoto": { kind: "mutation"; input: { id: string; photoId: string; items: { line: string; qty: number }[] }; output: null };
  "bills.settleLabel": { kind: "mutation"; input: { id: string; photoId: string; read: string; line: string | null }; output: null };
  "bills.undo": { kind: "mutation"; input: { id: string; dispatchId: string }; output: null };
  "bills.useForTrial": { kind: "mutation"; input: { id: string; challanId: string }; output: null };
  "challans.choose": { kind: "mutation"; input: { ids: string[]; remark: string; kind: "trial" | "rts" | "bill" | "other"; goods?: "pack" | "left" | "stay" | null; note: string; of?: string | null }; output: number };
  "challans.closeWithoutBill": { kind: "mutation"; input: { ids: string[] }; output: number };
  "challans.get": { kind: "query"; input: { id: string }; output: Challan };
  "challans.list": { kind: "query"; input: void; output: ChallanList };
  "challans.recordReturn": { kind: "mutation"; input: { id: string; items: { key: string; qty: number }[]; note: string }; output: null };
  "challans.remove": { kind: "mutation"; input: { id: string }; output: null };
  "challans.toChoose": { kind: "query"; input: void; output: Choices };
  "challans.trials": { kind: "query"; input: { show: "open" | "to-pack" | "bill" | "returned" | "sold" | "all"; search: string }; output: TrialList };
  "challans.undoReturn": { kind: "mutation"; input: { id: string; returnId: string }; output: null };
  "challans.undoSale": { kind: "mutation"; input: { id: string; saleId: string }; output: null };
  "challans.waiting": { kind: "query"; input: void; output: Waiting };
  "dispatch.addBox": { kind: "mutation"; input: { challanId: string; photoId: string }; output: string };
  "dispatch.addItem": { kind: "mutation"; input: { challanId: string; photoId: string; boxId: string; key: string; qty: number }; output: null };
  "dispatch.addPhoto": { kind: "mutation"; input: { challanId: string; fileId: string }; output: string };
  "dispatch.confirm": { kind: "mutation"; input: { challanId: string }; output: null };
  "dispatch.get": { kind: "query"; input: { challanId: string }; output: Dispatch };
  "dispatch.markSent": { kind: "mutation"; input: { challanIds: string[] }; output: number };
  "dispatch.removeBox": { kind: "mutation"; input: { challanId: string; photoId: string; boxId: string }; output: null };
  "dispatch.removeItem": { kind: "mutation"; input: { challanId: string; photoId: string; boxId: string; key: string }; output: null };
  "dispatch.removePhoto": { kind: "mutation"; input: { challanId: string; photoId: string }; output: null };
  "dispatch.undo": { kind: "mutation"; input: { challanId: string }; output: null };
  "invoices.applyReading": { kind: "mutation"; input: { id: string; replace: boolean; text: { full: string; header?: string; items?: string; codes?: string; heading?: string } }; output: null };
  "invoices.confirm": { kind: "mutation"; input: { id: string; version: number; supplier: string; invoiceNumber: string; invoiceDate: string | null; lines: ({ id?: string; productCode: string; description: string; orderedQty: number | null })[] }; output: null };
  "invoices.create": { kind: "mutation"; input: { fileId: string | null }; output: string };
  "invoices.discard": { kind: "mutation"; input: { id: string }; output: null };
  "invoices.get": { kind: "query"; input: { id: string }; output: Invoice };
  "invoices.list": { kind: "query"; input: { search: string }; output: InvoiceList };
  "invoices.reopen": { kind: "mutation"; input: { id: string }; output: null };
  "invoices.save": { kind: "mutation"; input: { id: string; version: number; supplier: string; invoiceNumber: string; invoiceDate: string | null; lines: ({ id?: string; productCode: string; description: string; orderedQty: number | null })[] }; output: null };
  "invoices.tryReading": { kind: "mutation"; input: { text: { full: string; header?: string; items?: string; codes?: string; heading?: string } }; output: Found };
  "receiving.addItem": { kind: "mutation"; input: { batchId: string; fileId: string | null }; output: string };
  "receiving.applyReading": { kind: "mutation"; input: { photoId: string; text: string; barcode: string; boxesSeen?: { count: number; by: "model" | "labels" | "qr" | "text"; spots?: { x: number; y: number; w: number; h: number }[]; turns?: number } | null }; output: null };
  "receiving.batch": { kind: "query"; input: { id: string }; output: Batch };
  "receiving.batches": { kind: "query"; input: { invoiceId: string | null }; output: BatchRow[] };
  "receiving.confirm": { kind: "mutation"; input: { photoId: string; invoiceLineId: string | null; productCode: string; productName: string; manufacturer: string; batchCode: string; barcode: string; unitsPerBox: number; perBoxSource: "printed" | "assumed" | "entered"; boxes: number; total: number; marks?: { x: number; y: number; w: number; h: number }[] | null; acceptDuplicate: boolean }; output: Confirmed };
  "receiving.createBatch": { kind: "mutation"; input: { name: string; invoiceId: string | null }; output: string };
  "receiving.discardItem": { kind: "mutation"; input: { photoId: string }; output: null };
  "receiving.linkBatch": { kind: "mutation"; input: { batchId: string; invoiceId: string | null }; output: null };
  "receiving.saveItem": { kind: "mutation"; input: { photoId: string; invoiceLineId: string | null; productCode: string; productName: string; manufacturer: string; batchCode: string; barcode: string; unitsPerBox: number; perBoxSource: "printed" | "assumed" | "entered"; boxes: number; total: number; marks?: { x: number; y: number; w: number; h: number }[] | null }; output: null };
  "receiving.void": { kind: "mutation"; input: { photoId: string; reason: string }; output: null };
  "reports.overview": { kind: "query"; input: void; output: Overview };
  "reports.products": { kind: "query"; input: void; output: ProductRow[] };
  "reports.training": { kind: "query"; input: void; output: TrainingStats };
  "stock.check": { kind: "query"; input: void; output: StockCheck };
  "stock.fix": { kind: "mutation"; input: void; output: StockFix };
  "stock.list": { kind: "query"; input: void; output: StockList };
  "stock.product": { kind: "query"; input: { key: string }; output: ProductStock };
  "suppliers.get": { kind: "query"; input: { key: string }; output: CompanyWithInvoices };
  "suppliers.list": { kind: "query"; input: void; output: Company[] };
  "suppliers.removeLogo": { kind: "mutation"; input: { key: string }; output: null };
  "suppliers.setLogo": { kind: "mutation"; input: { key: string; fileId: string }; output: null };
  "suppliers.setWebsite": { kind: "mutation"; input: { key: string; website: string }; output: LogoFound };
  "team.activity": { kind: "query"; input: { userId?: string | null; day?: string | null; before?: string | null }; output: ActivityPage };
  "team.block": { kind: "mutation"; input: { userId: string; blocked: boolean }; output: null };
  "team.remove": { kind: "mutation"; input: { userId: string }; output: null };
  "team.resetCode": { kind: "mutation"; input: { userId: string }; output: string };
  "team.signins": { kind: "query"; input: { userId?: string | null; day?: string | null }; output: SignInPage };
  "team.storage": { kind: "query"; input: void; output: Storage };
}
