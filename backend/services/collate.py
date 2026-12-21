"""Sorting text the way JavaScript's localeCompare does for the names and codes in Stockroom."""


def text_key(value: str) -> tuple:
    """
    Punctuation and spaces before digits, digits before letters, letters without regard to case,
    and lowercase before uppercase only to break a tie, as the browser's collation orders them.
    """
    primary = tuple((0, c) if not c.isalnum() else (1, c) if c.isdigit() else (2, c.lower()) for c in value)
    tiebreak = tuple(0 if c.islower() else 1 for c in value)
    return (primary, tiebreak)
