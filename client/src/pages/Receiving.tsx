import { PackagePlus } from "lucide-react";
import { Link, useLocation } from "wouter";
import { refreshAll, trpc } from "../api";
import { Loading, LoadError, when } from "../components/ui";

interface BatchRow {
  id: string;
  name: string;
  sample: boolean;
  createdAt: string;
  invoice: { supplier: string; invoiceNumber: string } | null;
  items: number;
  confirmed: number;
  toReview: number;
}

export function BatchRows({ batches, showInvoice = false }: { batches: BatchRow[]; showInvoice?: boolean }) {
  return (
    <ul className="rows">
      {batches.map((b) => (
        <li key={b.id}>
          <Link href={`/receiving/${b.id}`} className="row">
            <span className="row-main">
              <strong>{b.name}</strong>
              {showInvoice && b.invoice && (
                <span>
                  <span className="code">{b.invoice.invoiceNumber || "Invoice not read yet"}</span> {b.invoice.supplier}
                </span>
              )}
              {showInvoice && !b.invoice && <span>{b.sample ? "An example of a read label" : "Not linked to an invoice"}</span>}
            </span>
            <span className="row-side">
              {!b.sample && <span>{when(b.createdAt)}</span>}
              <span>
                {b.items} {b.items === 1 ? "item" : "items"}
                {b.confirmed > 0 && `, ${b.confirmed} confirmed`}
              </span>
            </span>
            {b.sample ? (
              <span className="tag">Sample</span>
            ) : !b.invoice ? (
              <span className="tag tag-wait">Waiting for invoice</span>
            ) : b.toReview > 0 ? (
              <span className="tag tag-check">{b.toReview} to review</span>
            ) : b.items > 0 ? (
              <span className="tag tag-good">All confirmed</span>
            ) : (
              <span className="tag">Empty</span>
            )}
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function ReceivingPage() {
  const [, go] = useLocation();
  const batches = trpc.receiving.batches.useQuery({ invoiceId: null });
  const start = trpc.receiving.createBatch.useMutation({ onSuccess: (id) => refreshAll().then(() => go(`/receiving/${id}`)) });
  return (
    <>
      <div className="page-head">
        <h1>Receiving</h1>
        <button
          type="button"
          className="button button-main"
          disabled={start.isPending}
          onClick={() => start.mutate({ name: `Delivery ${new Date().toLocaleDateString("en-IN", { day: "numeric", month: "short" })}`, invoiceId: null })}
        >
          <PackagePlus aria-hidden /> Receive without invoice
        </button>
      </div>
      <p className="lead">If you have the invoice, open it and start receiving from there. Without one, photograph the products now and link them later.</p>
      {batches.isPending && <Loading what="deliveries" />}
      {batches.isError && <LoadError error={batches.error} retry={() => void batches.refetch()} />}
      {batches.data && <BatchRows batches={batches.data} showInvoice />}
      {batches.data && batches.data.length >= 200 && <p className="quiet">Showing the latest 200 deliveries. Older ones are listed on their invoice.</p>}
    </>
  );
}
