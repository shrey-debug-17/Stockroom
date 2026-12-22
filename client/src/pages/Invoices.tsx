import { keepPreviousData } from "@tanstack/react-query";
import { FileUp, Search } from "lucide-react";
import { useDeferredValue, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Link, useLocation } from "wouter";
import { formatDay } from "../rules/dates";
import { api, messageOf, refreshAll, trpc, uploadFile } from "../api";
import { CameraButton } from "../components/CameraButton";
import { canScanLive, ScanButton } from "../components/LiveInvoice";
import { Nameplate } from "../components/Nameplate";
import { InvoiceRows, PROGRESS, Status } from "../components/status";
import { toast } from "../components/toast";
import { Loading, LoadError, show } from "../components/ui";
import { keepOriginal } from "../readings";
import { INVOICE_SIDE, shrinkPhoto } from "../shrinkPhoto";

export function InvoicesPage() {
  const [, go] = useLocation();
  const [search, setSearch] = useState("");
  const term = useDeferredValue(search).trim();
  const picker = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);

  const add = async (files: File[]) => {
    if (files.length === 0) return;
    setUploading(true);
    let last = "";
    for (const file of files) {
      try {
        const smaller = await shrinkPhoto(file, INVOICE_SIDE);
        const fileId = await uploadFile(smaller);
        if (smaller !== file) keepOriginal(fileId, file);
        last = await api.invoices.create.mutate({ fileId });
      } catch (error) {
        toast(`${file.name}: ${messageOf(error)}`, "error");
      }
    }
    setUploading(false);
    if (files.length === 1 && last) go(`/invoices/${last}`);
    else void refreshAll();
  };
  const addByHand = trpc.invoices.create.useMutation({ onSuccess: (id) => refreshAll().then(() => go(`/invoices/${id}`)) });

  return (
    <>
      <div className="page-head">
        <h1>Invoices</h1>
        <div className="actions">
          <ScanButton disabled={uploading} onSaved={(id) => go(`/invoices/${id}`)} />
          <CameraButton label={canScanLive() ? "Take photo" : "Photograph invoice"} className={canScanLive() ? "button" : "button button-main"} disabled={uploading} onPhoto={(photo) => void add([photo])} />
          <button type="button" className="button" onClick={() => picker.current?.click()} disabled={uploading}>
            <FileUp aria-hidden /> {uploading ? "Uploading…" : "Choose file"}
          </button>
          <button type="button" className="link" onClick={() => addByHand.mutate({ fileId: null })} disabled={addByHand.isPending}>
            Type one in
          </button>
        </div>
        <input
          ref={picker}
          type="file"
          hidden
          multiple
          accept="image/jpeg,image/png,image/webp,application/pdf"
          onChange={(e) => {
            void add([...(e.target.files ?? [])]);
            e.target.value = "";
          }}
        />
      </div>

      <label className="search">
        <Search aria-hidden />
        <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Invoice, supplier, code" aria-label="Search invoices" />
      </label>

      {term ? <SearchResults term={term} /> : <Suppliers />}
    </>
  );
}

function SearchResults({ term }: { term: string }) {
  const list = trpc.invoices.list.useQuery({ search: term }, { placeholderData: keepPreviousData });
  if (list.isPending) return <Loading what="invoices" />;
  if (list.isError) return <LoadError error={list.error} retry={() => void list.refetch()} />;
  if (list.data.invoices.length === 0) return <p className="quiet">No invoice matches “{term}”. Try part of the number or the product code.</p>;
  return (
    <>
      <InvoiceRows invoices={list.data.invoices} />
      {list.data.more && <p className="quiet">Showing the 100 most recent matches. Type more to narrow it down.</p>}
    </>
  );
}

function Suppliers() {
  const list = trpc.suppliers.list.useQuery();
  const utils = trpc.useUtils();
  const [, go] = useLocation();
  if (list.isPending) return <Loading what="suppliers" />;
  if (list.isError) return <LoadError error={list.error} retry={() => void list.refetch()} />;
  if (list.data.length === 0)
    return (
      <div className="empty">
        <h2>Add your first invoice</h2>
        <p>Scan the supplier's invoice with the camera, take a photo, or choose an image or PDF. Stockroom reads the details, and you check them before anything counts. Invoices are then grouped here by supplier.</p>
      </div>
    );

  // The tile's plate grows into the supplier page's plate, where the browser can animate it.
  const open = (key: string) => (e: React.MouseEvent) => {
    const href = `/suppliers/${key}`;
    if (!("startViewTransition" in document) || e.metaKey || e.ctrlKey || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    e.preventDefault();
    const ready = utils.suppliers.get.prefetch({ key }).catch(() => undefined);
    document.startViewTransition(async () => {
      await ready;
      flushSync(() => go(href));
    });
  };

  return (
    <>
      <h2 className="section-title">
        Suppliers <span className="count-pill">{list.data.length}</span>
      </h2>
      <ul className="tiles">
        {list.data.map((c, i) => {
          const share = c.totals.ordered > 0 ? Math.min(c.totals.received / c.totals.ordered, 1) : 0;
          const [label, lamp] = PROGRESS[c.progress];
          return (
            <li key={c.key} style={{ "--i": i } as React.CSSProperties}>
              <Link href={`/suppliers/${c.key}`} className="tile" onClick={open(c.key)} onPointerEnter={() => void utils.suppliers.get.prefetch({ key: c.key })}>
                <Nameplate name={c.name} logo={c.logo} supplierKey={c.key} />
                <span className="tile-name">{c.name}</span>
                <span className="tile-meta">
                  {c.invoiceCount} {c.invoiceCount === 1 ? "invoice" : "invoices"}
                  {c.latest && <>, latest {formatDay(c.latest)}</>}
                </span>
                <span className="meter" role="img" aria-label={`${show(c.totals.received)} of ${show(c.totals.ordered)} units received`}>
                  <span className="meter-fill" style={{ "--share": share } as React.CSSProperties} data-excess={c.totals.excess > 0 || undefined} />
                </span>
                <span className="tile-foot">
                  <span className="number">
                    {show(c.totals.received)} / {show(c.totals.ordered)} units
                  </span>
                  {c.toReview > 0 ? <Status lamp="check">{c.toReview} to review</Status> : <Status lamp={lamp}>{label}</Status>}
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </>
  );
}
