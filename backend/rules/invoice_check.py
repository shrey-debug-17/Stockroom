"""
A safety net behind the Gmail script's own filters: decides whether an emailed PDF is a product
invoice, so a personal document that slips through (a statement, a policy, a ticket) is never
stored. It works on the PDF's own text, so it can't judge a scanned PDF; those are left to the
sender list in the script.
"""

from .invoice_parser import parse_invoice
from .js import bounded, re

_PERSONAL = re.compile(
    r"\b(?:statement\s+of\s+account|account\s+statement|bank\s+statement|card\s+statement|credit\s+card|minimum\s+(?:amount\s+)?due|total\s+amount\s+due|payment\s+due\s+date|loan\s+account|emi\s+schedule|salary\s+slip|pay\s?slip|policy\s+(?:number|no|schedule)|premium\s+receipt|boarding\s+pass|e-?ticket|itinerary|mutual\s+fund|demat|contract\s+note|capital\s+gains)\b",
    re.I,
)
_INVOICE_WORD = re.compile(r"\b(?:tax\s+invoice|invoice|bill\s+of\s+supply)\b", re.I)
_GSTIN = re.compile(r"\b\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b", re.I)
_HSN = re.compile(r"\b(?:hsn|sac)\b", re.I)


def check_invoice(text: str) -> dict:
    """{ok: True} or {ok: False, reason}."""
    text = bounded(text)
    personal = _PERSONAL.search(text)
    if personal:
        return {"ok": False, "reason": f'It looks like a bank or personal document ("{personal[0].strip()}").'}
    if not _INVOICE_WORD.search(text) or not (_GSTIN.search(text) or _HSN.search(text)):
        return {"ok": False, "reason": "It doesn't look like a GST invoice: no invoice heading with a GSTIN or HSN code."}
    found = parse_invoice({"full": text})
    if not found["invoiceNumber"] and not found["lines"]:
        return {"ok": False, "reason": "No invoice number or product lines were found in it."}
    if not found["lines"] and found.get("services"):
        return {"ok": False, "reason": f"It's for a service ({', '.join(found['services'])}), with no goods to receive."}
    return {"ok": True}
