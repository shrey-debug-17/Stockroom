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
| `backend/rules/` | Pure functions: invoice, bill and label reading, supplier rules, quantities, dates, balances, challan registers, what a remark means, which products a photo shows |
| `backend/services/` | Sign-in, invoices, receiving, stock, challans, dispatch, trials, bills, reports, files, backups, clean-up |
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
| `challans` | Delivery challans from finance's Excel register: what each is (trial, return, billed), how its goods left, what came back, what was billed, and what each line did to stock | unique team + challan number and date |
| `challanImports` | Each upload of the register, with the file as sent | team + time |
| `dispatches` | The packing of one challan: photos, boxes and what is in them | **one dispatch per challan** |
| `bills` | The company's own bills: what was read, the trials each closed, and what went out on it with its photos | **one copy per bill** (team + number in its financial year) |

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

**What a challan is comes from its remark, or from a person.** Finance's register (Excel or CSV) has a
hand-typed STATUS column. `rules/remark.py` reads it as a trial, a return (RTS) or bill done, allowing for
spelling slips and other wordings, and only when it is plain. Any other remark, and an empty one, waits: the
person who uploaded the register is asked in a pop-up, and nothing is done with those goods until somebody
has answered. The answer and its note are kept on the challan and hold for as long as the register says the
same.

**Stock moves when goods do, not when they are sold.** A trial leaves stock when the store confirms it is
packed. A return puts back what came back. A bill for goods on trial closes the trial and moves nothing,
since they had left already. A bill for goods still in the store takes them out once its photos are
confirmed. A challan first seen as billed or returned has left without being packed here, so it goes out on
the register's word, once, and comes back if it was returned. Goods sent before a product's first receipt
came from stock Stockroom never counted, so they take nothing out.

**A challan is worked out again every time, and stock follows by the difference** (`_work_out` and `_settle` in
`services/challans.py`). The register, the packing, the returns and the bills are the records. From them comes
what should have left stock and come back, and the ledger gets only the difference to what it has. So
uploading the register again, tapping twice, or two people at once can't move anything a second time, and a
corrected quantity moves only what changed. Each unit counts once, whichever of the three ways its return is
told: written down by a person, marked in the register, or on a challan of its own.

**Each unit on a bill is used once** (`services/bills.py`): to close a trial, or sent on the bill itself. A bill can
do some of both, and go out in parts. The same bill can't be there twice: it is known by its file and by its
number in the financial year. When goods on a new bill are still out on trial with that customer, the page
says so before they are dispatched a second time.

**Goods on a photo are held against the bill, and a person confirms.** The phone finds the labels, reads their
barcodes, and reads all labels together as one sheet, each turned upright and with its barcodes painted over,
because print beside a barcode is misread (`client/src/ocr/products.ts`, `printedCodes.ts`). The server says
which product of the bill each label is (`rules/identify.py`): by its code, or by a product number in its
barcode that is known from receiving or from another label on the photo. A code one character off is another
product as often as a misreading, so it is asked about and never counted by itself. Goods that aren't on
the bill, labels that couldn't be read and anything too many block confirming until somebody has looked.

**Confirming is idempotent in the database.** A unique index allows one active receipt per photo, so
double taps, retries and two people confirming at once still produce one receipt.

**Edits can't silently overwrite each other.** Each invoice save carries the version it started from,
and an outdated one is refused.

**Teams are the privacy boundary.** Services take the signed-in person and filter on their team.
Another team's record looks the same as one that doesn't exist.

**File contents can live on disk or in MongoDB** (`FILE_STORE`). Disk is the default. GridFS is for hosts
that wipe their disk on restart. Switching does not move existing files. Either way they are served only
through the signed-in, team-checked route.

**Trials are packed before they leave stock.** In the store, the worker opens the challan, photographs what is
going out, and adds the boxes in each photo and the products and quantities in each box
(`services/dispatch.py`, one `dispatches` document per challan, every tap saved at once). Confirming is
blocked until the packed quantities match the challan exactly, product by product; then its goods leave stock
in one transaction. What was packed is kept on the challan, and stock follows it from then on: a
later change of quantity in the register is shown as a difference, never applied by itself. A challan whose
goods left without being packed here is marked as sent by the owner, and follows the register.
The packing slip (`documents.packing_slip`, `bill_slip`) is built on request from the confirmed dispatch.

**Public addresses need a setup code.** With `SIGNUP_CODE` set, starting a team needs that code, while
teammates join with their invite code.

**A receipt can cover several lines of one product.** Lines match on product code (ignoring case and
punctuation), or on description when there is no code. A confirmed receipt stores `allocations`, the units it
put on each line. Receipts saved before this existed have none, and count fully on their one line.

**Records that depend on each other are changed together.** Starting a delivery touches its invoice,
confirming a receipt touches its delivery, and so on (`usedAt`, `countedAt`), so two people changing
both at the same moment conflict and one is retried, instead of leaving a receipt on a deleted invoice.

**Stock rules have a version** (`STOCK_VERSION` in `services/stock.py`), kept on each team from the
moment it is made. Raising it brings every team's stock up to date once, at the next start
(`services/upgrade.py`). Version 3 works every challan out again where it stands and adds the difference to the
ledger, so no history is lost. Teams from before version 2 are built anew from their receipts, challans and
bills. Raise it only when the rules for working stock out change.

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

**Boxes are counted by a model trained on the team's own photos.** It is a YOLOv8n with one class, "item": the
printed face of a carton, the sticker on a brown box, or a bagged part. It runs on the phone
(`client/src/ocr/counter.ts`, in a worker of its own, with onnxruntime-web), so no photo leaves the phone for it and
the small server has no extra work. The phone downloads the model and the program that runs it once, about 10 MB,
when a photo screen is first opened. `training/` holds the scripts that train, test and install the next one.

**A pallet from afar is looked at in closer, overlapping views**, as its labels are only a few pixels wide in the
whole photo (`client/src/ocr/detections.ts`). **The codes can raise the model's count**: QR codes and barcodes that
were read on more places than the model saw items are the count (`best` in `client/src/ocr/boxCount.ts`).

**The fixed rules count when the model can't.** They take over when the model sees nothing, fails or takes over 45
seconds. `client/src/ocr/labelFinder.ts` keeps only white, colourless spots in a
900-pixel copy of the photo and counts those shaped and sized like labels, with plain image processing and no
model. "White" is judged five ways: bright against the whole photo, bright against the nearby area, and three
cuts on whiteness (brightness minus colour), which finds labels in shade where they are barely brighter than
cardboard but far less coloured. Each way misses labels in some light, and the shape and size checks stop any
of them inventing one, so the way that finds the most labels is kept. QR codes and product code text are counted too, and the highest
of the three counts wins.

## Known limits

- The limits on wrong passwords and codes are per visitor address. Behind a proxy that address comes from its forwarded header (`TRUST_PROXY`). They are also kept in memory, so they are per server process.
- There is no password reset by email, because no mail service is set up. The owner gives a member a one-time code instead, and an owner uses `python -m backend.reset_password` on the server.
- Goods on a photo are told by what their labels say. The trained model finds and counts items but doesn't know which product they are, so a product without a readable label or barcode is picked by hand.
- The counting model learned from 109 photos, most of them of white cartons. It can be wrong on goods it has hardly seen, so the receiver still checks every count. The fixed rules behind it assume white labels on darker boxes.
- Totals, reports and Needs attention cover the 5,000 most recently changed invoices. The challan list shows the newest 1,000, plus up to 1,000 older ones still waiting.
- A live scan (`client/src/live/`) reads on the phone and asks the server what the text says with `invoices.tryReading`, which saves nothing. `follow.ts` tracks the paper between pictures, `flat.ts` levels folds, `words.ts` settles each word from all the readings, and `reader.ts` decides what to read next. Its speed depends on the phone, and its sharpness on the live picture the browser gives: many browsers give less than the camera app does, so "Take photo" stays.
- The boxes on an invoice are worked out in the browser (`client/src/ocr/locate.ts`) by matching the read values to the words' positions. They are not stored: after the app is reloaded, a photo shows them again only once "Read again" is used. A digital PDF always shows them.
- OCR can misread characters such as B/8 and O/0. Look-alike product codes trigger a warning, but the review step is the real safeguard.
- Files whose upload finished but were never attached to a record are not cleaned up.
