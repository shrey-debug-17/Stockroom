"""Reads a photographed carton or product label into editable suggestions."""

from typing import Callable

from .dates import find_dates
from .js import bounded, re
from .quantity import normalise_unit
from .reconcile import loose_code

_UNIT = r"units?|ea(?:ch)?|n[o0]s|pcs|pce?|pieces?|sets?|pairs?|rolls?|mtrs?|kgs?"
_VALUE = r"[:.#\-\s]*"

# "Type" in small print comes back as "Tyee" or "Tvpe".
# A code can be a short prefix and a number with a space between, as on importer stickers
# ("Code : E2B 2076A").
_CODE_LABEL = re.compile(
    rf"\b(?:model|t[yv][pe]e|part|item|product|cat(?:alogue|alog)?|order|art(?:icle)?|material|p/n|sku|code)\b\.?\s*(?:n[o0]|number|code|name)?\b{_VALUE}((?:[A-Z0-9]{{2,3}} (?=\d))?[A-Z0-9][A-Z0-9\-/.+]*[A-Z0-9])",
    re.I,
)
_BATCH_LABEL = re.compile(rf"\b(?:batch|lot|b\.?\s?n[o0])\b\.?\s*(?:n[o0]|number|code)?\b{_VALUE}([A-Z0-9][A-Z0-9\-/]*[A-Z0-9])", re.I)
# "Name of the product : PROXIMITY SENSOR", printed on importer stickers. A photo often loses
# the start of the line, so "the product :" is enough.
_PRODUCT_NAME_LABEL = re.compile(r"\b(?:name\s+of\s+(?:the\s+)?)?(?:product|goods|commodity)(?:\s+name)?\s*[:\-]\s*(.{3,})$", re.I)
# Not "Name and address of importer", which every importer sticker carries.
_NAME_LABEL = re.compile(r"\b(?:description|desc|name(?!\s+(?:and|&)\s+address))\b[:.\-\s]*(.{3,})$", re.I)
_MAKER_LABEL = re.compile(r"\b(?:mfg\.?\s*by|manufactured\s*by|manufacturer|maker|brand|make)\b[:.\-\s]*(.{2,})$", re.I)
_QTY_LABEL = re.compile(rf"\b(?:q'?\s?ty|quantity|contents?|pack(?:ing)?\s*(?:qty|size)?|net\s*qty)\b{_VALUE}(\d{{1,6}}(?:\.\d+)?)\s*({_UNIT})?\b", re.I)
_QTY_UNIT = re.compile(rf"(?<![\w.\-/])(\d{{1,6}}(?:\.\d+)?)\s*({_UNIT})\b", re.I)
_TOKEN = re.compile(r"[A-Z0-9][A-Z0-9\-/.+]*[A-Z0-9]", re.I)
_CERTIFICATE = re.compile(r"\b(?:msip|kcc?)\b|-000\d{2}$", re.I)
"""Radio certificates printed on cartons, "MSIP-REM-OMR-NX-00062", often broken over two lines."""

_ADDRESS = re.compile(
    r"\b(?:plot|sector|floor|block|tower|road|street|nagar|estate|complex|industrial|vihar|district|importer|packer|marketed|address|consumer|complaints?|grievance|telephone|phone|email)\b|\bn[o0]\.?\s*\d",
    re.I,
)
"""Address lines on importer and maker stickers, which are never a product name."""


def _is_code(token: str) -> bool:
    return (
        len(token) >= 4
        and re.search(r"[A-Z]", token, re.I) is not None
        and re.search(r"\d", token) is not None
        and not find_dates(token)
        and not _CERTIFICATE.search(token)
        and not re.match(r"^\d+(?:\.\d+)?(?:v|vdc|vac|a|ma|w|hz|mm|cm|m|kg|g|ml|ea|pcs|nos|units?)$", token, re.I)
    )


def _most_common(values: list[str], key: Callable[[str], str]) -> str | None:
    """The value seen most often, compared by `key`; the first one seen wins a tie."""
    counts: dict[str, int] = {}
    for v in values:
        counts[key(v)] = counts.get(key(v), 0) + 1
    best: str | None = None
    for v in values:
        if best is None or counts[key(v)] > counts[key(best)]:
            best = v
    return best


def _trim_ends(value: str) -> str:
    return re.sub(r"^[^A-Za-z0-9(]+|[^A-Za-z0-9).]+$", "", value)


def _without_repeat(name: str) -> str:
    """"PROXIMITY SENSOR(PROXIMITY SENSOR)", as some stickers print a name, becomes one name."""
    m = re.match(r"^(.+?)\s*\(\s*\1\s*\)$", name, re.I)
    return m[1] if m else name


def parse_label(text: str) -> dict:
    """{productCode, productName, manufacturer, batchCode, printed: {quantity, unit} | None}"""
    text = re.sub(r"[‐‑‒–—]", "-", bounded(text))
    # A hyphen in a code comes back as "=" or "=-" when the print is small: "NX=-TC2405".
    text = re.sub(r"(?<=[A-Z0-9])(?:-?=+-?)(?=[A-Z0-9])", "-", text, flags=re.I)
    lines = [l for l in (re.sub(r"\s+", " ", l).strip() for l in re.split(r"\r?\n", text)) if re.search(r"[A-Za-z0-9]{2}", l)]

    def first(pattern: "re.Pattern[str]"):
        return next((m for m in (pattern.search(l) for l in lines) if m), None)

    def group1(pattern: "re.Pattern[str]", line: str) -> str:
        m = pattern.search(line)
        return m[1] if m else ""

    batch_code = next((v for v in (group1(_BATCH_LABEL, l) for l in lines) if re.search(r"\d", v)), "")

    # A sticker can carry the seller's item code and the maker's model number. The model number,
    # usually hyphenated, is the one invoices from any seller share.
    labelled = [t for t in (group1(_CODE_LABEL, l) for l in lines) if re.search(r"\d", t) and len(t) >= 3 and t != batch_code]
    labelled_code = next((t for t in labelled if "-" in t), labelled[0] if labelled else None)
    loose_codes = [t for l in lines if not _BATCH_LABEL.search(l) for t in _TOKEN.findall(l) if _is_code(t) and t != batch_code]
    # A hyphenated token is more likely to be the model number than a plain serial. A photo of a
    # stack shows the same label many times, so the reading that agrees with most of them wins.
    hyphenated = [t for t in loose_codes if "-" in t]
    product_code = labelled_code or _most_common(hyphenated or loose_codes, loose_code) or ""

    qty = first(_QTY_LABEL) or first(_QTY_UNIT)
    quantity = float(qty[1]) if qty else 0
    if quantity == int(quantity):
        quantity = int(quantity)

    maker = first(_MAKER_LABEL)
    manufacturer = _trim_ends(maker[1] if maker else "")

    def named(pattern: "re.Pattern[str]") -> str:
        values = [_trim_ends(m[1]) for l in lines if (m := pattern.search(l))]
        return _most_common(values, str.upper) or ""

    product_name = _without_repeat(_trim_ends(named(_PRODUCT_NAME_LABEL) or named(_NAME_LABEL))) or _trim_ends(
        next(
            (
                l
                for l in lines
                if re.search(r"[A-Za-z]{3,}.*[\s-][A-Za-z(]{2,}", l)
                and not re.search(r"\d{3,}|:|@|www|\bmade in\b|\b(?:qty|quantity|batch|lot|model|mfg|date|barcode|limited|ltd)\b", l, re.I)
                and not _ADDRESS.search(l)
                and not (product_code and product_code in l)
            ),
            "",
        )
    )
    return {
        "productCode": product_code.upper(),
        "productName": product_name,
        "manufacturer": manufacturer,
        "batchCode": batch_code,
        "printed": {"quantity": quantity, "unit": normalise_unit(qty[2]) if qty[2] else None} if quantity > 0 else None,
    }
