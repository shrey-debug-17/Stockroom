"""Small helpers that keep the Python rules behaving exactly like the TypeScript ones they replaced."""

import math

import regex

# `regex` supports variable-width lookbehind, which several rules rely on, like JavaScript does.
re = regex


MAX_LINE = 400
MAX_LINES = 2000


def bounded(text: str) -> str:
    """
    Text with no line longer than any printed one. Many of the reading patterns look back and
    forth along a line, so a line of thousands of characters (a damaged file, or one made to do
    harm) could keep the server busy for minutes. Wide gaps are kept, as gaps between columns.
    """
    lines = text.replace("\r", "").split("\n")[:MAX_LINES]
    return "\n".join(re.sub(r"[ \t]{9,}", " " * 8, l[: MAX_LINE * 8])[:MAX_LINE] for l in lines)


def js_round(value: float) -> int:
    """JavaScript's Math.round: halves round up (toward +infinity), unlike Python's round()."""
    return math.floor(value + 0.5)


def first_word(text: str) -> str:
    """`text.trim().split(/\\s+/)[0] ?? ""`."""
    words = text.split()
    return words[0] if words else ""


def number(text: str) -> float:
    """`Number(...)` for a plain decimal string."""
    try:
        return float(text)
    except ValueError:
        return math.nan
