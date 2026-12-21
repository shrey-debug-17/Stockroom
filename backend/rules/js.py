"""Small helpers that keep the Python rules behaving exactly like the TypeScript ones they replaced."""

import math

import regex

# `regex` supports variable-width lookbehind, which several rules rely on, like JavaScript does.
re = regex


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
