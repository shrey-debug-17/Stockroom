import { ArrowLeft, FileUp, Search } from "lucide-react";
import { useDeferredValue, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { formatDay } from "../rules/dates";
import { looseCode } from "../rules/lines";
import { messageOf, refreshAll, refuseLarge, trpc, type ChallanImport } from "../api";
import { ChangedSince } from "../components/Dispatch";
import { toast } from "../components/toast";
import { Nameplate } from "../components/Nameplate";
import { productPath } from "../links";
import { ConfirmButton, LoadError, Loading, show, when } from "../components/ui";
import { StockTabs } from "./Stock";

const STATUS: Record<string, { label: string; tone: string } | undefined> = {
  billed: { label: "Billed", tone: "tag-good" },
  trial: { label: "On trial", tone: "tag-check" },
  returned: { label: "Returned", tone: "tag-wait" },
  used: { label: "Used in panel", tone: "" },
};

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
                {shown.slice(0, 300).map((c) => {
                  const status = STATUS[c.statusKind];
                  return (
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
                          {c.out > 0 && <span>{show(c.out)} taken from stock</span>}
                          {c.onTrial > 0 && <span className="trial-note">{show(c.onTrial)} on trial</span>}
                          {c.dispatch === "waiting" && !c.cameBack && <span className="dispatch-note">Waiting for dispatch</span>}
                          {c.dispatch === "packing" && <span className="dispatch-note">Being packed</span>}
                          {c.dispatch === "dispatched" && <span>Dispatched</span>}
                          {c.changed && <span className="trial-note">Register changed after dispatch</span>}
                        </span>
                        <span className="challan-status">
                          {c.unclear > 0 ? (
                            <span className="tag tag-check">Check quantity</span>
                          ) : status ? (
                            <span className={`tag ${status.tone}`}>{status.label}</span>
                          ) : c.status ? (
                            <span className="status-note">{c.status}</span>
                          ) : null}
                        </span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {shown.length > 300 && <p className="quiet">Showing the latest 300. Search to find older ones.</p>}
        </>
      )}
    </>
  );
}

function UploadRegister({ lastImport }: { lastImport: ChallanImport | null }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [result, setResult] = useState<{ challans: number; added: number; changed: number; problems: string[] } | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const upload = async (file: File) => {
    setBusy(true);
    setProblem("");
    setResult(null);
    try {
      refuseLarge(file, 10);
      const response = await fetch("/api/challans/register", { method: "POST", body: file, headers: { "content-type": "application/octet-stream", "x-file-name": encodeURIComponent(file.name) } });
      const body = (await response.json()) as { message?: string; challans: number; added: number; changed: number; problems: string[] };
      if (!response.ok) throw new Error(body.message ?? "The register wasn't uploaded. Try again.");
      setResult(body);
      toast(body.added || body.changed ? `${body.added} new, ${body.changed} changed` : "Nothing new in the register");
      await refreshAll();
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setBusy(false);
    }
  };
  const problems = result?.problems ?? lastImport?.problems ?? [];
  return (
    <section className="block register">
      <p>Upload finance's challan register (Excel or CSV) whenever it's updated. Each challan is added once; uploading again only applies what changed.</p>
      {lastImport && (
        <p className="quiet">
          Last uploaded by {lastImport.at.name}, {when(lastImport.at.at)}: {lastImport.challans} {lastImport.challans === 1 ? "challan" : "challans"}, {lastImport.added} new, {lastImport.changed} changed.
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
    </section>
  );
}

const EFFECT = {
  out: "Taken out of stock",
  "came-back": "Came back from trial: counted in stock",
  "not-packed": "Added to the register after the dispatch: it wasn't packed",
  "awaiting-dispatch": "Still in stock: goes out when the dispatch is confirmed",
  "on-trial": "On trial: still counted in stock until it's billed",
  "not-received": "Not in stock: never received through Stockroom",
  "before-stock": "Not taken out: it went before Stockroom recorded this product",
  unclear: "Not taken out until the quantity is clear",
} as const;

export function ChallanPage({ id }: { id: string }) {
  const challan = trpc.challans.get.useQuery({ id });
  const me = trpc.auth.me.useQuery();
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
      <p className="back">
        <Link href="/stock/challans">
          <ArrowLeft aria-hidden /> Challans
        </Link>
      </p>
      {challan.isPending && <Loading what="challan" />}
      {challan.isError && <LoadError title="Challan" error={challan.error} retry={() => void challan.refetch()} />}
      {challan.data && (
        <>
          <div className="page-head">
            <h1>
              Challan <span className="code">{challan.data.number}</span>
            </h1>
          </div>
          <dl className="stock-facts">
            <div className="is-wide">
              <dt>Sent to</dt>
              <dd>{challan.data.company || "Not written"}</dd>
            </div>
            <div>
              <dt>Date</dt>
              <dd>{formatDay(challan.data.date)}</dd>
            </div>
            {challan.data.salesPerson && (
              <div>
                <dt>Sales</dt>
                <dd>{challan.data.salesPerson}</dd>
              </div>
            )}
            {challan.data.status && (
              <div className="is-wide">
                <dt>Status</dt>
                <dd className="status-text">{challan.data.status}</dd>
              </div>
            )}
          </dl>
          {challan.data.dispatch !== "register" && (
            <p className={`notice dispatch-link ${challan.data.dispatch === "dispatched" ? "notice-good" : ""}`}>
              <span>
                {challan.data.dispatch === "dispatched" ? "Dispatched." : challan.data.dispatch === "packing" ? "Being packed in the store." : "Waiting to be packed in the store."}
              </span>
              <Link href={`/dispatch/${id}`} className="button">
                {challan.data.dispatch === "dispatched" ? "See what was packed" : "Open in Dispatch"}
              </Link>
            </p>
          )}
          <ChangedSince changes={challan.data.changes} />
          <section className="block">
            <h2>Products</h2>
            <ul className="rows">
              {challan.data.lines.map((l) => (
                <li key={l.key} className={`row challan-line ${l.stock === "unclear" ? "is-unclear" : ""}`}>
                  <span className="row-main">
                    {l.supplier && (
                      <span className="supplier-cell">
                        <Nameplate name={l.supplier} logo={l.logo} supplierKey={l.supplierKey} />
                        <span>{l.supplier}</span>
                      </span>
                    )}
                    <strong className="code">{l.model}</strong>
                    {l.name && <span>{l.name}</span>}
                    {l.serials.length > 0 && <span>Lot or serial: {l.serials.join(", ")}</span>}
                    <span>
                      {l.stock === "out" && l.productKey ? <Link href={productPath(l.productKey)}>{EFFECT.out}</Link> : EFFECT[l.stock]}
                    </span>
                    {l.note && <span className="line-note">{l.note}</span>}
                    <span>Sheet {l.rows.length === 1 ? `row ${l.rows[0]}` : `rows ${l.rows.join(", ")}`}</span>
                  </span>
                  <span className="ledger-qty">{l.qty === null ? "?" : show(l.qty)}</span>
                </li>
              ))}
            </ul>
          </section>
          <p className="quiet">
            Last changed by an upload from {challan.data.updated.name}, {when(challan.data.updated.at)}. To correct it, fix the register and upload it again.
          </p>
          {me.data?.role === "owner" && challan.data.dispatch !== "dispatched" && (
            <ConfirmButton
              label="Remove this challan"
              question="Remove this challan from Stockroom? Units it took out of stock go back in. Take it out of the register too, or the next upload adds it again."
              confirmLabel="Remove challan"
              onConfirm={() => remove.mutate({ id })}
            />
          )}
        </>
      )}
    </>
  );
}
