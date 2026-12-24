"""
Reads the company's own bills: who a bill is made out to, and its products and quantities. Prices
and GST are left out: a bill is only used here for what it sells.

A bill from Tally, or any other billing program, is a PDF whose text has its place on the page. So
each value is read from its own box or column: the number under "Invoice No.", the customer under
"Buyer (Bill to)", the quantity under "Quantity". Whatever isn't found that way, and a scanned
bill, is read by the invoice reader, which goes by the words alone.
"""

from typing import NamedTuple

from .dates import find_dates
from .invoice_parser import ADDRESS, CIN, CONTACT, GSTIN, SUFFIX, TAX_LABEL, TITLE, columns, is_product_code, looks_like_tax_id, parse_invoice, to_lines
from .js import bounded, re
from .pdf_text import Page, Word
from .quantity import COUNT_UNIT_PATTERN, UNIT, normalise_unit, round_qty
from .reconcile import loose_code
from .remark import slip

MAX_QTY = 10_000_000


class Cell(NamedTuple):
    """Words with a wide gap on either side, as in one box of the page."""

    text: str
    left: float


def _cells(page: Page) -> list[list[Cell]]:
    out = []
    for words in page:
        line: list[Cell] = []
        end = 0.0
        for w in words:
            if line and w.left - end <= w.size * 0.9:
                line[-1] = Cell(f"{line[-1].text} {w.text}", line[-1].left)
            else:
                line.append(Cell(w.text, w.left))
            end = w.right
        out.append(line)
    return out


# ------------------------------------------------------------------ the header

_BILL_TO = re.compile(r"\b(?:buyer|bill(?:ed)?\s*to|sold\s*to|customer|party|details\s+of\s+receiver)\b(?!'?s?\s*(?:order|ref|p\.?\s?o|code|id|no|number|gst|pan)\b)", re.I)
_SHIP_TO = re.compile(r"\b(?:consignee|ship(?:ped)?\s*to|deliver(?:ed|y)?\s*(?:to|at))\b", re.I)
_LABEL_REST = re.compile(r"^(?:\W|\b(?:bill(?:ed)?|ship(?:ped)?|sold|to|buyer|consignee|details?|name|party|customer|of|if|other|than|the|receiver|address|and|m/s)\b\.?)+", re.I)
_NOT_A_NAME = re.compile(
    r"^\W*(?:gst(?:in)?|uin|pan|cin|state|code|place|contact|phone|mob|e-?mail|address|invoice|dated?|delivery|reference|order|dispatch|despatch|destination|terms|motor|vehicle|bill\s+of|e-?way|irn|ack|sl|s\.?\s?no|description|kind|attn|page|tax\s+invoice|original)\b",
    re.I,
)
_NUMBER_LABEL = re.compile(r"^\W*(?:tax\s+)?(?:invoice|bill|inv)\s*\.?\s*(?:no|number|num|#)\b\.?\s*[:\-]*\s*(.*)$", re.I)
_DATE_LABEL = re.compile(r"^\W*(?:(?:invoice|bill|inv)\s*\.?\s*)?(?:date|dated|dt)\b\.?\s*[:\-]*\s*(.*)$", re.I)


def _name(text: str) -> str:
    """The text as a customer's name, or "" when it is something else in the box."""
    text = re.sub(r"^\W*(?:m/s\.?|to|name|party\s*name|customer\s*name)\s*[,.:\-]*\s+", "", text.strip(), count=1, flags=re.I)
    text = re.sub(r"^[^\w(]+|[\s,;:|\-]+$", "", text)
    if len(re.findall(r"\p{L}", text)) < 2 or len(text) > 120 or _NOT_A_NAME.search(text) or CONTACT.search(text) or GSTIN.search(text) or CIN.search(text):
        return ""
    if TAX_LABEL.match(text) or (find_dates(text) and len(text) < 24):
        return ""
    if len(_LABEL_REST.sub("", text)) < 3:
        return ""  # the next box's own label
    if ADDRESS.search(text) and not SUFFIX.search(text) and re.search(r"\d", text):
        return ""
    return text


def _below(page: list[list[Cell]], i: int, cell: Cell, lines: int):
    """The cells that start where this one does, on the next few lines."""
    for line in page[i + 1 : i + 1 + lines]:
        near = min((c for c in line if abs(c.left - cell.left) <= 14), key=lambda c: abs(c.left - cell.left), default=None)
        if near:
            yield near


def customer_of(page: list[list[Cell]]) -> str:
    """The name under or beside "Buyer (Bill to)", or else "Consignee (Ship to)". "" when neither is there."""
    for label in (_BILL_TO, _SHIP_TO):
        for i, line in enumerate(page):
            for cell in line:
                m = label.search(cell.text)
                if not m or len(cell.text) > 90:
                    continue
                rest = _LABEL_REST.sub("", cell.text[m.start() :])
                if (":" in cell.text or "," in cell.text) and len(rest) >= 3 and _name(rest):
                    return _name(rest)
                for below in _below(page, i, cell, 3):
                    if _name(below.text):
                        return _name(below.text)
    return ""


def seller_of(page: list[list[Cell]]) -> str:
    """Who the bill is from: the first name on the page, above whom it is made out to."""
    for line in page:
        for cell in line[:2]:
            if _BILL_TO.search(cell.text) or _SHIP_TO.search(cell.text):
                return ""
            if re.search(r"(?<![A-Za-z0-9])[A-Za-z]{3,25}(?![A-Za-z0-9])", cell.text) and not TITLE.search(cell.text) and not _NUMBER_LABEL.match(cell.text) and _name(cell.text):
                return _name(cell.text)
    return ""


def _is_number(text: str) -> bool:
    return bool(re.fullmatch(r"[A-Z0-9][A-Z0-9/\-_.# ]{0,39}", text, re.I)) and re.search(r"\d", text) is not None and not looks_like_tax_id(text) and not re.search(r"\s{2}|\b(?:dated?|e-?way|delivery)\b", text, re.I)


def number_and_date(page: list[list[Cell]]) -> tuple[str, str | None]:
    """The bill's number and date, each under or beside its own label. ("", None) where they aren't."""
    number, day = "", None
    for i, line in enumerate(page):
        for k, cell in enumerate(line):
            m = None if number else _NUMBER_LABEL.match(cell.text)
            if m:
                beside = m[1].strip() or (line[k + 1].text if k + 1 < len(line) and not _DATE_LABEL.match(line[k + 1].text) else "").lstrip(": ")
                options = [beside, *(c.text for c in _below(page, i, cell, 2))]
                number = next((t.strip() for t in options if t and _is_number(t.strip()) and not (find_dates(t) and len(t.strip()) <= 11)), "")
                if number:
                    # The date stands in the box beside the number; other boxes further down have dates of their own.
                    for other in line[k + 1 :]:
                        label = _DATE_LABEL.match(other.text)
                        if label:
                            found = [d for t in (label[1], *(c.text for c in _below(page, i, other, 2))) for d in find_dates(t)]
                            day = found[0].iso if found else None
                            break
    if day is None:
        for i, line in enumerate(page):
            for k, cell in enumerate(line):
                m = re.match(r"^\W*(?:invoice|bill|inv)\s*\.?\s*(?:date|dated|dt)\b\.?\s*[:\-]*\s*(.*)$", cell.text, re.I)
                if m:
                    texts = [m[1], line[k + 1].text if k + 1 < len(line) else "", *(c.text for c in _below(page, i, cell, 2))]
                    found = [d for t in texts for d in find_dates(t)]
                    if found:
                        return number, found[0].iso
    return number, day


# ------------------------------------------------------------------- the table

_HEADING = re.compile(r"^(?:sl|sr|s\.?no|no|description|particulars|item|items|product|goods|hsn(?:/sac)?|sac|gst|tax|rate|price|mrp|qty|quantity|uom|unit|per|disc|discount|amount|value|batch|brand|godown|alt)\b\.?", re.I)
_QTY_HEAD = re.compile(r"^(?:qty|quantity)\b", re.I)
_WHAT_HEAD = re.compile(r"^(?:description|particulars|items?|product|goods)\b", re.I)
_UNIT = re.compile(rf"^(?:{COUNT_UNIT_PATTERN})\.?$", re.I)
_QTY = re.compile(rf"^(\d[\d,]*(?:\.\d+)?)({COUNT_UNIT_PATTERN})?\.?$", re.I)
_AFTER_GOODS = re.compile(
    r"^\W*(?:(?:add|less)\s*[:\-]?\s*)?(?:output|input|central|state|integrated)?\s*(?:tax\b|(?:[cis]|ut)?gst\b|cess\b|tcs\b|round(?:ed|ing)?\s*[- ]?\s*off|freight|courier|transport|pack(?:ing|aging)\s*(?:(?:&|and)\s*)?(?:forwarding|charges)|discount|insurance|interest)\b", re.I
)
"""Charges under the goods: they have an amount, and no quantity."""
_TOTAL = re.compile(r"^\W*(?:(?:grand|sub|net|page)\s*-?\s*)?total\b", re.I)
_TABLE_ENDS = re.compile(r"\bamount\s+(?:chargeable|in\s+words)|\brupees\b|\bcontinued\b|\bcarried\s+(?:over|forward)|\bdeclaration\b|\bterms\s*(?:&|and)\s*conditions|\bbank\s+(?:name|details)|\bauthori[sz]ed\s+signator|\be\s*\.?\s*&\s*o\b", re.I)
_SERIAL_LABEL = re.compile(r"^\W*(?:s\W{0,2}no|sr\W{0,2}no|sl\W{0,2}no|serial|batch|lot|imei|s\s*/\s*n)\b[\s.:]*(?:nos?\b|number\b)?[\s.:\-]*", re.I)
_SERIAL = re.compile(r"[A-Z0-9][A-Z0-9\-/]{3,39}", re.I)
_COPY = re.compile(r"\b(?:duplicate|triplicate|quadruplicate|extra\s+copy|transporter|supplier'?s?\s+copy)\b", re.I)


def _serials_on(text: str, going_on: bool) -> list[str] | None:
    """Serial or lot numbers printed under a product, or None when the line isn't a list of them. `going_on`: the line above was."""
    m = _SERIAL_LABEL.match(text)
    if not m and not going_on:
        return None
    parts = [p for p in re.split(r"[\s,;]+", text[m.end() if m else 0 :]) if p]
    found = [p.upper() for p in parts if _SERIAL.fullmatch(p) and re.search(r"\d", p)]
    return found if m or (found and len(found) == len(parts)) else None


def _middle(w: Word) -> float:
    return (w.left + w.right) / 2


class _Columns(NamedTuple):
    qty_from: float
    qty_to: float
    goods_to: float
    """Where the column after the description starts."""


def _columns_of(line: list[Word]) -> _Columns | None:
    """The columns a heading line sets, or None when the line isn't the table's heading."""
    k = next((k for k, w in enumerate(line) if _QTY_HEAD.match(w.text)), None)
    named = [n for n, w in enumerate(line) if _WHAT_HEAD.match(w.text)]
    w = next((n for n in named if re.match(r"desc|part", line[n].text, re.I)), named[0] if named else None)
    if k is None or w is None or w > k or sum(bool(_HEADING.match(x.text)) for x in line) < 3:
        return None

    def ends(at: int, step: int) -> int:
        """How far a heading of several words goes: "Quantity (Nos)", "Description of Goods"."""
        while 0 <= at + step < len(line):
            one, other = line[at], line[at + step]
            gap = other.left - one.right if step > 0 else one.left - other.right
            if gap > one.size * 0.6 or (_HEADING.match(other.text) and not _WHAT_HEAD.match(other.text)):
                break
            at += step
        return at

    first, last, goods = ends(k, -1), ends(k, 1), ends(w, 1)
    before = line[first - 1] if first - 1 > goods else None
    after = line[last + 1] if last + 1 < len(line) else None
    qty = (line[first].left + line[last].right) / 2
    beside = line[goods + 1] if goods + 1 < len(line) else line[first]
    return _Columns(
        (_middle(before) + qty) / 2 if before else (line[goods].right + line[first].left) / 2,
        (qty + _middle(after)) / 2 if after else line[last].right + 40,
        beside.left,
    )


def _code_and_words(name: str) -> dict:
    """An item's name cut into its code and what it is, when it leads with a code. Otherwise the name stands whole."""
    first, _, rest = name.partition(" ")
    if rest and is_product_code(first) and re.search(r"[A-Za-z]{4}", rest) and not is_product_code(rest.split()[0]):
        return {"code": first[:80], "description": rest.strip()[:300]}
    return {"code": name[:80].strip(), "description": name[80:300].strip()}


def _whole_code(line: dict, text: dict) -> str:
    """
    A scanned row's code as it is printed. The invoice reader ends it before a rating: "MY2N-GS-R" of
    "MY2N-GS-R DC24", which is another product than the one for AC230.
    """
    code = line["code"]
    for row in _cells_of_text(text.get("items") or text.get("full") or ""):
        for cell in row:
            name = re.sub(r"\s+\d{4}(?:\d{2}){0,2}$", "", re.sub(r"^\W*\d{1,3}\W?\s+(?=\S)", "", cell.text))
            if code and name.startswith(f"{code} ") and not re.search(r"[A-Za-z]{4}", name[len(code) :]):
                return name[:80]
    return code


def table_of(pages: list[Page]) -> tuple[list[dict], float | None]:
    """The bill's rows by the columns they stand in, and the total quantity printed under them. ([], None) without a table."""
    lines: list[dict] = []
    in_serials = False
    waiting: list[Word] = []
    """The next row's name, where the program prints its quantity a line lower."""
    for page in pages:
        col: _Columns | None = None
        for line in page:
            col = _columns_of(line) or col
            if not col or _columns_of(line):
                continue
            qty: tuple[float, str] | None = None
            for k, w in enumerate(line):
                m = _QTY.match(w.text) if col.qty_from <= _middle(w) <= col.qty_to else None
                if m:
                    beside = line[k + 1].text if k + 1 < len(line) and _UNIT.match(line[k + 1].text) else ""
                    qty = (round_qty(float(m[1].replace(",", ""))), normalise_unit(m[2] or beside) if m[2] or beside else UNIT)
                    break
            # What stands in the description's column, without the row's own number before it.
            what = [w for w in line if _middle(w) < min(col.goods_to, col.qty_from) and not (w.left >= col.goods_to - 6 and re.fullmatch(r"\d{4,8}", w.text))]
            cells = _cells([line])[0]
            if any(_TOTAL.match(c.text) for c in cells):
                if lines:
                    return lines, qty[0] if qty and qty[1] == UNIT else None
                continue
            if any(_TABLE_ENDS.search(c.text) for c in cells):
                col = None  # until a next page's heading
                continue
            numbered = len(what) > 1 and re.fullmatch(rf"\W?0*(?:{len(lines) + 1}|{(len(lines) + 1) * 10})\W?", what[0].text) is not None
            if numbered:
                what = what[1:]
            if qty and qty[0] > 0 and (what or waiting):
                units = qty[1] == UNIT and qty[0] <= MAX_QTY
                name = " ".join(w.text for w in what or waiting)
                # Codes from 99 up are services in the GST list, such as installation or freight: nothing to send.
                service = any(re.fullmatch(r"99\d{2}(?:\d{2}){0,2}", w.text) and w.left > col.goods_to - 40 and _middle(w) < col.qty_from for w in line)
                lines.append({**_code_and_words(name), "qty": qty[0] if units else None, "printed": None if units else {"quantity": qty[0], "unit": qty[1]}, "serials": [], "service": service})
                in_serials, waiting = False, []
            elif numbered and not qty and not _AFTER_GOODS.match(what[0].text):
                waiting = what
            elif lines and what and not qty:
                under = " ".join(w.text for w in what)
                if _AFTER_GOODS.match(under) or not re.search(r"\w", under):
                    continue
                serials = _serials_on(under, in_serials)
                in_serials = serials is not None
                if serials is not None:
                    lines[-1]["serials"] += serials
                else:
                    lines[-1]["description"] = f"{lines[-1]['description']} {under}".strip()[:300]
    return lines, None


def first_copy(pages: list[Page]) -> list[Page]:
    """
    The pages of one copy. Tally prints the original, the duplicate for the transporter and the
    triplicate into one PDF, and read together every quantity would count three times.
    """
    texts = [[" ".join(w.text for w in line) for line in page] for page in pages]
    for n in range(1, len(pages)):
        if any(_COPY.search(t) for t in texts[n][:8]) and not any(_COPY.search(t) for t in texts[0][:8]):
            return pages[:n]
        # The very same rows again, only the word for the copy differs.
        rows, again = table_of(pages[:n])[0], table_of(pages[n : 2 * n])[0]
        if rows and [(r["code"], r["qty"]) for r in rows] == [(r["code"], r["qty"]) for r in again] and len(set(texts[0]) & set(texts[n])) >= 0.8 * len(set(texts[0])):
            return pages[:n]
    return pages


# --------------------------------------------------------------- the whole bill


def _cells_of_text(text: str) -> list[list[Cell]]:
    """The same cells from text a phone read, which keeps the wide gaps between boxes as spaces."""
    return [[Cell(t, float(at)) for t, at in columns(line)] for line in to_lines(bounded(text))]


def one_line_each(lines: list[dict]) -> list[dict]:
    """A product on several lines of the bill, one for each batch, becomes one line with all its units."""
    out: list[dict] = []
    by_code: dict[str, dict] = {}
    for line in lines:
        key = loose_code(line["code"])
        same = by_code.get(key) if key else None
        if same is None or same["printed"] or line["printed"]:
            out.append(line)
            if key:
                by_code.setdefault(key, line)
            continue
        same["qty"] = None if same["qty"] is None or line["qty"] is None else round_qty(same["qty"] + line["qty"])
        same["serials"] = list(dict.fromkeys([*same["serials"], *line["serials"]]))
        same["description"] = same["description"] or line["description"]
    return out


def read_bill(text: dict, pages: list[Page] | None = None) -> dict:
    """
    {number, date, customer, seller, lines: [{code, description, qty, printed, serials}], total}.
    A quantity printed in anything but single units ("5 Box") stays empty, with what was printed, for
    a person to work out.
    """
    if pages and len(one := first_copy(pages)) < len(pages):
        pages = one
        text = {"heading": text.get("heading", ""), "full": "\n".join(" ".join(w.text for w in line) for page in one for line in page)}
    found = parse_invoice(text)
    first = _cells(pages[0]) if pages else _cells_of_text(text.get("header") or text.get("full") or "")
    number, day = number_and_date(first)
    read = [
        {
            "code": l["productCode"],
            "description": l["description"],
            "qty": l["orderedQty"] if l["unit"] == UNIT and l["orderedQty"] and 0 < l["orderedQty"] <= MAX_QTY else None,
            "printed": None if l["unit"] == UNIT or l["orderedQty"] is None else {"quantity": l["orderedQty"], "unit": l["unit"]},
            "serials": l.get("serials") or [],
        }
        for l in found["lines"]
    ]
    lines, total = table_of(pages) if pages else ([], None)
    total = total if total is not None else found["total"]
    if total is not None:
        total = round_qty(total - sum(l["qty"] or 0 for l in lines if l["service"]))
    lines = [{k: v for k, v in l.items() if k != "service"} for l in lines if not l["service"]]
    # The columns are surer than the words, unless only the words add up to the bill's own total.
    if not lines or (total is not None and not _adds_up(lines, total) and _adds_up(read, total)):
        lines = read if pages else [{**l, "code": _whole_code(l, text)} for l in read]
    lines = [{**l, "code": l["code"][:80].strip(), "description": l["description"][:300].strip(), "serials": l["serials"][:2000]} for l in one_line_each(lines)[:500]]
    return {
        "number": (number or found["invoiceNumber"])[:80].strip(),
        "date": day or found["invoiceDate"],
        "customer": customer_of(first)[:200],
        "seller": (seller_of(first) or found["supplier"])[:200].strip(),
        "lines": lines,
        "total": total,
    }


def _adds_up(lines: list[dict], total: float) -> bool:
    return bool(lines) and all(l["qty"] is not None for l in lines) and abs(sum(l["qty"] for l in lines) - total) < 0.001


def is_certain(bill: dict) -> bool:
    """Everything a dispatch needs was read, and the bill's own total agrees with it."""
    lines = bill["lines"]
    if not (bill["number"] and bill["date"] and lines) or any(l["qty"] is None or not (l["code"] or l["description"]) for l in lines):
        return False
    return bill["total"] is not None and _adds_up(lines, bill["total"])


# ------------------------------------------------------- which product a line is


def folded_words(*texts: str) -> set[str]:
    """Each word folded for matching codes, and words side by side joined: "E2B S08KN04" is one code printed with a gap."""
    out: set[str] = set()
    for text in texts:
        words = [w for w in map(loose_code, re.split(r"[\s,;()\[\]]+", text)) if w]
        for size in (1, 2, 3):
            out.update("".join(words[i : i + size]) for i in range(len(words) - size + 1))
    return out


def codes_in(code: str, description: str, known: list[str]) -> list[str]:
    """Which of the known codes (folded) a bill's line names, the longest first."""
    own = loose_code(code)
    words = folded_words(code, description)
    return sorted({k for k in known if k and (k == own or (len(k) >= 4 and re.search(r"\d", k) and k in words))}, key=lambda k: (-len(k), k))


def product_for(line: dict, products: list[dict]) -> dict | None:
    """
    The product in stock that a bill's line sells: by its code, wherever that stands in the line
    ("OMRON E5CC-QX2ASM-800 TEMP. CONTROLLER"), or by its name when it has no code. None when there
    is none, or when two products fit equally well.
    """
    by_code: dict[str, list[dict]] = {}
    whole = loose_code(f"{line['code']} {line['description']}"), loose_code(line["code"]), loose_code(line["description"])
    for p in products:
        for c in p["codes"]:
            # A product without a code is known by its name, and that has to be the line's whole name.
            if not p["key"].startswith("name:") or c in whole:
                by_code.setdefault(c, []).append(p)
    found = [c for c in whole if c in by_code] or codes_in(line["code"], line["description"], list(by_code))
    if not found:
        return None
    best = [p for c in found if len(c) == len(found[0]) for p in by_code[c]]
    exact = [p for p in best if p["key"] in {f"code:{c}" for c in found}]
    chosen = {p["key"]: p for p in (exact or best)}
    return next(iter(chosen.values())) if len(chosen) == 1 else None


def match_trial(bill_lines: list[dict], goods: list[dict]) -> dict[str, dict]:
    """
    Which line of a bill each product of a trial is: {goods key: {line: id, sure}}. Finance and the
    billing program write a product differently, so a code one slip apart is offered too, marked as
    not sure. `bill_lines`: {id, code, description, productKey}. `goods`: {key, model, productKey}.
    """
    out: dict[str, dict] = {}
    free = {str(l["id"]): l for l in bill_lines}

    def take(g: dict, l: dict, sure: bool) -> None:
        out[g["key"]] = {"line": str(l["id"]), "sure": sure}
        free.pop(str(l["id"]), None)

    for g in goods:
        same = [l for l in free.values() if g.get("productKey") and l.get("productKey") == g["productKey"]]
        words = [l for l in free.values() if codes_in(l["code"], l["description"], [g["key"]])] if not same else []
        if len(same or words) >= 1:
            take(g, (same or words)[0], True)
    for g in goods:
        if g["key"] in out or len(g["key"]) < 7:
            continue
        near = [l for l in free.values() if any(abs(len(w) - len(g["key"])) <= 1 and slip(w, g["key"]) <= 1 for w in folded_words(l["code"], l["description"]))]
        if len(near) == 1:
            take(g, near[0], False)
    # The same model with another ending: "MY2N-GS-R/24VDC" and "MY2N-GS-R DC24". Only where nothing else starts like it.
    for g in goods:
        alike = [l for l in free.values() if _shared_start(g["key"], l) >= 6]
        rivals = [o for o in goods if o["key"] not in out and o is not g and any(_shared_start(o["key"], l) >= 6 for l in alike)]
        if g["key"] not in out and len(alike) == 1 and not rivals:
            take(g, alike[0], False)
    return out


def _shared_start(key: str, line: dict) -> int:
    best = 0
    for word in folded_words(line["code"], line["description"]):
        n = next((i for i, (a, b) in enumerate(zip(key, word)) if a != b), min(len(key), len(word)))
        best = max(best, n)
    return best
