import io

from pypdf import PdfReader, PdfWriter
from pypdf.generic import IndirectObject, NameObject
from reportlab.pdfgen.canvas import Canvas

from backend.services.documents import _prefixed_drawings, add_page


def invoice_with_shared_page_size(pages: int = 3) -> bytes:
    """Like the Omron invoices: every page points at one shared page-size object."""
    out = io.BytesIO()
    canvas = Canvas(out, pagesize=(595, 841))
    for i in range(pages):
        canvas.drawString(40, 800, f"Page {i + 1}")
        canvas.showPage()
    canvas.save()
    writer = PdfWriter(clone_from=PdfReader(io.BytesIO(out.getvalue())))
    box = writer.pages[0].mediabox
    shared = writer._add_object(box)
    for page in writer.pages:
        page[NameObject("/MediaBox")] = shared
    result = io.BytesIO()
    writer.write(result)
    return result.getvalue()


def test_invoice_pages_that_share_one_page_size_go_into_a_report():
    source = PdfReader(io.BytesIO(invoice_with_shared_page_size()))
    assert isinstance(source.pages[0].raw_get("/MediaBox"), IndirectObject)
    report = PdfWriter()
    for page in source.pages:
        add_page(report, page)
    assert [(round(float(p.mediabox.width)), round(float(p.mediabox.height))) for p in report.pages] == [(595, 841)] * 3
    out = io.BytesIO()
    report.write(out)
    assert len(PdfReader(io.BytesIO(out.getvalue())).pages) == 3


def test_workbook_pictures_are_written_with_excels_own_prefix():
    from openpyxl import Workbook
    from openpyxl.drawing.image import Image as SheetImage
    from PIL import Image

    book = Workbook()
    picture = io.BytesIO()
    Image.new("RGB", (20, 20), "red").save(picture, "PNG")
    book.active.add_image(SheetImage(io.BytesIO(picture.getvalue())), "A1")
    out = io.BytesIO()
    book.save(out)
    import zipfile

    fixed = zipfile.ZipFile(io.BytesIO(_prefixed_drawings(out.getvalue())))
    drawing = fixed.read("xl/drawings/drawing1.xml").decode()
    placement = "http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"
    assert drawing.startswith("<xdr:wsDr ") and f'xmlns:xdr="{placement}"' in drawing and "<xdr:oneCellAnchor>" in drawing and "<a:blip " in drawing
    # Every prefix it uses is declared, or Excel calls the file damaged and drops the pictures.
    from xml.etree import ElementTree

    assert ElementTree.fromstring(drawing).tag == f"{{{placement}}}wsDr"
    from openpyxl import load_workbook

    assert len(load_workbook(io.BytesIO(_prefixed_drawings(out.getvalue()))).active._images) == 1
