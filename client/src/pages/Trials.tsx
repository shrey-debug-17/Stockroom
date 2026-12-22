import { Link } from "wouter";
import { formatDay } from "../rules/dates";
import { trpc } from "../api";
import { productPath } from "../links";
import { LoadError, Loading, show } from "../components/ui";
import { StockTabs } from "./Stock";

const days = (n: number) => (n === 0 ? "out today" : `${n} ${n === 1 ? "day" : "days"} out`);

/** Who has what on trial, longest out first. Trials stay counted in stock until they're billed. */
export function TrialsPage() {
  const list = trpc.challans.trials.useQuery();
  return (
    <>
      <div className="page-head">
        <h1>Stock</h1>
      </div>
      <StockTabs current="trials" />
      {list.isPending && <Loading what="trials" />}
      {list.isError && <LoadError error={list.error} retry={() => void list.refetch()} />}
      {list.data && list.data.customers.length === 0 && <p className="quiet">Nothing is out on trial.</p>}
      {list.data && list.data.customers.length > 0 && (
        <>
          <p>
            <strong>{show(list.data.units)} {list.data.units === 1 ? "unit" : "units"}</strong> on trial with {list.data.customers.length} {list.data.customers.length === 1 ? "customer" : "customers"},
            on {list.data.challans} {list.data.challans === 1 ? "challan" : "challans"}. They still count in stock until the register says they're billed or returned.
          </p>
          {list.data.customers.map((customer) => (
            <section key={customer.company} className="block trial-customer">
              <div className="trial-head">
                <h2>{customer.company}</h2>
                <span className={`tag ${customer.daysOut >= 30 ? "tag-bad" : customer.daysOut >= 15 ? "tag-check" : ""}`}>{days(customer.daysOut)}</span>
              </div>
              <ul className="rows">
                {customer.challans.map((c) => (
                  <li key={c.id} className="row trial-challan">
                    <span className="row-main">
                      <Link href={`/stock/challans/${c.id}`}>
                        <strong className="code">Challan {c.number}</strong>
                      </Link>
                      <span>
                        {c.dispatch === "dispatched" ? `Dispatched ${formatDay(c.since)}` : c.dispatch === "register" ? `Sent ${formatDay(c.date)}` : "Not dispatched yet"}
                        {c.salesPerson ? ` · ${c.salesPerson}` : ""}
                      </span>
                      {c.lines.map((l, i) => (
                        <span key={i} className="trial-line">
                          {l.productKey ? (
                            <Link href={productPath(l.productKey)} className="code">
                              {l.model}
                            </Link>
                          ) : (
                            <span className="code">{l.model}</span>
                          )}
                          {l.name ? ` ${l.name}` : ""} × {l.qty === null ? "?" : show(l.qty)}
                        </span>
                      ))}
                      {c.status && <span>Register: {c.status}</span>}
                    </span>
                    <span className="ledger-qty">{days(c.daysOut)}</span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </>
      )}
    </>
  );
}
