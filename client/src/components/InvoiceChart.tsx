import type { Balance } from "../../../shared/reconcile";
import { show } from "./ui";

interface Row {
  key: string;
  name: string;
  detail: string;
  balance: Balance;
}

/**
 * Ordered against received, one bar per product, drawn like the load bars elsewhere: a grey
 * track up to what was ordered, green for what arrived, red hatching past the end for excess.
 * All bars share one scale so products can be compared.
 */
export function InvoiceChart({ rows }: { rows: Row[] }) {
  if (rows.length === 0) return <p className="quiet">This invoice has no lines.</p>;
  const span = Math.max(1, ...rows.map((r) => Math.max(r.balance.ordered, r.balance.received)));
  return (
    <figure className="chart">
      <ul className="chart-legend" aria-label="Key">
        <li>
          <span className="swatch swatch-ordered" />
          Ordered
        </li>
        <li>
          <span className="swatch swatch-received" />
          Received
        </li>
        <li>
          <span className="swatch swatch-excess" />
          Excess
        </li>
      </ul>
      <ul className="chart-rows">
        {rows.map((r) => {
          const { ordered, received, pending, excess } = r.balance;
          const summary = `${show(received)} of ${show(ordered)} received${excess > 0 ? `, ${show(excess)} over` : pending > 0 ? `, ${show(pending)} to come` : ""}`;
          return (
            <li key={r.key} className="chart-row" title={`${r.name}: ${summary}`}>
              <span className="chart-name">
                <strong className="code">{r.name}</strong>
                {r.detail && <span>{r.detail}</span>}
              </span>
              <span className="chart-bar" aria-hidden="true">
                <span className="chart-ordered" style={{ width: `${(ordered / span) * 100}%` }}>
                  <span className="chart-received" style={{ width: ordered ? `${(Math.min(received, ordered) / ordered) * 100}%` : 0 }} />
                </span>
                {excess > 0 && <span className="chart-excess" style={{ width: `${(excess / span) * 100}%` }} />}
              </span>
              <span className="chart-value">{summary}</span>
            </li>
          );
        })}
      </ul>
      <figcaption className="quiet">All quantities in units. Products listed on several invoice lines are added together.</figcaption>
    </figure>
  );
}
