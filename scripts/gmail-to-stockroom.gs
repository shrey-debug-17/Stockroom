/**
 * Gmail to Stockroom
 *
 * Sends supplier invoice PDFs that arrive in this Gmail account to Stockroom, where they appear
 * on the Invoices page marked "From email", ready to check. Runs every 10 minutes on Google's
 * servers. Stockroom never sees this Gmail password; the script only sends PDF attachments.
 *
 * Personal mail is never sent:
 *   - Mails from banks, card companies, payment apps, brokers, insurers and the tax portal are
 *     skipped before their attachments are even opened (see BLOCKED_SENDERS below).
 *   - Mails whose subject or file name says statement, policy, ticket, payslip and so on are
 *     skipped, and so are promotions and social mail.
 *   - As a last safety net, Stockroom itself turns away any PDF that doesn't read as an invoice
 *     and keeps nothing of it.
 *   - Scanned PDFs can't be checked by Stockroom, so they are only taken from senders listed
 *     in ONLY_FROM below.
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
const SEARCH = "has:attachment filename:pdf -in:chats -in:spam -in:trash -category:promotions -category:social -from:bank";

// Your suppliers' addresses or domains, for example ["autonics.com", "billing@your-supplier.com"].
// When this list has entries, only their mails are sent, and scanned invoices from them are taken.
// Leave it empty to send PDFs from anyone; Stockroom then keeps only the ones that read as
// product invoices.
const ONLY_FROM = [];

// Mails from these senders are never opened. Every bank is blocked already: any sender whose
// name has the word "bank" or whose address has "bank" in it (hdfcbank.net, axis.bank.in).
// These are the other personal senders. Each one is a name in the sender's address, so
// "amazon" blocks amazon.in and amazon.com, and "gov.in" blocks every gov.in address.
// Add more if something personal still gets through.
const BLOCKED_SENDERS = [
  // Cards, wallets and payment apps
  "sbicard", "americanexpress", "aexp", "onecard", "sliceit", "uni.club", "cred.club", "paytm", "phonepe",
  "mobikwik", "razorpay", "getsimpl", "lazypay", "bajajfinserv", "bajajfinance", "hdfcsec", "icicisecurities",
  // Brokers, mutual funds and depositories
  "zerodha", "groww", "upstox", "angelone", "5paisa", "kotaksecurities", "camsonline", "kfintech",
  "nsdl", "cdsl", "mfcentral", "smallcase",
  // Insurance and loans
  "licindia", "policybazaar", "acko", "godigit", "hdfclife", "iciciprulife", "sbilife", "starhealth", "tataaig",
  "careinsurance", "nivabupa", "homecredit", "tatacapital", "muthoot", "manappuram",
  // Tax and government
  "incometax", "gov.in", "nic.in", "epfindia", "uidai",
  // Personal shopping, travel and utilities
  "amazon", "flipkart", "myntra", "swiggy", "zomato", "irctc", "makemytrip", "goibibo", "airindia", "goindigo",
  "uber", "olacabs", "jio", "airtel", "vodafone", "myvi", "bescom", "msedcl", "tatapower", "netflix", "spotify",
];

// Mails whose subject or attachment name contains any of these are never sent.
const SKIP_WORDS = [
  "statement", "e-statement", "estatement", "credit card", "debit card", "account summary",
  "policy", "premium", "insurance", "payslip", "pay slip", "salary", "form 16", "itr", "tax return",
  "ticket", "boarding", "itinerary", "booking", "reservation", "mutual fund", "sip", "demat",
  "contract note", "loan", "emi", "electricity", "mobile bill", "broadband", "recharge",
];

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
  // Each run looks at the last day only; runs every 10 minutes overlap plenty. This keeps the
  // script well inside Gmail's free daily limits.
  send_(1);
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
  // If Stockroom was unreachable, wait an hour before trying again, so a long outage doesn't
  // use up the script's free daily run time.
  const retryAt = Number(store.getProperty("retryAt") || 0);
  if (Date.now() < retryAt) return;
  const threads = GmailApp.search(`${SEARCH} newer_than:${days}d`, 0, days > 1 ? 100 : 50);
  let awake = false;
  let sent = 0;

  for (const thread of threads) {
    for (const message of thread.getMessages()) {
      const id = message.getId();
      if (done.includes(id)) continue;
      const from = message.getFrom();
      // Banks and other personal senders are skipped before anything else is read.
      if (blocked_(from)) {
        done.push(id);
        continue;
      }
      if (ONLY_FROM.length && !ONLY_FROM.some((allowed) => from.toLowerCase().includes(String(allowed).toLowerCase()))) continue;
      const subject = message.getSubject() || "";
      const pdfs = message
        .getAttachments({ includeInlineImages: false })
        .filter((a) => a.getContentType() === "application/pdf" || /\.pdf$/i.test(a.getName()))
        .filter((a) => !personal_(`${subject} ${a.getName()}`));
      if (pdfs.length === 0) {
        done.push(id);
        continue;
      }
      if (!awake) awake = wake_();
      if (!awake) {
        console.log("Stockroom didn't answer. Trying again in an hour.");
        store.setProperty("retryAt", String(Date.now() + 60 * 60 * 1000));
        return save_(store, done);
      }
      let allSent = true;
      let accepted = false;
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
            "X-Mail-Subject": encodeURIComponent(subject),
            "X-Mail-Trusted": ONLY_FROM.length ? "1" : "0",
            "X-Mail-Date": encodeURIComponent(message.getDate().toISOString()),
            "X-File-Name": encodeURIComponent(pdf.getName()),
          },
        });
        const code = response.getResponseCode();
        if (code === 401) throw new Error("Stockroom refused the email key. Make a new key on the Team page and put it in Script Properties.");
        if (code === 201) sent++;
        if (code === 200 || code === 201) accepted = true;
        // Not an invoice (422) or not a usable file (400): skipped for good. Server trouble: tried again later.
        if (code >= 500 || code === 429 || code === 408) allSent = false;
        if (code >= 400) console.log(`Skipped "${pdf.getName()}" from ${from}: ${reason_(response)}`);
      });
      if (allSent) done.push(id);
      if (accepted) thread.addLabel(label);
    }
  }
  save_(store, done);
  if (sent > 0) console.log(`Sent ${sent} new invoice ${sent === 1 ? "PDF" : "PDFs"} to Stockroom.`);
}

function blocked_(from) {
  const sender = from.toLowerCase();
  // A supplier you list in ONLY_FROM is never blocked.
  if (ONLY_FROM.some((allowed) => sender.includes(String(allowed).toLowerCase()))) return false;
  const address = (sender.match(/<([^>]+)>/) || [null, sender])[1].trim();
  const domain = address.split("@").pop();
  const parts = domain.split(".");
  const name = sender.replace(/<[^>]*>/, "");
  // Every bank: "HDFC Bank" as the name, or "bank" in the address's domain.
  if (/\bbank\b/.test(name) || parts.some((part) => part.includes("bank"))) return true;
  // Whole names only, so "amazon" doesn't block "amazonite-tools.com".
  return BLOCKED_SENDERS.some((word) => (word.includes(".") ? domain === word || domain.endsWith(`.${word}`) : parts.includes(word)));
}

function personal_(text) {
  const words = text.toLowerCase();
  return SKIP_WORDS.some((word) => new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(words));
}

function reason_(response) {
  try {
    const body = JSON.parse(response.getContentText());
    return body.reason || body.message || response.getResponseCode();
  } catch (error) {
    return response.getResponseCode();
  }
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
