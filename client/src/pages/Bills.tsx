import { ArrowLeft, FileDown, Pencil, Search } from "lucide-react";
import { useDeferredValue, useEffect, useState, type ReactNode } from "react";
import { Link, useLocation, useSearchParams } from "wouter";
import { formatDay } from "../rules/dates";
import { messageOf, refreshAll, trpc, type Bill } from "../api";
import { BillForm } from "../components/BillForm";
import { SendBill } from "../components/BillGoods";
import { CloseTrial } from "../components/BillTrial";
import { FileView } from "../components/FileView";
import { toast } from "../components/toast";
import { DispatchTabs, UploadBill } from "../components/trials";
import { ConfirmButton, LoadError, Loading, ReadingStatus, show, when } from "../components/ui";
import { skipReading, startBillReading, useReading } from "../readings";

type BillRow = { state: Bill["state"]; packing: boolean };

function StateTag({ b, trial }: { b: BillRow; trial?: boolean }) {
  if (b.state === "unread" || b.state === "check") return <span className="tag tag-check">Check it first</span>;
  if (b.state === "done") return <span className="tag tag-good">{trial ? "Trial closed" : "Dispatched"}</span>;
  if (trial) return <span className="tag tag-wait">For a trial</span>;
  if (b.packing) return <span className="tag tag-wait">Being checked</span>;
  return b.state === "part" ? <span className="tag tag-wait">Partly dispatched</span> : <span className="tag">To dispatch</span>;
}

/** Bills whose goods go straight from the store to the customer, without a trial before. */
export function BillsPage() {
  const [search, setSearch] = useState("");
  const term = useDeferredValue(search.trim());
  const list = trpc.bills.list.useQuery({ search: term });
  const bills = list.data?.bills ?? [];
  const open = bills.filter((b) => b.state !== "done");
  const done = bills.filter((b) => b.state === "done");
  const rows = (some: typeof bills) => (
    <ul className="rows">
      {some.map((b) => (
        <li key={b.id}>
          <Link href={`/dispatch/bills/${b.id}`} className="row dispatch-row">
            <span className="row-main">
              <strong className="code">{b.number || "Number not read"}</strong>
              <strong>{b.customer || "Customer not read"}</strong>
              <span>
                {b.date ? `${formatDay(b.date)} · ` : ""}
                {b.products} {b.products === 1 ? "product" : "products"}, {show(b.units)} {b.units === 1 ? "unit" : "units"}
                {b.state === "part" && ` · ${show(b.left)} still to send`}
              </span>
              <span className="bill-names">
                {b.names.join(", ")}
                {b.products > b.names.length && ` and ${b.products - b.names.length} more`}
              </span>
            </span>
            <StateTag b={b} />
          </Link>
        </li>
      ))}
    </ul>
  );
  return (
    <>
      <div className="page-head">
        <h1>Dispatch</h1>
      </div>
      <DispatchTabs current="bills" />
      <section className="block register">
        <p>For goods sold straight from the store: upload the bill, photograph what is going out, and check it against the bill. For goods a customer kept from a trial, upload the bill on that trial instead.</p>
        <UploadBill label="Upload a bill (PDF)" main />
      </section>
      {list.isPending && <Loading what="bills" />}
      {list.isError && <LoadError error={list.error} retry={() => void list.refetch()} />}
      {(bills.length > 0 || term) && (
        <label className="search">
          <Search aria-hidden />
          <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Bill, customer or model" aria-label="Find a bill" />
        </label>
      )}
      {list.data && bills.length === 0 && <p className="quiet">{term ? `No bill matches “${term}”.` : "No bills yet."}</p>}
      {open.length > 0 && (
        <section className="block">
          <h2>To dispatch</h2>
          {rows(open)}
        </section>
      )}
      {done.length > 0 && (
        <section className="block">
          <h2>Dispatched</h2>
          {rows(done)}
        </section>
      )}
      {list.data?.more && <p className="quiet">Showing the latest {bills.length}. Search to find older ones.</p>}
    </>
  );
}

/** Whether there is room for the bill beside what is being done with it. */
function useWide(): boolean {
  const query = "(min-width: 60rem)";
  const [wide, setWide] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const change = () => setWide(media.matches);
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  return wide;
}

export function BillPage({ id }: { id: string }) {
  const [params] = useSearchParams();
  const trial = params.get("trial");
  const query = trpc.bills.get.useQuery({ id, challanId: trial && /^[a-f0-9]{24}$/.test(trial) ? trial : null });
  const reading = useReading(id);
  const [editing, setEditing] = useState(false);
  const wide = useWide();
  const b = query.data;
  const fileId = b?.file?.id;
  const unread = b?.status === "unread" && fileId;
  // A scanned bill has no text of its own, so this phone reads it.
  useEffect(() => {
    if (!query.isFetching && unread && fileId && !reading) startBillReading(id, fileId);
  }, [query.isFetching, unread, fileId, reading, id]);

  if (query.isPending) return <Loading what="bill" />;
  if (query.isError || !b) return <LoadError title="Bill" back={{ href: "/dispatch/bills", label: "All bills" }} error={query.error} retry={() => void query.refetch()} />;

  const form = b.status === "check" || editing;
  const work: ReactNode = unread ? (
    <ReadingStatus
      reading={reading ?? { state: "running", step: "Getting ready", done: 0 }}
      onRetry={() => startBillReading(id, fileId)}
      onSkip={() => void skipReading("bill", id).catch((e: unknown) => toast(messageOf(e), "error"))}
    />
  ) : form ? (
    <BillForm key={b.version} b={b} onDone={() => setEditing(false)} onCancel={b.status === "check" ? undefined : () => setEditing(false)} />
  ) : b.kind === "trial" ? (
    <CloseTrial key={b.version} b={b} />
  ) : (
    <SendBill b={b} />
  );
  const paper = b.file && <FileView fileId={b.file.id} mime={b.file.mime} alt="The uploaded bill" />;
  return (
    <>
      <p className="back">
        {b.trial ? (
          <Link href={`/stock/challans/${b.trial.id}`}>
            <ArrowLeft aria-hidden /> Challan {b.trial.number}
          </Link>
        ) : (
          <Link href="/dispatch/bills">
            <ArrowLeft aria-hidden /> Bills
          </Link>
        )}
      </p>
      <div className="page-head">
        <h1>{b.number ? <>Bill <span className="code">{b.number}</span></> : "New bill"}</h1>
        <StateTag b={{ state: b.state, packing: b.photos.length > 0 }} trial={b.kind === "trial"} />
      </div>
      {!unread && !form && (
        <p className="dispatch-for">
          <strong>{b.customer || "Customer not written"}</strong>
          <span>
            {b.date ? formatDay(b.date) : "No date"} · uploaded by {b.added.name}, {when(b.added.at)}
          </span>
          {!b.locked && (
            <button type="button" className="link" onClick={() => setEditing(true)}>
              <Pencil aria-hidden /> Correct what was read
            </button>
          )}
        </p>
      )}
      {b.notOurs && (
        <div className="notice notice-bad" role="alert">
          <p>
            <strong>This looks like an invoice from {b.notOurs}, one of your suppliers.</strong> Goods coming in belong under Invoices. Only your own bills to customers belong here.
          </p>
        </div>
      )}
      {!unread && !form && <OnTrialToo b={b} />}
      {/* The bill has to be seen to check what was read from it. After that, on a phone, the work comes first. */}
      {wide || unread || form ? (
        <div className={paper ? "split" : ""}>
          {paper && (
            <section className="split-file" aria-label="The bill">
              {paper}
            </section>
          )}
          <div className="bill-work">{work}</div>
        </div>
      ) : (
        <>
          <div className="bill-work">{work}</div>
          {paper && <Later label="Show the bill">{paper}</Later>}
        </>
      )}
      <Sent b={b} />
      {!b.locked && <DeleteBill b={b} />}
    </>
  );
}

/** Drawn only once it is opened: the pages of a PDF take a phone's memory. */
function Later({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="block" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{label}</summary>
      {open && children}
    </details>
  );
}

/** The same goods may be out with this customer on trial: sent on this bill as well, they would leave stock twice. */
function OnTrialToo({ b }: { b: Bill }) {
  const [, go] = useLocation();
  const use = trpc.bills.useForTrial.useMutation({
    onSuccess: async (_, { challanId }) => {
      await refreshAll();
      go(`/dispatch/bills/${b.id}?trial=${challanId}`, { replace: true });
    },
  });
  if (b.maybeOnTrial.length === 0) return null;
  return (
    <div className="notice" role="status">
      <div>
        <p>
          <strong>{b.maybeOnTrial[0]!.company} has some of these goods on trial already.</strong> If this bill is for those, use it there: they have left stock, and dispatching them here would take them out twice.
        </p>
        <ul className="on-trial-too">
          {b.maybeOnTrial.map((t) => (
            <li key={t.id}>
              <span>
                Challan <Link href={`/stock/challans/${t.id}`} className="code">{t.number}</Link>, {formatDay(t.date)}: {t.goods.join(", ")}
              </span>
              <button type="button" className="button" disabled={use.isPending} onClick={() => use.mutate({ id: b.id, challanId: t.id })}>
                Use the bill for this trial
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/** What has gone out on this bill so far, and which trials it closed. */
function Sent({ b }: { b: Bill }) {
  const me = trpc.auth.me.useQuery();
  const undo = trpc.bills.undo.useMutation({ onSuccess: () => void refreshAll().then(() => toast("Dispatch undone. The goods are back in stock.")) });
  if (b.sent.length === 0 && b.uses.length === 0) return null;
  return (
    <section className="block">
      <h2>What happened</h2>
      <ol className="timeline">
        {b.sent.map((s) => (
          <li key={s.id} className={s.undone ? "is-undone" : ""}>
            <strong>Dispatched</strong>
            <span>{s.items.map((i) => `${show(i.qty)} × ${i.name}`).join(", ")}</span>
            <span className="quiet">
              {s.at.name}, {when(s.at.at)}
            </span>
            {s.undone ? (
              <span className="quiet">
                Undone by {s.undone.name}, {when(s.undone.at)}
              </span>
            ) : (
              <span className="actions">
                <a className="link" href={`/api/bills/${b.id}/slip/${s.id}.pdf`}>
                  <FileDown aria-hidden /> Packing slip
                </a>
                {me.data?.role === "owner" && (
                  <ConfirmButton label="Undo" question="Undo this dispatch? Its goods go back into stock, and its photos open again to correct." confirmLabel="Undo dispatch" onConfirm={() => undo.mutate({ id: b.id, dispatchId: s.id })} />
                )}
              </span>
            )}
          </li>
        ))}
        {b.uses.map((u) => (
          <li key={u.saleId}>
            <strong>
              Sold from trial, challan{" "}
              <Link href={`/stock/challans/${u.id}`} className="code">
                {u.number}
              </Link>
            </strong>
            <span>
              {show(u.units)} {u.units === 1 ? "unit" : "units"}. Stock didn't change: they left it with the trial.
            </span>
            <span className="quiet">
              {u.at.name}, {when(u.at.at)}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}

function DeleteBill({ b }: { b: Bill }) {
  const [, go] = useLocation();
  const discard = trpc.bills.discard.useMutation({
    onSuccess: () => {
      toast("Bill deleted");
      go(b.trial ? `/stock/challans/${b.trial.id}` : "/dispatch/bills");
      void refreshAll();
    },
  });
  return (
    <div className="head-delete bill-delete">
      <ConfirmButton label="Delete this bill" question="Delete this bill and its PDF? Nothing has gone out on it." confirmLabel="Delete bill" onConfirm={() => discard.mutate({ id: b.id })} />
    </div>
  );
}
