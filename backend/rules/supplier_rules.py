"""
Reading rules for the suppliers whose invoices arrive most often. Each one knows where that
supplier prints its invoice number, its date and its product rows, which the general reader can
only guess at. A rule that finds nothing hands back to the general reader, field by field.
Phone photos come through OCR, so every pattern allows the slips it makes: O for 0, I for 1,
a caret read as * or A, a stray | from a table line.
"""

from dataclasses import dataclass
from typing import Callable

from .dates import find_dates
from .js import re
from .quantity import COUNT_UNIT_PATTERN, UNIT as UNIT_WORD, normalise_unit, round_qty
from .reconcile import loose_code


@dataclass(frozen=True)
class SupplierRule:
    name: str
    """The supplier as it's saved, however OCR spelled the heading."""
    marks: tuple
    """Text only this supplier prints: its own name or its invoice number."""
    number: Callable[[str], str]
    date: Callable[[list[str], str], "str | None"]
    rows: Callable[[list[str]], list[dict]]
    """Product rows in one pass of text, or none when the layout wasn't recognised."""
    code: Callable[[str], str] = str
    """Puts right what a photo makes of this supplier's codes, where their shape says what they must be."""
    service: "re.Pattern[str] | None" = None
    """Lines for a service rather than goods. Nothing arrives, so there's nothing to receive."""


# ----------------------------------------------------------------- helpers

O = "[O0]"
SLASH = r"\s*[/|]\s*"


def _words(text: str) -> list[str]:
    """`text.split(/\\s+/)` on trimmed text: never empty."""
    return text.split() or [""]


def _year_number(prefix: str) -> Callable[[str], str]:
    """"AUTO/26-27/3316": a prefix, the financial year and a serial, as most Indian invoices number."""
    pattern = re.compile(rf"(?<![A-Z0-9])({prefix}){SLASH}(\d{{2}})\s*-\s*(\d{{2}}){SLASH}(\d{{1,7}})(?!\d)", re.I)

    def number(text: str) -> str:
        m = pattern.search(text)
        return f"{m[1].upper().replace('0', 'O')}/{m[2]}-{m[3]}/{m[4]}" if m else ""

    return number


def _num(text: str) -> float:
    return float(re.sub(r"[,\s]", "", text))


def _date_beside(lines: list[str], number: str) -> str | None:
    """The first date on the line holding the invoice number, after it, or on the line below."""
    if not number:
        return None
    key = re.sub(r"[^A-Z0-9]", "", number, flags=re.I).upper()
    plain = [re.sub(r"[^A-Z0-9]", "", l, flags=re.I).upper() for l in lines]
    at = next((i for i, l in enumerate(plain) if key in l), -1)
    serial = re.search(r"\d{6,}$", key)
    if at < 0 and serial:
        # The letters before a long serial can be misread: "T1-80000001".
        at = next((i for i, l in enumerate(plain) if serial[0] in l), -1)
    if at < 0:
        return None
    line = lines[at]
    digits = line.find(key[-4:])
    after = next((d for d in find_dates(line) if d.index > max(digits, 0)), None)
    if after:
        return after.iso
    below = find_dates(lines[at + 1]) if at + 1 < len(lines) else []
    return below[0].iso if below else None


def _date_after_label(lines: list[str], label: "re.Pattern[str]") -> str | None:
    """A date after a label such as "Invoice Date"."""
    for i, line in enumerate(lines):
        m = label.search(line)
        if not m:
            continue
        same = find_dates(line[m.end() :])
        if same:
            return same[0].iso
        below = find_dates(lines[i + 1]) if i + 1 < len(lines) else []
        if below:
            return below[0].iso
    return None


ROWS_END = re.compile(
    r"^\W*(?:sub\s*)?total\b|\b(?:interest|[il1]gst|cgst|sgst|taxable\s+value|amount\s+chargeable|round(?:ed)?\s*off|grand\s+total|declaration|packaging\s+and\s+forwarding)\b",
    re.I,
)
TABLE_HEAD = re.compile(r"\b(?:description|item\s+code|hsn|qty|quantity)\b", re.I)
PAGE_BREAK = re.compile(r"\bpage\s*(?:no\.?\s*)?\d+(?:\s*(?:of|/)\s*\d+)?\b|\bcontinued\b", re.I)
"""The top of a new page: "Page 2 of 6", "Page 2", "continued"."""


def _table_lines(lines: list[str]) -> list[str]:
    """
    The lines of the product table, from its heading to its totals. A long invoice carries on over
    several pages, each repeating the supplier, the buyer and the column headings, so those are
    skipped and the rows carry on. Some PDFs repeat the whole invoice for the transporter and the
    supplier instead; those copies come after the totals, so only the first is read.
    """
    start = next((i for i, l in enumerate(lines) if TABLE_HEAD.search(l)), -1)
    if start < 0:
        return [l for l in lines if not ROWS_END.search(l)]
    rows: list[str] = []
    page_top = False
    for line in lines[start + 1 :]:
        if PAGE_BREAK.search(line):
            page_top = True
        # The column headings mention IGST and CGST, so they're checked before the totals.
        elif TABLE_HEAD.search(line):
            page_top = False
        elif page_top:
            continue
        elif ROWS_END.search(line) and rows:
            break
        else:
            rows.append(line)
    return rows


def is_code(s: str) -> bool:
    """A product code: letters and digits together, four characters or more."""
    return 4 <= len(s) <= 40 and re.search(r"[A-Z]", s, re.I) is not None and re.search(r"\d", s) is not None


def _is_hsn(s: str) -> bool:
    """An HSN code, or what OCR made of one: eight characters, mostly digits."""
    return bool(re.fullmatch(r"[\dOoSsBIl|]{6,8}", s)) or (6 <= len(s) <= 9 and len(re.findall(r"\d", s)) >= 4 and "-" not in s)


UNIT = f"(?:{COUNT_UNIT_PATTERN})"
ROW_NUMBER = r"^\W*(\d{1,3})(?:\s*[|\[\](){}/\\]\s*|\s+)"
"""The number a row starts with. The table's line after it often comes back as a |, a bracket or a slash."""


def _line(code: str, description: str, qty: float | None, unit: str, row: str | None = None) -> dict:
    """`row` is the number printed before the row, which tells the same row apart in two readings of a page."""
    return {"productCode": code, "description": description, "orderedQty": qty, "unit": unit, "row": int(row) if row else None}


# ---------------------------------------------------------------- Autonics

_AUTONICS_TAIL = re.compile(r"(\d[\d,]*)\s+([\d,]+\.\d{2})\S*\s+[\d.]+\s*%\S*\s+([\d,]+\.\d{2})\S*\s*$")
_CARET = re.compile(r"[\^*~°]")


def autonics_model(description: str) -> dict:
    """{model, options}: the model before the first caret, its options after."""
    text = re.sub(r"^[^A-Z0-9]+", "", description, count=1, flags=re.I).strip()
    caret_at = _CARET.search(text)
    caret = caret_at.start() if caret_at else -1
    model = text[:caret] if caret > 0 else _words(text)[0]
    options = text[caret + 1 :] if caret > 0 else text[len(model) :]
    if caret <= 0:
        # The caret was lost altogether: the options start at the supply voltage, "B2PB-B1D24VDC".
        volts = re.search(r"(?<=^[A-Z0-9][A-Z0-9-]{2,}[A-Z])(\d{2,3}(?:-\d{2,3})?V(?:DC|AC)?)", model, re.I)
        if volts:
            options = model[volts.start() :] + options
            model = model[: volts.start()]
    options = _CARET.sub(" ", options)
    # A caret read as A between two options: "24VDCACAP".
    options = re.sub(r"(\d+V(?:DC|AC))A?(?=[A-Z]{2})", r"\1 ", options, flags=re.I)
    options = re.sub(r"\s+", " ", options).strip()
    return {"model": re.sub(r"[^A-Z0-9)]+$", "", model, count=1, flags=re.I), "options": options}


def _autonics_rows(lines: list[str]) -> list[dict]:
    rows = []
    for line in _table_lines(lines):
        tail = _AUTONICS_TAIL.search(line)
        if not tail:
            continue
        number = re.match(r"^\W*(\d{1,3})(?=\W)", line)
        head = _words(re.sub(r"^\W*\d{1,3}(?=\W)\W*", "", line[: tail.start()], count=1).strip())
        # The HSN column, however OCR read it ("85311090", "es3t1oe0").
        last = head[-1]
        if len(head) > 1 and (_is_hsn(last) or (len(re.findall(r"\d", last)) >= 3 and "-" not in last)):
            head.pop()
        found = autonics_model(" ".join(head))
        if not is_code(found["model"]):
            continue
        rows.append(_line(found["model"], found["options"], round_qty(_num(tail[1])), UNIT_WORD, number and number[1]))
    return rows


AUTONICS = SupplierRule(
    name="Autonics Automation India Pvt. Ltd.",
    marks=(re.compile(rf"aut{O}nics\s+aut{O}mat", re.I), re.compile(rf"(?<![A-Z0-9])AUT{O}{SLASH}\d{{2}}\s*-\s*\d{{2}}{SLASH}\d", re.I)),
    number=_year_number(f"AUT{O}"),
    date=_date_beside,
    rows=_autonics_rows,
)

# ------------------------------------------------------------------- Omron

_OMRON_ROW = re.compile(ROW_NUMBER + r"\W*([A-Z0-9][A-Z0-9\-/. ]*?[A-Z0-9])\s+(?:(\S{6,9})\s+)?(\d[\d,]*\.\d{3})(?!\d)", re.I)
_OMRON_UNIT_TAIL = re.compile(rf"\s+(?:{UNIT})\b.*$", re.I)


_OMRON_CODE = re.compile(r"[A-Z0-9]{3}[A-Z0-9 ][\dOISBZG]{4}[A-Z\d]", re.I)
_TO_DIGIT = str.maketrans("OISBZG", "015826")
_TO_LETTER = str.maketrans("8604", "BGDA")


def _omron_series(code: str) -> str:
    """Series easily misread as ones that don't exist: E2B as E28, 3G3 as 363 or 3GI, S8 as SB, R8 as RB."""
    code = re.sub(r"^\W*[£€](?=2[B8])", "E", code)
    code = re.sub(r"^E28(?=[ \-])", "E2B", code, flags=re.I)
    code = re.sub(r"^SB(?=[A-Z]{2}\w)", "S8", code, flags=re.I)
    code = re.sub(r"^R[BE](?=8?[DM]\d)", "R8", code, flags=re.I)
    return re.sub(r"^3(?:63|G[I1l]|6[I1l])(?=M)", "3G3", code, flags=re.I)


def omron_code(code: str) -> str:
    """
    Omron's item codes are four characters, four digits and a letter ("E3X 7007B"), so a digit read
    as the last one is a letter, and one character short means the space was lost.
    """
    code = re.sub(r"^(E[2-9][A-Z8])(?=[\dOISBZG]{4}[A-Z\d]$)", r"\1 ", code, flags=re.I)
    code = _omron_series(code)
    if not _OMRON_CODE.fullmatch(code):
        return code
    code = code.upper()
    return code[:4] + code[4:8].translate(_TO_DIGIT) + code[8].translate(_TO_LETTER)


def omron_model(text: str) -> str:
    """The maker's model on the line under Omron's item code, without its cut-off tail."""
    # Only a line that starts with a model, never the top of the next page.
    if not is_code(_words(text.strip())[0]):
        return ""
    text = _OMRON_UNIT_TAIL.sub("", text, count=1)
    text = re.sub(r"\s+\d[\d,]*\.\d{2}.*$", "", text, count=1)
    text = re.sub(r"(?:\s+BY)?\s+OM[A-Z]{0,2}-?$", "", text, count=1, flags=re.I)
    text = re.sub(r"[-\s]+$", "", text, count=1)
    return _omron_series(text.strip())


def _omron_number(text: str) -> str:
    m = re.search(r"(?<![A-Z0-9])T[I1l|]\s*-\s*(\d{8})(?!\d)", text)
    return f"TI-{m[1]}" if m else ""


def _money(word: str) -> float | None:
    """A price, also one that lost its point ("2314800"). One ending in 000 could be a quantity, so that isn't guessed."""
    if re.fullmatch(r"\d{4,8}[1-9]00", word):
        return int(word) / 100
    return _num(word) if re.fullmatch(r"\d[\d,]*\.\d{2}", word) else None


def _omron_quantity(after: list[str]) -> float | None:
    """The quantity from what follows a row's HSN code: "7.000 9200.00 64400.00 18.00% ..."."""
    first = after[0] if after else ""
    if re.fullmatch(r"\d[\d,]*\.\d{3}", first):
        return _num(first)
    taxes = next((i for i, w in enumerate(after) if "%" in w), len(after))
    # Quantities have three decimals, so without its point "2.000" is "2000". The rate and the
    # amount come after it: with only one number more, this is the rate and the quantity is missing.
    if re.fullmatch(r"\d{1,4}000", first) and taxes >= 3:
        return int(first) / 1000
    rate, amount = (_money(w) for w in (after + ["", ""])[:2])
    if rate and amount and amount >= rate and abs(amount / rate - round(amount / rate)) < 0.001:
        return float(round(amount / rate))
    return None


def _omron_row(line: str) -> tuple[str | None, str, float | None] | None:
    """
    (row number, code, quantity) of a product row, found outward from its HSN code: the item code
    is before it and the quantity after it, whatever specks a photo put between or before them.
    """
    line = re.sub(r"(?<!\S)(\d{1,3})/(?=[A-Z0-9]{6})", r"\1 ", line, count=1, flags=re.I)
    words = [w for w in (re.sub(r"^[^A-Z0-9€£]+", "", w, flags=re.I) for w in re.split(r"[\s|\[\]{}]+", line)) if w]
    hsn = next((i for i, w in enumerate(words) if re.fullmatch(r"[\dOSBIl]{8}", w) and len(re.findall(r"\d", w)) >= 6), -1)
    for at in range(hsn - 1, max(hsn - 4, -1), -1):
        before = words[at - 1] if at > 0 else ""
        split = re.fullmatch(r"\d{4}[A-Z0-9]", words[at], re.I) and re.fullmatch(r"\W?(?:(?=.*\d)(?=.*[A-Z])[A-Z0-9]{2,3}|28)", before, re.I)
        code = omron_code(f"{before} {words[at]}" if split else words[at])
        number = words[at - (2 if split else 1)] if at >= (2 if split else 1) else ""
        number = number if re.fullmatch(r"\d{1,3}", number) else None
        # A model on its own line has a price after it, which can look like an HSN code.
        if is_code(code) and (_OMRON_CODE.fullmatch(code) or (number and at == hsn - 1)):
            return number, code, _omron_quantity(words[hsn + 1 :])
    m = _OMRON_ROW.search(line)
    if not m:
        return None
    code = f"{m[2]} {m[3]}" if m[3] and not _is_hsn(m[3]) else m[2]
    # Digits alone are what was left of a code: the row stands, and its code is still to be read.
    return m[1], omron_code(code.strip()) if is_code(code) else "", _num(m[4])


def _omron_rows(lines: list[str]) -> list[dict]:
    table = _table_lines(lines)
    rows = []
    for i, line in enumerate(table):
        found = _omron_row(line)
        if not found:
            continue
        number, code, qty = found
        below = table[i + 1] if i + 1 < len(table) else ""
        model = "" if re.search(r"\b(?:po|pick|slip)\b", below, re.I) or _omron_row(below) else omron_model(below)
        # "28 2076A" over "E2B-S08KN04": the item code starts with the model's series.
        cut = re.fullmatch(r"([A-Z0-9]{1,2})( \d{4}[A-Z])", code, re.I)
        series = _words(model)[0].split("-")[0]
        if cut and re.fullmatch(r"[A-Z0-9]{3}", series, re.I) and loose_code(series).endswith(loose_code(cut[1])):
            code = series.upper() + cut[2]
        rows.append(_line(code, model if is_code(model) else "", None if qty is None else round_qty(qty), UNIT_WORD, number))
    return rows


OMRON = SupplierRule(
    name="Omron Automation Pvt. Ltd.",
    marks=(re.compile(rf"{O}MR{O}N\s+AUT{O}MAT", re.I),),
    number=_omron_number,
    date=lambda lines, number: _date_beside(lines, number) or _date_after_label(lines, re.compile(r"\binvoice\s+date\b", re.I)),
    rows=_omron_rows,
    code=omron_code,
)

# ------------------------------------------------------------------ Avinya

_TALLY_ROW = re.compile(ROW_NUMBER + rf"(.+?)\s+(\S{{6,9}})\s+(\d[\d,]*(?:\.\d+)?)\s*({UNIT})\b", re.I)


def _tally_rows(lines: list[str]) -> list[dict]:
    """A Tally invoice: "1 <description> <HSN> <qty> nos <rate> nos <amount>"."""
    rows = []
    for line in _table_lines(lines):
        m = _TALLY_ROW.search(line)
        if not m:
            continue
        words = _words(m[2])
        code = next((w for w in words if is_code(w)), "")
        rows.append(_line(code, " ".join(w for w in words if w != code), round_qty(_num(m[4])), normalise_unit(m[5]), m[1]))
    return rows


AVINYA = SupplierRule(
    name="Avinya Engineers Pvt. Ltd.",
    marks=(re.compile(r"avinya\s+engineers", re.I), re.compile(rf"(?<![A-Z0-9])AEPL{SLASH}\d{{2}}\s*-\s*\d{{2}}{SLASH}\d", re.I)),
    number=_year_number("AEPL"),
    date=lambda lines, number: _date_after_label(lines, re.compile(r"\bdated\b", re.I)) or _date_beside(lines, number),
    rows=_tally_rows,
    # Monthly RMS credits are a service, so they're left out: there's nothing to receive.
    service=re.compile(r"\b(?:rms|credits?|subscription|licen[cs]e|renewal|recharge|amc|annual\s+maintenance|service\s+charges?)\b", re.I),
)

# ---------------------------------------------------------------- Glorious

_ZOHO_TAIL = re.compile(rf"(\d[\d,]*(?:\.\d+)?)\s*(?:({UNIT})\s+)?([\d,]+\.\d{{2}})\s+([\d,]+\.\d{{2}})\s*$", re.I)


def _glorious_rows(lines: list[str]) -> list[dict]:
    """A Zoho invoice: "1 NB10W-TW01B-V1 85389000 Omron 9 18,500.00 1,66,500.00", then the SKU line."""
    rows = []
    for line in _table_lines(lines):
        if re.search(r"\bsku\b", line, re.I):
            continue
        tail = _ZOHO_TAIL.search(line)
        number = re.match(ROW_NUMBER, line)
        if not tail or not number or number.end() > tail.start():
            continue
        words = _words(line[number.end() : tail.start()].strip())
        hsn = next((i for i, w in enumerate(words) if _is_hsn(w)), -1)
        item = words if hsn < 0 else words[:hsn]
        brand = [] if hsn < 0 else words[hsn + 1 :]
        code = next((w for w in item if is_code(w)), "")
        description = " ".join([*(w for w in item if w != code), *brand])
        rows.append(_line(code, description, round_qty(_num(tail[1])), normalise_unit(tail[2]) if tail[2] else UNIT_WORD, number[1]))
    return rows


GLORIOUS = SupplierRule(
    name="Glorious Electronics",
    marks=(re.compile(rf"gl{O}ri{O}us\s+electr{O}nics", re.I), re.compile(rf"(?<![A-Z0-9])GE{SLASH}\d{{2}}\s*-\s*\d{{2}}{SLASH}\d{{4}}", re.I)),
    number=_year_number("GE"),
    date=lambda lines, number: _date_after_label(lines, re.compile(r"\binvoice\s+date\b", re.I)),
    rows=_glorious_rows,
)

# -------------------------------------------------------------------- DICS

_DICS_FIGURES = re.compile(rf"(?:^|\s)(\S{{6,9}})\s+\d{{1,2}}\.\d{{2}}\s+(\d[\d,]*(?:\.\d+)?)\s*({UNIT})?\b", re.I)
_DICS_QUANTITY = re.compile(rf"(?:^|\s)(\S{{6,9}})\s+(\d[\d,]*\.\d{{2}})\s*(?:({UNIT})|n\w{{0,2}})\b", re.I)
"""In a photo the GST % can come back on another line, and "Nos" as a single N: "85044029 1.00N"."""


def _dics_number(text: str) -> str:
    """A plain serial under "Invoice No." with the date beside it; "LL/2026-27/..." beside it is our own order."""
    lines = text.split("\n")
    at = next((i for i, l in enumerate(lines) if re.search(r"\binv[o0]ice\s*n[o0]\b", l, re.I)), -1)
    if at < 0:
        return ""
    for line in lines[at : at + 4]:
        m = re.search(r"(?<![\d/A-Z-])(\d{6,12})\s+\d{1,2}[/-]\d{1,2}[/-]\d{2,4}", line)
        if m:
            return m[1]
    return ""


def _dics_rows(lines: list[str]) -> list[dict]:
    """The code on one line, then HSN, GST %, quantity and unit, then the description."""
    table = _table_lines(lines)
    rows = []
    for i, line in enumerate(table):
        start = re.match(ROW_NUMBER + r"([A-Z0-9][A-Z0-9\-/.]*[A-Z0-9])(.*)$", line, re.I)
        if not start:
            continue
        # The figures are on the row line in a photo, and on the line below in the PDF.
        figures = _DICS_FIGURES.search(start[3]) or _DICS_QUANTITY.search(start[3]) or _DICS_FIGURES.search(table[i + 1] if i + 1 < len(table) else "")
        # With its HSN code and quantity read it is a row, even when the code itself couldn't be read.
        code = start[2] if is_code(start[2]) else ""
        if not code and not (figures and _is_hsn(figures[1])):
            continue
        after = next(
            (l for l in table[i + 1 : i + 4] if re.search(r"[A-Za-z]{4}", l) and not _DICS_FIGURES.search(l) and not re.match(r"^\W*\d{1,3}\s", l)),
            None,
        )
        rows.append(
            _line(
                code,
                re.sub(r"\s{3,}.*$", "", after.strip()) if after else "",
                round_qty(_num(figures[2])) if figures else None,
                normalise_unit(figures[3]) if figures and figures[3] else UNIT_WORD,
                start[1],
            )
        )
    return rows


DICS = SupplierRule(
    name="Digital Instruments & Control Systems",
    marks=(re.compile(rf"digital\s+instruments\s*(?:&|and)\s*c{O}ntr{O}l", re.I), re.compile(rf"dicsgl{O}bal", re.I)),
    number=_dics_number,
    date=_date_beside,
    rows=_dics_rows,
)

SUPPLIER_RULES: tuple[SupplierRule, ...] = (AUTONICS, OMRON, AVINYA, GLORIOUS, DICS)


def rule_for(text: str) -> SupplierRule | None:
    """
    The rule for the supplier who sent this invoice. Another supplier's name can appear further down
    (a brand in a row, a maker in a description), so the mark printed first wins.
    """
    best: tuple[SupplierRule, int] | None = None
    for rule in SUPPLIER_RULES:
        for mark in rule.marks:
            m = mark.search(text)
            if m and (best is None or m.start() < best[1]):
                best = (rule, m.start())
    return best[0] if best else None
