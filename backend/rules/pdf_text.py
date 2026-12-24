"""The text of a digital PDF, rebuilt into printed lines, left to right and top to bottom."""

import io
import math
import threading
from dataclasses import dataclass
from itertools import islice
from typing import NamedTuple

from .js import re

MIN_PAGE_TEXT = 40
"""A page with fewer letters and digits than this is treated as a scan, not as digital text."""
MAX_PIECES = 20_000
MAX_TEXT = 200_000
"""A full page has a few hundred pieces of text. A damaged or hostile PDF can claim millions."""

_ONE_AT_A_TIME = threading.Lock()
"""PDFium can't be used by two threads at once, not even for two different files."""


def has_text(text: str) -> bool:
    return len(re.sub(r"[^A-Za-z0-9]", "", text)) >= MIN_PAGE_TEXT


@dataclass
class Piece:
    text: str
    x: float
    y: float
    """Baseline height from the bottom of the page."""
    width: float
    height: float
    size: float


class Word(NamedTuple):
    text: str
    left: float
    right: float
    size: float


Page = list[list[Word]]
"""A page's lines from the top, each with its words from left to right and where they stand."""


@dataclass
class Row:
    text: str
    y: float
    size: float
    """The largest type on the line."""


def rows_from_pieces(pieces: list[Piece]) -> list[Row]:
    pieces = sorted((p for p in pieces if p.text.strip()), key=lambda p: -p.y)
    rows: list[list[Piece]] = []
    for piece in pieces:
        if rows and abs(rows[-1][0].y - piece.y) <= max(2, piece.height * 0.45):
            rows[-1].append(piece)
        else:
            rows.append([piece])
    out: list[Row] = []
    for row in rows:
        row.sort(key=lambda p: p.x)
        line, end = "", -math.inf
        for piece in row:
            if line and piece.x - end > piece.height * 0.15:
                line += " "
            line += piece.text
            end = piece.x + piece.width
        # PDFium's text objects keep the spaces around words that PDF.js trims, so they're tidied.
        out.append(Row(re.sub(r"\s{2,}", " ", line).strip(), row[0].y, max(p.size for p in row)))
    return out


def _heading(lines: list[tuple[str, float, float]], near_top, higher_first_key) -> str:
    """Lines (text, size, top) in clearly larger type than the body, near the top, largest first."""
    if len(lines) < 3:
        return ""
    body = sorted(size for _, size, _ in lines)[len(lines) // 2]
    chosen = [l for l in lines if near_top(l) and l[1] >= body * 1.2 and re.search(r"[A-Za-z]{3}", l[0])]
    chosen.sort(key=lambda l: (-l[1], higher_first_key(l)))
    return "\n".join(l[0] for l in chosen[:6])


def heading_from_rows(rows: list[Row], page_height: float | None) -> str:
    """The supplier's name is the heading, so the invoice reader looks here first."""
    return _heading(
        [(r.text, r.size, r.y) for r in rows],
        lambda l: l[2] >= page_height * 0.5 if page_height else True,
        lambda l: -l[2],
    )


def _object_text(obj, textpage) -> str:
    import ctypes

    import pypdfium2.raw as raw

    length = raw.FPDFTextObj_GetText(obj.raw, textpage.raw, None, 0)
    buffer = (ctypes.c_ushort * (length // 2 + 1))()
    raw.FPDFTextObj_GetText(obj.raw, textpage.raw, buffer, length)
    text = bytes(buffer)[:length].decode("utf-16-le", errors="ignore").rstrip("\x00")
    # PDFium marks a hyphen at the end of a line as \x02; PDF.js keeps it as a hyphen.
    return re.sub(r"[\x00-\x08\x0b-\x1f]", "", text.replace("\x02", "-"))


def _pieces(page) -> list[Piece]:
    """
    The page's text objects, one per text-drawing command, as PDF.js reports them in the browser:
    the text, its baseline origin, its width and its type size.
    """
    import pypdfium2.raw as raw

    textpage = page.get_textpage()
    pieces: list[Piece] = []
    for obj in islice(page.get_objects(filter=[raw.FPDF_PAGEOBJ_TEXT], max_depth=8), MAX_PIECES):
        text = _object_text(obj, textpage)
        if not text.strip():
            continue
        a, b, c, d, e, f = obj.get_matrix().get()
        size = max(obj.get_font_size() * math.hypot(c, d), 1)
        left, _, right, _ = obj.get_bounds()
        pieces.append(Piece(text, e, f, max(right - e, 0), size, size))
    textpage.close()
    return pieces


def pdf_text(data: bytes, max_pages: int = 20) -> tuple[str, str]:
    """(text, heading) of a digital PDF. Pages that are scans add nothing."""
    with _ONE_AT_A_TIME:
        return _pdf_text(data, max_pages)[:2]


def pdf_with_places(data: bytes, max_pages: int = 20) -> tuple[str, str, list[Page]]:
    """The same, and where each word stands on its page, to tell which box or column it is in."""
    with _ONE_AT_A_TIME:
        return _pdf_text(data, max_pages, True)


MAX_LETTERS = 30_000


def _placed_words(page) -> Page:
    """
    Every word on the page with its place, letter by letter. A printer driver can draw two columns
    with one command ("Description of Goods" and "Amount"), so the text objects above won't do.
    """
    import ctypes

    import pypdfium2.raw as raw

    textpage = page.get_textpage()
    found: list[tuple[float, Word]] = []
    text, left, right, base, size = "", 0.0, 0.0, 0.0, 0.0
    x, y = ctypes.c_double(), ctypes.c_double()
    room = raw.FS_RECTF()  # what a letter takes up on its line, with the space around it
    try:
        for i in range(min(textpage.count_chars(), MAX_LETTERS)):
            letter = chr(raw.FPDFText_GetUnicode(textpage.raw, i)).replace("\x02", "-")  # a hyphen at the end of a line
            blank = not letter.strip() or letter < " "
            if not blank:
                raw.FPDFText_GetCharOrigin(textpage.raw, i, x, y)
                raw.FPDFText_GetLooseCharBox(textpage.raw, i, room)
                # By the height of the line of type: the font's own size can be in units that the page scales down.
                high = max(abs(room.top - room.bottom) * 0.85, 1.0)
            if text and (blank or abs(y.value - base) > size * 0.3 or room.left - right > size * 0.15 or room.left < left - size):
                found.append((base, Word(text, left, right, size)))
                text = ""
            if blank:
                continue
            if not text:
                left, base, size = room.left, y.value, high
            text += letter
            right = room.right
        if text:
            found.append((base, Word(text, left, right, size)))
    finally:
        textpage.close()
    lines: list[tuple[float, list[Word]]] = []
    for at, word in sorted(found, key=lambda f: -f[0]):
        if lines and lines[-1][0] - at <= max(2, word.size * 0.4):
            lines[-1][1].append(word)
        else:
            lines.append((at, [word]))
    return [sorted(words, key=lambda w: w.left) for _, words in lines]


def unlocked_pdf(data: bytes) -> bytes:
    """
    The same PDF without encryption. An invoice locked against editing opens without a password but
    is still encrypted, and pypdf, which joins PDFs, can't read AES without one more package.
    Raises when a password is needed to open it.
    """
    import pypdfium2 as pdfium
    import pypdfium2.raw as raw

    out = io.BytesIO()
    with _ONE_AT_A_TIME:
        pdf = pdfium.PdfDocument(data)
        try:
            pdf.save(out, flags=raw.FPDF_REMOVE_SECURITY)
        finally:
            pdf.close()
    return out.getvalue()


def _pdf_text(data: bytes, max_pages: int, places: bool = False) -> tuple[str, str, list[Page]]:
    import pypdfium2 as pdfium

    text, heading, pages = "", "", []
    pdf = pdfium.PdfDocument(data)
    try:
        for n in range(min(len(pdf), max_pages)):
            page = pdf[n]
            rows = rows_from_pieces(_pieces(page))
            page_text = "\n".join(r.text for r in rows)
            if has_text(page_text):
                text += page_text + "\n"
            if n == 0:
                heading = heading_from_rows(rows, page.get_height())
            if places:
                pages.append(_placed_words(page))
            page.close()
            if len(text) > MAX_TEXT:
                break
    finally:
        pdf.close()
    return text, heading, pages
