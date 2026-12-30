# Stockroom

A phone-friendly web app for warehouse receiving. Upload a supplier invoice, check what was
read from it, photograph carton labels, and reconcile what arrived against what was ordered.

Invoices are grouped by supplier. Open a supplier and enter its website once: the server
fetches the company's icon through Google's public favicon service and keeps it. If none is
found, upload a logo instead.

Box counts come from a model trained on the team's own photos, which runs on the phone. If a box is
missed or extra, tap Fix the box count and tap the photo to add or remove boxes. Those corrections
train the next model (training/README.md).

Goods go out in two ways. Finance's challan register says what went on trial, what came back (RTS) and what
was billed; a remark that isn't plain is asked about. And a bill (PDF, from Tally or another program) is
dispatched from the store: photograph the goods, the phone reads their labels and counts them against the bill, and
confirming takes them out of stock. A bill for goods already on trial closes that trial without touching stock.

Box photos are made smaller on the phone before upload (about 300 KB), and invoice photos too (up to about 1 MB). To keep the free 512 MB
database from filling up, each box photo is deleted 72 hours after upload, or once its item is
confirmed or removed, whichever is later. What was counted from it stays. Invoice and bill files are
never deleted. The server checks for old photos when it starts and then every hour.

Invoices can arrive by email. On the Team page the owner makes an email key and copies a
short Google Apps Script (`scripts/gmail-to-stockroom.gs`) into the Gmail account that gets
the invoices. Every 10 minutes it sends new PDF attachments to `/api/intake/invoices` with the
key. Stockroom never holds the Gmail password. PDFs with digital text are filled in on arrival;
scanned ones are read on the phone when opened. The same attachment, the same PDF or the same
supplier and invoice number arriving again makes no second invoice.

The server is Python (FastAPI, in `backend/`). The screens are TypeScript and React (in
`client/`), because phone browsers only run JavaScript; they also read photos on the phone
before anything is uploaded. Both share one MongoDB.

Needs Python 3.13 and Node.js 22.13 or newer (Node builds the screens).

## Try it on your computer

```
python -m venv .venv
.venv\Scripts\activate          (Mac or Linux: source .venv/bin/activate)
pip install -r requirements-dev.txt
npm install
npm run dev:local
```

Open http://localhost:3000 and create an account. This runs its own MongoDB, which the first
start downloads. Data stays in `.data/` and files in `storage/`. The Python server runs on port
3001 and reloads when a file in `backend/` changes; port 3000 serves the screens and passes `/api`
to it. The npm commands use `.venv`'s Python when that folder exists.

## Use your own MongoDB

1. Create a free cluster on MongoDB Atlas, add a database user, and allow your IP address
   under Network Access.
2. Copy `.env.example` to `.env` and set `MONGODB_URI`.
3. Run `npm run db:init` to check the connection and create the indexes. The app also does this
   when it starts, and running it again is safe.
4. Run `npm run dev`.

## Open it on a phone

Connect the phone to the same Wi-Fi and open `http://<your computer's IP address>:3000`.

Photographing works on the phone this way, because it uses the phone's own camera app. The live
camera window on a computer needs `http://localhost` or HTTPS, which is a browser rule.

## Update from an earlier copy

Stop the app, then copy your `.env`, `.data/` and `storage/` into the new folder before starting it.
They hold your settings, records and photos. Then run `pip install -r requirements-dev.txt` and
`npm install` again.

## Put it online

Follow `DEPLOY.md` for Render and MongoDB Atlas. To run it on a server of your own:

```
pip install -r requirements.txt
npm ci --include=dev
npm run build
APP_ENV=production python -m backend.main
```

Serve it over HTTPS, because sign-in cookies are HTTPS-only in production. Set `SIGNUP_CODE`, or
anyone who finds the address can start a team. If the server's disk doesn't survive restarts, set
`FILE_STORE=mongodb`.

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev:local` | Development, with its own local MongoDB |
| `npm run dev` | Development, using `MONGODB_URI` |
| `npm run check` | Type-check the screens, and check `client/src/api-contract.ts` is up to date |
| `npm run contract` | Rewrite `client/src/api-contract.ts` after changing what the API takes or returns |
| `npm test` | All tests: Python, then TypeScript |
| `npm run test:python` | The server's tests (`pytest backend/tests`). Those for the reading rules need no database; those for sign-in, access, stock and files need `TEST_MONGODB_URI` and are skipped without it |
| `npm run test:client` | The phone's photo reading, and the API tests against the Python server |
| `npm run build` | Build the screens into `dist/client`, which the Python server serves |
| `npm run db:init` | Check the connection and create indexes |
| `python -m backend.reset_password <email>` | A one-time reset code for an owner who forgot the password |
| `python -m backend.restore <backup.zip>` | Put a downloaded backup into an empty database |
| `python -m backend.rules parseInvoice` | Run one reading rule on JSON from standard input |

## Where things are

| Folder | What it holds |
| --- | --- |
| `backend/rules/` | Reading invoices, bills, labels and challan registers; one rule per supplier in `supplier_rules.py` |
| `backend/services/` | Invoices, receiving, stock, challans, trials, bills, reports, sign-in |
| `backend/api/` | The API: `procedures.py` lists every call, `check.py` checks what comes in, `contract.py` says what goes out |
| `client/src/` | The screens. `rpc.ts` calls the API, typed from `api-contract.ts`, which is made from `contract.py`. `awake.ts` waits for a sleeping server and sends the request again |
| `client/src/ocr/` | Reading photos and PDFs on the phone |
| `client/src/rules/` | The few rules the phone shows while typing. `tests/unit/sameAsServer.test.ts` keeps them the same as Python's |

`backend/tests/test_api_*.py` run the whole server in the test's own process: who may do what, sign-in and
passwords, stock under many people at once, and files made to break things.

The API tests (`tests/integration`) start the Python server and need a real MongoDB. They use `TEST_MONGODB_URI` if it is set, otherwise they start
a temporary server. They never use `MONGODB_URI`, and they delete the database they create. If
no server can start, they are skipped with a warning, so check for "skipped" in the summary.
Stock changes run as transactions, so `TEST_MONGODB_URI` must be a replica set. Atlas always is.

The Python tests refuse any package that `requirements.txt` doesn't bring in, even when it is installed on your computer. The
server doesn't have it either, and some libraries work differently when it's there. When you add or update a package, pin what it
brings in too.
For a local `mongod`, start it with `--replSet rs0` and run `rs.initiate()` once in `mongosh`.

See `requirements.md` for what the app must do and `architecture.md` for how it works.
