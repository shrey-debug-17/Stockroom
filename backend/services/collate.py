"""Sorting text the way JavaScript's localeCompare does for the names and codes in Stockroom."""

from functools import lru_cache


@lru_cache(maxsize=10_000)
def text_key(value: str) -> tuple[str, str]:
    """
    Punctuation and spaces before digits, digits before letters, letters without regard to case,
    and lowercase before uppercase only to break a tie, as the browser's collation orders them.
    Each character becomes two, its group and itself. Lists sort the same names all day, so keys are kept.
    """
    primary = "".join("0" + c if not c.isalnum() else "1" + c if c.isdigit() else "2" + c.lower()[0] for c in value)
    tiebreak = "".join("0" if c.islower() else "1" for c in value)
    return (primary, tiebreak)
