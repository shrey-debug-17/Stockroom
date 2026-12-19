# Stockroom

A phone-friendly web app for warehouse receiving. Upload a supplier invoice, check what was
read from it, photograph carton labels, and reconcile what arrived against what was ordered.

Invoices are grouped by supplier. Open a supplier and enter its website once: the server
fetches the company's icon through Google's public favicon service and keeps it. If none is
found, upload a logo instead.

Box counts come from the labels found in a photo. If one is missed or extra, tap Fix the box
count and tap the photo to add or remove boxes.

Box photos are made smaller on the phone before upload (about 300 KB). To keep the free 512 MB
database from filling up, each box photo is deleted 72 hours after upload, or once its item is
confirmed or removed, whichever is later. What was counted from it stays. Invoice files are
never deleted. The server checks for old photos when it starts and then every hour.

Invoices can arrive by email. On the Team page the owner makes an email key and copies a
short Google Apps Script (`scripts/gmail-to-stockroom.gs`) into the Gmail account that gets
the invoices. Every 10 minutes it sends new PDF attachments to `/api/intake/invoices` with the
key. Stockroom never holds the Gmail password. PDFs with digital text are filled in on arrival;
scanned ones are read on the phone when opened. The same attachment, the same PDF or the same
supplier and invoice number arriving again makes no second invoice.

Needs Node.js 22.13 or newer.

## Try it on your computer

```
npm install
npm run dev:local
```

Open http://localhost:3000 and create an account. This runs its own MongoDB, which the first
start downloads. Data stays in `.data/` and files in `storage/`.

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
They hold your settings, records and photos. Then run `npm install` again.

## Put it online

Follow `DEPLOY.md` for Render and MongoDB Atlas. To run it on a server of your own:

```
npm run build
npm start
```

Serve it over HTTPS, because sign-in cookies are HTTPS-only in production. Set `SIGNUP_CODE`, or
anyone who finds the address can start a team. If the server's disk doesn't survive restarts, set
`FILE_STORE=mongodb`.

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev:local` | Development, with its own local MongoDB |
| `npm run dev` | Development, using `MONGODB_URI` |
| `npm run check` | Type-check |
| `npm test` | All tests |
| `npm run test:unit` | Reading and quantity tests only, no database |
| `npm run build`, `npm start` | Production build and server |
| `npm run db:init` | Check the connection and create indexes |

The API tests need a real MongoDB. They use `TEST_MONGODB_URI` if it is set, otherwise they start
a temporary server. They never use `MONGODB_URI`, and they delete the database they create. If
no server can start, they are skipped with a warning, so check for "skipped" in the summary.
Stock changes run as transactions, so `TEST_MONGODB_URI` must be a replica set. Atlas always is.
For a local `mongod`, start it with `--replSet rs0` and run `rs.initiate()` once in `mongosh`.

See `requirements.md` for what the app must do and `architecture.md` for how it works.
