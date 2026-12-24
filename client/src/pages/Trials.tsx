import { keepPreviousData } from "@tanstack/react-query";
import { FileText, Search } from "lucide-react";
import { useDeferredValue, useState } from "react";
import { Link, useSearchParams } from "wouter";
import { formatDay } from "../rules/dates";
import { api, messageOf, refreshAll, trpc, type TrialRow } from "../api";
import { SortNotice } from "../components/Sorter";
import { toast } from "../components/toast";
import { DispatchTabs, TrialTag, UploadBill } from "../components/trials";
import { ConfirmButton, LoadError, Loading, show } from "../components/ui";

const SHOW = [
  { show: "open", label: "Out now", count: "open", none: "Nothing is out on trial." },
  { show: "bill", label: "Bill to upload", count: "bill", none: "No bill is missing." },
  { show: "to-pack", label: "To pack", count: "toPack", none: "No trial is waiting to be packed." },
  { show: "returned", label: "Returned", count: "returned", none: "Nothing has come back yet." },
  { show: "sold", label: "Sold", count: "sold", none: "No trial has been sold yet." },
  { show: "all", label: "All", count: "all", none: "No trials yet. They come in with the challan register." },
] as const;

/** Every trial: who has what, for how long, what came back, what was sold, and which bills are missing. */
export function TrialsPage() {
  const [params, setParams] = useSearchParams();
  const wanted = SHOW.find((s) => s.show === params.get("show")) ?? SHOW[0];
  const [search, setSearch] = useState("");
  const term = useDeferredValue(search.trim());
  const list = trpc.challans.trials.useQuery({ show: wanted.show, search: term }, { placeholderData: keepPreviousData });
  const me = trpc.auth.me.useQuery();
  const d = list.data;
  return (
    <>
      <div className="page-head">
        <h1>Dispatch</h1>
      </div>
      <DispatchTabs current="trials" />
      {list.isPending && <Loading what="trials" />}
      {list.isError && <LoadError error={list.error} retry={() => void list.refetch()} />}
      {d && (
        <>
          <SortNotice count={d.toChoose} />
          <dl className="readout trial-readout">
            <div>
              <dt>Units on trial</dt>
              <dd>{show(d.out)}</dd>
            </div>
            <div>
              <dt>Customers</dt>
              <dd>{show(d.customers)}</dd>
            </div>
            <div className={d.toBill > 0 ? "is-due" : ""}>
              <dt>Units billed, bill not uploaded</dt>
              <dd>{show(d.toBill)}</dd>
            </div>
          </dl>
          <div className="chips" role="group" aria-label="Show">
            {SHOW.map((s) => (
              <button key={s.show} type="button" aria-pressed={s.show === wanted.show} onClick={() => setParams(s.show === "open" ? {} : { show: s.show }, { replace: true })}>
                {s.label} <span>{d.counts[s.count]}</span>
              </button>
            ))}
          </div>
          {d.counts.all > 0 && (
            <label className="search">
              <Search aria-hidden />
              <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Challan, customer, model or bill" aria-label="Find a trial" />
            </label>
          )}
          {d.trials.length === 0 && <p className="quiet">{term ? `No trial here matches “${term}”.` : wanted.none}</p>}
          {wanted.show === "bill" && !term && me.data?.role === "owner" && d.trials.length > 0 && <CloseOld trials={d.trials} />}
          {d.trials.length > 0 && (
            <div className="table-list">
              <div className="list-head trial-cols" aria-hidden="true">
                <span>Challan</span>
                <span>Customer</span>
                <span>Products</span>
                <span className="end">Sent</span>
                <span className="end">Back</span>
                <span className="end">Sold</span>
                <span className="end">Out</span>
                <span>Status</span>
              </div>
              <ul>
                {d.trials.map((t) => (
                  <Trial key={t.id} t={t} />
                ))}
              </ul>
            </div>
          )}
          {d.more && <p className="quiet">Showing the first {d.trials.length}. Search to find the others.</p>}
        </>
      )}
    </>
  );
}

const SHOWN_LINES = 4;

function Trial({ t }: { t: TrialRow }) {
  const out = t.trial.out > 0;
  const figures = [
    { label: "Sent", value: t.trial.state === "to-pack" ? 0 : t.trial.sent },
    { label: "Back", value: t.trial.back },
    { label: "Sold", value: t.trial.sold },
    { label: "Out", value: t.trial.out },
  ];
  return (
    <li className="trial-item">
      <div className="list-line trial-cols">
        <span className="trial-no">
          <Link href={`/stock/challans/${t.id}`} className="cover code">
            {t.number}
          </Link>
          <span>{t.trial.state === "to-pack" ? `Challan of ${formatDay(t.date)}` : `Sent ${formatDay(t.trial.since)}`}</span>
          {out && t.trial.state !== "bill" && <span className={t.daysOut >= 30 ? "is-late" : ""}>{t.daysOut === 0 ? "Out since today" : `${t.daysOut} ${t.daysOut === 1 ? "day" : "days"} out`}</span>}
        </span>
        <span className="trial-to">
          <strong>{t.company || "Company not written"}</strong>
          {t.salesPerson && <span>{t.salesPerson}</span>}
        </span>
        <span className="trial-what">
          {t.lines.slice(0, SHOWN_LINES).map((l, i) => (
            <span key={i}>
              <span className="code">{l.model}</span> × {l.qty === null ? "?" : show(l.qty)}
              {l.name && <span className="quiet"> {l.name}</span>}
            </span>
          ))}
          {t.lines.length > SHOWN_LINES && <span className="quiet">and {t.lines.length - SHOWN_LINES} more</span>}
        </span>
        <dl className="trial-figures">
          {figures.map((f) => (
            <div key={f.label} className={f.value ? "" : "is-none"}>
              <dt>{f.label}</dt>
              <dd>{show(f.value)}</dd>
            </div>
          ))}
        </dl>
        <span className="trial-state">
          <TrialTag state={t.trial.state} />
          {t.bills.map((b) => (
            <Link key={b.id} href={`/dispatch/bills/${b.id}`} className="link">
              <FileText aria-hidden /> Bill {b.number}
            </Link>
          ))}
          {t.closedWithout && <span className="quiet">Closed without its bill</span>}
          {t.trial.state === "bill" && <UploadBill trial={t.id} />}
        </span>
      </div>
    </li>
  );
}

const AT_ONCE = 50;

/** Challans billed before Stockroom kept trials: nobody will look for those bills any more. */
function CloseOld({ trials }: { trials: TrialRow[] }) {
  const [busy, setBusy] = useState(false);
  const close = async () => {
    setBusy(true);
    let done = 0;
    try {
      for (let i = 0; i < trials.length; i += AT_ONCE) done += await api.challans.closeWithoutBill.mutate({ ids: trials.slice(i, i + AT_ONCE).map((t) => t.id) });
      toast(`${done} ${done === 1 ? "trial" : "trials"} closed as sold`);
    } catch (error) {
      toast(done ? `${done} closed, then it stopped. ${messageOf(error)}` : messageOf(error), "error");
    }
    await refreshAll();
    setBusy(false);
  };
  if (busy) return <p role="status">Closing…</p>;
  return (
    <div className="close-old">
      <ConfirmButton
        label={trials.length === 1 ? "Close it without its bill" : `Close all ${trials.length} without their bills`}
        question={`Close ${trials.length === 1 ? "this trial" : `these ${trials.length} trials`} as sold, without uploading ${trials.length === 1 ? "its bill" : "the bills"}? For challans billed long ago. Stock doesn't change.`}
        confirmLabel="Close as sold"
        onConfirm={() => void close()}
      />
    </div>
  );
}
