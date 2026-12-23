"""The small copy of a photo that cards show: made once, kept beside the original, and gone with it."""

import io
import random
from datetime import timedelta

import pytest
from bson import ObjectId
from gridfs.errors import NoFile
from PIL import Image

from backend.core import now
from backend.services import files
from backend.services.cleanup import remove_old_photos

from .conftest import confirmed_invoice, item

SIGNED_OUT = 401


def photo(seed: int, size: tuple[int, int] = (1500, 2000), kind: str = "JPEG") -> bytes:
    """Speckled like a real photo, so that it weighs as much as one."""
    dots = random.Random(seed).randbytes(size[0] // 4 * (size[1] // 4) * 3)
    out = io.BytesIO()
    Image.frombytes("RGB", (size[0] // 4, size[1] // 4), dots).resize(size, Image.BICUBIC).save(out, kind)
    return out.getvalue()


def upload(person, data: bytes, query: str = "?for=photo") -> str:
    response = person.send("POST", f"/api/files{query}", content=data, headers={"x-file-name": "box.jpg"})
    assert response.status_code == 201, response.text
    return response.json()["id"]


def stored(server, id: str) -> list[str]:
    """How the contents kept for a file end: the original, and its small copy."""
    key = server.db.files.find_one({"_id": ObjectId(id)})["storageKey"]
    out = []
    for end in ("", files.SMALL):
        try:
            server.store.get(key + end)
            out.append(end)
        except (FileNotFoundError, NoFile):
            pass
    return out


def small(person, id: str):
    return person.send("GET", f"/api/files/{id}?size=small")


def test_a_card_gets_a_small_copy_the_browser_may_keep(server):
    owner, _ = server.team()
    data = photo(1)
    id = upload(owner, data)
    assert stored(server, id) == ["", files.SMALL]  # made right after the upload, before anyone looks
    response = small(owner, id)
    picture = Image.open(io.BytesIO(response.content))
    assert response.headers["content-type"] == "image/jpeg" and picture.size == (750, 1000)
    assert len(response.content) < len(data) / 3
    assert response.headers["cache-control"] == "private, max-age=604800, immutable"
    # Zooming in asks for the original, which is untouched and, as before, not kept by the browser.
    whole = owner.send("GET", f"/api/files/{id}")
    assert whole.content == data and "no-store" in whole.headers["cache-control"]


def test_the_copy_of_an_earlier_photo_is_made_once(server, monkeypatch):
    owner, _ = server.team()
    id = upload(owner, photo(2), query="")  # as every photo was uploaded before there were small copies
    assert stored(server, id) == [""]
    made, real = [], files.jpeg_of
    monkeypatch.setattr(files, "jpeg_of", lambda *a, **k: made.append(1) or real(*a, **k))
    first, second = small(owner, id), small(owner, id)
    assert first.content == second.content and made == [1]
    assert stored(server, id) == ["", files.SMALL]


def test_many_people_opening_a_photo_at_the_same_moment(server, together):
    owner, member = server.team()
    id = upload(owner, photo(3), query="")
    answers = together(*[lambda p=p: small(p, id) for p in (owner, member) * 4])
    assert all(a.status_code == 200 for a in answers) and len({a.content for a in answers}) == 1
    assert stored(server, id) == ["", files.SMALL]


def test_a_small_copy_is_as_private_as_its_photo(server):
    owner, member = server.team()
    stranger, _ = server.team()
    id = upload(owner, photo(4))
    assert small(member, id).status_code == 200
    assert small(stranger, id).status_code == 404
    assert small(server.person(), id).status_code == SIGNED_OUT
    assert "immutable" not in small(stranger, id).headers.get("cache-control", "")


def test_the_small_copy_goes_with_its_photo(server):
    owner, _ = server.team()
    invoice = confirmed_invoice(owner, "SMALL-1")
    batch = owner.call("receiving.createBatch", name="Dock", invoiceId=invoice["id"])
    id = upload(owner, photo(5))
    card = owner.call("receiving.addItem", batchId=batch, fileId=id)
    owner.call("receiving.confirm", **item(card, invoice["lines"][0]["id"]), acceptDuplicate=False)
    assert stored(server, id) == ["", files.SMALL]
    remove_old_photos(server.db, server.store, now() + timedelta(hours=73))
    assert stored(server, id) == []
    assert small(owner, id).status_code == 404


def test_a_photo_deleted_while_its_copy_is_made_leaves_nothing_behind(server, monkeypatch):
    owner, _ = server.team()
    id = upload(owner, photo(6), query="")
    file = server.db.files.find_one({"_id": ObjectId(id)})
    real = files.jpeg_of

    def deleted_meanwhile(*args, **kwargs):
        server.db.files.update_one({"_id": file["_id"]}, {"$set": {"removedAt": now()}})
        server.store.remove(file["storageKey"])
        return real(*args, **kwargs)

    monkeypatch.setattr(files, "jpeg_of", deleted_meanwhile)
    small(owner, id)
    assert stored(server, id) == []


@pytest.mark.parametrize(
    ("data", "mime"),
    [
        (photo(7, (400, 300)), "image/jpeg"),  # small already
        (b"\xff\xd8\xff" + b"damaged" * 40_000, "image/jpeg"),  # starts like a photo and isn't one
        (b"%PDF-1.4\n" + b"%" * 200_000, "application/pdf"),
    ],
    ids=["small already", "damaged", "a PDF"],
)
def test_what_has_no_small_copy_comes_as_it_is(server, data, mime):
    owner, _ = server.team()
    id = upload(owner, data)
    response = small(owner, id)
    assert response.status_code == 200 and response.content == data and response.headers["content-type"] == mime
    assert stored(server, id) == [""]


def test_a_photo_is_still_shown_when_its_copy_cannot_be_kept(server, monkeypatch):
    """The free database is full: nothing more can be stored, but looking at a photo still works."""
    owner, _ = server.team()
    id = upload(owner, photo(8), query="")
    monkeypatch.setattr(server.store, "put", lambda *_: (_ for _ in ()).throw(RuntimeError("you are over your space quota")))
    response = small(owner, id)
    assert response.status_code == 200 and Image.open(io.BytesIO(response.content)).size == (750, 1000)


def test_a_sideways_phone_photo_stands_upright(server):
    """A photo straight from a phone's gallery says which way is up in a tag."""
    owner, _ = server.team()
    out = io.BytesIO()
    exif = Image.Exif()
    exif[0x0112] = 6
    Image.open(io.BytesIO(photo(9, (2000, 1500)))).save(out, "JPEG", exif=exif)
    picture = Image.open(io.BytesIO(small(owner, upload(owner, out.getvalue())).content))
    assert picture.size == (750, 1000)


def test_photos_kept_in_the_database(server):
    """As on Render, where the disk is wiped at every restart."""
    store = files.MongoFileStore(server.db.file_bucket)
    data, key = photo(10), f"{ObjectId()}/00000000-0000-4000-8000-000000000001"
    record = {"_id": ObjectId(), "mime": "image/jpeg", "size": len(data), "storageKey": key}

    def kept() -> list[str]:
        return sorted(f.filename.removeprefix(key) for f in server.db.file_bucket().find({"filename": {"$in": [key, key + files.SMALL]}}))

    store.put(key, data)
    first = files.small_copy(server.db, store, record)
    assert Image.open(io.BytesIO(first)).size == (750, 1000) and files.small_copy(server.db, store, record) == first
    assert kept() == ["", files.SMALL] and store.get(key) == data
    store.remove(key)
    assert kept() == []
    store.remove(key)


def test_files_on_disk_keep_their_small_copies_too(tmp_path):
    store = files.LocalFileStore(str(tmp_path))
    key = f"{ObjectId()}/00000000-0000-4000-8000-000000000000"
    store.put(key, b"photo")
    store.put(key + files.SMALL, b"small")
    assert store.get(key + files.SMALL) == b"small"
    store.remove(key)
    store.remove(key)  # already gone is fine
    assert not [f for f in tmp_path.rglob("*") if f.is_file()]
    with pytest.raises(ValueError):
        store.get(key + ".other")
