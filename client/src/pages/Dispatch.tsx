import { ArrowLeft, FileDown } from "lucide-react";
import { Link } from "wouter";
import { formatDay } from "../rules/dates";
import { trpc } from "../api";
import { DispatchSection } from "../components/Dispatch";
import { LoadError, Loading, show } from "../components/ui";

/** The store's list: challans to pack, the one being packed first, then oldest first. */
export function DispatchListPage() {
  const list = trpc.challans.list.useQuery();
  const all = list.data?.challans ?? [];
  // Goods that came back from a customer aren't packed again.
  const open = all
    .filter((c) => (c.dispatch === "waiting" || c.dispatch === "packing") && c.statusKind !== "returned")
    .sort((a, b) => Number(b.dispatch === "packing") - Number(a.dispatch === "packing") || a.date.localeCompare(b.date) || a.number.localeCompare(b.number));
  const done = all.filter((c) => c.dispatch === "dispatched").slice(0, 20);
  return (
    <>
      <div className="page-head">
        <h1>Dispatch</h1>
      </div>
      {list.isPending && <Loading what="challans" />}
      {list.isError && <LoadError error={list.error} retry={() => void list.refetch()} />}
      {list.data && (
        <>
          <section className="block">
            <h2>To pack</h2>
            {open.length === 0 ? (
              <p className="quiet">Nothing to pack. New challans show here when finance uploads the register.</p>
            ) : (
              <ul className="rows">
                {open.map((c) => (
                  <li key={c.id}>
                    <Link href={`/dispatch/${c.id}`} className="row dispatch-row">
                      <span className="row-main">
                        <strong className="code">{c.number}</strong>
                        <strong>{c.company || "Company not written"}</strong>
                        <span>
                          {formatDay(c.date)} · {c.lines} {c.lines === 1 ? "product" : "products"}, {show(c.units)} {c.units === 1 ? "unit" : "units"}
                        </span>
                      </span>
                      <span className={`tag ${c.dispatch === "packing" ? "tag-wait" : ""}`}>{c.dispatch === "packing" ? "Being packed" : "To pack"}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>
          {done.length > 0 && (
            <section className="block">
              <h2>Recently dispatched</h2>
              <ul className="rows">
                {done.map((c) => (
                  <li key={c.id} className="row">
                    <Link href={`/dispatch/${c.id}`} className="row-main">
                      <strong className="code">{c.number}</strong>
                      <span>{c.company || "Company not written"}</span>
                    </Link>
                    <a className="link" href={`/api/dispatch/${c.id}/slip.pdf`}>
                      <FileDown aria-hidden /> Packing slip
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </>
  );
}

/** One challan's packing, on its own screen for the worker. */
export function DispatchPage({ id }: { id: string }) {
  const challan = trpc.challans.get.useQuery({ id });
  return (
    <>
      <p className="back">
        <Link href="/dispatch">
          <ArrowLeft aria-hidden /> Dispatch
        </Link>
      </p>
      {challan.isPending && <Loading what="challan" />}
      {challan.isError && <LoadError error={challan.error} retry={() => void challan.refetch()} />}
      {challan.data && (
        <>
          <div className="page-head">
            <h1>
              Challan <span className="code">{challan.data.number}</span>
            </h1>
          </div>
          <p className="dispatch-for">
            <strong>{challan.data.company || "Company not written"}</strong>
            <span>
              {formatDay(challan.data.date)}
              {challan.data.salesPerson ? ` · ${challan.data.salesPerson}` : ""} ·{" "}
              <Link href={`/stock/challans/${id}`}>Challan details</Link>
            </span>
          </p>
          {challan.data.dispatch === "register" ? (
            <p className="quiet">This challan's stock went out when the register was uploaded, before dispatch was used. It has nothing to pack.</p>
          ) : (
            <DispatchSection challanId={id} />
          )}
        </>
      )}
    </>
  );
}
