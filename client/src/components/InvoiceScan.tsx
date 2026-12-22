import { Check, FileText, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Invoice } from "../api";
import { around, type Finding, type Rect, type Word } from "../ocr/locate";
import { finishScan, type Reading, type Scan } from "../readings";
import { formatDay } from "../rules/dates";
import { calm } from "./Viewer";
import { show } from "./ui";

/** Lines shown field by field; a longer invoice shows its lines as one running count. */
const FEW = 3;
const FLIGHT = 640;
const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

interface Row {
  key: string;
  label: string;
  value: string;
  code?: boolean;
  /** Set on the first field of an order line. */
  heading?: string;
}

/** One lift: a place on a page, and the row its value lands in. */
interface Lift {
  row: string;
  page: number;
  rects: Rect[];
}

/**
 * The invoice while it is read. Everything shown is what the reader is really doing: the light
 * sweeps the part being read, words light up where they were found, and at the end each value is
 * lifted off the spot it is printed on and set down in its row. Then the form takes over.
 */
export function InvoiceScan({ invoice, scan, reading, ready, onSkip }: { invoice: Invoice; scan: Scan | undefined; reading: Reading | undefined; ready: boolean; onSkip: () => void }) {
  const revealing = scan?.phase === "reveal";
  const [landed, setLanded] = useState<ReadonlySet<string>>(new Set());
  const [boxed, setBoxed] = useState<Lift[]>([]);
  const [count, setCount] = useState(0);
  const [showing, setShowing] = useState(1);
  const split = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const tray = useRef<HTMLUListElement>(null);

  // On a phone the list is under the document: both fit once the page's heading is scrolled away.
  useEffect(() => {
    if (window.matchMedia("(max-width: 47.99rem)").matches) split.current?.scrollIntoView({ block: "start", behavior: calm() ? "instant" : "smooth" });
  }, []);

  const rows = useMemo(() => rowsOf(invoice), [invoice]);
  const many = invoice.lines.length > FEW;
  const number = revealing ? showing : (scan?.area?.page ?? scan?.pages.at(-1)?.number ?? 1);
  const page = scan?.pages.find((p) => p.number === number) ?? scan?.pages.at(-1);

  useEffect(() => {
    if (!revealing || !ready || !scan) return;
    let live = true;
    const lifts = liftsOf(scan.findings, invoice, many);
    const land = (lift: Lift) => {
      if (!live) return;
      if (lift.row === "lines") setCount((n) => n + 1);
      else setLanded((all) => new Set(all).add(lift.row));
    };
    void (async () => {
      setShowing(1);
      // A digital PDF is read in an instant, so its sweep is shown before the values lift out.
      if (performance.now() - scan.startedAt < 4000 && !calm()) await wait(1500);
      else await wait(350);
      const pause = Math.min(430, Math.max(60, 4200 / Math.max(1, lifts.length)));
      const flights: Promise<void>[] = [];
      let on = 1;
      for (const lift of lifts) {
        if (!live) return;
        if (lift.page !== on) {
          // The pieces still in the air come from this page: let them land before turning it.
          await Promise.all(flights);
          on = lift.page;
          setShowing(on);
          await wait(320);
        }
        setBoxed((all) => [...all, lift]);
        const source = scan.pages.find((p) => p.number === lift.page);
        const to = tray.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(lift.row)}"]`);
        if (calm() || !source || !sheet.current || !to) land(lift);
        else {
          keepInView(tray.current!, to);
          flights.push(fly(sheet.current, source.url, around(lift.rects), to).then(() => land(lift)));
          await wait(pause);
        }
      }
      await Promise.all(flights);
      if (!live) return;
      setLanded(new Set(rows.map((r) => r.key)));
      setCount(invoice.lines.length);
      await wait(calm() ? 2000 : 1300);
      if (live) finishScan(invoice.id);
    })();
    return () => {
      live = false;
      document.querySelectorAll(".lifted").forEach((el) => el.remove());
    };
    // Starts once, when the values are in.
  }, [revealing, ready]);

  const settled = (key: string) => landed.has(key);
  const done = revealing && rows.every((r) => settled(r.key));
  const step = done ? "Done. Opening the form" : revealing ? "Taking out the details" : reading?.state === "running" ? reading.step : "Getting ready";

  return (
    <div ref={split} className={`split is-scanning ${revealing ? "is-revealing" : ""}`}>
      <section className="split-file" aria-label="Reading the document">
        <Stage scan={scan} page={page} sheet={sheet} boxed={boxed.filter((b) => b.page === page?.number)} sweeping={!revealing || boxed.length === 0} />
        {revealing && scan.pages.length > 1 && (
          <p className="quiet scan-page">
            Page {page?.number ?? 1} of {scan.pages.length}
          </p>
        )}
      </section>
      <div className="split-form scan-tray">
        <div className="reading">
          <p role="status">{step}…</p>
          <progress max={1} value={revealing ? 1 : reading?.state === "running" && reading.done ? reading.done : undefined} />
        </div>
        <ul ref={tray} aria-label="Details found">
          {rows.map((r) => {
            const on = settled(r.key);
            const value = r.key === "lines" ? (count > 0 ? `${count} of ${invoice.lines.length}` : "") : r.value;
            return (
              <li key={r.key} data-row={r.key} className={on ? (value ? "is-in" : "is-missing") : ""}>
                {r.heading && <h3>{r.heading}</h3>}
                <span className="scan-label">{r.label}</span>
                <span className={`scan-value ${r.code ? "code" : ""}`}>{on ? value || "Not found. You'll type it in." : r.key === "lines" ? value : ""}</span>
                {on && (value ? <Check aria-hidden /> : <TriangleAlert aria-hidden />)}
              </li>
            );
          })}
        </ul>
        <button type="button" className="link" onClick={() => (revealing ? finishScan(invoice.id) : onSkip())}>
          {revealing ? "Go to the form" : "Skip and type it in"}
        </button>
      </div>
    </div>
  );
}

function Stage({ scan, page, sheet, boxed, sweeping }: { scan: Scan | undefined; page: Scan["pages"][number] | undefined; sheet: React.RefObject<HTMLDivElement | null>; boxed: Lift[]; sweeping: boolean }) {
  const pane = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const watch = new ResizeObserver(() => pane.current && setSize({ w: pane.current.clientWidth, h: pane.current.clientHeight }));
    watch.observe(pane.current!);
    return () => watch.disconnect();
  }, []);

  if (!page) {
    return (
      <div ref={pane} className="scan-stage is-empty">
        <FileText aria-hidden />
      </div>
    );
  }
  // Moves in on the paper once the print has been found, so the page fills the view.
  const frame = (page.number === 1 && scan?.frame) || { x: 0, y: 0, w: 1, h: 1 };
  const scale = Math.min(size.w / (frame.w * page.width), size.h / (frame.h * page.height), (size.w / page.width) * 3);
  const [w, h] = [page.width * scale, page.height * scale];
  // Centred on the frame, but never with a gap on one side while the page runs off the other.
  const at = (view: number, page: number, middle: number) => (page <= view ? (view - page) / 2 : Math.min(0, Math.max(view - page, view / 2 - middle * page)));
  const area = scan?.area?.page === page.number ? scan.area.region : { left: frame.x, top: frame.y, right: frame.x + frame.w, bottom: frame.y + frame.h };
  const lines = scan?.lines ?? [];
  const fresh = scan?.fresh ?? 0;
  return (
    <div ref={pane} className="scan-stage" style={{ "--ratio": page.width / page.height } as React.CSSProperties}>
      <div
        ref={sheet}
        className="scan-sheet"
        style={{ width: w, height: h, transform: `translate(${at(size.w, w, frame.x + frame.w / 2)}px, ${at(size.h, h, frame.y + frame.h / 2)}px)` }}
      >
        <img key={page.url} src={page.url} alt="" />
        <Lit key={`old-${page.number}-${fresh}`} lines={lines.slice(0, fresh)} page={page} />
        <Lit key={`new-${page.number}-${lines.length}`} lines={lines.slice(fresh)} page={page} wipe />
        {sweeping && (
          <span className="scan-area" style={{ left: `${area.left * 100}%`, top: `${area.top * 100}%`, width: `${(area.right - area.left) * 100}%`, height: `${(area.bottom - area.top) * 100}%` }}>
            <span className="scan-beam" />
          </span>
        )}
        {boxed.flatMap((b, i) => b.rects.map((r, j) => <span key={`${b.row}-${i}-${j}`} className="found is-new" style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` }} />))}
      </div>
    </div>
  );
}

/** The words read so far, tinted where they are printed. Drawn, since a page can have a thousand. */
function Lit({ lines, page, wipe = false }: { lines: Word[][]; page: { number: number; width: number; height: number }; wipe?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const pen = canvas.current?.getContext("2d");
    if (!pen) return;
    const { width, height } = pen.canvas;
    pen.clearRect(0, 0, width, height);
    pen.fillStyle = "rgb(30 90 168 / 0.2)";
    for (const word of lines.flat()) {
      if (word.page !== page.number || !/[A-Za-z0-9]/.test(word.text)) continue;
      pen.fillRect(word.x * width - 1, word.y * height - 1, word.w * width + 2, word.h * height + 2);
    }
  }, [lines, page]);
  return <canvas ref={canvas} className={wipe ? "is-wiping" : ""} width={1000} height={Math.round((1000 * page.height) / page.width)} aria-hidden />;
}

function rowsOf(invoice: Invoice): Row[] {
  const rows: Row[] = [
    { key: "supplier", label: "Supplier", value: invoice.supplier },
    { key: "number", label: "Invoice no.", value: invoice.invoiceNumber, code: true },
    { key: "date", label: "Date", value: formatDay(invoice.invoiceDate) },
  ];
  if (invoice.lines.length > FEW || invoice.lines.length === 0) return [...rows, { key: "lines", label: "Order lines", value: "" }];
  return [
    ...rows,
    ...invoice.lines.flatMap((l, i): Row[] => [
      { key: `code:${l.id}`, label: "Product code", value: l.productCode, code: true, heading: `Line ${i + 1}` },
      { key: `qty:${l.id}`, label: "Quantity", value: l.orderedQty === null ? "" : show(l.orderedQty) },
      ...(l.description ? [{ key: `desc:${l.id}`, label: "Description", value: l.description }] : []),
      ...(l.serials.length > 0 ? [{ key: `serials:${l.id}`, label: "Serial numbers", value: `${l.serials.length} found` }] : []),
    ]),
  ];
}

function liftsOf(findings: Finding[], invoice: Invoice, many: boolean): Lift[] {
  const head = findings.filter((f) => !f.key.includes(":")).map((f) => ({ row: f.key, page: f.page, rects: f.rects }));
  if (!many) return [...head, ...findings.filter((f) => f.key.includes(":")).map((f) => ({ row: f.key, page: f.page, rects: f.rects }))];
  return [
    ...head,
    ...invoice.lines.flatMap((l) => {
      const own = findings.filter((f) => f.key.endsWith(`:${l.id}`));
      return own.length > 0 ? [{ row: "lines", page: own[0]!.page, rects: own.filter((f) => f.page === own[0]!.page).flatMap((f) => f.rects) }] : [];
    }),
  ];
}

/** Scrolls the list itself, never the page, so the document stays in view on a phone. */
function keepInView(list: HTMLElement, row: HTMLElement): void {
  const [a, b] = [list.getBoundingClientRect(), row.getBoundingClientRect()];
  if (b.bottom > a.bottom) list.scrollTop += b.bottom - a.bottom + 8;
  else if (b.top < a.top) list.scrollTop -= a.top - b.top + 8;
}

/** Lifts a piece of the picture off the page and sets it down on its row. */
async function fly(sheet: HTMLElement, url: string, rect: Rect, row: HTMLElement): Promise<void> {
  const from = sheet.getBoundingClientRect();
  const [left, top] = [from.left + rect.x * from.width, from.top + rect.y * from.height];
  const [width, height] = [rect.w * from.width, rect.h * from.height];
  const pad = 4;
  const piece = document.createElement("div");
  piece.className = "lifted";
  Object.assign(piece.style, {
    left: `${left - pad}px`,
    top: `${top - pad}px`,
    width: `${width + pad * 2}px`,
    height: `${height + pad * 2}px`,
    backgroundImage: `url(${url})`,
    backgroundSize: `${from.width}px ${from.height}px`,
    backgroundPosition: `${-(rect.x * from.width - pad)}px ${-(rect.y * from.height - pad)}px`,
  });
  document.body.append(piece);
  const value = (row.querySelector(".scan-value") ?? row).getBoundingClientRect();
  const size = Math.min(1.6, 26 / (height + pad * 2), Math.max(value.width, 120) / (width + pad * 2));
  const dx = value.left - left + pad;
  const dy = value.top + value.height / 2 - (top - pad) - ((height + pad * 2) * size) / 2;
  const lift = Math.min(1.35, Math.max(1.06, 40 / (height + 8)));
  try {
    await piece.animate(
      [
        { transform: "none", opacity: 1, offset: 0 },
        { transform: `translate(0, -8px) scale(${lift})`, opacity: 1, offset: 0.3 },
        { transform: `translate(${dx}px, ${dy}px) scale(${size})`, opacity: 1, offset: 0.92 },
        { transform: `translate(${dx}px, ${dy}px) scale(${size})`, opacity: 0, offset: 1 },
      ],
      { duration: FLIGHT, easing: "cubic-bezier(0.3, 0.1, 0.2, 1)", fill: "forwards" },
    ).finished;
  } catch {
    // Skipped to the form while it was in the air.
  } finally {
    piece.remove();
  }
}
