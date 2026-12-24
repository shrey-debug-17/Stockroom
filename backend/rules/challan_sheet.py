"""
Reads the challan register finance keeps in Excel: one row per product sent out, with the
challan's date, number, company and status repeated (or left blank) on each of its rows.

Quirks it handles, all seen in the real register:
- Columns are found by their headings, so their order and spelling ("MODAL NO") don't matter.
- A row with no quantity belongs with the row above it: a merged or left-out cell. When those
  rows are the same model, they are one line with several serial numbers.
- When one quantity covers different models, the lot column's counts ("19825M,6") split it.
  If they don't, the quantity is left unclear for a person to fix in the sheet.
- The part number in brackets after a model ("TT-IMRB-08024D1S-C (011709082)") is shown but
  not used to match products.
"""

from datetime import date, datetime, timedelta
from typing import Literal

from .dates import is_iso_date
from .js import js_round, re
from .reconcile import loose_code

Cell = str | int | float | datetime | date | None

StatusKind = Literal["billed", "trial", "returned", "used", "other", "none"]
"""
"trial": the goods went out for a customer to try, on loan or to come back ("for trial", "will get
back"), so they still count in stock until the register says otherwise. "Returnable" is not one:
it means a sale that can come back if faulty.
"""

_HEADINGS = {
    "date": re.compile(r"^(date|dt)\b", re.I),
    "number": re.compile(r"challan", re.I),
    "company": re.compile(r"company|party|customer|consignee|client", re.I),
    "model": re.compile(r"mod[ae]l|particular|item|product|description", re.I),
    "lot": re.compile(r"\blot\b|s\s*/\s*n|serial", re.I),
    "qty": re.compile(r"^\s*(qty|quantity|nos)\b", re.I),
    "status": re.compile(r"status|remark", re.I),
    "sales": re.compile(r"sales|team|person|executive", re.I),
}


MAX_TEXT = 300
"""No name or remark in the register is longer. A cell pasted into by mistake can hold a whole page."""
MAX_QTY = 10_000_000


def _clean(value: str) -> str:
    return re.sub(r"[\s\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+", " ", value).strip()


def cell_text(cell: Cell) -> str:
    if cell is None:
        return ""
    if isinstance(cell, datetime):
        return cell.date().isoformat()
    if isinstance(cell, date):
        return cell.isoformat()
    if isinstance(cell, bool):
        return "true" if cell else "false"
    if isinstance(cell, float) and cell.is_integer():
        return str(int(cell))
    return _clean(str(cell))


def sheet_date(cell: Cell) -> str | None:
    """A date from a real date cell, an Excel day number, or text like 02-04-2026, 2/4/26 or 02.04.2026."""
    if isinstance(cell, date):  # a datetime is a date too
        day = (cell.date() if isinstance(cell, datetime) else cell).isoformat()
        return day if is_iso_date(day) else None  # a year typed as 0226 or 2206
    if isinstance(cell, (int, float)) and not isinstance(cell, bool):
        if cell < 20000 or cell > 80000:
            return None
        return (date(1899, 12, 30) + timedelta(days=js_round(cell))).isoformat()
    text = cell_text(cell)
    iso = re.match(r"^(\d{4})-(\d{2})-(\d{2})", text)
    if iso:
        value = f"{iso[1]}-{iso[2]}-{iso[3]}"
        return value if is_iso_date(value) else None
    dmy = re.match(r"^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$", text)
    if not dmy:
        return None
    year = f"20{dmy[3]}" if len(dmy[3]) == 2 else dmy[3]
    value = f"{year}-{dmy[2].zfill(2)}-{dmy[1].zfill(2)}"
    return value if is_iso_date(value) else None


def _whole(n: float) -> float:
    return int(n) if float(n).is_integer() else n


def _sheet_qty(cell: Cell) -> float | None:
    if isinstance(cell, (int, float)) and not isinstance(cell, bool):
        n = cell
    else:
        match = re.match(r"^\s*(\d{1,12}(?:,\d{2,3})*(?:\.\d+)?)", cell_text(cell))
        n = float(match[1].replace(",", "")) if match else 0
    return _whole(round(n, 3)) if 0.0005 <= n <= MAX_QTY else None


def lots_of(text: str) -> list[dict]:
    """Lots and serial numbers in one cell, with a count where one is written ("30725H,4 / 21725H,1")."""
    out = []
    for part in (p.strip() for p in re.split(r"\s*/+\s*", text)):
        if not part:
            continue
        counted = re.match(r"^(.*?)\s*[,:]\s*(\d{1,4})$", part)
        out.append({"lot": counted[1], "qty": int(counted[2])} if counted and counted[1] else {"lot": part, "qty": None})
    return out


def model_key(model: str) -> str:
    """The model folded for matching stock, leaving out a part number in brackets after it."""
    # A name with no Latin letter or digit in it is known by the name itself.
    return loose_code(re.sub(r"\([^)]*\)", " ", model)) or loose_code(model) or "".join(model.upper().split())[:100]


_TRIAL = re.compile(
    r"\btri[ae]l\b|\btrail\b|will\s+get\s+(it\s+)?back|get\s+(it\s+)?back|come\s+back|\bdemo\b|\btesting\b|\bfor\s+test\b|\bon\s+loan\b|\bloan\b|will\s+return|to\s+be\s+returned|\bsample\b|\b\d+\s*(nos?|pcs?|units?)?\s+(is|are)\s+(in|at|with)\s+\w|\b(lying|kept|placed)\s+(in|at|with)\b",
    re.I,
)


def status_kind(status: str) -> StatusKind:
    if not status:
        return "none"
    # Billed wins: a trial that was later billed has gone for good.
    if re.search(r"bill\s*(done|ed)|billed|invoice", status, re.I):
        return "billed"
    if _TRIAL.search(status):
        return "trial"
    if re.search(r"return(?!able)|\brts\b|\b(?:came|come|got|received|recd|rcvd|taken)\s+(?:it\s+)?back\b|\bback\s+(?:received|recd|rcvd|in\s+stock)\b", status, re.I):
        return "returned"
    if re.search(r"\bbom\b|panel", status, re.I):
        return "used"
    return "other"


def _own_remarks(groups: list[list[dict]]) -> list[str]:
    """The remark written beside each quantity of a challan."""
    return [next((r["own"] for r in group if r["own"]), "") for group in groups]


def _on_every_row(challans: list[list[list[dict]]]) -> bool:
    """
    Whether this sheet repeats the remark on each row of a challan, or only writes it on the first.
    It decides what an empty remark under a written one means: nothing was written about those
    goods, or the same as above.
    """
    return any(len(own) > 1 and all(own) for own in map(_own_remarks, challans))


def parse_register(rows: list[dict]) -> dict:
    """
    `rows` are the sheet's rows in order: {n, cells}. Returns {challans, problems}, where each
    challan is {number, date, company, status, statusKind, salesPerson, lines} and each line
    {key, model, qty, serials, rows, note}. On a challan whose rows have different remarks (some
    returned, some billed), each line also has said: [{remark, qty}].
    """
    problems: list[str] = []
    header_at = next(
        (
            i
            for i, r in enumerate(rows[:20])
            if any(_HEADINGS["number"].search(cell_text(c)) for c in r["cells"]) and any(_HEADINGS["qty"].search(cell_text(c)) for c in r["cells"])
        ),
        -1,
    )
    if header_at < 0:
        return {"challans": [], "problems": ["No heading row was found. The sheet needs columns named like CHALLAN NO, DATE, MODEL NO and QTY."]}
    header = [cell_text(c) for c in rows[header_at]["cells"]]
    # Each heading is used once, the most telling first, so "CHALLAN DATE" can't be taken for the number.
    col: dict[str, int] = {}
    used: set[int] = set()

    def pick(test) -> int:
        return next((i for i, h in enumerate(header) if i not in used and test(h)), -1)

    for name in ("qty", "number", "date", "model", "lot", "company", "status", "sales"):
        if name == "number":
            col[name] = pick(lambda h: _HEADINGS["number"].search(h) and not re.search(r"date", h, re.I))
            if col[name] < 0:
                col[name] = pick(lambda h: _HEADINGS["number"].search(h))
        else:
            col[name] = pick(lambda h, name=name: _HEADINGS[name].search(h))
        if col[name] >= 0:
            used.add(col[name])
    missing = [c for c in ("date", "number", "model", "qty") if col[c] < 0]
    if missing:
        names = {"date": "DATE", "number": "CHALLAN NO", "model": "MODEL NO", "qty": "QTY"}
        return {"challans": [], "problems": [f"The sheet has no {', '.join(names[m] for m in missing)} column."]}

    def at(cells: list, column: str) -> Cell:
        i = col[column]
        return cells[i] if i >= 0 and i < len(cells) else None

    challans: dict[str, dict] = {}
    last = {"number": "", "date": "", "company": "", "status": "", "sales": "", "rawDate": None}
    for r in rows[header_at + 1 :]:
        n, cells = r["n"], r["cells"]
        model = cell_text(at(cells, "model"))[:150]
        qty = _sheet_qty(at(cells, "qty"))
        number = cell_text(at(cells, "number"))[:60]
        if not model and qty is None and not number:
            continue
        # Blank cells under a challan's first row belong to that challan.
        raw_date = at(cells, "date")
        fresh = number != "" and number != last["number"]
        head = {
            "number": number or last["number"],
            "date": (sheet_date(raw_date) or "") if cell_text(raw_date) else ("" if fresh else last["date"]),
            "company": cell_text(at(cells, "company"))[:MAX_TEXT] or ("" if fresh else last["company"]),
            "status": cell_text(at(cells, "status"))[:MAX_TEXT] or ("" if fresh else last["status"]),
            "sales": cell_text(at(cells, "sales"))[:MAX_TEXT] or ("" if fresh else last["sales"]),
            "rawDate": raw_date if cell_text(raw_date) else last["rawDate"],
        }
        last = head
        if not head["number"]:
            problems.append(f"Row {n}: no challan number.")
            continue
        if not head["date"]:
            problems.append(f'Row {n} (challan {head["number"]}): the date "{cell_text(head["rawDate"])[:40]}" couldn\'t be read. Write it like 02-04-2026.')
            continue
        if not model:
            problems.append(f"Row {n} (challan {head['number']}): the model is empty.")
            continue
        key = f"{head['number'].upper()}|{head['date']}"
        challan = challans.get(key)
        if challan is None:
            challan = {
                "number": head["number"],
                "date": head["date"],
                "company": head["company"],
                "status": head["status"],
                "statusKind": status_kind(head["status"]),
                "salesPerson": head["sales"],
                "lines": [],
                "_groups": [],
            }
            challans[key] = challan
        row = {"n": n, "model": model, "key": model_key(model), "lots": lots_of(cell_text(at(cells, "lot"))[:2000]), "qty": qty, "own": cell_text(at(cells, "status"))[:MAX_TEXT]}
        groups = challan["_groups"]
        if qty is None and groups:
            groups[-1].append(row)
        else:
            groups.append([row])

    result = []
    on_every_row = _on_every_row([c["_groups"] for c in challans.values()])
    for challan in challans.values():
        lines: dict[str, dict] = {}
        groups = challan.pop("_groups")
        remarks = _own_remarks(groups)
        if remarks[0] and not any(remarks[1:]) and not on_every_row:
            remarks = [remarks[0]] * len(remarks)
        differ = len(set(remarks)) > 1

        def add(row: dict, qty: float | None, note: str) -> None:
            line = lines.get(row["key"])
            serials = [l["lot"] for l in row["lots"]]
            if line is None:
                line = lines[row["key"]] = {"key": row["key"], "model": row["model"], "qty": qty, "serials": serials, "rows": [row["n"]], "note": note}
                if differ:
                    line["said"] = []
            else:
                line["qty"] = None if line["qty"] is None or qty is None else _whole(line["qty"] + qty)
                line["serials"] = list(dict.fromkeys([*line["serials"], *serials]))
                line["rows"].append(row["n"])
                line["note"] = " ".join(x for x in (line["note"], note) if x)
            if differ and qty != 0:
                same = next((s for s in line["said"] if s["remark"] == remark), None)
                if same is None:
                    line["said"].append({"remark": remark, "qty": qty})
                else:
                    same["qty"] = None if same["qty"] is None or qty is None else _whole(same["qty"] + qty)

        for group, remark in zip(groups, remarks):
            qty = group[0]["qty"]
            models = list(dict.fromkeys(r["key"] for r in group))
            if len(models) == 1:
                add(group[0], qty, "No quantity is written for this model." if qty is None else "")
                for row in group[1:]:
                    add(row, 0, "")
                continue
            # One quantity for several models: split it by the counts in the lot column, if they add up.
            counts = [sum(l["qty"] for l in r["lots"]) if r["lots"] and all(l["qty"] is not None for l in r["lots"]) else None for r in group]
            if qty is not None and all(c is not None for c in counts) and sum(counts) == qty:  # type: ignore[arg-type]
                for row, count in zip(group, counts):
                    add(row, count, "")
                continue
            names = ", ".join(dict.fromkeys(r["model"] for r in group))
            note = "No quantity is written for this model." if qty is None else f"One quantity ({qty}) is written for {names}. Write each model's quantity in the sheet."
            for row in group:
                add(row, None, note)
        result.append({**challan, "lines": list(lines.values())})
    return {"challans": result, "problems": problems}


def parse_csv(text: str) -> list[list[str]]:
    """Rows of a CSV file. Handles quoted cells with commas, quotes and line breaks."""
    rows: list[list[str]] = []
    row: list[str] = []
    cell = ""
    quoted = False
    body = text[1:] if text.startswith("\ufeff") else text
    i = 0
    while i < len(body):
        ch = body[i]
        if quoted:
            if ch == '"' and body[i + 1 : i + 2] == '"':
                cell += '"'
                i += 1
            elif ch == '"':
                quoted = False
            else:
                cell += ch
        elif ch == '"':
            quoted = True
        elif ch == ",":
            row.append(cell)
            cell = ""
        elif ch in "\n\r":
            if ch == "\r" and body[i + 1 : i + 2] == "\n":
                i += 1
            row.append(cell)
            rows.append(row)
            row, cell = [], ""
        else:
            cell += ch
        i += 1
    if cell or row:
        row.append(cell)
        rows.append(row)
    return rows
