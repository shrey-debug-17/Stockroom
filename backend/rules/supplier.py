"""Supplier names, keys and web addresses."""

import hashlib
import unicodedata
from functools import lru_cache
from urllib.parse import urlsplit

from .js import re

_LEGAL_ENDING = re.compile(r"(privatelimited|pvtltd|pltd|ltd|limited|llp|inc|incorporated|corporation|corp|company|co|gmbh)+$")


@lru_cache(maxsize=5_000)
def supplier_key(name: str) -> str:
    """
    One supplier can be written many ways on its invoices ("Autonics Automation India Pvt. Ltd.",
    "AUTONICS AUTOMATION INDIA PRIVATE LIMITED", or an OCR slip like "Automat ion"). The key folds
    those together: letters and digits only, without the legal ending.
    """
    folded = re.sub(r"[^a-z0-9]", "", name.lower())
    key = _LEGAL_ENDING.sub("", folded)
    if key:
        return key[:80]
    # A name in another script, such as Gujarati, has no Latin letters to fold. It gets a key of
    # its own, or every such supplier would be taken for one company.
    own = "".join(ch for ch in unicodedata.normalize("NFC", name) if ord(ch) > 0x2FF and unicodedata.category(ch)[0] in "LMN")
    return f"n{hashlib.sha256(own.encode()).hexdigest()[:20]}" if own else folded[:80] or "unknown"


def monogram(name: str) -> str:
    """Up to two letters for a company with no logo yet: "Autonics Automation" gives "AA"."""
    cleaned = re.sub(r"\b(?:pvt|private|ltd|limited|llp|inc|the|and|&)\b\.?", " ", name, flags=re.I)
    words = [w for w in re.split(r"[^A-Za-z0-9]+", cleaned) if w]
    if not words:
        return "?"
    return (words[0][:2] if len(words) == 1 else words[0][0] + words[1][0]).upper()


_HOST = re.compile(r"(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}")


def website_domain(value: str) -> str | None:
    """"autonics.com" from "https://www.autonics.com/in/" or "autonics.com". None when it isn't a web address."""
    raw = value.strip().lower()
    if not raw:
        return None
    try:
        host = urlsplit(raw if re.match(r"^[a-z]+://", raw) else f"https://{raw}").hostname or ""
    except ValueError:
        return None
    host = re.sub(r"^www\.", "", host)
    return host if _HOST.fullmatch(host) else None
