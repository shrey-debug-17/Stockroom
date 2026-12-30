"""
Which of a bill's products a photo shows, and how many. The phone finds the labels, reads them and
the barcodes (client/src/ocr/products.ts); here each label is matched to a product on the bill.

Only a code that is really on the label counts by itself, or a product number in its barcode that is
known. A label that names another product, or a code one character away ("E5CC-QX2ASM-802" for "-800",
which is a different product), is left for a person to say: catching exactly that is what the photo is for.
"""

from typing import Literal, NamedTuple

from .js import bounded, re
from .label_parser import parse_label
from .quantity import UNIT, normalise_unit, round_qty
from .reconcile import loose_code
from .remark import slip


class Match(NamedTuple):
    id: str | None
    """The product on the bill that the label is, or is close to."""
    how: Literal["barcode", "code", "near", "other", ""]
    """"near": one character off. "other": a product that isn't on the bill. "": nothing could be told."""
    read: str
    """What the label says, for "near" and "other"."""


def gtins(code: str) -> set[str]:
    """
    The product numbers (EAN, UPC) in what a barcode or QR code holds, told by their check digit. The
    rest of a QR code is often a serial or lot number, which says nothing about another box.
    """
    out = set()
    for digits in re.findall(r"(?<!\d)\d{12,14}(?!\d)", bounded(code)):
        body = digits[:-1][::-1]
        if (10 - sum(int(d) * (3 if i % 2 == 0 else 1) for i, d in enumerate(body)) % 10) % 10 == int(digits[-1]):
            out.add(digits.lstrip("0"))
    return out


_DOUBLED = [(re.compile(f"{a}{b}|{b}{a}", re.I), b) for a, b in (("S", "5"), ("O", "0"), ("[IL]", "1"), ("Z", "2"), ("B", "8"), ("G", "6"))]


def _undoubled(text: str) -> str:
    """Text where a letter and the digit it looks like were both read, and one of them is printed: "ES5CC" for "E5CC"."""
    for pair, digit in _DOUBLED:
        text = pair.sub(digit, text)
    return text


def _words(text: str) -> dict[str, str]:
    """Folded words of the text, and neighbours joined, as a printed code can have a gap in it: {folded: as printed}."""
    out: dict[str, str] = {}
    for line in bounded(text).split("\n"):
        words = [w for w in re.split(r"[\s,;:()\[\]|]+", line) if loose_code(w)]
        for size in (1, 2, 3):
            for i in range(len(words) - size + 1):
                out.setdefault("".join(map(loose_code, words[i : i + size])), " ".join(words[i : i + size]))
    return out


class _Printed:
    """What is printed on a label, for looking codes up in it."""

    def __init__(self, text: str, barcodes: list[str]):
        self.barcodes = {number for b in barcodes for number in gtins(b)}
        printed = bounded(text)
        self.lines = [f for f in map(loose_code, [*printed.split("\n"), *barcodes]) if f]
        self.wholes = ["".join(self.lines), "".join(map(loose_code, _undoubled(printed).split("\n")))]
        self.lines += [f for f in map(loose_code, _undoubled(printed).split("\n")) if f]

    def has(self, code: str) -> bool:
        # A code broken over two lines is only looked for when it's long: short ones turn up by chance.
        return any(code in l for l in self.lines) or (len(code) >= 9 and any(code in w for w in self.wholes))

    def by_barcode(self, goods: list[dict]) -> set[str]:
        return {g["id"] for g in goods if self.barcodes & set(g.get("barcodes", []))}

    def codes(self, goods: list[dict]) -> list[tuple[int, str, str]]:
        """[(length, product, code)] of the bill's products, the longest first."""
        return sorted(((len(c), g["id"], c) for g in goods for c in g["codes"] if len(c) >= 4 and self.has(c)), reverse=True)

    def foreign(self, others: dict[str, str]) -> list[str]:
        return sorted((c for c in others if len(c) >= 5 and self.has(c)), key=lambda c: (-len(c), c))


def which(text: str, barcodes: list[str], goods: list[dict], others: dict[str, str]) -> Match:
    """
    What one label is. `goods`: {id, codes, barcodes}, the bill's products with their folded codes and
    the product numbers their barcodes are known to hold (gtins).
    `others`: every other product in stock, {folded code: as it is written}.
    """
    label = _Printed(text, barcodes)
    by_barcode = label.by_barcode(goods)
    own, foreign = label.codes(goods), label.foreign(others)
    if len(by_barcode) == 1:
        # Unless the print names another product of the bill: then a person has to look.
        says = by_barcode & {id for _, id, _ in own}
        return Match(next(iter(by_barcode)), "barcode", "") if says or not own else Match(None, "", "")
    # The longer code is the label's: "S8VK-C12024" also stands inside the label of "S8VK-C12024-B1".
    if foreign and (not own or len(foreign[0]) > own[0][0]):
        return Match(None, "other", others[foreign[0]])
    if own:
        best = {id for n, id, _ in own if n == own[0][0]}
        return Match(next(iter(best)), "code", "") if len(best) == 1 else Match(None, "", "")

    # One character off, where a single product of the bill is that close.
    words = {w: shown for w, shown in {**_words(_undoubled(text)), **_words(text)}.items() if len(w) >= 7}
    near = {g["id"]: shown for g in goods for c in g["codes"] if len(c) >= 8 for w, shown in words.items() if abs(len(w) - len(c)) <= 1 and slip(w, c) <= 1}
    if len(near) == 1:
        id, shown = next(iter(near.items()))
        return Match(id, "near", shown[:60])
    return Match(None, "", "")


def _units_printed(text: str) -> float | None:
    """The quantity in one box, where the label prints it in single units."""
    printed = parse_label(text)["printed"]
    if printed and (printed["unit"] is None or normalise_unit(printed["unit"]) == UNIT) and 0 < printed["quantity"] <= 10_000:
        return printed["quantity"]
    return None


def _per_box(texts: list[str], boxes: int, known: float | None, left: float) -> tuple[float, str]:
    """
    Units in one box: as printed on its label, or else as it was last received. That was perhaps a
    carton of 10, and here are 4 single ones: then a label is one unit, if so many are on the bill.
    """
    amounts = [n for n in map(_units_printed, texts) if n]
    if amounts:
        return max(set(amounts), key=amounts.count), "printed"
    if known and known > 1 and not boxes <= left < boxes * known:
        return known, "known"
    return 1, "assumed"


def _same_number(matches: list[Match], numbers: list[set[str]]) -> list[Match]:
    """
    A product number in a barcode is the same on every box of a product. So one label that could be read
    tells what the others with its number are, unless two that were read say different things.
    """
    out = list(matches)
    for sure in (("code", "other"), ("near",)):
        told: dict[str, dict[tuple, Match]] = {}
        for match, own in zip(out, numbers):
            if match.how in sure:
                for n in own:
                    told.setdefault(n, {}).setdefault((match.id, match.read if match.how == "other" else ""), match)
        for i, own in enumerate(numbers):
            said = {key: m for n in own for key, m in told.get(n, {}).items()}
            if len(said) == 1 and (out[i].how == "" or (out[i].how == "near" and "code" in sure)):
                out[i] = next(iter(said.values()))
    return out


def _named_alike(texts: list[str]) -> list[str]:
    """The code each label shows, for labels of a product nothing is known about, or "". Two must show the same: a single one can be misread."""
    codes = [parse_label(t)["productCode"] for t in texts]
    codes = [c if len(loose_code(c)) >= 7 and len(re.findall(r"\d", c)) >= 2 and re.search(r"[A-Z]", c) else "" for c in codes]
    folded = [loose_code(c) for c in codes]
    return [codes[folded.index(f)] if f and folded.count(f) > 1 else "" for f in folded]


def identify(reading: dict, goods: list[dict], others: dict[str, str]) -> dict:
    """
    {items: [{id, boxes, perBox, perBoxFrom, qty}], unknown: [{read, boxes, like, qty}], unread, counted} from a photo.
    `reading`: {text, labels: [{text, codes}], codes: [text], boxes: n}. `goods` also carry perBox, the
    units in a box as last received, and `left`, how many the bill still has to send. `like` is the
    product an unsure label is close to.

    One label is one box. `unread` labels say nothing. In a photo of one product they are counted as that
    product, for a person to confirm (`counted`); with several products in it they aren't counted.
    """
    seen: dict[str, list[str]] = {}
    unsure: dict[str, tuple[Match, list[str], list[str]]] = {}
    unread = 0

    def sort(match: Match, text: str) -> bool:
        if match.how in ("barcode", "code"):
            seen.setdefault(match.id, []).append(text)
        elif match.how:
            # One question for all labels close to a product, however each was read.
            _, reads, texts = unsure.setdefault(match.id or f"other:{match.read}", (match, [], []))
            texts.append(text)
            if match.read not in reads:
                reads.append(match.read)
        return match.how != ""

    labels = reading["labels"]
    numbers = [{n for c in l.get("codes", []) for n in gtins(c)} for l in labels]
    matches = _same_number([which(l["text"], l.get("codes", []), goods, others) for l in labels], numbers)
    names = iter(_named_alike([l["text"] for l, m in zip(labels, matches) if not m.how]))
    for label, match in zip(labels, matches):
        if not match.how and (name := next(names)):
            match = Match(None, "other", name)
        unread += not sort(match, label["text"])

    if not seen and not unsure:
        # No label was found by its shape (a bag, a bare product), or none could be read by itself: every
        # code anywhere on the photo, but for one that is only a part of a longer one.
        everything = "\n".join([reading["text"], *(l["text"] for l in labels)])
        codes = [*reading.get("codes", []), *(c for l in labels for c in l.get("codes", []))]
        photo = _Printed(everything, codes)
        own, foreign = photo.codes(goods), photo.foreign(others)
        printed = [*(c for _, _, c in own), *foreign]
        for id in dict.fromkeys([*photo.by_barcode(goods), *(id for _, id, c in own if not any(c != o and c in o for o in printed))]):
            seen[id] = [everything]
        for c in foreign:
            if not any(c != o and c in o for o in printed):
                sort(Match(None, "other", others[c]), everything)
        if not seen and not unsure:
            sort(which(everything, codes, goods, others), everything)
        # Which label it was is not known, so the labels stay to be looked at, but for one.
        unread = max(unread - 1, 0) if seen or unsure else unread

    of = {g["id"]: g for g in goods}
    # A label that says nothing but has a barcode number none of the read ones has is perhaps something else.
    read = {n for match, own in zip(matches, numbers) if match.how for n in own}
    only_one = len(seen) == 1 and not unsure and not any(own and not own & read for match, own in zip(matches, numbers) if not match.how)
    items = []
    for id, texts in seen.items():
        boxes = len(texts)
        if only_one:
            # The model and the codes count a box with two stickers once. The other ways count labels.
            boxes = reading["boxes"] if reading.get("sure") else max(boxes, reading.get("boxes") or 0, len(labels))
        per_box, source = _per_box(texts, boxes, of[id].get("perBox"), of[id].get("left", 0))
        items.append({"id": id, "boxes": boxes, "perBox": per_box, "perBoxFrom": source, "qty": round_qty(boxes * per_box)})
    order = {g["id"]: n for n, g in enumerate(goods)}
    items.sort(key=lambda i: order[i["id"]])
    unknown = []
    for match, reads, texts in unsure.values():
        g = of.get(match.id, {})
        per_box = _per_box(texts, len(texts), g.get("perBox"), g.get("left", 0))[0]
        unknown.append({"read": ", ".join(reads[:3]), "boxes": len(texts), "like": match.id, "qty": round_qty(len(texts) * per_box)})
    return {"items": items, "unknown": unknown, "unread": unread, "counted": only_one}
