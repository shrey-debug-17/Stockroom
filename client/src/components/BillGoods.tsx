import { Check, Images, Minus, PackageCheck, Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "wouter";
import { api, messageOf, refreshAll, trpc, type Bill } from "../api";
import { onPhoto } from "../ocr/boxCount";
import { warmUp } from "../ocr/counter";
import type { Wanted } from "../ocr/products";
import { uploadPhoto } from "../photos";
import { productPath } from "../links";
import { startGoodsReading, stopGoodsReading, useReading } from "../readings";
import { CameraButton } from "./CameraButton";
import { FileView } from "./FileView";
import { toast } from "./toast";
import { parseNumber, show } from "./ui";

type Line = Bill["lines"][number];
type Photo = Bill["photos"][number];
const nameOf = (l: Line) => l.code || l.description;

/** What to look for on a photo: each product once, with how many are left apart from the other photos. */
function wantedOn(b: Bill, photo?: Photo): Wanted[] {
  const out = new Map<string, Wanted>();
  for (const l of b.lines) {
    const here = photo?.items.find((i) => i.line === l.id)?.qty ?? 0;
    const same = out.get(l.product?.key ?? l.id);
    const left = Math.max(0, l.left - l.found + here) + (same?.left ?? 0);
    out.set(l.product?.key ?? l.id, { codes: [...new Set([...(same?.codes ?? []), ...l.codes])], numbers: l.barcodes, left });
  }
  return [...out.values()];
}

const STATE = {
  matched: { label: "Matches", tone: "tag-good" },
  short: { label: "Too few", tone: "tag-check" },
  missing: { label: "Not on a photo yet", tone: "" },
  over: { label: "Too many", tone: "tag-bad" },
  sent: { label: "Sent", tone: "tag-good" },
} as const;

/** Photographs what is going out on a bill, holds it against the bill, and sends it. */
export function SendBill({ b }: { b: Bill }) {
  const [uploading, setUploading] = useState(0);
  useEffect(warmUp, []);
  const gallery = useRef<HTMLInputElement>(null);
  // Changes to quantities still on their way: nothing is confirmed before they are saved.
  const waiting = useRef(0);
  const [saving, setSaving] = useState(0);
  const track = useCallback((n: 1 | -1) => {
    waiting.current += n;
    setSaving(waiting.current);
  }, []);
  const confirm = trpc.bills.confirm.useMutation({
    onSuccess: async () => {
      toast("Dispatched. Stock updated.");
      await refreshAll();
    },
    onError: () => void refreshAll(),
  });

  const add = async (files: File[]) => {
    setUploading((n) => n + files.length);
    for (const file of files) {
      try {
        const fileId = await uploadPhoto(file);
        const photoId = await api.bills.addPhoto.mutate({ id: b.id, fileId });
        startGoodsReading(b.id, photoId, fileId, wantedOn(b), /^image\//.test(file.type) ? file : undefined);
        await refreshAll();
      } catch (error) {
        toast(messageOf(error), "error");
      }
      setUploading((n) => n - 1);
    }
  };

  if (b.state === "done") {
    return (
      <section className="block">
        <p>
          <PackageCheck aria-hidden className="done-mark" /> Everything on this bill has left the store.
        </p>
        <Compare b={b} />
      </section>
    );
  }
  const going = b.lines.filter((l) => l.found > 0);
  const send = (part: boolean) => {
    if (waiting.current === 0) confirm.mutate({ id: b.id, items: going.map((l) => ({ line: l.id, qty: l.found })), part });
  };
  const unknown = going.filter((l) => !l.product);
  const beyond = going.filter((l) => l.product && l.found > l.product.onHand);
  return (
    <>
      <section className="block">
        <h2>On the bill</h2>
        <Compare b={b} />
      </section>
      <section className="block goods">
        <h2>Photos of the goods</h2>
        {b.photos.length === 0 && <p>Photograph everything that is going out, with the labels towards you. Several products can be on one photo. Each label is read and counted against the bill.</p>}
        {b.photos.map((p, i) => (
          <GoodsPhoto key={p.id} b={b} p={p} n={i + 1} track={track} />
        ))}
        {uploading > 0 && (
          <p className="quiet" role="status">
            Uploading {uploading} {uploading === 1 ? "photo" : "photos"}…
          </p>
        )}
        <div className="actions shoot">
          <CameraButton label={b.photos.length ? "Another photo" : "Photograph the goods"} className={`button ${b.photos.length ? "" : "button-main button-big"}`} onPhoto={(photo) => void add([photo])} />
          <button type="button" className="button" onClick={() => gallery.current?.click()}>
            <Images aria-hidden /> Choose photos
          </button>
          <input
            ref={gallery}
            type="file"
            hidden
            multiple
            accept="image/jpeg,image/png,image/webp"
            onChange={(e) => {
              void add([...(e.target.files ?? [])]);
              e.target.value = "";
            }}
          />
        </div>
      </section>
      {b.photos.length > 0 && (
        <section className="block send">
          <h2>Send</h2>
          {b.problems.length > 0 ? (
            <div className="notice" role="status">
              <ul className="problem-list">
                {b.problems.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </div>
          ) : (
            <>
              <ul className="going">
                {going.map((l) => (
                  <li key={l.id}>
                    <strong>{show(l.found)}</strong> × <span className="code">{nameOf(l)}</span>
                  </li>
                ))}
              </ul>
              {b.ready === "part" && (
                <p className="warn">
                  This is a part of the bill. Still to send after it:{" "}
                  {b.lines
                    .filter((l) => l.left - l.found > 0)
                    .map((l) => `${show(l.left - l.found)} × ${nameOf(l)}`)
                    .join(", ")}
                  .
                </p>
              )}
              {unknown.length > 0 && <p className="quiet">{unknown.map(nameOf).join(", ")}: never received through Stockroom, so stock doesn't change for {unknown.length === 1 ? "it" : "them"}.</p>}
              {beyond.length > 0 && (
                <p className="warn">
                  More than Stockroom has: {beyond.map((l) => `${nameOf(l)} (${show(l.product!.onHand)} in stock)`).join(", ")}. A receipt may be missing.
                </p>
              )}
            </>
          )}
          <button type="button" className="button button-main button-big" disabled={!b.ready || confirm.isPending || saving > 0} onClick={() => send(b.ready === "part")}>
            <Check aria-hidden /> {confirm.isPending ? "Sending…" : saving > 0 ? "Saving…" : b.ready === "part" ? "Send this part" : "Confirm dispatch"}
          </button>
          {b.ready && <p className="quiet">These goods leave stock now. Only the team owner can undo it.</p>}
        </section>
      )}
    </>
  );
}

/** Each product: what the bill says, what went before, and what is on the photos now. */
function Compare({ b }: { b: Bill }) {
  const some = b.photos.length > 0;
  return (
    <ul className="rows compare">
      {b.lines.map((l) => {
        const state = STATE[l.state];
        return (
          <li key={l.id} className={`row is-${l.state}`}>
            <span className="row-main">
              <strong className="code">{l.product ? <Link href={productPath(l.product.key)}>{nameOf(l)}</Link> : nameOf(l)}</strong>
              {(l.product?.name || (l.code && l.description)) && <span>{l.product?.name || l.description}</span>}
            </span>
            {(some || l.state === "sent") && <span className={`tag ${state.tone}`}>{l.state === "short" ? `${show(l.left - l.found)} missing` : l.state === "over" ? `${show(l.found - l.left)} too many` : state.label}</span>}
            <span className="line-figures">
              <span>
                On the bill <b>{l.qty === null ? "?" : show(l.qty)}</b>
              </span>
              {l.used > 0 && (
                <span>
                  From trials <b>{show(l.used)}</b>
                </span>
              )}
              {l.sent > 0 && (
                <span>
                  {l.state === "sent" ? "Sent" : "Sent before"} <b>{show(l.sent)}</b>
                </span>
              )}
              {some && l.state !== "sent" && (
                <span>
                  On photos <b>{show(l.found)}</b>
                </span>
              )}
              <span className="quiet">{l.product ? `${show(l.product.onHand)} in stock` : "Not in stock"}</span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

type Counted = { line: string; qty: number }[];

/**
 * What is on a photo, as last corrected here. Each correction sends the whole list, one after the
 * other, so two quick ones can't undo each other. `tries` goes up when one failed, to show what is saved.
 */
function useItems(id: string, p: Photo, track: (n: 1 | -1) => void) {
  const saved = p.items.map((i) => ({ line: i.line, qty: i.qty }));
  const local = useRef<Counted | null>(null);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const [open, setOpen] = useState(0);
  const [tries, setTries] = useState(0);
  const items = () => local.current ?? saved;
  const save = (next: Counted) => {
    local.current = next;
    track(1);
    setOpen((n) => n + 1);
    queue.current = queue.current.then(async () => {
      try {
        // Only the last list counts, so one that was corrected again meanwhile isn't sent.
        if (local.current === next) await api.bills.setPhoto.mutate({ id, photoId: p.id, items: next });
      } catch (error) {
        toast(messageOf(error), "error");
        setTries((n) => n + 1);
      }
      if (local.current === next) {
        await refreshAll();
        if (local.current === next) local.current = null;
      }
      setOpen((n) => n - 1);
      track(-1);
    });
  };
  return { items, save, saving: open > 0, tries };
}

const PER_BOX = { printed: "each, as printed", known: "each, as last received", assumed: "", entered: "" } as const;

function GoodsPhoto({ b, p, n, track }: { b: Bill; p: Photo; n: number; track: (n: 1 | -1) => void }) {
  const reading = useReading(p.id);
  const settle = trpc.bills.settleLabel.useMutation({ onSuccess: refreshAll, onError: () => void refreshAll() });
  const remove = trpc.bills.removePhoto.useMutation({ onSuccess: refreshAll });
  const [more, setMore] = useState("");
  const { items, save, saving, tries } = useItems(b.id, p, track);
  const others = b.lines.filter((l) => !p.items.some((i) => i.line === l.id));
  const read = () => startGoodsReading(b.id, p.id, p.fileId, wantedOn(b, p));
  return (
    <article className="dispatch-photo goods-photo">
      <header className="dispatch-photo-head">
        <h3>Photo {n}</h3>
        <button type="button" className="link" disabled={remove.isPending} onClick={() => (stopGoodsReading(p.id), remove.mutate({ id: b.id, photoId: p.id }))}>
          <Trash2 aria-hidden /> Remove photo
        </button>
      </header>
      <div className="goods-body">
        {p.removed ? (
          <p className="quiet">This photo was deleted 72 hours after upload to save space.</p>
        ) : (
          <FileView fileId={p.fileId} mime="image/jpeg" photo alt={`Goods going out, photo ${n}`} outlines={p.spots ? onPhoto(p.spots.spots, p.spots.turns) : []} />
        )}
        <div className="goods-found">
          {reading?.state === "running" ? (
            <div className="reading">
              <p role="status">{reading.step}…</p>
              <progress value={reading.done} max={1} />
              <button
                type="button"
                className="link"
                onClick={() => {
                  stopGoodsReading(p.id);
                  save(items());
                }}
              >
                Enter it by hand
              </button>
            </div>
          ) : p.state === "reading" ? (
            <div className="reading reading-failed">
              <p>{reading?.state === "failed" ? `This photo couldn't be read. ${reading.message}` : "This photo hasn't been read yet, or another phone is reading it."}</p>
              <div className="actions">
                <button type="button" className="button" onClick={read}>
                  Read it
                </button>
                <button type="button" className="button" onClick={() => save(items())}>
                  Enter it by hand
                </button>
              </div>
            </div>
          ) : (
            <>
              {p.items.length > 0 && (
                <ul className="goods-items">
                  {p.items.map((i) => (
                    <li key={i.line}>
                      <span>
                        <span className="code">{i.name}</span>
                        {i.boxes !== null && i.perBoxFrom !== "entered" && (
                          <span className="quiet">
                            {show(i.boxes)} {i.boxes === 1 ? "label" : "labels"}
                            {(i.perBox ?? 1) !== 1 && `, ${show(i.perBox!)} ${PER_BOX[i.perBoxFrom]}`}
                          </span>
                        )}
                      </span>
                      <Quantity key={tries} label={i.name} value={i.qty} track={track} onChange={(qty) => save(items().map((o) => (o.line === i.line ? { ...o, qty } : o)))} />
                    </li>
                  ))}
                </ul>
              )}
              {p.unknown.map((u) => (
                <Unsure key={u.read} b={b} u={u} busy={settle.isPending} answer={(line) => settle.mutate({ id: b.id, photoId: p.id, read: u.read, line })} />
              ))}
              {p.unread > 0 && (
                <div className="warn unsure" role="alert">
                  <p>
                    {p.unread} {p.unread === 1 ? "label" : "labels"} couldn't be read
                    {p.counted ? `, and ${p.unread === 1 ? "is" : "are"} counted as ${p.items[0]?.name ?? "the same product"}. Look at the boxes: is that right?` : `, so ${p.unread === 1 ? "it isn't" : "they aren't"} counted. Look at the boxes and correct the quantities.`}
                  </p>
                  <button type="button" className="button" disabled={saving} onClick={() => save(items())}>
                    The quantities are right
                  </button>
                </div>
              )}
              {p.items.length === 0 && p.unknown.length === 0 && <p className={p.state === "checked" ? "quiet" : ""}>{p.state === "checked" ? "Nothing counted on this photo." : "No product of this bill was recognised. Pick what is on the photo."}</p>}
              {others.length > 0 && (
                <label className="pick">
                  <span>{p.items.length > 0 ? "Something else on it" : "What is on it"}</span>
                  <select
                    value={more}
                    onChange={(e) => {
                      setMore("");
                      if (e.target.value) save([...items(), { line: e.target.value, qty: Math.max(1, others.find((l) => l.id === e.target.value)!.left) }]);
                    }}
                  >
                    <option value="">Pick a product</option>
                    {others.map((l) => (
                      <option key={l.id} value={l.id}>
                        {nameOf(l)}
                        {l.product?.name ? ` – ${l.product.name}` : ""} ({show(l.left)} to send)
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {p.state !== "checked" && !p.removed && (
                <button type="button" className="link" onClick={read}>
                  Read again
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </article>
  );
}

/** A label that names no product of the bill for sure. A person looks at it and says what it is. */
function Unsure({ b, u, busy, answer }: { b: Bill; u: Photo["unknown"][number]; busy: boolean; answer: (line: string | null) => void }) {
  const like = b.lines.find((l) => l.id === u.like);
  const others = b.lines.filter((l) => l !== like);
  const one = u.boxes === 1;
  return (
    <div className="warn unsure" role="alert">
      <p>
        {one ? "A label reads" : `${u.boxes} labels read`} <strong className="code">{u.read}</strong>.{" "}
        {like ? (
          <>
            The bill has <strong className="code">{nameOf(like)}</strong>. Look at the {one ? "label: is it" : "labels: are they"} that?
          </>
        ) : (
          "It isn't on this bill."
        )}
      </p>
      <div className="actions">
        {like && (
          <button type="button" className="button" disabled={busy} onClick={() => answer(like.id)}>
            Yes, count {u.qty === 1 ? "it" : show(u.qty)}
          </button>
        )}
        <button type="button" className="button" disabled={busy} onClick={() => answer(null)}>
          {like ? "No, " : ""}I took {one ? "it" : "them"} out
        </button>
      </div>
      {others.length > 0 && (
        <label className="pick">
          <span>Misread? Pick what {one ? "it is" : "they are"}</span>
          <select value="" disabled={busy} onChange={(e) => e.target.value && answer(e.target.value)}>
            <option value="">Pick a product</option>
            {others.map((l) => (
              <option key={l.id} value={l.id}>
                {nameOf(l)}
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}

/** A count with a minus and a plus. Several taps are saved as one change, a moment after the last. */
function Quantity({ label, value, track, onChange }: { label: string; value: number; track: (n: 1 | -1) => void; onChange: (qty: number) => void }) {
  const [text, setText] = useState(String(value));
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef({ text, onChange });
  latest.current = { text, onChange };
  useEffect(() => setText(String(value)), [value]);
  const save = useCallback(() => {
    if (!timer.current) return;
    clearTimeout(timer.current);
    timer.current = null;
    track(-1);
    const qty = parseNumber(latest.current.text);
    if (qty === null) setText(String(value));
    else if (qty !== value) latest.current.onChange(qty);
  }, [track, value]);
  const type = (next: string) => {
    setText(next);
    if (timer.current) clearTimeout(timer.current);
    else track(1);
    timer.current = setTimeout(save, 700);
  };
  const flush = useRef(save);
  flush.current = save;
  useEffect(() => () => flush.current(), []);
  const step = (by: number) => type(String(Math.max(0, (parseNumber(text) ?? value) + by)));
  return (
    <span className="stepper">
      <button type="button" aria-label={`One ${label} less`} disabled={(parseNumber(text) ?? value) <= 0} onClick={() => step(-1)}>
        <Minus aria-hidden />
      </button>
      <input className="number" inputMode="decimal" aria-label={`Quantity of ${label}`} value={text} onChange={(e) => type(e.target.value)} onBlur={save} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
      <button type="button" aria-label={`One ${label} more`} onClick={() => step(1)}>
        <Plus aria-hidden />
      </button>
    </span>
  );
}
