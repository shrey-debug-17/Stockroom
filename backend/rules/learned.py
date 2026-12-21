"""
Corrections learned from the team's own confirmed invoices. Every invoice a person checks and
confirms teaches Stockroom how that supplier writes its name, its invoice numbers and its product
codes, so the next invoice from the same supplier is read better, whatever its layout.

Pure functions: the caller passes what was confirmed before (services/invoices.py).
"""

import difflib

from .js import re
from .supplier import supplier_key

# Characters OCR mixes up, by what the printed character was.
AS_DIGIT = {"O": "0", "D": "0", "Q": "0", "I": "1", "L": "1", "|": "1", "!": "1", "S": "5", "B": "8", "Z": "2", "G": "6"}
AS_LETTER = {"0": "O", "1": "I", "5": "S", "8": "B", "2": "Z", "6": "G", "4": "A"}
AS_SLASH = {"1", "I", "L", "|", "!", "7"}
LOOK_ALIKE = {frozenset(p) for p in ["O0", "D0", "Q0", "OD", "I1", "L1", "S5", "B8", "Z2", "G6", "O6", "A4"]}

_GENERIC = set("pvt private ltd limited llp co company india the and of m/s".split())


def _words(name: str) -> list[str]:
    return [w for w in re.findall(r"[a-z]{3,}", name.lower()) if w not in _GENERIC]


def known_supplier(found: str, text: str, known: list[str]) -> str:
    """
    The name of a supplier confirmed before, when the reading is that supplier: the name read is
    close to it, or every word of its name appears in the document.
    """
    if not known:
        return found
    if found:
        best = max(known, key=lambda k: difflib.SequenceMatcher(None, supplier_key(found), supplier_key(k)).ratio())
        if difflib.SequenceMatcher(None, supplier_key(found), supplier_key(best)).ratio() >= 0.85:
            return best
    words_in_text = set(re.findall(r"[a-z]{3,}", text.lower()))
    scored = []
    for name in known:
        words = _words(name)
        if not words:
            continue
        hits = sum(1 for w in words if w in words_in_text or difflib.get_close_matches(w, words_in_text, n=1, cutoff=0.85))
        # Every word, and at least one long one, so a short common word can't pick a supplier.
        if hits == len(words) and max(len(w) for w in words) >= 5:
            scored.append((len(words), sum(len(w) for w in words), name))
    if scored:
        return max(scored)[2]
    return found


def shape_of(number: str) -> str:
    """A99/99-99 for "T1710/26-27": letters as A, digits as 9, the rest kept."""
    return re.sub(r"\d", "9", re.sub(r"[A-Z]", "A", number.upper()))


def _fit(token: str, shape: str) -> str | None:
    """The token read as that shape, undoing OCR mix-ups position by position. None if it can't be."""
    if len(token) != len(shape):
        return None
    out = []
    for ch, want in zip(token.upper(), shape):
        if want == "9":
            ch = ch if ch.isdigit() else AS_DIGIT.get(ch, "")
        elif want == "A":
            ch = ch if ch.isalpha() else AS_LETTER.get(ch, "")
        elif ch != want:
            ch = want if want == "/" and ch in AS_SLASH else ""
        if not ch:
            return None
        out.append(ch)
    return "".join(out)


def _same_letters(fitted: str, examples: list[str]) -> bool:
    """The letters that never change from one invoice to the next, "PTPL-T", must match too."""
    for example in examples:
        if len(example) == len(fitted) and all(a == b for a, b in zip(example.upper(), fitted) if a.isalpha()):
            return True
    return False


def known_number(found: str, tokens: list[str], examples: list[str]) -> str:
    """
    The invoice number in the shape this supplier always uses. "PTPL-TI710126-27" becomes
    "PTPL-T1710/26-27" once an earlier invoice taught that its numbers look like "PTPL-T1696/26-27".
    """
    if not examples:
        return found
    shapes = list(dict.fromkeys(shape_of(e) for e in examples))
    if found and shape_of(found) in shapes and _same_letters(found.upper(), examples):
        return found
    # Only a shape with letters or separators is distinctive enough to pick a token from the page.
    candidates = ([found] if found else []) + (tokens if any(set(sh) - {"9"} for sh in shapes) else [])
    for token in candidates:
        for shape in shapes:
            fitted = _fit(token, shape)
            if fitted and _same_letters(fitted, examples):
                return fitted
    return found


def known_code(code: str, codes: list[str]) -> str:
    """A product code read with one character wrong, when the supplier has sent that product before."""
    if not code or not codes:
        return code
    upper = code.upper()
    if upper in {c.upper() for c in codes}:
        return code
    if len(upper) < 8:
        return code  # too short to tell a misread from another product
    # One character apart, and a pair OCR is known to mix up: "6" read as "O". Two real products
    # often differ by one character too ("2076A" and "2077A"), so any other difference stays.
    close = []
    for c in codes:
        if len(c) != len(upper):
            continue
        diff = [(a, b) for a, b in zip(c.upper(), upper) if a != b]
        if len(diff) == 1 and frozenset(diff[0]) in LOOK_ALIKE:
            close.append(c)
    return close[0] if len(set(c.upper() for c in close)) == 1 else code
