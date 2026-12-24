import { FileUp } from "lucide-react";
import { useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import type { TrialTotals } from "../api-contract";
import { messageOf, refreshAll, trpc, uploadBill, useWaiting, type Challan } from "../api";
import { toast } from "./toast";
import { parseNumber, show } from "./ui";

/** Where the goods of a trial are, in a word, with its lamp. */
export const TRIAL = {
  "to-pack": { label: "To pack", tone: "" },
  out: { label: "Active trial", tone: "tag-wait" },
  "part-returned": { label: "Partly returned", tone: "tag-wait" },
  "part-sold": { label: "Partly sold", tone: "tag-wait" },
  bill: { label: "Bill done, no bill yet", tone: "tag-check" },
  returned: { label: "Returned (RTS)", tone: "tag-good" },
  sold: { label: "Sold", tone: "tag-good" },
  unclear: { label: "Check quantity", tone: "tag-check" },
} as const;

export function TrialTag({ state }: { state: TrialTotals["state"] }) {
  if (!state) return null;
  return <span className={`tag ${TRIAL[state].tone}`}>{TRIAL[state].label}</span>;
}

/** The two halves of dispatch, and what became of the goods. */
/** How many wait there, as a number beside a menu item. */
export function Waiting({ count }: { count: number }) {
  return count > 0 ? (
    <b className="waiting">
      {count > 99 ? "99+" : count}
      <span className="hidden"> waiting</span>
    </b>
  ) : null;
}

export function DispatchTabs({ current }: { current: "pack" | "trials" | "bills" }) {
  const waiting = useWaiting().data;
  return (
    <nav className="tabs" aria-label="Dispatch">
      <Link href="/dispatch" aria-current={current === "pack" ? "page" : undefined}>
        To pack
      </Link>
      <Link href="/dispatch/trials" aria-current={current === "trials" ? "page" : undefined}>
        <span>
          Trials <Waiting count={waiting?.bills ?? 0} />
        </span>
      </Link>
      <Link href="/dispatch/bills" aria-current={current === "bills" ? "page" : undefined}>
        Bills
      </Link>
    </nav>
  );
}

/** Picks a bill's PDF and opens it: for the trial it closes, or to be dispatched on its own. */
export function UploadBill({ trial, label = "Upload bill", main = false }: { trial?: string; label?: string; main?: boolean }) {
  const picker = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [, go] = useLocation();
  const upload = async (file: File) => {
    setBusy(true);
    setProblem("");
    try {
      const { id, existing } = await uploadBill(file, trial);
      await refreshAll();
      if (existing) toast("This bill was uploaded before. Here it is.");
      go(`/dispatch/bills/${id}${trial ? `?trial=${trial}` : ""}`);
    } catch (error) {
      setProblem(messageOf(error));
      setBusy(false);
    }
  };
  return (
    <div className="upload-bill">
      <button type="button" className={`button ${main ? "button-main" : ""}`} disabled={busy} onClick={() => picker.current?.click()}>
        <FileUp aria-hidden /> {busy ? "Reading the bill…" : label}
      </button>
      <input
        ref={picker}
        type="file"
        hidden
        accept="application/pdf,.pdf"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void upload(file);
        }}
      />
      {problem && (
        <p className="form-error" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}

/** Writes down goods of a trial that came back. They go into stock again, and the rest stays out. */
export function RecordReturn({ challan, onDone }: { challan: Challan; onDone: () => void }) {
  const out = challan.lines.filter((l) => l.out > 0);
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [note, setNote] = useState("");
  const record = trpc.challans.recordReturn.useMutation({
    onSuccess: async () => {
      toast("Back in stock");
      onDone();
      await refreshAll();
    },
  });
  const items = out.map((l) => ({ line: l, qty: (typed[l.key] ?? "").trim() === "" ? 0 : parseNumber(typed[l.key]!) }));
  const wrong = items.find((i) => i.qty === null || i.qty > i.line.out);
  const total = items.reduce((sum, i) => sum + (i.qty ?? 0), 0);
  return (
    <form
      className="ask return-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!wrong && total > 0) record.mutate({ id: challan.id, items: items.filter((i) => i.qty).map((i) => ({ key: i.line.key, qty: i.qty! })), note: note.trim() });
      }}
    >
      <h3>How many came back?</h3>
      <ul className="return-lines">
        {out.map((l) => (
          <li key={l.key}>
            <label>
              <span>
                <strong className="code">{l.model}</strong>
                <span className="quiet">{show(l.out)} out</span>
              </span>
              <input inputMode="decimal" className="number" value={typed[l.key] ?? ""} placeholder="0" onChange={(e) => setTyped({ ...typed, [l.key]: e.target.value })} aria-invalid={wrong?.line === l} />
            </label>
          </li>
        ))}
      </ul>
      <button type="button" className="link" onClick={() => setTyped(Object.fromEntries(out.map((l) => [l.key, String(l.out)])))}>
        Everything came back
      </button>
      <div className="field">
        <label htmlFor="return-note">Note (optional)</label>
        <input id="return-note" value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} autoComplete="off" />
      </div>
      {wrong && (
        <p className="warn" role="alert">
          {wrong.qty === null ? `Type a number for ${wrong.line.model}.` : `Only ${show(wrong.line.out)} of ${wrong.line.model} ${wrong.line.out === 1 ? "is" : "are"} out.`}
        </p>
      )}
      <div className="actions">
        <button type="submit" className="button button-main" disabled={Boolean(wrong) || total === 0 || record.isPending}>
          {record.isPending ? "Saving…" : total > 0 && !wrong ? `Put ${show(total)} back in stock` : "Put back in stock"}
        </button>
        <button type="button" className="button" onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}
