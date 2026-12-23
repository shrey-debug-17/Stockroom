"""
Turns OCR or PDF text into editable invoice suggestions. Nothing here is trusted: every value goes
to a review screen, and a field that can't be read stays empty instead of being guessed.
"""

import math
from typing import NamedTuple, TypedDict

from .dates import find_dates
from .js import bounded, first_word, re
from .quantity import COUNT_UNIT_PATTERN, normalise_unit, round_qty
from .reconcile import loose_code, strict
from .supplier_rules import PAGE_BREAK, SupplierRule, rule_for


class InvoiceText(TypedDict, total=False):
    """Text from each OCR pass. A digital PDF only has `full` and `heading`."""

    full: str
    header: str
    items: str
    codes: str
    heading: str
    """Lines printed in the largest type near the top of the first page, largest first."""


class SuggestedLine(TypedDict):
    productCode: str
    description: str
    orderedQty: float | None
    unit: str


GSTIN = re.compile(r"\b\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]{3}\b", re.I)
CIN = re.compile(r"\b[LU]\d{5}[A-Z]{2}\d{4}[A-Z]{3}\d{6}\b", re.I)
PAN = re.compile(r"\b[A-Z]{5}\d{4}[A-Z]\b", re.I)
TAX_LABEL = re.compile(r"\b(?:gst(?:in|1n|ln)?|uin|cin|c1n|pan|tan|irn|ack|udyam|iec|arn)\b", re.I)

TITLE = re.compile(
    r"^(?:(?:tax|proforma|commercial|retail|gst)\s+)?invoice\b|original\s+for|duplicate\s+for|triplicate|e-?\s?invoice|delivery\s+challan|^page\b|bill\s+of\s+supply",
    re.I,
)
BUYER_LABEL = re.compile(r"\b(?:buyer(?!'?s?\s*(?:order|ref|p\.?\s?o\b))|bill(?:ed)?\s*to|ship(?:ped)?\s*to|consignee|customer(?!'?s?\s*(?:code|id|no|number|ref(?:erence)?|order|p\.?\s?o)\b)|deliver(?:y|ed)?\s*(?:to|at)|sold\s*to)\b", re.I)
ADDRESS = re.compile(
    r"\b(?:plot|floor|road|rd|street|nagar|sector|phase|industrial\s+(?:area|estate)|building|bldg|tower|near|opp|dist|taluka|village|pin(?:code)?|state\s*(?:name)?|midc|gidc|survey|gala|unit\s+no|shop|block|lane|marg|chowk)\b|\b\d{6}\b",
    re.I,
)
CONTACT = re.compile(r"@|www\.|\b(?:e-?mail|phone|tel|mob(?:ile)?|fax|contact|website)\b", re.I)

# ------------------------------------------------------------------- lines


def to_lines(text: str) -> list[str]:
    text = text.replace("\r", "")
    text = re.sub(r"[‐‑‒–—]", "-", text)
    text = re.sub(r"[“”]", '"', text)
    text = re.sub(r"[‘’]", "'", text)
    # A wide gap, where OCR read across columns, is kept as three spaces so columns() can split there.
    lines = (re.sub(r"\s+", " ", re.sub(r"[ \t]{3,}", "\x00", l)).replace("\x00", "   ").strip() for l in text.split("\n"))
    # Table borders and specks come back as lines with almost no letters or digits.
    return [l for l in lines if len(re.sub(r"[^A-Za-z0-9]", "", l)) >= 2]


# ---------------------------------------------------------------- supplier

SUFFIX = re.compile(
    r"\b(?:(?:pvt|private|p)\b[\s.,)]*(?:ltd|limited|l[it]d)\b|ltd\b|limited\b|llp\b|inc\b|gmbh\b|corp(?:oration)?\b|co\b\.?\s*,?\s*ltd\b)[.,]?",
    re.I,
)

GENERIC = set(
    "india indian private pvt automation industries industrial technologies technology solutions enterprises systems international trading engineering electricals electronics products services controls group the and & co of".split()
)
"""If only these words precede "Pvt. Ltd.", the real name started on the line above."""


def _says_who(name: str) -> bool:
    """Whether a name has a word of its own. "I Technologies Pvt. Ltd." lost the one that says whose it is."""
    return any(re.search(r"[A-Za-z]", w) and w.lower() not in GENERIC for w in re.findall(r"[A-Za-z0-9&]{2,}", SUFFIX.sub(" ", name)))


def _name_like(line: str) -> bool:
    return (
        re.search(r"[A-Za-z]{3}", line) is not None
        and not re.search(r"\d", line)
        and ":" not in line
        and len(line) <= 60
        and not has_invoice_label(line)
        and not any(p.search(line) for p in (TITLE, BUYER_LABEL, ADDRESS, CONTACT, TAX_LABEL, OTHER_REF_LABEL))
        and not re.search(r"\b(?:dated?|invoice|payment|description|amount|total)\b", line, re.I)
    )


def _clean_start(text: str) -> str:
    text = re.sub(r"^[^A-Za-z0-9]+", "", text, count=1)
    text = re.sub(r"^(?:supplier|seller|vendor|sender|from|sold\s+by|name)\s*(?:name)?\s*[:\-]\s*", "", text, count=1, flags=re.I)
    text = re.sub(r"^(?:m/s\.?|for)\s+", "", text, count=1, flags=re.I)
    text = re.sub(r"^[^A-Za-z0-9]+", "", text, count=1)
    return text.strip()


def _tidy_supplier(name: str) -> str:
    name = re.sub(r"\s+", " ", name)
    name = re.sub(r"\bpvt\b[.,\s]*", "Pvt. ", name, count=1, flags=re.I)
    name = re.sub(r"\b(?:ltd|l[it]d)\b[.,]*\s*$", "Ltd.", name, count=1, flags=re.I)
    name = re.sub(r"[,;:\s]+$", "", name, count=1)
    return name.strip()


SELLER_LABEL = re.compile(
    r"\b(?:regd?\.?|registered|register|head|corporate)\s*office\b|\b(?:dispatch|despatch|patch|shipped|sent)\s+from\b|^\W*from\s*(?::|(?:to)?\W*$)|\b(?:works|factory)\s*[:\-]",
    re.I,
)
"""Labels that name the seller's own premises: the company name is beside or under them."""
SHIPPING = re.compile(
    r"\b(?:paid|to\s+pay|by\s+(?:road|hand|air|courier)|courier|transport(?:er)?|logistics?\s+partner|immediate|ex[\s-]+(?:our\s+)?works|f\.?o\.?r\.?)\b", re.I
)
"""Values from the shipping boxes ("PAID BY MARUTI", "EX OUR WORKS") are printed large but aren't names."""


ADDRESS_UNIT = re.compile(r"^\W*[A-Z]{0,2}\s?[/-]?\s?\d{1,4}\s*,|\b\d{1,2}(?:st|nd|rd|th)\b", re.I)
"""The start of an address, "F/2, 1st Floor" or "12, ...", even when OCR garbled the word "Floor"."""


def columns(line: str) -> list[tuple[str, int]]:
    """A line OCR read across several columns, cut where it left a wide gap: (text, where it starts)."""
    return [(m[0].strip(), m.start()) for m in re.finditer(r"\S(?:.*?\S)?(?=\s{3,}|$)", line)]


def _search_index(pattern: "re.Pattern[str]", text: str) -> int:
    m = pattern.search(text)
    return m.start() if m else -1


def _supplier_candidates(lines: list[str]) -> list[dict]:
    out: list[dict] = []
    buyer_at = -100
    seller_at = -100
    for i, full_line in enumerate(lines):
        if BUYER_LABEL.search(full_line):
            buyer_at = i
        if SELLER_LABEL.search(full_line):
            seller_at = i
        # On a line read across columns, the name is in the column that has the company suffix.
        line = next((text for text, _ in columns(full_line) if SUFFIX.search(text)), full_line)
        suffix = SUFFIX.search(line)
        if not suffix:
            continue
        name = _clean_start(line[: suffix.end()])
        signature = re.search(r"(?:^|\s)for\s+", line[: suffix.start()], re.I) is not None
        if signature:
            name = _clean_start(re.sub(r"^.*\bfor\s+", "", name, count=1, flags=re.I))
        before_suffix = name[: max(_search_index(SUFFIX, name), 0)].strip()
        words = before_suffix.split()
        above = _clean_start(lines[i - 1]) if i > 0 else ""
        if above and _name_like(above) and not SUFFIX.search(above):
            if re.match(r"^[a-z]", name) and not re.match(r"^(?:pvt|private|ltd|limited|llp)\b", name):
                name = above + name  # "Autonics Aut" + "omation India": split inside a word
            elif all(re.sub(r"[.,]", "", w.lower()) in GENERIC for w in words):
                name = f"{above} {name}"
        name = _tidy_supplier(name)
        if TAX_LABEL.search(name) or GSTIN.search(name) or CIN.search(name) or PAN.search(name) or CONTACT.search(name):
            continue
        if len(re.sub(r"[^A-Za-z]", "", SUFFIX.sub("", name, count=1))) < 2:
            continue
        score = 10 - min(i, 8)
        if i - buyer_at <= 3:
            score -= 20
        if signature:
            score += 9  # "for <supplier>" above the authorised signatory
        if 0 <= i - seller_at <= 2 and buyer_at < seller_at:
            score += 8  # under "Register Office:" or "Dispatch From:"
        if ADDRESS.search(name) or ADDRESS_UNIT.search(name):
            score -= 8
        if re.match(r"^[a-z]", name):
            score -= 8  # the tail of a split name whose start was lost
        if re.search(r"\d{2,}", name):
            score -= 6
        if re.search(r"\b(?:bank|declaration|jurisdiction|insurance)\b", name, re.I):
            score -= 12
        if not _says_who(name):
            score -= 8
        out.append({"name": name, "score": score})
    return out


def _heading_name(line: str) -> bool:
    return (
        len(re.sub(r"[^A-Za-z]", "", line)) >= 3
        and len(line) <= 80
        and not TITLE.search(line)
        and not has_invoice_label(line)
        and not any(p.search(line) for p in (BUYER_LABEL, CONTACT, TAX_LABEL, GSTIN, CIN))
        and not re.search(r"\b(?:original|duplicate|triplicate|copy|page)\b", line, re.I)
        and not ADDRESS.search(line)
        and not ADDRESS_UNIT.search(line)
        and not SELLER_LABEL.search(line)
        and not SHIPPING.search(line)
        and not OTHER_REF_LABEL.search(line)
        and len(re.findall(r"\d", line)) <= 2
    )


def _supplier_from_heading(heading: str) -> str:
    """
    The supplier's name is the heading printed in the largest type. "TAX INVOICE" and similar
    titles are often as large, so the largest line that reads as a name wins.
    """
    # Each column of a heading line separately, since a skewed photo puts other boxes beside it.
    lines = [text for line in to_lines(heading) for text, _ in columns(line)]
    # A name with its company suffix beats a bare one ("PAID BY MARUTI" can be as large).
    with_suffix = next((_clean_start(l) for l in lines if SUFFIX.search(l) and _heading_name(_clean_start(l))), "")
    if with_suffix:
        return _tidy_supplier(with_suffix[: SUFFIX.search(with_suffix).end()])
    for i, line in enumerate(lines):
        name = _clean_start(line)
        # Without a company suffix it must read as a name: one long word or a few words, no slashes.
        if not _heading_name(name) or "/" in name or not re.search(r"[A-Za-z]{5}|[A-Za-z]{2,}\s+[A-Za-z]{2,}", name):
            continue
        # A name set on two lines of the same size: "Autonics Automation" / "India Pvt. Ltd."
        following = _clean_start(lines[i + 1]) if i + 1 < len(lines) else ""
        if not SUFFIX.search(name) and following and SUFFIX.search(following) and _heading_name(following):
            return _tidy_supplier(f"{name} {following}")
        return _tidy_supplier(name)
    return ""


def find_supplier(passes: list[list[str]], heading: str = "") -> str:
    from_heading = _supplier_from_heading(heading)
    if from_heading and SUFFIX.search(from_heading) and _says_who(from_heading):
        return from_heading
    for lines in passes:
        for l in lines:
            labelled = re.match(r"^\W*(?:supplier|seller|vendor|sender|sold\s+by)\s*(?:name)?\s*[:\-]\s*(.{3,})$", l, re.I)
            if labelled:
                if not SUFFIX.search(labelled[1]):
                    return _tidy_supplier(labelled[1])
                break
    totals: dict[str, dict] = {}
    for lines in passes:
        for candidate in _supplier_candidates(lines):
            key = re.sub(r"[^a-z0-9]", "", candidate["name"].lower())
            if key in totals:
                totals[key]["score"] += max(candidate["score"], 1)
            else:
                totals[key] = dict(candidate)
    ranked = sorted(totals.values(), key=lambda c: -c["score"])
    # A logo often shows only the first word or two of the company's full name, printed beside its address.
    logo = re.sub(r"[^a-z0-9]", "", from_heading.lower())
    if len(logo) >= 4 and not SUFFIX.search(from_heading):
        full = next((c["name"] for c in ranked if c["score"] > -8 and re.sub(r"[^a-z0-9]", "", c["name"].lower()).startswith(logo)), "")
        if full:
            return full
    # The largest name-like heading stands unless the text names a company clearly elsewhere.
    if from_heading and not (ranked and ranked[0]["score"] >= 8):
        return from_heading
    if ranked and ranked[0]["score"] > -8:
        return ranked[0]["name"]
    # No legal suffix anywhere: the first name-like line above the buyer is the best lead.
    for lines in passes:
        for line in lines[:8]:
            if BUYER_LABEL.search(line):
                break
            name = _clean_start(line)
            if _name_like(name) and len(re.sub(r"[^A-Za-z]", "", name)) >= 5:
                return _tidy_supplier(name)
    return ""


# ---------------------------------------------------------- invoice number

INVOICE_LABEL = re.compile(
    r"(?<!way\s)(?<!proforma\s)\b(?:[il1|]nv(?:[o0][il1|]ce)?|bill)\s*\.?\s*(?:n[o0]\b|n[o0](?=[.:])|num(?:ber)?\b|#|№|(?<=[o0][il1|]ce\s)n(?=\s{2,}|\s*$))\s*\.?", re.I
)
OTHER_REF_LABEL = re.compile(
    r"\b(?:e-?\s?way\s*bill|ack|order|p\.?o\.?|reference|ref|delivery\s*note|challan|dispatch(?:ed)?|despatch(?:ed)?|lr|rr|vehicle|a/?c|account|ifsc|hsn|sac|irn|gstin|cin|pan|phone|mobile|quotation|contract|serial|transit|pol(?:icy)?)\b[^A-Za-z0-9]*(?:doc\w*\s*)?(?:n[o0]s?|num(?:ber)?|#)?\b",
    re.I,
)


def looks_like_tax_id(token: str) -> bool:
    t = re.sub(r"[^A-Z0-9]", "", token.upper())
    if re.match(r"^[0-9OISBZ]{2}[A-Z0-9]{13}$", t) and "/" not in token:
        return True  # GSTIN, OCR slips included
    if re.match(r"^[LU1][0-9OISB]{5}[A-Z0-9]{15}$", t):
        return True  # CIN
    if re.match(r"^[A-Z]{5}[0-9OISB]{4}[A-Z]$", t) and not re.search(r"[/-]", token):
        return True  # PAN
    return len(t) > 22  # IRN fragments and other hashes


_NUMBER_TOKEN = re.compile(r"[A-Z0-9][A-Z0-9/\-_.#]*[A-Z0-9]|\d", re.I)


def _number_tokens(line: str) -> list[tuple[str, int]]:
    return [(m[0], m.start()) for m in _NUMBER_TOKEN.finditer(line)]


def _number_shape(token: str) -> float:
    if not re.search(r"\d", token):
        return -math.inf
    if looks_like_tax_id(token):
        return -math.inf
    if any(d.length >= len(token) - 1 for d in find_dates(token)):
        return -math.inf
    if re.match(r"^\d{1,3}(?:[.,]\d+)?$", token) and len(token) < 3:
        return -4
    if re.match(r"^\d+\.\d{2}$", token) or re.match(r"^\d+%$", token):
        return -math.inf
    score = 0
    if re.search(r"[A-Z]", token, re.I):
        score += 3
    if "/" in token:
        score += 3
    elif "-" in token:
        score += 1
    if re.search(r"(?:^|\D)(?:20)?\d{2}-\d{2}(?:\D|$)", token) or _financial_year_end(token):
        score += 3  # financial year, 26-27
    if len(token) <= 4 and re.search(r"[/-]", token):
        score -= 4  # an address unit, "F/2" or "B-12"
    if re.match(r"^\d{6}$", token):
        score -= 2  # pincode shaped
    if re.match(r"^\d{10,}$", token):
        score -= 4  # phone, e-way bill or acknowledgement
    return score


def _financial_year_end(token: str) -> bool:
    """Ends in two consecutive years, "26-27", even where OCR turned the "/" before them into a digit."""
    m = re.search(r"(\d{2})-(\d{2})$", token)
    return m is not None and (int(m[1]) + 1) % 100 == int(m[2])


_TABLE_HEADER = re.compile(r"\b(?:description|particulars|hsn|sac|qty|quantity|rate|amount|per|disc)\b", re.I)


def is_table_header(line: str) -> bool:
    return len({w.lower() for w in _TABLE_HEADER.findall(line)}) >= 2


ORDER_LABEL = re.compile(
    r"\b(?:(?:buyer'?s?|customer'?s?|purchase|sales|your|our|client'?s?)\s+)?(?:order|p\.?\s?o\.?|s\.?o\.?)\s*\.?\s*(?:n[o0]\b|n[o0](?=[.:/\-])|num(?:ber)?\b|#|ref(?:erence)?\b)\s*\.?",
    re.I,
)
"""The buyer's order number. Used as the invoice number only when the invoice has none."""
NOT_ORDER_LABEL = re.compile(
    r"\b(?:e-?\s?way\s*bill|ack|reference|ref|delivery\s*note|challan|dispatch(?:ed)?|despatch(?:ed)?|lr|rr|vehicle|a/?c|account|ifsc|hsn|sac|irn|gstin|cin|pan|phone|mobile|quotation|contract|serial|invoice|inv)\b[^A-Za-z0-9]*(?:doc\w*\s*)?(?:n[o0]s?|num(?:ber)?|#)?\b",
    re.I,
)


def _join_slashes(line: str) -> str:
    return re.sub(r"\s*/\s*", "/", line)


_TITLE_AND_NUMBER = re.compile(r"(?<!way\s)(?<!proforma\s)\b[il1|]nv[o0][il1|]ce\s*[:\-]?\s*(?<![A-Za-z])([A-Z0-9][A-Z0-9/\-_.]*\d)(?![\w/%.,-])\s*(\S?)", re.I)


def _number_beside_title(passes: list[list[str]]) -> str:
    """The number printed straight after the title, with no "No." between them: "Invoice IN2612-0099"."""
    found: list[str] = []
    for line in (_join_slashes(line) for lines in passes for line in lines):
        m = _TITLE_AND_NUMBER.search(line)
        if not m or re.match(r"^(?:20)?\d{2}[/-](?:20)?\d{2}$", m[1]) or _number_shape(m[1]) < 0:
            continue
        # Digits alone have to end the line, and not be a year: "Invoice 1045", not "Invoice 2026".
        plain = re.match(r"^\d+$", m[1]) is not None
        if len(re.findall(r"\d", m[1])) >= 3 and not (plain and (m[2] or re.match(r"^20\d\d$", m[1]))):
            # A photo's reading can leave a gap inside the number: "Invoice IN261 2-0099".
            rest = re.match(r"^\d{1,6}[-/]\d{1,8}$", line[m.end(1) :].strip())
            found.append(m[1] + rest[0] if rest and not re.search(r"[-/]", m[1]) and not find_dates(rest[0]) else m[1])
    return max(found, key=lambda n: (_number_shape(n), len(n)), default="")


def find_invoice_number(passes: list[list[str]]) -> str:
    invoice = _labelled_number(passes, INVOICE_LABEL, OTHER_REF_LABEL) or _number_beside_title(passes)
    if invoice:
        return invoice
    # The label itself was unreadable: accept only a token with a full financial-year pattern.
    for raw in passes:
        for line in map(_join_slashes, raw):
            if is_table_header(line):
                break
            if OTHER_REF_LABEL.search(line) or TAX_LABEL.search(line):
                continue
            hit = next((token for token, _ in _number_tokens(line) if _number_shape(token) >= 9), None)
            if hit:
                return hit
    # No invoice number at all: the order number stands in for it. Only the header counts, since
    # rows often repeat the buyer's order number for each product.
    headers = []
    for lines in passes:
        table = next((i for i, l in enumerate(lines) if is_table_header(l)), -1)
        headers.append(lines if table < 0 else lines[:table])
    return _labelled_number(headers, ORDER_LABEL, NOT_ORDER_LABEL)


def _labelled_number(passes: list[list[str]], label_pattern: "re.Pattern[str]", other_label: "re.Pattern[str]") -> str:
    scores: dict[str, dict] = {}

    def offer(token: str, score: float) -> None:
        key = token.upper()
        # A value found after several labels, or in several passes, is more likely the right one.
        if key in scores:
            scores[key]["score"] = max(scores[key]["score"], score) + 1
        else:
            scores[key] = {"token": token, "score": score}

    for raw in passes:
        lines = [_join_slashes(l) for l in raw]
        for at, line in enumerate(lines):
            for label in label_pattern.finditer(line):
                after = label.end()
                for i in range(at, min(at + 13, len(lines))):
                    text = lines[i]
                    if i > at and is_table_header(text):
                        break
                    previous = lines[i - 1] if i > at else ""
                    under_other_label = i - 1 > at and other_label.search(previous) is not None and not label_pattern.search(previous)
                    for token, index in _number_tokens(text):
                        if i == at and index < after:
                            continue
                        shape = _number_shape(token)
                        if shape == -math.inf:
                            continue
                        lead = text[(after if i == at else 0) : index]
                        # Only the column the token is in: an address beside it is another box.
                        column = next((c for c, start in reversed(columns(text)) if start <= index), text)
                        row_penalty = (4 if ADDRESS.search(column) else 0) + (6 if CONTACT.search(column) else 0)
                        score = shape + 6 - (i - at) * 0.6 - row_penalty
                        if i == at and not re.search(r"[A-Za-z0-9]", lead):
                            score += 6  # printed right beside the label
                        if other_label.search(lead) or TAX_LABEL.search(lead):
                            score -= 9
                        if under_other_label:
                            score -= 4
                        if shape <= 0 and i > at + 1:
                            score -= 4  # a bare number needs to sit close to the label
                        offer(token, score)
    ranked = sorted(scores.values(), key=lambda s: -s["score"])
    return re.sub(r"[.\-_]+$", "", ranked[0]["token"], count=1) if ranked and ranked[0]["score"] >= 4 else ""


def has_invoice_label(line: str) -> bool:
    return INVOICE_LABEL.search(line) is not None


# -------------------------------------------------------------------- date


def find_invoice_date(passes: list[list[str]], invoice_number: str) -> str | None:
    scores: dict[str, float] = {}
    newest = max((d.iso[:4] for lines in passes for line in lines for d in find_dates(line)), default="")
    for lines in passes:
        first_label = next((i for i, l in enumerate(lines) if has_invoice_label(l)), -1)
        table = next((i for i, l in enumerate(lines) if is_table_header(l)), len(lines))
        for i, line in enumerate(lines):
            for date in find_dates(line):
                lead = line[: date.index]
                above = [lines[i - 1] if i >= 1 else "", lines[i - 2] if i >= 2 else ""]
                score = 5 - min(i, 20) * 0.15
                if re.search(r"\b(?:[il1|]nv[o0][il1|]ce|bill)\s*(?:date|dt)\b", lead, re.I):
                    score += 10
                elif re.search(r"\bdated?\b", lead, re.I):
                    score += 5
                elif any(re.search(r"\b(?:invoice\s*date|dated?)\b", l, re.I) for l in above):
                    score += 4
                if invoice_number and invoice_number.upper() in line.upper():
                    score += 6
                if first_label >= 0 and i >= first_label and i - first_label <= 6:
                    score += 2
                if re.search(r"\b(?:ack|due|order|delivery|challan|lr|po|valid|expiry|mfg|print(?:ed)?)\b[^0-9]*$", lead, re.I):
                    score -= 9
                elif above[0] and re.search(r"\b(?:order|delivery|ack|due|challan)\b", above[0], re.I) and not has_invoice_label(above[0]):
                    score -= 4
                # An order's or a policy's own date: "PO No./Date.: 111/SAMPLE 10-Dec-2026", "Date: 01/01/2020, Transit Pol No".
                if re.match(r"^\W*(?:p\.?\s?[o0]\.?|order|pick|slip)\b", line, re.I) or re.match(r"\W*(?:transit|pol(?:icy)?)\b", line[date.index + date.length :], re.I):
                    score -= 9
                if i > table:
                    score -= 4  # among the products, not in the heading
                if int(newest) - int(date.iso[:4]) > 1:
                    score -= 6  # years older than another date on the page
                scores[date.iso] = max(scores.get(date.iso, -math.inf), score)
    ranked = sorted(scores.items(), key=lambda kv: -kv[1])
    return ranked[0][0] if ranked and ranked[0][1] > 0 else None


# ------------------------------------------------------------- order lines

REFERENCE = re.compile(
    r"(?:^|\s)(?:(?:buyer'?s?|customer'?s?|your|our|cust\.?)\s+)?(?:p\.?\s?o\.?|purchase\s+order|sales\s+order|s\.?o\.?|order|pick\s*slip|packing\s*slip|slip|d\.?c\.?|delivery\s*(?:note|challan)|challan|dispatch|despatch|indent|grn|ref(?:erence)?|batch|lot|serial|s/?n|mfg|exp(?:iry)?|warranty|imei)\s*\.?\s*(?:(?:n[o0]s?\b|num(?:ber)?\b|#|date\b|dt\b)\.?\s*(?:[/&]\s*(?:date|dt)\b\.?)?\s*[:\-=]?|[:=]|-(?=\s))",
    re.I,
)
"""
Lines inside a product row that only refer to other documents: "PO No./Date.: 222-10/SAMPLE",
"Pick Slip No.- 81000270", "Batch: B23". Their numbers look like product codes but aren't.
"""

SLIP_NUMBER = re.compile(r"(?:^|\s)\W*(?:p\w{0,3}\s+)?s(?!r\b|l\b|erial)\w{1,4}\s*n[o0]s?\W{1,4}[a-z]?\d{6,}", re.I)
""""Slip No.- 612000022" as a photo gives it: "SipNo-612000022", "SWNO-G1200022", "Pk Shp No 81000270"."""
_HASH = re.compile(r"[0-9a-f]{14,}", re.I)
"""A piece of the e-invoice reference (IRN), which is one long hexadecimal number."""
_AFTER_ROW_NUMBER = re.compile(r"^\W*(\d{1,3})\s*[|\[\]/\\]\s*(?=(\S+))")
"""A row number run into the code by the table's line: "3/3G3M3231H", "1[B2PB-B1D"."""

CHARGE = re.compile(
    r"(?<![\w-])(?:freight|frei?ght|frieght|fright|frt|ferd|fwd|frwd|forwarding|cartage|carriage|courier|postage|octroi|p\s*&\s*f|p\s*and\s*f)(?![\w-])|(?<![\w-])(?:delivery|del|transport(?:ation)?|shipping|packing|packaging|handling|loading|unloading|insurance|service|installation|labou?r|misc(?:ellaneous)?|other|extra)\s+(?:charges?|chgs?|chrgs?|exp(?:enses)?|cost)(?![\w-])|(?<![\w-])(?:discount|tcs|round(?:ing|ed)?\s*off)(?![\w-])",
    re.I,
)
"""Charges listed among the products (freight, forwarding, packing) are never products."""

ROWS_END = re.compile(
    r"^\W*(?:sub\s*)?total\b|\b(?:[cs]gst|igst|taxable\s+value|amount\s+chargeable|round(?:ed)?\s*off|bank\s+details|declaration|grand\s+total|authori[sz]ed)\b",
    re.I,
)
QTY_WITH_UNIT = re.compile(rf"(?<![\w.,/-])(\d{{1,3}}(?:,\d{{2,3}})+(?:\.\d+)?|\d+(?:\.\d+)?)\s*({COUNT_UNIT_PATTERN})\b\.?", re.I)
THREE_DECIMALS = re.compile(r"(?<![\w.,/-])(\d{1,3}(?:,\d{3})*|\d+)\.\d{3}(?![\d.,])")
"""A Tally-style quantity, printed with three decimals ("7.000") when its unit is on another line."""

_NOT_CODE_RATING = re.compile(
    r"^\d+(?:\.\d+)?(?:v|vdc|vac|a|ma|w|kw|hz|mm|cm|mtrs?|m|kgs?|g|ml|l|nos|n0s|pcs|units?|ea|sets?|box|rolls?|%|x\d+\w*)$", re.I
)
_NOT_CODE_LABEL = re.compile(r"^(?:hsn|sac|gst|igst|cgst|sgst|no|sl|sr|rs|inr)\W?\d*$|^s[a-z0-9]{1,3}n[o0]$|^\d+\.\d+n[a-z]?$", re.I)
"""Labels, "Slip No" run together and misread ("SI9NO"), and a quantity whose "Nos" was cut short ("1.00N")."""
_YEARLY_NUMBER = re.compile(r"(?:^|/)(?:20)?([23]\d)-([23]\d)(?:/|$)")


def _is_document_number(token: str) -> bool:
    """"LL/2026-27/100", "PTPL-T1234/26-27": numbered by financial year, as orders and invoices are, never products."""
    m = _YEARLY_NUMBER.search(token) or (re.search(r"([23]\d)-([23]\d)$", token) if len(token) >= 10 else None)
    return m is not None and int(m[1]) + 1 == int(m[2])


def is_product_code(token: str) -> bool:
    """A model number: letters and digits together, and not a quantity, rating, date or tax ID."""
    if len(token) < 4 or len(token) > 32:
        return False
    if not re.search(r"[A-Z]", token, re.I) or not re.search(r"\d", token):
        return False
    if looks_like_tax_id(token) or find_dates(token) or _is_document_number(token) or re.fullmatch(r"[A-Z]{4,}-\d{6}", token, re.I):
        return False  # the last is a town and its PIN code, "Ahmedabad-380013"
    if _NOT_CODE_RATING.match(token) or _NOT_CODE_LABEL.match(token):
        return False
    return True


_CODE_TOKEN = re.compile(r"[A-Z0-9][A-Z0-9\-/.+]*[A-Z0-9]", re.I)


def code_tokens(line: str) -> list[str]:
    out: list[str] = []
    previous: tuple[str, int] | None = None
    for m in _CODE_TOKEN.finditer(line):
        token = m[0]
        # A short prefix that belongs to the code: "E2B 2076A". Alone, "2076A" would read as 2076 amps.
        prefixed = (
            previous is not None
            and m.start() - previous[1] == 1
            and re.match(r"^(?=.*[A-Z])(?=.*\d)[A-Z0-9]{2,3}$", previous[0], re.I)
            and re.match(r"^\d[A-Z0-9]*[A-Z][A-Z0-9]*$", token, re.I)
        )
        if prefixed:
            out.append(f"{previous[0]} {token}")
        elif is_product_code(token):
            out.append(token)
        previous = (token, m.end())
    return out


_SERIAL_LABEL = re.compile(r"\b(?:serial|s\s*/\s*n|sr\.?\s*no|sl\.?\s*no|imei)\b\.?\s*(?:nos?\.?)?\s*[:\-]?", re.I)


def serial_tokens(line: str) -> list[str]:
    """
    Serial numbers printed under a product: one per unit, so they come in runs with a shared start
    ("HL2620000000669 HL2620000000661"). A serial has a long run of digits, which a model number
    almost never has. OCR often puts a space after the letters ("HL 2620000000661"); it's joined.
    """
    joined = re.sub(r"\b([A-Z]{1,4})\s(?=\d{7,}\b)", r"\1", line, flags=re.I)
    return [m[0].upper() for m in re.finditer(r"\b[A-Z]{0,4}\d{7,}[A-Z0-9]{0,4}\b", joined, re.I) if len(m[0]) >= 9]


def _only_serials(line: str) -> list[str]:
    """The serials on a line that holds nothing else (a row number or bar aside)."""
    serials = serial_tokens(line)
    if not serials:
        return []
    rest = re.sub(r"\b([A-Z]{1,4})\s(?=\d{7,}\b)", r"\1", line, flags=re.I)
    rest = _SERIAL_LABEL.sub(" ", rest)
    for serial in serials:
        rest = re.sub(re.escape(serial), " ", rest, flags=re.I)
    # The start of another one that broke off: "HL262   HL262000000".
    rest = " ".join(w for w in rest.split() if not (len(w) >= 4 and any(s.startswith(w.upper()) for s in serials)))
    return serials if len(re.sub(r"[^A-Za-z0-9]", "", rest)) <= 2 else []


def _add_serials(row: dict, serials: list[str]) -> None:
    have = row.setdefault("serials", [])
    for serial in serials:
        if serial not in have:
            have.append(serial)


def tidy_serials(serials: list[str]) -> list[str]:
    """
    One unit's serial differs from its neighbours only at the end. A serial OCR read with one
    character too many is repaired to the shape the others share; one cut short is left out.
    """
    if len(serials) < 3:
        return list(dict.fromkeys(serials))
    lengths: dict[int, int] = {}
    for x in serials:
        lengths[len(x)] = lengths.get(len(x), 0) + 1
    size = max(lengths.items(), key=lambda kv: (kv[1], kv[0]))[0]
    good = [x for x in serials if len(x) == size]
    if len(good) < 2:
        return list(dict.fromkeys(serials))
    prefix = good[0]
    for x in good[1:]:
        while not x.startswith(prefix):
            prefix = prefix[:-1]
    out: list[str] = []
    for x in serials:
        if len(x) == size + 1 and len(prefix) >= 4:
            x = next((x[:k] + x[k + 1 :] for k in range(len(x)) if (x[:k] + x[k + 1 :]).startswith(prefix)), x)
        if len(x) < size - 1:
            continue
        out.append(x)
    return list(dict.fromkeys(out))


_MONEY = re.compile(r"(?<![\w.,/-])\d{1,3}(?:,\d{2,3})*\.\d{2}(?![\d.,%])|(?<![\w.,/-])\d+\.\d{2}(?![\d.,%])")


def _quantity_from_money(line: str) -> float | None:
    """With the quantity unreadable, the amount divided by the rate, when that is a whole number."""
    money = [_number(m[0]) for m in _MONEY.finditer(line)]
    for i in range(len(money) - 1):
        rate, amount = money[i], money[i + 1]
        if rate > 0 and amount > rate:
            ratio = amount / rate
            if abs(ratio - round(ratio)) < 0.001 and 1 <= round(ratio) <= 100_000:
                return float(round(ratio))
    return None


class _Figure(NamedTuple):
    """A number in a row, and how it is written: "240" looks like a count, "3,125.00" like a price."""

    value: float
    looks: int
    percent: bool


_FIGURE = re.compile(r"(?<![\w/-])(\d[\d,]*)(\.\d+)?(?![\w/-])(\s?%)?")
_ROW_NUMBER = re.compile(r"^\W*\d{1,3}(?![\d,]|\.\d)\W*(?=\S*[A-Za-z])")


def _figures(line: str) -> list[_Figure]:
    out = []
    for m in _FIGURE.finditer(line):
        value = float(m[1].replace(",", "") + (m[2] or ""))
        if math.isfinite(value):
            decimals = (m[2] or "")[1:]
            # Whole, "7.000", "7.00" and "432.50": from a count of pieces to an amount of money.
            looks = 0 if not decimals else 3 if int(decimals) else 1 if len(decimals) == 3 else 2
            out.append(_Figure(value, looks, bool(m[3])))
    return out[:14]  # a row has about eight, and every three of them are tried


QTY_HEAD = re.compile(r"\b(?:[qog][tl]y|quantity|qnty|qnt)\b", re.I)
PRICE_HEAD = re.compile(r"\bu\s?\.?\s?p\b|\b(?:price|rate|cost)\b", re.I)
_TAX_RATE_HEAD = re.compile(r"\b(?:[csu]t?gst|igst|gst|cess|tax|vat|duty)\s*(?:\(?%\)?\s*)?(?:rate|cost|price)\b", re.I)


class Columns(NamedTuple):
    """Where the quantity stands, by the table's own headings. Both are true when they don't tell."""

    before_price: bool = True
    after_price: bool = True
    discount: bool = False


def read_columns(lines: list[str]) -> Columns:
    """
    Most invoices print "Qty Rate Amount", but many programs print the price first: "U.P. (net) Qty
    Total", "Rate / Item Qty Taxable Value", "Unit Price Qty Net Amount". Quantity x price gives the
    amount either way round, so only the headings, or how the numbers are written, tell them apart.
    """
    discount = any(is_table_header(line) and re.search(r"\bdis(?:c|count)?\b", line, re.I) for line in lines)
    for line in lines:
        # The rate of a tax isn't a price: "GST Rate Quantity Rate per Amount".
        heads = _TAX_RATE_HEAD.sub(" ", line)
        qty = QTY_HEAD.search(heads)
        prices = [m.start() for m in PRICE_HEAD.finditer(heads)]
        if qty and prices and not _MONEY.search(line):
            return Columns(any(p > qty.start() for p in prices), any(p < qty.start() for p in prices), discount)
    return Columns(discount=discount)


_Worth = tuple[int, int, int, bool, int]


def _workable_quantities(line: str, columns: Columns) -> dict[float, _Worth]:
    """Every number that gives the amount when multiplied by a price, and how well it fits the part."""
    figures = _figures(line)
    numbered = _ROW_NUMBER.match(line) is not None
    # The amount can be less than quantity x price by a discount, and more by the tax.
    off = [1.0] + [1 - f.value / 100 for f in figures if 0 < f.value < 100 and (f.percent or columns.discount)]
    tax = [1.0] + [1 + f.value / 100 for f in figures if f.percent and 0 < f.value <= 40]
    shares = {o * t for o in off for t in tax} - {1.0}
    out: dict[float, _Worth] = {}
    for i, x in enumerate(figures):
        for j in range(i + 1, len(figures)):
            y = figures[j]
            product = x.value * y.value
            if product <= 0 or x.percent or y.percent:
                continue
            for amount in figures[j + 1 :]:
                if amount.value <= 0 or amount.percent:
                    continue
                away = abs(product - amount.value) / amount.value
                if away <= 0.01:
                    fits = 3 if away <= 0.0005 else 2
                elif any(abs(product * share - amount.value) <= 0.0005 * amount.value + 0.01 for share in shares):
                    fits = 1
                else:
                    continue
                for qty, price, allowed, usual in ((x, y, columns.before_price, 1), (y, x, columns.after_price, 0)):
                    # The number a row starts with is its own, unless nothing else fits.
                    own = numbered and i == 0
                    if not allowed or (own and (qty.value == 1 or qty is y)):
                        continue
                    worth = (fits, 0 if own else 1, price.looks - qty.looks, qty.value == 1 != price.value, usual)
                    out[qty.value] = max(worth, out.get(qty.value, worth))
    return out


_COUNT = re.compile(r"^[1-9]\d{0,4}$")
_LIKE_MONEY = re.compile(r"^\W*[\dOoQSlIB,]*\d[\dOoQSlIB,]*[.,][\dOoQSlIB]{2}\W*$")


def _quantity_between(line: str, columns: Columns) -> float | None:
    """
    With a price or amount misread, nothing works out. The headings still tell where the quantity
    is: a whole number right between price and amount, or right before the two.
    """
    if columns.before_price == columns.after_price:
        return None
    words = line.split()
    money = [_LIKE_MONEY.match(w) is not None for w in words]
    for i, word in enumerate(words):
        if columns.after_price:
            beside = 0 < i < len(words) - 1 and money[i - 1] and money[i + 1]
        else:
            beside = 0 < i < len(words) - 2 and money[i + 1] and money[i + 2] and len(word) not in (4, 6, 8)  # an HSN code
        if beside and _COUNT.match(word):
            return float(word)
    return None


def _read_quantity(line: str, columns: Columns) -> tuple[float | None, "re.Match[str] | None"]:
    """The quantity in a row, and where it is printed with its unit, if it is."""
    printed = list(QTY_WITH_UNIT.finditer(line))
    workable = _workable_quantities(line, columns)
    best = max(workable, key=lambda q: workable[q], default=None)
    if not printed:
        return best if best is not None else _quantity_between(line, columns), None
    # "Sensor Cable 5 Mtr 10 Nos 450.00 4,500.00": the 10 gives the amount, the 5 is only a length.
    proven = max((m for m in printed if _number(m[1]) in workable), key=lambda m: workable[_number(m[1])], default=None)
    if proven:
        return _number(proven[1]), proven
    if best is not None and workable[best][0] == 3:
        return best, None
    # "10 Nos 450.00 Nos 4,500.00" names the unit again after the price.
    last = printed[-1]
    again = re.search(rf"\b{last[2]}\b", line[: last.start()], re.I) is not None and _MONEY.fullmatch(last[1]) is not None
    if again and len(printed) > 1:
        printed.pop()
    elif again:
        return _quantity_from_money(line), None  # only the price is left: the quantity before it was unreadable
    counted = [m for m in printed if normalise_unit(m[2]) == "units"]
    match = (counted or printed[:1])[-1]
    # "5.00 Nos." split over two lines reads as "00 Nos."; nobody invoices none of a thing.
    return _number(match[1]) or _quantity_from_money(line), match


def _number(text: str) -> float:
    return float(text.replace(",", ""))


_TAX_NAME = re.compile(r"\b(?:[cis]|ut)?gst\b\s*@?", re.I)


def _without_tax_name(line: str, columns: Columns) -> str:
    """
    A product's row that names its tax ("Sensor 5.00 1,250.00 IGST 18% 6,250.00") isn't the summary
    of taxes under the table, nor the line with a GST number. The rate itself stays.
    """
    plain = _TAX_NAME.sub(" ", line)
    if plain == line or ROWS_END.search(plain) or TAX_LABEL.search(plain) or not code_tokens(plain):
        return line
    return plain if _read_quantity(plain, columns)[0] is not None else line


def _read_rows(lines: list[str], needs_header: bool, columns: Columns = Columns()) -> list[SuggestedLine]:
    header = next((i for i, l in enumerate(lines) if is_table_header(l)), -1)
    if header < 0 and needs_header:
        return []
    rows: list[SuggestedLine] = []
    open_row: SuggestedLine | None = None
    since_code = 0
    # A long invoice carries on over pages that repeat the supplier, the buyer and the headings.
    page_top = False

    for raw in lines[header + 1 :]:
        if PAGE_BREAK.search(raw):
            page_top = True
            open_row = None
            continue
        if is_table_header(raw):
            page_top = False
            continue
        if page_top:
            continue
        raw = _without_tax_name(raw, columns)
        if ROWS_END.search(raw):
            if rows:
                break
            continue
        if any(re.search(r"[a-f]", h, re.I) for h in _HASH.findall(raw)):
            continue
        if CHARGE.search(raw):
            open_row = None  # what follows a charge isn't part of the product above it
            continue
        number = _AFTER_ROW_NUMBER.match(raw)
        if number and abs(int(number[1]) - len(rows) - 1) <= 3 and is_product_code(number[2]):
            raw = raw[number.end() :]
        # A reference to another document ends the useful part of a line; at its start, the whole line.
        ref = REFERENCE.search(raw) or SLIP_NUMBER.search(raw)
        line = raw[: ref.start()].strip() if ref else raw
        if len(re.sub(r"[^A-Za-z0-9]", "", line)) < 2:
            since_code += 1
            continue
        # Serial numbers belong to the product above: they are units of it, not more products.
        serials = _only_serials(line)
        if not serials and _SERIAL_LABEL.search(line):
            serials = serial_tokens(line[_SERIAL_LABEL.search(line).end() :])
        if serials and open_row is not None:
            _add_serials(open_row, serials)
            continue
        if TAX_LABEL.search(line) or re.search(r"\b(?:batch|lot|serial|s/n)\b(?![\w-])", line, re.I):
            continue

        decimals = [m[0] for m in THREE_DECIMALS.finditer(line)]
        # A serial number is a product code's last resort: they are printed beside each other.
        codes = code_tokens(line)
        codes = [c for c in codes if serial_tokens(c) != [c.upper()]] or codes
        qty, unit_match = _read_quantity(line, columns)
        if qty is None and unit_match is None and len(decimals) == 1 and codes:
            qty = _number(decimals[0])
        unit = normalise_unit(unit_match[2]) if unit_match else "units"
        code = codes[0] if codes else ""
        starts_row = code != "" or (qty is not None and re.search(r"[A-Za-z]{3}", QTY_WITH_UNIT.sub("", line, count=1)) is not None)

        if (
            open_row is not None
            and open_row["orderedQty"] is None
            and qty is not None
            and since_code <= 3
            and (not code or loose_code(code) == loose_code(open_row["productCode"]))
        ):
            open_row["orderedQty"] = round_qty(qty)  # the quantity column came back on its own line
            open_row["unit"] = unit
            continue
        # The model number on the line under a row that has only a description and a quantity.
        if open_row is not None and not open_row["productCode"] and open_row["orderedQty"] is not None and code and qty is None and since_code <= 1:
            open_row["productCode"] = code
            _add_serials(open_row, serial_tokens(line))
            rest = _describe(line, code, None)
            if rest and not open_row["description"]:
                open_row["description"] = rest
            since_code = 0
            continue
        # A second code under a row that already has a quantity is usually its description.
        if starts_row and not (open_row is not None and open_row["productCode"] and qty is None and since_code < 1):
            open_row = {
                "productCode": code,
                "description": _describe(line, code, unit_match[0] if unit_match else None),
                "orderedQty": None if qty is None else round_qty(qty),
                "unit": unit,
            }
            rows.append(open_row)
            since_code = 0
            continue
        since_code += 1
        if open_row is not None and not open_row["description"] and since_code == 1:
            if re.search(r"[A-Za-z]{4}", line) and not re.search(r"\d{4}", line):
                open_row["description"] = re.sub(r"^[^A-Za-z]+|[^A-Za-z0-9)]+$", "", line)
            # The maker's model number, printed under the seller's item code.
            elif code and loose_code(code) != loose_code(open_row["productCode"]):
                open_row["description"] = _describe(line, "", unit_match[0] if unit_match else None) or code
    for row in rows:
        # With others like it below, what stood in for the code was the first of the row's serial numbers.
        code = row["productCode"].upper()
        serials = row.get("serials") or []
        if serial_tokens(code) == [code] and any(s[:6] == code[:6] and s != code for s in serials):
            row["serials"] = list(dict.fromkeys([code, *serials]))  # type: ignore[typeddict-unknown-key]
            row["productCode"] = ""
    if header < 0:
        # With no column headings to start from, what comes before the first full row is the letterhead.
        first = next((i for i, r in enumerate(rows) if r["orderedQty"] is not None), 0)
        rows = rows[first:]
    return [r for r in rows if r["productCode"] or r["orderedQty"] is not None]


_DESCRIBE_UNITS = re.compile(rf"\b(?:{COUNT_UNIT_PATTERN})\b", re.I)


def _describe(line: str, code: str, quantity: str | None) -> str:
    rest = line
    if code:
        rest = rest.replace(code, " ", 1)
    if quantity:
        at = rest.find(quantity)
        rest = rest[: max(at, 0)] or rest.replace(quantity, " ", 1)
    words = re.sub(r"[|[\]{}]", " ", rest)
    words = re.sub(r"(?:\brs\b\.?|\binr\b|₹)(?=\s*[\d,]*\d)", " ", words, flags=re.I)
    words = re.sub(r"(?<![\w-])\d{1,3}(?:,\d{2,3})+(?:\.\d+)?(?![\w-])|(?<![\w-])\d+\.\d+(?![\w-])", " ", words)
    words = re.sub(r"(?<![\w-])[\d,.]+%?(?![\w-])", " ", words)
    words = _DESCRIBE_UNITS.sub(" ", words)
    words = re.sub(r"\s+", " ", words)
    words = re.sub(r"^[^A-Za-z0-9(]+|[^A-Za-z0-9)]+$", "", words)
    return words if re.search(r"[A-Za-z]{3}", words) else ""


_CODES_REFERENCE = re.compile(r"^\W*(?:p\.?\s?[o0]\.?|p\w{0,3}\s+s\w{0,3}|s\w{0,3})\s*n[o0]?\s*[./:\-]", re.I)
"""An order or slip number in the codes pass, which only knows capitals: "PO N./D. 111/SAMPLE", "P S N.- 8100"."""
_CLOSE_CODES = 60
"""Codes compared by how close they are, at most: beyond that a page isn't an invoice."""


def _focused_codes(text: str) -> list[str]:
    """Product codes from the pass that looks for nothing but capitals and digits, in the order they are printed."""
    out: list[str] = []
    for line in to_lines(text):
        if not _CODES_REFERENCE.search(line):
            serials = set(serial_tokens(line))
            # "24-Sep-2026" without its small letters is "24-S-2026".
            out += [c.upper() for c in code_tokens(line) if c.upper() not in serials and not re.fullmatch(r"\d{1,2}-[A-Z]{1,3}-\d{2,4}", c, re.I)]
    return out


def _apart(a: str, b: str, most: int) -> int:
    """How many characters have to change to turn one code into the other, or most + 1 when it is more than that."""
    if abs(len(a) - len(b)) > most:
        return most + 1
    row = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        before, row[0] = row[0], i
        for j, y in enumerate(b, 1):
            before, row[j] = row[j], min(row[j] + 1, row[j - 1] + 1, before + (x != y))
        if min(row) > most:
            return most + 1
    return row[-1]


def _garbled(code: str) -> bool:
    """Capitals and small letters mixed in one code ("s8Vk-Gas024"): codes are printed in one or the other."""
    return re.search(r"[a-z]", code) is not None and re.search(r"[A-Z]", code) is not None


def _same_row(a: SuggestedLine, b: SuggestedLine) -> bool:
    """Whether two readings can be of one row: the code is the same or nearly, or one of them couldn't read it."""
    if not a["productCode"] or not b["productCode"]:
        return a["orderedQty"] == b["orderedQty"]
    x, y = loose_code(a["productCode"]), loose_code(b["productCode"])
    return x.startswith(y) or y.startswith(x) or _apart(x, y, 2) <= 2


def _add_rows_missed(rows: list[SuggestedLine], other: list[SuggestedLine]) -> list[SuggestedLine]:
    """Rows only the other reading saw, known by the number printed before them, go in at their place."""
    numbers = {r.get("row") for r in rows} - {None}
    theirs = {o.get("row") for o in other}
    alone = [r for r in rows if r.get("row") not in theirs or r.get("row") is None][:_CLOSE_CODES]
    out = list(rows)
    for o in other:
        if not o.get("row") or o["row"] in numbers:
            continue
        # The number itself can be what was misread: then this row is already here under another one.
        twin = next((r for r in alone if r["orderedQty"] == o["orderedQty"] and _same_row(r, o)), None)
        if twin:
            alone.remove(twin)
            continue
        numbers.add(o["row"])
        at = next((i for i, r in enumerate(out) if (r.get("row") or 0) > o["row"]), len(out))
        out.insert(at, dict(o))  # type: ignore[arg-type]
    return out


def _fill_from(row: SuggestedLine, twin: SuggestedLine) -> None:
    """What one reading of a row missed, taken from the other reading of the same row."""
    if row["orderedQty"] is None and twin["orderedQty"] is not None:
        row["orderedQty"], row["unit"] = twin["orderedQty"], twin["unit"]
    row["productCode"] = row["productCode"] or twin["productCode"]
    # One reading saw where the code ends ("PSQ-C1C-RC1/8^12-24VDC") and the other ran on into its options.
    ends_sooner = len(twin["productCode"]) < len(row["productCode"]) and twin["description"]
    if ends_sooner and loose_code(row["productCode"] + row["description"]) == loose_code(twin["productCode"] + twin["description"]):
        row["productCode"], row["description"] = twin["productCode"], twin["description"]
    row["description"] = row["description"] or twin["description"]
    if not row.get("serials") and twin.get("serials"):
        row["serials"] = list(twin["serials"])  # type: ignore[typeddict-unknown-key]


def _series(description: str) -> str:
    """The series a maker's model starts with, when a row's second line gives it: "E2B" of "E2B-S08KN04"."""
    head = strict(first_word(description).split("-")[0])
    return head if len(head) >= 3 and re.search(r"[A-Z]", head) and re.search(r"\d", head) else ""


def _settle_codes(rows: list[SuggestedLine], readings: list[SuggestedLine], focused: list[str], pages: list[str]) -> None:
    """
    Picks each code's spelling from every reading of it. B and 8, O and 0 are easily swapped, so the
    pass made for codes counts twice, and a model on the line below counts for the spelling it shares.
    `pages` is the text of the other passes, folded like the codes.
    """
    weight: dict[str, int] = {}
    for r in readings:
        if r["productCode"]:
            weight[r["productCode"].upper()] = weight.get(r["productCode"].upper(), 0) + 1
    for c in focused:
        weight[c] = weight.get(c, 0) + 2
    alike: dict[str, list[str]] = {}
    for spelling in weight:
        alike.setdefault(loose_code(spelling), []).append(spelling)
    for r in readings:
        series = _series(r["description"])
        for spelling in alike.get(loose_code(r["productCode"]), []) if series and r["productCode"] else []:
            if strict(spelling).startswith(series):
                weight[spelling] += 1

    spellings: dict[str, set[str]] = {}
    for row in rows:
        spellings.setdefault(loose_code(row["productCode"]), set()).add(row["productCode"].upper())
    seen = {loose_code(c) for c in focused}
    models = {loose_code(first_word(r["description"])) for r in readings if r["description"]}
    # Codes the focused pass saw that no row has: each may be the right reading of a row's code.
    spare = [c for c in dict.fromkeys(focused) if loose_code(c) not in spellings and loose_code(c) not in models][:_CLOSE_CODES]

    def nearest(code: str) -> str:
        """The spare code this one is a misreading of, if it is close and better supported."""
        loose = loose_code(code)
        most = max(1, len(loose) // 5)
        close = sorted((_apart(loose, loose_code(c), most), -weight[c], c) for c in spare)
        support = max(sum(weight[x] for x in alike.get(loose, [])), sum(1 for page in pages if loose in page))
        return close[0][2] if close and close[0][0] <= most and weight[close[0][2]] > support else ""

    unread: list[SuggestedLine] = []
    for row in rows[:_CLOSE_CODES] if spare else []:
        code = row["productCode"]
        if not code or (_garbled(code) and loose_code(code) not in seen):
            unread.append(row)
        elif loose_code(code) not in seen and (better := nearest(code)):
            row["productCode"] = better
            spare.remove(better)
    # Rows whose code couldn't be read, and as many codes that belong to no row: they go together in order.
    if unread and len(unread) == len(spare):
        for row, code in zip(unread, spare):
            row["productCode"] = code
    for row in rows:
        # A zero read twice, as O and as 0 ("TWO01B" for "TW01B"), when another reading has it once.
        once = re.sub(r"O(?=0)|(?<=0)O", "", row["productCode"], flags=re.I)
        other = next((r["productCode"] for r in readings if r["productCode"] and loose_code(r["productCode"]) == loose_code(once)), "") if once != row["productCode"] else ""
        row["productCode"] = other or row["productCode"]
        loose = loose_code(row["productCode"])
        # Two rows that differ only by a look-alike character are two products, not one misread.
        if loose and len(spellings.get(loose, ())) <= 1 and loose in alike:
            row["productCode"] = max(alike[loose], key=lambda x: (weight[x], x == row["productCode"].upper()))


def _settle_models(rows: list[SuggestedLine], focused: list[str]) -> None:
    """The maker's model that leads a description is a code too, and a challan may use it: spelled as the codes pass read it."""
    codes = list(dict.fromkeys(focused))[:_CLOSE_CODES]
    for row in rows[:_CLOSE_CODES] if codes else []:
        model = first_word(row["description"])
        loose = loose_code(model)
        if len(loose) < 6 or not re.search(r"\d", model) or model.upper() in codes:
            continue
        most = len(loose) // 8
        close = sorted((_apart(loose, loose_code(c), most), -focused.count(c), c) for c in codes)
        if close[0][0] <= most:
            row["description"] = row["description"].replace(model, close[0][2], 1)


def _find_lines(text: InvoiceText, rule: SupplierRule | None) -> list[SuggestedLine]:
    # The supplier's own rule reads its rows; the general reader steps in if it finds none.
    def by_rule(lines: list[str]) -> list[SuggestedLine]:
        return rule.rows(lines) if rule else []

    full, items = to_lines(text["full"]), to_lines(text.get("items") or "")
    ruled = [by_rule(full), by_rule(items)]
    found = any(ruled)
    # Whichever reading saw the headings tells it for both.
    columns = read_columns([*full, *items])
    from_full = ruled[0] if found else _read_rows(full, True, columns)
    from_items = ruled[1] if found else _read_rows(items, False, columns)
    focused = [rule.code(c) if rule else c for c in _focused_codes(text["codes"])] if text.get("codes") else []

    # The pass that read more complete rows leads; the other fills in what it missed.
    def complete(rows: list[SuggestedLine]) -> int:
        return sum(1 for r in rows if r["productCode"] and r["orderedQty"] is not None)

    lead, other = (from_items, from_full) if complete(from_items) > complete(from_full) else (from_full, from_items)
    readings = [dict(r) for r in [*from_full, *from_items]]
    rows: list[SuggestedLine] = _add_rows_missed([dict(r) for r in lead], other) if lead else [dict(r) for r in other]  # type: ignore[misc]

    def times(of: list[SuggestedLine]) -> dict[str, int]:
        out: dict[str, int] = {}
        for r in of:
            out[loose_code(r["productCode"])] = out.get(loose_code(r["productCode"]), 0) + 1
        return out

    here, there = times(rows), times(other)
    by_number = {o["row"]: o for o in other if o.get("row")}
    by_code = {loose_code(o["productCode"]): o for o in reversed(other)}
    for row in rows:
        code = loose_code(row["productCode"])
        twin = by_number.get(row.get("row")) if row.get("row") else None
        if twin is None or not _same_row(row, twin):
            # Without its number a row is known by its code, as long as that is on the invoice only once.
            twin = by_code.get(code) if code and here[code] == 1 and there.get(code) == 1 else None
        if twin:
            _fill_from(row, twin)
    _settle_codes(rows, readings, focused, [loose_code(text["full"]), loose_code(text.get("items") or "")])  # type: ignore[arg-type]
    _settle_models(rows, focused)
    for row in rows:
        row.pop("row", None)  # type: ignore[typeddict-item]
        if row.get("serials"):
            row["serials"] = tidy_serials(row["serials"])  # type: ignore[typeddict-unknown-key,typeddict-item]
    return rows


# ------------------------------------------------------------------- total

_TOTAL = re.compile(r"^\W*(?:grand\s+)?total\b(.*)$", re.I)
_TOTAL_WITH_UNIT = re.compile(rf"\W*(\d[\d,]*(?:\.\d+)?)\s*({COUNT_UNIT_PATTERN})\b", re.I)
_TOTAL_PLAIN = re.compile(r"\W*(?:(\d[\d,]*\.\d{3})(?!\d)|(\d{1,3}(?:,\d{2,3})+|\d{1,6})\s+\W*\d[\d,]*\.\d{2}(?!\d))")


def find_total(passes: list[list[str]], lines: list[SuggestedLine]) -> float | None:
    """
    How many units the invoice itself says it has: "Total 25 56,050.00", "Total 1.00 nos". Held
    against its rows, it shows when a row is missing or a quantity was misread.
    """
    totals: list[float] = []
    for text in passes:
        for line in text:
            m = _TOTAL.match(line)
            if not m:
                continue
            unit, plain = _TOTAL_WITH_UNIT.match(m[1]), _TOTAL_PLAIN.match(m[1])
            if unit and normalise_unit(unit[2]) != "units":
                break  # counted in boxes or metres: nothing to hold single units against
            if unit or plain:
                totals.append(round_qty(_number(unit[1] if unit else plain[1] or plain[2])))
                break
    if not totals or not lines or any(l["unit"] != "units" for l in lines):
        return None
    added = round_qty(sum(l["orderedQty"] or 0 for l in lines))
    # Two readings can differ on the total too: one that agrees with the rows is right.
    total = added if added in totals else totals[0]
    return total if 0 < total <= 1_000_000 else None


# --------------------------------------------------------------------- all


def parse_invoice(text: InvoiceText) -> dict:
    """{supplier, invoiceNumber, invoiceDate, lines, total, services?}"""
    text = {k: bounded(v or "") for k, v in {"full": "", **text}.items()}
    passes = [l for l in (to_lines(text["full"]), to_lines(text.get("header") or "")) if l]
    rule = rule_for("\n".join([text.get("heading") or "", text["full"], text.get("header") or ""]))
    invoice_number = (next((n for n in (rule.number("\n".join(lines)) for lines in passes) if n), "") if rule else "") or find_invoice_number(passes)
    invoice_date = (next((d for d in (rule.date(lines, invoice_number) for lines in passes) if d), None) if rule else None) or find_invoice_date(
        passes, invoice_number
    )
    lines = _find_lines(text, rule)  # type: ignore[arg-type]
    services = [l for l in lines if rule.service.search(f"{l['productCode']} {l['description']}")] if rule and rule.service else []
    found: dict = {
        "supplier": rule.name if rule else find_supplier(passes, text.get("heading") or ""),
        "invoiceNumber": invoice_number,
        "invoiceDate": invoice_date,
        "lines": [l for l in lines if not any(l is s for s in services)],
        "total": None if services else find_total([to_lines(text["full"]), to_lines(text.get("items") or "")], lines),
    }
    if services:
        found["services"] = [l["description"] or l["productCode"] for l in services]
    return found


