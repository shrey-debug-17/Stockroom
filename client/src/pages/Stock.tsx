import { ArrowLeft, Search } from "lucide-react";
import { useDeferredValue, useState } from "react";
import { Link } from "wouter";
import { looseCode } from "../rules/lines";
import { refreshAll, trpc, type ProductStock } from "../api";
import { Nameplate } from "../components/Nameplate";
import { toast } from "../components/toast";
import { formatDay } from "../rules/dates";
import { productPath } from "../links";
import { TRIAL } from "../components/trials";
import { LoadError, Loading, show, when } from "../components/ui";

const units = (n: number) => `${show(n)} ${Math.abs(n) === 1 ? "unit" : "units"}`;

const MOVE_TITLE: Record<ProductStock["moves"][number]["kind"], string> = {
  received: "Received",
  receipt_voided: "Receipt undone",
  trial_out: "Sent out on trial",
  sent_out: "Sent out",
  sent_out_changed: "Challan changed",
  trial_back: "Came back from trial",
  trial_back_undone: "Return undone",
  bill_out: "Sold and dispatched",
  bill_undone: "Dispatch undone",
  dispatch_undone: "Dispatch undone",
  challan_removed: "Challan removed",
};

/** The views of stock: what's here, and the challans that goods leave on. */
export function StockTabs({ current }: { current: "stock" | "challans" }) {
  return (
    <nav className="tabs" aria-label="Stock">
      <Link href="/stock" aria-current={current === "stock" ? "page" : undefined}>
        In stock
      </Link>
      <Link href="/stock/challans" aria-current={current === "challans" ? "page" : undefined}>
        Challans
      </Link>
    </nav>
  );
}

export function StockPage() {
  const list = trpc.stock.list.useQuery();
  const me = trpc.auth.me.useQuery();
  const [search, setSearch] = useState("");
  const term = useDeferredValue(search.trim());

  const products = list.data?.products ?? [];
  const words = term.toLowerCase();
  const folded = looseCode(term);
  const shown = term
    ? products.filter(
        (p) =>
          `${p.code} ${p.name} ${p.supplier}`.toLowerCase().includes(words) || (folded.length >= 3 && looseCode(p.code).includes(folded)),
      )
    : products;

  return (
    <>
      <div className="page-head">
        <h1>Stock</h1>
      </div>
      <StockTabs current="stock" />
      <p className="quiet stock-note">What's in the store: everything confirmed in receiving, less what went out on challans and bills. Goods out on trial aren't counted here until they come back.</p>
      {me.data?.role === "owner" && <StockCheck />}
      {list.isPending && <Loading what="stock" />}
      {list.isError && <LoadError error={list.error} retry={() => void list.refetch()} />}
      {list.data && products.length === 0 && <p className="quiet">Nothing in stock yet. Units are added here when a receipt is confirmed in receiving.</p>}
      {products.length > 0 && (
        <>
          <p className="stock-total">
            <strong>{units(list.data!.units)}</strong> of {products.length} {products.length === 1 ? "product" : "products"}
          </p>
          <label className="search">
            <Search aria-hidden />
            <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Code, name or supplier" aria-label="Find a product" />
          </label>
          {shown.length === 0 && <p className="quiet">No product matches “{term}”.</p>}
          {shown.length > 0 && (
            <div className="table-list">
              <div className="list-head stock-cols" aria-hidden="true">
                <span>Supplier</span>
                <span>Product</span>
                <span className="end">In stock</span>
              </div>
              <ul>
                {shown.map((p) => (
                  <li key={p.key}>
                    <Link href={productPath(p.key)} className={`list-line stock-cols ${p.onHand < 0 ? "is-short" : p.onHand > 0 ? "" : "is-empty"}`}>
                      <span className="supplier-cell">
                        <Nameplate name={p.supplier} logo={p.logo} supplierKey={p.supplierKey} />
                        <span>
                          {p.supplier}
                          {p.otherSuppliers > 0 && <span className="quiet"> and {p.otherSuppliers} more</span>}
                        </span>
                      </span>
                      <span className="product-cell">
                        <strong className="code">{p.code || p.name}</strong>
                        {p.code && p.name && <span>{p.name}</span>}
                        {p.onHand < 0 && <span className="short-note">More sent out than received. A receipt may be missing.</span>}
                        {p.onTrial > 0 && <span className="trial-note">{show(p.onTrial)} more out with customers</span>}
                      </span>
                      <span className="stock-qty">
                        <strong>{show(p.onHand)}</strong>
                        <span>{Math.abs(p.onHand) === 1 ? "unit" : "units"}</span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </>
  );
}

/** For the owner: whether stock agrees with its history and with every receipt. */
function StockCheck() {
  const check = trpc.stock.check.useQuery();
  const fix = trpc.stock.fix.useMutation({
    onSuccess: async ({ added, removed }) => {
      toast(added || removed ? `Stock updated from ${added + removed} ${added + removed === 1 ? "receipt" : "receipts"}` : "Stock was already up to date");
      await refreshAll();
    },
    onError: (error) => toast(error.message, "error"),
  });
  if (!check.data) return null;
  const c = check.data;
  if (c.ok) {
    return (
      <p className="quiet stock-check">
        Checked: stock matches all {show(c.receipts)} confirmed {c.receipts === 1 ? "receipt" : "receipts"}.
      </p>
    );
  }
  return (
    <div className="notice notice-bad" role="alert">
      <div>
        <p>Stock doesn't match its history:</p>
        <ul className="problems">
          {c.problems.slice(0, 8).map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      </div>
      {c.unsynced > 0 && (
        <button type="button" className="button" disabled={fix.isPending} onClick={() => fix.mutate()}>
          Update stock from receipts
        </button>
      )}
    </div>
  );
}

export function ProductStockPage({ productKey }: { productKey: string }) {
  const product = trpc.stock.product.useQuery({ key: productKey });
  return (
    <>
      <p className="back">
        <Link href="/stock">
          <ArrowLeft aria-hidden /> Stock
        </Link>
      </p>
      {product.isPending && <Loading what="product" />}
      {product.isError && <LoadError title="Product" error={product.error} retry={() => void product.refetch()} />}
      {product.data && <ProductDetail p={product.data} />}
    </>
  );
}

function ProductDetail({ p }: { p: ProductStock }) {
  return (
    <>
      <div className="page-head">
        <h1 className="code">{p.code || p.name}</h1>
      </div>
      {p.code && p.name && <p className="product-name">{p.name}</p>}
      <dl className="stock-facts">
        <div className={p.onHand < 0 ? "is-short" : ""}>
          <dt>In stock</dt>
          <dd>{units(p.onHand)}</dd>
        </div>
        {p.reserved > 0 && (
          <div>
            <dt>Free to use</dt>
            <dd>{units(p.available)}</dd>
          </div>
        )}
        <div>
          <dt>Units per box</dt>
          <dd>{show(p.unitsPerBox)}</dd>
        </div>
        <div className="is-wide">
          <dt>{p.suppliers > 1 ? "Last supplier" : "Supplier"}</dt>
          <dd className="supplier-cell">
            <Nameplate name={p.supplier} logo={p.logo} supplierKey={p.supplierKey} />
            <span>
              {p.supplier}
              {p.suppliers > 1 && <span className="quiet"> ({p.suppliers} suppliers)</span>}
            </span>
          </dd>
        </div>
      </dl>

      {p.trials.length > 0 && (
        <section className="block">
          <h2>Out with customers</h2>
          <p>Not in the stock above. They go back into it when they are returned.</p>
          <ul className="rows">
            {p.trials.map((t) => (
              <li key={t.id}>
                <Link href={`/stock/challans/${t.id}`} className="row">
                  <span className="row-main">
                    <strong>{t.company || "Company not written"}</strong>
                    <span>
                      Challan <span className="code">{t.number}</span>, sent {formatDay(t.since)}
                    </span>
                    <span>{TRIAL[t.state].label}</span>
                  </span>
                  <span className="stock-qty">
                    <strong>{show(t.qty)}</strong>
                    <span>{t.qty === 1 ? "unit" : "units"}</span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="block">
        <h2>History</h2>
        <ul className="rows ledger">
          {p.moves.map((m) => (
            <li key={m.id} className="row ledger-row">
              <span className="row-main">
                <strong>{MOVE_TITLE[m.kind]}</strong>
                {m.invoice && (
                  <span>
                    {m.invoice.id && m.invoice.number ? (
                      <>
                        Invoice <Link href={`/invoices/${m.invoice.id}`} className="code">{m.invoice.number}</Link>
                      </>
                    ) : (
                      "Invoice"
                    )}{" "}
                    from {m.party}
                    {m.batch?.name && (
                      <>
                        , delivery <Link href={`/receiving/${m.batch.id}`}>{m.batch.name}</Link>
                      </>
                    )}
                  </span>
                )}
                {m.challan && (
                  <span>
                    Challan {m.challan.id ? <Link href={`/stock/challans/${m.challan.id}`} className="code">{m.challan.number || "?"}</Link> : <span className="code">{m.challan.number || "?"}</span>}
                    {m.day && `, ${formatDay(m.day)}`} {m.kind.startsWith("trial_back") ? "from" : "to"} {m.party}
                  </span>
                )}
                {m.bill && (
                  <span>
                    Bill {m.bill.id ? <Link href={`/dispatch/bills/${m.bill.id}`} className="code">{m.bill.number || "?"}</Link> : <span className="code">?</span>}
                    {m.day && `, ${formatDay(m.day)}`} to {m.party || "a customer"}
                  </span>
                )}
                {m.reason && <span>Reason: {m.reason}</span>}
                <span>
                  {m.challan || m.bill ? "Recorded by " : ""}
                  {m.at.name}, {when(m.at.at)}
                </span>
              </span>
              <span className={`ledger-qty ${m.qty < 0 ? "is-out" : "is-in"}`}>
                {m.qty > 0 ? "+" : "−"}
                {show(Math.abs(m.qty))}
              </span>
            </li>
          ))}
        </ul>
        {p.moves.length >= 300 && <p className="quiet">Showing the latest 300 changes.</p>}
      </section>
    </>
  );
}
