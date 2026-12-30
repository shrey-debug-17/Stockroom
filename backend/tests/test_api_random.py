"""Long runs of random work. Stock must always equal what a simple count of the records gives."""

import random
import secrets
from dataclasses import dataclass, field

import pytest
from bson import ObjectId

from .conftest import Refused, confirmed_invoice, dispatch, png, receive, today
from .tally import tally_bill
from .test_api_stock import correct
from .test_api_trials import on_hand

CODES = ["ALPHA-100", "BRAVO-200", "CHARLIE-300"]
STATUS = {"FOR TRIAL": "trial", "BILL DONE": "bill", "MATERIAL RETURN (RTS)": "rts"}


@dataclass
class Challan:
    """What is known of a challan, written down as simply as possible."""

    rows: dict[str, int]
    status: str
    company: str
    choice: tuple[str, str] | None = None
    """What a person said it is, for a remark that is empty."""
    left: str = ""
    """How its goods left: "" (they haven't), "store" (packed), "marked", or "word" (the register says so)."""
    packing: bool = False
    packed: dict[str, int] = field(default_factory=dict)
    returns: dict[str, dict[str, int]] = field(default_factory=dict)
    sales: dict[str, dict[str, int]] = field(default_factory=dict)

    @property
    def kind(self) -> str:
        return STATUS.get(self.status) or (self.choice[0] if self.choice else "")

    @property
    def held(self) -> bool:
        return self.kind == "" and not self.left

    def settle(self) -> None:
        if self.left in ("", "word") and not self.packing:
            by_word = self.kind in ("bill", "rts") or self.choice_is("left") or self.returns or self.sales
            self.left = "word" if by_word and not self.held else ""

    def choice_is(self, goods: str) -> bool:
        return self.kind == "other" and self.choice is not None and self.choice[1] == goods

    def count(self, code: str) -> tuple[int, int, int]:
        """(units that left, came back, were sold) of a product."""
        back, sold = (sum(e.get(code, 0) for e in entries.values()) for entries in (self.returns, self.sales))
        left = self.packed.get(code, 0) if self.left == "store" else self.rows.get(code, 0) if self.left else 0
        left = max(left, back + sold)
        if self.kind == "rts":
            back += min(max(self.rows.get(code, 0) - back, 0), left - back - sold)
        return left, back, sold

    def out(self, code: str) -> int:
        left, back, sold = self.count(code)
        return left - back - sold if self.kind in STATUS.values() else 0


@pytest.mark.parametrize("seed", range(6))
def test_a_long_run_of_random_work_keeps_stock_right(server, seed):
    """
    Receiving, undoing, correcting, uploading, packing, marking, removing, choosing, returning,
    billing trials, dispatching bills, and undoing each, in a random order by two people.
    """
    rnd = random.Random(seed)
    owner, member = server.team()
    invoices = {n: confirmed_invoice(owner, f"RND-{seed}-{n}", [{"productCode": c, "description": "", "orderedQty": 500} for c in CODES]) for n in range(3)}
    counted: dict[str, tuple[str, int]] = {}
    challans: dict[str, Challan] = {}
    direct: dict[tuple[str, str], dict[str, int]] = {}
    for n in invoices:  # every product is in stock before the first challan
        for line, code in enumerate(CODES):
            counted[receive(owner, invoices[n], line, total=20, unitsPerBox=20)] = (code, 20)
    first = set(list(counted)[: len(CODES)])  # never undone, so every product stays counted from the start

    def expected() -> dict[str, float]:
        out = {code: sum(q for c, q in counted.values() if c == code) for code in CODES}
        for code in CODES:
            for c in challans.values():
                left, back, _ = c.count(code)
                out[code] -= left - back
            out[code] -= sum(sent.get(code, 0) for sent in direct.values())
        return {k: v for k, v in out.items() if v}

    def upload(*numbers: str) -> None:
        rows = [f"{today()},{n},{c.company},{code},,{qty},{c.status},RAVI" for n, c in challans.items() if not numbers or n in numbers for code, qty in c.rows.items()]
        response = rnd.choice([owner, member]).register(rows)
        assert response.status_code == 200, response.text
        for n, c in challans.items():
            c.settle()

    def pick(test) -> str | None:
        return next((n for n in rnd.sample(list(challans), len(challans)) if test(challans[n])), None)

    def id_of(number: str) -> str:
        return next(c["id"] for c in owner.call("challans.list")["challans"] if c["number"] == number)

    def entry(number: str, what: str) -> str:
        return next(e["id"] for e in owner.call("challans.get", id=id_of(number))["history"] if e["what"] == what and not e["undone"])

    def some_out(number: str) -> dict[str, int]:
        c = challans[number]
        return {code: rnd.randint(1, c.out(code)) for code in CODES if c.out(code) > 0 and rnd.random() < 0.8}

    def add_bill(items: dict[str, int], trial: str = "") -> dict:
        made = tally_bill([(code, "", qty) for code, qty in items.items()], number=f"B-{secrets.token_hex(4)}", buyer=f"BUYER {secrets.token_hex(4)}")
        response = who.send("POST", "/api/bills" + (f"?trial={trial}" if trial else ""), content=made)
        assert response.status_code == 201, response.text
        return who.call("bills.get", id=response.json()["id"], challanId=trial or None)

    done: dict[str, int] = {}
    actions = ["receive", "void", "correct", "challan", "challan", "edit", "status", "status", "pack", "pack", "undo", "mark", "remove", "choose", "return", "return", "bill", "bill", "undo return", "undo bill", "send", "undo send"]
    for step in range(170):
        who, action = rnd.choice([owner, member]), rnd.choice(actions)
        before = done.get(action, 0)
        done[action] = before + 1
        if action == "receive":
            n, line, qty = rnd.choice(list(invoices)), rnd.randrange(3), rnd.randint(1, 30)
            counted[receive(who, invoices[n], line, total=qty, unitsPerBox=qty)] = (CODES[line], qty)
        elif action == "void":
            photo = rnd.choice([p for p in counted if p not in first])
            try:
                who.call("receiving.void", photoId=photo, reason="random")
                counted.pop(photo)
            except Refused as refused:
                assert "still free in stock" in refused.message
        elif action == "correct":
            n = rnd.choice(list(invoices))
            invoices[n] = correct(who, invoices[n], orderedQty=rnd.randint(1, 900))
        elif action == "challan":
            number = f"Z{seed}-{step}"
            challans[number] = Challan({c: rnd.randint(1, 6) for c in rnd.sample(CODES, rnd.randint(1, 3))}, rnd.choice([*STATUS, "FOR TRIAL", "FOR TRIAL", ""]), f"{secrets.token_hex(4).upper()} LTD")
            upload(*([number] if rnd.random() < 0.5 else []))
        elif action == "edit" and (n := pick(lambda c: True)):
            code = rnd.choice(list(challans[n].rows))
            challans[n].rows[code] = rnd.randint(1, 6)
            upload()
        elif action == "status" and (n := pick(lambda c: not c.choice and c.status)):
            challans[n].status = rnd.choice(list(STATUS))
            upload()
        elif action == "choose" and (n := pick(lambda c: c.status == "")):
            c, (kind, goods) = challans[n], rnd.choice([("trial", ""), ("bill", ""), ("rts", ""), ("other", "pack"), ("other", "left"), ("other", "stay")])
            by = who if c.held else owner
            try:
                by.call("challans.choose", ids=[id_of(n)], remark="", kind=kind, goods=goods or None, note="random")
            except Refused as refused:
                assert c.sales or c.returns, refused
                continue
            c.choice = (kind, goods)
            if goods in ("pack", "stay") and c.left == "marked":
                c.left = ""
            c.settle()
        elif action == "pack" and (n := pick(lambda c: not c.left and not c.held and not (c.choice_is("stay") and not c.packing))):
            c = challans[n]
            for ph in who.call("dispatch.get", challanId=id_of(n))["photos"]:
                who.call("dispatch.removePhoto", challanId=id_of(n), photoId=ph["id"])
            dispatch(who, id_of(n))
            c.left, c.packing, c.packed = "store", False, dict(c.rows)
        elif action == "undo" and (n := pick(lambda c: c.left in ("store", "marked"))):
            c = challans[n]
            try:
                owner.call("dispatch.undo", challanId=id_of(n))
            except Refused as refused:
                assert c.sales or c.returns or c.left == "marked" and c.kind in ("bill", "rts"), refused
                continue
            c.packing, c.left, c.packed = c.left == "store", "", {}
            c.settle()
        elif action == "mark" and (n := pick(lambda c: not c.left and not c.held and not (c.choice_is("stay") and not c.packing))):
            owner.call("dispatch.markSent", challanIds=[id_of(n)])
            challans[n].left, challans[n].packing = "marked", False
        elif action == "remove" and (n := pick(lambda c: c.left != "store" and not c.sales)):
            owner.call("challans.remove", id=id_of(n))
            challans.pop(n)
        elif action == "return" and (n := pick(lambda c: any(c.out(code) for code in CODES))) and (items := some_out(n)):
            keys = {l["model"]: l["key"] for l in owner.call("challans.get", id=id_of(n))["lines"]}
            who.call("challans.recordReturn", id=id_of(n), items=[{"key": keys[c], "qty": q} for c, q in items.items()], note="")
            challans[n].returns[entry(n, "returned")] = items
        elif action == "bill" and (n := pick(lambda c: any(c.out(code) for code in CODES))) and (items := some_out(n)):
            b = add_bill(items, id_of(n))
            rows = {r["model"]: r for r in b["trial"]["rows"]}
            assert {code: rows[code]["qty"] for code in items} == items
            who.call("bills.closeTrial", id=b["id"], version=b["version"], challanId=id_of(n), items=[{"key": rows[c]["key"], "line": rows[c]["line"], "qty": q} for c, q in items.items()])
            challans[n].sales[entry(n, "sold")] = items
        elif action == "undo return" and (n := pick(lambda c: c.returns)):
            id = rnd.choice(list(challans[n].returns))
            owner.call("challans.undoReturn", id=id_of(n), returnId=id)
            challans[n].returns.pop(id)
            challans[n].settle()
        elif action == "undo bill" and (n := pick(lambda c: c.sales)):
            id = rnd.choice(list(challans[n].sales))
            owner.call("challans.undoSale", id=id_of(n), saleId=id)
            challans[n].sales.pop(id)
            challans[n].settle()
        elif action == "send":
            b = add_bill({c: rnd.randint(1, 5) for c in rnd.sample(CODES, rnd.randint(1, 3))})
            photo = who.call("bills.addPhoto", id=b["id"], fileId=who.upload(png(step)))
            going = {l["id"]: rnd.randint(1, l["qty"]) for l in b["lines"]}
            items = [{"line": id, "qty": qty} for id, qty in going.items()]
            who.call("bills.setPhoto", id=b["id"], photoId=photo, items=items)
            who.call("bills.confirm", id=b["id"], items=items, part=True)
            sent = who.call("bills.get", id=b["id"], challanId=None)["sent"][0]["id"]
            direct[(b["id"], sent)] = {l["code"]: going[l["id"]] for l in b["lines"]}
        elif action == "undo send" and direct:
            bill, sent = rnd.choice(list(direct))
            owner.call("bills.undo", id=bill, dispatchId=sent)
            direct.pop((bill, sent))
        else:
            done[action] = before
        if step % 5 == 0:
            assert {k: v for k, v in on_hand(owner).items() if v} == expected(), (seed, step, action)
    assert set(done) == set(actions), "some kind of work never came up"
    assert {k: v for k, v in on_hand(owner).items() if v} == expected()
    check = owner.call("stock.check")
    assert check["ok"], check["problems"]
    still_out = {code: sum(c.out(code) for c in challans.values()) for code in CODES}
    assert {r["code"]: r["onTrial"] for r in owner.call("stock.list")["products"]} == still_out

    # The register once more, every challan worked out once more, and the whole of stock built anew: nothing changes.
    from backend.services.upgrade import rebuild_stock, sort_challans

    team = server.db.users.find_one({"email": owner.email})["teamId"]
    moves = server.db.stock_moves.count_documents({"teamId": team})
    upload()
    sort_challans(server.db, team, {})
    assert server.db.stock_moves.count_documents({"teamId": team}) == moves
    rebuild_stock(server.db, team)
    assert {k: v for k, v in on_hand(owner).items() if v} == expected() and owner.call("stock.check")["ok"]


def test_everybody_at_once(server, together):
    """Six people working on the same few challans and bills. Whatever gets through, every unit is accounted for once."""
    owner, member = server.team()
    invoice = confirmed_invoice(owner, "ALL-1", [{"productCode": c, "description": "", "orderedQty": 900} for c in CODES])
    for line in range(3):
        receive(owner, invoice, line, total=300, unitsPerBox=300)
    numbers = [f"A-{n}" for n in range(5)]

    def sheet(rnd) -> None:
        owner.register([f"{today()},{n},{n * 3} LTD,{code},,{rnd.randint(1, 9)},{rnd.choice(list(STATUS))},RAVI" for n in numbers for code in CODES])

    sheet(random.Random(0))
    ids = {c["number"]: c["id"] for c in owner.call("challans.list")["challans"]}
    bills = []
    for n in range(3):
        response = owner.send("POST", "/api/bills", content=tally_bill([(c, "", 40) for c in CODES], number=f"ALL-{n}", buyer="NOBODY YET"))
        bills.append(response.json()["id"])

    def work(seed: int):
        rnd = random.Random(seed)
        surprises = []
        for _ in range(22):
            id, bill = ids[rnd.choice(numbers)], rnd.choice(bills)
            try:
                action = rnd.randrange(8)
                c = owner.call("challans.get", id=id)
                if action == 0:
                    sheet(rnd)
                elif action == 1:
                    owner.call("dispatch.markSent", challanIds=[id])
                elif action == 2 and (items := [{"key": l["key"], "qty": rnd.randint(1, 3)} for l in c["lines"] if l["out"]]):
                    member.call("challans.recordReturn", id=id, items=items, note="")
                elif action == 3 and (e := [e for e in c["history"] if e["what"] == "returned" and not e["undone"]]):
                    owner.call("challans.undoReturn", id=id, returnId=rnd.choice(e)["id"])
                elif action == 4:
                    member.call("bills.useForTrial", id=bill, challanId=id)
                    b = member.call("bills.get", id=bill, challanId=id)
                    rows = b["trial"]["rows"] if b["trial"] else []  # someone else may have changed the bill's trial by now
                    member.call("bills.closeTrial", id=bill, version=b["version"], challanId=id, items=[{"key": r["key"], "line": r["line"], "qty": min(r["qty"], 2)} for r in rows if r["line"]])
                elif action == 5 and (e := [e for e in c["history"] if e["what"] == "sold" and not e["undone"]]):
                    owner.call("challans.undoSale", id=id, saleId=rnd.choice(e)["id"])
                elif action == 6:
                    member.call("bills.dispatchRest", id=bill)
                    b = member.call("bills.get", id=bill, challanId=None)
                    photo = member.call("bills.addPhoto", id=bill, fileId=member.upload(png(rnd.randrange(60_000))))
                    member.call("bills.setPhoto", id=bill, photoId=photo, items=[{"line": rnd.choice(b["lines"])["id"], "qty": 1}])
                    b = member.call("bills.get", id=bill, challanId=None)
                    member.call("bills.confirm", id=bill, items=[{"line": l["id"], "qty": l["found"]} for l in b["lines"]], part=True)
                elif action == 7:
                    sent = [s for s in owner.call("bills.get", id=bill, challanId=None)["sent"] if not s["undone"]]
                    if sent:
                        owner.call("bills.undo", id=bill, dispatchId=rnd.choice(sent)["id"])
            except Refused as refused:
                if refused.status >= 500:
                    surprises.append(refused)
        return surprises

    results = together(*[lambda s=s: work(s) for s in range(6)])
    assert results == [[]] * 6

    check = owner.call("stock.check")
    assert check["ok"], check["problems"]
    team = server.db.users.find_one({"email": owner.email})["teamId"]
    left = dict.fromkeys(CODES, 300)
    for c in server.db.challans.find({"teamId": team}):
        for l in c["lines"]:
            left[l["model"]] += l["put"] - l["took"]
            assert abs(l["sent"] - l["back"] - l["sold"] - l["out"]) < 1e-6 and min(l["sent"], l["back"], l["sold"], l["out"]) >= 0
        # A sale on a trial and the use of its bill are always both there, or neither.
        for s in c.get("sales", []):
            uses = [u for u in server.db.bills.find_one({"_id": s["billId"]})["uses"] if u["saleId"] == s["id"]]
            assert len(uses) == 1 and uses[0]["challanId"] == c["_id"] and sorted((i["key"], i["qty"]) for i in uses[0]["items"]) == sorted((i["key"], i["qty"]) for i in s["items"])
    for id in bills:
        b = server.db.bills.find_one({"_id": ObjectId(id)})
        code = {l["id"]: l["code"] for l in b["lines"]}
        used = dict.fromkeys(CODES, 0)
        for s in b["sent"]:
            if not s.get("undone"):
                for i in s["items"]:
                    left[code[i["line"]]] -= i["qty"]
                    used[code[i["line"]]] += i["qty"]
        for u in b["uses"]:
            for i in u["items"]:
                used[code[i["line"]]] += i["qty"]
        assert all(q <= 40 for q in used.values())
    assert on_hand(owner) == left
