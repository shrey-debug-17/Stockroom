/**
 * Gmail to Stockroom
 *
 * Sends invoice PDFs that arrive in this Gmail account to Stockroom, where they appear on the
 * Invoices page marked "From email", ready to check. Runs every 10 minutes on Google's servers.
 * Stockroom never sees this Gmail password; the script only sends the PDF attachments.
 *
 * Set up once (about 5 minutes):
 *   1. In Stockroom, open Team, then Invoices from email, and make an email key.
 *   2. Here, open Project Settings (gear icon), then Script Properties, and add:
 *        Property: STOCKROOM_KEY    Value: the key from step 1
 *   3. Back in the editor, choose the function "setUp" at the top and click Run.
 *      Allow the access Google asks for. This turns on the 10-minute schedule.
 *   4. Optional: choose "sendLast30Days" and click Run to bring in recent invoices now.
 *
 * To stop: choose "turnOff" and click Run, or turn off the key in Stockroom.
 */

// The Stockroom site that receives the invoices.
const STOCKROOM_URL = "{{STOCKROOM_URL}}";

// Which mails to look at. Change it to narrow things down, for example
// 'has:attachment filename:pdf label:invoices' if a Gmail filter labels invoice mails.
const SEARCH = "has:attachment filename:pdf -in:chats -in:spam -in:trash";

// Only send mails from these addresses or domains, for example ["autonics.com", "billing@avinya.in"].
// Leave it empty to send PDFs from anyone. A list is safer once you know your suppliers.
const ONLY_FROM = [];

// Mails that were sent are labelled with this, so you can see what went to Stockroom.
const LABEL = "Sent to Stockroom";

function setUp() {
  turnOff();
  key_(); // stops here with a clear message if the key is missing
  ScriptApp.newTrigger("sendInvoices").timeBased().everyMinutes(10).create();
  sendInvoices();
  console.log("Done. New invoice PDFs will be sent to Stockroom every 10 minutes.");
}

function turnOff() {
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === "sendInvoices")
    .forEach((t) => ScriptApp.deleteTrigger(t));
}

function sendInvoices() {
  send_(3);
}

function sendLast30Days() {
  send_(30);
}

function send_(days) {
  const key = key_();
  const store = PropertiesService.getUserProperties();
  // Ids of mails already sent. Stockroom also ignores repeats, so a short memory is enough.
  const done = JSON.parse(store.getProperty("sentIds") || "[]");
  const label = GmailApp.getUserLabelByName(LABEL) || GmailApp.createLabel(LABEL);
  const threads = GmailApp.search(`${SEARCH} newer_than:${days}d`, 0, 100);
  let awake = false;
  let sent = 0;

  for (const thread of threads) {
    for (const message of thread.getMessages()) {
      const id = message.getId();
      if (done.includes(id)) continue;
      const from = message.getFrom();
      if (ONLY_FROM.length && !ONLY_FROM.some((allowed) => from.toLowerCase().includes(String(allowed).toLowerCase()))) continue;
      const pdfs = message
        .getAttachments({ includeInlineImages: false })
        .filter((a) => a.getContentType() === "application/pdf" || /\.pdf$/i.test(a.getName()));
      if (pdfs.length === 0) {
        done.push(id);
        continue;
      }
      if (!awake) awake = wake_();
      if (!awake) {
        console.log("Stockroom didn't answer. Trying again on the next run.");
        return save_(store, done);
      }
      let allSent = true;
      pdfs.forEach((pdf, index) => {
        const response = UrlFetchApp.fetch(`${STOCKROOM_URL}/api/intake/invoices`, {
          method: "post",
          contentType: "application/pdf",
          payload: pdf.getBytes(),
          muteHttpExceptions: true,
          headers: {
            Authorization: `Bearer ${key}`,
            "X-Mail-Id": encodeURIComponent(`${id}:${index}`),
            "X-Mail-From": encodeURIComponent(from),
            "X-Mail-Subject": encodeURIComponent(message.getSubject()),
            "X-Mail-Date": encodeURIComponent(message.getDate().toISOString()),
            "X-File-Name": encodeURIComponent(pdf.getName()),
          },
        });
        const code = response.getResponseCode();
        if (code === 401) throw new Error("Stockroom refused the email key. Make a new key on the Team page and put it in Script Properties.");
        if (code === 201) sent++;
        // A file Stockroom can't use (400) is skipped for good; anything else is tried again later.
        if (code >= 500 || code === 429 || code === 408) allSent = false;
        if (code >= 400) console.log(`"${pdf.getName()}" from ${from}: ${response.getContentText().slice(0, 200)}`);
      });
      if (allSent) {
        done.push(id);
        thread.addLabel(label);
      }
    }
  }
  save_(store, done);
  if (sent > 0) console.log(`Sent ${sent} new invoice ${sent === 1 ? "PDF" : "PDFs"} to Stockroom.`);
}

function key_() {
  const key = PropertiesService.getScriptProperties().getProperty("STOCKROOM_KEY");
  if (!key) throw new Error("Add STOCKROOM_KEY in Project Settings > Script Properties first. Make the key on Stockroom's Team page.");
  return key.trim();
}

/** Stockroom's free server sleeps when idle and takes up to a minute to wake. */
function wake_() {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      if (UrlFetchApp.fetch(`${STOCKROOM_URL}/api/health`, { muteHttpExceptions: true }).getResponseCode() === 200) return true;
    } catch (error) {
      // Still waking up.
    }
    Utilities.sleep(15000);
  }
  return false;
}

function save_(store, done) {
  // A property holds at most 9 KB, so only the most recent ids are kept.
  store.setProperty("sentIds", JSON.stringify(done.slice(-300)));
}
