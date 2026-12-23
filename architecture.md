# Architecture

One Python process (FastAPI on uvicorn) serves the API and the built screens. The screens run in
the browser, so they stay TypeScript and React; they read photos and PDFs on the phone and send
the text to the server, which reads it into fields with the Python rules.

```
Browser (TypeScript)                 Server (Python)                 Storage
React, Vite, React Query             FastAPI
Tesseract.js, PDF.js, ZXing  ----->  api/procedures.py  checks input
rpc.ts  /api/rpc/<name>              services/   rules and queries -> MongoDB (PyMongo)
                                     services/files.py ------------> private folder or MongoDB (GridFS)
```

| Folder | Contents |
| --- | --- |
| `backend/rules/` | Pure functions: invoice and label reading, supplier rules, quantities, dates, balances, challan registers |
| `backend/services/` | Sign-in, invoices, receiving, stock, challans, dispatch, reports, files, backups, clean-up |
| `backend/api/` | Every API call (`procedures.py`), input checks (`check.py`), output shapes (`contract.py`) |
| `client/` | Screens, the API client, and the in-browser OCR |
| `tests/` | `backend/tests` (pytest) for the server; `tests/unit` for the phone's photo reading; `tests/integration` for the API on a real MongoDB |

**The API.** A read is `GET /api/rpc/<name>?input=<json>`, a change is `POST /api/rpc/<name>` with a
JSON body. The answer is `{"data": …}`, or `{"error": {"message", "code", "httpStatus"}}`.
`python -m backend.api.typescript` writes `client/src/api-contract.ts` from `contract.py` and the
input checks, so the screens are type-checked against what Python really returns; `npm run check`
fails if it is out of date.

**One set of rules.** The server decides with the Python rules. The phone keeps TypeScript copies of
only what it shows while the receiver types (whether a code matches a line, totals, grouping) and the
label reader it uses to decide whether to read a photo again. `backend/tests/golden` holds recorded
answers that both languages must give (`test_golden.py` and `tests/unit/sameAsServer.test.ts`).

## Where this version came from

It was built new from the project brief, because the earlier repository wasn't available. So:

- There is no relational database. Accounts, which the brief left to the existing platform, are stored in MongoDB here.
- The earlier prototype's data in `localStorage` and IndexedDB is not imported and not touched. An importer needs that prototype's code or an export, to know its format.
- Barcodes use `zxing-wasm`, the C++ build of ZXing. The JavaScript port missed a clear Code 128 label in testing unless it was tightly cropped.

## Collections

| Collection | Holds | Key indexes |
| --- | --- | --- |
| `teams`, `users` | Workspaces and people. Passwords are hashed with scrypt | unique invite code, unique email |
| `sessions` | SHA-256 of each cookie token | expires automatically |
| `files` | File details, fingerprint and private storage key | team + fingerprint |
| `invoices` | Header, embedded lines, OCR suggestion, history | one confirmed copy per supplier and number |
| `receivingBatches` | Deliveries and their invoice link | team + invoice |
| `receivingPhotos` | Photo details and the editable label values | team + batch, team + fingerprint, one sample per team |
| `receipts` | Confirmed and undone receipts | **one active receipt per photo** |
| `stockMoves` | The stock ledger: every change to stock, only ever added to | **one entry per event** (team + source key) |
| `products` | Each product in stock: codes it was received under, suppliers, units on hand and reserved | unique team + product key |
| `stock` | Units of a product in one place (no place yet until bins exist) | unique team + product + place |
| `challans` | Delivery challans from finance's Excel register, each line with what it did to stock | unique team + challan number and date |
| `challanImports` | Each upload of the register, with the file as sent | team + time |

Quantities are numbers with a `unit` field that is always `units`. Lines saved by the first version can hold
another unit: they can't be received against until someone reopens the invoice and enters the quantity in units. Invoice dates are `YYYY-MM-DD` text, since they are
calendar days. Events are stored as UTC times.

## Decisions

**Lines are embedded in the invoice.** Header and lines save in one atomic write, with no need for
transactions. Each line keeps a permanent ID that receipts point to. A line with receipts can't be
removed.

**Each regular supplier has its own reading rule** (`backend/rules/supplier_rules.py`): Autonics, Omron,
Avinya, Glorious and DICS. A rule is picked by the supplier's name or invoice-number pattern printed
first on the page, and reads that layout's number, date and rows; any field it can't find falls back
to the general reader. Tables carry on across pages: a page's repeated header (supplier, buyer, column
headings) is skipped until its column headings, and rows stop only at the totals. Avinya's RMS credits are a service, so they're left out, and an emailed
invoice with only services is skipped. For phone photos, the table's ruled lines are whitened
before the row passes, since OCR otherwise reads them as letters.

**Balances are never stored.** They are summed from confirmed receipts on each read, so they can't drift.

**Stock is the one stored balance.** Confirmed receipts are what put units into stock. Confirming a
receipt adds its units, and undoing it takes them out, in the same transaction as the receipt
itself. Every change is a `stockMoves` entry. `products` and `stock` hold running totals because
picking will need an atomic "never below zero" check, and the totals are kept equal to the
ledger's sum by those transactions. The Stock page lets the owner check this at any time. A
product is one stock item by its code with look-alike characters folded, whichever supplier or
invoice it came on. Receipts confirmed before stock was kept are added when the server starts,
once each.

**Challans come from finance's register, after the goods have left.** Goods go out with a
handwritten challan; finance types it into an Excel register later. Uploading the register (any
member, .xlsx or CSV) adds each challan once, matched by number and date, and takes its units out
of stock. Uploading it again applies only what changed: each line's stock entries are brought to
what the sheet now says, so a corrected quantity moves only the difference. A line takes units out
only if the product was received through Stockroom on or before the challan's date, because goods
sent earlier came from stock Stockroom never counted. A challan whose status says the goods went
for trial or will come back ("for trial", "will get back", on loan; not "returnable", which means returnable if faulty) takes nothing out:
those units stay counted and show as on trial, until the register shows the challan billed. "1 is in X and 1 is in Y" (units placed at a customer) also counts as trial. A quantity written once for two different
models, with no lot counts to split it, is left unclear and takes nothing out until the sheet is
fixed. Merged cells in the .xlsx count once. Stock can go below zero, which is shown as a likely
missing receipt rather than hidden.

**Confirming is idempotent in the database.** A unique index allows one active receipt per photo, so
double taps, retries and two people confirming at once still produce one receipt.

**Edits can't silently overwrite each other.** Each invoice save carries the version it started from,
and an outdated one is refused.

**Teams are the privacy boundary.** Services take the signed-in person and filter on their team.
Another team's record looks the same as one that doesn't exist.

**File contents can live on disk or in MongoDB** (`FILE_STORE`). Disk is the default. GridFS is for hosts
that wipe their disk on restart. Switching does not move existing files. Either way they are served only
through the signed-in, team-checked route.

**Challans leave stock at dispatch.** Uploading the register adds challans as "waiting for dispatch";
their goods stay counted. In the store, the worker opens the challan, photographs what is going out,
and adds the boxes in each photo and the products and quantities in each box (`services/dispatch.py`,
one `dispatches` document per challan, every tap saved at once). Confirming is blocked until the
packed quantities match the challan exactly, product by product; then the challan's lines leave stock
in one transaction. What was packed is kept on the challan, and stock follows it from then on: a
later change in the register is shown as a difference, never applied by itself. A challan whose goods
left without being packed here is marked as sent by the owner, and follows the register. Trial
challans are dispatched too, but stay counted until billed. Challans uploaded before dispatch existed
are marked `{"by": "register"}`: their stock already went out on upload, so they need no dispatch.
The packing slip (`documents.packing_slip`) is built on request from the confirmed dispatch.

**Public addresses need a setup code.** With `SIGNUP_CODE` set, starting a team needs that code, while
teammates join with their invite code.

**A receipt can cover several lines of one product.** Lines match on product code (ignoring case and
punctuation), or on description when there is no code. A confirmed receipt stores `allocations`, the units it
put on each line. Receipts saved before this existed have none, and count fully on their one line.

**Records that depend on each other are changed together.** Starting a delivery touches its invoice,
confirming a receipt touches its delivery, and so on (`usedAt`, `countedAt`), so two people changing
both at the same moment conflict and one is retried, instead of leaving a receipt on a deleted invoice.

**Stock rules have a version** (`STOCK_VERSION` in `services/stock.py`), kept on each team from the
moment it is made. Raising it rebuilds every team's stock once, at the next start, from its receipts
and challans. Raise it only when the rules for working stock out change: the rebuild drops undone
moves from the history, and numbers are incomplete while it runs.

**Password checks are limited in number.** Each takes 32 MB on purpose. Two run at once and ten wait;
more are asked to try again. `main.py` tells the C library to give that memory back straight away,
since by default every thread that ever checked a password keeps its 32 MB.

**Lists fetch only the fields they show**, and the stock check keeps a good result until stock changes,
because Atlas's free plan limits how much can be read in a week.

**Cards show a small copy of a photo** (`small_copy` in `services/files.py`): about 1000 pixels, made right after the upload,
kept beside the original and deleted with it. The browser may keep it for a week. The original only comes when someone zooms
in, and a photo taken on this device is shown from it (`client/src/photos.ts`).

**A photo is read three times, and the readings correct each other** (`_find_lines` in
`rules/invoice_parser.py`). Rows are matched by the number printed before them. The pass that looks
only for codes counts twice when a code is spelled differently, unless two other readings agree. The
invoice's own total is held against the rows. A supplier rule can also put its own codes right where
their shape is fixed, as Omron's is.

**Pictures are prepared in our own code, not by the browser** (`client/src/ocr/image.ts`). Browsers
shrink pictures differently: in Safari's engine the old way rubbed out print. Test photo reading in
WebKit as well as Chrome after any change there.

**Reports are built on request** in `backend/services/documents.py`: PDF with ReportLab and pypdf (an
uploaded invoice PDF's own pages are copied in), Excel with openpyxl, and photos shrunk with Pillow. They are served only to the
signed-in team and never cached.

**Labels are measured at their own angle**, so tilted or skewed labels are still found. On a stack, the three
largest labels are also read up close, straightened and turned until their text reads best.

**Boxes are counted by their labels.** `client/src/ocr/labelFinder.ts` keeps only white, colourless spots in a
900-pixel copy of the photo and counts those shaped and sized like labels, with plain image processing and no
model. "White" is judged five ways: bright against the whole photo, bright against the nearby area, and three
cuts on whiteness (brightness minus colour), which finds labels in shade where they are barely brighter than
cardboard but far less coloured. Each way misses labels in some light, and the shape and size checks stop any
of them inventing one, so the way that finds the most labels is kept. QR codes and product code text are counted too, and the highest
of the three counts wins.

## Known limits

- The limits on wrong passwords and codes are per visitor address. Behind a proxy that address comes from its forwarded header (`TRUST_PROXY`). They are also kept in memory, so they are per server process.
- There is no password reset by email, because no mail service is set up. The owner gives a member a one-time code instead, and an owner uses `python -m backend.reset_password` on the server.
- Box counting assumes white labels on darker boxes. White boxes, or labels that aren't white, are not found by shape.
- Totals, reports and Needs attention cover the 5,000 most recently changed invoices. The challan list shows the newest 1,000, plus up to 1,000 older ones still waiting.
- A live scan (`client/src/live/`) reads on the phone and asks the server what the text says with `invoices.tryReading`, which saves nothing. `follow.ts` tracks the paper between pictures, `flat.ts` levels folds, `words.ts` settles each word from all the readings, and `reader.ts` decides what to read next. Its speed depends on the phone, and its sharpness on the live picture the browser gives: many browsers give less than the camera app does, so "Take photo" stays.
- The boxes on an invoice are worked out in the browser (`client/src/ocr/locate.ts`) by matching the read values to the words' positions. They are not stored: after the app is reloaded, a photo shows them again only once "Read again" is used. A digital PDF always shows them.
- OCR can misread characters such as B/8 and O/0. Look-alike product codes trigger a warning, but the review step is the real safeguard.
- Files whose upload finished but were never attached to a record are not cleaned up.
