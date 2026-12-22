import { Mail, PackagePlus, Plus, RotateCw, Trash2 } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { formatDay } from "../rules/dates";
import { UNIT } from "../rules/quantity";
import { api, messageOf, refreshAll, trpc, type Invoice } from "../api";
import { FileView } from "../components/FileView";
import { InvoiceScan } from "../components/InvoiceScan";
import { toast } from "../components/toast";
import { amount, ConfirmButton, Field, LoadBar, LoadError, Loading, nextOnEnter, parseNumber, ReadingStatus, show, useSaveOnLeave, when } from "../components/ui";
import { placeOnPdf, skipReading, startInvoiceReading, useReading, useScan } from "../readings";
import { BatchRows } from "./Receiving";
import { Downloads } from "./Reports";

export function InvoicePage({ id }: { id: string }) {
  const query = trpc.invoices.get.useQuery({ id });
  const reading = useReading(id);
  const scan = useScan(id);
  const [turns, setTurns] = useState(scan?.turns ?? 0);
  /** The field being checked, to show where it is printed. */
  const [look, setLook] = useState<string | null>(null);
  const invoice = query.data;
  const unread = invoice?.status === "draft" && !invoice.reading && invoice.file;
  const fileId = invoice?.file?.id;

  // Wait for fresh data: a cached copy may predate a reading that finished in the background.
  const fresh = !query.isFetching;
  useEffect(() => {
    if (fresh && unread && fileId && !reading) startInvoiceReading(id, fileId);
  }, [fresh, unread, fileId, reading, id]);

  // An emailed PDF was read on the server: its values are boxed here without reading it again.
  const place = fresh && invoice?.status === "draft" && invoice.reading && invoice.file?.mime === "application/pdf" && !reading && !scan;
  useEffect(() => {
    if (place && invoice) void placeOnPdf(invoice);
  }, [place, invoice]);

  // The form is taller than the scan it replaces: on a phone, start it from the top of the document.
  const scanning = invoice?.file && invoice.status === "draft" && reading?.state !== "failed" && (reading || unread || scan?.phase === "reveal");
  const review = useRef<HTMLDivElement>(null);
  const wasScanning = useRef(false);
  useLayoutEffect(() => {
    if (wasScanning.current && !scanning && window.matchMedia("(max-width: 47.99rem)").matches) review.current?.scrollIntoView({ block: "start", behavior: "instant" });
    wasScanning.current = Boolean(scanning);
  }, [scanning]);

  if (query.isPending) return <Loading what="invoice" />;
  if (query.isError || !invoice) return <LoadError title="Invoice" back={{ href: "/invoices", label: "All invoices" }} error={query.error} retry={() => void query.refetch()} />;

  const skip = () => void skipReading("invoice", id).catch((e: unknown) => toast(messageOf(e), "error"));
  const boxes = scan?.phase === "done" && scan.turns === turns && invoice.status === "draft" ? scan : null;
  const isImage = invoice.file && invoice.file.mime !== "application/pdf";
  return (
    <>
      <p className="back">
        <Link href="/invoices">All invoices</Link>
      </p>
      <div className="page-head">
        <h1 className="code-title">{invoice.invoiceNumber || "New invoice"}</h1>
        {invoice.status === "confirmed" ? <span className="tag tag-good">Confirmed</span> : <span className="tag tag-check">Needs review</span>}
      </div>
      {/* While the form isn't showing (still reading, or the document couldn't be read), the
          delete that normally sits under the form is offered here. */}
      {invoice.status === "draft" && (reading || unread || scanning) && <DeleteDraft id={id} />}
      {invoice.fromEmail && (
        <p className="from-mail">
          <Mail aria-hidden />
          <span>
            Arrived by email from {invoice.fromEmail.from || "an unknown sender"}
            {invoice.fromEmail.subject && <>: “{invoice.fromEmail.subject}”</>}
            {invoice.fromEmail.sentAt && <>, {formatDay(invoice.fromEmail.sentAt.slice(0, 10))}</>}
          </span>
        </p>
      )}
      {invoice.duplicateFileOf && (
        <div className="notice">
          <p>
            This exact file was uploaded before. <Link href={`/invoices/${invoice.duplicateFileOf.id}`}>Open the other copy{invoice.duplicateFileOf.invoiceNumber && `, ${invoice.duplicateFileOf.invoiceNumber}`}</Link>
          </p>
        </div>
      )}
      {scanning ? (
        <InvoiceScan invoice={invoice} scan={scan} reading={reading} ready={!reading && fresh} onSkip={skip} />
      ) : (
        <div ref={review} className={invoice.file ? "split" : ""}>
          {invoice.file && (
            <section className="split-file" aria-label="Original document">
              <FileView fileId={invoice.file.id} mime={invoice.file.mime} alt="Uploaded invoice" quarterTurns={turns} findings={boxes?.findings} look={look} frame={boxes?.frame} />
              {invoice.status === "draft" && !reading && (
                <div className="actions">
                  {isImage && (
                    <button type="button" className="button" onClick={() => setTurns((turns + 1) % 4)}>
                      <RotateCw aria-hidden /> Turn
                    </button>
                  )}
                  <ConfirmButton
                    label="Read again"
                    question="Read the document again and replace the values in the form?"
                    confirmLabel="Read again"
                    onConfirm={() => startInvoiceReading(id, invoice.file!.id, { quarterTurns: turns, replace: true })}
                  />
                </div>
              )}
            </section>
          )}
          <div className="split-form">
            {reading || unread ? (
              <ReadingStatus
                reading={reading ?? { state: "running", step: "Getting ready", done: 0 }}
                onRetry={() => startInvoiceReading(id, invoice.file!.id, { quarterTurns: turns })}
                onSkip={skip}
              />
            ) : invoice.status === "draft" ? (
              <Editor key={invoice.version} invoice={invoice} onLook={setLook} />
            ) : (
              <Confirmed invoice={invoice} />
            )}
          </div>
        </div>
      )}
      {!scanning && !reading && !unread && <Deliveries invoice={invoice} />}
      <History invoice={invoice} />
    </>
  );
}

function DeleteDraft({ id }: { id: string }) {
  const [, go] = useLocation();
  const discard = trpc.invoices.discard.useMutation({
    onSuccess: () => {
      toast("Invoice deleted");
      go("/invoices");
      void refreshAll();
    },
  });
  return (
    <div className="head-delete">
      <ConfirmButton label="Delete invoice" question="Delete this invoice and its document? This can't be undone." confirmLabel="Delete invoice" onConfirm={() => discard.mutate({ id })} />
    </div>
  );
}

/* ----------------------------------------------------------------- review */

interface LineForm {
  key: string;
  id?: string | undefined;
  productCode: string;
  description: string;
  orderedQty: string;
  /** Set only on lines the first version saved in another unit. */
  oldUnit: string | null;
}

type LineField = "productCode" | "description" | "orderedQty";
type ReadLine = NonNullable<Invoice["reading"]>["lines"][number];
const NO_SERIALS: string[] = [];

const blankLine = (): LineForm => ({ key: crypto.getRandomValues(new Uint32Array(2)).join("-"), productCode: "", description: "", orderedQty: "", oldUnit: null });

function Editor({ invoice, onLook }: { invoice: Invoice; onLook: (key: string) => void }) {
  const [, go] = useLocation();
  const [head, setHead] = useState({ supplier: invoice.supplier, invoiceNumber: invoice.invoiceNumber, invoiceDate: invoice.invoiceDate ?? "" });
  const [lines, setLines] = useState<LineForm[]>(
    invoice.lines.map((l) => ({ key: l.id, id: l.id, productCode: l.productCode, description: l.description, orderedQty: l.orderedQty === null ? "" : String(l.orderedQty), oldUnit: l.unit === UNIT ? null : l.unit })),
  );
  const [dirty, setDirty] = useState(false);
  const [problem, setProblem] = useState("");

  const edit = useCallback((change: () => void) => {
    change();
    setDirty(true);
    setProblem("");
  }, []);
  const setLine = useCallback((key: string, field: LineField, value: string) => edit(() => setLines((all) => all.map((l) => (l.key === key ? { ...l, [field]: value } : l)))), [edit]);
  const removeLine = useCallback((key: string) => edit(() => setLines((all) => all.filter((l) => l.key !== key))), [edit]);

  const payload = () => ({
    id: invoice.id,
    version: invoice.version,
    supplier: head.supplier,
    invoiceNumber: head.invoiceNumber,
    invoiceDate: head.invoiceDate || null,
    lines: lines.map((l) => ({ id: l.id, productCode: l.productCode, description: l.description, orderedQty: parseNumber(l.orderedQty) })),
  });
  const badNumber = () => {
    const i = lines.findIndex((l) => l.orderedQty.trim() && parseNumber(l.orderedQty) === null);
    return i < 0 ? "" : `Line ${i + 1}: “${lines[i]!.orderedQty}” isn't a number.`;
  };

  const save = trpc.invoices.save.useMutation({ meta: { inline: true } });
  const confirm = trpc.invoices.confirm.useMutation({ meta: { inline: true } });
  const discard = trpc.invoices.discard.useMutation();
  const busy = save.isPending || confirm.isPending;

  useSaveOnLeave(dirty, () => {
    api.invoices.save.mutate(payload()).then(refreshAll, (e: unknown) => toast(`Your edits weren't saved. ${messageOf(e)}`, "error"));
  });

  const submit = async (kind: "save" | "confirm") => {
    const bad = badNumber();
    if (bad) return setProblem(bad);
    setProblem("");
    try {
      await (kind === "save" ? save : confirm).mutateAsync(payload());
      setDirty(false);
      toast(kind === "save" ? "Saved" : "Invoice confirmed");
      await refreshAll();
    } catch (error) {
      setProblem(messageOf(error));
    }
  };

  const read = invoice.reading;
  const hint = (value: string, found: string | null | undefined) => (read ? readHint(value, found) : null);
  const readLines = useMemo(() => new Map(read?.lines.map((l) => [l.lineId, l])), [read]);
  const serials = useMemo(() => new Map(invoice.lines.map((l) => [l.id, l.serials])), [invoice.lines]);

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit("confirm");
      }}
      onKeyDown={nextOnEnter}
      onFocus={(e) => {
        const key = e.target.closest<HTMLElement>("[data-find]")?.dataset["find"];
        if (key) onLook(key);
      }}
    >
      <h2>Invoice details</h2>
      <div data-find="supplier"><Field label="Supplier" value={head.supplier} onChange={(v) => edit(() => setHead({ ...head, supplier: v }))} hint={hint(head.supplier, read?.supplier)} /></div>
      <div className="pair">
        <div data-find="number"><Field label="Invoice no. (or order no.)" code value={head.invoiceNumber} onChange={(v) => edit(() => setHead({ ...head, invoiceNumber: v }))} hint={hint(head.invoiceNumber, read?.invoiceNumber)} /></div>
        <div data-find="date"><Field label="Invoice date" type="date" value={head.invoiceDate} onChange={(v) => edit(() => setHead({ ...head, invoiceDate: v }))} hint={hint(head.invoiceDate, read?.invoiceDate)} /></div>
      </div>

      <h2>Order lines</h2>
      {lines.length === 0 && <p className="quiet">{read ? "No order lines could be read. Add them from the document." : "Add each product on the invoice."}</p>}
      <ol className="line-forms">
        {lines.map((line, i) => (
          <LineCard key={line.key} n={i + 1} line={line} found={readLines.get(line.id ?? "")} serials={serials.get(line.id ?? "") ?? NO_SERIALS} onEdit={setLine} onRemove={removeLine} />
        ))}
      </ol>
      {read?.total != null && lines.length > 0 && <AddsUp total={read.total} lines={lines} />}
      <button type="button" className="button" onClick={() => edit(() => setLines([...lines, blankLine()]))}>
        <Plus aria-hidden /> Add line
      </button>

      {problem && (
        <p className="form-error" role="alert">
          {problem}
        </p>
      )}
      <div className="form-end">
        <p>Compare every value with the document. Once confirmed, these become the quantities you receive against.</p>
        <div className="actions">
          <button type="submit" className="button button-main" disabled={busy}>
            Confirm invoice
          </button>
          <button type="button" className="button" disabled={busy || !dirty} onClick={() => void submit("save")}>
            Save for later
          </button>
        </div>
        <ConfirmButton
          label="Delete invoice"
          question="Delete this unconfirmed invoice and its document? This can't be undone."
          confirmLabel="Delete invoice"
          onConfirm={() =>
            discard.mutate(
              { id: invoice.id },
              {
                onSuccess: () => {
                  setDirty(false);
                  toast("Invoice deleted");
                  // Leave after the form knows there is nothing left to save.
                  setTimeout(() => {
                    go("/invoices");
                    void refreshAll();
                  });
                },
              },
            )
          }
        />
        {read?.text && (
          <details>
            <summary>Show the text that was read</summary>
            <pre className="read-text">{read.text}</pre>
          </details>
        )}
      </div>
    </form>
  );
}

/** Holds the lines against the total quantity printed on the invoice, which shows a line that is missing or misread. */
function AddsUp({ total, lines }: { total: number; lines: LineForm[] }) {
  const added = lines.reduce((sum, l) => sum + (parseNumber(l.orderedQty) ?? 0), 0);
  if (Math.abs(added - total) < 0.001) return <p className="quiet adds-up">These lines add up to the invoice's total, {amount(total, UNIT)}.</p>;
  return (
    <p className="notice adds-up" role="status">
      The invoice's own total is {amount(total, UNIT)}, but these lines add up to {show(added)}. Check for a missing line or a wrong quantity.
    </p>
  );
}

function readHint(value: string, found: string | null | undefined) {
  if (!value) return { kind: "missing" as const, text: "Couldn't be read. Type it in." };
  return value === found ? { kind: "check" as const, text: "Read from the document. Check it." } : null;
}

function quantityHint(line: LineForm, found: ReadLine | undefined) {
  if (line.oldUnit) return { kind: "missing" as const, text: `This was saved in ${line.oldUnit}. Enter the number of single units.` };
  if (found?.printed) {
    const text = `The invoice says ${amount(found.printed.quantity, found.printed.unit)}. Enter how many single units that is.`;
    return { kind: line.orderedQty ? ("note" as const) : ("missing" as const), text };
  }
  if (!line.orderedQty) return { kind: "missing" as const, text: "Enter the quantity on the invoice." };
  return found && readHint(line.orderedQty, String(found.orderedQty));
}

/** One order line. Drawn again only when that line changes, so typing stays quick on a long invoice. */
const LineCard = memo(function LineCard({ n, line, found, serials, onEdit, onRemove }: { n: number; line: LineForm; found: ReadLine | undefined; serials: string[]; onEdit: (key: string, field: LineField, value: string) => void; onRemove: (key: string) => void }) {
  const set = (field: LineField) => (value: string) => onEdit(line.key, field, value);
  return (
    <li>
      <div className="line-head">
        <h3>Line {n}</h3>
        <button type="button" className="icon-button" aria-label={`Remove line ${n}`} onClick={() => onRemove(line.key)}>
          <Trash2 aria-hidden />
        </button>
      </div>
      <div data-find={`code:${line.id}`}>
        <Field label="Product code" code value={line.productCode} onChange={set("productCode")} hint={found && readHint(line.productCode, found.productCode)} />
      </div>
      <div data-find={`qty:${line.id}`}>
        <Field label="Ordered quantity, in units" number value={line.orderedQty} onChange={set("orderedQty")} hint={quantityHint(line, found)} />
      </div>
      <div data-find={`desc:${line.id}`}>
        <Field label="Description" value={line.description} onChange={set("description")} />
      </div>
      <div data-find={`serials:${line.id}`}>
        <Serials serials={serials} qty={parseNumber(line.orderedQty)} />
      </div>
    </li>
  );
});

/* -------------------------------------------------------------- confirmed */

function Confirmed({ invoice }: { invoice: Invoice }) {
  const reopen = trpc.invoices.reopen.useMutation({ onSuccess: refreshAll });
  return (
    <>
      <dl className="facts">
        <div>
          <dt>Supplier</dt>
          <dd>{invoice.supplier}</dd>
        </div>
        <div>
          <dt>Invoice date</dt>
          <dd>{formatDay(invoice.invoiceDate)}</dd>
        </div>
      </dl>
      <h2>Order lines</h2>
      <ul className="balances">
        {invoice.lines.map((line) => (
          <li key={line.id}>
            <p className="balance-name">
              <strong className="code">{line.productCode || line.description}</strong>
              {line.productCode && line.description && <span>{line.description}</span>}
            </p>
            <LoadBar balance={line.balance} unit={line.unit} />
            <Serials serials={line.serials} qty={line.orderedQty} />
          </li>
        ))}
      </ul>
      <h2>Report</h2>
      <p className="quiet">Every line, receipt and photo, with the invoice itself.</p>
      <Downloads id={invoice.id} />
      <ConfirmButton
        label="Reopen to make changes"
        question="Reopen this invoice? Nothing can be received against it until it's confirmed again. Receipts already counted stay."
        confirmLabel="Reopen invoice"
        onConfirm={() => reopen.mutate({ id: invoice.id })}
      />
    </>
  );
}

function Deliveries({ invoice }: { invoice: Invoice }) {
  const [, go] = useLocation();
  const batches = trpc.receiving.batches.useQuery({ invoiceId: invoice.id });
  const start = trpc.receiving.createBatch.useMutation({ onSuccess: (id) => refreshAll().then(() => go(`/receiving/${id}`)) });
  const count = batches.data?.length ?? 0;
  return (
    <section className="block">
      <div className="block-head">
        <h2>Deliveries</h2>
        <button
          type="button"
          className={`button ${invoice.status === "confirmed" ? "button-main" : ""}`}
          disabled={start.isPending || !batches.data}
          onClick={() => start.mutate({ name: `Delivery ${show(count + 1)}`, invoiceId: invoice.id })}
        >
          <PackagePlus aria-hidden /> Start receiving
        </button>
      </div>
      {invoice.status === "draft" && <p className="quiet">You can photograph products now, but receipts only count once this invoice is confirmed.</p>}
      {batches.isError && <LoadError error={batches.error} retry={() => void batches.refetch()} />}
      {batches.data && count === 0 && <p className="quiet">No deliveries received against this invoice yet.</p>}
      {batches.data && count > 0 && <BatchRows batches={batches.data} />}
    </section>
  );
}

function History({ invoice }: { invoice: Invoice }) {
  const words = { confirmed: "Confirmed", reopened: "Reopened", discarded: "Deleted" };
  return (
    <section className="block history">
      <h2>History</h2>
      <ul>
        {[...invoice.history].reverse().map((h) => (
          <li key={h.at}>
            {words[h.action]} by {h.name}, {when(h.at)}
          </li>
        ))}
        <li>
          Added by {invoice.created.name}, {when(invoice.created.at)}
        </li>
      </ul>
    </section>
  );
}

/** Serial numbers printed under a product: one per unit, so they are counted against the quantity. */
function Serials({ serials, qty }: { serials: string[]; qty: number | null }) {
  if (serials.length === 0) return null;
  const short = qty !== null && serials.length !== qty;
  return (
    <details className="serials">
      <summary>
        {serials.length} serial {serials.length === 1 ? "number" : "numbers"}
        {short && <span className="serials-warn"> · {qty} units on the invoice: check the serials on the paper</span>}
      </summary>
      <ul>
        {serials.map((s) => (
          <li key={s} className="code">
            {s}
          </li>
        ))}
      </ul>
    </details>
  );
}
