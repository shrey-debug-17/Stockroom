# Put Stockroom online

This uses Render to run the app and MongoDB Atlas for the records and photos. Both have free plans.

## 1. Database: MongoDB Atlas

1. Create a free cluster, in Mumbai or Singapore if offered.
2. Under Database Access, add a database user with the role "Read and write to any database" and a long generated password.
3. Under Network Access, add `0.0.0.0/0`. The app on Render doesn't have one fixed address of its own, so the password is what protects the database. Keep it long and private.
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
- Atlas stores 512 MB, photos included. That is roughly 150 to 250 phone photos at 2 to 3 MB each. After that, uploads are refused with a clear message, and nothing already saved is lost.
- Free clusters have no backups. Before depending on this for real stock, move to a paid cluster with backups.

## Update later

Commit and push. Render rebuilds by itself, and records and photos stay in Atlas. A change to
`render.yaml` is applied by the Blueprint on the same push.
