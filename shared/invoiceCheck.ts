import { parseInvoice } from "./invoiceParser";

/**
 * A safety net behind the Gmail script's own filters: decides whether an emailed PDF is a
 * product invoice, so a personal document that slips through (a statement, a policy, a
 * ticket) is never stored. It works on the PDF's
 * own text, so it can't judge a scanned PDF; those are left to the sender list in the script.
 */
export type Verdict = { ok: true } | { ok: false; reason: string };

const PERSONAL =
  /\b(?:statement\s+of\s+account|account\s+statement|bank\s+statement|card\s+statement|credit\s+card|minimum\s+(?:amount\s+)?due|total\s+amount\s+due|payment\s+due\s+date|loan\s+account|emi\s+schedule|salary\s+slip|pay\s?slip|policy\s+(?:number|no|schedule)|premium\s+receipt|boarding\s+pass|e-?ticket|itinerary|mutual\s+fund|demat|contract\s+note|capital\s+gains)\b/i;
const INVOICE_WORD = /\b(?:tax\s+invoice|invoice|bill\s+of\s+supply)\b/i;
const GSTIN = /\b\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/i;
const HSN = /\b(?:hsn|sac)\b/i;

export function checkInvoice(text: string): Verdict {
  const personal = PERSONAL.exec(text);
  if (personal) return { ok: false, reason: `It looks like a bank or personal document ("${personal[0].trim()}").` };
  if (!INVOICE_WORD.test(text) || !(GSTIN.test(text) || HSN.test(text))) {
    return { ok: false, reason: "It doesn't look like a GST invoice: no invoice heading with a GSTIN or HSN code." };
  }
  const found = parseInvoice({ full: text });
  if (!found.invoiceNumber && found.lines.length === 0) return { ok: false, reason: "No invoice number or product lines were found in it." };
  if (found.lines.length === 0 && found.services?.length) {
    return { ok: false, reason: `It's for a service (${found.services.join(", ")}), with no goods to receive.` };
  }
  return { ok: true };
}
