import { keepPreviousData } from "@tanstack/react-query";
import { FileDown, Search } from "lucide-react";
import { useDeferredValue, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { formatDay } from "../rules/dates";
import { groupLines } from "../rules/lines";
import { trpc } from "../api";
import { InvoiceChart } from "../components/InvoiceChart";
import { LoadError, Loading, show } from "../components/ui";

export function ReportsPage() {
  return (
    <>
      <div className="page-head">
        <h1>Reports</h1>
      </div>
      <Attention />
      <InvoiceReports />
      <ProductTotals />
    </>
  );
}

/* ---------------------------------------------------------- needs action */

function Attention() {
  const overview = trpc.reports.overview.useQuery();
  if (overview.isPending) return <Loading what="what needs attention" />;
  if (overview.isError) return <LoadError error={overview.error} retry={() => void overview.refetch()} />;
  const o = overview.data;
  const nothing = o.toSort === 0 && [o.toReview, o.uncounted, o.waitingForInvoice, o.toBill, o.excess, o.pending].every((g) => g.count === 0);
  return (
    <section className="block">
      <h2>Needs attention</h2>
      {nothing && <p className="quiet">Nothing is waiting. Every invoice is confirmed and fully received, and every photo is counted.</p>}
      <div className="attention">
        <Group count={o.toReview.count} title={(n) => `${n} ${n === 1 ? "invoice" : "invoices"} to review`} note="Nothing counts against them until confirmed.">
          {o.toReview.shown.map((i) => (
            <Link key={i.id} href={`/invoices/${i.id}`}>
              <span className="code">{i.invoiceNumber || "No number yet"}</span> {i.supplier}
            </Link>
          ))}
        </Group>
        <Group count={o.uncounted.count} title={(n) => `${n} ${n === 1 ? "delivery has" : "deliveries have"} items not counted`} note="Photographed, but no receipt confirmed yet.">
          {o.uncounted.shown.map((b) => (
            <Link key={b.id} href={`/receiving/${b.id}`}>
              {b.name}, {b.items} {b.items === 1 ? "item" : "items"}
            </Link>
          ))}
        </Group>
        <Group count={o.waitingForInvoice.count} title={(n) => `${n} ${n === 1 ? "delivery is" : "deliveries are"} waiting for an invoice`} note="Link them when the invoice arrives.">
          {o.waitingForInvoice.shown.map((b) => (
            <Link key={b.id} href={`/receiving/${b.id}`}>
              {b.name}, {b.items} {b.items === 1 ? "item" : "items"}
            </Link>
          ))}
        </Group>
        <Group count={o.toSort} title={(n) => `${n} ${n === 1 ? "challan needs" : "challans need"} sorting`} note="Nobody has said yet whether they are trials, returned or billed.">
          <Link href="/stock/challans">Open challans</Link>
        </Group>
        <Group count={o.toBill.count} title={(n) => `${n} ${n === 1 ? "trial is" : "trials are"} billed, and the bill isn't uploaded`} note="Upload the bill to close them.">
          {o.toBill.shown.map((c) => (
            <Link key={c.id} href={`/stock/challans/${c.id}`}>
              <span className="code">{c.number}</span> {c.company}
            </Link>
          ))}
        </Group>
        <Group count={o.excess.count} tone="bad" title={(n) => `${n} ${n === 1 ? "invoice has" : "invoices have"} more received than ordered`} note="Check with the supplier.">
          {o.excess.shown.map((i) => (
            <Link key={i.id} href={`/invoices/${i.id}`}>
              <span className="code">{i.invoiceNumber}</span> {show(i.totals.excess)} over
            </Link>
          ))}
        </Group>
        <Group count={o.pending.count} title={(n) => `${n} ${n === 1 ? "invoice is" : "invoices are"} still waiting for goods`} note="Confirmed, but not everything has arrived.">
          {o.pending.shown.map((i) => (
            <Link key={i.id} href={`/invoices/${i.id}`}>
              <span className="code">{i.invoiceNumber}</span> {show(i.totals.pending)} to come
            </Link>
          ))}
        </Group>
      </div>
    </section>
  );
}

function Group({ count, title, note, tone, children }: { count: number; title: (n: number) => string; note: string; tone?: "bad"; children: ReactNode }) {
  if (count === 0) return null;
  return (
    <div className={`attention-group ${tone === "bad" ? "is-bad" : ""}`}>
      <h3>{title(count)}</h3>
      <p className="quiet">{note}</p>
      <div className="attention-links">{children}</div>
    </div>
  );
}

/* ---------------------------------------------------- ordered vs received */

function InvoiceReports() {
  const [search, setSearch] = useState("");
  const term = useDeferredValue(search);
  const list = trpc.invoices.list.useQuery({ search: term }, { placeholderData: keepPreviousData });
  const [open, setOpen] = useState<string | null>(null);
  const confirmed = list.data?.invoices.filter((i) => i.status === "confirmed") ?? [];
  return (
    <section className="block">
      <h2>Ordered against received</h2>
      <p>Open an invoice to see each product, or download its full report with the invoice and product photos.</p>
      <label className="search">
        <Search aria-hidden />
        <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Invoice, supplier, code" aria-label="Find an invoice" />
      </label>
      {list.isError && <LoadError error={list.error} retry={() => void list.refetch()} />}
      {list.data && confirmed.length === 0 && <p className="quiet">{term ? `No confirmed invoice matches “${term}”.` : "No confirmed invoices yet."}</p>}
      <ul className="report-list">
        {confirmed.map((i) => (
          <li key={i.id}>
            <button type="button" className="report-row" aria-expanded={open === i.id} onClick={() => setOpen(open === i.id ? null : i.id)}>
              <span className="row-main">
                <strong className="code">{i.invoiceNumber}</strong>
                <span>
                  {i.supplier}
                  {formatDay(i.invoiceDate) && `, ${formatDay(i.invoiceDate)}`}
                </span>
              </span>
              <span className="report-share">
                {show(i.totals.received)} of {show(i.totals.ordered)}
              </span>
            </button>
            {open === i.id && <InvoiceDetail id={i.id} />}
          </li>
        ))}
      </ul>
      {list.data?.more && <p className="quiet">Showing the {term ? "100 most recent matches" : "latest ones"}. Search by number, supplier or product to find others.</p>}
    </section>
  );
}

function InvoiceDetail({ id }: { id: string }) {
  const invoice = trpc.invoices.get.useQuery({ id });
  if (invoice.isPending) return <Loading what="invoice" />;
  if (invoice.isError) return <LoadError error={invoice.error} retry={() => void invoice.refetch()} />;
  const rows = groupLines(invoice.data.lines).map((g) => ({
    key: g.key,
    name: g.productCode || g.description || "Unnamed product",
    detail: [g.productCode && g.description, g.lines.length > 1 && `${g.lines.length} lines`].filter(Boolean).join(", "),
    balance: g.balance,
  }));
  return (
    <div className="report-detail">
      <InvoiceChart rows={rows} />
      <Downloads id={id} />
    </div>
  );
}

export function Downloads({ id }: { id: string }) {
  return (
    <div className="actions">
      <a className="button" href={`/api/reports/invoices/${id}/pdf`} download>
        <FileDown aria-hidden /> Download PDF
      </a>
      <a className="button" href={`/api/reports/invoices/${id}/xlsx`} download>
        <FileDown aria-hidden /> Download Excel
      </a>
    </div>
  );
}

/* ----------------------------------------------------------- per product */

function ProductTotals() {
  const products = trpc.reports.products.useQuery();
  return (
    <section className="block">
      <div className="block-head">
        <h2>By product</h2>
        <a className="button" href="/api/reports/summary.xlsx" download>
          <FileDown aria-hidden /> Download all as Excel
        </a>
      </div>
      <p>Every product across confirmed invoices, with what is still to come first.</p>
      {products.isPending && <Loading what="products" />}
      {products.isError && <LoadError error={products.error} retry={() => void products.refetch()} />}
      {products.data?.length === 0 && <p className="quiet">No confirmed invoices yet.</p>}
      {products.data && products.data.length > 0 && (
        <div className="table-wrap">
          <table className="numbers">
            <thead>
              <tr>
                <th scope="col">Product</th>
                <th scope="col">Invoices</th>
                <th scope="col">Ordered</th>
                <th scope="col">Received</th>
                <th scope="col">Pending</th>
                <th scope="col">Excess</th>
              </tr>
            </thead>
            <tbody>
              {products.data.map((p) => (
                <tr key={`${p.productCode}|${p.description}`}>
                  <th scope="row">
                    <span className="code">{p.productCode || p.description}</span>
                    {p.productCode && p.description && <span className="quiet"> {p.description}</span>}
                  </th>
                  <td data-label="Invoices">{p.invoiceCount}</td>
                  <td data-label="Ordered">{show(p.ordered)}</td>
                  <td data-label="Received">{show(p.received)}</td>
                  <td data-label="Pending">{show(p.pending)}</td>
                  <td data-label="Excess" className={p.excess > 0 ? "is-excess" : ""}>
                    {show(p.excess)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
