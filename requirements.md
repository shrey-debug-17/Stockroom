# Requirements

## Invoices

- Add an invoice by scanning it live, by photographing it, or by choosing a file. For a photo, phones open their own camera app and computers get a live camera window.
- A live scan follows the paper while the phone hovers over it, boxes each value on it, and lifts the value into the list. It reads the whole page, then the header and the order rows, then small pictures of single values that are still in doubt. A value gets a tick once separate pictures agree on it: three for the invoice number, two for the rest.
- A live scan can take several pages, which are saved as one PDF. It can be finished early, and the picture is then read like a photo. No video is recorded or sent.
- Accept JPEG, PNG, WebP and PDF, up to 25 MB. Use a PDF's own text where it has any, and OCR its scanned pages.
- Read photos in four passes: whole page, header, order rows, product codes.
- While an invoice is read, show the page being scanned; then box each value where it is printed and lift it into the list. A value that can't be placed gets no box. The boxes stay on the document during the review, and selecting a field zooms to its box.
- Show documents and photos whole at first, with zoom, pinch, drag and full screen.
- Suggest supplier, invoice number, date, product code and ordered quantity. Every value is editable, and a value that can't be read stays empty.
- Nothing becomes an expected quantity until a person confirms the invoice.
- The same supplier and invoice number can be confirmed only once. The same file uploaded twice is flagged.
- Search by invoice number, supplier, product code or description.
- Where the invoice prints a total quantity, say whether the lines add up to it, so a missing line or a misread quantity shows.
- The first reading of a photo uses the original. The copy that is stored is at most 3,200 pixels on its long side.
- Correcting a confirmed invoice moves units already received to the product its line now names. It is refused once those units have gone out.

Regression case, which must keep passing: supplier `Autonics Automation India Pvt. Ltd.` (also when
split as `Autonics Aut` / `omation India Pvt. Ltd,`), number `AUTO/26-27/3316`, date `14-12-2026`
stored as `2026-12-14`, code `B2PB-B1D`, quantity `20` units. GSTIN, CIN, PAN, dates and other
references are never returned as the invoice number. The original invoice image is not in this project.

## Receiving

- Photos go into a delivery that is linked to an invoice, or left unlinked until the invoice arrives.
- Suggest product name, code, batch or lot, barcode and printed quantity.
- The printed quantity is units per box. Units per box x boxes gives a suggested total. All are editable and the sum is shown.
- With no readable quantity, assume one unit per box and say so on screen.
- A receipt counts only after a person confirms it against a product on a confirmed invoice. When the invoice lists that product on several lines, they are one choice, and the quantity fills each line in invoice order, with any excess on the last.
- Confirming again never counts twice. A receipt can be undone with a reason, and stays in the history.
- Received, pending and excess are separate figures.
- Identical photos are flagged. Counting a second copy needs an explicit tick.
- The sample label (`CSTC-E80LN`, CURRENT TRANSFORMER (CT), Autonics, 10 EA, no batch, no barcode) stays unlinked and can't affect a balance.
- Suggest the number of boxes from the photo. A detection model trained on the team's corrected photos finds each item: the printed face of a carton, the sticker on a brown box, or a bagged part. It runs on the phone. QR codes and barcodes can raise its count. Where it sees nothing or can't run, fixed rules count the labels by their shape, codes and product code text, and the highest is used. Two or more set Boxes, and items that were found are outlined and numbered on the photo. Boxes that can't be seen are not counted, so the receiver checks the stack.

## Reports

- A Reports page lists what needs attention: invoices to review, deliveries with items not counted, deliveries waiting for an invoice, invoices with excess, and invoices still waiting for goods.
- Each confirmed invoice shows ordered against received per product, as bars on one scale.
- Needs attention also lists challans to sort and trials whose bill isn't uploaded.
- Each invoice downloads as a PDF (summary, chart, lines, receipts, the invoice itself and the product photos) or as Excel (summary, products, lines, receipts with photo thumbnails, and the invoice image).
- A By product table totals every product across confirmed invoices, and downloads with every invoice as one Excel file.
- Photos are shrunk inside reports, and at most 80 are included per report.
- Text that starts with "=" stays text in every Excel and CSV file, so it can't run as a formula.

## Units

- Products are always counted in units, on invoices and on receipts. There is no unit to choose.
- EA, Nos, Pcs and Units all mean units. A quantity printed in anything else, such as "5 Boxes", is never converted. The field stays empty, shows what was printed, and asks for the number of units.
- The sample label keeps its printed "10 EA".

## Data and privacy

- Records live in MongoDB, reached only from the server. Files live in private storage, never at a public address.
- Every read and write is limited to the signed-in person's team.
- Confirming, reopening, removing and undoing record who did it and when.
- OCR and barcode reading run in the browser. No image or text goes to an outside service.
- On a public address, starting a new team needs a setup code chosen by whoever runs the app.
- An invite code works for 7 days, and changes when someone is blocked or removed.
- Wrong passwords are limited: 10 per account and address, 40 per address and 100 per account in 15 minutes. Easy passwords are refused.
- Files are checked by their content, not their name, and pictures, workbooks and PDFs made to exhaust the server are refused.
- The owner can download a backup of every record. Photos, documents, passwords and keys are left out. It is put back with `python -m backend.restore`.
- No secrets or customer data in source control, browser code, logs or tests.

## Challans

- Finance's register is uploaded whenever it changes, as Excel or CSV. Uploading it again applies only what changed.
- Each challan is a trial, a return (RTS) or bill done, from its remark. Spelling slips and other wordings are understood.
- A remark that isn't plain, or is missing, is never guessed. The person who uploads is asked in a pop-up: trial, return, bill done, or something else with a description. Challans with the same remark are asked about together. Nothing is done with their goods until somebody confirms. The answer and the description are kept.
- What waits shows as a number on Dispatch in the menu, on the pages for challans, trials and packing, and under Needs attention.
- The owner can change a settled answer, and stock follows. The owner can remove a challan entered by mistake: units it took out go back in.

| What happens | Stock | On trial |
| --- | --- | --- |
| Trial packed and confirmed | goes down | goes up |
| Return (RTS) | goes up by what came back | goes down by the same |
| Bill done for a trial | stays | goes down by what is sold |
| Bill dispatched from the store | goes down once verified | stays |

Regression case: 10 sent for trial, 4 returned and 6 billed puts 4 back in stock, sells 6 and leaves none on trial, however often the register or the bill is uploaded.

## Packing a trial

- A trial from the register waits to be packed. Its goods stay in stock until that is confirmed.
- The worker photographs what is going out. For each photo: add a box, add products from the challan and their quantities, add more boxes; then another photo, until confirmed.
- Only the challan's products can be packed. Confirming is blocked until every product's packed quantity matches the challan exactly, every box has products and every photo has boxes.
- Once dispatched, stock follows what was packed. If the register's quantity changes later, the challan shows what differs, and the owner can undo the dispatch to pack it again.
- The owner can mark a challan as already sent when its goods left without being packed here, one at a time or everything older than two weeks. This can be undone.
- After confirming, a packing slip PDF lists the products, what is in each box, the photos, and lines to sign for packed by and received by.

## Trials

- Dispatch, Trials lists every trial with its customer, products, quantities sent, returned, sold and still out, the date it left, its state and its bills. Those out longest come first, and 30 days or more stands out.
- States: to pack, active trial, partly returned, returned (RTS), bill done without its bill, partly sold, sold.
- A return can be written down here for a part of the goods, or come with the register. Never more than is out.
- For bill done, the bill is uploaded as PDF against the trial. Its products are matched to the trial's, and a person confirms how many are sold. Stock doesn't change. What the bill has more than the trial can be dispatched on the bill.
- The owner can close trials as sold without a bill, and undo a return or a sale.

## Bills dispatched from the store

- A bill is uploaded as PDF. Its number, date, customer, products and quantities are read. Prices and GST are not used. A bill that wasn't read with certainty is checked by a person first.
- Bills have their own page, apart from trials. Each shows what is on it, what has gone out and what is left.
- The goods are photographed. Several products can be on one photo. The products and how many of each are recognised by their labels and barcodes, and held against the bill. Every quantity can be corrected.
- A label that reads one character away from a product on the bill, or names something that isn't on it, is asked about and never counted by itself.
- Confirming takes exactly the verified quantities out of stock. More than the bill has can't go out. Less goes out as a part, when the person says so.
- The same bill can't be uploaded or dispatched twice. When its goods may be out on trial with that customer, the page says so.
- The owner can undo a dispatch: the goods go back into stock.

## Team owner

- Members: every account with email, when it joined and last signed in. Only the owner sees emails and these controls.
- Block: signs the member out of every device and stops sign-in until unblocked. Remove: deletes the account; their records and log lines keep their name.
- Activity: every change in Stockroom (invoices, receiving, dispatch, register uploads, team changes) with who, when and a link. Filter by person and day. Kept 400 days.
- Sign-ins: sign-ins, wrong passwords, refused blocked sign-ins, sign-outs, with device and IP. Kept 180 days.
- Passwords are never shown or stored readable. Anyone can change their own. For a member who forgot theirs, the owner makes a reset code: it works once, for 24 hours. An owner who forgot theirs uses `python -m backend.reset_password`.
- Storage used against the database's limit, with a warning when it is nearly full.

## Reading invoices: serials and learning

- Serial numbers printed under a product (one per unit, long digit runs with a shared start) are kept on that product's line, not read as more products. The line shows how many were read and warns when that differs from the quantity.
- The model number on the line under a description belongs to that row.
- The seller is read from its own labels ("Register Office", "Dispatch From"), never from address or shipping boxes. The invoice number is read from its own column.
- Every confirmed invoice teaches the next one from the same supplier: its exact name, the shape of its invoice numbers (fixing OCR slips like "I" for "1" and "1" for "/"), and its product codes (fixing look-alike characters only, like "O" for "6").
