"""Balances against invoice lines, and how product codes are matched."""

from typing import Any, Literal, TypedDict

from .js import first_word, re
from .quantity import round_qty


class Balance(TypedDict):
    ordered: float
    received: float
    pending: float
    excess: float


def balance_of(ordered: float, received: float) -> Balance:
    """Received, pending and excess are kept apart: an excess never hides behind a negative pending."""
    return {
        "ordered": round_qty(ordered),
        "received": round_qty(received),
        "pending": round_qty(max(ordered - received, 0)),
        "excess": round_qty(max(received - ordered, 0)),
    }


def reconcile(lines: list[dict], receipts: list[dict]) -> dict[str, Balance]:
    """
    Only confirmed receipts count, and only against the exact line they were linked to.
    Lines: {id, orderedQty}. Receipts: {invoiceLineId, status, total, allocations?}.
    """
    received: dict[str, float] = {}
    for r in receipts:
        if r["status"] != "confirmed" or not r.get("invoiceLineId"):
            continue
        for part in r.get("allocations") or [{"invoiceLineId": r["invoiceLineId"], "qty": r["total"]}]:
            received[part["invoiceLineId"]] = received.get(part["invoiceLineId"], 0) + part["qty"]
    return {l["id"]: balance_of(l["orderedQty"] or 0, received.get(l["id"], 0)) for l in lines}


Progress = Literal["not-started", "partial", "complete", "excess"]


def progress_of(balances: list[Balance]) -> Progress:
    if any(b["excess"] > 0 for b in balances):
        return "excess"
    if balances and all(b["pending"] == 0 for b in balances):
        return "complete"
    return "partial" if any(b["received"] > 0 for b in balances) else "not-started"


_FOLDS = str.maketrans({"O": "0", "Q": "0", "D": "0", "I": "1", "L": "1", "Z": "2", "S": "5", "G": "6", "B": "8"})


def strict(code: str) -> str:
    return re.sub(r"[^A-Z0-9]", "", code.upper())


def loose_code(code: str) -> str:
    """Characters OCR mixes up are folded together, so B/8 or O/0 slips still compare as close."""
    return strict(code).translate(_FOLDS)


def stock_key(code: str, name: str) -> str:
    """
    Which stock item a received product adds to. A product is one item by its code, with look-alike
    characters folded, so a model read as "E2B-SOBKNO4" and typed as "E2B-S08KN04" is one product
    however it came in. A product with no code is known by its name. Empty when there is neither.
    """
    folded = loose_code(code)
    if folded:
        return f"code:{folded}"
    named = re.sub(r"\s+", " ", name.upper()).strip()
    return f"name:{named}" if named else ""


_NOT_A_NAME = re.compile(r"not\s+for\s+(retail\s+)?sale|made\s+in\b|\blot\s*no|\bqty\b|\bmrp\b|\bbarcode\b|^[\W\d]*$", re.I)


def stock_identity(label: dict, line: dict | None) -> dict:
    """
    The code and name a received product is kept under in stock. The invoice line was typed by the
    supplier, so it wins over the phone's reading of the box label: the label's code is kept only
    when it is the line's product (the same code, the model in its description, or the same with
    look-alike characters, then spelled as on the invoice). The name is the line's description
    without its codes, unless that has no real word in it, then the label's name.
    """
    label_name = "" if _NOT_A_NAME.search(label["name"].strip()) else label["name"].strip()
    if not line:
        return {"code": label["code"], "name": label_name}
    matches = label["code"] != "" and compare_line(line, label["code"]) in ("exact", "similar")
    first = first_word(line["description"])
    model = first if re.search(r"\d", first) and re.search(r"[A-Z]", first, re.I) and len(first) >= 4 else ""
    code = (invoice_spelling(line, label["code"]) or label["code"]) if matches else (line["productCode"] or model or label["code"])
    codes = {c for c in map(loose_code, [code, line["productCode"], model, label["code"]]) if c}
    described = " ".join(w for w in line["description"].split() if loose_code(w) not in codes).strip()
    # The invoice's words win when they say what it is ("INVERTER 1.5KW"); a bare spec like "2M OMI"
    # loses to a readable name from the label.
    says = re.search(r"[a-z]{4}", described, re.I) is not None
    return {"code": code, "name": described if says else (label_name or described)}


def codes_of(label_code: str, line_code: str, line_description: str) -> list[str]:
    """The codes a received item is known by: the label's, the invoice line's, and the model that leads the line's description."""
    model = first_word(line_description)
    # A model is only taken from the description when it looks like a code, with a digit in it.
    candidates = [label_code, line_code, model if re.search(r"\d", model) and len(model) >= 4 else ""]
    out: list[str] = []
    for c in map(loose_code, candidates):
        if len(c) >= 3 and c not in out:
            out.append(c)
    return out


CodeMatch = Literal["exact", "similar", "different", "unknown"]


def compare_codes(a: str, b: str) -> CodeMatch:
    if not strict(a) or not strict(b):
        return "unknown"
    if strict(a) == strict(b):
        return "exact"
    return "similar" if loose_code(a) == loose_code(b) else "different"


def _model(description: str) -> str:
    """`description.split(/\\s+/)[0]`: the first word, or "" when the description starts with a space."""
    parts = re.split(r"\s+", description)
    return parts[0] if parts else ""


def compare_line(line: dict, code: str) -> CodeMatch:
    """
    How a label's product code matches an invoice line: by the line's code, or by the maker's model
    number when the invoice gives its own item code and the model under it ("3G3M3231H" over
    "3G3MX2-A4007-V2"). Labels carry the model.
    """
    by_code = compare_codes(line["productCode"], code)
    if by_code == "exact":
        return by_code
    target = strict(code)
    if len(target) >= 6 and target in strict(line["description"]):
        return "exact"
    model = _model(line["description"])
    if len(strict(model)) >= 6 and by_code != "similar" and compare_codes(model, code) == "similar":
        return "similar"
    return by_code


def invoice_spelling(line: dict, code: str) -> str | None:
    """
    The invoice's spelling of a code the phone misread by characters that look alike (O for 0,
    B for 8, S for 5), or None when the code doesn't match the line that way. The invoice is typed,
    so its spelling is the right one.
    """
    if len(strict(code)) < 4:
        return None
    for candidate in (line["productCode"], _model(line["description"])):
        if len(strict(candidate)) >= 4 and compare_codes(candidate, code) == "similar":
            return candidate
    return None


def product_key(line: dict) -> str:
    """
    Invoice lines for the same product are received as one. Lines match on product code, ignoring
    case and punctuation, or on description when there is no code. A line with neither stands alone.
    """
    code = strict(line["productCode"])
    if code:
        return f"code:{code}"
    description = re.sub(r"\s+", " ", line["description"].upper()).strip()
    return f"description:{description}" if description else f"line:{line['id']}"


def group_lines(lines: list[dict]) -> list[dict]:
    """One entry per product, in the order its first line appears, with the balances added up."""
    groups: dict[str, dict[str, Any]] = {}
    for line in lines:
        key = product_key(line)
        group = groups.get(key)
        if group is None:
            groups[key] = {
                "key": key, "id": line["id"], "lines": [line], "productCode": line["productCode"],
                "description": line["description"], "balance": dict(line["balance"]),
            }
            continue
        group["lines"].append(line)
        group["description"] = group["description"] or line["description"]
        for k in ("ordered", "received", "pending", "excess"):
            group["balance"][k] = round_qty(group["balance"][k] + line["balance"][k])
    return list(groups.values())


def line_for_label(groups: list[dict], product_code: str, label_text: str) -> str | None:
    """
    The invoice product a read label belongs to, so the receiver only has to confirm. The label's
    product code is tried first. When it matches no line exactly (one character misread), every
    code printed anywhere on the label is tried: a seller's item code ("E2B 2076A") on an importer
    sticker, or the maker's model number. A line is only chosen when exactly one fits.
    """
    exact = [g for g in groups if compare_line(g, product_code) == "exact"]
    if len(exact) == 1:
        return exact[0]["id"]
    if len(exact) > 1:
        return None
    on_label = loose_code(label_text)
    if not on_label:
        return None

    def printed(g: dict) -> bool:
        for code in (g["productCode"], _model(g["description"])):
            key = loose_code(code)
            if len(key) >= 6 and key in on_label:
                return True
        return False

    found = [g for g in groups if printed(g)]
    return found[0]["id"] if len(found) == 1 else None


def allocate(total: float, lines: list[dict]) -> list[dict]:
    """
    Splits a received total over the lines of one product: each line is filled up to what it still
    needs, in invoice order, and anything beyond that goes to the last line, where it shows as excess.
    Lines: {id, pending}. Returns [{id, qty}].
    """
    parts: list[dict] = []
    left = round_qty(total)
    for line in lines:
        if left <= 0:
            break
        qty = round_qty(min(left, max(line["pending"], 0)))
        if qty > 0:
            parts.append({"id": line["id"], "qty": qty})
        left = round_qty(left - qty)
    if left > 0 and lines:
        last = lines[-1]["id"]
        existing = next((p for p in parts if p["id"] == last), None)
        if existing:
            existing["qty"] = round_qty(existing["qty"] + left)
        else:
            parts.append({"id": last, "qty": left})
    return parts
