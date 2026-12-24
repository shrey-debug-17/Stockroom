"""
What a challan's remark says became of its goods. Finance types the register's STATUS column by
hand, so one thing is written many ways and with slips ("BIL DONE", "MATERIAL RETRUN", "FOR TRAIL").

A challan is one of three things:
  "trial": the goods went out for a customer to try;
  "rts":   they came back to the store (return to store);
  "bill":  the customer has bought them (bill done).

Stock moves by this answer, so it is only given when the remark is plain. Otherwise `kind` is None,
and the person who uploaded the register is asked, with `why` it isn't plain and `hint`, what it
looks most like. "other" is only ever a hint: a person has to say what happened to such goods.
"""

import unicodedata
from functools import lru_cache
from typing import Callable, Literal, NamedTuple

from .js import re

Kind = Literal["trial", "rts", "bill", "other"]


class Said(NamedTuple):
    kind: Kind | None
    hint: Kind | None = None
    why: str = ""
    ref: str = ""
    """For a return: the challan it says the goods had left on, when that is one of ours."""


# ------------------------------------------------------------------- words

# Short words are matched by their own slips only: one letter off "BILL" is "WILL".
_SPELLINGS = {
    "BILL": "BIL BILLS BILLL BIIL BLIL BLL BI1L BILI",
    "DONE": "DON DNE DOEN D0NE DONNE DOONE DONEE",
    "INVOICE": "INV INVOICES INVOCE INOVICE INVOIC INVIOCE",
    "TRIAL": "TRAIL TRAILS TRIALS TRIL TRAI TRAL TRILA TRYAL TRIEL TRIALL TRAILL",
    "DEMO": "DEMOS DEMONSTRATION",
    "LOAN": "LOANED LOANER",
    "TESTING": "TESTNG TSETING",
    "SAMPLE": "SAMPLES SAMPEL",
    "RETURN": "RETURNS RETRUN RETUN REUTRN RETURM RTURN RETUR RETN RTN",
    "RETURNED": "RETRUNED RETRUND RETUNED RETURND RETUREND RTND",
    "RECEIVED": "RECD RCVD RECVD RECIEVED RECEIVE RECIVED REC",
    "MATERIAL": "MATRIAL MATERIEL METERIAL MATERAIL MATERIALS MTRL MAT GOODS ITEM ITEMS PRODUCT PRODUCTS",
    "COMPLETE": "COMPLETED COMPLET COMPLETE",
    "AGAINST": "AGINST AGAINS AGAINT AGST AGNST AGN AGAISNT",
    "CANCEL": "CANCELLED CANCELED CANCLE CANCELLATION",
    "PENDING": "PENDIG PANDING PENDNG",
    "PARTIAL": "PARTIALLY PARTLY PARTIAL PARTIALY",
    "CHALLAN": "CH CHALAN CHALLEN CHALLANS DC",
    "NOS": "NO PCS PC PIECE PIECES UNIT UNITS QTY SET SETS EA",
}
_WORD = {slip: word for word, slips in _SPELLINGS.items() for slip in (word, *slips.split()) if slip != "NO"}
_LONG = [w for w in ("TRIAL", "RETURN", "RETURNED", "BILLED", "INVOICE", "INVOICED", "SAMPLE", "MATERIAL", "RECEIVED", "PENDING", "PARTIAL", "AGAINST", "CANCEL", "REPLACEMENT", "COMPLETE", "CHALLAN")]
_REAL_WORDS = frozenset("TRAIN TRAINS TRAIT TREAT TIDAL RETAIN RETAIL SIMPLE BILLET FILLED PILLED TILLED BILLER VENDING SENDING BENDING LENDING ACTUAL MATERNAL TRIBAL RETIRED".split())


def slip(a: str, b: str) -> int:
    """How many typing slips apart two words are: a letter added, dropped, wrong, or two swapped."""
    rows = [list(range(len(b) + 1))]
    for i, x in enumerate(a, start=1):
        row = [i]
        for j, y in enumerate(b, start=1):
            row.append(min(rows[-1][j] + 1, row[-1] + 1, rows[-1][j - 1] + (x != y)))
            if i > 1 and j > 1 and x == b[j - 2] and a[i - 2] == y:
                row[-1] = min(row[-1], rows[-2][j - 2] + 1)
        rows.append(row)
    return rows[-1][-1]


@lru_cache(maxsize=20_000)
def _plain(word: str) -> str:
    """A word as it was meant: "RETRUN" is RETURN."""
    if word in _WORD:
        return _WORD[word]
    if len(word) < 5 or word in _REAL_WORDS or not word.isalpha():
        return word
    near = [w for w in _LONG if abs(len(w) - len(word)) <= 2 and slip(word, w) <= (2 if len(w) >= 8 else 1)]
    return near[0] if len(near) == 1 else word


def fold_remark(remark: str) -> str:
    """The same remark typed with other spacing or capitals is the same remark."""
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", remark).upper()).strip(" .,;:-_/")


def _sentence(folded: str) -> str:
    text = re.sub(r"\bR\s?[.\-/ ]\s?T\s?[.\-/ ]\s?S\b\.?", " RTS ", folded)
    text = re.sub(r"\bB\s?[./]\s?O\s?[./]\s?M\b\.?", " BOM ", text)
    text = re.sub(r"\b(BILL?|INVOICE)[\s\-_.]*(DONE|MADE)\b", r"\1 \2", text)
    return " ".join(_plain(w) for w in re.findall(r"[A-Z0-9]+|\?", text))


# -------------------------------------------------------------------- facts

_FINISHED = r"(?:DONE|MADE|COMPLETE|CREATED|GENERATED|RAISED|ISSUED|GIVEN|PREPARED|CLEAR|CLEARED|CLOSED|FINISHED)"
_BILL = re.compile(
    rf"\b(?:BILL|INVOICE|BILLING)\b(?:\s+\w+){{0,3}}?\s+{_FINISHED}\b"
    rf"|\b{_FINISHED}\s+(?:\w+\s+){{0,2}}?(?:BILL|INVOICE|BILLING)\b"
    r"|\b(?:BILLED|INVOICED|SOLD)\b"
    r"|\b(?:BILL|INVOICE)\b(?:\s+(?:NO|NOS|NUMBER|NUM|DATED|DT|DATE|ON|D))*\s+[A-Z]{0,6}\d"
)
_BACK_AGAIN = re.compile(
    r"\bRTS\b|\bRETURN(?:ED)?\b|\b(?:CAME|GOT|RECEIVED|TAKEN|BROUGHT|COLLECTED)\s+(?:\w+\s+){0,2}?BACK\b|\bBACK\s+(?:RECEIVED|IN\s+(?:STOCK|STORE)|TO\s+(?:STOCK|STORE))\b"
)
_LATER = re.compile(
    r"\b(?:WILL|SHALL|TO|MUST|SHOULD|MAY)\s+(?:BE\s+)?(?:RETURN(?:ED)?|(?:GET|COME|GIVE|GIVEN|SEND|SENT|TAKE|TAKEN)\s+(?:\w+\s+)?BACK)\b"
    r"|\bGET\s+(?:\w+\s+)?BACK\b"
)
"""Coming back, but not yet: "will get back", "to be returned"."""
_TRY = re.compile(
    r"\bTRIAL\b|\bDEMO\b|\bSAMPLE\b|\bLOAN\b|\bTESTING\b|\b(?:FOR|ON|UNDER)\s+TEST\b|\bTEST\s+(?:PURPOSE|BASIS|UNIT)\b"
    r"|\b\d+\s+(?:NOS\s+)?(?:IS|ARE)\s+(?:IN|AT|WITH)\s+\w|\b(?:LYING|KEPT|PLACED)\s+(?:IN|AT|WITH)\b"
)
_USED = re.compile(r"\bBOM\b|\bUSED?\b|\bPANEL\b|\bCONSUMED\b|\bCC\s+CLEAR\b|\bSCRAP(?:PED)?\b")

# ------------------------------------------------------------------- doubts

_NEGATED = re.compile(r"\b(?:NOT|NEVER|WITHOUT|NAHI|CANT|CANNOT|DIDNT|ISNT)\b|\bNO\s+(?:BILL|INVOICE|RETURN|RTS)\b")
_NOT_YET = re.compile(r"\b(?:PENDING|AWAIT\w*|WAITING|HOLD|PROCESS\w*|PROGRESS|YET|SOON|TOMORROW|NEEDED|REQUIRED|WILL|SHALL|SHOULD|MUST)\b|\bTO\s+BE\b|\bGOING\s+TO\b")
_TAKEN_BACK = re.compile(r"\b(?:CANCEL|WRONG|MISTAKE\w*|DUPLICATE|REVERSED?|CREDIT\s+NOTE)\b")
_IN_PART = re.compile(r"\b(?:PARTIAL|PART|HALF|SOME|BALANCE|REMAINING|REST|FEW|EXCEPT|BUT|ONLY)\b")
_SOMETHING_ELSE = re.compile(
    r"\b(?:REPLACEMENT|REPLACED?|REPAIR\w*|SERVICE|SERVICING|WARRANTY|GUARANTEE|EXCHANGED?|SWAP\w*|REJECT\w*|DEFECTIVE|FAULTY|DAMAGED?|PROFORMA|PERFORMA|PI|ESTIMATE|QUOTATION|PO)\b"
)
_HOW_IT_WENT = re.compile(r"\b(?:DONE|OVER|COMPLETE|FINISHED|SUCCESS\w*|OK|OKAY|PASS|PASSED|FAIL|FAILED|APPROVED|SATISFIED|ACCEPTED|CLEAR)\b")
_SALE = re.compile(r"\b(?:SALE|SALES)\s+RETURN")
_THEIRS = re.compile(r"\b(?:YOUR|YOURS|THEIR|THEIRS|CUSTOMER|CUSTOMERS|PARTY|PARTYS)\s+(?:OWN\s+)?MATERIAL\b|\bGATE\s*PASS\b|\bGP\s+(?:NO|NOS)\b")
_GOES_TO = re.compile(r"\b(?:RETURN(?:ED)?|RTS|BACK)\s+TO\s+(?!STORES?\b|STOCK\b|OFFICE\b|GODOWN\b|WAREHOUSE\b|INVENTORY\b|US\b|OUR\b)(\w+)")
_COUNTED = re.compile(r"\b(\d{1,6})\s+NOS\b(?!\s+(?:IS|ARE)\b)")
_REF = re.compile(r"\b(?:CH|CHALL?[AE]N|DC|D\.C\.?)\b[\s.:\-]*(?:NO|NUMBER|NUM|NOS)?[\s.:\-#]*([A-Z0-9][A-Z0-9\-/]*)")
_COMMON_NAMES = frozenset("PRIVATE LIMITED COMPANY INDUSTRIES INDUSTRY ENTERPRISE ENTERPRISES TRADERS TRADING SALES SERVICES ENGINEERING TECHNOLOGY TECHNOLOGIES SYSTEMS SYSTEM ELECTRICAL ELECTRICALS AUTOMATION CONTROLS PRODUCTS INDIA MATERIAL STORE STOCK".split())

NOTHING_WRITTEN = "No remark is written."
NOT_SAID = "The remark doesn't say which it is."


def number_key(number: str) -> str:
    return re.sub(r"\s+", "", number.upper())


def read_remark(remark: str, qty: float | None = None, company: str = "", is_ours: Callable[[str], bool] | None = None) -> Said:
    """`qty` is what the remark's rows add up to, and `is_ours` tells whether a challan number is one in Stockroom or in the same sheet."""
    folded = fold_remark(remark)
    if not re.search(r"\p{L}", folded):
        return Said(None, None, NOTHING_WRITTEN)
    s = _sentence(folded)
    later = _LATER.search(s) is not None
    billed = _BILL.search(s) is not None
    back = _BACK_AGAIN.search(_LATER.sub(" ", s)) is not None
    trying = _TRY.search(s) is not None or later
    used = _USED.search(s) is not None

    if billed and back:
        return Said(None, None, "It says both billed and returned.")
    if billed:
        doubt = _doubt(s, qty, _NOT_YET)
        hint = "trial" if _NEGATED.search(s) or _NOT_YET.search(s) else None if _SOMETHING_ELSE.search(s) else "bill"
        return Said(None, hint, doubt) if doubt else Said("bill")
    if back:
        ref = next((r for r in (number_key(m[1]) for m in _REF.finditer(folded)) if re.search(r"\d", r)), "")
        ours = ref != "" and is_ours is not None and is_ours(ref)
        theirs = _whose(s, folded, company)
        if theirs:
            return Said(None, "other", theirs)
        if ref and not ours:
            return Said(None, "rts" if "RTS" in s else "other", f"It names challan {ref}, which isn't in Stockroom.")
        doubt = _doubt(s, qty, _NOT_YET) or ("It was sold and came back." if _SALE.search(s) else "It says the goods were used." if used else "")
        still_out = _NEGATED.search(s) or _NOT_YET.search(s)
        return Said(None, "trial" if still_out else "rts", doubt, ref if ours else "") if doubt else Said("rts", ref=ref if ours else "")
    if trying:
        # "Trial done" says how the trial went, not whether the goods came back or were sold.
        doubt = _doubt(s, None, None) or ("It says the trial is over, not what became of the goods." if _HOW_IT_WENT.search(s) else "")
        return Said(None, "trial", doubt) if doubt else Said("trial")
    if used:
        return Said(None, "other", "It says the goods were used, which is none of the three.")
    if re.search(r"\b(?:BILL|INVOICE|BILLING)\b", s):
        return Said(None, "trial", "It names a bill, but doesn't say it's done.")
    if re.search(r"\bRETURNABLE\b", s):
        return Said(None, None, "Returnable can mean on trial, or sold and able to come back.")
    return Said(None, None, NOT_SAID)


def _doubt(s: str, qty: float | None, not_yet) -> str:
    if "?" in s:
        return "It has a question mark."
    if _NEGATED.search(s):
        return "It says something was not done."
    if not_yet and not_yet.search(s):
        return "It says it is still to be done."
    if _TAKEN_BACK.search(s):
        return "It says something was cancelled or wrong."
    if _SOMETHING_ELSE.search(s):
        return "It is about something else, such as a repair or a replacement."
    if _IN_PART.search(s):
        return "It speaks of only a part of the goods."
    counted = [int(n) for n in _COUNTED.findall(s)]
    if qty is not None and counted and sum(counted) != qty:
        return f"It names {sum(counted)}, and these rows have {qty:g}."
    return ""


def _whose(s: str, folded: str, company: str) -> str:
    """For a return: signs that it is the other side's own material, going back to them."""
    if _THEIRS.search(s):
        return "It may be their own material going back to them, not ours coming back."
    goes_to = _GOES_TO.search(s)
    if goes_to:
        return f"It says the goods go back to {goes_to[1].capitalize()}."
    names = [w for w in re.findall(r"[A-Z]{4,}", company.upper()) if w not in _COMMON_NAMES]
    if "RTS" not in s and any(re.search(rf"\b{re.escape(w)}\b(?:\s+\w+)?\s+MATERIAL\b", folded) for w in names):
        return "It may be their own material going back to them, not ours coming back."
    return ""
