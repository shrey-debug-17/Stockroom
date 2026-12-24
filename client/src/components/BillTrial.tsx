import { Check } from "lucide-react";
import { useState } from "react";
import { Link } from "wouter";
import { formatDay } from "../rules/dates";
import { refreshAll, trpc, type Bill } from "../api";
import { toast } from "./toast";
import { parseNumber, show } from "./ui";

const nameOf = (l: Bill["lines"][number]) => l.code || l.description;

/** The goods on trial beside the bill's lines. Confirming marks them as sold; no stock moves. */
export function CloseTrial({ b }: { b: Bill }) {
  const t = b.trial;
  const [picked, setPicked] = useState<Record<string, { line: string; qty: string }>>(() =>
    Object.fromEntries((t?.rows ?? []).map((r) => [r.key, { line: r.line ?? "", qty: r.line ? String(r.qty) : "" }])),
  );
  const close = trpc.bills.closeTrial.useMutation({
    onSuccess: async () => {
      toast("Marked as sold");
      await refreshAll();
    },
  });
  const rest = trpc.bills.dispatchRest.useMutation({ onSuccess: refreshAll });
  const lineOf = new Map(b.lines.map((l) => [l.id, l]));
  const rows = (t?.rows ?? []).map((r) => {
    const { line, qty } = picked[r.key] ?? { line: "", qty: "" };
    return { ...r, picked: line, typed: qty, amount: line ? (qty.trim() ? parseNumber(qty) : 0) : 0 };
  });
  // One line of the bill can sell goods of two rows, so what they take is added up.
  const taken = new Map<string, number>();
  for (const r of rows) if (r.picked) taken.set(r.picked, (taken.get(r.picked) ?? 0) + (r.amount ?? 0));
  const wrong =
    rows.map((r) => (r.amount === null ? `Type a number for ${r.model}.` : r.amount > r.out ? `Only ${show(r.out)} of ${r.model} ${r.out === 1 ? "is" : "are"} out.` : "")).find(Boolean) ||
    [...taken].map(([id, n]) => (n > lineOf.get(id)!.left ? `The bill has ${show(lineOf.get(id)!.left)} of ${nameOf(lineOf.get(id)!)} left, not ${show(n)}.` : "")).find(Boolean);
  const total = rows.reduce((sum, r) => sum + (r.amount ?? 0), 0);
  const over = b.lines.filter((l) => l.left - (taken.get(l.id) ?? 0) > 0);

  if (!t || rows.length === 0) {
    return (
      <section className="block">
        {t ? (
          <p>
            <Check aria-hidden className="done-mark" /> Nothing is out on challan <Link href={`/stock/challans/${t.id}`} className="code">{t.number}</Link> any more.
          </p>
        ) : (
          <p>The trial this bill was uploaded for isn't in Stockroom any more.</p>
        )}
        {over.length > 0 && <Rest b={b} over={over} pending={rest.isPending} onSend={() => rest.mutate({ id: b.id })} closed />}
      </section>
    );
  }
  return (
    <form
      className="block close-trial"
      onSubmit={(e) => {
        e.preventDefault();
        if (!wrong && total > 0) close.mutate({ id: b.id, version: b.version, challanId: t.id, items: rows.filter((r) => r.picked && r.amount).map((r) => ({ key: r.key, line: r.picked, qty: r.amount! })) });
      }}
    >
      <h2>
        Sold from trial, challan <Link href={`/stock/challans/${t.id}`} className="code">{t.number}</Link>
      </h2>
      <p className="quiet">
        {t.company}, {formatDay(t.date)}
        {t.status && `. Register: ${t.status}`}
      </p>
      {!t.sameCustomer && (
        <p className="warn" role="alert">
          The bill is made out to {b.customer}, and the trial went to {t.company || "another customer"}. Check that this is the right bill.
        </p>
      )}
      <ul className="sold-rows">
        {rows.map((r) => {
          const line = lineOf.get(r.picked);
          return (
            <li key={r.key}>
              <div className="sold-what">
                <strong className="code">{r.model}</strong>
                {r.name && <span className="quiet">{r.name}</span>}
                <span>
                  {show(r.out)} out{r.sent !== r.out && ` of ${show(r.sent)} sent`}
                </span>
              </div>
              <label className="pick">
                <span>On the bill as</span>
                <select
                  value={r.picked}
                  onChange={(e) => {
                    const next = lineOf.get(e.target.value);
                    setPicked({ ...picked, [r.key]: { line: e.target.value, qty: next ? String(Math.min(r.out, next.left)) : "" } });
                  }}
                >
                  <option value="">Not on this bill</option>
                  {b.lines.map((l) => (
                    <option key={l.id} value={l.id} disabled={l.left <= 0 && l.id !== r.picked}>
                      {nameOf(l)} ({show(l.left)} {l.left === 1 ? "unit" : "units"})
                    </option>
                  ))}
                </select>
              </label>
              <label className="sold-qty">
                <span>Sold</span>
                <input className="number" inputMode="decimal" disabled={!r.picked} value={r.typed} placeholder="0" onChange={(e) => setPicked({ ...picked, [r.key]: { line: r.picked, qty: e.target.value } })} />
              </label>
              {line && r.picked === r.line && !r.sure && (
                <p className="warn">
                  Written differently: the bill says <span className="code">{nameOf(line)}</span>. Check that it's the same product.
                </p>
              )}
              {!r.picked && r.billed > 0 && <p className="quiet">The register says {show(r.billed)} billed. Pick its line if it's on this bill.</p>}
            </li>
          );
        })}
      </ul>
      {over.length > 0 && <Rest b={b} over={over} pending={rest.isPending} onSend={() => rest.mutate({ id: b.id })} />}
      {wrong && (
        <p className="warn" role="alert">
          {wrong}
        </p>
      )}
      <button type="submit" className="button button-main button-big" disabled={Boolean(wrong) || total === 0 || close.isPending}>
        <Check aria-hidden /> {close.isPending ? "Saving…" : total > 0 && !wrong ? `Mark ${show(total)} ${total === 1 ? "unit" : "units"} as sold` : "Mark as sold"}
      </button>
      <p className="quiet">Stock doesn't change: these goods left it when the trial went out. What isn't sold stays out on trial.</p>
    </form>
  );
}

/** Products on the bill that weren't on this trial. They were on another one, or are leaving the store now. */
function Rest({ b, over, pending, onSend, closed = false }: { b: Bill; over: Bill["lines"]; pending: boolean; onSend: () => void; closed?: boolean }) {
  return (
    <div className="notice rest">
      <div>
        <p>
          <strong>Also on this bill:</strong> {over.map((l) => `${show(l.left)} × ${nameOf(l)}`).join(", ")}.
        </p>
        <p>If they were out on another trial, open that challan and upload this bill there too.{closed && " If they are leaving the store now, dispatch them from here."}</p>
      </div>
      {closed && (
        <button type="button" className="button" disabled={pending} onClick={onSend}>
          Dispatch them now
        </button>
      )}
      {!closed && b.uses.length === 0 && (
        <button type="button" className="link" disabled={pending} onClick={onSend}>
          Nothing on this bill was on trial
        </button>
      )}
    </div>
  );
}
