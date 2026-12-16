import { keepPreviousData } from "@tanstack/react-query";
import { FileUp, Search } from "lucide-react";
import { useDeferredValue, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { formatDay } from "../../../shared/dates";
import { api, messageOf, refreshAll, trpc, uploadFile } from "../api";
import { CameraButton } from "../components/CameraButton";
import { toast } from "../components/toast";
import { Loading, LoadError, show } from "../components/ui";

const PROGRESS = {
  "not-started": ["Nothing received yet", "tag"],
  partial: ["Partly received", "tag tag-wait"],
  complete: ["All received", "tag tag-good"],
  excess: ["Too many received", "tag tag-bad"],
} as const;

export function InvoicesPage() {
  const [, go] = useLocation();
  const [search, setSearch] = useState("");
  const term = useDeferredValue(search);
  const list = trpc.invoices.list.useQuery({ search: term }, { placeholderData: keepPreviousData });
  const picker = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);

  const add = async (files: File[]) => {
    if (files.length === 0) return;
    setUploading(true);
    let last = "";
    for (const file of files) {
      try {
        last = await api.invoices.create.mutate({ fileId: await uploadFile(file) });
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
          <CameraButton label="Photograph invoice" className="button button-main" disabled={uploading} onPhoto={(photo) => void add([photo])} />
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
        <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Invoice number, supplier or product code" aria-label="Search invoices" />
      </label>

      {list.isPending && <Loading what="invoices" />}
      {list.isError && <LoadError error={list.error} retry={() => void list.refetch()} />}
      {list.data?.invoices.length === 0 &&
        (term.trim() ? (
          <p className="quiet">No invoice matches “{term}”. Try part of the number or the product code.</p>
        ) : (
          <div className="empty">
            <h2>Add your first invoice</h2>
            <p>Photograph the supplier's invoice, or choose an image or PDF. Stockroom reads the details, and you check them before anything counts.</p>
          </div>
        ))}
      {list.data && list.data.invoices.length > 0 && (
        <ul className="rows">
          {list.data.invoices.map((invoice) => {
            const [label, style] = PROGRESS[invoice.progress];
            const draft = invoice.status === "draft";
            return (
              <li key={invoice.id}>
                <Link href={`/invoices/${invoice.id}`} className="row">
                  <span className="row-main">
                    <strong className="code">{invoice.invoiceNumber || "No invoice number yet"}</strong>
                    <span>{invoice.supplier || "Supplier not read yet"}</span>
                  </span>
                  <span className="row-side">
                    <span>{formatDay(invoice.invoiceDate)}</span>
                    {!draft && (
                      <span>
                        {show(invoice.totals.received)} of {show(invoice.totals.ordered)} received
                      </span>
                    )}
                  </span>
                  <span className={draft ? "tag tag-check" : style}>{draft ? "Needs review" : label}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
      {list.data?.more && <p className="quiet">Showing the 100 most recent. Search to find older invoices.</p>}
    </>
  );
}
