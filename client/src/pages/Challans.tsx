import { ArrowLeft, FileUp, PackageCheck, Search, Undo2 } from "lucide-react";
import { useDeferredValue, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { formatDay } from "../rules/dates";
import { looseCode } from "../rules/lines";
import { messageOf, refreshAll, refuseLarge, trpc, type Challan, type ChallanImport, type ChallanRow, type RegisterImport } from "../api";
import { ChangedSince } from "../components/Dispatch";
import { KIND_NAME, Sorter, SortNotice } from "../components/Sorter";
import { toast } from "../components/toast";
import { RecordReturn, TrialTag, UploadBill } from "../components/trials";
import { Nameplate } from "../components/Nameplate";
import { productPath } from "../links";
import { ConfirmButton, LoadError, Loading, show, when } from "../components/ui";
import { StockTabs } from "./Stock";

/** What a challan is, in one lamp: where its trial stands, or what somebody said it is. */
function KindTag({ c }: { c: Pick<ChallanRow, "ask" | "kind" | "trial" | "unclear"> }) {
  if (c.ask) return <span className="tag tag-check">Sort it</span>;
  if (c.unclear > 0) return <span className="tag tag-check">Check quantity</span>;
  if (c.trial.state) return <TrialTag state={c.trial.state} />;
  return c.kind === "rts" ? <span className="tag">Return of another</span> : null;
}

export function ChallansPage() {
  const list = trpc.challans.list.useQuery();
  const [search, setSearch] = useState("");
  const term = useDeferredValue(search.trim());
  const challans = list.data?.challans ?? [];
  const words = term.toLowerCase();
  const folded = looseCode(term);
  const shown = term
    ? challans.filter(
        (c) => `${c.number} ${c.company} ${c.salesPerson} ${c.models}`.toLowerCase().includes(words) || (folded.length >= 3 && looseCode(c.models).includes(folded)),
      )
    : challans;

  return (
    <>
      <div className="page-head">
        <h1>Stock</h1>
      </div>
      <StockTabs current="challans" />
      <SortNotice count={list.data?.toChoose ?? 0} />
      <UploadRegister lastImport={list.data?.lastImport ?? null} />
      {list.isPending && <Loading what="challans" />}
      {list.isError && <LoadError error={list.error} retry={() => void list.refetch()} />}
      {list.data && challans.length === 0 && <p className="quiet">No challans yet. Upload the register to add them.</p>}
      {challans.length > 0 && (
        <>
          <label className="search">
            <Search aria-hidden />
            <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Challan, company or model" aria-label="Find a challan" />
          </label>
          {shown.length === 0 && <p className="quiet">No challan matches “{term}”.</p>}
          {shown.length > 0 && (
            <div className="table-list">
              <div className="list-head challan-cols" aria-hidden="true">
                <span>Challan</span>
                <span>Sent to</span>
                <span>Products</span>
                <span className="end">Status</span>
              </div>
              <ul>
                {shown.slice(0, 300).map((c) => (
                  <li key={c.id}>
                    <Link href={`/stock/challans/${c.id}`} className="list-line challan-cols">
                      <span className="challan-no">
                        <strong className="code">{c.number}</strong>
                        <span>{formatDay(c.date)}</span>
                      </span>
                      <span className="challan-to">
                        <strong>{c.company || "Company not written"}</strong>
                        {c.salesPerson && <span>{c.salesPerson}</span>}
                      </span>
                      <span className="challan-what">
                        <span>
                          {c.lines} {c.lines === 1 ? "product" : "products"}, {show(c.units)} {c.units === 1 ? "unit" : "units"}
                        </span>
                        {c.trial.out > 0 && <span>{show(c.trial.out)} out with the customer</span>}
                        {c.trial.back > 0 && <span>{show(c.trial.back)} came back</span>}
                        {c.dispatch === "waiting" && !c.trial.state && <span className="dispatch-note">To pack</span>}
                        {c.dispatch === "packing" && <span className="dispatch-note">Being packed</span>}
                        {c.changed && <span className="trial-note">Register changed after dispatch</span>}
                      </span>
                      <span className="challan-status">
                        <KindTag c={c} />
                        {c.status && (c.ask || c.kind === "other") && <span className="status-note">{c.status}</span>}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {shown.length > 300 && <p className="quiet">Showing the latest 300. Search to find older ones.</p>}
        </>
      )}
    </>
  );
}

/** "11 billed, 4 returned, 1 trial and 4 to sort", of the challans just uploaded. */
function sortedAs({ sorted: s }: RegisterImport): string {
  const parts = [
    s.trial && `${s.trial} ${s.trial === 1 ? "trial" : "trials"}`,
    s.rts && `${s.rts} returned (RTS)`,
    s.bill && `${s.bill} bill done`,
    s.mixed && `${s.mixed} partly returned or billed`,
    s.other && `${s.other} something else`,
    s.ask && `${s.ask} to sort`,
  ].filter((p): p is string => Boolean(p));
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : (parts[0] ?? "none");
}

function UploadRegister({ lastImport }: { lastImport: ChallanImport | null }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [result, setResult] = useState<RegisterImport | null>(null);
  const [asking, setAsking] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const upload = async (file: File) => {
    setBusy(true);
    setProblem("");
    setResult(null);
    try {
      refuseLarge(file, 10);
      const response = await fetch("/api/challans/register", { method: "POST", body: file, headers: { "content-type": "application/octet-stream", "x-file-name": encodeURIComponent(file.name) } });
      const body = (await response.json()) as RegisterImport & { message?: string };
      if (!response.ok) throw new Error(body.message ?? "The register wasn't uploaded. Try again.");
      setResult(body);
      toast(body.added || body.changed ? `${body.added} new, ${body.changed} changed` : "Nothing new in the register");
      await refreshAll();
      // Whoever uploaded it knows best what an unclear remark means, so they are asked straight away.
      if (body.toChoose > 0) setAsking(true);
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setBusy(false);
    }
  };
  const problems = result?.problems ?? lastImport?.problems ?? [];
  return (
    <section className="block register">
      <p>Upload finance's challan register (Excel or CSV) whenever it's updated. Its remarks say which challans are trials, returned or billed. Uploading again only applies what changed.</p>
      {lastImport && (
        <p className="quiet">
          Last uploaded by {lastImport.at.name}, {when(lastImport.at.at)}: {lastImport.challans} {lastImport.challans === 1 ? "challan" : "challans"}, {lastImport.added} new, {lastImport.changed} changed.
        </p>
      )}
      {result && (
        <p role="status">
          <strong>In this file:</strong> {sortedAs(result)}.
        </p>
      )}
      {problem && (
        <div className="notice notice-bad" role="alert">
          <p>{problem}</p>
        </div>
      )}
      {problems.length > 0 && (
        <details className="notice">
          <summary>
            {problems.length} {problems.length === 1 ? "thing" : "things"} to check in the register
          </summary>
          <ul className="problems">
            {problems.slice(0, 30).map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </details>
      )}
      <button type="button" className="button button-main" disabled={busy} onClick={() => picker.current?.click()}>
        <FileUp aria-hidden /> {busy ? "Uploading…" : "Upload challan register"}
      </button>
      <input
        ref={picker}
        type="file"
        hidden
        accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void upload(file);
        }}
      />
      {asking && <Sorter onClose={() => setAsking(false)} />}
    </section>
  );
}

/* ------------------------------------------------------------- one challan */

const EFFECT: Record<Challan["lines"][number]["stock"], string> = {
  choose: "Nothing is done with it until the challan is sorted",
  "return-of": "Counted on the trial it came back from",
  "awaiting-dispatch": "Still in stock: goes out when the dispatch is confirmed",
  "on-trial": "Out with the customer, and out of stock",
  sold: "Sold. It left stock when it went out",
  "came-back": "Back in stock",
  out: "Taken out of stock",
  stays: "Stays in stock",
  "not-packed": "Added to the register after the dispatch: it wasn't packed",
  "not-received": "Not counted in stock: never received through Stockroom",
  "before-stock": "Stock not changed: it went before Stockroom counted this product",
  unclear: "Not taken out until the quantity is clear",
};

export function ChallanPage({ id }: { id: string }) {
  const challan = trpc.challans.get.useQuery({ id });
  return (
    <>
      <p className="back">
        <Link href="/stock/challans">
          <ArrowLeft aria-hidden /> Challans
        </Link>
      </p>
      {challan.isPending && <Loading what="challan" />}
      {challan.isError && <LoadError title="Challan" error={challan.error} retry={() => void challan.refetch()} />}
      {challan.data && <Detail c={challan.data} />}
    </>
  );
}

function Detail({ c }: { c: Challan }) {
  const me = trpc.auth.me.useQuery();
  const owner = me.data?.role === "owner";
  const [sorting, setSorting] = useState(false);
  const [, go] = useLocation();
  const remove = trpc.challans.remove.useMutation({
    onSuccess: () => {
      toast("Challan removed");
      go("/stock/challans");
      void refreshAll();
    },
  });
  return (
    <>
      <div className="page-head">
        <h1>
          Challan <span className="code">{c.number}</span>
        </h1>
        <KindTag c={{ ...c, unclear: 0 }} />
      </div>
      {c.ask && (
        <div className="notice">
          <p>
            <strong>What is this challan?</strong> Its remark doesn't say whether it's a trial, a return or billed{c.kind ? ", so its goods stay as they were" : ", so nothing is done with its goods"} until somebody does.
          </p>
          <button type="button" className="button button-main" onClick={() => setSorting(true)}>
            Sort it
          </button>
          {sorting && <Sorter only={c.id} onClose={() => setSorting(false)} />}
        </div>
      )}
      {c.returnOf && (
        <p className="notice notice-good dispatch-link">
          <span>
            These goods came back from challan <span className="code">{c.returnOf.number}</span>, and are counted there.
          </span>
          <Link href={`/stock/challans/${c.returnOf.id}`} className="button">
            Open challan {c.returnOf.number}
          </Link>
        </p>
      )}
      <NextStep c={c} />
      {c.notes.map((n) => (
        <p key={n} className="notice">
          {n}
        </p>
      ))}
      <ChangedSince changes={c.changes} />
      <dl className="stock-facts">
        <div className="is-wide">
          <dt>Sent to</dt>
          <dd>{c.company || "Not written"}</dd>
        </div>
        <div>
          <dt>Date</dt>
          <dd>{formatDay(c.date)}</dd>
        </div>
        {c.salesPerson && (
          <div>
            <dt>Sales</dt>
            <dd>{c.salesPerson}</dd>
          </div>
        )}
        {c.trial.sent > 0 && (
          <>
            <div>
              <dt>Out now</dt>
              <dd>{show(c.trial.out)}</dd>
            </div>
            {c.trial.back > 0 && (
              <div>
                <dt>Came back</dt>
                <dd>{show(c.trial.back)}</dd>
              </div>
            )}
            {c.trial.sold > 0 && (
              <div>
                <dt>Sold</dt>
                <dd>{show(c.trial.sold)}</dd>
              </div>
            )}
          </>
        )}
        {c.kinds.map((k) => (
          <div key={k.remark} className="is-wide">
            <dt>Remark in the register</dt>
            <dd className="status-text">
              {k.remark || "None"}
              {k.kind && (
                <span className="quiet">
                  {k.how === "chosen" ? `Sorted as: ${KIND_NAME[k.kind]}${k.note ? `, ${k.note}` : ""}. By ${k.by?.name}, ${k.by ? when(k.by.at) : ""}` : `Read as: ${KIND_NAME[k.kind]}`}
                </span>
              )}
            </dd>
          </div>
        ))}
      </dl>
      <section className="block">
        <h2>Products</h2>
        <ul className="rows">
          {c.lines.map((l) => (
            <li key={l.key} className={`row challan-line ${l.stock === "unclear" ? "is-unclear" : ""}`}>
              <span className="row-main">
                {l.supplier && (
                  <span className="supplier-cell">
                    <Nameplate name={l.supplier} logo={l.logo} supplierKey={l.supplierKey} />
                    <span>{l.supplier}</span>
                  </span>
                )}
                <strong className="code">{l.productKey ? <Link href={productPath(l.productKey)}>{l.model}</Link> : l.model}</strong>
                {l.name && <span>{l.name}</span>}
                {l.serials.length > 0 && <span>Lot or serial: {l.serials.join(", ")}</span>}
                <span>{EFFECT[l.stock]}</span>
                {(l.back > 0 || l.sold > 0) && (
                  <span className="line-figures">
                    {show(l.sent)} sent{l.back > 0 && `, ${show(l.back)} came back`}
                    {l.sold > 0 && `, ${show(l.sold)} sold`}
                    {l.out > 0 && `, ${show(l.out)} still out`}
                  </span>
                )}
                {l.remarks.length > 1 && l.remarks.map((r, i) => <span key={i}>{`${r.qty === null ? "?" : show(r.qty)}: ${r.remark || "no remark"}`}</span>)}
                {l.dropped && <span className="line-note">Sent on this challan, and not in the register any more</span>}
                {l.note && <span className="line-note">{l.note}</span>}
                {l.rows.length > 0 && <span>Sheet {l.rows.length === 1 ? `row ${l.rows[0]}` : `rows ${l.rows.join(", ")}`}</span>}
              </span>
              <span className="ledger-qty">{l.qty === null ? (l.dropped ? show(l.sent) : "?") : show(l.qty)}</span>
            </li>
          ))}
        </ul>
      </section>
      <History c={c} owner={owner} />
      <p className="quiet">
        Last changed by an upload from {c.updated.name}, {when(c.updated.at)}. To correct its date, company or quantities, fix the register and upload it again.
      </p>
      {owner && !c.ask && !c.returnOf && <Resort c={c} />}
      {owner && c.dispatch !== "dispatched" && (
        <ConfirmButton
          label="Remove this challan"
          question="Remove this challan from Stockroom? Units it took out of stock go back in. Take it out of the register too, or the next upload adds it again."
          confirmLabel="Remove challan"
          onConfirm={() => remove.mutate({ id: c.id })}
        />
      )}
    </>
  );
}

/** The one thing to do next with this challan's goods. */
function NextStep({ c }: { c: Challan }) {
  const [returning, setReturning] = useState(false);
  if (c.dispatch === "waiting" || c.dispatch === "packing") {
    return (
      <p className="notice dispatch-link">
        <span>{c.dispatch === "packing" ? "Being packed in the store." : "Waiting to be packed in the store."}</span>
        <Link href={`/dispatch/${c.id}`} className="button">
          Open in Dispatch
        </Link>
      </p>
    );
  }
  if (c.trial.out === 0) {
    return c.dispatch === "dispatched" ? (
      <p className="notice notice-good dispatch-link">
        <span>Packed and sent from the store.</span>
        <Link href={`/dispatch/${c.id}`} className="button">
          See what was packed
        </Link>
      </p>
    ) : null;
  }
  const units = `${show(c.trial.out)} ${c.trial.out === 1 ? "unit is" : "units are"}`;
  return (
    <section className="block next-step">
      <p>
        {c.trial.toBill > 0 ? (
          <>
            <strong>Bill done.</strong> Upload the bill to close this trial. The {show(c.trial.toBill)} {c.trial.toBill === 1 ? "unit" : "units"} left stock when the trial went out, so stock doesn't change.
          </>
        ) : (
          <>
            <strong>{units} out on trial.</strong> When goods come back, write down how many. When the customer keeps them, upload the bill.
          </>
        )}
      </p>
      {returning ? (
        <RecordReturn challan={c} onDone={() => setReturning(false)} />
      ) : (
        <div className="actions">
          <UploadBill trial={c.id} main={c.trial.toBill > 0} />
          <button type="button" className="button" onClick={() => setReturning(true)}>
            <Undo2 aria-hidden /> Record a return
          </button>
          {c.dispatch === "dispatched" && (
            <Link href={`/dispatch/${c.id}`} className="link">
              <PackageCheck aria-hidden /> See what was packed
            </Link>
          )}
        </div>
      )}
    </section>
  );
}

const EVENT: Record<Challan["history"][number]["what"], string> = {
  added: "Came in with the register",
  chosen: "Sorted as",
  dispatched: "Packed and sent",
  marked: "Marked as already sent",
  left: "Taken as gone, by the register's remark",
  returned: "Came back",
  "returned-register": "Came back, by the register's remark",
  "returned-challan": "Came back on challan",
  sold: "Sold",
};

function History({ c, owner }: { c: Challan; owner: boolean }) {
  const undoReturn = trpc.challans.undoReturn.useMutation({ onSuccess: () => void refreshAll().then(() => toast("Return undone. The goods are out again.")) });
  const undoSale = trpc.challans.undoSale.useMutation({ onSuccess: () => void refreshAll().then(() => toast("Sale undone. The goods are out on trial again.")) });
  return (
    <section className="block">
      <h2>What happened</h2>
      <ol className="timeline">
        {c.history.map((e, i) => (
          <li key={`${e.what}-${e.id || i}`} className={e.undone ? "is-undone" : ""}>
            <strong>
              {EVENT[e.what]}
              {e.what === "chosen" && `: ${KIND_NAME[e.number as keyof typeof KIND_NAME]}`}
              {e.what === "returned-challan" && (
                <>
                  {" "}
                  <Link href={`/stock/challans/${e.link}`} className="code">
                    {e.number}
                  </Link>
                </>
              )}
              {e.what === "sold" &&
                (e.link ? (
                  <>
                    {" on bill "}
                    <Link href={`/dispatch/bills/${e.link}`} className="code">
                      {e.number || "?"}
                    </Link>
                  </>
                ) : (
                  ", without its bill"
                ))}
            </strong>
            {e.items.length > 0 && <span>{e.items.map((g) => `${show(g.qty)} × ${g.model}`).join(", ")}</span>}
            {e.note && <span>{e.note}</span>}
            <span className="quiet">
              {e.at.name}, {when(e.at.at)}
            </span>
            {e.undone && (
              <span className="quiet">
                Undone by {e.undone.name}, {when(e.undone.at)}
              </span>
            )}
            {owner && !e.undone && e.what === "returned" && (
              <ConfirmButton label="Undo this return" question="Undo this return? The units leave stock again and are out on trial." confirmLabel="Undo return" onConfirm={() => undoReturn.mutate({ id: c.id, returnId: e.id })} />
            )}
            {owner && !e.undone && e.what === "sold" && (
              <ConfirmButton label="Undo this sale" question="Undo this sale? The units are out on trial again, and the bill can be used once more. Stock doesn't change." confirmLabel="Undo sale" onConfirm={() => undoSale.mutate({ id: c.id, saleId: e.id })} />
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

/** For the owner: the remark was read, or sorted by somebody, as the wrong thing. */
function Resort({ c }: { c: Challan }) {
  const [open, setOpen] = useState(false);
  const [remark, setRemark] = useState(c.kinds[0]?.remark ?? "");
  const [kind, setKind] = useState<"trial" | "rts" | "bill" | "other" | "">("");
  const [goods, setGoods] = useState<"pack" | "left" | "stay">("left");
  const [note, setNote] = useState("");
  const choose = trpc.challans.choose.useMutation({
    onSuccess: async () => {
      setOpen(false);
      toast("Changed. Stock follows.");
      await refreshAll();
    },
  });
  if (!open) {
    return (
      <button type="button" className="link" onClick={() => setOpen(true)}>
        This is sorted wrong
      </button>
    );
  }
  return (
    <form
      className="ask"
      onSubmit={(e) => {
        e.preventDefault();
        if (kind) choose.mutate({ ids: [c.id], remark, kind, note: note.trim(), goods: kind === "other" ? goods : null });
      }}
    >
      <p>Say what it is instead. Stock changes to match, and it stays this way for as long as the register's remark is the same.</p>
      {c.kinds.length > 1 && (
        <label className="pick">
          <span>Which remark</span>
          <select value={remark} onChange={(e) => setRemark(e.target.value)}>
            {c.kinds.map((k) => (
              <option key={k.remark} value={k.remark}>
                {k.remark || "No remark"}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="pick">
        <span>It is</span>
        <select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
          <option value="">Choose</option>
          {(["trial", "rts", "bill", "other"] as const).map((k) => (
            <option key={k} value={k}>
              {KIND_NAME[k]}
            </option>
          ))}
        </select>
      </label>
      {kind === "other" && (
        <label className="pick">
          <span>Its goods</span>
          <select value={goods} onChange={(e) => setGoods(e.target.value as typeof goods)}>
            <option value="pack">still have to be packed and sent</option>
            <option value="left">have gone, and won't come back</option>
            <option value="stay">don't leave our store</option>
          </select>
        </label>
      )}
      <div className="field">
        <label htmlFor="resort-note">{kind === "other" ? "What is it?" : "Note (optional)"}</label>
        <input id="resort-note" value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} autoComplete="off" />
      </div>
      <div className="actions">
        <button type="submit" className="button button-main" disabled={!kind || choose.isPending}>
          {choose.isPending ? "Saving…" : "Change it"}
        </button>
        <button type="button" className="button" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
    </form>
  );
}
