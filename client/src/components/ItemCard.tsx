import { Check, ImageOff, Minus, Plus, RotateCw, SquareDashedMousePointer } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { onPhoto } from "../../../shared/boxCount";
import type { LabelRect } from "../../../shared/labelFinder";
import { roundQty, suggestTotal, UNIT, type Packing, type PerBoxSource } from "../../../shared/quantity";
import { compareLine, groupLines } from "../../../shared/reconcile";
import { api, messageOf, refreshAll, trpc, type Batch, type Item } from "../api";
import { skipReading, startLabelReading, useReading } from "../readings";
import { FileView } from "./FileView";
import { toast } from "./toast";
import { amount, ConfirmButton, Field, parseNumber, ReadingStatus, show, useSaveOnLeave, when } from "./ui";

const lineName = (l: { productCode: string; description: string }) => l.productCode || l.description;

export function ItemCard({ item, batch }: { item: Item; batch: Batch }) {
  const reading = useReading(item.id);
  const [turns, setTurns] = useState(0);
  const waiting = item.state === "unread" && item.fileId !== null;
  // Marks a person has changed on the photo; null while they show what was found.
  const [marks, setMarks] = useState<LabelRect[] | null>(null);
  const [marking, setMarking] = useState(false);
  // Bags aren't counted from the photo, so a bag item shows no outlines and can't be marked.
  const [packing, setPacking] = useState<Packing>(item.packing);
  const bags = packing === "bags";
  const seen = JSON.stringify(item.boxesSeen);
  useEffect(() => {
    setMarks(null);
    setMarking(false);
  }, [seen]);
  useEffect(() => setPacking(item.packing), [item.packing]);
  useEffect(() => {
    if (!bags) return;
    setMarks(null);
    setMarking(false);
  }, [bags]);
  const found = item.boxesSeen && !bags ? onPhoto(item.boxesSeen.spots, item.boxesSeen.turns) : [];
  const canMark = !bags && !item.receipt && !item.sample && !reading && !waiting && item.fileId !== null && !item.photoRemoved;
  const title = item.productCode || item.productName || (waiting ? "New photo" : "New item");

  return (
    <article className={`item ${item.receipt ? "is-confirmed" : ""}`}>
      <header className="item-head">
        <h2 className="code">{title}</h2>
        {item.receipt ? <span className="tag tag-good">Confirmed</span> : item.sample ? <span className="tag">Sample</span> : <span className="tag tag-check">Not counted yet</span>}
      </header>
      <div className={item.fileId ? "item-body" : ""}>
        {item.fileId && item.photoRemoved && (
          <div className="item-photo">
            <p className="photo-removed">
              <ImageOff aria-hidden />
              The photo was deleted 72 hours after upload to save space. What was counted from it is kept.
            </p>
          </div>
        )}
        {item.fileId && !item.photoRemoved && (
          <div className="item-photo">
            <FileView
              fileId={item.fileId}
              mime="image/jpeg"
              alt={`Label photo for ${title}`}
              quarterTurns={turns}
              outlines={bags ? [] : (marks ?? found)}
              onMarks={marking ? setMarks : undefined}
            />
            {canMark && (
              <div className="actions">
                <button type="button" className={marking ? "button button-main" : "button"} onClick={() => setMarking(!marking)} aria-pressed={marking}>
                  {marking ? <Check aria-hidden /> : <SquareDashedMousePointer aria-hidden />}
                  {marking ? `Done: ${amount((marks ?? found).length, "boxes")}` : "Fix the box count"}
                </button>
                {marking && <p className="hint">Tap a box that has no number to add it. Tap a number to take it away.</p>}
              </div>
            )}
            {item.state !== "edited" && !item.receipt && !reading && !marking && (
              <div className="actions">
                <button type="button" className="button" onClick={() => setTurns((turns + 1) % 4)}>
                  <RotateCw aria-hidden /> Turn
                </button>
                <button type="button" className="link" onClick={() => startLabelReading(item.id, item.fileId!, turns)}>
                  Read again
                </button>
              </div>
            )}
          </div>
        )}
        <div className="item-detail">
          {item.sample || item.receipt ? (
            <Summary item={item} batch={batch} />
          ) : reading ? (
            <ReadingStatus
              reading={reading}
              onRetry={() => startLabelReading(item.id, item.fileId!, turns)}
              onSkip={() => void skipReading("label", item.id).catch((e: unknown) => toast(messageOf(e), "error"))}
            />
          ) : waiting ? (
            <div className="actions">
              <button type="button" className="button button-main" onClick={() => startLabelReading(item.id, item.fileId!, turns)}>
                Read label
              </button>
              <button type="button" className="button" onClick={() => void skipReading("label", item.id).catch((e: unknown) => toast(messageOf(e), "error"))}>
                Type it in
              </button>
            </div>
          ) : (
            // A new reading or an undone receipt starts the form again from the stored values.
            <ItemForm
              key={`${batch.invoice?.id}/${item.perBoxSource}/${item.productCode}/${item.total}/${item.packing}/${item.voided.length}`}
              item={item}
              batch={batch}
              marks={marks}
              packing={packing}
              onPacking={setPacking}
            />
          )}
        </div>
      </div>
    </article>
  );
}

function Summary({ item, batch }: { item: Item; batch: Batch }) {
  const [reason, setReason] = useState("");
  const undo = trpc.receiving.void.useMutation({
    onSuccess: async () => {
      toast("Receipt undone");
      await refreshAll();
    },
  });
  const lines = batch.invoice?.lines ?? [];
  const line = lines.find((l) => l.id === item.invoiceLineId);
  const parts = item.receipt?.allocations ?? [];
  const split =
    parts.length > 1
      ? parts.map((p) => `${amount(p.qty, UNIT)} on line ${lines.findIndex((l) => l.id === p.invoiceLineId) + 1}`).join(", ")
      : "";
  const facts = [
    ["Product", item.productName],
    ["Manufacturer", item.manufacturer],
    ["Batch or lot", item.batchCode || (item.sample ? "None on the label" : "")],
    ["Barcode", item.barcode || (item.sample ? "None on the label" : "")],
    [
      item.sample ? "Printed quantity" : "Counted",
      `${amount(item.total, item.unit)}${item.sample ? "" : ` (${show(item.unitsPerBox)} per ${item.packing === "bags" ? "bag" : "box"}, ${amount(item.boxes, item.packing)})`}`,
    ],
    ["Invoice line", line ? lineName(line) : ""],
    ["Split over", split],
  ].filter(([, value]) => value);
  return (
    <>
      <dl className="facts">
        {facts.map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {item.receipt && (
        <>
          <p className="quiet">
            Confirmed by {item.receipt.confirmed.name}, {when(item.receipt.confirmed.at)}
          </p>
          <ConfirmButton
            label="Undo receipt"
            question="Take this quantity back out of the invoice balance?"
            confirmLabel="Undo receipt"
            onConfirm={() => undo.mutate({ photoId: item.id, reason: reason || "No reason given" })}
          >
            <Field label="Reason" value={reason} onChange={setReason} />
          </ConfirmButton>
        </>
      )}
      <Voided item={item} />
    </>
  );
}

function Voided({ item }: { item: Item }) {
  if (item.voided.length === 0) return null;
  return (
    <ul className="quiet voided">
      {item.voided.map((v) => (
        <li key={v.id}>
          {amount(v.total, v.unit)} undone by {v.voided!.name}, {when(v.voided!.at)}: {v.voided!.reason}
        </li>
      ))}
    </ul>
  );
}

function ItemForm({
  item,
  batch,
  marks,
  packing,
  onPacking,
}: {
  item: Item;
  batch: Batch;
  marks: LabelRect[] | null;
  packing: Packing;
  onPacking: (packing: Packing) => void;
}) {
  const bags = packing === "bags";
  const pack = bags ? "bag" : "box";
  const lines = batch.invoice?.lines ?? [];
  // Invoices often list one product on several lines; they are received as one choice.
  const groups = groupLines(lines);
  const exact = groups.filter((g) => compareLine(g, item.productCode) === "exact");
  const [text, setText] = useState({
    productCode: item.productCode,
    productName: item.productName,
    manufacturer: item.manufacturer,
    batchCode: item.batchCode,
    barcode: item.barcode,
  });
  const [perBox, setPerBox] = useState(String(item.unitsPerBox));
  const [source, setSource] = useState<PerBoxSource>(item.perBoxSource);
  // A bag product that was only read, not yet counted, starts blank so its bags get counted.
  const [boxes, setBoxes] = useState(item.packing === "bags" && item.state === "read" ? "" : String(item.boxes));
  // Null while the total simply follows the calculation.
  const [ownTotal, setOwnTotal] = useState<string | null>(item.total === suggestTotal(item.unitsPerBox, item.boxes) ? null : String(item.total));
  const [lineId, setLineId] = useState(item.invoiceLineId ?? (exact.length === 1 ? exact[0]!.id : null));
  const [acceptDuplicate, setAcceptDuplicate] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [problem, setProblem] = useState("");

  const edit = <T,>(setter: (value: T) => void) => (value: T) => {
    setter(value);
    setDirty(true);
    setProblem("");
  };
  const set = (key: keyof typeof text) => edit((value: string) => setText((t) => ({ ...t, [key]: value })));
  const choosePacking = (next: Packing) => {
    if (next === packing) return;
    onPacking(next);
    // Switching to bags drops the photo's count: the receiver counts the bags instead.
    setBoxes(next === "bags" ? "" : String(item.packing === "boxes" ? item.boxes : (item.boxesSeen?.count ?? 1)));
    setOwnTotal(null);
    setDirty(true);
    setProblem("");
  };

  // Marking boxes on the photo sets the box count.
  const firstMarks = useRef(marks);
  useEffect(() => {
    if (marks === firstMarks.current || marks === null) return;
    if (marks.length > 0) setBoxes(String(marks.length));
    setDirty(true);
    setProblem("");
  }, [marks]);

  const perBoxNumber = parseNumber(perBox);
  const boxesNumber = parseNumber(boxes);
  const suggested = perBoxNumber !== null && boxesNumber !== null ? suggestTotal(perBoxNumber, boxesNumber) : null;
  const total = ownTotal === null ? suggested : parseNumber(ownTotal);
  const group = groups.find((g) => g.lines.some((l) => l.id === lineId));
  const line = group && { productCode: group.productCode, balance: group.balance };
  const match = group ? compareLine(group, text.productCode) : "unknown";

  const payload = () =>
    perBoxNumber === null || boxesNumber === null || total === null
      ? null
      : { photoId: item.id, invoiceLineId: lineId, ...text, unitsPerBox: perBoxNumber, perBoxSource: source, boxes: boxesNumber, total, packing, marks: bags ? null : marks };

  const save = trpc.receiving.saveItem.useMutation({ meta: { inline: true } });
  const confirm = trpc.receiving.confirm.useMutation({ meta: { inline: true } });
  const discard = trpc.receiving.discardItem.useMutation({
    onSuccess: async () => {
      setDirty(false);
      toast("Item removed");
      await refreshAll();
    },
  });
  const busy = save.isPending || confirm.isPending;

  useSaveOnLeave(dirty, () => {
    const data = payload();
    if (!data) return toast("An item had an unfinished quantity, so its edits weren't saved.", "error");
    api.receiving.saveItem.mutate(data).then(refreshAll, (e: unknown) => toast(`Your edits weren't saved. ${messageOf(e)}`, "error"));
  });

  const submit = async (kind: "save" | "confirm") => {
    const data = payload();
    if (!data) return setProblem(bags && boxesNumber === null ? "Count the bags and enter how many there are." : `Units per ${pack}, ${bags ? "bags" : "boxes"} and total must all be numbers.`);
    setProblem("");
    try {
      if (kind === "save") {
        await save.mutateAsync(data);
        toast("Saved, not counted yet");
      } else {
        const { alreadyConfirmed, receipt } = await confirm.mutateAsync({ ...data, acceptDuplicate });
        toast(alreadyConfirmed ? "This item was already confirmed" : `${amount(receipt.total, receipt.unit)} received`);
      }
      setDirty(false);
      await refreshAll();
    } catch (error) {
      setProblem(messageOf(error));
    }
  };

  const check = (value: string) => (item.state === "read" && value ? { kind: "check" as const, text: "Read from the label. Check it." } : null);
  const step = (by: number) => edit(setBoxes)(String(boxesNumber === null ? 1 : Math.max(1, Math.round(boxesNumber) + by)));
  const ready = batch.invoice?.status === "confirmed" && line;

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit("confirm");
      }}
    >
      {item.duplicate && (
        <div className="notice">
          <p>{item.duplicate.countedAlready ? "This exact photo was uploaded before and has already been counted." : "This exact photo was uploaded more than once. Count it only once."}</p>
          {item.duplicate.countedAlready && (
            <label className="check">
              <input type="checkbox" checked={acceptDuplicate} onChange={(e) => setAcceptDuplicate(e.target.checked)} />
              This is a separate delivery, so count it as well
            </label>
          )}
        </div>
      )}

      <Field label="Product code" code value={text.productCode} onChange={set("productCode")} hint={check(item.productCode === text.productCode ? text.productCode : "")} />
      <Field label="Product name" value={text.productName} onChange={set("productName")} />

      <fieldset className="count">
        <legend>Quantity</legend>
        <div className="packing">
          <span className="packing-label" id={`packing-${item.id}`}>
            Packed in
          </span>
          <div className="packing-switch" role="radiogroup" aria-labelledby={`packing-${item.id}`}>
            {(["boxes", "bags"] as const).map((p) => (
              <label key={p}>
                <input type="radio" name={`packing-${item.id}`} value={p} checked={packing === p} onChange={() => choosePacking(p)} />
                {p === "boxes" ? "Boxes" : "Bags or loose"}
              </label>
            ))}
          </div>
        </div>
        <div className="count-inputs">
          <Field
            label={`Units per ${pack}`}
            number
            value={perBox}
            onChange={edit((v: string) => {
              setPerBox(v);
              setSource("entered");
            })}
          />
          <div className="field">
            <label htmlFor={`boxes-${item.id}`}>{bags ? "Bags" : "Boxes"}</label>
            <div className="stepper">
              <button type="button" aria-label={`One ${pack} fewer`} onClick={() => step(-1)} disabled={(boxesNumber ?? 1) <= 1}>
                <Minus aria-hidden />
              </button>
              <input id={`boxes-${item.id}`} className="number" inputMode="numeric" value={boxes} onChange={(e) => edit(setBoxes)(e.target.value)} autoComplete="off" />
              <button type="button" aria-label={`One ${pack} more`} onClick={() => step(1)}>
                <Plus aria-hidden />
              </button>
            </div>
          </div>
          <Field label="Total units" number value={ownTotal ?? (suggested === null ? "" : String(suggested))} onChange={edit((v: string) => setOwnTotal(v))} />
        </div>
        {suggested !== null && (
          <p className="sum">
            {show(perBoxNumber!)} per {pack} × {amount(boxesNumber!, packing)} = {amount(suggested, UNIT)}
            {ownTotal !== null && total !== suggested && (
              <>
                . You changed the total.{" "}
                <button type="button" className="link" onClick={() => edit(setOwnTotal)(null)}>
                  Use {show(suggested)}
                </button>
              </>
            )}
          </p>
        )}
        {bags ? (
          <p className="assumed">
            Bags aren't counted from the photo. Count them and enter how many.
            {item.packing !== "bags" && " Stockroom will remember that this product comes in bags."}
          </p>
        ) : marks ? (
          <p className="assumed">You marked {amount(marks.length, "boxes")} on the photo{marks.length > 0 ? ", so boxes follows that" : ""}. Save or confirm to keep the marks.</p>
        ) : item.boxesSeen?.by === "marked" ? (
          <p className="assumed">Boxes was marked on the photo by hand: {amount(item.boxesSeen.count, "boxes")}.</p>
        ) : (
          item.boxesSeen && (
            <p className="assumed">
              Found {item.boxesSeen.count} labels in the photo
              {item.boxesSeen.by === "labels" ? ", outlined and numbered on it" : item.boxesSeen.by === "qr" ? " by their QR codes" : " by their product code"}, so boxes was set
              to {item.boxesSeen.count}, one per label. Boxes without a visible label, such as those behind others, aren't counted. If the count is off, use Fix the box count.
            </p>
          )
        )}
        {item.unit !== UNIT && <p className="assumed">This was saved in {item.unit}. Check that the numbers are single units.</p>}
        {source === "assumed" && (
          <p className="assumed">
            No quantity in units could be read from a label, so this assumes 1 unit per {pack}. Change it if a {pack} holds more.
          </p>
        )}
        {source === "printed" && item.state === "read" && <p className="assumed">Units per box was read from the label. Check it against the photo.</p>}
      </fieldset>

      <details className="more">
        <summary>Manufacturer, batch and barcode{(text.manufacturer || text.batchCode || text.barcode) && " (filled in)"}</summary>
        <Field label="Manufacturer" value={text.manufacturer} onChange={set("manufacturer")} />
        <Field label="Batch or lot code" code value={text.batchCode} onChange={set("batchCode")} />
        <Field label="Barcode" code value={text.barcode} onChange={set("barcode")} />
      </details>

      {batch.invoice && (
        <fieldset className="lines">
          <legend>Product on the invoice</legend>
          {lines.length === 0 && <p className="quiet">This invoice has no lines yet. Add them on the invoice first.</p>}
          {groups.map((g) => (
            <label key={g.key} className="line-choice">
              <input type="radio" name={`line-${item.id}`} checked={g === group} onChange={() => edit(setLineId)(g.id)} />
              <span>
                <strong className="code">{lineName(g)}</strong>
                {g.productCode && g.description && <span>{g.description}</span>}
                {g.lines.length > 1 && <span>{g.lines.length} invoice lines, {amount(g.balance.ordered, UNIT)} ordered</span>}
              </span>
              <span className="line-left">{amount(g.balance.pending, UNIT)} pending</span>
            </label>
          ))}
          {group && group.lines.length > 1 && (
            <p className="quiet">The quantity fills these lines in invoice order. Anything over the total ordered shows as excess on the last one.</p>
          )}
          {match === "similar" && <p className="warn">The codes differ by characters that are easy to misread, such as B and 8. Compare the photo with the invoice.</p>}
          {match === "different" && <p className="warn">The label's product code doesn't match this line. Check that you chose the right one.</p>}
          {line && total !== null && total > line.balance.pending && (
            <p className="warn">
              That's {amount(roundQty(total - line.balance.pending), UNIT)} more than is pending. The extra will show as excess.
            </p>
          )}
        </fieldset>
      )}

      {problem && (
        <p className="form-error" role="alert">
          {problem}
        </p>
      )}
      <div className="form-end">
        <div className="actions">
          {batch.invoice && (
            <button type="submit" className="button button-main" disabled={busy || !ready}>
              Confirm receipt
            </button>
          )}
          <button type="button" className="button" disabled={busy || !dirty} onClick={() => void submit("save")}>
            Save for later
          </button>
        </div>
        <ConfirmButton label="Remove item" question="Remove this item from the delivery?" confirmLabel="Remove item" onConfirm={() => discard.mutate({ photoId: item.id })} />
      </div>
      <Voided item={item} />
    </form>
  );
}
