"""
Runs one rule on JSON from standard input and prints the answer as JSON, to try a rule by hand
or from another language's tests:

    echo '[{"full": "Invoice No. INV-1 ..."}]' | python -m backend.rules parseInvoice
"""

import json
import sys

from .challan_sheet import parse_register
from .invoice_check import check_invoice
from .invoice_parser import parse_invoice
from .label_parser import parse_label

RULES = {
    "parseInvoice": parse_invoice,
    "checkInvoice": check_invoice,
    "parseLabel": parse_label,
    "parseRegister": parse_register,
}


def main() -> None:
    if len(sys.argv) != 2 or sys.argv[1] not in RULES:
        sys.exit(f"Usage: python -m backend.rules {{{','.join(RULES)}}} < arguments.json")
    args = json.load(sys.stdin)
    json.dump(RULES[sys.argv[1]](*args), sys.stdout, default=str)


if __name__ == "__main__":
    main()
