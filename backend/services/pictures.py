"""
Opening photos and logos people uploaded. A small file can hold a huge picture: a few hundred
kilobytes can unpack to more memory than the whole server has. So a picture's size is checked
before it's unpacked, and photos are unpacked at no more than the size that's needed.
"""

import io

MAX_PIXELS = 30_000_000
"""The most a picture may have once it is unpacked. A 12-megapixel phone photo has 12 million."""


def open_picture(data: bytes, long_side: int):
    """The picture, upright and no longer than `long_side`. Raises ValueError when it can't be opened."""
    from PIL import Image, ImageOps

    try:
        image = Image.open(io.BytesIO(data))
        # A JPEG can be unpacked at a half, a quarter or an eighth of its size, straight from the file.
        image.draft("RGB", (long_side, long_side))
        if image.width * image.height > MAX_PIXELS:
            raise ValueError("That picture is too large to open.")
        image.thumbnail((long_side, long_side), Image.LANCZOS)
        return ImageOps.exif_transpose(image)
    except ValueError:
        raise
    except Exception as error:  # noqa: BLE001 - Pillow raises many kinds for a damaged file
        raise ValueError("That picture couldn't be read.") from error


def jpeg_of(data: bytes, long_side: int, quality: int = 72, progressive: bool = False) -> tuple[bytes, int, int]:
    """
    A smaller JPEG of it. Returns (bytes, width, height). On a slow connection a progressive one
    shows the whole picture at once and gets sharper, instead of filling in from the top.
    """
    image = open_picture(data, long_side).convert("RGB")
    out = io.BytesIO()
    image.save(out, "JPEG", quality=quality, optimize=True, progressive=progressive)
    return out.getvalue(), image.width, image.height
