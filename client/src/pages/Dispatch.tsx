import { ArrowLeft, FileDown } from "lucide-react";
import { useState } from "react";
import { Link } from "wouter";
import { formatDay } from "../rules/dates";
import { api, messageOf, refreshAll, trpc } from "../api";
import { DispatchSection } from "../components/Dispatch";
import { SortNotice } from "../components/Sorter";
import { toast } from "../components/toast";
import { DispatchTabs } from "../components/trials";
import { ConfirmButton, LoadError, Loading, show } from "../components/ui";
import { RpcError } from "../rpc";

/** Waiting longer than this, a challan's goods have most likely left without being packed here. */
const LONG_AGO = 14;

/** Marked a few at a time, so each request is short and what is done stays done if the signal drops. */
const AT_ONCE = 20;

/** The store's list: challans to pack, the one being packed first, then oldest first. */
export function DispatchListPage() {
  const list = trpc.challans.list.useQuery();
  const me = trpc.auth.me.useQuery();
  const [marking, setMarking] = useState<{ tried: number; all: number } | null>(null);
  const all = list.data?.challans ?? [];
  const open = all
    .filter((c) => c.dispatch === "waiting" || c.dispatch === "packing")
    .sort((a, b) => Number(b.dispatch === "packing") - Number(a.dispatch === "packing") || a.date.localeCompare(b.date) || a.number.localeCompare(b.number));
  const done = all.filter((c) => c.dispatch === "dispatched").slice(0, 20);
  const before = new Date(Date.now() - LONG_AGO * 86_400_000).toISOString().slice(0, 10);
  const old = open.filter((c) => c.dispatch === "waiting" && c.date < before);
  const markAll = async (ids: string[]) => {
    let done = 0;
    let stopped = "";
    for (let i = 0; i < ids.length && !stopped; i += AT_ONCE) {
      setMarking({ tried: i, all: ids.length });
      try {
        done += await api.dispatch.markSent.mutate({ challanIds: ids.slice(i, i + AT_ONCE) });
      } catch (error) {
        // Somebody else marked or packed these in the meantime: go on with the rest.
        if (!(error instanceof RpcError && error.data.code === "CONFLICT")) stopped = messageOf(error);
      }
    }
    await refreshAll();
    setMarking(null);
    const marked = `${done} ${done === 1 ? "challan" : "challans"} marked as already sent`;
    if (stopped) toast(done > 0 ? `${marked}, then it stopped. ${stopped}` : stopped, "error");
    else toast(marked);
  };
  return (
    <>
      <div className="page-head">
        <h1>Dispatch</h1>
      </div>
      <DispatchTabs current="pack" />
      {list.isPending && <Loading what="challans" />}
      {list.isError && <LoadError error={list.error} retry={() => void list.refetch()} />}
      {list.data && (
        <>
          <SortNotice count={list.data.toChoose} />
          <section className="block">
            <h2>Challans to pack</h2>
            {open.length === 0 ? (
              <p className="quiet">Nothing to pack. New trials show here when finance uploads the register.</p>
            ) : (
              <>
                {me.data?.role === "owner" && old.length > 0 && (
                  <div className="notice">
                    <p>
                      {old.length} {old.length === 1 ? "challan is" : "challans are"} more than two weeks old. If those goods have left already, mark them, so nobody packs them and stock follows the register.
                    </p>
                    {marking ? (
                      <p role="status">
                        Marking {marking.tried + 1} to {Math.min(marking.tried + AT_ONCE, marking.all)} of {marking.all}. Keep this page open.
                      </p>
                    ) : (
                      <ConfirmButton
                        label={old.length === 1 ? "Mark it as already sent" : `Mark all ${old.length} as already sent`}
                        question={`Mark ${old.length === 1 ? "this challan" : `these ${old.length} challans`}, dated before ${formatDay(before)}, as already sent?`}
                        confirmLabel="Mark as sent"
                        onConfirm={() => void markAll(old.map((c) => c.id))}
                      />
                    )}
                  </div>
                )}
                <ul className="rows">
                  {open.map((c) => (
                    <li key={c.id}>
                      <Link href={`/dispatch/${c.id}`} className="row dispatch-row">
                        <span className="row-main">
                          <strong className="code">{c.number}</strong>
                          <strong>{c.company || "Company not written"}</strong>
                          <span>
                            {formatDay(c.date)} · {c.lines} {c.lines === 1 ? "product" : "products"}, {show(c.units)} {c.units === 1 ? "unit" : "units"}
                            {c.kind === "trial" ? " · for trial" : c.kind === "bill" ? " · register says bill done" : c.kind === "rts" ? " · register says returned" : ""}
                          </span>
                        </span>
                        <span className={`tag ${c.dispatch === "packing" ? "tag-wait" : ""}`}>{c.dispatch === "packing" ? "Being packed" : "To pack"}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </>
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
                      {c.changed && <span className="trial-note">Register changed after dispatch</span>}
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
      {challan.isError && <LoadError title="Challan" error={challan.error} retry={() => void challan.refetch()} />}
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
          <DispatchSection challanId={id} />
        </>
      )}
    </>
  );
}
