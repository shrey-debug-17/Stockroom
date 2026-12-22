# Put Stockroom online

This uses Render to run the app and MongoDB Atlas for the records and photos. Both have free plans.

## 1. Database: MongoDB Atlas

1. Create a free cluster, in Mumbai or Singapore if offered.
2. Under Database Access, add a database user with the role "Read and write to any database" and a long generated password.
3. Under Network Access, add `0.0.0.0/0` for now. The password is what protects the database, so keep it long and private. Once the app runs, you can tighten this: in Render, open the service, choose Connect, then Outbound, add each address range listed there to Network Access, and delete `0.0.0.0/0`. If the app then can't reach MongoDB, add `0.0.0.0/0` back.
4. Choose Connect, then Drivers, and copy the connection string. Put the password in place of `<db_password>`.

## 2. Code: GitHub

Create an empty **private** repository, then run this inside the `stockroom` folder:

```
git init -b main
git add .
git commit -m "Stockroom"
git remote add origin https://github.com/YOUR-NAME/stockroom.git
git push -u origin main
```

`.gitignore` already keeps `.env`, photos and local data out.

## 3. App: Render

1. Choose New, then Blueprint, and pick the repository. Render reads `render.yaml`. It sets up a
   Python service whose build also builds the screens with Node, which Render's Python runtime
   includes.
2. Fill in the two values it asks for:
   - `MONGODB_URI`: the connection string from step 1.
   - `SIGNUP_CODE`: a phrase you make up, at least 8 characters. Only someone who knows it can start a new team.
3. Deploy. When it says Live, open the `https://….onrender.com` address.

If the deploy fails its health check, open the logs. "Can't reach MongoDB" means the connection
string or the Network Access setting is wrong.

## 4. Phone

1. Open the address, choose Create an account, and enter your setup code.
2. Add it to the home screen. iPhone: Share, then Add to Home Screen. Android: the browser menu, then Add to Home screen or Install.
3. Teammates create an account with the invite code from your Team screen. They don't need the setup code.

## Limits of the free plans

- The app sleeps after 15 minutes without visitors, and the next visit waits about a minute.
  If the app was already open, it says the server is waking up and sends the tap or photo once it's awake.
- Atlas stores 512 MB, photos included. Invoice photos take up to about 1 MB each and are kept; box photos are deleted after 72 hours. The Team page shows how much is used. When it is full, uploads are refused with a clear message, and nothing already saved is lost.
- Free clusters have no backups of their own. On the Team page the owner can download one: do it every week, and before each update.

## Backups

The owner downloads a zip of every record from the Team page: invoices, receipts, stock, challans,
dispatches and the activity log. Photos, invoice documents and passwords are not in it, so keep the
invoice PDFs too. To put a backup back, run this on a computer with the project and an **empty** database:

```
MONGODB_URI="…" MONGODB_DB=stockroom FILE_STORE=mongodb python -m backend.restore stockroom-backup.zip
```

It prints a reset code for the owner, who signs in with it and then makes codes for the others on the
Team page.

## An owner who forgot the password

Members ask the owner for a reset code. An owner needs someone who can reach the database:

```
MONGODB_URI="…" python -m backend.reset_password owner@example.com
```

It prints a code that works once, for 24 hours, under Forgot your password? on the sign-in page.

## Update later

Commit and push. Render rebuilds by itself, and records and photos stay in Atlas. A change to
`render.yaml` is applied by the Blueprint on the same push.
