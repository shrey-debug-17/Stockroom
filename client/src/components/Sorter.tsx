import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { formatDay } from "../rules/dates";
import { refreshAll, trpc, type ChoiceGroup } from "../api";
import { toast } from "./toast";
import { LoadError, Loading, show } from "./ui";

type Kind = "trial" | "rts" | "bill" | "other";
type Goods = "pack" | "left" | "stay";

const KINDS: { kind: Kind; label: string; says: string }[] = [
  { kind: "trial", label: "Trial", says: "Sent for the customer to try. It can still come back." },
  { kind: "rts", label: "Returned to store (RTS)", says: "The goods came back." },
  { kind: "bill", label: "Bill done", says: "Sold. The customer keeps the goods." },
  { kind: "other", label: "Something else", says: "None of these three. Describe it in your own words." },
];

const GOODS: { goods: Goods; label: string }[] = [
  { goods: "pack", label: "Still to be packed and sent from the store" },
  { goods: "left", label: "Already gone, and not coming back" },
  { goods: "stay", label: "Nothing leaves our store" },
];

export const KIND_NAME = { trial: "Trial", rts: "Returned to store (RTS)", bill: "Bill done", other: "Something else", mixed: "Partly returned or billed", "": "Not sorted yet" } as const;

/** Stays on the page until somebody has said what every unclear challan is. */
export function SortNotice({ count }: { count: number }) {
  const [open, setOpen] = useState(false);
  if (count === 0 && !open) return null;
  return (
    <>
      <div className="notice">
        <p>
          <strong>{count === 1 ? "1 challan needs sorting." : `${count} challans need sorting.`}</strong> The register's remark doesn't say whether it's a trial, a return or billed, so nothing is done with {count === 1 ? "it" : "them"} yet.
        </p>
        <button type="button" className="button" onClick={() => setOpen(true)}>
          Sort {count === 1 ? "it" : "them"} now
        </button>
      </div>
      {open && <Sorter onClose={() => setOpen(false)} />}
    </>
  );
}

/** Asks what the challans with an unclear remark are. With `only`, just that one. */
export function Sorter({ only, onClose }: { only?: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const waiting = trpc.challans.toChoose.useQuery();
  useEffect(() => dialog.current?.showModal(), []);
  const groups = (waiting.data?.groups ?? [])
    .map((g) => (only ? { ...g, challans: g.challans.filter((c) => c.id === only) } : g))
    .filter((g) => g.challans.length > 0);
  return (
    <dialog ref={dialog} className="sorter" aria-labelledby="sorter-title" onClose={onClose}>
      <header className="sorter-head">
        <h2 id="sorter-title">{only || groups.length === 1 ? "What is this challan?" : "What are these challans?"}</h2>
        <button type="button" className="icon-button" aria-label="Close" onClick={() => dialog.current?.close()}>
          <X aria-hidden />
        </button>
      </header>
      <div className="sorter-body">
        {waiting.isPending && <Loading what="challans" />}
        {waiting.isError && <LoadError error={waiting.error} retry={() => void waiting.refetch()} />}
        {waiting.data && groups.length === 0 && <p>Everything is sorted.</p>}
        {groups.map((g) => (
          <Group key={`${g.remark}|${g.why}|${g.which ? g.challans[0]!.id : ""}`} group={g} />
        ))}
      </div>
      <footer className="sorter-foot">
        <button type="button" className="button" onClick={() => dialog.current?.close()}>
          {waiting.data && groups.length === 0 ? "Close" : "Decide later"}
        </button>
      </footer>
    </dialog>
  );
}

function Group({ group: g }: { group: ChoiceGroup }) {
  const name = `sort-${g.challans[0]!.id}`;
  const [kind, setKind] = useState<Kind | "">(g.hint);
  const [goods, setGoods] = useState<Goods | "">(g.goods);
  const [note, setNote] = useState(g.note);
  // Whose goods a return is of: one trial's, its own, or (""), nobody has said yet.
  const [of, setOf] = useState("");
  const [left, setLeft] = useState<string[]>([]);
  const ids = g.challans.map((c) => c.id).filter((id) => !left.includes(id));
  const which = g.which && kind === "rts";
  const choose = trpc.challans.choose.useMutation({
    onSuccess: async (n) => {
      toast(`${n} ${n === 1 ? "challan" : "challans"} sorted`);
      await refreshAll();
    },
  });
  const missing =
    ids.length === 0
      ? "Tick at least one challan."
      : !kind
        ? "Pick what it is."
        : which && !of
          ? "Pick whose goods came back."
          : kind === "other" && !goods
            ? "Say what happens to the goods."
            : kind === "other" && !note.trim() && !g.remark
              ? "Describe what it is."
              : "";
  const many = g.challans.length > 1;
  return (
    <form
      className="sort-group"
      onSubmit={(e) => {
        e.preventDefault();
        if (missing || !kind) return;
        choose.mutate({ ids, remark: g.remark, kind, note: note.trim(), goods: kind === "other" && goods ? goods : null, of: which && of !== "own" ? of : null });
      }}
    >
      <p className="sort-remark">{g.remark ? <q>{g.remark}</q> : "No remark in the register"}</p>
      <p className="quiet">{g.why}</p>
      <ul className="sort-challans">
        {g.challans.map((c) => (
          <li key={c.id}>
            <label className={many ? "check" : ""}>
              {many && <input type="checkbox" checked={!left.includes(c.id)} onChange={(e) => setLeft(e.target.checked ? left.filter((id) => id !== c.id) : [...left, c.id])} />}
              <span>
                <strong className="code">{c.number}</strong> {c.company || "Company not written"}, {formatDay(c.date)}
                <span className="quiet">
                  {c.products.slice(0, 3).join(", ")}
                  {c.products.length > 3 && ` and ${c.products.length - 3} more`} ({show(c.units)} {c.units === 1 ? "unit" : "units"})
                </span>
              </span>
            </label>
          </li>
        ))}
      </ul>
      {g.which && (
        <fieldset>
          <legend>Whose goods came back?</legend>
          {g.challans[0]!.matches.map((m) => (
            <Choice key={m.id} name={`${name}-of`} checked={which && of === m.id} onPick={() => (setKind("rts"), setOf(m.id))} label={`Those of challan ${m.number}`} says={`${m.company}, ${formatDay(m.date)}. Out now: ${m.goods.join(", ")}`} />
          ))}
          <Choice name={`${name}-of`} checked={which && of === "own"} onPick={() => (setKind("rts"), setOf("own"))} label="Its own" says="They went out and came back on this challan." />
          <Choice name={`${name}-of`} checked={!which} onPick={() => setKind("")} label="It isn't a return" says="Pick what it is instead." />
        </fieldset>
      )}
      {!which && (
        <fieldset>
          <legend>{many ? "What are they?" : "What is it?"}</legend>
          {KINDS.map((k) => (
            <Choice key={k.kind} name={name} checked={kind === k.kind} onPick={() => setKind(k.kind)} label={k.label} says={k.says} />
          ))}
        </fieldset>
      )}
      {kind === "other" && (
        <>
          <fieldset>
            <legend>What happens to the goods?</legend>
            {GOODS.map((o) => (
              <Choice key={o.goods} name={`${name}-goods`} checked={goods === o.goods} onPick={() => setGoods(o.goods)} label={o.label} />
            ))}
          </fieldset>
        </>
      )}
      {kind && !which && (
        <div className="field">
          <label htmlFor={`${name}-note`}>{kind === "other" && !g.remark ? "What is it?" : "Note (optional)"}</label>
          <input id={`${name}-note`} value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} placeholder={kind === "other" ? "For example: used in our own panel" : ""} autoComplete="off" />
        </div>
      )}
      <div className="actions">
        <button type="submit" className="button button-main" disabled={Boolean(missing) || choose.isPending}>
          {choose.isPending ? "Saving…" : many ? `Confirm for ${ids.length} ${ids.length === 1 ? "challan" : "challans"}` : "Confirm"}
        </button>
        {missing && <span className="quiet">{missing}</span>}
      </div>
    </form>
  );
}

function Choice({ name, checked, onPick, label, says }: { name: string; checked: boolean; onPick: () => void; label: string; says?: string }) {
  return (
    <label className="line-choice">
      <input type="radio" name={name} checked={checked} onChange={onPick} />
      <span>
        <strong>{label}</strong>
        {says && <span className="quiet">{says}</span>}
      </span>
    </label>
  );
}
