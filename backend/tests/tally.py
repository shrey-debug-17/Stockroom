"""A bill laid out as Tally Prime prints it, for the tests. Every company, number and price in it is made up."""

import io

A = [("E5CC-QX2ASM-800", "Temperature Controller", 5), ("MY2N-GS-R DC24", "Relay 24VDC", 70), ("S8VK-C12024", "Power Supply 120W", 5)]


def tally_bill(items: list[tuple], number: str = "EX/26-27/0123", date: str = "24-Dec-26", buyer: str = "ACME CONTROLS", seller: str = "EXAMPLE AUTOMATION", copies: int = 1, total: bool = True, unit: str = "Nos") -> bytes:
    """`items`: (code, what it is, quantity, serial numbers or nothing)."""
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen.canvas import Canvas

    width, height = A4
    out = io.BytesIO()
    c = Canvas(out, pagesize=A4)

    def put(x, y, text, bold=False, size=8.5, align="left"):
        c.setFont("Helvetica-Bold" if bold else "Helvetica", size)
        {"left": c.drawString, "right": c.drawRightString, "center": c.drawCentredString}[align](x, y, text)

    for copy in range(copies):
        put(width / 2, height - 34, "Tax Invoice", True, 11, "center")
        put(330, height - 34, ("(ORIGINAL FOR RECIPIENT)", "(DUPLICATE FOR TRANSPORTER)", "(TRIPLICATE FOR SUPPLIER)")[copy], size=8)
        top = height - 50
        put(36, top - 11, seller, True, 10)
        for k, text in enumerate(["12, Sample Estate, Near Example Bridge", "Vadodara 390001", "GSTIN/UIN: 24ABCDE1234F1Z5", "State Name :  Gujarat, Code : 24"]):
            put(36, top - 22 - k * 10.5, text)
        boxes = [(("Invoice No.", number), ("Dated", date)), (("Delivery Note", ""), ("Mode/Terms of Payment", "30 Days")), (("Buyer's Order No.", "PO-7781"), ("Dated", "20-Dec-26"))]
        for k, row in enumerate(boxes):
            for (label, value), x in zip(row, (303, 433)):
                put(x, top - k * 24 - 9, label, size=8)
                put(x, top - k * 24 - 20, value, True, 9)
        for k, label in enumerate(("Consignee (Ship to)", "Buyer (Bill to)")):
            y = top - 80 - k * 66
            put(36, y - 10, label, size=8)
            put(36, y - 21, buyer, True, 9.5)
            put(36, y - 32, "Plot 45, Sample GIDC, Phase 2")
            put(36, y - 42, "GSTIN/UIN              : 24ZYXWV9876K1Z3")
        y = top - 230
        for x, text in ((38, "Sl"), (120, "Description of Goods"), (250, "HSN/SAC"), (315, "Quantity"), (390, "Rate"), (430, "per"), (520, "Amount")):
            put(x, y, text)
        y -= 26
        for n, (code, what, qty, *serials) in enumerate(items, start=1):
            put(46, y, str(n), align="right")
            put(62, y, code, True)
            put(268, y, "85389000", align="center")
            put(352, y, f"{qty:g} {unit}", True, align="right")
            put(424, y, "100.00", align="right")
            put(434, y, unit, align="center")
            put(558, y, f"{qty * 100:.2f}", True, align="right")
            y -= 10.5
            if what:
                put(72, y, what, size=8)
                y -= 10.5
            for lot in serials:
                put(72, y, "S.No. " + ", ".join(lot), size=7.5)
                y -= 10
        y -= 8
        for tax in ("Output CGST 9%", "Output SGST 9%"):
            put(258, y, tax, align="right")
            put(558, y, "45.00", True, align="right")
            y -= 10.5
        y -= 10
        put(258, y, "Total", size=9, align="right")
        if total:
            put(352, y, f"{sum(i[2] for i in items):g} {unit}", True, 9, "right")
        put(558, y, "Rs. 1,180.00", True, 9.5, "right")
        put(36, y - 19, "Amount Chargeable (in words)", size=8)
        put(36, y - 30, "INR One Thousand One Hundred Eighty Only", True, 9)
        c.showPage()
    c.save()
    return out.getvalue()
