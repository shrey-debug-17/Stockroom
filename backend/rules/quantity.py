"""Quantities, and the units they're printed in."""

import sys
from typing import Literal

from .js import js_round


def round_qty(value: float) -> float:
    """Quantities carry at most three decimals (metres, kilograms); this also removes float noise."""
    if type(value) is int:
        return value
    rounded = js_round((value + sys.float_info.epsilon) * 1000) / 1000
    return int(rounded) if rounded == int(rounded) else rounded


UNIT = "units"
"""Products are always counted in this unit, on invoices and on receipts."""

_UNIT_WORDS = {
    "unit": "units", "units": "units", "unis": "units", "unlts": "units", "un1ts": "units",
    "ea": "units", "each": "units", "no": "units", "nos": "units", "n0s": "units",
    "pc": "units", "pcs": "units", "pce": "units", "piece": "units", "pieces": "units",
    "set": "sets", "sets": "sets", "pair": "pairs", "pairs": "pairs", "prs": "pairs",
    "box": "boxes", "boxes": "boxes", "bx": "boxes", "pkt": "packets", "pkts": "packets", "packet": "packets", "packets": "packets",
    "roll": "rolls", "rolls": "rolls", "coil": "coils", "coils": "coils",
    "m": "m", "mtr": "m", "mtrs": "m", "meter": "m", "meters": "m", "metre": "m", "metres": "m",
    "kg": "kg", "kgs": "kg", "kilogram": "kg", "kilograms": "kg",
    "g": "g", "gm": "g", "gms": "g", "l": "l", "ltr": "l", "ltrs": "l", "litre": "l", "litres": "l",
}


def normalise_unit(raw: str) -> str:
    """
    Reads a printed unit. EA, Nos, Pcs and Units all mean single units. Anything else, such as
    "Box", keeps its own name so it is never mistaken for a number of units.
    """
    word = raw.strip().lower().rstrip(".")
    return _UNIT_WORDS.get(word, word)


COUNT_UNIT_PATTERN = (
    "units?|unis|unlts|un1ts|each|ea|n[o0]s|pcs|pce?|pieces?|sets?|pairs?|prs|box(?:es)?|bx|pkts?|packets?|rolls?|coils?|mtrs?|met(?:er|re)s?|kgs?"
)
"""Spellings that OCR text may contain, longest first so `units` wins over `unit`."""

PerBoxSource = Literal["printed", "assumed", "entered"]


def suggest_total(units_per_box: float, boxes: float) -> float:
    """Suggested total: units in one box times the number of boxes."""
    return round_qty(units_per_box * boxes)


def quantity_from_label(printed: dict | None, boxes: int = 1) -> dict:
    """
    {unitsPerBox, perBoxSource, boxes, total}. With no readable quantity in units on the label, one
    unit per box is assumed and marked ("assumed" must always be shown to the receiver). A quantity
    printed in something else ("5 SETS") is not converted, because that is a guess.
    """
    in_units = printed is not None and (printed["unit"] is None or normalise_unit(printed["unit"]) == UNIT)
    units_per_box = printed["quantity"] if in_units else 1
    return {"unitsPerBox": units_per_box, "perBoxSource": "printed" if in_units else "assumed", "boxes": boxes, "total": suggest_total(units_per_box, boxes)}
