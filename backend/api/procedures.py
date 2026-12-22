"""
Every call the screens make, with what it takes and what it answers. The screens call
GET /api/rpc/<name>?input=<json> for queries and POST /api/rpc/<name> for changes.
"""

from dataclasses import dataclass
from typing import Any, Callable

from ..core import Actor, AppError
from ..rules.dates import is_iso_date
from ..services import audit, auth, backup, challans, dispatch, intake, invoices, receiving, reports, stock, suppliers, training
from . import contract as c
from .check import EMAIL, ID, OCR_TEXT, SPOT, SUPPLIER_KEY, Bool, Check, List, Nothing, Nullable, Num, Obj, OneOf, Optional, Str, quantity, text


@dataclass
class Context:
    db: Any
    actor: Actor | None
    token: str | None
    ip: str
    signup_code: str | None
    files: Any
    fetch_logo: Callable[[str], bytes | None]
    set_session: Callable[[str | None], None]
    agent: str = ""


@dataclass
class Procedure:
    name: str
    kind: str  # "query" | "mutation"
    input: Check
    output: Any
    run: Callable[[Context, Any], Any]
    signed_in: bool = True


PROCEDURES: dict[str, Procedure] = {}


def _add(kind: str, name: str, input: Check, output: Any, signed_in: bool = True):
    def register(run):
        PROCEDURES[name] = Procedure(name, kind, input, output, run, signed_in)
        return run

    return register


def query(name: str, input: Check = Nothing(), output: Any = None, signed_in: bool = True):
    return _add("query", name, input, output, signed_in)


def mutation(name: str, input: Check = Nothing(), output: Any = None, signed_in: bool = True):
    return _add("mutation", name, input, output, signed_in)


def call(procedure: Procedure, ctx: Context, raw: Any) -> Any:
    if procedure.signed_in and not ctx.actor:
        raise AppError("UNAUTHORIZED", "Sign in to continue.")
    data = procedure.input.parse(raw if raw is not None else {}) if not isinstance(procedure.input, Nothing) else None
    if procedure.kind == "query":
        return procedure.run(ctx, data)
    # Every change goes into the owner's activity log once it has succeeded.
    pre = audit.before(ctx, procedure.name, data)
    result = procedure.run(ctx, data)
    audit.record(ctx, procedure.name, data, result, pre)
    return result


# --------------------------------------------------------------- fields

INVOICE_INPUT = Obj(
    id=ID,
    version=Num(whole="Check the values and try again."),
    supplier=text("Supplier", 200),
    invoiceNumber=text("Invoice number", 80),
    invoiceDate=Nullable(Str(refine=(is_iso_date, "Enter a valid invoice date."))),
    lines=List(
        Obj(
            id=Optional(ID),
            productCode=text("Product code", 80),
            description=text("Description", 300),
            orderedQty=Nullable(quantity("Ordered quantity")),
        ),
        max=(500, "An invoice can have 500 lines at most."),
    ),
)

ITEM_INPUT = Obj(
    photoId=ID,
    invoiceLineId=Nullable(ID),
    productCode=text("Product code", 80),
    productName=text("Product name", 300),
    manufacturer=text("Manufacturer", 120),
    batchCode=text("Batch or lot code", 80),
    barcode=text("Barcode", 200),
    unitsPerBox=quantity("Units per box"),
    perBoxSource=OneOf("printed", "assumed", "entered"),
    boxes=quantity("Boxes", whole="Boxes must be a whole number."),
    total=quantity("Total"),
    # Boxes a person marked on the photo, when they corrected what was found.
    marks=Optional(Nullable(List(SPOT, max=(500, "Check the values and try again.")))),
)

# -------------------------------------------------------------------- auth

NEW_PASSWORD = Str(min=(10, "Use a password with at least 10 characters."), max=(200, "That password is too long."))
OLD_PASSWORD = Str(max=(200, "That password is too long."))


@query("auth.me", output=c.Me | None, signed_in=False)
def _me(ctx: Context, _):
    return {"name": ctx.actor.name, "role": ctx.actor.role} if ctx.actor else None


@query("auth.signup", output=c.Signup, signed_in=False)
def _signup(ctx: Context, _):
    return {"needsCode": ctx.signup_code is not None}


@mutation(
    "auth.register",
    Obj(
        name=text("Name", 80, "Enter your name."),
        email=EMAIL,
        password=NEW_PASSWORD,
        teamName=text("Team name", 80),
        inviteCode=text("Invite code", 40),
        signupCode=Optional(text("Setup code", 200), ""),
    ),
    signed_in=False,
)
def _register(ctx: Context, data):
    ctx.set_session(auth.register(ctx.db, data, ctx.signup_code, ctx.ip, ctx.agent))


@mutation("auth.login", Obj(email=EMAIL, password=OLD_PASSWORD), signed_in=False)
def _login(ctx: Context, data):
    ctx.set_session(auth.login(ctx.db, data, ctx.ip, ctx.agent))


@mutation("auth.resetPassword", Obj(email=EMAIL, code=text("Reset code", 40), password=NEW_PASSWORD), signed_in=False)
def _reset_password(ctx: Context, data):
    ctx.set_session(auth.reset_password(ctx.db, data, ctx.ip, ctx.agent))


@mutation("auth.changePassword", Obj(current=OLD_PASSWORD, password=NEW_PASSWORD))
def _change_password(ctx: Context, data):
    auth.change_password(ctx.db, ctx.actor, ctx.token, data["current"], data["password"], ctx.ip, ctx.agent)


@mutation("auth.logout", signed_in=False)
def _logout(ctx: Context, _):
    auth.logout(ctx.db, ctx.token, ctx.ip, ctx.agent)
    ctx.set_session(None)


@query("auth.account", output=c.Account)
def _account(ctx: Context, _):
    return auth.account(ctx.db, ctx.actor)


@mutation("auth.replaceInviteCode")
def _replace_invite_code(ctx: Context, _):
    auth.replace_invite_code(ctx.db, ctx.actor)


@mutation("auth.createEmailKey", output=str)
def _create_email_key(ctx: Context, _):
    """Makes a new email key, replacing any old one. The key is returned this once only."""
    return intake.create_intake_key(ctx.db, ctx.actor)


@mutation("auth.turnOffEmail")
def _turn_off_email(ctx: Context, _):
    intake.remove_intake_key(ctx.db, ctx.actor)


# ---------------------------------------------------------------- invoices


@query("invoices.list", Obj(search=text("Search", 100)), c.InvoiceList)
def _invoices_list(ctx: Context, data):
    return invoices.list_invoices(ctx.db, ctx.actor, data["search"])


@query("invoices.get", Obj(id=ID), c.Invoice)
def _invoices_get(ctx: Context, data):
    return invoices.get_invoice(ctx.db, ctx.actor, data["id"])


@mutation("invoices.create", Obj(fileId=Nullable(ID)), str)
def _invoices_create(ctx: Context, data):
    return invoices.create_invoice(ctx.db, ctx.actor, data["fileId"])


INVOICE_TEXT = Obj(full=OCR_TEXT, header=Optional(OCR_TEXT, ""), items=Optional(OCR_TEXT, ""), codes=Optional(OCR_TEXT, ""), heading=Optional(OCR_TEXT, ""))


# Saves nothing. It is sent as a change only because the text is too long for a web address.
@mutation("invoices.tryReading", Obj(text=INVOICE_TEXT), c.Found)
def _invoices_try_reading(ctx: Context, data):
    return invoices.try_invoice_reading(ctx.db, ctx.actor, data["text"])


@mutation("invoices.applyReading", Obj(id=ID, replace=Bool(), text=INVOICE_TEXT))
def _invoices_apply_reading(ctx: Context, data):
    invoices.apply_invoice_reading(ctx.db, ctx.actor, data["id"], data["text"], data["replace"])


@mutation("invoices.save", INVOICE_INPUT)
def _invoices_save(ctx: Context, data):
    invoices.save_invoice(ctx.db, ctx.actor, data, False)


@mutation("invoices.confirm", INVOICE_INPUT)
def _invoices_confirm(ctx: Context, data):
    invoices.save_invoice(ctx.db, ctx.actor, data, True)


@mutation("invoices.reopen", Obj(id=ID))
def _invoices_reopen(ctx: Context, data):
    invoices.reopen_invoice(ctx.db, ctx.actor, data["id"])


@mutation("invoices.discard", Obj(id=ID))
def _invoices_discard(ctx: Context, data):
    invoices.discard_invoice(ctx.db, ctx.files, ctx.actor, data["id"])


# --------------------------------------------------------------- suppliers


@query("suppliers.list", output=list[c.Company])
def _suppliers_list(ctx: Context, _):
    return suppliers.list_suppliers(ctx.db, ctx.actor)


@query("suppliers.get", Obj(key=SUPPLIER_KEY), c.CompanyWithInvoices)
def _suppliers_get(ctx: Context, data):
    return suppliers.get_supplier(ctx.db, ctx.actor, data["key"])


@mutation("suppliers.setWebsite", Obj(key=SUPPLIER_KEY, website=text("Website", 300)), c.LogoFound)
def _suppliers_set_website(ctx: Context, data):
    return suppliers.set_website(ctx.db, ctx.actor, data["key"], data["website"], ctx.fetch_logo)


@mutation("suppliers.setLogo", Obj(key=SUPPLIER_KEY, fileId=Str(pattern=(r"^[a-f0-9]{24}$", "That upload isn't valid."))))
def _suppliers_set_logo(ctx: Context, data):
    suppliers.set_logo_from_file(ctx.db, ctx.files, ctx.actor, data["key"], data["fileId"])


@mutation("suppliers.removeLogo", Obj(key=SUPPLIER_KEY))
def _suppliers_remove_logo(ctx: Context, data):
    suppliers.remove_logo(ctx.db, ctx.actor, data["key"])


# ------------------------------------------------------------------- stock


@query("stock.list", output=c.StockList)
def _stock_list(ctx: Context, _):
    return stock.list_stock(ctx.db, ctx.actor)


@query("stock.product", Obj(key=Str(min=(1, "Check the values and try again."), max=(400, "Check the values and try again."))), c.ProductStock)
def _stock_product(ctx: Context, data):
    return stock.product_stock(ctx.db, ctx.actor, data["key"])


@query("stock.check", output=c.StockCheck)
def _stock_check(ctx: Context, _):
    return stock.checked_stock(ctx.db, ctx.actor)


@mutation("stock.fix", output=c.StockFix)
def _stock_fix(ctx: Context, _):
    return stock.fix_stock(ctx.db, ctx.actor)


# ---------------------------------------------------------------- challans


@query("challans.list", output=c.ChallanList)
def _challans_list(ctx: Context, _):
    return challans.list_challans(ctx.db, ctx.actor)


@query("challans.trials", output=c.TrialList)
def _challans_trials(ctx: Context, _):
    return challans.trial_list(ctx.db, ctx.actor)


@query("challans.get", Obj(id=ID), c.Challan)
def _challans_get(ctx: Context, data):
    return challans.get_challan(ctx.db, ctx.actor, data["id"])


@mutation("challans.remove", Obj(id=ID))
def _challans_remove(ctx: Context, data):
    challans.remove_challan(ctx.db, ctx.actor, data["id"])


# -------------------------------------------------------------------- team

DAY = Nullable(Str(refine=(is_iso_date, "Pick a valid day.")))


@mutation("team.block", Obj(userId=ID, blocked=Bool()))
def _team_block(ctx: Context, data):
    auth.block(ctx.db, ctx.actor, data["userId"], data["blocked"])


@mutation("team.remove", Obj(userId=ID))
def _team_remove(ctx: Context, data):
    auth.remove(ctx.db, ctx.actor, data["userId"])


@mutation("team.resetCode", Obj(userId=ID), str)
def _team_reset_code(ctx: Context, data):
    """A code for a member who forgot their password. Returned this once only."""
    return auth.reset_code_for(ctx.db, ctx.actor, data["userId"])


@query("team.storage", output=c.Storage)
def _team_storage(ctx: Context, _):
    return backup.storage(ctx.db, ctx.actor)


@query("team.activity", Obj(userId=Optional(Nullable(ID)), day=Optional(DAY), before=Optional(Nullable(ID))), c.ActivityPage)
def _team_activity(ctx: Context, data):
    return audit.activity(ctx.db, ctx.actor, data.get("userId"), data.get("day"), data.get("before"))


@query("team.signins", Obj(userId=Optional(Nullable(ID)), day=Optional(DAY)), c.SignInPage)
def _team_signins(ctx: Context, data):
    return audit.signins(ctx.db, ctx.actor, data.get("userId"), data.get("day"))


# ---------------------------------------------------------------- dispatch

PRODUCT_KEY = Str(min=(1, "Pick a product."), max=(200, "Pick a product."))


@query("dispatch.get", Obj(challanId=ID), c.Dispatch)
def _dispatch_get(ctx: Context, data):
    return dispatch.get_dispatch(ctx.db, ctx.actor, data["challanId"])


@mutation("dispatch.addPhoto", Obj(challanId=ID, fileId=ID), str)
def _dispatch_add_photo(ctx: Context, data):
    return dispatch.add_photo(ctx.db, ctx.actor, data["challanId"], data["fileId"])


@mutation("dispatch.removePhoto", Obj(challanId=ID, photoId=ID))
def _dispatch_remove_photo(ctx: Context, data):
    dispatch.remove_photo(ctx.db, ctx.actor, data["challanId"], data["photoId"])


@mutation("dispatch.addBox", Obj(challanId=ID, photoId=ID), str)
def _dispatch_add_box(ctx: Context, data):
    return dispatch.add_box(ctx.db, ctx.actor, data["challanId"], data["photoId"])


@mutation("dispatch.removeBox", Obj(challanId=ID, photoId=ID, boxId=ID))
def _dispatch_remove_box(ctx: Context, data):
    dispatch.remove_box(ctx.db, ctx.actor, data["challanId"], data["photoId"], data["boxId"])


@mutation("dispatch.addItem", Obj(challanId=ID, photoId=ID, boxId=ID, key=PRODUCT_KEY, qty=quantity("Quantity")))
def _dispatch_add_item(ctx: Context, data):
    dispatch.add_item(ctx.db, ctx.actor, data["challanId"], data["photoId"], data["boxId"], data["key"], data["qty"])


@mutation("dispatch.removeItem", Obj(challanId=ID, photoId=ID, boxId=ID, key=PRODUCT_KEY))
def _dispatch_remove_item(ctx: Context, data):
    dispatch.remove_item(ctx.db, ctx.actor, data["challanId"], data["photoId"], data["boxId"], data["key"])


@mutation("dispatch.confirm", Obj(challanId=ID))
def _dispatch_confirm(ctx: Context, data):
    dispatch.confirm(ctx.db, ctx.actor, data["challanId"])


@mutation("dispatch.markSent", Obj(challanIds=List(ID, max=(100, "Mark 100 challans at most in one go."))), int)
def _dispatch_mark_sent(ctx: Context, data):
    return dispatch.mark_sent(ctx.db, ctx.actor, data["challanIds"])


@mutation("dispatch.undo", Obj(challanId=ID))
def _dispatch_undo(ctx: Context, data):
    dispatch.undo(ctx.db, ctx.actor, data["challanId"])


# ----------------------------------------------------------------- reports


@query("reports.overview", output=c.Overview)
def _reports_overview(ctx: Context, _):
    return reports.overview(ctx.db, ctx.actor)


@query("reports.products", output=list[c.ProductRow])
def _reports_products(ctx: Context, _):
    return reports.products(ctx.db, ctx.actor)


@query("reports.training", output=c.TrainingStats)
def _reports_training(ctx: Context, _):
    return training.training_stats(ctx.db, ctx.actor)


# --------------------------------------------------------------- receiving


@query("receiving.batches", Obj(invoiceId=Nullable(ID)), list[c.BatchRow])
def _receiving_batches(ctx: Context, data):
    return receiving.list_batches(ctx.db, ctx.actor, data["invoiceId"])


@query("receiving.batch", Obj(id=ID), c.Batch)
def _receiving_batch(ctx: Context, data):
    return receiving.get_batch(ctx.db, ctx.actor, data["id"])


@mutation("receiving.createBatch", Obj(name=text("Batch name", 80, "Give the batch a name."), invoiceId=Nullable(ID)), str)
def _receiving_create_batch(ctx: Context, data):
    return receiving.create_batch(ctx.db, ctx.actor, data["name"], data["invoiceId"])


@mutation("receiving.linkBatch", Obj(batchId=ID, invoiceId=Nullable(ID)))
def _receiving_link_batch(ctx: Context, data):
    receiving.link_batch(ctx.db, ctx.actor, data["batchId"], data["invoiceId"])


@mutation("receiving.addItem", Obj(batchId=ID, fileId=Nullable(ID)), str)
def _receiving_add_item(ctx: Context, data):
    return receiving.add_photo(ctx.db, ctx.actor, data["batchId"], data["fileId"])


BOXES_SEEN = Obj(
    count=Num(whole="Check the values and try again.", minimum=(2, "Check the values and try again."), maximum=(500, "Check the values and try again.")),
    by=OneOf("labels", "qr", "text"),
    spots=Optional(List(SPOT, max=(500, "Check the values and try again.")), list),
    turns=Optional(Num(whole="Check the values and try again.", minimum=(0, "Check the values and try again."), maximum=(3, "Check the values and try again.")), 0),
)


@mutation("receiving.applyReading", Obj(photoId=ID, text=OCR_TEXT, barcode=text("Barcode", 200), boxesSeen=Optional(Nullable(BOXES_SEEN))))
def _receiving_apply_reading(ctx: Context, data):
    receiving.apply_label_reading(ctx.db, ctx.actor, data["photoId"], data["text"], data["barcode"], data["boxesSeen"])


@mutation("receiving.saveItem", ITEM_INPUT)
def _receiving_save_item(ctx: Context, data):
    receiving.save_item(ctx.db, ctx.actor, data)


@mutation("receiving.discardItem", Obj(photoId=ID))
def _receiving_discard_item(ctx: Context, data):
    receiving.discard_item(ctx.db, ctx.actor, data["photoId"])


@mutation("receiving.confirm", ITEM_INPUT.extend(acceptDuplicate=Bool()), c.Confirmed)
def _receiving_confirm(ctx: Context, data):
    accept = data.pop("acceptDuplicate")
    return receiving.confirm_receipt(ctx.db, ctx.actor, data, accept)


@mutation("receiving.void", Obj(photoId=ID, reason=text("Reason", 300, "Say why you're undoing this receipt.")))
def _receiving_void(ctx: Context, data):
    receiving.void_receipt(ctx.db, ctx.actor, data["photoId"], data["reason"])


