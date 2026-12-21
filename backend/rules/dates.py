"""Dates on invoices are calendar days, so they are stored as plain `YYYY-MM-DD` strings."""

import calendar
from dataclasses import dataclass

from .js import re

MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]


def _iso(year: int, month: int, day: int) -> str | None:
    if year < 100:
        year += 2000
    if year < 2000 or year > 2099 or month < 1 or month > 12 or day < 1:
        return None
    if day > calendar.monthrange(year, month)[1]:
        return None
    return f"{year}-{month:02d}-{day:02d}"


def is_iso_date(value: str) -> bool:
    m = re.fullmatch(r"(\d{4})-(\d{2})-(\d{2})", value)
    return m is not None and _iso(int(m[1]), int(m[2]), int(m[3])) == value


@dataclass
class FoundDate:
    iso: str
    index: int
    length: int


_NAMES = "(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*"
_ISO = re.compile(r"(?<![\d/-])(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})(?![\d/-])")
_NUMERIC = re.compile(r"(?<![\d/-])(\d{1,2})\s?([-/.])\s?(\d{1,2})\s?\2\s?(\d{4}|\d{2})(?![\d/-])")
_DAY_MONTH = re.compile(rf"(?<!\d)(\d{{1,2}})(?:st|nd|rd|th)?[\s\-/.]*{_NAMES}[\s\-/.,']*(\d{{4}}|\d{{2}})(?!\d)", re.I)
_MONTH_DAY = re.compile(rf"\b{_NAMES}\s+(\d{{1,2}})(?:st|nd|rd|th)?,?\s+(\d{{4}})(?!\d)", re.I)


def _month(name: str) -> int:
    return MONTHS.index(name[:3].lower()) + 1


def find_dates(text: str) -> list[FoundDate]:
    """
    Every date in a piece of text. Numeric dates are read day first (the Indian convention) and
    only swapped when day-first is impossible, e.g. 12/25/2026.
    """
    found: list[FoundDate] = []

    def add(m: "re.Match[str]", value: str | None) -> None:
        if not value:
            return
        start, end = m.start(), m.end()
        if not any(start < f.index + f.length and f.index < end for f in found):
            found.append(FoundDate(value, start, end - start))

    for m in _ISO.finditer(text):
        add(m, _iso(int(m[1]), int(m[2]), int(m[3])))
    for m in _NUMERIC.finditer(text):
        a, b, y = int(m[1]), int(m[3]), int(m[4])
        add(m, _iso(y, b, a) or _iso(y, a, b))
    for m in _DAY_MONTH.finditer(text):
        add(m, _iso(int(m[3]), _month(m[2]), int(m[1])))
    for m in _MONTH_DAY.finditer(text):
        add(m, _iso(int(m[3]), _month(m[1]), int(m[2])))
    return sorted(found, key=lambda f: f.index)


def format_day(value: str | None) -> str:
    """`2026-12-14` to `14-12-2026`, the way it is printed on the paperwork."""
    m = re.fullmatch(r"(\d{4})-(\d{2})-(\d{2})", value) if value else None
    return f"{m[3]}-{m[2]}-{m[1]}" if m else ""
