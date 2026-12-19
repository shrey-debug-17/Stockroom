import { findDates } from "./dates";
import { COUNT_UNIT_PATTERN, normaliseUnit, roundQty } from "./quantity";
import { looseCode } from "./reconcile";
import { PAGE_BREAK, ruleFor, type SupplierRule } from "./supplierRules";

/**
 * Turns OCR text into editable suggestions. Nothing here is trusted: every value goes to
 * a review screen, and a field that cannot be read stays empty instead of being guessed.
 */

/** Text from each OCR pass. A digital PDF only has `full` and `heading`. */
export interface InvoiceText {
  full: string;
  header?: string;
  items?: string;
  codes?: string;
  /** Lines printed in the largest type near the top of the first page, largest first. */
  heading?: string;
}

export interface SuggestedLine {
  productCode: string;
  description: string;
  orderedQty: number | null;
  unit: string;
}

export interface InvoiceSuggestion {
  supplier: string;
  invoiceNumber: string;
  invoiceDate: string | null;
  lines: SuggestedLine[];
  /** Services on the invoice (credits, subscriptions): nothing arrives, so they aren't order lines. */
  services?: string[];
}

const GSTIN = /\b\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]{3}\b/i;
const CIN = /\b[LU]\d{5}[A-Z]{2}\d{4}[A-Z]{3}\d{6}\b/i;
const PAN = /\b[A-Z]{5}\d{4}[A-Z]\b/i;
const TAX_LABEL = /\b(?:gst(?:in|1n|ln)?|uin|cin|c1n|pan|tan|irn|ack|udyam|iec|arn)\b/i;

const TITLE =
  /^(?:(?:tax|proforma|commercial|retail|gst)\s+)?invoice\b|original\s+for|duplicate\s+for|triplicate|e-?\s?invoice|delivery\s+challan|^page\b|bill\s+of\s+supply/i;
const BUYER_LABEL = /\b(?:buyer|bill(?:ed)?\s*to|ship(?:ped)?\s*to|consignee|customer|deliver(?:y|ed)?\s*(?:to|at)|sold\s*to)\b/i;
const ADDRESS =
  /\b(?:plot|floor|road|rd|street|nagar|sector|phase|industrial\s+(?:area|estate)|building|bldg|tower|near|opp|dist|taluka|village|pin(?:code)?|state\s*(?:name)?|midc|gidc|survey|gala|unit\s+no|shop|block|lane|marg|chowk)\b|\b\d{6}\b/i;
const CONTACT = /@|www\.|\b(?:e-?mail|phone|tel|mob(?:ile)?|fax|contact|website)\b/i;

/* ------------------------------------------------------------------ lines */

function toLines(text: string): string[] {
  return text
    .replace(/\r/g, "")
    .replace(/[‐‑‒–—]/g, "-")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    // Table borders and specks come back as lines with almost no letters or digits.
    .filter((l) => l.replace(/[^A-Za-z0-9]/g, "").length >= 2);
}

/* --------------------------------------------------------------- supplier */

const SUFFIX =
  /\b(?:(?:pvt|private|p)\b[\s.,)]*(?:ltd|limited|l[it]d)\b|ltd\b|limited\b|llp\b|inc\b|gmbh\b|corp(?:oration)?\b|co\b\.?\s*,?\s*ltd\b)[.,]?/i;

/** If only these words precede "Pvt. Ltd.", the real name started on the line above. */
const GENERIC = new Set(
  "india indian private pvt automation industries industrial technologies technology solutions enterprises systems international trading engineering electricals electronics products services controls group the and & co of".split(
    " ",
  ),
);

function nameLike(line: string): boolean {
  return (
    /[A-Za-z]{3}/.test(line) &&
    !/\d/.test(line) &&
    !line.includes(":") &&
    line.length <= 60 &&
    !hasInvoiceLabel(line) &&
    ![TITLE, BUYER_LABEL, ADDRESS, CONTACT, TAX_LABEL, OTHER_REF_LABEL].some((p) => p.test(line)) &&
    !/\b(?:dated?|invoice|payment|description|amount|total)\b/i.test(line)
  );
}

function cleanStart(text: string): string {
  return text
    .replace(/^[^A-Za-z0-9]+/, "")
    .replace(/^(?:supplier|seller|vendor|sender|from|sold\s+by|name)\s*(?:name)?\s*[:\-]\s*/i, "")
    .replace(/^(?:m\/s\.?|for)\s+/i, "")
    .replace(/^[^A-Za-z0-9]+/, "")
    .trim();
}

function tidySupplier(name: string): string {
  return name
    .replace(/\s+/g, " ")
    .replace(/\bpvt\b[.,\s]*/i, "Pvt. ")
    .replace(/\b(?:ltd|l[it]d)\b[.,]*\s*$/i, "Ltd.")
    .replace(/[,;:\s]+$/, "")
    .trim();
}

function supplierCandidates(lines: string[]): { name: string; score: number }[] {
  const out: { name: string; score: number }[] = [];
  let buyerAt = -100;
  lines.forEach((line, i) => {
    if (BUYER_LABEL.test(line)) buyerAt = i;
    const suffix = SUFFIX.exec(line);
    if (!suffix) return;

    let name = cleanStart(line.slice(0, suffix.index + suffix[0].length));
    const signature = /(?:^|\s)for\s+/i.test(line.slice(0, suffix.index));
    if (signature) name = cleanStart(name.replace(/^.*\bfor\s+/i, ""));

    const beforeSuffix = name.slice(0, Math.max(name.search(SUFFIX), 0)).trim();
    const words = beforeSuffix.split(/\s+/).filter(Boolean);
    const above = i > 0 ? cleanStart(lines[i - 1]!) : "";
    if (above && nameLike(above) && !SUFFIX.test(above)) {
      if (/^[a-z]/.test(name) && !/^(?:pvt|private|ltd|limited|llp)\b/.test(name)) {
        name = above + name; // "Autonics Aut" + "omation India": split inside a word
      } else if (words.every((w) => GENERIC.has(w.toLowerCase().replace(/[.,]/g, "")))) {
        name = `${above} ${name}`;
      }
    }
    name = tidySupplier(name);
    if (TAX_LABEL.test(name) || GSTIN.test(name) || CIN.test(name) || PAN.test(name) || CONTACT.test(name)) return;
    if (name.replace(SUFFIX, "").replace(/[^A-Za-z]/g, "").length < 2) return;

    let score = 10 - Math.min(i, 8);
    if (i - buyerAt <= 3) score -= 20;
    if (signature) score += 9; // "for <supplier>" above the authorised signatory
    if (/^[a-z]/.test(name)) score -= 8; // the tail of a split name whose start was lost
    if (/\d{2,}/.test(name)) score -= 6;
    if (/\b(?:bank|declaration|jurisdiction|insurance)\b/i.test(name)) score -= 12;
    out.push({ name, score });
  });
  return out;
}

/**
 * The supplier's name is the heading printed in the largest type. "TAX INVOICE" and similar
 * titles are often as large, so the largest line that reads as a name wins.
 */
function supplierFromHeading(heading: string): string {
  const lines = toLines(heading);
  for (let i = 0; i < lines.length; i++) {
    const name = cleanStart(lines[i]!);
    if (!headingName(name)) continue;
    // A name set on two lines of the same size: "Autonics Automation" / "India Pvt. Ltd."
    const next = lines[i + 1] ? cleanStart(lines[i + 1]!) : "";
    if (!SUFFIX.test(name) && next && SUFFIX.test(next) && headingName(next)) return tidySupplier(`${name} ${next}`);
    return tidySupplier(name);
  }
  return "";
}

function headingName(line: string): boolean {
  return (
    line.replace(/[^A-Za-z]/g, "").length >= 3 &&
    line.length <= 80 &&
    !TITLE.test(line) &&
    !hasInvoiceLabel(line) &&
    ![BUYER_LABEL, CONTACT, TAX_LABEL, GSTIN, CIN].some((p) => p.test(line)) &&
    !/\b(?:original|duplicate|triplicate|copy|page)\b/i.test(line) &&
    (line.match(/\d/g) ?? []).length <= 2
  );
}

function findSupplier(passes: string[][], heading = ""): string {
  const fromHeading = supplierFromHeading(heading);
  if (fromHeading) return fromHeading;
  for (const lines of passes) {
    const labelled = lines.map((l) => /^\W*(?:supplier|seller|vendor|sender|sold\s+by)\s*(?:name)?\s*[:\-]\s*(.{3,})$/i.exec(l)).find(Boolean);
    if (labelled && !SUFFIX.test(labelled[1]!)) return tidySupplier(labelled[1]!);
  }
  const totals = new Map<string, { name: string; score: number }>();
  for (const { name, score } of passes.flatMap(supplierCandidates)) {
    const key = name.toLowerCase().replace(/[^a-z0-9]/g, "");
    const seen = totals.get(key);
    if (seen) seen.score += Math.max(score, 1);
    else totals.set(key, { name, score });
  }
  const best = [...totals.values()].sort((a, b) => b.score - a.score)[0];
  if (best && best.score > -8) return best.name;

  // No legal suffix anywhere: the first name-like line above the buyer is the best lead.
  for (const lines of passes) {
    for (const line of lines.slice(0, 8)) {
      if (BUYER_LABEL.test(line)) break;
      const name = cleanStart(line);
      if (nameLike(name) && name.replace(/[^A-Za-z]/g, "").length >= 5) return tidySupplier(name);
    }
  }
  return "";
}

/* --------------------------------------------------------- invoice number */

const INVOICE_LABEL = /(?<!way\s)(?<!proforma\s)\b(?:[il1|]nv(?:[o0][il1|]ce)?|bill)\s*\.?\s*(?:n[o0]\b|n[o0](?=[.:])|num(?:ber)?\b|#|№)\s*\.?/i;
const OTHER_REF_LABEL =
  /\b(?:e-?\s?way\s*bill|ack|order|p\.?o\.?|reference|ref|delivery\s*note|challan|dispatch(?:ed)?|despatch(?:ed)?|lr|rr|vehicle|a\/?c|account|ifsc|hsn|sac|irn|gstin|cin|pan|phone|mobile|quotation|contract|serial)\b[^A-Za-z0-9]*(?:doc\w*\s*)?(?:n[o0]s?|num(?:ber)?|#)?\b/i;

function looksLikeTaxId(token: string): boolean {
  const t = token.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (/^[0-9OISBZ]{2}[A-Z0-9]{13}$/.test(t) && !token.includes("/")) return true; // GSTIN, OCR slips included
  if (/^[LU1][0-9OISB]{5}[A-Z0-9]{15}$/.test(t)) return true; // CIN
  if (/^[A-Z]{5}[0-9OISB]{4}[A-Z]$/.test(t) && !/[\/-]/.test(token)) return true; // PAN
  return t.length > 22; // IRN fragments and other hashes
}

function numberTokens(line: string): { token: string; index: number }[] {
  const out: { token: string; index: number }[] = [];
  const pattern = /[A-Z0-9][A-Z0-9/\-_.#]*[A-Z0-9]|\d/gi;
  for (let m = pattern.exec(line); m; m = pattern.exec(line)) out.push({ token: m[0], index: m.index });
  return out;
}

function numberShape(token: string): number {
  if (!/\d/.test(token)) return -Infinity;
  if (looksLikeTaxId(token)) return -Infinity;
  if (findDates(token).some((d) => d.length >= token.length - 1)) return -Infinity;
  if (/^\d{1,3}(?:[.,]\d+)?$/.test(token) && token.length < 3) return -4;
  if (/^\d+\.\d{2}$/.test(token) || /^\d+%$/.test(token)) return -Infinity;
  let score = 0;
  if (/[A-Z]/i.test(token)) score += 3;
  if (/[\/]/.test(token)) score += 3;
  else if (/-/.test(token)) score += 1;
  if (/(?:^|\D)(?:20)?\d{2}-\d{2}(?:\D|$)/.test(token)) score += 3; // financial year, 26-27
  if (/^\d{6}$/.test(token)) score -= 2; // pincode shaped
  if (/^\d{10,}$/.test(token)) score -= 4; // phone, e-way bill or acknowledgement
  return score;
}

const TABLE_HEADER = /\b(?:description|particulars|hsn|sac|qty|quantity|rate|amount|per|disc)\b/gi;
function isTableHeader(line: string): boolean {
  return new Set((line.match(TABLE_HEADER) ?? []).map((w) => w.toLowerCase())).size >= 2;
}

/** The buyer's order number. Used as the invoice number only when the invoice has none. */
const ORDER_LABEL =
  /\b(?:(?:buyer'?s?|customer'?s?|purchase|sales|your|our|client'?s?)\s+)?(?:order|p\.?\s?o\.?|s\.?o\.?)\s*\.?\s*(?:n[o0]\b|n[o0](?=[.:/\-])|num(?:ber)?\b|#|ref(?:erence)?\b)\s*\.?/i;
const NOT_ORDER_LABEL =
  /\b(?:e-?\s?way\s*bill|ack|reference|ref|delivery\s*note|challan|dispatch(?:ed)?|despatch(?:ed)?|lr|rr|vehicle|a\/?c|account|ifsc|hsn|sac|irn|gstin|cin|pan|phone|mobile|quotation|contract|serial|invoice|inv)\b[^A-Za-z0-9]*(?:doc\w*\s*)?(?:n[o0]s?|num(?:ber)?|#)?\b/i;

function findInvoiceNumber(passes: string[][]): string {
  const invoice = labelledNumber(passes, INVOICE_LABEL, OTHER_REF_LABEL);
  if (invoice) return invoice;

  // The label itself was unreadable: accept only a token with a full financial-year pattern.
  for (const raw of passes) {
    for (const line of raw.map((l) => l.replace(/\s*\/\s*/g, "/"))) {
      if (isTableHeader(line)) break;
      if (OTHER_REF_LABEL.test(line) || TAX_LABEL.test(line)) continue;
      const hit = numberTokens(line).find(({ token }) => numberShape(token) >= 9);
      if (hit) return hit.token;
    }
  }
  // No invoice number at all: the order number stands in for it. Only the header counts, since
  // rows often repeat the buyer's order number for each product.
  const headers = passes.map((lines) => {
    const table = lines.findIndex(isTableHeader);
    return table < 0 ? lines : lines.slice(0, table);
  });
  return labelledNumber(headers, ORDER_LABEL, NOT_ORDER_LABEL);
}

function labelledNumber(passes: string[][], labelPattern: RegExp, otherLabel: RegExp): string {
  const scores = new Map<string, { token: string; score: number }>();
  const offer = (token: string, score: number) => {
    const key = token.toUpperCase();
    const seen = scores.get(key);
    // A value found after several labels, or in several passes, is more likely the right one.
    if (seen) seen.score = Math.max(seen.score, score) + 1;
    else scores.set(key, { token, score });
  };

  for (const raw of passes) {
    const lines = raw.map((l) => l.replace(/\s*\/\s*/g, "/"));
    lines.forEach((line, at) => {
      for (const label of line.matchAll(new RegExp(labelPattern, "gi"))) {
        const after = label.index + label[0].length;
        for (let i = at; i < Math.min(at + 13, lines.length); i++) {
          const text = lines[i]!;
          if (i > at && isTableHeader(text)) break;
          const rowPenalty = (ADDRESS.test(text) ? 4 : 0) + (CONTACT.test(text) ? 6 : 0);
          const previous = i > at ? lines[i - 1]! : "";
          const underOtherLabel = i - 1 > at && otherLabel.test(previous) && !labelPattern.test(previous);
          for (const { token, index } of numberTokens(text)) {
            if (i === at && index < after) continue;
            const shape = numberShape(token);
            if (shape === -Infinity) continue;
            const lead = text.slice(i === at ? after : 0, index);
            let score = shape + 6 - (i - at) * 0.6 - rowPenalty;
            if (i === at && !/[A-Za-z0-9]/.test(lead)) score += 6; // printed right beside the label
            if (otherLabel.test(lead) || TAX_LABEL.test(lead)) score -= 9;
            if (underOtherLabel) score -= 4;
            if (shape <= 0 && i > at + 1) score -= 4; // a bare number needs to sit close to the label
            offer(token, score);
          }
        }
      }
    });
  }
  const best = [...scores.values()].sort((a, b) => b.score - a.score)[0];
  return best && best.score >= 4 ? best.token.replace(/[.\-_]+$/, "") : "";
}

function hasInvoiceLabel(line: string): boolean {
  return INVOICE_LABEL.test(line);
}

/* ------------------------------------------------------------------- date */

function findInvoiceDate(passes: string[][], invoiceNumber: string): string | null {
  const scores = new Map<string, number>();
  for (const lines of passes) {
    const firstLabel = lines.findIndex(hasInvoiceLabel);
    lines.forEach((line, i) => {
      for (const date of findDates(line)) {
        const lead = line.slice(0, date.index);
        const above = [lines[i - 1] ?? "", lines[i - 2] ?? ""];
        let score = 5 - Math.min(i, 20) * 0.15;
        if (/\b(?:[il1|]nv[o0][il1|]ce|bill)\s*(?:date|dt)\b/i.test(lead)) score += 10;
        else if (/\bdated?\b/i.test(lead)) score += 5;
        else if (above.some((l) => /\b(?:invoice\s*date|dated?)\b/i.test(l))) score += 4;
        if (invoiceNumber && line.toUpperCase().includes(invoiceNumber.toUpperCase())) score += 6;
        if (firstLabel >= 0 && i >= firstLabel && i - firstLabel <= 6) score += 2;
        if (/\b(?:ack|due|order|delivery|challan|lr|po|valid|expiry|mfg|print(?:ed)?)\b[^0-9]*$/i.test(lead)) score -= 9;
        else if (above[0] && /\b(?:order|delivery|ack|due|challan)\b/i.test(above[0]) && !hasInvoiceLabel(above[0])) score -= 4;
        scores.set(date.iso, Math.max(scores.get(date.iso) ?? -Infinity, score));
      }
    });
  }
  const best = [...scores].sort((a, b) => b[1] - a[1])[0];
  return best && best[1] > 0 ? best[0] : null;
}

/* ------------------------------------------------------------ order lines */

/**
 * Lines inside a product row that only refer to other documents: "PO No./Date.: 697-10/LADDER",
 * "Pick Slip No.- 81310270", "Batch: B23". Their numbers look like product codes but aren't.
 */
const REFERENCE =
  /(?:^|\s)(?:(?:buyer'?s?|customer'?s?|your|our|cust\.?)\s+)?(?:p\.?\s?o\.?|purchase\s+order|sales\s+order|s\.?o\.?|order|pick\s*slip|packing\s*slip|slip|d\.?c\.?|delivery\s*(?:note|challan)|challan|dispatch|despatch|indent|grn|ref(?:erence)?|batch|lot|serial|s\/?n|mfg|exp(?:iry)?|warranty|imei)\s*\.?\s*(?:(?:n[o0]s?\b|num(?:ber)?\b|#|date\b|dt\b)\.?\s*(?:[\/&]\s*(?:date|dt)\b\.?)?\s*[:\-=]?|[:=]|-(?=\s))/i;

/**
 * Charges listed among the products (freight, forwarding, delivery, packing and the like) are
 * never products, so their lines are left out.
 */
const CHARGE =
  /(?<![\w-])(?:freight|frei?ght|frieght|fright|frt|ferd|fwd|frwd|forwarding|cartage|carriage|courier|postage|octroi|p\s*&\s*f|p\s*and\s*f)(?![\w-])|(?<![\w-])(?:delivery|del|transport(?:ation)?|shipping|packing|packaging|handling|loading|unloading|insurance|service|installation|labou?r|misc(?:ellaneous)?|other|extra)\s+(?:charges?|chgs?|chrgs?|exp(?:enses)?|cost)(?![\w-])|(?<![\w-])(?:discount|tcs|round(?:ing|ed)?\s*off)(?![\w-])/i;

const ROWS_END = /^\W*(?:sub\s*)?total\b|\b(?:[cs]gst|igst|taxable\s+value|amount\s+chargeable|round(?:ed)?\s*off|bank\s+details|declaration|grand\s+total|authori[sz]ed)\b/i;
const QTY_WITH_UNIT = new RegExp(`(?<![\\w.,/-])(\\d{1,3}(?:,\\d{2,3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?)\\s*(${COUNT_UNIT_PATTERN})\\b\\.?`, "i");

/** A Tally-style quantity, printed with three decimals ("7.000") when its unit is on another line. */
const THREE_DECIMALS = /(?<![\w.,/-])(\d{1,3}(?:,\d{3})*|\d+)\.\d{3}(?![\d.,])/g;

/** A model number: letters and digits together, and not a quantity, rating, date or tax ID. */
function isProductCode(token: string): boolean {
  if (token.length < 4 || token.length > 32) return false;
  if (!/[A-Z]/i.test(token) || !/\d/.test(token)) return false;
  if (looksLikeTaxId(token) || findDates(token).length > 0) return false;
  if (/^\d+(?:\.\d+)?(?:v|vdc|vac|a|ma|w|kw|hz|mm|cm|mtrs?|m|kgs?|g|ml|l|nos|n0s|pcs|units?|ea|sets?|box|rolls?|%|x\d+\w*)$/i.test(token)) return false;
  if (/^(?:hsn|sac|gst|igst|cgst|sgst|no|sl|sr|rs|inr)\W?\d*$/i.test(token)) return false;
  return true;
}

function codeTokens(line: string): string[] {
  const out: string[] = [];
  const pattern = /[A-Z0-9][A-Z0-9\-/.+]*[A-Z0-9]/gi;
  let previous: { text: string; end: number } | null = null;
  for (let m = pattern.exec(line); m; m = pattern.exec(line)) {
    const token = m[0];
    // A short prefix that belongs to the code: "E2B 2076A". Alone, "2076A" would read as 2076 amps.
    const prefixed =
      previous && m.index - previous.end === 1 && /^(?=.*[A-Z])(?=.*\d)[A-Z0-9]{2,3}$/i.test(previous.text) && /^\d[A-Z0-9]*[A-Z][A-Z0-9]*$/i.test(token);
    if (prefixed) out.push(`${previous!.text} ${token}`);
    else if (isProductCode(token)) out.push(token);
    previous = { text: token, end: m.index + token.length };
  }
  return out;
}

function plainNumbers(line: string): number[] {
  return (line.match(/(?<![\w/-])\d[\d,]*(?:\.\d+)?(?![\w/-])/g) ?? []).map((n) => Number(n.replace(/,/g, ""))).filter(Number.isFinite);
}

/** With no unit printed, the quantity is the number where quantity x rate gives the amount. */
function quantityByArithmetic(line: string): number | null {
  const numbers = plainNumbers(line);
  for (let q = 0; q < numbers.length; q++) {
    for (let r = q + 1; r < numbers.length; r++) {
      for (let a = r + 1; a < numbers.length; a++) {
        const [qty, rate, amount] = [numbers[q]!, numbers[r]!, numbers[a]!];
        if (qty > 0 && rate > 0 && amount > 0 && !(qty === 1 && q === 0) && Math.abs(qty * rate - amount) <= 0.01 * amount) return qty;
      }
    }
  }
  return null;
}

function readRows(lines: string[], needsHeader: boolean): SuggestedLine[] {
  const header = lines.findIndex(isTableHeader);
  if (header < 0 && needsHeader) return [];
  const rows: SuggestedLine[] = [];
  let open: SuggestedLine | null = null;
  let sinceCode = 0;
  // A long invoice carries on over pages that repeat the supplier, the buyer and the headings.
  let pageTop = false;

  for (const raw of lines.slice(header + 1)) {
    if (PAGE_BREAK.test(raw)) {
      pageTop = true;
      open = null;
      continue;
    }
    if (isTableHeader(raw)) {
      pageTop = false;
      continue;
    }
    if (pageTop) continue;
    if (ROWS_END.test(raw)) {
      if (rows.length > 0) break;
      continue;
    }
    if (CHARGE.test(raw)) {
      open = null; // what follows a charge isn't part of the product above it
      continue;
    }
    // A reference to another document ends the useful part of a line; at its start, the whole line.
    const ref = REFERENCE.exec(raw);
    const line = ref ? raw.slice(0, ref.index).trim() : raw;
    if (line.replace(/[^A-Za-z0-9]/g, "").length < 2) {
      sinceCode++;
      continue;
    }
    if (TAX_LABEL.test(line) || /\b(?:batch|lot|serial|s\/n)\b(?![\w-])/i.test(line)) continue;

    const unitMatch = QTY_WITH_UNIT.exec(line);
    const decimals = [...line.matchAll(THREE_DECIMALS)];
    const qty = unitMatch
      ? Number(unitMatch[1]!.replace(/,/g, ""))
      : (quantityByArithmetic(line) ?? (decimals.length === 1 && codeTokens(line).length > 0 ? Number(decimals[0]![0].replace(/,/g, "")) : null));
    const unit = unitMatch ? normaliseUnit(unitMatch[2]!) : "units";
    const code = codeTokens(line)[0] ?? "";
    const startsRow = code !== "" || (qty !== null && /[A-Za-z]{3}/.test(line.replace(QTY_WITH_UNIT, "")));

    if (open && open.orderedQty === null && qty !== null && sinceCode <= 3 && (!code || looseCode(code) === looseCode(open.productCode))) {
      open.orderedQty = roundQty(qty); // the quantity column came back on its own line
      open.unit = unit;
      continue;
    }
    // A second code under a row that already has a quantity is usually its description.
    if (startsRow && !(open && open.productCode && qty === null && sinceCode < 1)) {
      open = { productCode: code, description: describe(line, code, unitMatch?.[0]), orderedQty: qty === null ? null : roundQty(qty), unit };
      rows.push(open);
      sinceCode = 0;
      continue;
    }
    sinceCode++;
    if (open && !open.description && sinceCode === 1) {
      if (/[A-Za-z]{4}/.test(line) && !/\d{4}/.test(line)) open.description = line.replace(/^[^A-Za-z]+|[^A-Za-z0-9)]+$/g, "");
      // The maker's model number, printed under the seller's item code.
      else if (code && looseCode(code) !== looseCode(open.productCode)) open.description = describe(line, "", unitMatch?.[0]) || code;
    }
  }
  return rows.filter((r) => r.productCode || r.orderedQty !== null);
}

function describe(line: string, code: string, quantity: string | undefined): string {
  let rest = line;
  if (code) rest = rest.replace(code, " ");
  if (quantity) rest = rest.slice(0, Math.max(rest.indexOf(quantity), 0)) || rest.replace(quantity, " ");
  const words = rest
    .replace(/[|[\]{}]/g, " ")
    .replace(/(?<![\w-])\d{1,3}(?:,\d{2,3})+(?:\.\d+)?(?![\w-])|(?<![\w-])\d+\.\d+(?![\w-])/g, " ")
    .replace(/(?<![\w-])[\d,.]+%?(?![\w-])/g, " ")
    .replace(new RegExp(`\\b(?:${COUNT_UNIT_PATTERN})\\b`, "gi"), " ")
    .replace(/\s+/g, " ")
    .replace(/^[^A-Za-z0-9(]+|[^A-Za-z0-9)]+$/g, "");
  return /[A-Za-z]{3}/.test(words) ? words : "";
}

function findLines(text: InvoiceText, rule: SupplierRule | null): SuggestedLine[] {
  // The supplier's own rule reads its rows; the general reader steps in if it finds none.
  const byRule = (lines: string[]) => (rule ? rule.rows(lines) : []);
  const ruled = [byRule(toLines(text.full)), text.items ? byRule(toLines(text.items)) : []];
  const found = ruled.some((rows) => rows.length > 0);
  const fromFull = found ? ruled[0]! : readRows(toLines(text.full), true);
  const fromItems = found ? ruled[1]! : text.items ? readRows(toLines(text.items), false) : [];
  const codeVotes = new Map<string, Map<string, number>>();
  const vote = (code: string) => {
    if (!code) return;
    const key = looseCode(code);
    const votes = codeVotes.get(key) ?? new Map<string, number>();
    votes.set(code.toUpperCase(), (votes.get(code.toUpperCase()) ?? 0) + 1);
    codeVotes.set(key, votes);
  };
  for (const row of [...fromFull, ...fromItems]) vote(row.productCode);
  const focused = text.codes ? toLines(text.codes).flatMap(codeTokens) : [];
  focused.forEach(vote);

  // The pass that read more complete rows leads; the other fills in what it missed.
  const complete = (rows: SuggestedLine[]) => rows.filter((r) => r.productCode && r.orderedQty !== null).length;
  const [lead, other] = complete(fromItems) > complete(fromFull) ? [fromItems, fromFull] : [fromFull, fromItems];
  const rows = lead.length > 0 ? lead.map((r) => ({ ...r })) : other.map((r) => ({ ...r }));
  for (const row of rows) {
    const twin = row.productCode ? other.find((o) => looseCode(o.productCode) === looseCode(row.productCode)) : undefined;
    if (twin) {
      if (row.orderedQty === null && twin.orderedQty !== null) Object.assign(row, { orderedQty: twin.orderedQty, unit: twin.unit });
      row.description ||= twin.description;
    }
    const votes = codeVotes.get(looseCode(row.productCode));
    // Two rows that only differ by a look-alike character are two products, not one misread.
    const lookAlikes = rows.filter((r) => looseCode(r.productCode) === looseCode(row.productCode)).length;
    if (votes && lookAlikes === 1) row.productCode = [...votes].sort((a, b) => b[1] - a[1])[0]![0];
  }
  // One row without a code and one code seen only by the focused pass belong together.
  const unread = rows.filter((r) => !r.productCode);
  const known = new Set(rows.map((r) => looseCode(r.productCode)));
  const spare = [...new Set(focused.map((c) => c.toUpperCase()))].filter((c) => !known.has(looseCode(c)));
  if (unread.length === 1 && spare.length === 1) unread[0]!.productCode = spare[0]!;
  return rows;
}

/* -------------------------------------------------------------------- all */

export function parseInvoice(text: InvoiceText): InvoiceSuggestion {
  const passes = [text.full, text.header ?? ""].map(toLines).filter((l) => l.length > 0);
  const rule = ruleFor([text.heading ?? "", text.full, text.header ?? ""].join("\n"));
  const invoiceNumber = (rule && passes.map((lines) => rule.number(lines.join("\n"))).find(Boolean)) || findInvoiceNumber(passes);
  const invoiceDate = (rule && passes.map((lines) => rule.date(lines, invoiceNumber)).find(Boolean)) || findInvoiceDate(passes, invoiceNumber);
  const lines = findLines(text, rule);
  const services = rule?.service ? lines.filter((l) => rule.service!.test(`${l.productCode} ${l.description}`)) : [];
  return {
    supplier: rule?.name ?? findSupplier(passes, text.heading ?? ""),
    invoiceNumber,
    invoiceDate,
    lines: lines.filter((l) => !services.includes(l)),
    ...(services.length > 0 && { services: services.map((l) => l.description || l.productCode) }),
  };
}
