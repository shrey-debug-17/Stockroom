"""Who may see and change what: signed-out visitors, other teams, members and owners."""

import json

import pytest

from backend.api.check import ID, Bool, List, Nothing, Nullable, Num, Obj, OneOf, Optional, Str
from backend.api.procedures import PROCEDURES

from .conftest import Refused, confirmed_invoice, dispatch, item, png, receive, today
from .tally import tally_bill

OPEN = {"auth.me", "auth.signup", "auth.register", "auth.login", "auth.logout", "auth.resetPassword"}
OWNER_ONLY = {
    "auth.replaceInviteCode", "auth.createEmailKey", "auth.turnOffEmail", "team.block", "team.remove", "team.resetCode", "team.storage",
    "team.activity", "team.signins", "challans.remove", "challans.undoReturn", "challans.undoSale", "challans.closeWithoutBill", "dispatch.markSent", "dispatch.undo", "bills.undo", "stock.fix",
}


@pytest.fixture(scope="module")
def teams(server):
    """A team with one of everything, and a stranger from another team."""
    owner, member = server.team()
    invoice = confirmed_invoice(owner, "ACCESS-1")
    file = owner.upload(png(1))
    draft = owner.call("invoices.create", fileId=file)
    counted = receive(owner, invoice)
    batch = owner.call("receiving.createBatch", name="Open delivery", invoiceId=invoice["id"])
    photo = owner.call("receiving.addItem", batchId=batch, fileId=owner.upload(png(2)))
    owner.register([f"{today()},AC-1,ACME,B2PB-B1D,,2,FOR TRIAL,RAVI", f"{today()},AC-2,ACME,B2PB-B1D,,1,FOR TRIAL,RAVI", f"{today()},AC-3,ACME,B2PB-B1D,,1,FOR TRIAL,RAVI",
                    f"{today()},AC-4,ACME,B2PB-B1D,,4,BILL DONE,RAVI", f"{today()},AC-5,ACME,B2PB-B1D,,1,LOOK AT THIS,RAVI"])
    challans = {c["number"]: c["id"] for c in owner.call("challans.list")["challans"]}
    dispatch(owner, challans["AC-1"])
    packing = owner.call("dispatch.addPhoto", challanId=challans["AC-2"], fileId=owner.upload(png(3)))
    box = owner.call("dispatch.addBox", challanId=challans["AC-2"], photoId=packing)
    key = owner.call("dispatch.get", challanId=challans["AC-2"])["products"][0]["key"]
    owner.call("dispatch.addItem", challanId=challans["AC-2"], photoId=packing, boxId=box, key=key, qty=1)
    trial = {"id": challans["AC-4"], "items": [{"key": key, "qty": 1}], "note": ""}
    owner.call("challans.recordReturn", **trial)
    closing = add_bill(owner, "AC-B1", 1, trial["id"])
    owner.call("bills.closeTrial", id=closing["id"], version=closing["version"], challanId=trial["id"], items=[{"key": key, "line": closing["lines"][0]["id"], "qty": 1}])
    history = {e["what"]: e["id"] for e in owner.call("challans.get", id=trial["id"])["history"]}
    direct = add_bill(owner, "AC-B2", 3)
    for qty in (1, 2):
        shot = owner.call("bills.addPhoto", id=direct["id"], fileId=owner.upload(png(20 + qty)))
        owner.call("bills.setPhoto", id=direct["id"], photoId=shot, items=[{"line": direct["lines"][0]["id"], "qty": qty}])
        if qty == 1:
            owner.call("bills.confirm", id=direct["id"], items=[{"line": direct["lines"][0]["id"], "qty": 1}], part=True)
    sent = owner.call("bills.get", id=direct["id"], challanId=None)["sent"][0]["id"]
    member_id = next(m["id"] for m in owner.call("auth.account")["members"] if not m["you"])
    ids = {
        "invoice": invoice["id"], "line": invoice["lines"][0]["id"], "draft": draft, "file": file, "batch": batch, "photo": photo, "counted": counted,
        "challan": challans["AC-2"], "sent": challans["AC-1"], "packing": packing, "box": box, "key": key, "member": member_id,
        "product": owner.call("stock.list")["products"][0]["key"], "supplier": "acme",
        "trial": trial["id"], "return": history["returned"], "sale": history["sold"], "unsorted": challans["AC-5"],
        "bill": direct["id"], "billLine": direct["lines"][0]["id"], "shot": shot, "billSent": sent, "closing": closing["id"], "spare": add_bill(owner, "AC-B3", 1)["id"],
    }
    stranger = server.join()
    return owner, member, stranger, ids


def add_bill(p, number: str, qty: int, trial: str = "") -> dict:
    response = p.send("POST", "/api/bills" + (f"?trial={trial}" if trial else ""), content=tally_bill([("B2PB-B1D", "", qty)], number=number, buyer="ACME"))
    assert response.status_code == 201, response.text
    return p.call("bills.get", id=response.json()["id"], challanId=None)


def calls(ids: dict) -> dict[str, dict]:
    """Every call that names a record, as someone in the team would make it."""
    part = [{"line": ids["billLine"], "qty": 2}]
    place = {"challanId": ids["challan"], "photoId": ids["packing"], "boxId": ids["box"]}
    form = {"id": ids["draft"], "version": 1, "supplier": "X", "invoiceNumber": "1", "invoiceDate": "2026-12-01", "lines": []}
    return {
        "invoices.get": {"id": ids["invoice"]},
        "invoices.create": {"fileId": ids["file"]},
        "invoices.applyReading": {"id": ids["draft"], "replace": True, "text": {"full": "Invoice No. 7"}},
        "invoices.save": form,
        "invoices.confirm": form,
        "invoices.reopen": {"id": ids["invoice"]},
        "invoices.discard": {"id": ids["draft"]},
        "suppliers.get": {"key": ids["supplier"]},
        "suppliers.setWebsite": {"key": ids["supplier"], "website": "acme.com"},
        "suppliers.setLogo": {"key": ids["supplier"], "fileId": ids["file"]},
        "suppliers.removeLogo": {"key": ids["supplier"]},
        "stock.product": {"key": ids["product"]},
        "challans.get": {"id": ids["challan"]},
        "challans.remove": {"id": ids["challan"]},
        "challans.choose": {"ids": [ids["unsorted"]], "remark": "LOOK AT THIS", "kind": "trial", "note": ""},
        "challans.recordReturn": {"id": ids["trial"], "items": [{"key": ids["key"], "qty": 1}], "note": ""},
        "challans.undoReturn": {"id": ids["trial"], "returnId": ids["return"]},
        "challans.undoSale": {"id": ids["trial"], "saleId": ids["sale"]},
        "challans.closeWithoutBill": {"ids": [ids["trial"]]},
        "bills.get": {"id": ids["bill"]},
        "bills.applyReading": {"id": ids["bill"], "text": {"full": "Invoice No. 7"}},
        "bills.save": {"id": ids["spare"], "version": 1, "number": "1", "date": "2026-12-01", "customer": "X", "lines": [{"code": "X-1", "description": "", "qty": 1, "productKey": None, "chosen": False}]},
        "bills.discard": {"id": ids["spare"]},
        "bills.useForTrial": {"id": ids["spare"], "challanId": ids["trial"]},
        "bills.dispatchRest": {"id": ids["closing"]},
        "bills.closeTrial": {"id": ids["closing"], "version": 2, "challanId": ids["trial"], "items": [{"key": ids["key"], "line": ids["billLine"], "qty": 1}]},
        "bills.addPhoto": {"id": ids["bill"], "fileId": ids["file"]},
        "bills.readPhoto": {"id": ids["bill"], "photoId": ids["shot"], "text": "B2PB-B1D", "labels": [{"text": "B2PB-B1D", "codes": []}], "codes": []},
        "bills.setPhoto": {"id": ids["bill"], "photoId": ids["shot"], "items": part},
        "bills.settleLabel": {"id": ids["bill"], "photoId": ids["shot"], "read": "X", "line": ids["billLine"]},
        "bills.removePhoto": {"id": ids["bill"], "photoId": ids["shot"]},
        "bills.confirm": {"id": ids["bill"], "items": part, "part": True},
        "bills.undo": {"id": ids["bill"], "dispatchId": ids["billSent"]},
        "team.block": {"userId": ids["member"], "blocked": True},
        "team.remove": {"userId": ids["member"]},
        "team.resetCode": {"userId": ids["member"]},
        "dispatch.get": {"challanId": ids["challan"]},
        "dispatch.addPhoto": {"challanId": ids["challan"], "fileId": ids["file"]},
        "dispatch.removePhoto": {"challanId": ids["challan"], "photoId": ids["packing"]},
        "dispatch.addBox": {"challanId": ids["challan"], "photoId": ids["packing"]},
        "dispatch.removeBox": place,
        "dispatch.addItem": {**place, "key": ids["key"], "qty": 1},
        "dispatch.removeItem": {**place, "key": ids["key"]},
        "dispatch.confirm": {"challanId": ids["challan"]},
        "dispatch.undo": {"challanId": ids["sent"]},
        "dispatch.markSent": {"challanIds": [ids["challan"]]},
        "receiving.batch": {"id": ids["batch"]},
        "receiving.createBatch": {"name": "x", "invoiceId": ids["invoice"]},
        "receiving.linkBatch": {"batchId": ids["batch"], "invoiceId": None},
        "receiving.addItem": {"batchId": ids["batch"], "fileId": None},
        "receiving.applyReading": {"photoId": ids["photo"], "text": "Model B2PB-B1D", "barcode": ""},
        "receiving.saveItem": item(ids["photo"], ids["line"]),
        "receiving.discardItem": {"photoId": ids["photo"]},
        "receiving.confirm": {**item(ids["photo"], ids["line"]), "acceptDuplicate": False},
        "receiving.void": {"photoId": ids["counted"], "reason": "x"},
    }


# Calls that name no record: they only ever answer about the caller's own team.
OWN_LISTS = {"invoices.list": {"search": ""}, "receiving.batches": {"invoiceId": None}, "suppliers.list": {}, "stock.list": {}, "stock.check": {}, "challans.list": {}, "challans.trials": {"show": "all", "search": ""}, "challans.toChoose": {}, "challans.waiting": {}, "bills.list": {"search": ""}, "reports.overview": {}, "reports.products": {}, "reports.training": {}, "auth.account": {}, "team.activity": {}, "team.signins": {}, "team.storage": {}}
OWN_CHANGES = {"auth.changePassword", "auth.replaceInviteCode", "auth.createEmailKey", "auth.turnOffEmail", "stock.fix", "invoices.tryReading"}


def everything(server, team_id) -> str:
    """All a team's records, to see that nothing changed."""
    return json.dumps(
        {name: sorted(str(sorted(d.items(), key=str)) for d in getattr(server.db, name).find({"teamId": team_id})) for name in ("invoices", "batches", "photos", "receipts", "suppliers", "products", "stock", "stock_moves", "challans", "dispatches", "bills", "files", "users")}
    )


def test_every_call_is_covered_here():
    """A new call has to be added to one of the lists above, so it can't be left untested."""
    known = OPEN | set(calls({k: "" for k in ("invoice", "line", "draft", "file", "batch", "photo", "counted", "challan", "sent", "packing", "box", "key", "member", "product", "supplier", "trial", "return", "sale", "unsorted", "bill", "billLine", "shot", "billSent", "closing", "spare")})) | set(OWN_LISTS) | OWN_CHANGES
    assert set(PROCEDURES) == known


def test_signed_out_visitors_get_nothing(server, teams):
    _, _, _, ids = teams
    for name, procedure in PROCEDURES.items():
        assert procedure.signed_in == (name not in OPEN)
        if name in OPEN:
            continue
        for cookie in ("", "stockroom_session=made-up", "stockroom_session="):
            p = server.person()
            p.cookie = cookie
            response = p.raw(name, json.dumps(calls(ids).get(name, {})))
            assert response.status_code == 401, name
            assert "data" not in response.json()
    for path in (f"/api/files/{ids['file']}", f"/api/files/{ids['file']}?size=small", f"/api/reports/invoices/{ids['invoice']}/pdf", f"/api/reports/invoices/{ids['invoice']}/xlsx", "/api/reports/summary.xlsx",
                 f"/api/dispatch/{ids['sent']}/slip.pdf", "/api/training/boxes.zip", "/api/backup.zip", "/api/suppliers/acme/logo", f"/api/bills/{ids['bill']}/slip/{ids['billSent']}.pdf"):
        assert server.person().send("GET", path).status_code == 401, path
    assert server.person().send("POST", "/api/bills", content=b"%PDF").status_code == 401
    assert server.person().send("POST", "/api/files", content=png(9)).status_code == 401
    assert server.person().register([]).status_code == 401


def test_another_team_can_neither_see_nor_change_anything(server, teams):
    owner, _, stranger, ids = teams
    team_id = server.db.users.find_one({"email": owner.email})["teamId"]
    before = everything(server, team_id)
    for name, data in calls(ids).items():
        response = stranger.raw(name, json.dumps(data))
        assert response.status_code in (400, 403, 404, 409), f"{name}: {response.status_code} {response.text[:200]}"
    for name, data in OWN_LISTS.items():
        text = stranger.raw(name, json.dumps(data)).text
        assert not any(v in text for k, v in ids.items() if k not in ("key", "supplier", "product")), name
        assert "ACCESS-1" not in text and "AC-1" not in text, name
    for path in (f"/api/files/{ids['file']}", f"/api/files/{ids['file']}?size=small", f"/api/reports/invoices/{ids['invoice']}/pdf", f"/api/reports/invoices/{ids['invoice']}/xlsx", f"/api/dispatch/{ids['sent']}/slip.pdf", "/api/suppliers/acme/logo", f"/api/bills/{ids['bill']}/slip/{ids['billSent']}.pdf"):
        assert stranger.send("GET", path).status_code == 404, path
    assert stranger.send("POST", f"/api/bills?trial={ids['trial']}", content=tally_bill([("B2PB-B1D", "", 1)], number="ZZ")).status_code == 404
    assert b"ACCESS-1" not in stranger.send("GET", "/api/reports/summary.xlsx").content
    assert everything(server, team_id) == before


def test_members_cannot_use_what_is_the_owners(server, teams):
    owner, member, _, ids = teams
    team_id = server.db.users.find_one({"email": owner.email})["teamId"]
    before = everything(server, team_id)
    for name in OWNER_ONLY:
        with pytest.raises(Refused) as refused:
            member.call(name, **calls(ids).get(name, OWN_LISTS.get(name, {})))
        assert refused.value.status == 403, name
    for path in ("/api/training/boxes.zip", "/api/backup.zip"):
        assert member.send("GET", path).status_code == 403
    assert everything(server, team_id) == before
    account = member.call("auth.account")
    assert account["inviteCode"] is None and all(m["email"] == "" for m in account["members"])


# ----------------------------------------------------------- strange input

NASTY = [
    None, True, 0, -1, 1.5, 1e308, 10**30, "", " ", "x" * 5000, "\x00", "a\x00b", "\u202eabc", "नाम", "😀", "'\"><script>", "$where", "../../etc/passwd", "0" * 24, "f" * 24, "f" * 24 + "\n",
    [], [[]], [None], {}, {"$gt": ""}, {"$ne": None}, {"$oid": "0" * 24}, ["$gt"], [{}] * 600, "2026-02-30", "9999-99-99",
]
RAW = [b"", b"{", b"null", b"[]", b'"x"', b"NaN", b"Infinity", b"\xff\xfe", b'{"a":NaN}', b"[" * 90_000 + b"]" * 90_000, b'{"id":"\\ud800"}', b"{}" + b" " * 1000, b"1" * 5000]


def valid(check, ids):
    """A value the check would take, so that one field at a time can be made strange."""
    if isinstance(check, Nothing):
        return {}
    if isinstance(check, (Optional, Nullable)):
        return valid(check.inner, ids)
    if isinstance(check, Obj):
        return {k: valid(c, ids) for k, c in check.fields.items()}
    if isinstance(check, List):
        return [valid(check.item, ids)]
    if isinstance(check, Num):
        return max(1, check.minimum[0] if check.minimum else 1) if not check.maximum or check.maximum[0] >= 1 else 0
    if isinstance(check, Bool):
        return False
    if isinstance(check, OneOf):
        return check.values[0]
    if check is ID:
        return ids["invoice"]
    assert isinstance(check, Str)
    return "2026-12-01" if check.refine and "date" in check.refine[1].lower() else "a" * (check.min[0] if check.min else 1)


def variants(value):
    """The value with each part in turn, however deep, swapped for something strange."""
    yield from NASTY
    if isinstance(value, dict):
        for k, v in value.items():
            yield {kk: vv for kk, vv in value.items() if kk != k}
            for strange in variants(v):
                yield {**value, k: strange}
    elif isinstance(value, list) and value:
        for strange in variants(value[0]):
            yield [strange]


def test_strange_input_never_breaks_the_server(server, teams):
    """Whatever is sent, the answer is a plain refusal or a result, never a crash, and stock stays right."""
    _, _, _, ids = teams
    p = server.join()
    sent = 0
    for name, procedure in PROCEDURES.items():
        if name in ("auth.logout", "auth.changePassword", "auth.login", "auth.register", "auth.resetPassword"):
            continue  # signing in and out has its own tests, and its limits would stop these
        for body in RAW:
            response = p.raw(name, body if procedure.kind == "mutation" else body.decode("latin1")[:4000])
            assert response.status_code < 500, (name, body[:40], response.text[:200])
        for strange in variants(valid(procedure.input, ids)):
            body = json.dumps(strange)
            if procedure.kind == "query" and len(body) > 4000:
                continue
            response = p.raw(name, body)
            sent += 1
            assert response.status_code < 500, (name, body[:200], response.text[:200])
    assert sent > 1500
    assert p.call("stock.check")["ok"]


def test_strange_input_before_signing_in(server):
    fields = {"auth.login": {"email": "a@example.test", "password": "x" * 12}, "auth.resetPassword": {"email": "a@example.test", "code": "ABCD", "password": "quiet river stone"},
              "auth.register": {"name": "A", "email": "nobody@example.test", "password": "quiet river stone", "teamName": "", "inviteCode": "NOPE", "signupCode": ""}}
    for name, data in fields.items():
        for body in RAW:
            assert server.person().raw(name, body).status_code < 500, (name, body[:40])
        for key in data:
            for strange in NASTY:
                if key == "inviteCode" and not isinstance(strange, str):
                    continue
                response = server.person().raw(name, json.dumps({**data, key: strange}))
                assert response.status_code < 500, (name, key, str(strange)[:40], response.text[:200])
    # A signed-out visitor can't make the server hold a large request in memory.
    assert server.person().raw("auth.login", b'{"email":"' + b"a" * 100_000 + b'"}').status_code == 413


def test_a_quantity_that_is_not_a_number_is_refused(server, teams):
    owner, _, _, ids = teams
    data = json.dumps({**item(ids["photo"], ids["line"]), "acceptDuplicate": False})
    for bad in ("NaN", "Infinity", "-Infinity", "1e999", "1" + "0" * 400, "-5", "10000001"):
        response = owner.raw("receiving.confirm", data.replace('"total": 10', f'"total": {bad}'))
        assert response.status_code == 400, bad
    assert owner.call("stock.check")["ok"]
