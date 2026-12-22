"""
Every call the TypeScript version's tests made to the rules, with what it answered, replayed
against the Python rules. Recorded once when the server moved to Python; the inputs are the
tests' made-up invoices, labels and registers. tests/unit/sameAsServer.test.ts replays the same
files against the phone's TypeScript copies, so the phone and the server never disagree.
"""

import json
from datetime import datetime, timezone
from pathlib import Path

import pytest

from backend.rules.challan_sheet import parse_register, status_kind
from backend.rules.dates import format_day
from backend.rules.invoice_check import check_invoice
from backend.rules.invoice_parser import parse_invoice
from backend.rules.js import re
from backend.rules.label_parser import parse_label
from backend.rules.quantity import normalise_unit, round_qty, suggest_total
from backend.rules.reconcile import codes_of, compare_line, group_lines, line_for_label, loose_code, stock_identity
from backend.rules.supplier import monogram

GOLDEN = Path(__file__).parent / "golden"
_ISO_TIME = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")


def _cells(value):
    """Dates in a sheet were Date objects; JSON kept them as ISO text."""
    if isinstance(value, str) and _ISO_TIME.match(value):
        return datetime.strptime(value, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc)
    if isinstance(value, list):
        return [_cells(v) for v in value]
    if isinstance(value, dict):
        return {k: _cells(v) for k, v in value.items()}
    return value


def _invoice_as_recorded(text):
    """Everything a reading had when these were recorded. The invoice's own total came later, see test_photo_rows.py."""
    found = parse_invoice(text)
    found.pop("total")
    return found


FUNCTIONS = {
    "parseInvoice": _invoice_as_recorded,
    "checkInvoice": lambda text: check_invoice(text),
    "parseLabel": lambda text: parse_label(text),
    "parseRegister": lambda rows: parse_register(_cells(rows)),
    "statusKind": lambda status, *_: status_kind(status),  # recorded from `.map(statusKind)`
    "stockIdentity": lambda label, line: stock_identity(label, line),
    "lineForLabel": lambda groups, code, text: line_for_label(groups, code, text),
    "codesOf": lambda a, b, c: codes_of(a, b, c),
    # The phone shows these as the receiver types, so it keeps its own TypeScript copies
    # (client/src/rules). These cases hold both languages to the same answers.
    "looseCode": loose_code,
    "compareLine": compare_line,
    "groupLines": group_lines,
    "suggestTotal": suggest_total,
    "roundQty": round_qty,
    "formatDay": format_day,
    "monogram": monogram,
    "normaliseUnit": normalise_unit,
}

CASES = [
    pytest.param(name, case, id=f"{name}-{i}")
    for name in FUNCTIONS
    for i, case in enumerate(json.loads(line) for line in (GOLDEN / f"{name}.jsonl").read_text().splitlines() if line.strip())
]


@pytest.mark.parametrize("name,case", CASES)
def test_same_answer_as_before(name, case):
    assert FUNCTIONS[name](*case["args"]) == case["result"]
