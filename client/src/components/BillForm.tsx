import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { refreshAll, trpc, type Bill } from "../api";
import { toast } from "./toast";
import { Field, nextOnEnter, parseNumber, show } from "./ui";

interface Line {
  id: string | null;
  code: string;
  description: string;
  qty: string;
  printed: Bill["lines"][number]["printed"];
  /** The product in stock a person picked, "" for none. Undefined leaves it to the bill's own code. */
  product: string | undefined;
  found: Bill["lines"][number]["product"];
}

const blank = (): Line => ({ id: null, code: "", description: "", qty: "", printed: null, product: undefined, found: null });

/** What was read from a bill, for a person to check and correct: who it is to, and what it sells. */
export function BillForm({ b, onDone, onCancel }: { b: Bill; onDone: () => void; onCancel?: (() => void) | undefined }) {
  const [number, setNumber] = useState(b.number);
  const [date, setDate] = useState(b.date ?? "");
  const [customer, setCustomer] = useState(b.customer);
  const [lines, setLines] = useState<Line[]>(
    b.lines.length > 0
      ? b.lines.map((l) => ({ id: l.id, code: l.code, description: l.description, qty: l.qty === null ? "" : String(l.qty), printed: l.printed, product: l.chosen ? (l.product?.key ?? "") : undefined, found: l.product }))
      : [blank()],
  );
  const stock = trpc.stock.list.useQuery();
  const save = trpc.bills.save.useMutation({
    meta: { inline: true },
    onSuccess: async () => {
      toast("Bill saved");
      onDone();
      await refreshAll();
    },
  });
  const change = (i: number, part: Partial<Line>) => setLines(lines.map((l, k) => (k === i ? { ...l, ...part } : l)));
  const total = lines.reduce((sum, l) => sum + (parseNumber(l.qty) ?? 0), 0);
  const checking = b.status === "check";
  return (
    <form
      className="split-form"
      onKeyDown={nextOnEnter}
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate({
          id: b.id,
          version: b.version,
          number,
          date: date || null,
          customer,
          lines: lines
            .filter((l) => l.code.trim() || l.description.trim() || l.qty.trim())
            .map((l) => ({ id: l.id, code: l.code, description: l.description, qty: parseNumber(l.qty), productKey: l.product || null, chosen: l.product !== undefined })),
        });
      }}
    >
      <h2>{checking ? "Check what was read" : "Correct the bill"}</h2>
      {checking && <p className="quiet">Compare these with the bill, and correct what is wrong. Prices and GST aren't needed.</p>}
      <div className="pair">
        <Field label="Bill number" value={number} onChange={setNumber} code hint={!number ? { kind: "missing", text: "Not found on the bill" } : null} />
        <Field label="Bill date" type="date" value={date} onChange={setDate} hint={!date ? { kind: "missing", text: "Not found on the bill" } : null} />
      </div>
      <Field label="Customer" value={customer} onChange={setCustomer} />
      <h2>Products</h2>
      <ol className="line-forms">
        {lines.map((l, i) => {
          const qty = parseNumber(l.qty);
          return (
            <li key={l.id ?? `new-${i}`}>
              <div className="line-head">
                <h3>Product {i + 1}</h3>
                <button type="button" className="icon-button" aria-label={`Remove product ${i + 1}`} onClick={() => setLines(lines.filter((_, k) => k !== i))}>
                  <Trash2 aria-hidden />
                </button>
              </div>
              <div className="pair">
                <Field label="Product code" value={l.code} onChange={(code) => change(i, { code })} code />
                <Field
                  label="Quantity (single units)"
                  value={l.qty}
                  onChange={(q) => change(i, { qty: q })}
                  number
                  hint={
                    l.printed && !l.qty
                      ? { kind: "missing", text: `The bill says ${show(l.printed.quantity)} ${l.printed.unit}. How many single units is that?` }
                      : qty === null || qty === 0
                        ? { kind: "missing", text: "Type how many" }
                        : null
                  }
                />
              </div>
              <Field label="Description" value={l.description} onChange={(description) => change(i, { description })} />
              <label className="pick">
                <span>Product in stock</span>
                <select value={l.product ?? "auto"} onChange={(e) => change(i, { product: e.target.value === "auto" ? undefined : e.target.value })}>
                  <option value="auto">{l.found ? `${l.found.code || l.found.name} (by its code)` : "Found by its code, once it is in stock"}</option>
                  <option value="">Not one of the products in stock</option>
                  {(stock.data?.products ?? []).map((p) => (
                    <option key={p.key} value={p.key}>
                      {p.code || p.name}
                      {p.code && p.name ? ` – ${p.name}` : ""} ({show(p.onHand)} in stock)
                    </option>
                  ))}
                </select>
              </label>
            </li>
          );
        })}
      </ol>
      <button type="button" className="button" onClick={() => setLines([...lines, blank()])}>
        <Plus aria-hidden /> Add a product
      </button>
      {b.total !== null && Math.abs(b.total - total) > 0.001 && (
        <p className="warn" role="status">
          The bill's own total is {show(b.total)}, and these add up to {show(total)}.
        </p>
      )}
      {save.isError && (
        <p className="form-error" role="alert">
          {save.error.message}
        </p>
      )}
      <div className="form-end actions">
        <button type="submit" className="button button-main button-big" disabled={save.isPending}>
          {save.isPending ? "Saving…" : checking ? "These are right" : "Save"}
        </button>
        {onCancel && (
          <button type="button" className="button" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}
