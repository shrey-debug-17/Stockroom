"""
Where the goods of a challan are: still in the store, out with the customer, back again, or sold.
Everything is worked out from what is recorded (the register, the packing, returns and bills), so
the same records always give the same answer and an entry sent twice changes nothing.
"""

from difflib import SequenceMatcher
from typing import Literal, NamedTuple

from .js import re
from .quantity import round_qty
from .remark import slip
from .supplier import supplier_key

State = Literal["to-pack", "out", "part-returned", "part-sold", "bill", "returned", "sold", "unclear"]
"""
"to-pack" is still in the store. "out", "part-returned" and "part-sold" are with the customer.
"bill" is with the customer too: the register says it's billed, and the bill isn't uploaded yet.
"returned", "sold": closed.
"""
OPEN: tuple[State, ...] = ("out", "part-returned", "part-sold", "bill")


class Goods(NamedTuple):
    """One product on a challan, in units. sent = back + sold + used + out."""

    sent: float
    back: float
    sold: float
    used: float
    """Left for good without being on trial, such as goods used in a panel."""
    out: float
    again: float
    """The part of `back` that only the register tells of."""
    to_bill: float
    """The part of `out` that the register says is billed."""


def goods_of(sent: float, came_back: float, sold: float, said: dict[str, float]) -> Goods:
    """
    `sent` left the store. `came_back` was counted in by people here, `sold` stands on uploaded
    bills, and `said` is how the register divides the quantity: {"rts": 4, "bill": 6}. What people
    recorded comes first, so a return written down here and again in the register counts once.
    """
    known = round_qty(came_back + sold)
    # What came back or was sold must have left, whatever the register's quantity was changed to.
    sent = max(sent, known)
    used = min(said.get("other", 0), sent - known)
    again = min(max(said.get("rts", 0) - came_back, 0), sent - known - used)
    back = round_qty(came_back + again)
    out = round_qty(sent - back - sold - used)
    return Goods(round_qty(sent), back, round_qty(sold), round_qty(used), out, round_qty(again), round_qty(min(out, max(said.get("bill", 0) - sold, 0))))


def add_up(lines: list[Goods]) -> dict[str, float]:
    """The units of a challan that are, or were, on trial."""
    return {
        "sent": round_qty(sum(g.sent - g.used for g in lines)),
        "back": round_qty(sum(g.back for g in lines)),
        "sold": round_qty(sum(g.sold for g in lines)),
        "out": round_qty(sum(g.out for g in lines)),
        "toBill": round_qty(sum(g.to_bill for g in lines)),
    }


def state_of(gone: bool, total: dict[str, float], unclear: int) -> State:
    if not gone:
        return "to-pack"
    if total["toBill"] > 0:
        return "bill"
    if total["out"] > 0:
        return "part-sold" if total["sold"] > 0 else "part-returned" if total["back"] > 0 else "out"
    if total["sold"] > 0:
        return "sold"
    return "returned" if total["back"] > 0 or not unclear else "unclear"


_LEGAL = frozenset("PVT PRIVATE LTD LIMITED LLP CO COMPANY INC CORP CORPORATION THE AND M S".split())


def same_company(a: str, b: str) -> bool:
    """Whether two spellings are likely one customer: "SUNRISE TECH" and "Sunrise Technologies Pvt. Ltd."."""

    def words(name: str) -> list[str]:
        return [w for w in re.findall(r"[^\W_]+", re.sub(r"\(.*?\)", " ", name.upper())) if w not in _LEGAL]

    one, two = sorted((words(a), words(b)), key=len)
    if not one or supplier_key(a) == supplier_key(b):
        return bool(one)
    if SequenceMatcher(None, "".join(one), "".join(two), autojunk=False).ratio() >= 0.88:
        return True
    # Cut short word by word: "LOTUS ENG" for "LOTUS ENGINEERING AND CONSULTANCY".
    return all((len(w) >= 3 and v.startswith(w)) or (len(v) >= 3 and w.startswith(v)) or (len(w) >= 5 and slip(w, v) <= 1) for w, v in zip(one, two))
