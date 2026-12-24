"""
Downloadable reports. Photos are shrunk before they go in, so a report with dozens of them stays
small enough to email and the server stays within a small host's memory.
"""

import io
import logging
import zipfile
from datetime import datetime, timezone

from ..core import INDIA, Actor, AppError, now
from ..rules.dates import format_day
from ..rules.js import re
from ..rules.pdf_text import unlocked_pdf
from .files import FileStore, read_file_for
from .invoices import all_summaries
from .pictures import jpeg_of
from .reports import products

log = logging.getLogger("stockroom")

MAX_PHOTOS = 80
_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]


def when(d: datetime) -> str:
    """"19 Dec 2026, 3:15 pm", in India's time, as the browser writes it for en-IN."""
    local = (d if d.tzinfo else d.replace(tzinfo=timezone.utc)).astimezone(INDIA)
    hour = local.hour % 12 or 12
    return f"{local.day} {_MONTHS[local.month - 1]} {local.year}, {hour}:{local.minute:02d} {'am' if local.hour < 12 else 'pm'}"


def qty(n: float) -> str:
    """A quantity with Indian digit grouping and up to three decimals: 1,23,456.5."""
    negative = n < 0
    text = f"{abs(n):.3f}".rstrip("0").rstrip(".")
    whole, _, fraction = text.partition(".")
    if len(whole) > 3:
        head, tail = whole[:-3], whole[-3:]
        groups = []
        while len(head) > 2:
            groups.insert(0, head[-2:])
            head = head[:-2]
        if head:
            groups.insert(0, head)
        whole = ",".join(groups) + "," + tail
    return ("-" if negative and text != "0" else "") + whole + (f".{fraction}" if fraction else "")


def _split_text(r: dict) -> str:
    """"Line 3", or for a receipt split over a product's lines, "L1: 2, L2: 4"."""
    if len(r["split"]) > 1:
        return ", ".join(f"L{s['line']}: {qty(s['qty'])}" for s in r["split"])
    return f"Line {r['split'][0]['line'] if r['split'] else '-'}"


def report_name(invoice_number: str, extension: str) -> str:
    """Safe, readable file names: "Stockroom AUTO-26-27-3316.pdf"."""
    base = re.sub(r"[^A-Za-z0-9 ._-]+", "-", invoice_number)
    base = re.sub(r"-+", "-", base)
    base = re.sub(r"^-|-$", "", base) or "invoice"
    return f"Stockroom {base}.{extension}"


def _file_bytes(db, store: FileStore, actor: Actor, id) -> dict | None:
    if not id:
        return None
    try:
        return read_file_for(db, store, actor, str(id))
    except Exception:  # noqa: BLE001 - a missing file leaves a gap in the report rather than failing it
        return None


# --------------------------------------------------------------------- PDF


def _plain(text: str) -> str:
    """The standard PDF fonts only cover Western European characters."""
    text = re.sub(r"[‘’]", "'", text)
    text = re.sub(r"[“”]", '"', text)
    text = re.sub(r"[–—]", "-", text)
    text = text.replace("₹", "Rs ")
    return re.sub(r"[^\x20-\x7e\xa0-\xff]", "?", text)


def _rgb(r: float, g: float, b: float):
    from reportlab.lib.colors import Color

    return Color(r, g, b)


def _canvas(out, size: tuple[float, float] | None = None):
    from reportlab import rl_config
    from reportlab.pdfgen.canvas import Canvas

    # Photos go in as they are. By default they are spelled out in plain letters, for mail systems of
    # long ago, which makes the file a quarter larger and was half the work of a report with photos.
    rl_config.useA85 = 0
    return Canvas(out, pagesize=size or (_Writer.width, _Writer.height))


class _Writer:
    margin = 42
    width = 595.28
    height = 841.89

    def __init__(self, canvas):
        from reportlab.lib.colors import Color

        self.c = canvas
        self.INK, self.SOFT, self.LINE = Color(0.086, 0.125, 0.18), Color(0.32, 0.376, 0.478), Color(0.79, 0.82, 0.87)
        self.TRACK, self.GREEN, self.RED, self.BLUE = Color(0.875, 0.898, 0.933), Color(0.09, 0.447, 0.29), Color(0.722, 0.188, 0.11), Color(0.102, 0.31, 0.639)
        self.y = self.height - self.margin
        self.pages = 1

    @property
    def inner(self) -> float:
        return self.width - self.margin * 2

    def width_of(self, text: str, size: float, bold: bool = False) -> float:
        from reportlab.pdfbase.pdfmetrics import stringWidth

        return stringWidth(text, "Helvetica-Bold" if bold else "Helvetica", size)

    def new_page(self) -> None:
        self.c.showPage()
        self.pages += 1
        self.y = self.height - self.margin

    def room(self, needed: float) -> None:
        if self.y - needed < self.margin:
            self.new_page()

    def draw(self, text: str, x: float, y: float, size: float, bold: bool = False, color=None) -> None:
        self.c.setFont("Helvetica-Bold" if bold else "Helvetica", size)
        self.c.setFillColor(color or self.INK)
        self.c.drawString(x, y, text)

    def rect(self, x: float, y: float, w: float, h: float, color) -> None:
        self.c.setFillColor(color)
        self.c.rect(x, y, w, h, stroke=0, fill=1)

    def fit(self, value: str, width: float, size: float, bold: bool = False) -> str:
        """The text, cut to this width."""
        t = _plain(value)
        while len(t) > 1 and self.width_of(t, size, bold) > width:
            t = t[:-2] + "…"
            t = re.sub(r"…+$", "…", t)
        return t.replace("…", "...", 1)

    def text(self, value: str, x: float, size: float, bold: bool = False, color=None, max_width: float | None = None) -> None:
        self.draw(self.fit(value, max_width or float("inf"), size, bold), x, self.y, size, bold, color)

    def paragraph(self, value: str, size: float, color=None) -> None:
        lines, line = [], ""
        for word in _plain(value).split():
            following = f"{line} {word}" if line else word
            if self.width_of(following, size) > self.inner and line:
                lines.append(line)
                line = word
            else:
                line = following
        if line:
            lines.append(line)
        for l in lines:
            self.room(size * 1.5)
            self.draw(l, self.margin, self.y, size, color=color or self.INK)
            self.y -= size * 1.45

    def heading(self, value: str) -> None:
        self.room(46)
        self.y -= 10
        self.text(value, self.margin, 15, bold=True)
        self.y -= 8
        self.rect(self.margin, self.y, self.inner, 1.5, self.INK)
        self.y -= 18

    def table(self, columns: list[tuple], rows: list[list[str]], size: float = 8.5) -> None:
        """Columns: (title, share of the width, "right" or None). Long cells are cut to fit."""
        xs, x = [], self.margin
        for _, share, _ in columns:
            xs.append(x)
            x += share * self.inner

        def header() -> None:
            for (title, share, align), cx in zip(columns, xs):
                self._cell(title, cx, share * self.inner, align, size, True)
            self.y -= 4
            self.rect(self.margin, self.y, self.inner, 0.75, self.LINE)
            self.y -= size + 6

        self.room(size * 4)
        header()
        for row in rows:
            if self.y - size * 2 < self.margin:
                self.new_page()
                header()
            for value, (_, share, align), cx in zip(row, columns, xs):
                self._cell(value, cx, share * self.inner, align, size, False)
            self.y -= size + 7
        self.y -= 6

    def _cell(self, value: str, x: float, width: float, align: str | None, size: float, bold: bool) -> None:
        t = _plain(value)
        while len(t) > 1 and self.width_of(t, size, bold) > width - 6:
            t = t[:-1]
        w = self.width_of(t, size, bold)
        self.draw(t, x + width - 6 - w if align == "right" else x, self.y, size, bold, self.SOFT if bold else self.INK)


def _draw_chart(w: _Writer, items: list[dict]) -> None:
    """
    Ordered against received for each product, drawn like the app: a grey track to what was
    ordered, green for what arrived within it, and red hatching past the end for excess.
    """
    label_width, numbers_width = 150, 120
    bar_width = w.inner - label_width - numbers_width
    span = max([1, *(max(p["balance"]["ordered"], p["balance"]["received"]) for p in items)])
    w.room(30)
    lx = w.margin
    for name, color in (("Ordered", w.TRACK), ("Received", w.GREEN), ("Excess", w.RED)):
        w.rect(lx, w.y - 1, 10, 8, color)
        w.draw(name, lx + 14, w.y, 8.5, color=w.SOFT)
        lx += 24 + w.width_of(name, 8.5) + 12
    w.y -= 20
    for p in items:
        w.room(26)
        b = p["balance"]
        w.text(p["productCode"] or p["description"] or "Unnamed product", w.margin, 9, bold=True, max_width=label_width - 8)
        x0, top = w.margin + label_width, w.y - 3
        ordered = b["ordered"] / span * bar_width
        within = min(b["received"], b["ordered"]) / span * bar_width
        excess = b["excess"] / span * bar_width
        w.rect(x0, top, max(ordered, 1), 11, w.TRACK)
        if within > 0:
            w.rect(x0, top, within, 11, w.GREEN)
        if excess > 0:
            ex = x0 + ordered + 1.5
            w.rect(ex, top, excess, 11, w.RED)
            w.c.saveState()
            w.c.setStrokeColorRGB(1, 1, 1, alpha=0.45)
            w.c.setLineWidth(1)
            hx = ex + 3
            while hx < ex + excess:
                w.c.line(hx, top, min(hx + 4, ex + excess), top + 11)
                hx += 5
            w.c.restoreState()
        w.rect(x0 + ordered - 1, top - 2, 2, 15, w.INK)
        tail = f", {qty(b['excess'])} over" if b["excess"] > 0 else f", {qty(b['pending'])} to come" if b["pending"] > 0 else ""
        w.text(f"{qty(b['received'])} of {qty(b['ordered'])}{tail}", x0 + bar_width + 10, 8.5, color=w.SOFT, max_width=numbers_width - 10)
        w.y -= 22
    w.y -= 4


def invoice_pdf(db, store: FileStore, actor: Actor, report: dict) -> bytes:
    """The receiving report, with the invoice's own pages and the photos after it."""
    try:
        return _invoice_pdf(db, store, actor, report, join=True)
    except AppError:
        raise
    except Exception:  # noqa: BLE001
        # Suppliers' PDFs come from all kinds of programs, and a fault inside one may only show
        # while its pages are being copied. The report matters more than those pages.
        log.exception("[stockroom] The PDF of invoice %s couldn't be joined to its report", report["invoice"]["id"])
        return _invoice_pdf(db, store, actor, report, join=False)


def _invoice_pdf(db, store: FileStore, actor: Actor, report: dict, join: bool) -> bytes:
    from pypdf import PdfReader, PdfWriter
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfgen.canvas import Canvas

    invoice, lines, receipts = report["invoice"], report["lines"], report["receipts"]

    def total(k: str) -> float:
        return sum(l["balance"][k] for l in lines)

    # The report itself.
    body_out = io.BytesIO()
    canvas = _canvas(body_out)
    canvas.setTitle(_plain(f"Receiving report {invoice['invoiceNumber']}"))
    canvas.setCreator("Stockroom")
    w = _Writer(canvas)
    w.rect(0, w.height - 8, w.width, 8, w.BLUE)
    w.text("Receiving report", w.margin, 11, color=w.SOFT)
    w.y -= 26
    w.text(invoice["invoiceNumber"] or "Invoice without a number", w.margin, 22, bold=True, max_width=w.inner)
    w.y -= 18
    w.text(invoice["supplier"], w.margin, 11, max_width=w.inner)
    w.y -= 15
    status = "Confirmed" if invoice["status"] == "confirmed" else "Not confirmed yet, so nothing counts against it"
    w.text(f"Invoice date {format_day(invoice['invoiceDate']) or 'not set'}   -   {status}", w.margin, 9, color=w.SOFT)
    w.y -= 13
    w.text(f"Made {when(now())} by {actor.name}", w.margin, 9, color=w.SOFT)
    w.y -= 38
    figures = [("Ordered", total("ordered"), w.INK), ("Received", total("received"), w.GREEN), ("Pending", total("pending"), w.INK), ("Excess", total("excess"), w.RED if total("excess") > 0 else w.INK)]
    for i, (name, value, color) in enumerate(figures):
        x = w.margin + i * w.inner / 4
        w.draw(name, x, w.y + 14, 9, color=w.SOFT)
        w.draw(qty(value), x, w.y - 8, 20, bold=True, color=color)
    w.y -= 24
    w.text("All quantities are in units.", w.margin, 8.5, color=w.SOFT)
    w.y -= 20

    w.heading("Ordered against received")
    _draw_chart(w, report["products"])

    w.heading("Invoice lines")
    w.table(
        [("#", 0.05, None), ("Product code", 0.2, None), ("Description", 0.35, None), ("Ordered", 0.1, "right"), ("Received", 0.1, "right"), ("Pending", 0.1, "right"), ("Excess", 0.1, "right")],
        [[str(l["number"]), l["productCode"], l["description"], *(qty(l["balance"][k]) for k in ("ordered", "received", "pending", "excess"))] for l in lines],
    )

    w.heading("Receipts")
    if not receipts:
        w.paragraph("Nothing has been received against this invoice yet.", 10, w.SOFT)
    else:
        w.table(
            [("When", 0.18, None), ("By", 0.14, None), ("Product", 0.15, None), ("Count", 0.2, None), ("Lines (units)", 0.17, None), ("Status", 0.16, None)],
            [
                [
                    when(r["confirmedAt"]),
                    r["confirmedBy"],
                    r["productCode"] or r["productName"],
                    f"{qty(r['boxes'])} box x {qty(r['unitsPerBox'])} = {qty(r['total'])}",
                    _split_text(r),
                    f"Undone: {r['voided']['reason']}" if r["voided"] else "Counted",
                ]
                for r in receipts
            ],
        )

    # The invoice itself: an image goes in as a picture, a PDF's own pages are copied in whole.
    original = _file_bytes(db, store, actor, invoice["fileId"])
    invoice_pages = None
    if original and original["mime"] == "application/pdf":
        try:
            if not join:
                raise ValueError("Its pages can't be copied")
            data = original["bytes"]
            # Every encrypted PDF names its encryption in the clear.
            if b"/Encrypt" in data:
                data = unlocked_pdf(data)
            invoice_pages = PdfReader(io.BytesIO(data))
            _ = len(invoice_pages.pages)
        except Exception:  # noqa: BLE001
            invoice_pages = None
            w.heading("Invoice document")
            w.paragraph("The uploaded invoice PDF couldn't be added to this report. Open it in Stockroom instead.", 10, w.SOFT)
    elif original:
        try:
            data, iw, ih = jpeg_of(original["bytes"], 1600)
            w.new_page()
            w.heading("Invoice document")
            scale = min(w.inner / iw, (w.y - w.margin) / ih)
            canvas.drawImage(ImageReader(io.BytesIO(data)), w.margin, w.y - ih * scale, iw * scale, ih * scale)
        except Exception:  # noqa: BLE001
            pass
    body_pages_before_photos = None
    if invoice_pages is not None:
        # The photos go after the invoice's own pages, so they start a document of their own.
        canvas.showPage()
        canvas.save()
        body_pages_before_photos = body_out.getvalue()
        photo_out = io.BytesIO()
        canvas = _canvas(photo_out)
        w = _Writer(canvas)
        fresh = True
    else:
        photo_out = None
        fresh = False

    # Product photos, two to a row, each captioned with what was counted from it.
    with_photos = [r for r in receipts if r["fileId"]][:MAX_PHOTOS]
    drew_photos = False
    if with_photos:
        if not fresh:
            w.new_page()
        w.heading("Product photos")
        gap, cell_h = 16, 250
        cell_w = (w.inner - gap) / 2
        column = 0
        for r in with_photos:
            file = _file_bytes(db, store, actor, r["fileId"])
            try:
                data, iw, ih = jpeg_of(file["bytes"], 900) if file else (None, 0, 0)
            except Exception:  # noqa: BLE001
                data = None
            if not data:
                continue
            drew_photos = True
            if column == 0:
                w.room(cell_h + 40)
            x = w.margin + column * (cell_w + gap)
            scale = min(cell_w / iw, cell_h / ih)
            canvas.drawImage(ImageReader(io.BytesIO(data)), x, w.y - cell_h + (cell_h - ih * scale), iw * scale, ih * scale)
            caption = f"{r['productCode'] or r['productName'] or 'Item'}: {qty(r['total'])} units{' (undone)' if r['voided'] else ''}"
            w.draw(_plain(caption)[:60], x, w.y - cell_h - 13, 8.5, bold=True)
            w.draw(_plain(f"{r['confirmedBy']}, {when(r['confirmedAt'])}")[:70], x, w.y - cell_h - 25, 8, color=w.SOFT)
            column = (column + 1) % 2
            if column == 0:
                w.y -= cell_h + 40
        if sum(1 for r in receipts if r["fileId"]) > MAX_PHOTOS:
            if column != 0:
                w.y -= cell_h + 40
            w.paragraph(f"Only the first {MAX_PHOTOS} photos are included. The rest are in Stockroom.", 9, w.SOFT)
    if report["photosRemoved"] > 0:
        if with_photos:
            w.y -= 12
        n = report["photosRemoved"]
        w.paragraph(f"{n} box {'photo was' if n == 1 else 'photos were'} deleted 72 hours after upload to save space. The counts above are kept.", 9, w.SOFT)
    canvas.save()

    writer = PdfWriter()

    def add(page) -> None:
        add_page(writer, page)

    if body_pages_before_photos is not None:
        for page in PdfReader(io.BytesIO(body_pages_before_photos)).pages:
            add(page)
        for page in invoice_pages.pages[:20]:
            add(page)
        if drew_photos or report["photosRemoved"] > 0:
            for page in PdfReader(io.BytesIO(photo_out.getvalue())).pages:
                add(page)
    else:
        for page in PdfReader(io.BytesIO(body_out.getvalue())).pages:
            add(page)

    # Page numbers, on every page, the invoice's own included.
    count = len(writer.pages)
    for i, page in enumerate(writer.pages):
        stamp_out = io.BytesIO()
        width, height = float(page.mediabox.width), float(page.mediabox.height)
        overlay = _canvas(stamp_out, (width, height))
        overlay.setFont("Helvetica", 7.5)
        overlay.setFillColor(_rgb(0.32, 0.376, 0.478))
        overlay.drawString(_Writer.margin, 22, _plain(f"{invoice['invoiceNumber']}   Page {i + 1} of {count}"))
        overlay.save()
        page.merge_page(PdfReader(io.BytesIO(stamp_out.getvalue())).pages[0])
    writer.add_metadata({"/Title": _plain(f"Receiving report {invoice['invoiceNumber']}"), "/Creator": "Stockroom"})
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


# ------------------------------------------------------------------- Excel


def _style_header(sheet) -> None:
    from openpyxl.styles import Font, PatternFill

    for cell in sheet[1]:
        cell.font = Font(bold=True, color="FFFFFFFF")
        cell.fill = PatternFill("solid", fgColor="FF1A4FA3")
    sheet.freeze_panes = "A2"


def _add_progress_bars(sheet, column: str, rows: int) -> None:
    from openpyxl.formatting.rule import DataBarRule

    if rows == 0:
        return
    sheet.conditional_formatting.add(
        f"{column}2:{column}{rows + 1}", DataBarRule(start_type="num", start_value=0, end_type="num", end_value=1, color="FF17724A", showValue=True, minLength=0, maxLength=100)
    )


def _columns(sheet, columns: list[tuple[str, float]]) -> None:
    from openpyxl.utils import get_column_letter

    sheet.append([title for title, _ in columns])
    for i, (_, width) in enumerate(columns, start=1):
        sheet.column_dimensions[get_column_letter(i)].width = width


def add_page(writer, page) -> None:
    """
    Adds a page to the report. Many invoices set the page size once for all their pages; each page
    gets its own copy, since a page moved into the report can no longer look it up in the invoice.
    """
    from pypdf.generic import NameObject, RectangleObject

    page[NameObject("/MediaBox")] = RectangleObject(page.mediabox)
    writer.add_page(page)


_UNPRINTABLE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]")


def _add_row(sheet, values: list) -> None:
    """
    Adds a row in which text stays text. A product code or name that starts with "=" would
    otherwise become a formula, run by Excel on whoever's computer opens the report.
    """
    sheet.append([_UNPRINTABLE.sub(" ", v)[:32_000] if isinstance(v, str) else v for v in values])
    for cell in sheet[sheet.max_row]:
        if cell.data_type == "f":
            cell.data_type = "s"
            cell.quotePrefix = True


def _book():
    from openpyxl import Workbook

    book = Workbook()
    book.remove(book.active)
    book.properties.creator = "Stockroom"
    return book


def _save(book) -> bytes:
    for sheet in book.worksheets:
        # Printed, a sheet is one A4 page wide and as many long as it needs, with its headings on each.
        sheet.page_setup.paperSize = sheet.PAPERSIZE_A4
        sheet.page_setup.orientation = "landscape" if sheet.max_column > 6 else "portrait"
        sheet.page_setup.fitToWidth, sheet.page_setup.fitToHeight = 1, 0
        sheet.sheet_properties.pageSetUpPr.fitToPage = True
        if sheet.freeze_panes == "A2":
            sheet.print_title_rows = "1:1"
    out = io.BytesIO()
    book.save(out)
    return _prefixed_drawings(out.getvalue())


_DRAWING = re.compile(r"^xl/drawings/drawing\d+\.xml$")
_PLACEMENT = "http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"


def _prefixed_drawings(data: bytes) -> bytes:
    """
    openpyxl writes picture placement in the default XML namespace. Excel itself writes it with the
    "xdr:" prefix, and some readers (ExcelJS, several phone apps) only find pictures written that
    way, so the pictures are rewritten in Excel's own form. The meaning is unchanged.
    """
    source = zipfile.ZipFile(io.BytesIO(data))
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as target:
        for info in source.infolist():
            body = source.read(info)
            if _DRAWING.match(info.filename):
                text = body.decode("utf-8")
                text = re.sub(r"<(/?)([A-Za-z]\w*)(?=[\s/>])", r"<\1xdr:\2", text)
                # Where the declaration stands among the others depends on the machine's XML writer
                # (openpyxl uses lxml when it's installed), so it is found by its address.
                text = text.replace(f' xmlns="{_PLACEMENT}"', f' xmlns:xdr="{_PLACEMENT}"', 1)
                body = text.encode("utf-8")
            target.writestr(info, body)
    return out.getvalue()


def invoice_workbook(db, store: FileStore, actor: Actor, report: dict) -> bytes:
    from openpyxl.drawing.image import Image as SheetImage
    from openpyxl.styles import Font

    book = _book()
    invoice, lines, receipts = report["invoice"], report["lines"], report["receipts"]

    def total(k: str) -> float:
        return sum(l["balance"][k] for l in lines)

    summary = book.create_sheet("Summary")
    summary.column_dimensions["A"].width = 22
    summary.column_dimensions["B"].width = 50
    for k, v in [
        ("Invoice number", invoice["invoiceNumber"]),
        ("Supplier", invoice["supplier"]),
        ("Invoice date", format_day(invoice["invoiceDate"])),
        ("Status", "Confirmed" if invoice["status"] == "confirmed" else "Not confirmed yet"),
        ("Ordered (units)", total("ordered")),
        ("Received (units)", total("received")),
        ("Pending (units)", total("pending")),
        ("Excess (units)", total("excess")),
        ("Report made", f"{when(now())} by {actor.name}"),
    ]:
        _add_row(summary, [k, v])
        summary.cell(row=summary.max_row, column=1).font = Font(bold=True)

    product_sheet = book.create_sheet("Products")
    _columns(product_sheet, [("Product code", 18), ("Description", 34), ("Invoice lines", 13), ("Ordered", 11), ("Received", 11), ("Pending", 11), ("Excess", 11), ("Received share", 16)])
    for p in report["products"]:
        b = p["balance"]
        _add_row(product_sheet, [p["productCode"], p["description"], p["lineCount"], b["ordered"], b["received"], b["pending"], b["excess"], min(b["received"] / b["ordered"], 1) if b["ordered"] else 0])
        product_sheet.cell(row=product_sheet.max_row, column=8).number_format = "0%"
    _style_header(product_sheet)
    _add_progress_bars(product_sheet, "H", len(report["products"]))

    line_sheet = book.create_sheet("Invoice lines")
    _columns(line_sheet, [("#", 5), ("Product code", 18), ("Description", 34), ("Ordered", 11), ("Received", 11), ("Pending", 11), ("Excess", 11)])
    for l in lines:
        b = l["balance"]
        _add_row(line_sheet, [l["number"], l["productCode"], l["description"], b["ordered"], b["received"], b["pending"], b["excess"]])
    _style_header(line_sheet)

    receipt_sheet = book.create_sheet("Receipts")
    _columns(
        receipt_sheet,
        [("Photo", 20), ("When", 22), ("By", 18), ("Delivery", 16), ("Product code", 16), ("Product name", 24), ("Boxes", 8), ("Units per box", 13),
         ("Total units", 11), ("Invoice lines", 22), ("Batch or lot", 14), ("Barcode", 18), ("Status", 26)],
    )
    _style_header(receipt_sheet)
    photos = 0
    for r in receipts:
        _add_row(
            receipt_sheet,
            [
                None, when(r["confirmedAt"]), r["confirmedBy"], r["delivery"], r["productCode"], r["productName"], r["boxes"], r["unitsPerBox"], r["total"],
                _split_text(r), r["batchCode"], r["barcode"], f"Undone by {r['voided']['by']}: {r['voided']['reason']}" if r["voided"] else "Counted",
            ]
        )
        row = receipt_sheet.max_row
        file = _file_bytes(db, store, actor, r["fileId"]) if photos < MAX_PHOTOS else None
        if file and file["mime"].startswith("image/"):
            try:
                data, iw, ih = jpeg_of(file["bytes"], 320)
                image = SheetImage(io.BytesIO(data))
                image.height = 96
                image.width = min(round(iw / ih * 96), 140)
                receipt_sheet.row_dimensions[row].height = 96 * 0.78
                receipt_sheet.add_image(image, f"A{row}")
                photos += 1
            except Exception:  # noqa: BLE001 - leave the cell empty if the photo can't be read
                pass

    if invoice["fileId"]:
        original = _file_bytes(db, store, actor, invoice["fileId"])
        sheet = book.create_sheet("Invoice document")
        if original and original["mime"].startswith("image/"):
            try:
                data, iw, ih = jpeg_of(original["bytes"], 1400)
                image = SheetImage(io.BytesIO(data))
                image.width, image.height = 700, round(ih / iw * 700)
                sheet.add_image(image, "A1")
            except Exception:  # noqa: BLE001
                _add_row(sheet, ["The invoice image couldn't be read. Open it in Stockroom instead."])
        elif original:
            _add_row(sheet, ["The invoice was uploaded as a PDF. Its pages are in the PDF report."])
    return _save(book)


PROGRESS = {"not-started": "Nothing received yet", "partial": "Partly received", "complete": "All received", "excess": "Too many received"}


def summary_workbook(db, actor: Actor) -> bytes:
    """Every invoice and every product in one workbook, without photos."""
    book = _book()
    invoices = all_summaries(db, actor)
    sheet = book.create_sheet("Invoices")
    _columns(sheet, [("Invoice number", 20), ("Supplier", 34), ("Invoice date", 13), ("Status", 20), ("Ordered", 11), ("Received", 11), ("Pending", 11), ("Excess", 11), ("Received share", 16)])
    for i in invoices:
        t = i["totals"]
        _add_row(
            sheet,
            [i["invoiceNumber"], i["supplier"], format_day(i["invoiceDate"]), "Needs review" if i["status"] == "draft" else PROGRESS[i["progress"]],
             t["ordered"], t["received"], t["pending"], t["excess"], min(t["received"] / t["ordered"], 1) if t["ordered"] else 0]
        )
        sheet.cell(row=sheet.max_row, column=9).number_format = "0%"
    _style_header(sheet)
    _add_progress_bars(sheet, "I", len(invoices))

    product_sheet = book.create_sheet("Products")
    _columns(product_sheet, [("Product code", 18), ("Description", 34), ("Invoices", 10), ("Ordered", 11), ("Received", 11), ("Pending", 11), ("Excess", 11)])
    for p in products(db, actor):
        _add_row(product_sheet, [p["productCode"], p["description"], p["invoiceCount"], p["ordered"], p["received"], p["pending"], p["excess"]])
    _style_header(product_sheet)
    return _save(book)


# ------------------------------------------------------------ packing slip


def _slip(name: str, to: str, facts: list[str], sent: dict) -> tuple[io.BytesIO, "_Writer"]:
    """The start of a sheet that goes with the goods. `sent` is who packed them, and when."""
    out = io.BytesIO()
    canvas = _canvas(out)
    canvas.setTitle(_plain(f"Packing slip: {name}"))
    canvas.setCreator("Stockroom")
    w = _Writer(canvas)
    w.rect(0, w.height - 8, w.width, 8, w.BLUE)
    w.text("Packing slip", w.margin, 11, color=w.SOFT)
    w.y -= 26
    w.text(name, w.margin, 22, bold=True, max_width=w.inner)
    w.y -= 18
    w.text(f"To {to}", w.margin, 12, max_width=w.inner)
    w.y -= 15
    w.text("   -   ".join(facts), w.margin, 9, color=w.SOFT, max_width=w.inner)
    w.y -= 13
    w.text(f"Packed by {sent['name']}, {when(datetime.fromisoformat(sent['at'].replace('Z', '+00:00')))}", w.margin, 9, color=w.SOFT, max_width=w.inner)
    w.y -= 24
    return out, w


def _slip_end(db, store: FileStore, actor: Actor, w: "_Writer", photos: list[tuple[str, str, bool]]) -> None:
    """Where to sign, then the photos: (file id, what is on it, whether it was deleted) for each."""
    from reportlab.lib.utils import ImageReader

    canvas = w.c
    w.y -= 26
    w.room(60)
    half = (w.inner - 30) / 2
    for k, label in enumerate(("Packed by", "Received by (name, signature, date)")):
        x = w.margin + k * (half + 30)
        canvas.setStrokeColor(w.LINE)
        canvas.line(x, w.y - 30, x + half, w.y - 30)
        w.draw(label, x, w.y - 42, 8.5, color=w.SOFT)
    w.y -= 60

    shown = [(id, caption) for id, caption, removed in photos if not removed]
    column, gap, cell_h = 0, 16, 300
    if shown:
        w.new_page()
        w.heading("Photos")
        cell_w = (w.inner - gap) / 2
        for id, caption in shown:
            file = _file_bytes(db, store, actor, id)
            try:
                data, iw, ih = jpeg_of(file["bytes"], 1000) if file else (None, 0, 0)
            except Exception:  # noqa: BLE001
                data = None
            if not data:
                continue
            if column == 0:
                w.room(cell_h + 30)
            x = w.margin + column * (cell_w + gap)
            scale = min(cell_w / iw, cell_h / ih)
            canvas.drawImage(ImageReader(io.BytesIO(data)), x, w.y - cell_h + (cell_h - ih * scale), iw * scale, ih * scale)
            w.draw(w.fit(caption, cell_w, 9, True), x, w.y - cell_h - 14, 9, bold=True)
            column = (column + 1) % 2
            if column == 0:
                w.y -= cell_h + 34
    removed = len(photos) - len(shown)
    if removed:
        if column != 0:
            w.y -= cell_h + 34
        w.paragraph(f"{removed} {'photo was' if removed == 1 else 'photos were'} deleted 72 hours after upload to save space. What was packed is listed above.", 9, w.SOFT)
    canvas.save()


def packing_slip(db, store: FileStore, actor: Actor, challan_id) -> bytes | None:
    """
    One sheet to go with the goods: what was packed in which box, with the photos. Only for a
    confirmed dispatch; None otherwise.
    """
    from .challans import get_challan
    from .dispatch import get_dispatch

    d = get_dispatch(db, actor, challan_id)
    if d["state"] != "dispatched":
        return None
    c = get_challan(db, actor, challan_id)
    facts = [f"Challan date {format_day(c['date'])}", *([f"Sales {c['salesPerson']}"] if c["salesPerson"] else [])]
    out, w = _slip(f"Challan {c['number']}", c["company"] or "company not written", facts, d["confirmed"])

    boxes = [(i, j, b) for i, p in enumerate(d["photos"], start=1) for j, b in enumerate(p["boxes"], start=1)]
    units = sum(p["packed"] for p in d["products"])
    w.heading(f"Products   ({qty(units)} units in {len(boxes)} {'box' if len(boxes) == 1 else 'boxes'})")
    w.table(
        [("Model", 0.32, None), ("Product", 0.53, None), ("Quantity", 0.15, "right")],
        [[_plain(p["model"]), _plain(p["name"] or "-"), qty(p["packed"])] for p in d["products"]],
        size=9.5,
    )
    w.y -= 10
    w.heading("Boxes")
    # One row per product in a box, so a box with many products is never cut short.
    w.table(
        [("Box", 0.1, None), ("Photo", 0.1, None), ("Model", 0.6, None), ("Quantity", 0.2, "right")],
        [
            [str(n) if k == 0 else "", str(i) if k == 0 else "", _plain(item["model"]), qty(item["qty"])]
            for n, (i, j, b) in enumerate(boxes, start=1)
            for k, item in enumerate(b["items"])
        ],
        size=9,
    )

    photos, first = [], 1
    for i, p in enumerate(d["photos"], start=1):
        last = first + len(p["boxes"]) - 1
        photos.append((p["fileId"], f"Photo {i}: " + ("no boxes" if last < first else f"box {first}" if first == last else f"boxes {first} to {last}"), p["removed"]))
        first = last + 1
    _slip_end(db, store, actor, w, photos)
    return out.getvalue()


def bill_slip(db, store: FileStore, actor: Actor, bill_id, dispatch_id) -> tuple[bytes, str] | None:
    """The same sheet for goods sent on a bill: (the PDF, the bill's number), or None when that dispatch isn't there."""
    from .bills import get_bill

    b = get_bill(db, actor, bill_id, None)
    entry = next((s for s in b["sent"] if s["id"] == str(dispatch_id) and not s["undone"]), None)
    if not entry:
        return None
    lines = {l["id"]: l for l in b["lines"]}
    parts = sum(1 for s in b["sent"] if not s["undone"])
    facts = [f"Bill date {format_day(b['date'])}", *([f"Part {parts - [s['id'] for s in b['sent'] if not s['undone']].index(entry['id'])} of this bill"] if parts > 1 or b["state"] == "part" else [])]
    out, w = _slip(f"Bill {b['number']}", b["customer"] or "customer not written", facts, entry["at"])
    w.heading(f"Products   ({qty(sum(i['qty'] for i in entry['items']))} units)")
    w.table(
        [("Code", 0.36, None), ("Product", 0.49, None), ("Quantity", 0.15, "right")],
        [[_plain(l["code"] or l["description"]), _plain((l["product"] or {}).get("name") or (l["description"] if l["code"] else "") or "-"), qty(i["qty"])] for i in entry["items"] for l in [lines[i["line"]]]],
        size=9.5,
    )
    photos = [(p["fileId"], f"Photo {n}: " + (", ".join(f"{qty(i['qty'])} x {_plain(i['name'])}" for i in p["items"]) or "nothing counted"), p["removed"]) for n, p in enumerate(entry["photos"], start=1)]
    _slip_end(db, store, actor, w, photos)
    return out.getvalue(), b["number"]
